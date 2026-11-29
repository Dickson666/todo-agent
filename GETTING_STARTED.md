# 本地开发指南

## 启动

安装 Node.js 24.12 或更高版本（含 npm）。在终端执行以下命令。

```sh
git clone https://github.com/TokeNow/todo-agent.git
cd todo-agent
npm ci
npm run dev
```

浏览器打开 <http://127.0.0.1:3000>。前后端共用这个地址，修改服务端代码后服务会自动重启。修改聊天界面的 TSX 后，在另一个终端运行 `npm run build` 并刷新页面。若 3000 端口已占用，可以用 `PORT=3001 npm run dev` 指定其他端口（macOS / Linux）。

## 接入 DeepSeek

1. 在项目根目录将 `.env.example` 复制为 `.env`。
2. 在 `.env` 中填写 [DeepSeek 开放平台](https://platform.deepseek.com/) 的 API Key。可通过 `DEEPSEEK_MODEL` 更换模型。
3. 重启开发服务。在服务端使用 [server/model.ts](server/model.ts) 导出的 `getModelClient()` 获取客户端，使用 `model` 读取配置的模型名称。只有发起模型请求才会产生调用费用。

## 代码入口

| 文件                                                 | 用途                                                              |
| ---------------------------------------------------- | ----------------------------------------------------------------- |
| [src/App.tsx](src/App.tsx)                           | 聊天界面，发送当前页面的对话历史并显示回复                        |
| [src/TaskPanel.tsx](src/TaskPanel.tsx)               | 右侧清单面板：按待处理优先排序，可直接勾选完成                    |
| [shared/task.ts](shared/task.ts)                     | 任务模型与展示规则，服务端和前端共用排序、日期与清单格式          |
| [server/index.ts](server/index.ts)                   | 接入智能体与任务存储，启动服务                                    |
| [server/agent.ts](server/agent.ts)                   | 智能体主循环：注入清单快照、执行工具调用、组装回复                |
| [server/prompt.ts](server/prompt.ts)                 | 系统提示词：今天的日期、当前清单、工具说明与工作原则              |
| [server/agent-tools.ts](server/agent-tools.ts)       | 六个工具的 JSON Schema 与执行器（增删改查、学近义词、校验、级联） |
| [server/task-ref.ts](server/task-ref.ts)             | 指代解析：id、编号、归一标题、相似度；歧义则反问                  |
| [server/synonyms.ts](server/synonyms.ts)             | 同义说法归一：内置表 + 学到的近义词，口头语与语序容错             |
| [server/synonym-store.ts](server/synonym-store.ts)   | 学到的近义词落盘（data/synonyms.json），写入前做冲突检查          |
| [server/embeddings.ts](server/embeddings.ts)         | 可选的语义匹配层：默认关闭，embedding 只作候选打分                |
| [server/reminders.ts](server/reminders.ts)           | 提醒时机策略：到点、提前量、区间结束前、不打扰的事件结束后        |
| [server/scheduler.ts](server/scheduler.ts)           | 后台计时进程：到点唤醒模型写一句话，投递到收件箱与扩展通道        |
| [server/reminder-inbox.ts](server/reminder-inbox.ts) | 提醒收件箱：落盘 + 游标，前端轮询读，重启不丢                     |
| [server/model.ts](server/model.ts)                   | 服务端 DeepSeek 客户端与模型配置（懒加载）                        |
| [server/tasks.ts](server/tasks.ts)                   | 任务 API 的输入校验和 HTTP 响应                                   |
| [server/app.ts](server/app.ts)                       | 接收对话历史，调用智能体并挂载任务 API                            |
| [server/task-store.ts](server/task-store.ts)         | 读写本地 JSON 任务清单（含原子批量修改与子任务级联）              |
| [server/openapi.yaml](server/openapi.yaml)           | 任务请求和响应的完整定义                                          |

## 手动验证接口

启动服务后，在另一个终端发送聊天消息。

```sh
curl -sS http://127.0.0.1:3000/api/chat \
  -H 'Content-Type: application/json' \
  -d '{"messages":[{"role":"user","content":"你好"}]}'
```

配好 `DEEPSEEK_API_KEY` 后，回复是模型根据清单真正执行工具调用的结果（例如「好的，已记下「买牛奶」。」），并在末尾附带最新清单；响应形如 `{"reply":"...","tasks":[...]}`，`tasks` 是这次回复之后的最新清单，网页右侧面板直接用它渲染。没有配置密钥时，聊天接口会返回一句提示，任务 API 仍然可用。

后续请求可在 `messages` 中按顺序传入之前的用户消息和小明的回复，再追加最新的用户消息。

创建一条任务，然后检查列表。任务还支持可选的 `priority`（high/medium/low）、`effort`（small/medium/large）、`dueDate`（YYYY-MM-DD）和 `parentId`（子任务，只支持一层）。

```sh
curl -sS http://127.0.0.1:3000/api/tasks \
  -H 'Content-Type: application/json' \
  -d '{"title":"买牛奶","priority":"high","dueDate":"2026-03-05"}'
curl -sS http://127.0.0.1:3000/api/tasks
```

首次创建任务时，服务会在项目根目录创建 `data/tasks.json`。这些任务会保留到下次启动，浏览器中的聊天记录则会在刷新后清空。

## 会学近义词

「土豆」和「马铃薯」是同一个词，但字面上毫无关系。内置同义词表覆盖了常见说法；表外的说法由智能体在对话里学：

1. 用户说「布洛芬买好了」，清单里只有「买退烧药」，智能体反问「你是指「买退烧药」吗？」；
2. 用户确认后，智能体调用 `learn_synonym({from:"布洛芬", to:"退烧药"})`；
3. 服务端校验「布洛芬」确实出现在用户这句话里、「退烧药」确实出现在某条任务标题里，才写进 `data/synonyms.json`；
4. 之后任何任务里的「布洛芬」和「退烧药」都按同一个词处理，重启也保留。

规则：一个词只能有一种标准写法；时间、地点这类限定词不允许记成同义词（否则会把两条不同的任务混成一条）。

## 可选：语义匹配（默认关闭）

任务指代默认走确定性的词法匹配：同义词表、口头语与句末完成说法的归一、语序无关的二元组相似度，再加上从成功指代里学到的别名。它覆盖不了「清单里是「买退烧药」，用户说「布洛芬」」这类表外同义词，需要时再打开这一层：

```sh
# .env 里任选一种
EMBEDDING_PROVIDER=api       # 需要 EMBEDDING_BASE_URL / EMBEDDING_API_KEY / EMBEDDING_MODEL
EMBEDDING_PROVIDER=local     # 需要先 npm i @huggingface/transformers，首次运行下载约 24MB
```

行为约定：embedding 只作候选打分，**不能推翻**词法已经给出的唯一命中或歧义判定；只有词法完全没找到时，它才能补出「命中」或「这多条里是哪一条」的候选。任何下载/网络/接口异常都只记日志并退回词法匹配，不影响聊天。

## 主动提醒

任务可以只带日期，也可以带具体时间点或起-止区间；带时间之后，后台进程会到点把智能体叫醒。

- **时间粒度**：`dueDate`（YYYY-MM-DD）+ 可选 `dueTime`（HH:mm）；起-止事件再加 `startDate` / `startTime` 作为开始，`dueDate` / `dueTime` 作为结束。
- **什么时候提醒**：用户明确说了时间 → 到点提醒（`remindMinutesBefore: 0`）；给了提前量 → 提前提醒；起-止事件默认结束前 10 分钟；事件进行中不能打扰（如考试）→ `quietDuring: true`，改成结束后 5 分钟发一句；只有日期 → 当天早上 9 点。
- **不提醒**：用户说「不用提醒」→ `remind: "off"`；任务已完成也不提醒。
- **晚点再提醒**：用户说「10 分钟后再提醒」→ `update_task` 的 `snooze_minutes`；推迟时刻之前完全不打扰，推迟提醒发出后会把原来那条一并标记为已发，不重复。
- **逾期汇总**：每天早上一句「有 N 条任务已逾期」（关掉提醒的任务不算在内），比逐条催更克制。
- **怎么送到用户手里**：`server/scheduler.ts` 每 30 秒扫一遍，把「该提醒什么」交给模型写一句人话，写进收件箱（`data/reminders.json`）；网页每 15 秒轮询 `GET /api/reminders?after=<cursor>`，把它当成小明的消息插进对话。配了 `REMINDER_WEBHOOK_URL` 时，同一条提醒还会 POST 到那个地址（接硬件、邮件网关、群机器人）。
- **不会重复打扰**：每条提醒有幂等键，存在任务的 `sentReminderKeys` 里，重启也不会重复发；同一分钟的多条会合并成一条；错过超过 6 小时的提醒不再补发（逾期汇总给 12 小时）。

## 本地检查

```sh
npm test
npm run typecheck
npm run lint
npm run fmt:check
npm run build
```

测试使用独立的临时目录。要预览构建产物，先停止开发服务，再运行 `npm start` 并打开同一地址。
