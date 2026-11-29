/**
 * 任务清单的共享模型与展示规则。
 *
 * 服务端（智能体、任务 API）和浏览器（清单面板）共用这里的排序、日期和格式化逻辑，
 * 这样「小明」在对话里列出的清单和页面上的面板永远一致。这里只放纯函数，
 * 不依赖 Node 或浏览器，也不引入 zod，避免把校验逻辑打进前端包。
 */

export const priorities = ["high", "medium", "low"] as const;
export type Priority = (typeof priorities)[number];

export const efforts = ["small", "medium", "large"] as const;
export type Effort = (typeof efforts)[number];

export interface Task {
  id: string;
  title: string;
  done: boolean;
  /** 优先级。用户没有明确提到时留空，不臆造。 */
  priority?: Priority;
  /** 工作量（小 / 中 / 大）。 */
  effort?: Effort;
  /** 截止日期，服务器本地时区的 YYYY-MM-DD。 */
  dueDate?: string;
  /** 父任务 id；有值时这是一条子任务。 */
  parentId?: string;
  /**
   * 用户自己用过的说法（学来的别名）。例如任务是「买牛奶」，用户之后说过「牛奶」并确认过，
   * 这里就记下「牛奶」，下次直接命中，不必再靠相似度猜。
   */
  aliases?: string[];
}

export const priorityLabels: Record<Priority, string> = {
  high: "高优先级",
  medium: "中优先级",
  low: "低优先级",
};

export const effortLabels: Record<Effort, string> = {
  small: "小",
  medium: "中",
  large: "大",
};

const priorityRank: Record<Priority, number> = { high: 0, medium: 1, low: 2 };
const weekdayNames = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];

/** 把日期格式化为服务器本地时区的 YYYY-MM-DD。 */
export function localDateString(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** 把 YYYY-MM-DD 解析为本地时区当天零点的 Date；格式不合法时返回 undefined。 */
export function parseLocalDate(value: string): Date | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return undefined;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(year, month - 1, day);
  const roundTrip = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  return roundTrip === value ? date : undefined;
}

export function weekdayName(dateString: string): string {
  const date = parseLocalDate(dateString);
  return date ? weekdayNames[date.getDay()] : "";
}

/** 返回两个 YYYY-MM-DD 之间相差的天数（to - from）。 */
export function daysBetween(from: string, to: string): number {
  const start = parseLocalDate(from);
  const end = parseLocalDate(to);
  if (!start || !end) return 0;
  return Math.round((end.getTime() - start.getTime()) / 86_400_000);
}

/** 「今天到期」「逾期 3 天」「3 月 5 日到期」这类人话。 */
export function formatDueLabel(dueDate: string, today: string): string {
  const delta = daysBetween(today, dueDate);
  if (delta === 0) return "今天到期";
  if (delta === 1) return "明天到期";
  if (delta === -1) return "昨天逾期";
  if (delta < 0) return `逾期 ${-delta} 天`;
  const date = parseLocalDate(dueDate);
  const monthDay = date ? `${date.getMonth() + 1} 月 ${date.getDate()} 日` : dueDate;
  return delta <= 7 ? `${weekdayName(dueDate)}（${monthDay}）到期` : `${monthDay}到期`;
}

export function isOverdue(task: Task, today: string): boolean {
  return !task.done && task.dueDate !== undefined && task.dueDate < today;
}

/** 任务标题之外的补充信息，例如「高优先级 · 工作量中 · 今天到期」。 */
export function taskMeta(task: Task, today: string): string[] {
  const meta: string[] = [];
  if (task.priority) meta.push(priorityLabels[task.priority]);
  if (task.effort) meta.push(`工作量${effortLabels[task.effort]}`);
  if (task.dueDate) meta.push(formatDueLabel(task.dueDate, today));
  return meta;
}

export function countTasks(tasks: Task[]): { pending: number; done: number } {
  let pending = 0;
  let done = 0;
  for (const task of tasks) {
    if (task.done) done += 1;
    else pending += 1;
  }
  return { pending, done };
}

export interface TaskLine {
  /** 展示编号：根任务为 "1"，子任务为 "1.2"。用户和智能体都用它指代任务。 */
  ordinal: string;
  task: Task;
  /** 缩进层级，根任务为 0。 */
  depth: number;
}

