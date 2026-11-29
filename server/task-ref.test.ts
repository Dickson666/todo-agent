import assert from "node:assert/strict";
import { test } from "node:test";
import type { Task } from "../shared/task.ts";
import { normalizeTitle, resolveTaskRef } from "./task-ref.ts";

function task(input: Partial<Task> & { id: string; title: string }): Task {
  return { done: false, ...input };
}

const tasks: Task[] = [
  task({ id: "aaaa1111-1111-1111-1111-111111111111", title: "牛奶盒退掉" }),
  task({ id: "bbbb2222-2222-2222-2222-222222222222", title: "买土豆" }),
  task({ id: "cccc3333-3333-3333-3333-333333333333", title: "交房租" }),
  task({ id: "dddd4444-4444-4444-4444-444444444444", title: "买牛奶" }),
];

function foundTitle(input: Task[], raw: string) {
  const result = resolveTaskRef(input, raw);
  assert.equal(result.kind, "found", `「${raw}」应该命中`);
  return result.kind === "found" ? result : assert.fail();
}

test("id、短 id、清单编号都能定位任务", () => {
  assert.equal(foundTitle(tasks, tasks[1].id).task.title, "买土豆");
  assert.equal(foundTitle(tasks, "#bbbb2222").task.title, "买土豆");
  assert.equal(foundTitle(tasks, "1").via, "ordinal");
  assert.equal(foundTitle(tasks, "3").task.title, "交房租");
});

test("换语序、带口头语、句末完成说法都能命中", () => {
  assert.equal(foundTitle(tasks, "退掉牛奶盒").task.title, "牛奶盒退掉");
  assert.equal(foundTitle(tasks, "帮我退掉牛奶盒吧").task.title, "牛奶盒退掉");
  assert.equal(foundTitle(tasks, "牛奶盒退掉了").task.title, "牛奶盒退掉");
  assert.equal(foundTitle(tasks, "房租交完了").task.title, "交房租");
  assert.equal(foundTitle(tasks, "土豆买了").task.title, "买土豆");
});

test("同义说法归一后命中的是同一件事", () => {
  assert.equal(foundTitle(tasks, "买马铃薯").task.title, "买土豆");
  assert.equal(normalizeTitle("买马铃薯"), normalizeTitle("买土豆"));
});

test("学来的别名优先于相似度，能直接解除歧义", () => {
  // 「牛奶」同时出现在「买牛奶」和「牛奶盒退掉」里，本来是歧义。
  assert.equal(resolveTaskRef(tasks, "牛奶").kind, "ambiguous");

  const withAlias = tasks.map((item) =>
    item.title === "买牛奶" ? { ...item, aliases: ["牛奶"] } : item,
  );
  const result = foundTitle(withAlias, "牛奶");
  assert.equal(result.task.title, "买牛奶");
  assert.equal(result.via, "alias");
});

test("两条任务记了同一个别名时仍然反问，不猜", () => {
  const conflicting = tasks.map((item) =>
    item.title === "买牛奶" || item.title === "买土豆" ? { ...item, aliases: ["买菜"] } : item,
  );
  const result = resolveTaskRef(conflicting, "买菜");
  assert.equal(result.kind, "ambiguous");
});

test("标题精确匹配优先于别名，避免别名改写原本的含义", () => {
  const withAlias = [
    task({ id: "eeee5555-5555-5555-5555-555555555555", title: "买牛奶", aliases: ["酸奶"] }),
    task({ id: "ffff6666-6666-6666-6666-666666666666", title: "酸奶" }),
  ];
  const result = foundTitle(withAlias, "酸奶");
  assert.equal(result.task.id, "ffff6666-6666-6666-6666-666666666666");
  assert.equal(result.via, "title");
});

test("确实对不上时给出最接近的候选，而不是硬凑一条", () => {
  const unrelated = resolveTaskRef(tasks, "订酒店");
  assert.equal(unrelated.kind, "missing");
  assert.deepEqual(unrelated.kind === "missing" ? unrelated.suggestions : [], []);

  // 只共享一部分字、又不是包含关系：给候选让用户确认，但不猜成命中。
  const nearMiss = resolveTaskRef(tasks, "奶盒换新");
  assert.equal(nearMiss.kind, "missing");
  assert.deepEqual(
    nearMiss.kind === "missing" ? nearMiss.suggestions.map((item) => item.title) : [],
    ["牛奶盒退掉"],
  );
});
