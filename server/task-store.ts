import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { parseLocalDate, type Effort, type Priority, type Task } from "../shared/task.ts";

export const prioritySchema = z.enum(["high", "medium", "low"]);
export const effortSchema = z.enum(["small", "medium", "large"]);
/** 日期只接受 YYYY-MM-DD，并且必须是真实存在的日期。 */
export const dueDateSchema = z
  .string()
  .refine((value) => parseLocalDate(value) !== undefined, "请使用 YYYY-MM-DD 格式的真实日期。");
/** 时间只接受 24 小时制 HH:mm。 */
export const timeSchema = z
  .string()
  .refine((value) => /^([01]\d|2[0-3]):[0-5]\d$/.test(value), "时间请使用 HH:mm（例如 18:00）。");

// looseObject：旧清单里可能已经有别的字段（例如候选人自己加的），读写时原样保留。
const storedTask = z.looseObject({
  id: z.string(),
  title: z.string(),
  done: z.boolean(),
  priority: prioritySchema.optional(),
  effort: effortSchema.optional(),
  dueDate: dueDateSchema.optional(),
  dueTime: timeSchema.optional(),
  startDate: dueDateSchema.optional(),
  startTime: timeSchema.optional(),
  remind: z.enum(["auto", "off"]).optional(),
  remindMinutesBefore: z.number().int().min(0).max(1440).optional(),
  quietDuring: z.boolean().optional(),
  snoozedUntil: z.string().optional(),
  sentReminderKeys: z.array(z.string()).optional(),
  lastReminderKey: z.string().optional(),
  parentId: z.string().optional(),
});
const taskList = z.array(storedTask);

export interface TaskInput {
  title: string;
  priority?: Priority;
  effort?: Effort;
  dueDate?: string;
  dueTime?: string;
  startDate?: string;
  startTime?: string;
  remind?: "auto" | "off";
  remindMinutesBefore?: number;
  quietDuring?: boolean;
  parentId?: string;
}

/** null 表示清空该字段，undefined 表示不改动。 */
export interface TaskChanges {
  title?: string;
  done?: boolean;
  priority?: Priority | null;
  effort?: Effort | null;
  dueDate?: string | null;
  dueTime?: string | null;
  startDate?: string | null;
  startTime?: string | null;
  remind?: "auto" | "off" | null;
  remindMinutesBefore?: number | null;
  quietDuring?: boolean | null;
  snoozedUntil?: string | null;
  sentReminderKeys?: string[] | null;
  lastReminderKey?: string | null;
  parentId?: string | null;
}

const changedFields = [
  "title",
  "done",
  "priority",
  "effort",
  "dueDate",
  "dueTime",
  "startDate",
  "startTime",
  "remind",
  "remindMinutesBefore",
  "quietDuring",
  "snoozedUntil",
  "sentReminderKeys",
  "lastReminderKey",
  "parentId",
] as const;

/**
 * 对外返回的任务视图：去掉调度器内部状态（lastReminderKey 之类的幂等键）。
 * HTTP 接口和聊天响应都用它，避免把实现细节漏给客户端。
 */
export function publicTask(task: Task): Task {
  const clone = { ...(task as Task & { lastReminderKey?: string }) };
  delete clone.lastReminderKey;
  delete clone.sentReminderKeys;
  delete clone.snoozedUntil;
  return clone;
}

export function publicTasks(tasks: Task[]): Task[] {
  return tasks.map(publicTask);
}

/** 时间相关的四个字段，校验关系时一起看。 */
export interface TaskWindowFields {
  dueDate?: string | null;
  dueTime?: string | null;
  startDate?: string | null;
  startTime?: string | null;
}

/**
 * 校验日期/时间之间的关系。返回中文错误说明，没问题就返回 undefined。
 * 合并后的字段一起校验：PATCH 只改一项时，也要和已有值拼起来看。
 */
export function validateWindow(fields: TaskWindowFields): string | undefined {
  const { dueDate, dueTime, startDate, startTime } = fields;
  if (dueTime && !dueDate) return "给截止时间的同时要给出截止日期。";
  if (startTime && !startDate) return "给开始时间的同时要给出开始日期。";
  if (startDate && !dueDate) return "起-止事件需要同时给出结束时间（也就是截止日期）。";
  if (startDate) {
    const start = `${startDate} ${startTime ?? "00:00"}`;
    const end = `${dueDate} ${dueTime ?? "23:59"}`;
    if (start > end) return "开始时间不能晚于结束时间。";
  }
  return undefined;
}

