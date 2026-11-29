import { join } from "node:path";
import { createAgent } from "./agent.ts";
import { createApp } from "./app.ts";
import { createJsonSynonymStore } from "./synonym-store.ts";
import { setLearnedSynonyms } from "./synonyms.ts";
import { createJsonTaskStore } from "./task-store.ts";

const tasks = createJsonTaskStore(join("data", "tasks.json"));
// 学到的近义词每次启动都从磁盘载入，这样「土豆 = 马铃薯」这类知识能跨重启保留。
const synonyms = createJsonSynonymStore(join("data", "synonyms.json"));
setLearnedSynonyms(synonyms.list());

const agent = createAgent({ tasks, synonyms });
const app = createApp({ reply: agent.reply, tasks });
const port = Number(process.env.PORT || 3000);
app.listen(port, "127.0.0.1", () => console.log(`小明智能体已启动：http://127.0.0.1:${port}`));
