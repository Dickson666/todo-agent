import {
  formatMoment,
  localDateString,
  parseTaskMoment,
  taskWindow,
  type Task,
} from "../shared/task.ts";

/**
 * 提醒时机策略：纯函数，输入任务与「现在」，输出这一刻该不该提醒、提醒什么。
 *
 * 规则：
 * 1. 用户明确说了时间 → 到点提醒（remindMinutesBefore=0）。
 * 2. 只说了要做某事 → 按提前量提醒（模型此前会就提前量问过用户，值存在 remindMinutesBefore）。
 * 3. 起-止事件 → 结束前一小段提醒；设了 quietDuring（考试这种不能打扰的）→ 结束后发一句。
 * 4. 用户说「晚点再提醒」→ snoozedUntil 之前不打扰，到点再提醒一次。
 * 另外：用户明确说不用提醒（remind=off）或任务已完成，就不提醒。
 * 另有一个跨任务的「逾期汇总」：每天早上一条，见 planOverdueDigest。
 */

/** 单点任务没设提前量时的默认提前分钟数。 */
const defaultLeadMinutes = 0;
/** 起-止事件默认提前多久提醒结束。 */
const defaultEndLeadMinutes = 10;
/** quietDuring 的事件结束后多久发一句。 */
const defaultAfterEndMinutes = 5;
/** 日期型任务（只有日期没有时间）默认在当天几点提醒。 */
const dateOnlyReminderHour = 9;
/** 逾期汇总默认在当天几点发。 */
const digestHour = 9;
/** 迟到多久之内还补发（逾期汇总给一整天的时间）。 */
const catchUpMinutes = 6 * 60;
const digestCatchUpMinutes = 12 * 60;

/** 逾期汇总事件里用来标识「这条不是某条任务」的占位 id。 */
export const overdueDigestTaskId = "overdue-digest";

export type ReminderKind = "due" | "end-soon" | "after-end" | "day";

export interface ReminderPlan {
  /** 幂等键：同一条提醒只发一次，存在任务的 sentReminderKeys 里。 */
  key: string;
  kind: ReminderKind;
  /** 该提醒的时刻，「YYYY-MM-DD HH:mm」。 */
  at: string;
  /** 给模型的提示（模型据此生成一句给用户看的话）。 */
  instruction: string;
  /** 这条提醒是因为用户把提醒推迟了才发的。 */
  snoozed?: boolean;
  /** 推迟提醒发出去之后，原本那条提醒也要标记为已发，避免重复。 */
  alsoMarkKey?: string;
}

function momentOf(date: string, time: string | undefined, fallbackHour: number): Date | undefined {
  return parseTaskMoment(date, time ?? `${String(fallbackHour).padStart(2, "0")}:00`);
}

function minutesOf(task: Task, fallback: number): number {
  const value = task.remindMinutesBefore;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return fallback;
  return Math.min(value, 24 * 60);
}

function parseSnoozed(value: string): Date | undefined {
  const match = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})$/.exec(value.trim());
  if (!match) return undefined;
  return parseTaskMoment(match[1], match[2]);
}

/** 这条提醒是不是已经发过了（含旧数据的单键写法）。 */
function alreadySent(task: Task, key: string): boolean {
  if (task.lastReminderKey === key) return true;
  return (task.sentReminderKeys ?? []).includes(key);
}

/** 计算一条任务的提醒计划；不需要提醒时返回 undefined。 */
export function planReminder(task: Task, now: Date): ReminderPlan | undefined {
  if (task.done || task.remind === "off") return undefined;
  if (!task.dueDate && !task.startDate) return undefined;

  const base = planBase(task);
  if (!base) return undefined;

  // 用户把提醒推迟了：推迟时刻之前完全不打扰，到点后单独提醒一次。
  if (task.snoozedUntil) {
    const snoozed = parseSnoozed(task.snoozedUntil);
    if (!snoozed) return undefined;
    if (snoozed.getTime() > now.getTime()) return undefined;
    const at = formatMoment(snoozed);
    const key = `${task.id}:snooze:${at}`;
    if (alreadySent(task, key)) return undefined;
    if (now.getTime() - snoozed.getTime() > catchUpMinutes * 60_000) return undefined;
    return {
      key,
      kind: base.kind,
      at,
      snoozed: true,
      alsoMarkKey: base.key,
      instruction: `用户此前把「${task.title}」的提醒推迟到了 ${at}，现在到点了。${base.instruction}`,
    };
  }

  if (alreadySent(task, base.key)) return undefined;
  if (base.atDate.getTime() > now.getTime()) return undefined;
  if (now.getTime() - base.atDate.getTime() > catchUpMinutes * 60_000) return undefined;
  return { key: base.key, kind: base.kind, at: base.at, instruction: base.instruction };
}

