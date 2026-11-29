import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createJsonSynonymStore } from "./synonym-store.ts";

async function setup(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "todo-synonyms-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = join(directory, "synonyms.json");
  return { store: createJsonSynonymStore(filename), filename };
}

test("学到的近义词会落盘，重新读取仍然在", async (t) => {
  const { store, filename } = await setup(t);
  assert.deepEqual(store.list(), []);

  assert.deepEqual(store.add("布洛芬", "退烧药"), {
    ok: true,
    pair: { from: "布洛芬", to: "退烧药" },
    added: true,
  });
  assert.deepEqual(store.add("布洛芬", "退烧药"), {
    ok: true,
    pair: { from: "布洛芬", to: "退烧药" },
    added: false,
  });

  assert.deepEqual(createJsonSynonymStore(filename).list(), [{ from: "布洛芬", to: "退烧药" }]);
});

test("同一个词只能有一种标准写法，冲突的词对会被拒绝", async (t) => {
  const { store } = await setup(t);
  assert.equal(store.add("布洛芬", "退烧药").ok, true);

  const conflicting = store.add("布洛芬", "感冒药");
  assert.equal(conflicting.ok, false);
  assert.match(conflicting.ok ? "" : conflicting.reason, /已经记成/);

  // 标准写法不能反过来当别名
  assert.equal(store.add("退烧药", "布洛芬").ok, false);
  assert.equal(store.add("退烧药", "药").ok, false);

  assert.deepEqual(store.list(), [{ from: "布洛芬", to: "退烧药" }]);
});

test("拒绝无意义的词对：同词、太短、内置表已覆盖", async (t) => {
  const { store } = await setup(t);
  assert.equal(store.add("土豆", "土豆").ok, false);
  assert.equal(store.add("药", "药片").ok, false);
  // 「土豆」是内置表里的标准写法，不该再被记成别的别名
  assert.equal(store.add("洋芋头", "土豆").ok, false);
  assert.deepEqual(store.list(), []);
});

test("清单文件损坏时按空表处理，不炸掉服务", async (t) => {
  const { store, filename } = await setup(t);
  await writeFile(filename, "{ 这不是 JSON");
  assert.deepEqual(store.list(), []);
  // 仍然可以继续写入，覆盖掉坏文件
  assert.equal(store.add("布洛芬", "退烧药").ok, true);
});
