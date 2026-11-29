import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ChatMessage } from "../shared/chat.ts";
import type { Task } from "../shared/task.ts";
import { createAgent, maxToolRounds, type Agent } from "./agent.ts";
import { createSemanticScorer, type Embedder, type SemanticScorer } from "./embeddings.ts";
import type { ModelChat, ModelRequest } from "./model.ts";
import { createJsonSynonymStore, type SynonymStore } from "./synonym-store.ts";
import { setLearnedSynonyms } from "./synonyms.ts";
import { createJsonTaskStore, type TaskStore } from "./task-store.ts";

interface ScriptStep {
  content?: string;
  calls?: { name: string; args?: unknown }[];
}

/** 用脚本假装模型：每被调用一次就吐下一条预设结果，调用顺序就是断言依据。 */
function scriptedChat(steps: ScriptStep[]) {
  const requests: ModelRequest[] = [];
  let index = 0;
  const chat: ModelChat = async (request) => {
    requests.push(request);
    const step = steps[index];
    index += 1;
    if (!step) throw new Error(`脚本已经用完了（第 ${index} 次模型调用）`);
    return {
      content: step.content ?? "",
      toolCalls: (step.calls ?? []).map((call, position) => ({
        id: `call_${index}_${position}`,
        name: call.name,
        arguments: typeof call.args === "string" ? call.args : JSON.stringify(call.args ?? {}),
      })),
    };
  };
  return { chat, requests };
}

