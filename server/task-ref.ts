import { orderTaskLines, shortId, type Task } from "../shared/task.ts";
import { canonicalize } from "./synonyms.ts";

/**
 * 把模型（或 API 调用方）给出的「任务指代」解析成一条具体任务。
 *
 * 用户不会按标题逐字说话：「牛奶盒退掉」可能被说成「退掉牛奶盒」，「买土豆」可能被说成
 * 「买马铃薯」。所以解析顺序是：全 id → 短 id → 展示编号 → 学来的别名 → 归一后精确匹配
 * → 相似度匹配。只有唯一且明显领先的候选才会直接命中；有多个相近候选就返回 ambiguous，
 * 让智能体反问用户。`via` 记录命中的依据，方便在「靠相似度猜中」时把说法学成别名。
 */
export type MatchVia = "id" | "short-id" | "ordinal" | "alias" | "title" | "similar";

export type TaskRef =
  | { kind: "found"; task: Task; via: MatchVia }
  | { kind: "ambiguous"; candidates: Task[] }
  | { kind: "missing"; suggestions: Task[] };

/** 相似度达到这个分数才认为「很可能就是它」。 */
const strongScore = 0.6;
/** 低于这个分数就不值得提给用户（避免「要不要的是这条？」式的乱猜）。 */
const weakScore = 0.3;
/** 第二名离第一名太近时也算歧义。 */
const margin = 0.15;

