import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import type { ReminderKind } from "./reminders.ts";

/**
 * 提醒收件箱：调度器写，前端轮询读。落盘是为了服务重启后已发的提醒还在，
 * 顺带靠 seq 给前端一个稳定的游标。
 *
 * 同一条提醒可以对应多条任务（同一分钟到期的合并成一条，避免刷屏）。
 */

export interface ReminderEntry {
  taskId: string;
  taskTitle: string;
  kind: ReminderKind;
}

export interface ReminderEvent {
  seq: number;
  /** 这次提醒涉及的任务，通常 1 条；同一时刻的多条会被合并。 */
  entries: ReminderEntry[];
  /** 计划提醒的时刻（YYYY-MM-DD HH:mm）。 */
  at: string;
  /** 实际入箱时刻（ISO）。 */
  createdAt: string;
  message: string;
}

export interface ReminderInbox {
  add(event: Omit<ReminderEvent, "seq">): ReminderEvent;
  since(after: number): ReminderEvent[];
  latestSeq(): number;
}

const storedEntry = z.object({
  taskId: z.string(),
  taskTitle: z.string(),
  kind: z.enum(["due", "end-soon", "after-end", "day"]),
});
const storedEvent = z.object({
  seq: z.number(),
  entries: z.array(storedEntry),
  at: z.string(),
  createdAt: z.string(),
  message: z.string(),
});
const storedInbox = z.object({ nextSeq: z.number(), events: z.array(storedEvent) });

const maxEvents = 200;

export function createJsonReminderInbox(filename: string): ReminderInbox {
  function read(): { nextSeq: number; events: ReminderEvent[] } {
    if (!existsSync(filename)) return { nextSeq: 1, events: [] };
    try {
      return storedInbox.parse(JSON.parse(readFileSync(filename, "utf8")));
    } catch (cause) {
      console.warn(`[reminders] ${filename} 无法解析，按空收件箱处理`, cause);
      return { nextSeq: 1, events: [] };
    }
  }

  function save(state: { nextSeq: number; events: ReminderEvent[] }) {
    mkdirSync(dirname(filename), { recursive: true });
    const temporary = filename + ".tmp";
    writeFileSync(temporary, JSON.stringify(state, null, 2) + "\n");
    renameSync(temporary, filename);
  }

  return {
    add(event) {
      const state = read();
      const stored: ReminderEvent = { ...event, seq: state.nextSeq };
      const events = [...state.events, stored].slice(-maxEvents);
      save({ nextSeq: state.nextSeq + 1, events });
      return stored;
    },

    since(after) {
      return read().events.filter((event) => event.seq > after);
    },

    latestSeq() {
      const state = read();
      return state.events.at(-1)?.seq ?? state.nextSeq - 1;
    },
  };
}

/** 全部放内存，测试用。 */
export function createMemoryReminderInbox(): ReminderInbox {
  const events: ReminderEvent[] = [];
  let nextSeq = 1;
  return {
    add(event) {
      const stored: ReminderEvent = { ...event, seq: nextSeq };
      nextSeq += 1;
      events.push(stored);
      if (events.length > maxEvents) events.splice(0, events.length - maxEvents);
      return stored;
    },
    since: (after) => events.filter((event) => event.seq > after),
    latestSeq: () => events.at(-1)?.seq ?? nextSeq - 1,
  };
}