export interface TaskStore {
  list(): Task[];
  get(id: string): Task | undefined;
  create(input: TaskInput): Task;
  update(id: string, changes: TaskChanges): Task | undefined;
  remove(id: string): boolean;
  /** 删除一条任务及其全部子任务，返回被删掉的 id（便于回复里说明影响范围）。 */
  removeTree(id: string): string[];
  /**
   * 在一次读写里完成一组修改：同一进程内不会出现读到一半的清单，
   * 也能让「完成父任务 + 完成子任务」这类操作要么全部生效、要么完全不变。
   */
  mutate<Result>(change: (draft: Task[]) => Result): Result;
}

/** 清单文件损坏时抛出，便于上层给出「文件损坏」而不是笼统的 500。 */
export class TaskStoreError extends Error {}

export function createJsonTaskStore(filename: string): TaskStore {
  function list(): Task[] {
    if (!existsSync(filename)) return [];
    try {
      return taskList.parse(JSON.parse(readFileSync(filename, "utf8")));
    } catch (cause) {
      throw new TaskStoreError(`任务清单文件 ${filename} 无法解析。`, { cause });
    }
  }

  // 同一服务进程内同步完成读写；替换文件前，原清单始终完整可读。
  function save(tasks: Task[]) {
    mkdirSync(dirname(filename), { recursive: true });
    const temporary = filename + ".tmp";
    writeFileSync(temporary, JSON.stringify(tasks, null, 2) + "\n");
    renameSync(temporary, filename);
  }

  function mutate<Result>(change: (draft: Task[]) => Result): Result {
    const draft = list();
    const result = change(draft);
    save(draft);
    return result;
  }

  function applyChanges(task: Task, changes: TaskChanges) {
    // 清单里可能还有别的字段（旧数据 / 候选人自己加的），改字段时原样保留它们。
    const record = task as unknown as Record<string, unknown>;
    for (const field of changedFields) {
      const value: unknown = changes[field];
      if (value === undefined) continue;
      if (value === null) delete record[field];
      else record[field] = value;
    }
  }

  function removeTree(id: string): string[] {
    return mutate((draft) => {
      const doomed = new Set([id]);
      // 子任务跟着父任务一起删，避免留下找不到父任务的孤儿。
      for (let found = true; found;) {
        found = false;
        for (const task of draft) {
          if (task.parentId && doomed.has(task.parentId) && !doomed.has(task.id)) {
            doomed.add(task.id);
            found = true;
          }
        }
      }
      const removed = draft.filter((task) => doomed.has(task.id)).map((task) => task.id);
      if (removed.length > 0) {
        const remaining = draft.filter((task) => !doomed.has(task.id));
        draft.splice(0, draft.length, ...remaining);
      }
      return removed;
    });
  }

  return {
    list,

    get(id) {
      return list().find((task) => task.id === id);
    },

    create(input) {
      return mutate((draft) => {
        const task: Task = { id: randomUUID(), title: input.title, done: false };
        if (input.priority) task.priority = input.priority;
        if (input.effort) task.effort = input.effort;
        if (input.dueDate) task.dueDate = input.dueDate;
        if (input.dueTime) task.dueTime = input.dueTime;
        if (input.startDate) task.startDate = input.startDate;
        if (input.startTime) task.startTime = input.startTime;
        if (input.remind) task.remind = input.remind;
        if (input.remindMinutesBefore !== undefined) {
          task.remindMinutesBefore = input.remindMinutesBefore;
        }
        if (input.quietDuring !== undefined) task.quietDuring = input.quietDuring;
        if (input.parentId) task.parentId = input.parentId;
        draft.push(task);
        return task;
      });
    },

    update(id, changes) {
      return mutate((draft) => {
        const task = draft.find((item) => item.id === id);
        if (!task) return undefined;
        applyChanges(task, changes);
        return task;
      });
    },

    remove(id) {
      return removeTree(id).includes(id);
    },

    removeTree,

    mutate,
  };
}