function comparePending(a: { task: Task; index: number }, b: { task: Task; index: number }) {
  const byState = Number(a.task.done) - Number(b.task.done);
  if (byState !== 0) return byState;
  // 已完成的任务保持创建顺序，未完成的任务按「优先级 → 截止日期 → 创建顺序」排。
  if (a.task.done) return a.index - b.index;
  const rankA = a.task.priority ? priorityRank[a.task.priority] : 3;
  const rankB = b.task.priority ? priorityRank[b.task.priority] : 3;
  if (rankA !== rankB) return rankA - rankB;
  const dueA = a.task.dueDate ?? "9999-99-99";
  const dueB = b.task.dueDate ?? "9999-99-99";
  if (dueA !== dueB) return dueA < dueB ? -1 : 1;
  return a.index - b.index;
}

function sortGroup(group: Task[]): Task[] {
  return group
    .map((task, index) => ({ task, index }))
    .sort(comparePending)
    .map((entry) => entry.task);
}

/**
 * 把扁平的清单排成展示顺序：未完成在前，子任务紧跟父任务。
 * 兼容脏数据：找不到父任务的任务按根任务处理，父子成环或嵌套过深的任务会被兜底展示。
 */
export function orderTaskLines(tasks: Task[]): TaskLine[] {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const children = new Map<string, Task[]>();
  const roots: Task[] = [];

  for (const task of tasks) {
    const parent = task.parentId === undefined ? undefined : byId.get(task.parentId);
    if (parent && parent.id !== task.id) {
      const group = children.get(parent.id);
      if (group) group.push(task);
      else children.set(parent.id, [task]);
    } else {
      roots.push(task);
    }
  }

  const lines: TaskLine[] = [];
  const visited = new Set<string>();
  const walk = (task: Task, ordinal: string, depth: number) => {
    if (visited.has(task.id) || depth > 4) return;
    visited.add(task.id);
    lines.push({ ordinal, task, depth });
    sortGroup(children.get(task.id) ?? []).forEach((child, index) => {
      walk(child, `${ordinal}.${index + 1}`, depth + 1);
    });
  };

  sortGroup(roots).forEach((task, index) => walk(task, String(index + 1), 0));
  for (const task of tasks) {
    if (!visited.has(task.id)) walk(task, String(lines.length + 1), 0);
  }
  return lines;
}

/** 给智能体看的短 id：稳定、够唯一、方便模型直接抄进工具参数。 */
export function shortId(id: string, tasks: Task[]): string {
  const compact = id.replace(/[-{}]/g, "");
  const others = tasks
    .filter((task) => task.id !== id)
    .map((task) => task.id.replace(/[-{}]/g, ""))
    .filter((other) => other.length > 0);
  for (let length = 6; length < compact.length; length += 2) {
    const candidate = compact.slice(0, length);
    if (!others.some((other) => other.startsWith(candidate))) return candidate;
  }
  return compact;
}

const maxBoardLines = 40;

function summarize(counts: { pending: number; done: number }): string {
  const parts = [`${counts.pending} 条待办`];
  if (counts.done > 0) parts.push(`${counts.done} 条已完成`);
  return parts.join(" · ");
}

/** 回复末尾的清单：给用户看，只用标题和人话状态。 */
export function formatTaskBoard(tasks: Task[], today: string): string {
  if (tasks.length === 0) return "📋 清单 · 暂无任务";
  const lines = orderTaskLines(tasks);
  const body = lines.slice(0, maxBoardLines).map((line) => {
    const marker = line.task.done ? "☑" : "☐";
    const detail = taskMeta(line.task, today).join(" · ");
    const indent = "  ".repeat(line.depth);
    return `${indent}${line.ordinal}. ${marker} ${line.task.title}${detail ? ` · ${detail}` : ""}`;
  });
  const hidden = lines.length - body.length;
  if (hidden > 0) body.push(`…还有 ${hidden} 条未显示`);
  return [`📋 清单 · ${summarize(countTasks(tasks))}`, ...body].join("\n");
}

/** 给智能体看的清单：带编号、短 id 和状态，作为工具调用的事实依据。 */
export function formatTaskSnapshot(tasks: Task[], today: string): string {
  if (tasks.length === 0) return "（清单是空的）";
  const lines = orderTaskLines(tasks);
  const rows = lines.slice(0, maxBoardLines).map((line) => {
    const status = line.task.done ? "已完成" : "待办";
    const meta = [status, ...taskMeta(line.task, today)].join(" · ");
    const indent = "  ".repeat(line.depth);
    return `${indent}${line.ordinal}. #${shortId(line.task.id, tasks)} ${line.task.title} · ${meta}`;
  });
  const hidden = lines.length - rows.length;
  if (hidden > 0) rows.push(`…还有 ${hidden} 条未显示`);
  return rows.join("\n");
}
