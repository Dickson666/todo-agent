import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ChatMessage } from "../shared/chat.ts";
import { createApp } from "./app.ts";
import { createMemoryReminderInbox } from "./reminder-inbox.ts";
import { createJsonTaskStore } from "./task-store.ts";

async function startTestApp(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "todo-agent-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = join(directory, "tasks.json");
  const conversations: ChatMessage[][] = [];
  const reminders = createMemoryReminderInbox();
  const app = createApp({
    tasks: createJsonTaskStore(filename),
    reminders,
    async reply(messages) {
      conversations.push(messages);
      return "收到";
    },
  });

  const server = app.listen(0, "127.0.0.1");
  t.after(() => server[Symbol.asyncDispose]());
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;

  async function request(method: string, path: string, body?: unknown) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return {
      status: response.status,
      body: response.status === 204 ? null : await response.json(),
    };
  }

  return { request, conversations, filename, reminders };
}

test("任务 API 可以创建、列出、修改和删除任务", async (t) => {
  const { request } = await startTestApp(t);
  const collection = "/api/tasks";
  assert.deepEqual(await request("GET", collection), { status: 200, body: [] });

  const created = await request("POST", collection, { title: " 买牛奶 " });
  assert.equal(created.status, 201);
  const task = created.body;
  assert.equal(typeof task.id, "string");
  assert.deepEqual(task, { id: task.id, title: "买牛奶", done: false });

  const item = collection + "/" + task.id;
  const completed = await request("PATCH", item, { done: true });
  assert.deepEqual(completed, { status: 200, body: { ...task, done: true } });
  const renamed = await request("PATCH", item, { title: "买面包" });
  assert.deepEqual(renamed, { status: 200, body: { ...task, title: "买面包", done: true } });
  assert.deepEqual((await request("GET", collection)).body, [renamed.body]);

  assert.deepEqual(await request("DELETE", item), { status: 204, body: null });
  assert.deepEqual((await request("GET", collection)).body, []);
});

test("任务 API 拒绝无效输入并区分不存在的任务", async (t) => {
  const { request } = await startTestApp(t);
  assert.equal((await request("POST", "/api/tasks", { title: " " })).status, 400);
  assert.equal((await request("PATCH", "/api/tasks/missing", {})).status, 400);
  assert.equal((await request("PATCH", "/api/tasks/missing", { done: true })).status, 404);
  assert.equal((await request("DELETE", "/api/tasks/missing")).status, 404);
});

test("更新已有 JSON 清单时保留其他任务和扩展字段", async (t) => {
  const { request, filename } = await startTestApp(t);
  const first = { id: "a", title: "买牛奶", done: false, labels: ["家用"] };
  const second = { id: "b", title: "取快递", done: false };
  await writeFile(filename, JSON.stringify([first, second]));

  assert.equal((await request("PATCH", "/api/tasks/a", { done: true })).status, 200);
  assert.deepEqual(createJsonTaskStore(filename).list(), [{ ...first, done: true }, second]);
});

test("任务 API 支持优先级、工作量、截止日期和子任务，并拒绝无效取值", async (t) => {
  const { request } = await startTestApp(t);
  const collection = "/api/tasks";

  const parent = await request("POST", collection, {
    title: "准备旅行",
    priority: "high",
    effort: "large",
    dueDate: "2026-03-05",
  });
  assert.equal(parent.status, 201);
  assert.deepEqual(parent.body, {
    id: parent.body.id,
    title: "准备旅行",
    done: false,
    priority: "high",
    effort: "large",
    dueDate: "2026-03-05",
  });

  const child = await request("POST", collection, { title: "订机票", parentId: parent.body.id });
  assert.equal(child.status, 201);
  assert.equal(child.body.parentId, parent.body.id);

  assert.equal((await request("POST", collection, { title: "x", priority: "urgent" })).status, 400);
  assert.equal(
    (await request("POST", collection, { title: "x", dueDate: "2026-02-30" })).status,
    400,
  );
  assert.equal(
    (await request("POST", collection, { title: "x", parentId: "missing" })).status,
    400,
  );

  // 传 null 表示清空字段，字段会从 JSON 里移除。
  const cleared = await request("PATCH", collection + "/" + parent.body.id, { priority: null });
  assert.equal(cleared.status, 200);
  assert.equal("priority" in cleared.body, false);
});

