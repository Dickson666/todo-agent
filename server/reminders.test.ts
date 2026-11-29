import assert from "node:assert/strict";
import { test } from "node:test";
import type { Task } from "../shared/task.ts";
import { fallbackMessage, planReminder } from "./reminders.ts";

function task(input: Partial<Task> & { id: string; title: string }): Task {
  return { done: false, ...input };
}

const at = (month: number, day: number, hour: number, minute: number) =>
  new Date(2026, month - 1, day, hour, minute, 0, 0);

test("用户明确要了准确时间：到点提醒，提前一分钟都不发", () => {
  const weekly = task({
    id: "1",
    title: "交周报",
    dueDate: "2026-03-05",
    dueTime: "18:00",
    remindMinutesBefore: 0,
  });

  assert.equal(planReminder(weekly, at(3, 5, 17, 59)), undefined);
  const plan = planReminder(weekly, at(3, 5, 18, 0));
  assert.equal(plan?.kind, "due");
  assert.equal(plan?.at, "2026-03-05 18:00");
  assert.match(plan?.instruction ?? "", /交周报/);
});

test("按用户给的提前量提醒", () => {
  const weekly = task({
    id: "1",
    title: "交周报",
    dueDate: "2026-03-05",
    dueTime: "18:00",
    remindMinutesBefore: 30,
  });
  assert.equal(planReminder(weekly, at(3, 5, 17, 29)), undefined);
  assert.equal(planReminder(weekly, at(3, 5, 17, 30))?.at, "2026-03-05 17:30");
});

test("起-止事件默认在结束前 10 分钟提醒", () => {
  const meeting = task({
    id: "2",
    title: "开会",
    startDate: "2026-03-05",
    startTime: "14:00",
    dueDate: "2026-03-05",
    dueTime: "15:30",
  });

  assert.equal(planReminder(meeting, at(3, 5, 15, 19)), undefined);
  const plan = planReminder(meeting, at(3, 5, 15, 20));
  assert.equal(plan?.kind, "end-soon");
  assert.equal(plan?.at, "2026-03-05 15:20");
});

test("事件中不能打扰（考试）：结束后才发一句简短回应", () => {
  const exam = task({
    id: "3",
    title: "期末考试",
    startDate: "2026-03-05",
    startTime: "09:00",
    dueDate: "2026-03-05",
    dueTime: "11:00",
    quietDuring: true,
  });

  // 考试进行中（包括「结束前 10 分钟」）都不发
  assert.equal(planReminder(exam, at(3, 5, 9, 30)), undefined);
  assert.equal(planReminder(exam, at(3, 5, 10, 50)), undefined);
  const plan = planReminder(exam, at(3, 5, 11, 5));
  assert.equal(plan?.kind, "after-end");
  assert.equal(plan?.at, "2026-03-05 11:05");
  assert.match(plan?.instruction ?? "", /不打扰/);
});

test("只有日期的任务在当天早上 9 点提醒一次", () => {
  const shopping = task({ id: "4", title: "买菜", dueDate: "2026-03-05" });
  assert.equal(planReminder(shopping, at(3, 5, 8, 59)), undefined);
  const plan = planReminder(shopping, at(3, 5, 9, 0));
  assert.equal(plan?.kind, "day");
  assert.equal(plan?.at, "2026-03-05 09:00");
});

test("任务已完成、用户说不用提醒、或根本没有时间信息时不提醒", () => {
  const base = { id: "5", title: "买菜", dueDate: "2026-03-05", dueTime: "09:00" };
  assert.equal(planReminder(task({ ...base, done: true }), at(3, 5, 12, 0)), undefined);
  assert.equal(planReminder(task({ ...base, remind: "off" }), at(3, 5, 12, 0)), undefined);
  assert.equal(planReminder(task({ id: "6", title: "随便" }), at(3, 5, 12, 0)), undefined);
});

test("同一条提醒只提醒一次；时间改了就重新算", () => {
  const weekly = task({ id: "1", title: "交周报", dueDate: "2026-03-05", dueTime: "18:00" });
  const plan = planReminder(weekly, at(3, 5, 18, 0));
  assert.ok(plan);

  const afterSent = task({ ...weekly, lastReminderKey: plan.key });
  assert.equal(planReminder(afterSent, at(3, 5, 18, 30)), undefined);

  // 改了截止时间，提醒时间跟着变，可以重新提醒
  const moved = task({ ...weekly, dueTime: "20:00", lastReminderKey: plan.key });
  assert.equal(planReminder(moved, at(3, 5, 20, 0))?.at, "2026-03-05 20:00");
});

test("错过太久就不补发，避免重启后把老任务一次性全播出来", () => {
  const weekly = task({ id: "1", title: "交周报", dueDate: "2026-03-05", dueTime: "18:00" });
  // 迟到 7 小时：超出补偿窗口，不补发
  assert.equal(planReminder(weekly, at(3, 6, 1, 0)), undefined);
  // 迟到 5 小时：仍在窗口内，会补发
  assert.ok(planReminder(weekly, at(3, 5, 23, 0)));
});

test("兜底文案覆盖四种提醒类型", () => {
  for (const kind of ["due", "end-soon", "after-end", "day"] as const) {
    assert.match(fallbackMessage(task({ id: "1", title: "买菜" }), kind), /买菜/);
  }
});
