import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createMemoryReminderInbox } from "./reminder-inbox.ts";
import { createScheduler, type ReminderChannel } from "./scheduler.ts";
import { createJsonTaskStore, type TaskStore } from "./task-store.ts";

const at = (month: number, day: number, hour: number, minute: number) =>
  new Date(2026, month - 1, day, hour, minute, 0, 0);

async function setup(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "todo-reminder-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const tasks: TaskStore = createJsonTaskStore(join(directory, "tasks.json"));
  const inbox = createMemoryReminderInbox();
  return { tasks, inbox };
}

test("到点后交给模型写成一句话，写进收件箱，并且只发一次", async (t) => {
  const { tasks, inbox } = await setup(t);
  const task = tasks.create({ title: "交周报", dueDate: "2026-03-05", dueTime: "18:00" });
  const instructions: string[] = [];

  const scheduler = createScheduler({
    tasks,
    inbox,
    notify: async (instruction) => {
      instructions.push(instruction);
      return "该交周报了，别拖到下班后。";
    },
    now: () => at(3, 5, 18, 0),
  });

  assert.equal(await scheduler.tick(), 1);
  const events = inbox.since(0);
  assert.equal(events.length, 1);
  assert.equal(events[0].message, "该交周报了，别拖到下班后。");
  assert.deepEqual(events[0].entries, [{ taskId: task.id, taskTitle: "交周报", kind: "due" }]);
  assert.match(instructions[0] ?? "", /交周报/);

  // 幂等：同一条只发一次
  assert.equal(await scheduler.tick(), 0);
  assert.equal(inbox.since(0).length, 1);

  // 幂等键落在任务上，重启后（新的调度器实例）也不会重复
  const restarted = createScheduler({
    tasks,
    inbox,
    notify: async () => "不该再发",
    now: () => at(3, 5, 18, 5),
  });
  assert.equal(await restarted.tick(), 0);
  assert.equal(inbox.since(0).length, 1);
});

test("模型不可用时用兜底文案，不让提醒消失", async (t) => {
  const { tasks, inbox } = await setup(t);
  tasks.create({ title: "交周报", dueDate: "2026-03-05", dueTime: "18:00" });

  const scheduler = createScheduler({
    tasks,
    inbox,
    notify: async () => {
      throw new Error("model down");
    },
    now: () => at(3, 5, 18, 0),
  });

  assert.equal(await scheduler.tick(), 1);
  assert.match(inbox.since(0)[0]?.message ?? "", /交周报/);
});

test("已完成、关掉提醒、没有时间的任务都不提醒", async (t) => {
  const { tasks, inbox } = await setup(t);
  const done = tasks.create({ title: "已完成", dueDate: "2026-03-05", dueTime: "18:00" });
  tasks.update(done.id, { done: true });
  tasks.create({ title: "别提醒", dueDate: "2026-03-05", dueTime: "18:00", remind: "off" });
  tasks.create({ title: "没时间" });

  const scheduler = createScheduler({
    tasks,
    inbox,
    notify: async () => "不该发",
    now: () => at(3, 5, 18, 0),
  });

  assert.equal(await scheduler.tick(), 0);
  assert.deepEqual(inbox.since(0), []);
});

test("提醒会同时推给扩展通道", async (t) => {
  const { tasks, inbox } = await setup(t);
  tasks.create({ title: "交周报", dueDate: "2026-03-05", dueTime: "18:00" });
  const sent: string[] = [];
  const channel: ReminderChannel = {
    name: "test",
    send(event) {
      sent.push(event.entries.map((entry) => `${entry.kind}:${entry.taskTitle}`).join("+"));
    },
  };

  const scheduler = createScheduler({
    tasks,
    inbox,
    notify: async () => "该交周报了。",
    channels: [channel],
    now: () => at(3, 5, 18, 0),
  });

  assert.equal(await scheduler.tick(), 1);
  assert.deepEqual(sent, ["due:交周报"]);
});

test("不同时刻的多条任务会分别提醒", async (t) => {
  const { tasks, inbox } = await setup(t);
  tasks.create({ title: "A", dueDate: "2026-03-05", dueTime: "09:00" });
  tasks.create({ title: "B", dueDate: "2026-03-05", dueTime: "09:30" });

  const scheduler = createScheduler({
    tasks,
    inbox,
    notify: async (instruction) => (instruction.includes("A") ? "提醒 A" : "提醒 B"),
    now: () => at(3, 5, 9, 45),
  });

  assert.equal(await scheduler.tick(), 2);
  assert.deepEqual(
    inbox.since(0).map((event) => event.message),
    ["提醒 A", "提醒 B"],
  );
});

test("同一分钟到期的多条任务合并成一条提醒，不刷屏", async (t) => {
  const { tasks, inbox } = await setup(t);
  tasks.create({ title: "交周报", dueDate: "2026-03-05", dueTime: "09:00" });
  tasks.create({ title: "交房租", dueDate: "2026-03-05", dueTime: "09:00" });
  const instructions: string[] = [];

  const scheduler = createScheduler({
    tasks,
    inbox,
    notify: async (instruction) => {
      instructions.push(instruction);
      return "早上有两件事：交周报、交房租。";
    },
    now: () => at(3, 5, 9, 0),
  });

  assert.equal(await scheduler.tick(), 1);
  const events = inbox.since(0);
  assert.equal(events.length, 1);
  assert.equal(events[0].entries.length, 2);
  assert.deepEqual(
    events[0].entries.map((entry) => entry.taskTitle),
    ["交周报", "交房租"],
  );
  // 模型只被叫一次，且被告知是「一起提醒」
  assert.equal(instructions.length, 1);
  assert.match(instructions[0] ?? "", /同一时间有 2 件事/);
});
