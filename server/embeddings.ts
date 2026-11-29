import type { Task } from "../shared/task.ts";

/**
 * 可选的向量检索层。
 *
 * 指代解析的第一道是确定性的词法匹配（同义词表、语序无关的二元组相似度），它覆盖不了
 * 「表外同义词」：清单里是「买退烧药」，用户说「布洛芬买好了」。这一层用 embedding 补召回，
 * 但**只作为候选打分**参与，最终是否命中仍然由 task-ref.ts 的阈值和「多候选就反问」决定：
 * embedding 分不清「同一实体的不同叫法」和「同一类事物的不同实体」（牛奶 / 酸奶 余弦也很高），
 * 所以它不能单独决定改哪条任务。
 *
 * 默认关闭（EMBEDDING_PROVIDER 未设置 = none），不装任何依赖；需要时再打开。
 */

/** 余弦相似度；维度不一致或向量为空时返回 0。 */
export function cosineSimilarity(left: number[], right: number[]): number {
  if (left.length === 0 || left.length !== right.length) return 0;
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    dot += left[index] * right[index];
    leftNorm += left[index] * left[index];
    rightNorm += right[index] * right[index];
  }
  if (leftNorm === 0 || rightNorm === 0) return 0;
  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm));
}

/**
 * 把余弦换算成和词法打分同一量纲的 0-1 分数，供 task-ref.ts 直接比较。
 * 经验区间：同一实体的不同说法约 0.75 以上，同一类不同实体约 0.5-0.7，无关的 0.3 以下。
 * 换模型时应该用一组对照集重新校准这两个常数（见 server/embeddings.test.ts 的思路）。
 */
export function semanticScore(cosine: number): number {
  const low = 0.55;
  const high = 0.9;
  if (!Number.isFinite(cosine)) return 0;
  return Math.min(1, Math.max(0, (cosine - low) / (high - low)));
}

export interface Embedder {
  readonly name: string;
  embed(texts: string[]): Promise<number[][]>;
}

/** 一次「用户说法 × 候选任务」的语义打分，结果以任务 id 为键。 */
export interface SemanticScorer {
  readonly name: string;
  score(query: string, candidates: Task[]): Promise<Map<string, number>>;
}

/** 候选太多时没必要算语义分，直接退回词法。 */
const maxCandidates = 200;
const maxCachedTitles = 500;

export function createSemanticScorer(embedder: Embedder): SemanticScorer {
  const cached = new Map<string, number[]>();

  function remember(title: string, vector: number[]) {
    if (cached.size >= maxCachedTitles) {
      const oldest = cached.keys().next();
      if (!oldest.done) cached.delete(oldest.value);
    }
    cached.set(title, vector);
  }

  return {
    name: embedder.name,

    async score(query, candidates) {
      const scores = new Map<string, number>();
      if (candidates.length === 0 || candidates.length > maxCandidates) return scores;

      const missing = candidates.map((task) => task.title).filter((title) => !cached.has(title));
      const texts = [query, ...missing];
      const vectors = await embedder.embed(texts);
      if (vectors.length !== texts.length) throw new Error("embedding 返回数量与输入不一致");

      const [queryVector, ...rest] = vectors;
      missing.forEach((title, index) => remember(title, rest[index]));

      for (const task of candidates) {
        const vector = cached.get(task.title);
        if (vector) scores.set(task.id, semanticScore(cosineSimilarity(queryVector, vector)));
      }
      return scores;
    },
  };
}

export type EmbeddingProvider = "none" | "local" | "api";

export function providerFromEnv(
  value: string | undefined = process.env.EMBEDDING_PROVIDER,
): EmbeddingProvider {
  const normalized = (value ?? "none").trim().toLowerCase();
  if (normalized === "none" || normalized === "local" || normalized === "api") return normalized;
  console.warn(`[embeddings] 无法识别的 EMBEDDING_PROVIDER=${value}，按 none 处理。`);
  return "none";
}

/** 按环境变量创建 embedding 实现；没配置或配置不全时返回 undefined（= 只用词法匹配）。 */
export function createEmbedderFromEnv(): Embedder | undefined {
  switch (providerFromEnv()) {
    case "api":
      return apiEmbedder();
    case "local":
      return localEmbedder();
    default:
      return undefined;
  }
}

export function createSemanticScorerFromEnv(): SemanticScorer | undefined {
  const embedder = createEmbedderFromEnv();
  return embedder ? createSemanticScorer(embedder) : undefined;
}

/**
 * OpenAI 兼容的 embeddings 接口（硅基流动、OpenAI 等都可以）。
 * 需要 EMBEDDING_BASE_URL、EMBEDDING_API_KEY，可选 EMBEDDING_MODEL。
 */
function apiEmbedder(): Embedder | undefined {
  const apiKey = process.env.EMBEDDING_API_KEY;
  const baseURL = (process.env.EMBEDDING_BASE_URL || "https://api.openai.com/v1").replace(
    /\/+$/,
    "",
  );
  const model = process.env.EMBEDDING_MODEL || "text-embedding-3-small";
  if (!apiKey) {
    console.warn("[embeddings] 缺少 EMBEDDING_API_KEY，退回纯词法匹配。");
    return undefined;
  }
  return {
    name: `api:${model}`,
    async embed(texts) {
      const response = await fetch(`${baseURL}/embeddings`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model, input: texts }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error(`embedding 接口返回 ${response.status}`);
      const body: unknown = await response.json();
      const data =
        typeof body === "object" &&
        body !== null &&
        Array.isArray((body as { data?: unknown }).data)
          ? (body as { data: { embedding?: unknown }[] }).data
          : [];
      const vectors = data.map((item) => (Array.isArray(item.embedding) ? item.embedding : []));
      if (vectors.length !== texts.length || vectors.some((vector) => vector.length === 0)) {
        throw new Error("embedding 返回的数据不完整");
      }
      return vectors as number[][];
    },
  };
}

/**
 * 本地小模型（默认 bge-small-zh-v1.5，约 24MB）。需要先安装：
 *   npm i @huggingface/transformers
 * 首次使用会下载模型；下载失败只会在日志里提示，不影响聊天。
 */
function localEmbedder(): Embedder | undefined {
  const model = process.env.EMBEDDING_MODEL || "Xenova/bge-small-zh-v1.5";
  type Extractor = (
    texts: string[],
    options: { pooling: "mean"; normalize: boolean },
  ) => Promise<{ tolist(): number[][] }>;
  let extractor: Promise<Extractor> | undefined;

  async function load(): Promise<Extractor> {
    // 用变量做动态 import：没装这个可选依赖时不会影响类型检查，运行时才报错。
    const moduleName = "@huggingface/transformers";
    const module = (await import(moduleName)) as unknown as {
      pipeline: (task: string, model: string, options: { dtype: string }) => Promise<Extractor>;
    };
    return module.pipeline("feature-extraction", model, { dtype: "q8" });
  }

  return {
    name: `local:${model}`,
    async embed(texts) {
      extractor ??= load().catch((error: unknown) => {
        extractor = undefined;
        throw error;
      });
      const run = await extractor;
      const output = await run(texts, { pooling: "mean", normalize: true });
      return output.tolist();
    },
  };
}
