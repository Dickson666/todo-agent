import { z } from "zod";
import {
  formatMoment,
  formatTaskSnapshot,
  orderTaskLines,
  parseLocalDate,
  taskMeta,
  type Task,
} from "../shared/task.ts";
import type { SemanticScorer } from "./embeddings.ts";
import type { SynonymStore } from "./synonym-store.ts";
import { setLearnedSynonyms } from "./synonyms.ts";
import { describeTaskRef, normalizeTitle, resolveTaskRef, type TaskRef } from "./task-ref.ts";
import type { TaskChanges, TaskInput, TaskStore } from "./task-store.ts";
import { validateWindow } from "./task-store.ts";

/**
 * 智能体能调用的工具：定义（发给模型）+ 执行（改动清单）。
 *
 * 设计要点：
 * - 模型不直接写 JSON 文件，只描述意图；服务端负责校验、解析「指的是哪条任务」和级联规则。
 * - 一旦指代不唯一就不猜，把候选列表回给模型，让它反问用户。
 * - 工具返回值里带最新的清单快照，模型每一轮都能看到真实状态，而不是靠记忆。
 */

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface ToolOutcome {
  /** 本轮是否真的改动了清单（决定要不要在回复末尾贴上清单）。 */
  changed: boolean;
  /** 本轮是否查询了清单（同样会把清单贴在回复末尾）。 */
  listed: boolean;
  /** 回给模型的 JSON 结果。 */
  payload: Record<string, unknown>;
}

