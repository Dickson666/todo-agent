import assert from "node:assert/strict";
import { test } from "node:test";
import type { Task } from "../shared/task.ts";
import {
  cosineSimilarity,
  createEmbedderFromEnv,
  createSemanticScorer,
  providerFromEnv,
  semanticScore,
  type Embedder,
} from "./embeddings.ts";

function task(id: string, title: string): Task {
  return { id, title, done: false };
}

/** 用一张「文本 → 向量」表假装 embedding 模型，测试里不碰网络。 */
function fakeEmbedder(vectors: Record<string, number[]>) {
  const calls: string[][] = [];
  const embedder: Embedder = {
    name: "fake",
    async embed(texts) {
      calls.push(texts);
      return texts.map((text) => vectors[text] ?? [0, 0, 0, 1]);
    },
  };
  return { embedder, calls };
}

test("余弦相似度与打分映射", () => {
  assert.equal(cosineSimilarity([1, 0], [1, 0]), 1);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  assert.equal(cosineSimilarity([1, 0], [1]), 0);
  assert.equal(cosineSimilarity([0, 0], [1, 0]), 0);

  // 0.55 以下算「不像」，0.9 以上算「很像」，中间线性过渡，最后钳到 0-1。
  assert.equal(semanticScore(0.5), 0);
  assert.equal(semanticScore(0.95), 1);
  assert.equal(semanticScore(0.725).toFixed(2), "0.50");
  assert.equal(semanticScore(Number.NaN), 0);
});

test("默认关闭：没有配置环境变量时不创建 embedding 实现", () => {
  const saved = process.env.EMBEDDING_PROVIDER;
  delete process.env.EMBEDDING_PROVIDER;
  assert.equal(providerFromEnv(), "none");
  assert.equal(createEmbedderFromEnv(), undefined);
  assert.equal(providerFromEnv("local"), "local");
  assert.equal(providerFromEnv(" API "), "api");
  assert.equal(providerFromEnv("随便写的"), "none");
  if (saved !== undefined) process.env.EMBEDDING_PROVIDER = saved;
});

test("api 方式缺少密钥时退回词法匹配，而不是抛错", () => {
  const saved = { provider: process.env.EMBEDDING_PROVIDER, key: process.env.EMBEDDING_API_KEY };
  process.env.EMBEDDING_PROVIDER = "api";
  delete process.env.EMBEDDING_API_KEY;
  assert.equal(createEmbedderFromEnv(), undefined);
  if (saved.provider === undefined) delete process.env.EMBEDDING_PROVIDER;
  else process.env.EMBEDDING_PROVIDER = saved.provider;
  if (saved.key !== undefined) process.env.EMBEDDING_API_KEY = saved.key;
});

test("打分器会缓存标题向量，只给新标题和查询本身算一次", async () => {
  const { embedder, calls } = fakeEmbedder({
    买牛奶: [1, 0, 0, 0],
    取快递: [0, 1, 0, 0],
    牛奶: [0.98, 0.1, 0, 0],
  });
  const scorer = createSemanticScorer(embedder);
  const tasks = [task("1", "买牛奶"), task("2", "取快递")];

  const first = await scorer.score("牛奶", tasks);
  assert.deepEqual(calls[0], ["牛奶", "买牛奶", "取快递"]);
  assert.ok((first.get("1") ?? 0) > 0.9);
  assert.equal(first.get("2"), 0);

  // 第二次：标题都缓存过，只嵌入查询。
  await scorer.score("牛奶", tasks);
  assert.deepEqual(calls[1], ["牛奶"]);
  assert.equal(calls.length, 2);
});

test("打分器对异常输入保持安静：空候选直接返回空表", async () => {
  const { embedder, calls } = fakeEmbedder({});
  const scorer = createSemanticScorer(embedder);
  assert.equal((await scorer.score("随便说点什么", [])).size, 0);
  assert.equal(calls.length, 0);
});