async function setup(
  t: TestContext,
  steps: ScriptStep[],
  options: { now?: () => Date; scorer?: SemanticScorer } = {},
): Promise<{
  agent: Agent;
  store: TaskStore;
  requests: ModelRequest[];
  synonyms: SynonymStore;
}> {
  const directory = await mkdtemp(join(tmpdir(), "todo-agent-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = createJsonTaskStore(join(directory, "tasks.json"));
  const synonyms = createJsonSynonymStore(join(directory, "synonyms.json"));
  // 学到的近义词是模块级状态，每个用例开始和结束都清空，避免互相污染。
  setLearnedSynonyms([]);
  t.after(() => setLearnedSynonyms([]));

  const { chat, requests } = scriptedChat(steps);
  const agent = createAgent({
    tasks: store,
    chat,
    now: options.now,
    scorer: options.scorer,
    synonyms,
  });
  return { agent, store, requests, synonyms };
}

function toolMessages(request: ModelRequest | undefined): string {
  if (!request) return "";
  return request.messages
    .filter((message) => message.role === "tool")
    .map((message) => String(message.content))
    .join("\n");
}

function titles(tasks: Task[]): string[] {
  return tasks.map((task) => task.title);
}

const fixedNow = () => new Date(2026, 2, 5, 9, 0, 0); // 2026-03-05 09:00 本地时间

test("验收对话：创建、查看、完成、删除都能通过对话完成", async (t) => {
  const { agent, store, requests } = await setup(t, [
    // 1. 帮我记一下买牛奶
    { calls: [{ name: "add_task", args: { title: "买牛奶" } }] },
    { content: "好的，已记下「买牛奶」。" },
    // 2. 再记一条取快递
    { calls: [{ name: "add_task", args: { title: "取快递" } }] },
    { content: "又记了一条「取快递」。" },
    // 3. 我有哪些任务？
    { calls: [{ name: "list_tasks", args: {} }] },
    { content: "你现在有两条待办。" },
    // 4. 牛奶买好了
    { calls: [{ name: "set_task_done", args: { tasks: ["买牛奶"] } }] },
    { content: "已把「买牛奶」标记为完成。" },
    // 5. 取快递这条删掉吧
    { calls: [{ name: "delete_tasks", args: { tasks: ["取快递"] } }] },
    { content: "已删除「取快递」。" },
    // 6. 再给我看看清单
    { calls: [{ name: "list_tasks", args: { filter: "pending" } }] },
    { content: "清单里只剩已完成的「买牛奶」。" },
  ]);

  const history: ChatMessage[] = [];
  const say = async (text: string) => {
    history.push({ role: "user", content: text });
    const answer = await agent.reply(history);
    history.push({ role: "assistant", content: answer });
    return answer;
  };

  const first = await say("帮我记一下买牛奶");
  assert.deepEqual(titles(store.list()), ["买牛奶"]);
  assert.match(first, /买牛奶/);

  await say("再记一条取快递");
  assert.deepEqual(titles(store.list()), ["买牛奶", "取快递"]);

  const overview = await say("我有哪些任务？");
  assert.match(overview, /☐ 买牛奶/);
  assert.match(overview, /☐ 取快递/);

  const completed = await say("牛奶买好了");
  assert.deepEqual(
    store.list().map((task) => [task.title, task.done]),
    [
      ["买牛奶", true],
      ["取快递", false],
    ],
  );
  assert.match(completed, /☑ 买牛奶/);
  assert.match(completed, /☐ 取快递/);

  const removed = await say("取快递这条删掉吧");
  assert.deepEqual(titles(store.list()), ["买牛奶"]);
  assert.doesNotMatch(removed, /[☐☑] 取快递/);

  const last = await say("再给我看看清单");
  assert.match(last, /☑ 买牛奶/);
  assert.doesNotMatch(last, /取快递/);

  // 每轮都把最新的清单快照注入 system prompt，模型才知道有哪些任务。
  const systemPrompt = String(requests.at(-1)?.messages[0]?.content);
  assert.match(systemPrompt, /当前清单/);
  assert.match(systemPrompt, /买牛奶/);
});

test("指代不唯一时把候选交给模型反问，不改动任何任务", async (t) => {
  const { agent, store, requests } = await setup(t, [
    { calls: [{ name: "add_task", args: { title: "买牛奶" } }] },
    { calls: [{ name: "add_task", args: { title: "牛奶盒退掉" } }] },
    { content: "记了两条和牛奶有关的事。" },
    { calls: [{ name: "set_task_done", args: { tasks: ["牛奶"] } }] },
    { content: "清单里有「买牛奶」和「牛奶盒退掉」，你说的是哪一条？" },
  ]);

  await agent.reply([{ role: "user", content: "帮我记两条牛奶相关的事" }]);
  const answer = await agent.reply([{ role: "user", content: "牛奶那条搞定了" }]);

  assert.match(answer, /哪一条/);
  assert.match(toolMessages(requests.at(-1)), /对应多条任务/);
  // 反问的同时要把「这是学习时机」提示给模型，调用与否由模型决定
  assert.match(toolMessages(requests.at(-1)), /learn_synonym/);
  assert.match(String(requests.at(-1)?.messages[0]?.content), /反问就是学习时机/);
  assert.deepEqual(
    store.list().map((task) => task.done),
    [false, false],
  );
});

test("同名任务可以再记一条，但会提醒模型清单里已有同名待办", async (t) => {
  const { agent, store, requests } = await setup(t, [
    { calls: [{ name: "add_task", args: { title: "买牛奶" } }] },
    { content: "好的，已记下「买牛奶」。" },
    { calls: [{ name: "add_task", args: { title: "买牛奶" } }] },
    { content: "又加了一条「买牛奶」。" },
  ]);

  await agent.reply([{ role: "user", content: "帮我记一下买牛奶" }]);
  const answer = await agent.reply([{ role: "user", content: "再记一条买牛奶" }]);

  assert.deepEqual(titles(store.list()), ["买牛奶", "买牛奶"]);
  assert.match(toolMessages(requests.at(-1)), /同名待办/);
  assert.match(answer, /买牛奶/);
});

test("新标题与现有待办容易混淆时，工具会带上 title_warnings 提醒模型", async (t) => {
  const { agent, store, requests } = await setup(t, [
    { calls: [{ name: "add_task", args: { title: "买牛奶" } }] },
    { calls: [{ name: "add_task", args: { title: "牛奶盒退掉" } }] },
    { content: "记好了。这两条有点像，以后只说「牛奶」我会分不清，要不要加个区分词？" },
  ]);

  const answer = await agent.reply([{ role: "user", content: "记两件和牛奶有关的事" }]);

  // 服务端只提示、不改名：标题仍是用户原话。
  assert.deepEqual(titles(store.list()), ["买牛奶", "牛奶盒退掉"]);
  assert.match(requests.map(toolMessages).join("\n"), /title_warnings/);
  assert.match(requests.map(toolMessages).join("\n"), /都含有「牛奶」/);
  assert.match(answer, /分不清/);
});

test("用户换语序、加口头语时也能直接命中，不用多一次试错", async (t) => {
  const { agent, store, requests } = await setup(t, [
    { calls: [{ name: "add_task", args: { title: "牛奶盒退掉" } }] },
    { content: "记好了。" },
    // 用户换了个语序，并且带了「帮我…吧」的口头语
    { calls: [{ name: "set_task_done", args: { tasks: ["帮我退掉牛奶盒吧"] } }] },
    { content: "已把「牛奶盒退掉」标记为完成。" },
  ]);

  await agent.reply([{ role: "user", content: "记一条牛奶盒退掉" }]);
  const answer = await agent.reply([{ role: "user", content: "帮我退掉牛奶盒吧" }]);

  assert.equal(store.list()[0].done, true);
  assert.doesNotMatch(toolMessages(requests.at(-1)), /没有完全匹配|没有找到/);
  assert.match(answer, /☑ 牛奶盒退掉/);
});

test("同义说法也能命中同一条任务（土豆 / 马铃薯）", async (t) => {
  const { agent, store } = await setup(t, [
    { calls: [{ name: "add_task", args: { title: "买土豆" } }] },
    { content: "记好了。" },
    { calls: [{ name: "set_task_done", args: { tasks: ["买马铃薯"] } }] },
    { content: "已把「买土豆」标记为完成。" },
  ]);

  await agent.reply([{ role: "user", content: "记一条买土豆" }]);
  await agent.reply([{ role: "user", content: "马铃薯买好了" }]);

  assert.equal(store.list()[0].done, true);
  assert.deepEqual(titles(store.list()), ["买土豆"]);
});

test("确实匹配不上时，工具会给出最接近的候选让模型确认", async (t) => {
  const { agent, store, requests } = await setup(t, [
    { calls: [{ name: "add_task", args: { title: "买牛奶" } }] },
    { content: "记好了。" },
    { calls: [{ name: "set_task_done", args: { tasks: ["退掉牛奶盒"] } }] },
    { content: "清单里没有「牛奶盒」，最接近的是「买牛奶」，你是指这条吗？" },
  ]);

  await agent.reply([{ role: "user", content: "记一条买牛奶" }]);
  const answer = await agent.reply([{ role: "user", content: "退掉牛奶盒" }]);

  assert.equal(store.list()[0].done, false);
  assert.match(toolMessages(requests.at(-1)), /最接近的是/);
  assert.match(answer, /是指这条吗/);
});

test("子任务只有一层：完成父任务会带上未完成的子任务，删父任务删掉整棵子树", async (t) => {
  const { agent, store, requests } = await setup(t, [
    // 一次说三件事
    { calls: [{ name: "add_task", args: { title: "准备旅行" } }] },
    { calls: [{ name: "add_task", args: { title: "订机票", parent: "准备旅行" } }] },
    { calls: [{ name: "add_task", args: { title: "订酒店", parent: "准备旅行" } }] },
    { content: "记好了，两条子任务都挂在「准备旅行」下面。" },
    // 给子任务再加子任务：应该被拒绝
    { calls: [{ name: "add_task", args: { title: "选座", parent: "订机票" } }] },
    { content: "「订机票」已经是子任务，不能再加子任务了。" },
    // 完成父任务
    { calls: [{ name: "set_task_done", args: { tasks: ["准备旅行"] } }] },
    { content: "已把「准备旅行」和它的两个子任务一起标记完成。" },
    // 删父任务
    { calls: [{ name: "delete_tasks", args: { tasks: ["准备旅行"] } }] },
    { content: "已删除「准备旅行」以及它的子任务。" },
  ]);

  await agent.reply([{ role: "user", content: "准备旅行，先记一条订机票、一条订酒店" }]);
  assert.deepEqual(titles(store.list()), ["准备旅行", "订机票", "订酒店"]);
  assert.deepEqual(
    store.list().map((task) => task.parentId),
    [undefined, store.list()[0].id, store.list()[0].id],
  );

  await agent.reply([{ role: "user", content: "订机票下面再加一条选座" }]);
  assert.equal(store.list().length, 3);
  assert.match(toolMessages(requests.at(-1)), /最多一层/);

  const completed = await agent.reply([{ role: "user", content: "旅行准备都搞定了" }]);
  assert.deepEqual(
    store.list().map((task) => task.done),
    [true, true, true],
  );
  assert.match(completed, /子任务/);

  await agent.reply([{ role: "user", content: "把这趟旅行删了吧" }]);
  assert.deepEqual(store.list(), []);
});

test("截止日期：支持「今天到期」查询，非法日期不会写进清单", async (t) => {
  const { agent, store, requests } = await setup(
    t,
    [
      { calls: [{ name: "add_task", args: { title: "交周报", due_date: "2026/3/5" } }] },
      { calls: [{ name: "add_task", args: { title: "交房租", due_date: "2026-03-04" } }] },
      { calls: [{ name: "add_task", args: { title: "健身" } }] },
      { calls: [{ name: "add_task", args: { title: "坏日期", due_date: "2026-02-30" } }] },
      { content: "记好了。" },
      { calls: [{ name: "list_tasks", args: { filter: "today" } }] },
      { content: "今天只有「交周报」到期。" },
    ],
    { now: fixedNow },
  );

  await agent.reply([{ role: "user", content: "帮我记几条任务" }]);
  assert.deepEqual(
    store.list().map((task) => [task.title, task.dueDate]),
    [
      ["交周报", "2026-03-05"],
      ["交房租", "2026-03-04"],
      ["健身", undefined],
    ],
  );

  const answer = await agent.reply([{ role: "user", content: "今天有哪些任务到期？" }]);
  assert.match(String(requests[0].messages[0].content), /今天是 2026-03-05/);
  assert.match(requests.map(toolMessages).join("\n"), /日期「2026-02-30」不存在/);
  // today 过滤只命中今天到期的任务，逾期任务单独标注；回复末尾仍然给出完整清单。
  assert.match(toolMessages(requests.at(-1)), /今天到期：1 条/);
  assert.match(answer, /☐ 交周报 · 今天到期/);
  assert.match(answer, /☐ 交房租 · 昨天逾期/);
});

test("时间和起止区间能通过对话记下来，半截或倒置的时间会被拒绝", async (t) => {
  const { agent, store, requests } = await setup(
    t,
    [
      {
        calls: [
          {
            name: "add_task",
            args: {
              title: "期末考试",
              start_date: "2026-03-10",
              start_time: "09:00",
              due_date: "2026-03-10",
              due_time: "11:00",
            },
          },
        ],
      },
      {
        calls: [
          {
            name: "add_task",
            args: { title: "交周报", due_date: "2026-03-05", due_time: "18:00" },
          },
        ],
      },
      // 只给时间不给日期
      { calls: [{ name: "add_task", args: { title: "半截时间", due_time: "18:00" } }] },
      // 开始晚于结束
      {
        calls: [
          {
            name: "add_task",
            args: {
              title: "倒着的会",
              start_date: "2026-03-10",
              start_time: "15:00",
              due_date: "2026-03-10",
              due_time: "09:00",
            },
          },
        ],
      },
      { content: "记好了。" },
    ],
    { now: fixedNow },
  );

  const answer = await agent.reply([{ role: "user", content: "记两个带时间的事" }]);

  assert.deepEqual(titles(store.list()), ["期末考试", "交周报"]);
  assert.deepEqual(
    [store.list()[0].startTime, store.list()[0].dueTime, store.list()[1].dueTime],
    ["09:00", "11:00", "18:00"],
  );
  // 起-止区间显示成时间段，单点显示成「今天 18:00 到期」
  assert.match(answer, /3 月 10 日 09:00–11:00/);
  assert.match(answer, /今天 18:00 到期/);
  assert.match(toolMessages(requests.at(-1)), /给截止时间的同时要给出截止日期/);
  assert.match(toolMessages(requests.at(-1)), /开始时间不能晚于结束时间/);
});

test("优先级和工作量按用户说法写入，清单里能看出谁更急", async (t) => {
  const { agent, store } = await setup(
    t,
    [
      {
        calls: [{ name: "add_task", args: { title: "改简历", priority: "high", effort: "small" } }],
      },
      { calls: [{ name: "add_task", args: { title: "整理房间", effort: "large" } }] },
      { content: "记好了。" },
    ],
    { now: fixedNow },
  );

  const answer = await agent.reply([
    { role: "user", content: "改简历很急，半小时就能搞定；房间也得收拾" },
  ]);
  assert.deepEqual(
    store.list().map((task) => [task.title, task.priority, task.effort]),
    [
      ["改简历", "high", "small"],
      ["整理房间", undefined, "large"],
    ],
  );
  // 未完成 + 高优先级排在前面，并带上优先级与工作量标注。
  assert.match(answer, /1\. ☐ 改简历 · 高优先级 · 工作量小/);
  assert.match(answer, /2\. ☐ 整理房间 · 工作量大/);
});

test("模型没调工具时只回文字；模型失败和缺密钥都给友好提示", async (t) => {
  const greeting = await setup(t, [{ content: "我在的，今天想先做点什么？" }]);
  const answer = await greeting.agent.reply([{ role: "user", content: "你好" }]);
  assert.equal(answer, "我在的，今天想先做点什么？");

  delete process.env.DEEPSEEK_API_KEY;
  const noKeyStore = (await setup(t, [])).store;
  // 不传 chat：走真实的 DeepSeek 客户端，验证「没配密钥」的降级提示。
  const noKeyAgent = createAgent({ tasks: noKeyStore });
  const noKeyAnswer = await noKeyAgent.reply([{ role: "user", content: "帮我记一下买牛奶" }]);
  assert.match(noKeyAnswer, /DEEPSEEK_API_KEY/);
  assert.deepEqual(noKeyStore.list(), []);

  const broken = await setup(t, []);
  const failing = createAgent({
    tasks: broken.store,
    chat: async () => {
      throw new Error("连接失败：ECONNRESET");
    },
  });
  const failed = await failing.reply([{ role: "user", content: "帮我记一下买牛奶" }]);
  assert.match(failed, /暂时没能处理/);
  assert.doesNotMatch(failed, /ECONNRESET/);
});

test("用户换个词说、确认后记住近义词，下次直接对上", async (t) => {
  const { agent, store, synonyms } = await setup(t, [
    { calls: [{ name: "add_task", args: { title: "买退烧药" } }] },
    { content: "记好了。" },
    // 还没学过近义词：字面完全对不上，工具只能给候选
    { calls: [{ name: "set_task_done", args: { tasks: ["布洛芬"] } }] },
    { content: "清单里没有「布洛芬」，你是指「买退烧药」吗？" },
    // 用户确认后，把「布洛芬」记成「退烧药」这个标准说法
    { calls: [{ name: "learn_synonym", args: { from: "布洛芬", to: "退烧药" } }] },
    { content: "记住了。" },
    // 之后再说「布洛芬」就能直接对上
    { calls: [{ name: "set_task_done", args: { tasks: ["布洛芬"] } }] },
    { content: "已把「买退烧药」标记为完成。" },
  ]);

  await agent.reply([{ role: "user", content: "记一条买退烧药" }]);

  const first = await agent.reply([{ role: "user", content: "布洛芬买好了" }]);
  assert.equal(store.list()[0].done, false);
  assert.match(first, /买退烧药/);

  await agent.reply([{ role: "user", content: "对，布洛芬就是退烧药" }]);
  assert.deepEqual(synonyms.list(), [{ from: "布洛芬", to: "退烧药" }]);

  await agent.reply([{ role: "user", content: "布洛芬买好了" }]);
  assert.equal(store.list()[0].done, true, "学到近义词之后应该直接命中");
});

test("learn_synonym 只接受用户说过的词和清单里真实存在的写法", async (t) => {
  const { agent, synonyms } = await setup(t, [
    { calls: [{ name: "add_task", args: { title: "买土豆" } }] },
    { content: "记好了。" },
    // from 没在用户这句话里出现
    { calls: [{ name: "learn_synonym", args: { from: "洋芋", to: "土豆" } }] },
    // to 不在任何任务标题里
    { calls: [{ name: "learn_synonym", args: { from: "西红柿", to: "番茄" } }] },
    { content: "这两个都没记。" },
  ]);

  await agent.reply([{ role: "user", content: "记一条买土豆" }]);
  await agent.reply([{ role: "user", content: "洋芋和西红柿都记一下" }]);

  assert.deepEqual(synonyms.list(), []);
});

test("开启语义层后能补上表外同义词，但不会推翻词法已有的判定", async (t) => {
  // 用一个「文本 → 向量」表假装 embedding 模型：布洛芬和退烧药同向，牛奶和酸奶也同向。
  const vectors: Record<string, number[]> = {
    布洛芬买好了: [1, 0, 0, 0],
    买退烧药: [0.98, 0.05, 0, 0],
    牛奶买好了: [0, 1, 0, 0],
    买牛奶: [0, 1, 0, 0],
    买酸奶: [0, 0.99, 0, 0],
    乳制品: [0, 1, 0, 0],
  };
  const embedder: Embedder = {
    name: "fake",
    async embed(texts) {
      return texts.map((text) => vectors[text] ?? [0, 0, 0, 1]);
    },
  };
  const scorer = createSemanticScorer(embedder);

  const { agent, store, requests } = await setup(
    t,
    [
      { calls: [{ name: "add_task", args: { title: "买退烧药" } }] },
      { calls: [{ name: "add_task", args: { title: "买牛奶" } }] },
      { calls: [{ name: "add_task", args: { title: "买酸奶" } }] },
      { content: "记好了。" },
      // 「布洛芬」字面上和「买退烧药」毫无重叠，只有语义层能对上
      { calls: [{ name: "set_task_done", args: { tasks: ["布洛芬买好了"] } }] },
      { content: "已标记完成。" },
      // 「牛奶」词法就能唯一定位到「买牛奶」，语义层不该介入把它变成歧义
      { calls: [{ name: "set_task_done", args: { tasks: ["牛奶买好了"] } }] },
      { content: "已标记完成。" },
      // 「乳制品」对两条都同义，应当反问而不是猜
      { calls: [{ name: "set_task_done", args: { tasks: ["乳制品"] } }] },
      { content: "「买牛奶」和「买酸奶」你都指哪一条？" },
    ],
    { scorer },
  );

  await agent.reply([{ role: "user", content: "记三条任务" }]);
  assert.deepEqual(titles(store.list()), ["买退烧药", "买牛奶", "买酸奶"]);

  await agent.reply([{ role: "user", content: "布洛芬买好了" }]);
  const afterFirst = store.list();
  assert.equal(afterFirst[0].done, true, "语义层应把「布洛芬」对到「买退烧药」");
  assert.equal(afterFirst[1].done, false);

  await agent.reply([{ role: "user", content: "牛奶买好了" }]);
  const afterSecond = store.list();
  assert.equal(afterSecond[1].done, true, "词法已能唯一定位时不该被语义层改写");
  assert.equal(afterSecond[2].done, false);

  await agent.reply([{ role: "user", content: "乳制品买好了" }]);
  const afterThird = store.list();
  assert.equal(afterThird[2].done, false, "两条都同义时必须反问");
  assert.match(toolMessages(requests.at(-1)), /对应多条任务/);
});

test("主动提醒：定时器叫醒智能体，只回一句话、不带清单", async (t) => {
  const { agent, requests } = await setup(t, [{ content: "该交周报了，别拖到下班后。" }]);

  const text = await agent.notify("任务「交周报」到点了（2026-03-05 18:00）。提醒用户处理。");

  assert.equal(text, "该交周报了，别拖到下班后。");
  assert.match(String(requests[0]?.messages[0]?.content), /定时器触发的主动提醒/);
  assert.doesNotMatch(text, /📋/);
});

test("「晚点再提醒」把提醒推迟到指定分钟后", async (t) => {
  const { agent, store } = await setup(
    t,
    [
      {
        calls: [
          {
            name: "add_task",
            args: { title: "交周报", due_date: "2026-03-05", due_time: "18:00" },
          },
        ],
      },
      { content: "记好了。" },
      { calls: [{ name: "update_task", args: { task: "交周报", snooze_minutes: 10 } }] },
      { content: "行，18:10 再提醒你。" },
    ],
    { now: fixedNow },
  );

  await agent.reply([{ role: "user", content: "记一条交周报，今天 18 点前" }]);
  await agent.reply([{ role: "user", content: "晚点再提醒我" }]);

  // fixedNow 是 09:00，推迟 10 分钟 → 09:10
  assert.equal(store.list()[0].snoozedUntil, "2026-03-05 09:10");
});

test("只给最新一条用户消息打 [HH:mm] 时间戳，历史消息与 system prompt 不带时刻", async (t) => {
  const { agent, requests } = await setup(t, [{ content: "收到。" }, { content: "收到。" }], {
    now: fixedNow,
  });

  await agent.reply([{ role: "user", content: "帮我记一下买牛奶" }]);
  await agent.reply([
    { role: "user", content: "帮我记一下买牛奶" },
    { role: "assistant", content: "收到。" },
    { role: "user", content: "取快递也记一下" },
  ]);

  const messages = requests.at(-1)?.messages ?? [];
  const system = String(messages[0]?.content);
  // system prompt 只放日期，避免每分钟变一次把前缀缓存打散
  assert.match(system, /今天是 2026-03-05/);
  assert.doesNotMatch(system, /09:0\d/);
  assert.match(system, /\[HH:mm\] 是系统加的时间戳/);

  const users = messages.filter((message) => message.role === "user");
  assert.equal(String(users[0]?.content), "帮我记一下买牛奶");
  assert.equal(String(users[1]?.content), "[09:00] 取快递也记一下");
});

test("模型反复调用工具时会中止在轮数上限，并把清单还给用户", async (t) => {
  const steps: ScriptStep[] = Array.from({ length: maxToolRounds + 3 }, (_, index) => ({
    calls: [{ name: "add_task", args: { title: `任务${index + 1}` } }],
  }));
  const { agent, store, requests } = await setup(t, steps);

  const answer = await agent.reply([{ role: "user", content: "一直加任务" }]);
  assert.equal(requests.length, maxToolRounds);
  assert.equal(store.list().length, maxToolRounds);
  assert.match(answer, /清单/);
});