interface BasePlan {
  key: string;
  kind: ReminderKind;
  at: string;
  atDate: Date;
  instruction: string;
}

function planBase(task: Task): BasePlan | undefined {
  const window = taskWindow(task);
  const endMoment = task.dueDate ? momentOf(task.dueDate, task.dueTime, 23) : undefined;
  const interval = task.startDate !== undefined && task.startDate !== "";

  let kind: ReminderKind;
  let at: Date;

  if (interval && endMoment) {
    const end = new Date(endMoment);
    if (task.quietDuring) {
      kind = "after-end";
      at = new Date(end.getTime() + defaultAfterEndMinutes * 60_000);
    } else {
      kind = "end-soon";
      at = new Date(end.getTime() - minutesOf(task, defaultEndLeadMinutes) * 60_000);
    }
  } else if (task.dueDate && task.dueTime) {
    kind = "due";
    const due = momentOf(task.dueDate, task.dueTime, 23);
    if (!due) return undefined;
    at = new Date(due.getTime() - minutesOf(task, defaultLeadMinutes) * 60_000);
  } else if (task.dueDate) {
    kind = "day";
    const due = momentOf(task.dueDate, undefined, dateOnlyReminderHour);
    if (!due) return undefined;
    at = new Date(due.getTime() - minutesOf(task, 0) * 60_000);
  } else {
    return undefined;
  }

  return {
    key: `${task.id}:${kind}:${formatMoment(at)}`,
    kind,
    at: formatMoment(at),
    atDate: at,
    instruction: describe(task, kind, window),
  };
}

function describe(task: Task, kind: ReminderKind, window: { start?: string; end?: string }) {
  const title = `「${task.title}」`;
  switch (kind) {
    case "end-soon":
      return `任务${title}正在进行（${window.start ?? "?"} 到 ${window.end ?? "?"}），马上要结束了。提醒用户收尾。`;
    case "after-end":
      return `任务${title}的时间段（${window.start ?? "?"} 到 ${window.end ?? "?"}）刚结束，之前约定这期间不打扰。用一句话简短回应，问一句结果如何即可。`;
    case "due":
      return `任务${title}到点了（${task.dueDate ?? ""} ${task.dueTime ?? ""}）。提醒用户处理。`;
    default:
      return `任务${title}今天需要处理（${task.dueDate ?? ""}）。简短提醒一句即可。`;
  }
}

/** 模型不可用时用的兜底文案（保证提醒不会因为模型故障而消失）。 */
export function fallbackMessage(task: Task, kind: ReminderKind): string {
  switch (kind) {
    case "end-soon":
      return `「${task.title}」快结束了，记得收个尾。`;
    case "after-end":
      return `「${task.title}」结束了，顺利吗？`;
    case "due":
      return `到点啦：「${task.title}」。`;
    default:
      return `别忘了今天的「${task.title}」。`;
  }
}

export interface DigestPlan {
  /** 幂等键，用当天日期，保证一天只发一次。 */
  key: string;
  at: string;
  instruction: string;
  /** 模型不可用时的兜底文案。 */
  fallback: string;
  /** 这条汇总里包含的逾期任务。 */
  tasks: Task[];
}

function overdueTasks(tasks: Task[], today: string): Task[] {
  return tasks.filter(
    (task) =>
      !task.done && task.dueDate !== undefined && task.dueDate < today && task.remind !== "off",
  );
}

/**
 * 逾期汇总：每天早上一句「有 N 条已逾期」，比逐条催更克制。
 * 用户明确说了不用提醒（remind=off）的任务不算在里面。
 */
export function planOverdueDigest(tasks: Task[], now: Date): DigestPlan | undefined {
  const today = localDateString(now);
  const overdue = overdueTasks(tasks, today);
  if (overdue.length === 0) return undefined;

  const at = parseTaskMoment(today, `${String(digestHour).padStart(2, "0")}:00`);
  if (!at) return undefined;
  if (at.getTime() > now.getTime()) return undefined;
  if (now.getTime() - at.getTime() > digestCatchUpMinutes * 60_000) return undefined;

  const items = overdue
    .slice(0, 8)
    .map((task) => `${task.title}（${task.dueDate ?? ""}）`)
    .join("、");
  const extra = overdue.length > 8 ? ` 等 ${overdue.length} 条` : "";
  const titles = overdue
    .slice(0, 5)
    .map((task) => `「${task.title}」`)
    .join("、");

  return {
    key: `digest:${today}`,
    at: formatMoment(at),
    instruction: `今天有 ${overdue.length} 条任务已经逾期未完成：${items}${extra}。用一句话汇总提醒用户，不要逐条啰嗦。`,
    fallback: `有 ${overdue.length} 条任务已逾期：${titles}${overdue.length > 5 ? " 等" : ""}。`,
    tasks: overdue,
  };
}
