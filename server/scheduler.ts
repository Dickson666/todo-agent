import type { TaskStore } from "./task-store.ts";
import type { ReminderEvent, ReminderInbox } from "./reminder-inbox.ts";
import { fallbackMessage, planReminder } from "./reminders.ts";

/**
 * 提醒调度器：后台计时，到点把「该提醒什么」交给模型，由模型生成一句给用户看的话，
 * 然后写进收件箱（对话里能看到），再广播给其它通道（webhook 等扩展接口）。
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

const defaultIntervalMs = 30_000;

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

  async function tick(): Promise<number> {
    if (running) return 0;
    running = true;
    try {
      const current = now();
      const plans = tasks
        .list()
        .map((task) => ({ task, plan: planReminder(task, current) }))
        .filter(
          (
            entry,
          ): entry is { task: (typeof entry)["task"]; plan: NonNullable<typeof entry.plan> } =>
            entry.plan !== undefined,
        );

      let sent = 0;
      for (const { task, plan } of plans) {
        // 先落幂等键：即使后面模型或通道出错，也不会在同一条提醒上反复重试。
        const marked = tasks.update(task.id, { lastReminderKey: plan.key });
        if (!marked) continue;

        let message: string;
        try {
          message = (await notify(plan.instruction)).trim();
          if (message.length === 0) message = fallbackMessage(task, plan.kind);
        } catch (error) {
          console.warn("[reminders] 生成提醒文案失败，改用兜底文案", error);
          message = fallbackMessage(task, plan.kind);
        }

        const event = inbox.add({
          taskId: task.id,
          taskTitle: task.title,
          kind: plan.kind,
          at: plan.at,
          createdAt: current.toISOString(),
          message,
        });
        sent += 1;

        for (const channel of channels) {
          try {
            await channel.send(event);
          } catch (error) {
            console.warn(`[reminders] 通道 ${channel.name} 发送失败`, error);
          }
        }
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
