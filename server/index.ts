import { join } from "node:path";
import { createAgent } from "./agent.ts";
import { createApp } from "./app.ts";
import { createJsonReminderInbox } from "./reminder-inbox.ts";
import { createScheduler, createWebhookChannel, type ReminderChannel } from "./scheduler.ts";
import { createJsonSynonymStore } from "./synonym-store.ts";
import { setLearnedSynonyms } from "./synonyms.ts";
import { createJsonTaskStore } from "./task-store.ts";

const tasks = createJsonTaskStore(join("data", "tasks.json"));
// 学到的近义词每次启动都从磁盘载入，这样「土豆 = 马铃薯」这类知识能跨重启保留。
const synonyms = createJsonSynonymStore(join("data", "synonyms.json"));
setLearnedSynonyms(synonyms.list());

const reminders = createJsonReminderInbox(join("data", "reminders.json"));
const agent = createAgent({ tasks, synonyms });

// 扩展通道：配了 REMINDER_WEBHOOK_URL 就把提醒同时推到外部（硬件、邮件网关、机器人…）。
const channels: ReminderChannel[] = [];
if (process.env.REMINDER_WEBHOOK_URL) {
  channels.push(createWebhookChannel(process.env.REMINDER_WEBHOOK_URL));
}

const scheduler = createScheduler({
  tasks,
  inbox: reminders,
  notify: (instruction) => agent.notify(instruction),
  channels,
});
scheduler.start();

const app = createApp({ reply: agent.reply, tasks, reminders });
const port = Number(process.env.PORT || 3000);
app.listen(port, "127.0.0.1", () => console.log(`小明智能体已启动：http://127.0.0.1:${port}`));