const quotes = /^["'“”‘’「」『』《》【】]+|["'“”‘’「」『』《》【】]+$/g;

function cleanRef(raw: string): string {
  return raw
    .trim()
    .replace(/^[#＃\s]+/, "")
    .replace(quotes, "")
    .trim();
}

/** 比较任务名时忽略空格、全半角差异、口头语、同义说法和句末标点。 */
export function normalizeTitle(value: string): string {
  return canonicalize(value)
    .replace(/\s+/g, "")
    .replace(/[。．.!！?？~～、,，;；:：]+$/g, "");
}

/** 汉语二元组：拿来做对语序不敏感的相似度。 */
function bigrams(value: string): string[] {
  if (value.length <= 1) return value.length === 1 ? [value] : [];
  const grams: string[] = [];
  for (let index = 0; index < value.length - 1; index += 1) {
    grams.push(value.slice(index, index + 2));
  }
  return grams;
}

/** 二元组 Dice 系数：「退掉牛奶盒」和「牛奶盒退掉」能算出 0.75。 */
export function similarity(left: string, right: string): number {
  if (left === right) return left.length > 0 ? 1 : 0;
  const first = bigrams(left);
  const second = bigrams(right);
  if (first.length === 0 || second.length === 0) return 0;

  const pool = new Map<string, number>();
  for (const gram of first) pool.set(gram, (pool.get(gram) ?? 0) + 1);

  let shared = 0;
  for (const gram of second) {
    const count = pool.get(gram) ?? 0;
    if (count === 0) continue;
    shared += 1;
    pool.set(gram, count - 1);
  }
  return (2 * shared) / (first.length + second.length);
}

/** 综合打分：包含关系算强信号（「牛奶」对「买牛奶」），否则用二元组相似度。 */
function scoreTitle(title: string, wanted: string): number {
  const dice = similarity(title, wanted);
  const shorter = title.length <= wanted.length ? title : wanted;
  const longer = title.length <= wanted.length ? wanted : title;
  const contains = shorter.length >= 2 && longer.includes(shorter) ? 0.8 : 0;
  return Math.max(dice, contains);
}

const found = (task: Task, via: MatchVia): TaskRef => ({ kind: "found", task, via });
const missing = (suggestions: Task[] = []): TaskRef => ({ kind: "missing", suggestions });

/** 任务上是否记过这个说法（学来的别名）。 */
function aliasMatches(task: Task, wanted: string): boolean {
  return (task.aliases ?? []).some((alias) => normalizeTitle(alias) === wanted);
}

export function resolveTaskRef(
  tasks: Task[],
  raw: string,
  semantic?: Map<string, number>,
): TaskRef {
  const ref = cleanRef(raw);
  if (ref.length === 0 || tasks.length === 0) return missing();

  const exactId = tasks.find((task) => task.id.toLowerCase() === ref.toLowerCase());
  if (exactId) return found(exactId, "id");

  // 短 id：至少 4 位十六进制，避免把「123」这种编号当 id 前缀。
  const compact = ref.replace(/[-{}]/g, "").toLowerCase();
  if (/^[0-9a-f]{4,}$/.test(compact)) {
    const hits = tasks.filter((task) =>
      task.id.replace(/[-{}]/g, "").toLowerCase().startsWith(compact),
    );
    if (hits.length === 1) return found(hits[0], "short-id");
    if (hits.length > 1) return { kind: "ambiguous", candidates: hits };
  }

  // 展示编号（1、1.2）：与回复里的清单编号一致。
  if (/^\d+(\.\d+)*$/.test(ref)) {
    const line = orderTaskLines(tasks).find((item) => item.ordinal === ref);
    if (line) return found(line.task, "ordinal");
  }

  const wanted = normalizeTitle(ref);
  if (wanted.length === 0) return missing();

  // 归一后完全一致（含同义词归一，例如「买马铃薯」→「买土豆」）。
  const sameTitle = tasks.filter((task) => normalizeTitle(task.title) === wanted);
  if (sameTitle.length === 1) return found(sameTitle[0], "title");
  if (sameTitle.length > 1) return { kind: "ambiguous", candidates: sameTitle };

  // 学来的别名：用户之前确认过的说法，比相似度更可信。
  const aliased = tasks.filter((task) => aliasMatches(task, wanted));
  if (aliased.length === 1) return found(aliased[0], "alias");
  if (aliased.length > 1) return { kind: "ambiguous", candidates: aliased };

  // 相似度的判定规则抽成一个函数，词法分和语义分都要过同一套阈值。
  const pick = (scored: { task: Task; score: number }[]): TaskRef => {
    const sorted = [...scored].sort((left, right) => right.score - left.score);
    const strong = sorted.filter((entry) => entry.score >= strongScore);

    if (strong.length === 1) {
      const runnerUp = sorted.find((entry) => entry.task.id !== strong[0].task.id)?.score ?? 0;
      if (strong[0].score - runnerUp >= margin || runnerUp < weakScore) {
        return found(strong[0].task, "similar");
      }
      return {
        kind: "ambiguous",
        candidates: [
          strong[0].task,
          ...sorted
            .slice(1)
            .filter((entry) => entry.score >= weakScore)
            .map((entry) => entry.task),
        ],
      };
    }
    if (strong.length > 1) {
      return { kind: "ambiguous", candidates: strong.map((entry) => entry.task) };
    }

    // 没有足够像的：把最接近的几条作为候选交回去，让模型带着选项问用户。
    const nearby = sorted.filter((entry) => entry.score >= weakScore).slice(0, 3);
    return missing(nearby.map((entry) => entry.task));
  };

  // 第一步只用词法分：能给出结论（唯一命中或歧义）就返回，语义层不改动既有判定。
  const lexical = tasks.map((task) => ({
    task,
    score: scoreTitle(normalizeTitle(task.title), wanted),
  }));
  const lexicalResult = pick(lexical);
  if (lexicalResult.kind !== "missing" || !semantic) return lexicalResult;

  // 第二步：词法完全没找到时才叠加语义分。语义层可以给出「唯一命中」，也可以给出「多条
  // 相似、请反问」；但它不能推翻词法已经确定的结论——embedding 分不清「同一实体的不同
  // 叫法」和「同一类事物的不同实体」（牛奶 / 酸奶 余弦也很高）。
  const merged = lexical.map(({ task, score }) => ({
    task,
    score: Math.max(score, semantic.get(task.id) ?? 0),
  }));
  const semanticResult = pick(merged);
  return semanticResult.kind === "missing" ? lexicalResult : semanticResult;
}

/** 把「找不到 / 不唯一」翻译成模型能照着回话的中文提示。 */
export function describeTaskRef(tasks: Task[], ref: TaskRef, raw: string): string {
  if (ref.kind === "ambiguous") {
    const names = ref.candidates
      .map((task) => `${task.title}（#${shortId(task.id, tasks)}）`)
      .join("、");
    return `「${raw}」对应多条任务：${names}。请向用户确认指的是哪一条，不要猜测。`;
  }
  if (ref.kind === "missing" && ref.suggestions.length > 0) {
    const names = ref.suggestions
      .map((task) => `${task.title}（#${shortId(task.id, tasks)}）`)
      .join("、");
    return `清单里没有完全匹配「${raw}」的任务，最接近的是 ${names}。请向用户确认是不是这一条，不要直接改。`;
  }
  return `清单里没有找到「${raw}」。可以调用 list_tasks 查看现有任务，或向用户确认是否需要新建。`;
}
