import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { curatedCanonicalOf, normalizeKey, type LearnedSynonym } from "./synonyms.ts";

/**
 * 学到的近义词表，落在 data/synonyms.json。
 *
 * 和任务清单一样用「临时文件 + rename」原子替换。写入前做冲突检查：
 * 一个词只能有一种标准写法，避免越学越乱。
 */

const storedPair = z.object({ from: z.string().min(1), to: z.string().min(1) });
const storedPairs = z.array(storedPair);

const maxPairs = 200;

export type AddOutcome =
  | { ok: true; pair: LearnedSynonym; added: boolean }
  | { ok: false; reason: string };

export interface SynonymStore {
  list(): LearnedSynonym[];
  add(from: string, to: string): AddOutcome;
}

export function createJsonSynonymStore(filename: string): SynonymStore {
  function list(): LearnedSynonym[] {
    if (!existsSync(filename)) return [];
    try {
      return storedPairs.parse(JSON.parse(readFileSync(filename, "utf8")));
    } catch (cause) {
      console.warn(`[synonyms] ${filename} 无法解析，本次按空表处理`, cause);
      return [];
    }
  }

  function save(pairs: LearnedSynonym[]) {
    mkdirSync(dirname(filename), { recursive: true });
    const temporary = filename + ".tmp";
    writeFileSync(temporary, JSON.stringify(pairs, null, 2) + "\n");
    renameSync(temporary, filename);
  }

  return {
    list,

    add(from, to) {
      const left = from.trim().slice(0, 40);
      const right = to.trim().slice(0, 40);
      const leftKey = normalizeKey(left);
      const rightKey = normalizeKey(right);

      if (leftKey.length < 2 || rightKey.length < 2) {
        return { ok: false, reason: "两个词都至少要 2 个字才值得记。" };
      }
      if (leftKey === rightKey) {
        return { ok: false, reason: `「${left}」和「${right}」是同一个词，不用记。` };
      }

      const existing = list();
      const sameLeft = existing.find((pair) => normalizeKey(pair.from) === leftKey);
      if (sameLeft) {
        if (normalizeKey(sameLeft.to) === rightKey) {
          return { ok: true, pair: sameLeft, added: false };
        }
        return {
          ok: false,
          reason: `「${sameLeft.from}」已经记成「${sameLeft.to}」了，不能同时记成别的。`,
        };
      }
      if (existing.some((pair) => normalizeKey(pair.to) === leftKey)) {
        return { ok: false, reason: `「${left}」本身已经是某个标准写法，不能把它当别名。` };
      }
      if (existing.some((pair) => normalizeKey(pair.from) === rightKey)) {
        return { ok: false, reason: `「${right}」自己也是个别名，请直接记成它的标准写法。` };
      }
      if (curatedCanonicalOf(rightKey) !== undefined) {
        return { ok: false, reason: `内置同义词表里「${right}」已经有标准写法，不用再记。` };
      }
      if (existing.length >= maxPairs) {
        return {
          ok: false,
          reason: "学到的同义词已经到上限（200 条），先清理 data/synonyms.json。",
        };
      }

      const pair = { from: left, to: right };
      save([...existing, pair]);
      return { ok: true, pair, added: true };
    },
  };
}
