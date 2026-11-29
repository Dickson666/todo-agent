import type { Task } from "../shared/task.ts";
import type { TaskChanges, TaskStore } from "./task-store.ts";
import type { ReminderEntry, ReminderEvent, ReminderInbox } from "./reminder-inbox.ts";
import {
  fallbackMessage,
  overdueDigestTaskId,
  planOverdueDigest,
  planReminder,
  type ReminderKind,
  type ReminderPlan,
} from "./reminders.ts";

/**
 * 提醒调度器：后台计时，到点把「该提醒什么」交给模型，由模型生成一句给用户看的话，
 * 然后写进收件箱（对话里能看到），再广播给其它通道（webhook 等扩展接口）。
 *
 * 同一分钟到期的多条任务会合并成一条提醒，避免几件事同时到点时连发好几条。
 */

export interface ReminderChannel {
  name: string;
  send(event: ReminderEvent): Promise<void> | void;
}

export interface SchedulerOptions {
  tasks: TaskStore;
  inbox: ReminderInbox;
  /** 让模型把「提醒什么」写成一句人话；失败时用兜底文案。 */
  notify: (instruction: string) => Promise<string>;
  channels?: ReminderChannel[];
  now?: () => Date;
  /** 扫描间隔，默认 30 秒。 */
  intervalMs?: number;
}

export interface Scheduler {
  /** 扫一遍，返回这次发出的提醒条数（测试直接调它）。 */
  tick(): Promise<number>;
  start(): void;
  stop(): void;
}

interface PlannedTask {
  task: Task;
  plan: ReminderPlan;
}

const defaultIntervalMs = 30_000;

const kindLabels: Record<ReminderKind, string> = {
  due: "到点",
  "end-soon": "即将结束",
  "after-end": "刚结束",
  day: "今天要处理",
};

function mergeInstruction(group: PlannedTask[]): string {
  const items = group
    .map(({ task, plan }) => `${task.title}（${kindLabels[plan.kind]}）`)
    .join("；");
  return `同一时间有 ${group.length} 件事需要提醒：${items}。用一句话把这几件事一起提醒用户，不要逐条复述清单。`;
}

function fallbackFor(group: PlannedTask[]): string {
  if (group.length === 1) return fallbackMessage(group[0].task, group[0].plan.kind);
  const titles = group.map(({ task }) => `「${task.title}」`).join("、");
  return `到点了：${titles}。`;
}

export function createScheduler({
  tasks,
  inbox,
  notify,
  channels = [],
  now = () => new Date(),
  intervalMs = defaultIntervalMs,
}: SchedulerOptions): Scheduler {
  let timer: ReturnType<typeof setInterval> | undefined;
  let running = false;

  /** 把「已发过」的标识写回任务；推迟过的提醒发完就清掉推迟状态。 */
  function markSent(task: Task, plan: ReminderPlan): boolean {
    const keys = [...(task.sentReminderKeys ?? []), plan.key];
    // 推迟提醒发出去后，原本那条也不再重发。
    if (plan.alsoMarkKey) keys.push(plan.alsoMarkKey);
    const changes: TaskChanges = {
      sentReminderKeys: keys.slice(-5),
      lastReminderKey: plan.key,
    };
    if (plan.snoozed) changes.snoozedUntil = null;
    return Boolean(tasks.update(task.id, changes));
  }

  async function compose(instruction: string, fallback: string): Promise<string> {
    try {
      const text = (await notify(instruction)).trim();
      return text.length > 0 ? text : fallback;
    } catch (error) {
      console.warn("[reminders] 生成提醒文案失败，改用兜底文案", error);
      return fallback;
    }
  }

  async function deliver(event: ReminderEvent) {
    for (const channel of channels) {
      try {
        await channel.send(event);
      } catch (error) {
        console.warn(`[reminders] 通道 ${channel.name} 发送失败`, error);
      }
    }
  }

  /** 逾期汇总靠收件箱里已有的记录做幂等：同一天的同一条不重复发。 */
  function digestAlreadySent(at: string): boolean {
    return inbox
      .since(0)
      .some(
        (event) =>
          event.at === at && event.entries.some((entry) => entry.taskId === overdueDigestTaskId),
      );
  }

  async function tick(): Promise<number> {
    if (running) return 0;
    running = true;
    try {
      const current = now();
      const snapshot = tasks.list();
      const plans = snapshot.flatMap((task) => {
        const plan = planReminder(task, current);
        return plan ? [{ task, plan }] : [];
      });

      // 按提醒时刻（精确到分钟）分组：同时到点的合并成一条。
      const groups = new Map<string, PlannedTask[]>();
      for (const entry of plans) {
        const group = groups.get(entry.plan.at);
        if (group) group.push(entry);
        else groups.set(entry.plan.at, [entry]);
      }

      let sent = 0;
      for (const [at, group] of groups) {
        // 先落「已发过」：即使后面模型或通道出错，也不会在同一条提醒上反复重试。
        const marked = group.filter(({ task, plan }) => markSent(task, plan));
        if (marked.length === 0) continue;

        const instruction =
          marked.length === 1 ? marked[0].plan.instruction : mergeInstruction(marked);
        const message = await compose(instruction, fallbackFor(marked));

        const event = inbox.add({
          entries: marked.map(({ task, plan }) => ({
            taskId: task.id,
            taskTitle: task.title,
            kind: plan.kind,
          })),
          at,
          createdAt: current.toISOString(),
          message,
        });
        sent += 1;
        await deliver(event);
      }

      // 逾期汇总：每天一条，把「催命」收敛成早上一句话。
      const digest = planOverdueDigest(snapshot, current);
      if (digest && !digestAlreadySent(digest.at)) {
        const message = await compose(digest.instruction, digest.fallback);
        const entries: ReminderEntry[] = [
          { taskId: overdueDigestTaskId, taskTitle: "已逾期任务汇总", kind: "day" },
          ...digest.tasks.map((task) => ({
            taskId: task.id,
            taskTitle: task.title,
            kind: "day" as const,
          })),
        ];
        const event = inbox.add({
          entries,
          at: digest.at,
          createdAt: current.toISOString(),
          message,
        });
        sent += 1;
        await deliver(event);
      }

      return sent;
    } finally {
      running = false;
    }
  }

  return {
    tick,

    start() {
      if (timer) return;
      timer = setInterval(() => {
        void tick().catch((error: unknown) => console.warn("[reminders] 定时扫描失败", error));
      }, intervalMs);
      // 启动时补一次：进程重启期间错过的提醒（窗口内）能补发。
      void tick().catch((error: unknown) => console.warn("[reminders] 启动扫描失败", error));
    },

    stop() {
      if (!timer) return;
      clearInterval(timer);
      timer = undefined;
    },
  };
}

/** 扩展通道：把提醒 POST 到外部地址（硬件、邮箱网关、机器人等都可以自己接）。 */
export function createWebhookChannel(url: string): ReminderChannel {
  return {
    name: "webhook",
    async send(event) {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(event),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error(`webhook 返回 ${response.status}`);
    },
  };
}