export interface ToolDefinition {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export const toolDefinitions: ToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "add_task",
      description:
        "新增一条任务。可以同时给出截止日期、优先级、工作量，或挂到某个父任务下作为子任务。",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["title"],
        properties: {
          title: { type: "string", description: "任务标题，1-200 个字符。" },
          due_date: {
            type: "string",
            description: "截止日期，YYYY-MM-DD。用户没提到日期就不要传；传 none 表示没有截止日期。",
          },
          due_time: {
            type: "string",
            description:
              "截止时间点 HH:mm（24 小时制）。用户说了具体几点（如「今天 18:00 前交」）才传。",
          },
          start_date: {
            type: "string",
            description:
              "起-止事件的开始日期 YYYY-MM-DD。只有「开会 14:00-15:30」这类有开始也有结束的事件才用，且必须同时给 due_date 作为结束。",
          },
          start_time: {
            type: "string",
            description: "起-止事件的开始时间 HH:mm，需与 start_date 一起使用。",
          },
          remind: {
            type: "string",
            enum: ["auto", "off"],
            description: "off 表示用户明确说过不用提醒；默认 auto。",
          },
          remind_minutes_before: {
            type: "number",
            minimum: 0,
            maximum: 1440,
            description: "提前多少分钟提醒，0 = 到点提醒；用户明确要求提前量时才传。",
          },
          quiet_during: {
            type: "boolean",
            description: "事件进行中不能打扰（如考试、面试）时传 true：改成结束后再提醒一句。",
          },
          priority: {
            type: "string",
            enum: ["high", "medium", "low", "none"],
            description: "优先级。只有用户明确表达「急/重要/不着急」时才设置。",
          },
          effort: {
            type: "string",
            enum: ["small", "medium", "large", "none"],
            description: "工作量：small=小，medium=中，large=大。用户没提到就不要设置。",
          },
          parent: {
            type: "string",
            description: "父任务的编号、短 id 或标题；仅当用户明确说这是某个任务下的子步骤时使用。",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "update_task",
      description: "修改一条任务的标题、截止日期、优先级、工作量或所属父任务。",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["task"],
        properties: {
          task: { type: "string", description: "要修改的任务：清单里的编号、短 id 或标题。" },
          title: { type: "string", description: "新的标题，1-200 个字符。" },
          due_date: {
            type: "string",
            description: "新的截止日期 YYYY-MM-DD；传 none 清除截止日期。",
          },
          due_time: { type: "string", description: "新的截止时间 HH:mm；传 none 清除截止时间。" },
          start_date: { type: "string", description: "新的开始日期 YYYY-MM-DD；传 none 清除。" },
          start_time: { type: "string", description: "新的开始时间 HH:mm；传 none 清除。" },
          remind: {
            type: "string",
            enum: ["auto", "off", "none"],
            description: "off = 不用提醒；none = 清除设置回到默认。",
          },
          remind_minutes_before: {
            type: ["number", "string"],
            description: "提前多少分钟提醒（0 = 到点）；传 none 清除。",
          },
          quiet_during: {
            type: ["boolean", "string"],
            description: "事件进行中不打扰；传 none 清除。",
          },
          snooze_minutes: {
            type: ["number", "string"],
            description:
              "把提醒推迟多少分钟，从「现在」起算（用户说「晚点再提醒」「10 分钟后再提醒我」时用）；传 none 取消推迟。回复里说的时间要和你传的值一致。",
          },
          priority: { type: "string", enum: ["high", "medium", "low", "none"] },
          effort: { type: "string", enum: ["small", "medium", "large", "none"] },
          parent: { type: "string", description: "新的父任务；传 none 表示取消子任务关系。" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "set_task_done",
      description:
        "把一条或多条任务标记为已完成，或恢复为待办。完成父任务时会连同未完成的子任务一起完成。",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["tasks"],
        properties: {
          tasks: {
            type: "array",
            items: { type: "string" },
            description: "要操作的 1-20 条任务，使用清单里的编号、短 id 或标题。",
          },
          done: { type: "boolean", description: "true=标记完成（默认），false=恢复为待办。" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_tasks",
      description: "删除一条或多条任务。删除父任务时会连同它的子任务一起删除。",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["tasks"],
        properties: {
          tasks: {
            type: "array",
            items: { type: "string" },
            description: "要删除的 1-20 条任务，使用清单里的编号、短 id 或标题。",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_tasks",
      description: "查看任务清单，可按状态或截止时间过滤。",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          filter: {
            type: "string",
            enum: ["all", "pending", "done", "today", "overdue"],
            description:
              "all=全部（默认）；pending=未完成；done=已完成；today=今天到期；overdue=已逾期。",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "learn_synonym",
      description:
        "把用户这次用的说法记成清单里的标准叫法，以后同样的说法都能直接对上。只记「同一个词的两种叫法」（土豆/马铃薯、快递/包裹）；时间、地点这类限定词不要记。",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["from", "to"],
        properties: {
          from: {
            type: "string",
            description: "用户这次说的词，必须出现在用户这句话里，例如「马铃薯」。",
          },
          to: {
            type: "string",
            description: "清单里用的标准说法，必须出现在现有任务标题里，例如「土豆」。",
          },
        },
      },
    },
  },
];

const clearWord = "none";
const maxBatch = 20;

const priorityArg = z.enum(["high", "medium", "low", clearWord]);
const effortArg = z.enum(["small", "medium", "large", clearWord]);
const refListArg = z.array(z.string().min(1)).min(1).max(maxBatch);

const remindArg = z.union([z.enum(["auto", "off", clearWord])]);
const minutesArg = z.union([z.number().int().min(0).max(1440), z.literal(clearWord)]);

const addTaskArgs = z.object({
  title: z.string(),
  due_date: z.string().optional(),
  due_time: z.string().optional(),
  start_date: z.string().optional(),
  start_time: z.string().optional(),
  remind: remindArg.optional(),
  remind_minutes_before: minutesArg.optional(),
  quiet_during: z.union([z.boolean(), z.literal(clearWord)]).optional(),
  priority: priorityArg.optional(),
  effort: effortArg.optional(),
  parent: z.string().optional(),
});

const updateTaskArgs = z.object({
  task: z.string().min(1),
  title: z.string().optional(),
  due_date: z.string().optional(),
  due_time: z.string().optional(),
  start_date: z.string().optional(),
  start_time: z.string().optional(),
  remind: remindArg.optional(),
  remind_minutes_before: minutesArg.optional(),
  quiet_during: z.union([z.boolean(), z.literal(clearWord)]).optional(),
  snooze_minutes: z.union([z.number().int().min(1).max(1440), z.literal(clearWord)]).optional(),
  priority: priorityArg.optional(),
  effort: effortArg.optional(),
  parent: z.string().optional(),
});

// 同时接受 tasks 数组和单个 task：小模型经常把数组写成字符串，多一种写法就少一次失败。
const setDoneArgs = z.object({
  tasks: refListArg.optional(),
  task: z.string().min(1).optional(),
  done: z.boolean().optional(),
});

const deleteArgs = z.object({
  tasks: refListArg.optional(),
  task: z.string().min(1).optional(),
});

const listArgs = z.object({
  filter: z.enum(["all", "pending", "done", "today", "overdue"]).optional(),
});

const learnSynonymArgs = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
});

const filterLabels: Record<string, string> = {
  all: "全部任务",
  pending: "未完成任务",
  done: "已完成任务",
  today: "今天到期",
  overdue: "已逾期",
};

export interface ToolRunner {
  execute(call: ToolCall): Promise<ToolOutcome>;
}

export interface ToolRunnerOptions {
  /** 可选的语义打分（embedding 层）。只有词法信号不够时才会用到。 */
  scorer?: SemanticScorer;
  /** 学到的近义词表；不传就禁用 learn_synonym。 */
  synonyms?: SynonymStore;
  /** 用户这一轮的原话，用来校验「要学的说法」真的出自用户嘴里。 */
  userText?: string;
  /** 当前时刻，「晚点再提醒」按它往后推。 */
  now?: Date;
}

export function createToolRunner(
  store: TaskStore,
  today: string,
  options: ToolRunnerOptions = {},
): ToolRunner {
  const list = () => store.list();
  const scorer = options.scorer;
  const synonyms = options.synonyms;
  const userText = options.userText ?? "";
  const now = options.now ?? new Date();

  /** 解析指代：先词法；词法不够时叠加语义分。语义层出错只记日志，不影响主流程。 */
  async function resolveRef(raw: string): Promise<TaskRef> {
    const tasks = list();
    if (!scorer) return resolveTaskRef(tasks, raw);
    let semantic: Map<string, number> | undefined;
    try {
      semantic = await scorer.score(raw, tasks);
    } catch (error) {
      console.warn("[agent] 语义匹配不可用，本次退回词法匹配", error);
    }
    return resolveTaskRef(tasks, raw, semantic);
  }

  function board(): string {
    return formatTaskSnapshot(list(), today);
  }

  function ok(message: string, extra: Record<string, unknown> = {}): ToolOutcome {
    return {
      changed: true,
      listed: false,
      payload: { ok: true, message, board: board(), ...extra },
    };
  }

  function fail(message: string, extra: Record<string, unknown> = {}): ToolOutcome {
    return { changed: false, listed: false, payload: { ok: false, message, ...extra } };
  }

  function describe(task: Task): Record<string, unknown> {
    const line = orderTaskLines(list()).find((item) => item.task.id === task.id);
    return {
      id: task.id,
      ordinal: line?.ordinal,
      title: task.title,
      done: task.done,
      details: taskMeta(task, today).join(" · "),
    };
  }

  async function addTask(args: Record<string, unknown>): Promise<ToolOutcome> {
    const parsed = addTaskArgs.safeParse(args);
    if (!parsed.success) return fail(`参数无效：${describeInputError(parsed.error)}`);

    const title = parseTitleArg(parsed.data.title);
    if ("error" in title) return fail(title.error);

    let dueDate: string | undefined;
    if (parsed.data.due_date !== undefined) {
      const date = parseDateArg(parsed.data.due_date);
      if ("error" in date) return fail(date.error);
      dueDate = date.date ?? undefined;
    }
    let dueTime: string | undefined;
    if (parsed.data.due_time !== undefined) {
      const time = parseTimeArg(parsed.data.due_time);
      if ("error" in time) return fail(time.error);
      dueTime = time.time ?? undefined;
    }
    let startDate: string | undefined;
    if (parsed.data.start_date !== undefined) {
      const date = parseDateArg(parsed.data.start_date);
      if ("error" in date) return fail(date.error);
      startDate = date.date ?? undefined;
    }
    let startTime: string | undefined;
    if (parsed.data.start_time !== undefined) {
      const time = parseTimeArg(parsed.data.start_time);
      if ("error" in time) return fail(time.error);
      startTime = time.time ?? undefined;
    }
    const windowError = validateWindow({ dueDate, dueTime, startDate, startTime });
    if (windowError) return fail(windowError);

    const priority =
      parsed.data.priority === undefined || parsed.data.priority === clearWord
        ? undefined
        : parsed.data.priority;
    const effort =
      parsed.data.effort === undefined || parsed.data.effort === clearWord
        ? undefined
        : parsed.data.effort;

    let parentId: string | undefined;
    if (parsed.data.parent) {
      const parent = await resolveRef(parsed.data.parent);
      if (parent.kind !== "found") {
        return fail(`父任务没确定：${describeTaskRef(list(), parent, parsed.data.parent)}`);
      }
      if (parent.task.parentId) {
        return fail(
          `「${parent.task.title}」自己已经是子任务了，子任务下不能再加子任务（最多一层）。`,
        );
      }
      parentId = parent.task.id;
    }

    const input: TaskInput = { title: title.title };
    if (dueDate !== undefined) input.dueDate = dueDate;
    if (dueTime !== undefined) input.dueTime = dueTime;
    if (startDate !== undefined) input.startDate = startDate;
    if (startTime !== undefined) input.startTime = startTime;
    if (parsed.data.remind === "auto" || parsed.data.remind === "off")
      input.remind = parsed.data.remind;
    if (typeof parsed.data.remind_minutes_before === "number") {
      input.remindMinutesBefore = parsed.data.remind_minutes_before;
    }
    if (typeof parsed.data.quiet_during === "boolean") input.quietDuring = parsed.data.quiet_during;
    if (priority !== undefined) input.priority = priority;
    if (effort !== undefined) input.effort = effort;
    if (parentId !== undefined) input.parentId = parentId;
    const task = store.create(input);

    // 命名契约的确定性一半：新标题和现有待办是否容易混淆，由服务端算出来告诉模型，别靠模型自己判断。
    const warnings = titleWarnings(list(), task);
    const notes: string[] = [];
    if (parentId !== undefined) notes.push(`已挂到父任务「${parentTitle(parentId)}」下`);
    const suffix = notes.length > 0 ? `（${notes.join("；")}）` : "";
    return ok(`已创建任务「${task.title}」${suffix}。`, {
      task: describe(task),
      ...(warnings.length > 0 ? { title_warnings: warnings } : {}),
    });
  }

  function parentTitle(parentId: string): string {
    return list().find((task) => task.id === parentId)?.title ?? "";
  }

  async function updateTask(args: Record<string, unknown>): Promise<ToolOutcome> {
    const parsed = updateTaskArgs.safeParse(args);
    if (!parsed.success) return fail(`参数无效：${describeInputError(parsed.error)}`);
    const changes: TaskChanges = {};
    let pending = 0;

    if (parsed.data.title !== undefined) {
      const title = parseTitleArg(parsed.data.title);
      if ("error" in title) return fail(title.error);
      changes.title = title.title;
      pending += 1;
    }
    if (parsed.data.due_date !== undefined) {
      const date = parseDateArg(parsed.data.due_date);
      if ("error" in date) return fail(date.error);
      changes.dueDate = date.date;
      pending += 1;
    }
    if (parsed.data.due_time !== undefined) {
      const time = parseTimeArg(parsed.data.due_time);
      if ("error" in time) return fail(time.error);
      changes.dueTime = time.time;
      pending += 1;
    }
    if (parsed.data.start_date !== undefined) {
      const date = parseDateArg(parsed.data.start_date);
      if ("error" in date) return fail(date.error);
      changes.startDate = date.date;
      pending += 1;
    }
    if (parsed.data.start_time !== undefined) {
      const time = parseTimeArg(parsed.data.start_time);
      if ("error" in time) return fail(time.error);
      changes.startTime = time.time;
      pending += 1;
    }
    if (parsed.data.priority !== undefined) {
      changes.priority = parsed.data.priority === clearWord ? null : parsed.data.priority;
      pending += 1;
    }
    if (parsed.data.remind !== undefined) {
      changes.remind = parsed.data.remind === clearWord ? null : parsed.data.remind;
      pending += 1;
    }
    if (parsed.data.remind_minutes_before !== undefined) {
      changes.remindMinutesBefore =
        parsed.data.remind_minutes_before === clearWord ? null : parsed.data.remind_minutes_before;
      pending += 1;
    }
    if (parsed.data.quiet_during !== undefined) {
      changes.quietDuring =
        parsed.data.quiet_during === clearWord ? null : parsed.data.quiet_during;
      pending += 1;
    }
    if (parsed.data.snooze_minutes !== undefined) {
      if (parsed.data.snooze_minutes === clearWord) {
        changes.snoozedUntil = null;
      } else {
        // 「晚点再提醒」：推到一个具体时刻。已发过的提醒标记保留着，
        // 调度器会用一条独立的推迟提醒把这件事补上，不会和原提醒重复。
        changes.snoozedUntil = formatMoment(
          new Date(now.getTime() + parsed.data.snooze_minutes * 60_000),
        );
      }
      pending += 1;
    }
    if (parsed.data.effort !== undefined) {
      changes.effort = parsed.data.effort === clearWord ? null : parsed.data.effort;
      pending += 1;
    }

    const target = await resolveRef(parsed.data.task);
    if (target.kind !== "found") return fail(describeTaskRef(list(), target, parsed.data.task));

    if (parsed.data.parent !== undefined) {
      if (parsed.data.parent.trim().toLowerCase() === clearWord) {
        changes.parentId = null;
      } else {
        const parent = await resolveRef(parsed.data.parent);
        if (parent.kind !== "found") {
          return fail(`父任务没确定：${describeTaskRef(list(), parent, parsed.data.parent)}`);
        }
        if (parent.task.id === target.task.id) return fail("任务不能以自己作为父任务。");
        if (parent.task.parentId) {
          return fail(
            `「${parent.task.title}」自己已经是子任务了，子任务下不能再加子任务（最多一层）。`,
          );
        }
        if (list().some((task) => task.parentId === target.task.id)) {
          return fail(`「${target.task.title}」下面还有子任务，不能再挂到别的任务下（最多一层）。`);
        }
        changes.parentId = parent.task.id;
      }
      pending += 1;
    }

    if (pending === 0)
      return fail(
        "没有要修改的字段：请给出 title、due_date、due_time、start_date、start_time、priority、effort 或 parent。",
      );

    // 只改一项时也要和任务已有的日期/时间拼起来校验，避免出现「有时间没日期」这种半截状态。
    const windowError = validateWindow({
      dueDate: changes.dueDate === undefined ? target.task.dueDate : changes.dueDate,
      dueTime: changes.dueTime === undefined ? target.task.dueTime : changes.dueTime,
      startDate: changes.startDate === undefined ? target.task.startDate : changes.startDate,
      startTime: changes.startTime === undefined ? target.task.startTime : changes.startTime,
    });
    if (windowError) return fail(windowError);

    // 时间或提醒设置变了，之前发过的提醒就不算数了，按新设置重新提醒。
    const reminderChanged =
      changes.dueDate !== undefined ||
      changes.dueTime !== undefined ||
      changes.startDate !== undefined ||
      changes.startTime !== undefined ||
      changes.remind !== undefined ||
      changes.remindMinutesBefore !== undefined ||
      changes.quietDuring !== undefined;
    if (reminderChanged) changes.lastReminderKey = null;

    const updated = store.update(target.task.id, changes);
    if (!updated) return fail(`「${target.task.title}」在处理过程中被删除了，请重新查看清单。`);
    // 只有真的改了标题才重新评估混淆风险，否则每次改截止日期都提醒一遍很烦。
    const warnings = changes.title === undefined ? [] : titleWarnings(list(), updated);
    return ok(
      `已更新任务「${updated.title}」${warnings.length > 0 ? `（${warnings.join("；")}）` : ""}。`,
      { task: describe(updated), ...(warnings.length > 0 ? { title_warnings: warnings } : {}) },
    );
  }

  async function setTaskDone(args: Record<string, unknown>): Promise<ToolOutcome> {
    const parsed = setDoneArgs.safeParse(args);
    if (!parsed.success) return fail(`参数无效：${describeInputError(parsed.error)}`);
    const refs = collectRefs(parsed.data);
    if (refs.length === 0)
      return fail("没有给出要操作的任务，请在 tasks 里列出编号、短 id 或标题。");

    const done = parsed.data.done ?? true;
    const targets: Task[] = [];
    const warnings: string[] = [];
    for (const ref of refs) {
      const resolved = await resolveRef(ref);
      if (resolved.kind === "found") {
        if (!targets.some((task) => task.id === resolved.task.id)) targets.push(resolved.task);
      } else {
        warnings.push(describeTaskRef(list(), resolved, ref));
      }
    }
    if (targets.length === 0) return fail(warnings.join(" "));

    const result = store.mutate((draft) => {
      const byId = new Map(draft.map((task) => [task.id, task]));
      const changed: Task[] = [];
      const notes: string[] = [];
      const skipped: string[] = [];
      for (const target of targets) {
        const task = byId.get(target.id);
        if (!task) {
          skipped.push(`「${target.title}」已不存在`);
          continue;
        }
        if (task.done === done) {
          skipped.push(`「${task.title}」本来就是${done ? "已完成" : "待办"}状态`);
          continue;
        }
        task.done = done;
        changed.push(task);
        if (done) {
          const openChildren = descendants(draft, task.id).filter((child) => !child.done);
          for (const child of openChildren) {
            child.done = true;
            changed.push(child);
          }
          if (openChildren.length > 0) {
            notes.push(`已同时完成「${task.title}」下的 ${openChildren.length} 个子任务`);
          }
        } else {
          for (const ancestor of ancestors(draft, task)) {
            if (!ancestor.done) continue;
            ancestor.done = false;
            changed.push(ancestor);
            notes.push(`「${ancestor.title}」也随之恢复为待办`);
          }
        }
      }
      return { changed, notes, skipped };
    });

    const titles = result.changed.map((task) => `「${task.title}」`).join("、");
    const verb = done ? "标记为已完成" : "恢复为待办";
    const parts = [
      result.changed.length > 0 ? `已把 ${titles} ${verb}。` : "没有任务需要变更状态。",
    ];
    if (result.notes.length > 0) parts.push(result.notes.join("；"));
    if (result.skipped.length > 0) parts.push(result.skipped.join("；"));
    if (warnings.length > 0) parts.push(warnings.join(" "));

    const outcome = ok(parts.join(" "), {
      applied: result.changed.map(describe),
      skipped: result.skipped,
    });
    // 都已经是目标状态、又没有任何指代问题时，这次工具调用其实没有改动清单。
    if (result.changed.length === 0) outcome.changed = false;
    return outcome;
  }

  async function deleteTasks(args: Record<string, unknown>): Promise<ToolOutcome> {
    const parsed = deleteArgs.safeParse(args);
    if (!parsed.success) return fail(`参数无效：${describeInputError(parsed.error)}`);
    const refs = collectRefs(parsed.data);
    if (refs.length === 0)
      return fail("没有给出要删除的任务，请在 tasks 里列出编号、短 id 或标题。");

    const ids: string[] = [];
    const warnings: string[] = [];
    for (const ref of refs) {
      const resolved = await resolveRef(ref);
      if (resolved.kind === "found") {
        if (!ids.includes(resolved.task.id)) ids.push(resolved.task.id);
      } else {
        warnings.push(describeTaskRef(list(), resolved, ref));
      }
    }
    if (ids.length === 0) return fail(warnings.join(" "));

    const removed = store.mutate((draft) => {
      const doomed = new Set<string>();
      for (const id of ids) collectTree(draft, id, doomed);
      const gone = draft.filter((task) => doomed.has(task.id)).map((task) => task.title);
      if (gone.length > 0) draft.splice(0, draft.length, ...draft.filter((t) => !doomed.has(t.id)));
      return gone;
    });

    const names = removed
      .slice(0, 5)
      .map((title) => `「${title}」`)
      .join("、");
    const more = removed.length > 5 ? ` 等 ${removed.length} 条任务` : "";
    const parts = [`已删除 ${names}${more}。`];
    if (warnings.length > 0) parts.push(warnings.join(" "));
    return ok(parts.join(" "), { removed });
  }

  function listTasks(args: Record<string, unknown>): ToolOutcome {
    const parsed = listArgs.safeParse(args);
    if (!parsed.success) return fail(`参数无效：${describeInputError(parsed.error)}`);
    const filter = parsed.data.filter ?? "all";
    const tasks = list().filter((task) => matchesFilter(task, filter, today));
    const label = filterLabels[filter] ?? "任务";
    const message =
      tasks.length === 0 ? `${label}：没有。` : `${label}：${tasks.length} 条，见 board。`;
    return {
      changed: false,
      listed: true,
      payload: { ok: true, message, count: tasks.length, board: formatTaskSnapshot(tasks, today) },
    };
  }

  /**
   * 学一条近义词：用户说的「from」= 清单里的「to」。
   * 只记同一个词的两种叫法；时间、地点这类限定词不要记，否则会把两条不同的任务混成一条。
   */
  function learnSynonym(args: Record<string, unknown>): ToolOutcome {
    const parsed = learnSynonymArgs.safeParse(args);
    if (!parsed.success) return fail(`参数无效：${describeInputError(parsed.error)}`);
    if (!synonyms) return fail("服务端没有启用同义词库，这条先不记。");

    const from = parsed.data.from.trim();
    const to = parsed.data.to.trim();
    const fromKey = normalizeTitle(from);
    const toKey = normalizeTitle(to);

    if (fromKey.length < 2 || toKey.length < 2) {
      return fail("要记的两个词都至少要 2 个字。");
    }
    // 「from」必须是用户这句话里出现过的说法，避免模型凭印象编一个。
    if (!normalizeTitle(userText).includes(fromKey)) {
      return fail(`用户这句话里没有出现「${from}」，不要凭空记近义词。`);
    }
    // 「to」必须是清单里真实出现过的写法。
    if (!list().some((task) => normalizeTitle(task.title).includes(toKey))) {
      return fail(`清单里没有包含「${to}」的任务，先确认用户指的是哪一条。`);
    }

    const result = synonyms.add(from, to);
    if (!result.ok) return fail(result.reason);
    setLearnedSynonyms(synonyms.list());
    return {
      changed: false,
      listed: false,
      payload: {
        ok: true,
        message: result.added
          ? `已记住「${from}」和「${to}」是同一种说法，以后都能直接对上。`
          : `「${from}」已经记过是「${to}」了，不用重复记。`,
        learned: result.pair,
      },
    };
  }

  return {
    async execute(call) {
      const args = parseArguments(call.arguments);
      if (!args.ok) return fail(`工具参数不是有效的 JSON（${args.error}），请重新生成参数。`);
      switch (call.name) {
        case "add_task":
          return addTask(args.value);
        case "update_task":
          return updateTask(args.value);
        case "set_task_done":
          return setTaskDone(args.value);
        case "delete_tasks":
          return deleteTasks(args.value);
        case "list_tasks":
          return listTasks(args.value);
        case "learn_synonym":
          return learnSynonym(args.value);
        default:
          return fail(
            `没有名为「${call.name}」的工具。可用工具：${toolDefinitions
              .map((tool) => tool.function.name)
              .join("、")}。`,
          );
      }
    },
  };
}

function collectRefs(data: { tasks?: string[]; task?: string }): string[] {
  const refs = [...(data.tasks ?? [])];
  if (data.task) refs.push(data.task);
  return [...new Set(refs.map((ref) => ref.trim()).filter((ref) => ref.length > 0))];
}

function matchesFilter(task: Task, filter: string, today: string): boolean {
  switch (filter) {
    case "pending":
      return !task.done;
    case "done":
      return task.done;
    case "today":
      return !task.done && task.dueDate === today;
    case "overdue":
      return !task.done && task.dueDate !== undefined && task.dueDate < today;
    default:
      return true;
  }
}

function descendants(tasks: Task[], id: string): Task[] {
  const found: Task[] = [];
  const queue = [id];
  const seen = new Set(queue);
  while (queue.length > 0) {
    const current = queue.shift() as string;
    for (const task of tasks) {
      if (task.parentId !== current || seen.has(task.id)) continue;
      seen.add(task.id);
      found.push(task);
      queue.push(task.id);
    }
  }
  return found;
}

function ancestors(tasks: Task[], task: Task): Task[] {
  const byId = new Map(tasks.map((item) => [item.id, item]));
  const found: Task[] = [];
  const seen = new Set<string>();
  let parentId = task.parentId;
  while (parentId !== undefined && !seen.has(parentId)) {
    seen.add(parentId);
    const parent = byId.get(parentId);
    if (!parent) break;
    found.push(parent);
    parentId = parent.parentId;
  }
  return found;
}

function collectTree(tasks: Task[], id: string, doomed: Set<string>) {
  if (doomed.has(id)) return;
  doomed.add(id);
  for (const task of tasks) {
    if (task.parentId === id) collectTree(tasks, task.id, doomed);
  }
}

/**
 * 新标题与现有未完成任务的混淆风险。
 *
 * 真正会撞车的不是「完全同名」，而是两条标题共享同一段词：清单里同时有「买牛奶」和
 * 「牛奶盒退掉」时，用户之后只说「牛奶」就会同时命中两条。所以这里比较最长公共片段，
 * 至少 2 个字才算风险（「买菜」和「买牛奶」只共享「买」，不算）。
 * 结论交给模型去提醒用户，服务端不擅自改名——用户自己的叫法才是以后指代的依据。
 */
function titleWarnings(tasks: Task[], candidate: Task): string[] {
  const wanted = normalizeTitle(candidate.title);
  if (wanted.length < 2) return [];
  const warnings: string[] = [];
  for (const task of tasks) {
    if (task.id === candidate.id || task.done) continue;
    const title = normalizeTitle(task.title);
    if (title === wanted) {
      warnings.push(`清单里已有同名待办「${task.title}」`);
    } else {
      const fragment = longestCommonFragment(title, wanted);
      if (fragment.length >= 2) {
        warnings.push(`与「${task.title}」都含有「${fragment}」，用户只说这部分时会分不清`);
      }
    }
    if (warnings.length >= 3) break;
  }
  return warnings;
}

/** 两个字符串最长的连续公共片段；用来找出用户可能混用的那段词。 */
function longestCommonFragment(left: string, right: string): string {
  const rows = left.length + 1;
  const columns = right.length + 1;
  let previous = Array.from<number>({ length: columns }).fill(0);
  let best = { length: 0, end: 0 };
  for (let row = 1; row < rows; row += 1) {
    const current = Array.from<number>({ length: columns }).fill(0);
    for (let column = 1; column < columns; column += 1) {
      if (left[row - 1] !== right[column - 1]) continue;
      const length = previous[column - 1] + 1;
      current[column] = length;
      if (length > best.length) best = { length, end: row };
    }
    previous = current;
  }
  return left.slice(best.end - best.length, best.end);
}

function parseTitleArg(raw: string): { title: string } | { error: string } {
  const title = raw.replace(/\s+/g, " ").trim();
  const length = [...title].length;
  if (length === 0) return { error: "任务标题是空的：请先问清楚用户要记什么，不要创建空任务。" };
  if (length > 200)
    return { error: `任务标题有 ${length} 个字符，超过 200 字上限，请精简后重试。` };
  return { title };
}

function parseDateArg(raw: string): { date: string | null } | { error: string } {
  const value = raw.trim().normalize("NFKC");
  if (value.length === 0 || value.toLowerCase() === clearWord) return { date: null };
  const match = /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?$/.exec(value);
  if (!match) {
    return { error: `无法识别截止日期「${raw}」，请换算成 YYYY-MM-DD（例如 2026-03-05）。` };
  }
  const date = `${match[1]}-${match[2].padStart(2, "0")}-${match[3].padStart(2, "0")}`;
  const parsed = parseLocalDate(date);
  if (!parsed) return { error: `日期「${raw}」不存在（例如 2 月 30 日），请向用户确认。` };
  const year = parsed.getFullYear();
  if (year < 2000 || year > 2100) return { error: `日期「${raw}」超出 2000-2100 年范围。` };
  return { date };
}

/** 解析时间点：接受 18:00 / 18：00 / 18点 / 18点半 / 18，统一成 HH:mm。 */
function parseTimeArg(raw: string): { time: string | null } | { error: string } {
  const value = raw.trim().normalize("NFKC");
  if (value.length === 0 || value.toLowerCase() === clearWord) return { time: null };

  const colon = /^(\d{1,2})[:：](\d{1,2})$/.exec(value);
  const chinese = /^(\d{1,2})点(半|\d{1,2}分?)?$/.exec(value);
  const hourOnly = /^(\d{1,2})$/.exec(value);

  let hour: number | undefined;
  let minute = 0;
  if (colon) {
    hour = Number(colon[1]);
    minute = Number(colon[2]);
  } else if (chinese) {
    hour = Number(chinese[1]);
    minute = chinese[2] === "半" ? 30 : chinese[2] ? Number.parseInt(chinese[2], 10) : 0;
  } else if (hourOnly) {
    hour = Number(hourOnly[1]);
  }

  if (hour === undefined || hour > 23 || minute > 59) {
    return { error: `无法识别时间「${raw}」，请用 HH:mm（例如 18:00）。` };
  }
  return { time: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}` };
}

function parseArguments(
  raw: string,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const text = raw.trim();
  if (text.length === 0) return { ok: true, value: {} };
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      return { ok: true, value: value as Record<string, unknown> };
    }
    return { ok: false, error: "参数应该是 JSON 对象" };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function describeInputError(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "参数格式不正确。";
  const path = issue.path.length > 0 ? issue.path.join(".") : "参数";
  return `${path} ${issue.message}`;
}
