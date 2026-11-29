import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatReminderLabel,
  formatTaskBoard,
  formatTaskWhen,
  orderTaskLines,
  type Task,
} from "../shared/task.ts";

function task(input: Partial<Task> & { id: string; title: string }): Task {
  return { done: false, ...input };
}

const today = "2026-03-05";

test("时间展示：单点、同日区间、跨日区间", () => {
  assert.equal(
    formatTaskWhen(task({ id: "1", title: "交周报", dueDate: today, dueTime: "18:00" }), today),
    "今天 18:00 到期",
  );
  assert.equal(
    formatTaskWhen(
      task({
        id: "2",
        title: "开会",
        startDate: today,
        startTime: "14:00",
        dueDate: today,
        dueTime: "15:30",
      }),
      today,
    ),
    "今天 14:00–15:30",
  );
  assert.equal(
    formatTaskWhen(
      task({
        id: "3",
        title: "出差",
        startDate: today,
        startTime: "09:00",
        dueDate: "2026-03-06",
        dueTime: "18:00",
      }),
      today,
    ),
    "今天 09:00 – 明天 18:00",
  );
  assert.equal(formatTaskWhen(task({ id: "4", title: "买菜" }), today), undefined);
});

test("提醒设置只显示明确设过的", () => {
  assert.equal(formatReminderLabel(task({ id: "1", title: "a" })), undefined);
  assert.equal(formatReminderLabel(task({ id: "2", title: "a", remind: "off" })), "不提醒");
  assert.equal(
    formatReminderLabel(task({ id: "3", title: "a", remindMinutesBefore: 0 })),
    "到点提醒",
  );
  assert.equal(
    formatReminderLabel(task({ id: "4", title: "a", remindMinutesBefore: 30 })),
    "提前 30 分钟提醒",
  );
  assert.equal(formatReminderLabel(task({ id: "5", title: "a", quietDuring: true })), "结束后提醒");
});

test("清单里能看到时间和提醒设置", () => {
  const board = formatTaskBoard(
    [
      task({
        id: "1",
        title: "交周报",
        dueDate: today,
        dueTime: "18:00",
        remindMinutesBefore: 30,
        priority: "high",
      }),
      task({ id: "2", title: "买菜", dueDate: today, remind: "off" }),
    ],
    today,
  );

  assert.match(board, /交周报 · 高优先级 · 今天 18:00 到期 · 提前 30 分钟提醒/);
  assert.match(board, /买菜 · 今天到期 · 不提醒/);
});

test("排序：同一天按时间点先后", () => {
  const lines = orderTaskLines([
    task({ id: "1", title: "下午", dueDate: today, dueTime: "18:00" }),
    task({ id: "2", title: "上午", dueDate: today, dueTime: "09:00" }),
    task({ id: "3", title: "没时间", dueDate: today }),
  ]);
  assert.deepEqual(
    lines.map((line) => line.task.title),
    ["上午", "下午", "没时间"],
  );
});
