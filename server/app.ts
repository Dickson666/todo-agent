import { resolve } from "node:path";
import express, { type ErrorRequestHandler } from "express";
import { chatRequestSchema, type ChatMessage } from "../shared/chat.ts";
import type { ReminderInbox } from "./reminder-inbox.ts";
import { publicTasks, TaskStoreError, type TaskStore } from "./task-store.ts";
import { taskRouter } from "./tasks.ts";

interface AppDependencies {
  reply(messages: ChatMessage[]): Promise<string>;
  tasks: TaskStore;
  /** 主动提醒的收件箱；不传就没有提醒接口。 */
  reminders?: ReminderInbox;
}

export function createApp({ reply, tasks, reminders }: AppDependencies) {
  const app = express();
  app.use(express.json({ limit: "1mb" }));

  // 回复和最新清单一起返回：前端面板和对话内容来自同一次读写，不会对不上。
  app.post("/api/chat", async (req, res) => {
    const input = chatRequestSchema.safeParse(req.body);
    if (!input.success) {
      return res.status(400).json({ error: "请提供对话记录，并以用户消息结尾。" });
    }
    const answer = await reply(input.data.messages);
    res.json({ reply: answer, tasks: publicTasks(tasks.list()) });
  });

  // 前端轮询这里拿主动提醒：?after=<上次拿到的 seq>。
  app.get("/api/reminders", (req, res) => {
    if (!reminders) return res.json({ reminders: [], cursor: 0 });
    const raw = Number(req.query.after ?? 0);
    const after = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
    const list = reminders.since(after);
    res.json({ reminders: list, cursor: list.at(-1)?.seq ?? after });
  });

  app.use("/api/tasks", taskRouter(tasks));
  app.use("/api", (_req, res) => res.status(404).json({ error: "接口不存在。" }));
  app.use(handleApiError);

  app.use(express.static(resolve("public")));
  app.get("/assets/chat.js", (_req, res) => res.sendFile(resolve("dist/chat.js")));
  return app;
}

const handleApiError: ErrorRequestHandler = (error, _req, res, _next) => {
  if (error.type === "entity.parse.failed") {
    return res.status(400).json({ error: "请求需要使用有效的 JSON。" });
  }
  if (error.type === "entity.too.large") {
    return res.status(413).json({ error: "对话太长，请刷新后开始新的对话。" });
  }
  if (error instanceof TaskStoreError) {
    return res.status(500).json({ error: "任务清单文件损坏，请检查 data/tasks.json。" });
  }
  console.error(error);
  res.status(500).json({ error: "服务暂时无法处理请求，请稍后重试。" });
};
