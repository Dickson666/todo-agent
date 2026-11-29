import { formatMoment, parseTaskMoment, taskWindow, type Task } from "../shared/task.ts";

/**
 * 提醒时机策略：纯函数，输入任务与「现在」，输出这一刻该不该提醒、提醒什么。
 *
 * 规则（对应需求里的三类场景）：
 * 1. 用户明确说了时间 → 到点提醒（remindMinutesBefore=0）。
 * 2. 只说了要做某事 → 按默认提前量提醒（模型此前会就提前量问过用户，值存在 remindMinutesBefore）。
 * 3. 起-止事件 → 结束前一小段提醒；如果设了 quietDuring（考试这种不能打扰的），
 *    改成结束后一小段时间发一句简短回应。
 * 另外：用户明确说不用提醒（remind=off）或任务已完成，就不提醒。
 */

/** 单点任务没设提前量时的默认提前分钟数。 */
const defaultLeadMinutes = 0;
/** 起-止事件默认提前多久提醒结束。 */
const defaultEndLeadMinutes = 10;
/** quietDuring 的事件结束后多久发一句。 */
const defaultAfterEndMinutes = 5;
/** 日期型任务（只有日期没有时间）默认在当天几点提醒。 */
const dateOnlyReminderHour = 9;
/**
 * 迟到多久之内还补发。超过这个窗口就不补（否则服务重启时会把一批老任务全播一遍）。
 */
const catchUpMinutes = 6 * 60;

export type ReminderKind = "due" | "end-soon" | "after-end" | "day";

export interface ReminderPlan {
  /** 幂等键：同一条提醒只发一次，存在任务的 lastReminderKey 里。 */
  key: string;
  kind: ReminderKind;
  /** 该提醒的时刻，「YYYY-MM-DD HH:mm」。 */
  at: string;
  /** 给模型的提示（模型据此生成一句给用户看的话）。 */
  instruction: string;
}

function momentOf(date: string, time: string | undefined, fallbackHour: number): Date | undefined {
  const moment = parseTaskMoment(date, time ?? `${String(fallbackHour).padStart(2, "0")}:00`);
  return moment;
}

function minutesOf(task: Task, fallback: number): number {
  const value = task.remindMinutesBefore;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return fallback;
  return Math.min(value, 24 * 60);
}

/** 计算一条任务的提醒计划；不需要提醒时返回 undefined。 */
export function planReminder(task: Task, now: Date): ReminderPlan | undefined {
  if (task.done || task.remind === "off") return undefined;
  if (!task.dueDate && !task.startDate) return undefined;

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

  const key = `${task.id}:${kind}:${formatMoment(at)}`;
  if (task.lastReminderKey === key) return undefined;
  if (at.getTime() > now.getTime()) return undefined;
  if (now.getTime() - at.getTime() > catchUpMinutes * 60_000) return undefined;

  return { key, kind, at: formatMoment(at), instruction: describe(task, kind, window) };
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