test("任务 API 支持时间点与起-止区间，并拒绝不成立的时间组合", async (t) => {
  const { request } = await startTestApp(t);
  const collection = "/api/tasks";

  const exam = await request("POST", collection, {
    title: "期末考试",
    startDate: "2026-03-10",
    startTime: "09:00",
    dueDate: "2026-03-10",
    dueTime: "11:00",
  });
  assert.equal(exam.status, 201);
  assert.deepEqual(exam.body, {
    id: exam.body.id,
    title: "期末考试",
    done: false,
    startDate: "2026-03-10",
    startTime: "09:00",
    dueDate: "2026-03-10",
    dueTime: "11:00",
  });

  const point = await request("POST", collection, {
    title: "交周报",
    dueDate: "2026-03-05",
    dueTime: "18:00",
  });
  assert.equal(point.status, 201);
  assert.equal(point.body.dueTime, "18:00");

  // 时间必须配日期；起-止区间必须有结束；开始不能晚于结束。
  assert.equal((await request("POST", collection, { title: "x", dueTime: "18:00" })).status, 400);
  assert.equal((await request("POST", collection, { title: "x", startTime: "09:00" })).status, 400);
  assert.equal(
    (await request("POST", collection, { title: "x", startDate: "2026-03-10" })).status,
    400,
  );
  assert.equal(
    (
      await request("POST", collection, {
        title: "x",
        startDate: "2026-03-10",
        startTime: "15:00",
        dueDate: "2026-03-10",
        dueTime: "09:00",
      })
    ).status,
    400,
  );
  assert.equal(
    (await request("POST", collection, { title: "x", dueTime: "25:00", dueDate: "2026-03-05" }))
      .status,
    400,
  );

  // 只清开始时间会和已有结束时间对不上，应该被拒绝
  assert.equal(
    (await request("PATCH", collection + "/" + exam.body.id, { startDate: null })).status,
    400,
  );
  // 清掉结束时间也没问题：只要不留下「有时间没日期」的半截状态
  const cleared = await request("PATCH", collection + "/" + point.body.id, { dueTime: null });
  assert.equal(cleared.status, 200);
  assert.equal("dueTime" in cleared.body, false);
});

test("内部字段不会漏给客户端", async (t) => {
  const { request, filename } = await startTestApp(t);
  // 落一条带调度器内部状态的旧数据
  await writeFile(
    filename,
    JSON.stringify([
      {
        id: "a",
        title: "买牛奶",
        done: false,
        dueDate: "2026-03-05",
        dueTime: "18:00",
        lastReminderKey: "a:due:2026-03-05 18:00",
      },
    ]),
  );

  const list = await request("GET", "/api/tasks");
  assert.equal(list.status, 200);
  assert.equal("lastReminderKey" in list.body[0], false);
  // 提醒设置本身要保留，它是用户可见的
  assert.equal(list.body[0].dueTime, "18:00");

  const patched = await request("PATCH", "/api/tasks/a", { remind: "off" });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.remind, "off");
  assert.equal("lastReminderKey" in patched.body, false);
});

test("提醒接口按游标返回收件箱里的主动提醒", async (t) => {
  const { request, reminders } = await startTestApp(t);
  assert.deepEqual(await request("GET", "/api/reminders"), {
    status: 200,
    body: { reminders: [], cursor: 0 },
  });

  reminders.add({
    entries: [{ taskId: "task-1", taskTitle: "交周报", kind: "due" }],
    at: "2026-03-05 18:00",
    createdAt: new Date("2026-03-05T10:00:00Z").toISOString(),
    message: "该交周报了。",
  });

  const first = await request("GET", "/api/reminders?after=0");
  assert.equal(first.status, 200);
  assert.equal(first.body.reminders.length, 1);
  assert.equal(first.body.reminders[0].message, "该交周报了。");

  // 用上一次的游标再拉，不会重复拿到同一条
  const next = await request("GET", "/api/reminders?after=" + String(first.body.cursor));
  assert.deepEqual(next.body, { reminders: [], cursor: first.body.cursor });
});

test("删除父任务时一并删除子任务", async (t) => {
  const { request } = await startTestApp(t);
  const parent = (await request("POST", "/api/tasks", { title: "准备旅行" })).body;
  await request("POST", "/api/tasks", { title: "订机票", parentId: parent.id });

  assert.equal((await request("DELETE", "/api/tasks/" + parent.id)).status, 204);
  assert.deepEqual((await request("GET", "/api/tasks")).body, []);
});

test("聊天 API 只将有效的完整对话传给智能体，并返回其回复", async (t) => {
  const { request, conversations } = await startTestApp(t);
  const messages = [
    { role: "user", content: "你好" },
    { role: "assistant", content: "你好！" },
    { role: "user", content: "今天有哪些待办？" },
  ];
  const valid = await request("POST", "/api/chat", { messages });
  assert.deepEqual(valid, { status: 200, body: { reply: "收到", tasks: [] } });

  const invalid = await request("POST", "/api/chat", { messages: messages.slice(0, 2) });
  assert.equal(invalid.status, 400);
  assert.deepEqual(conversations, [messages]);
});
