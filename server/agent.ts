import type { ChatMessage } from "../shared/chat.ts";
import { formatMoment, formatTaskBoard, localDateString } from "../shared/task.ts";
import { createToolRunner, toolDefinitions } from "./agent-tools.ts";
import { createSemanticScorerFromEnv, type SemanticScorer } from "./embeddings.ts";
import {
  createModelChat,
  ModelConfigurationError,
  type ModelChat,
  type ModelMessage,
} from "./model.ts";
import { buildSystemPrompt } from "./prompt.ts";
import type { SynonymStore } from "./synonym-store.ts";
import { TaskStoreError, type TaskStore } from "./task-store.ts";

// 一次用户消息最多允许几轮「模型 → 工具 → 模型」往返，防止模型反复调用工具停不下来。
// 6 轮够一次口述记 5 件事；到顶了也会把最新清单还给用户。
export const maxToolRounds = 6;
// 只把最近这些消息发给模型：任务状态以清单快照为准，太长的旧对话只会干扰小模型。
const maxHistoryMessages = 24;
const maxMessageChars = 2000;

export interface AgentOptions {
  tasks: TaskStore;
  /** 便于测试注入假的模型调用；不传就用真实的 DeepSeek 客户端。 */
  chat?: ModelChat;
  /**
   * 可选的语义打分（embedding）。不传就按环境变量决定：默认关闭，只用词法匹配。
   * 开了之后也只作为候选分数参与，命中与否仍由 task-ref.ts 的阈值和反问规则决定。
   */
  scorer?: SemanticScorer;
  /** 学到的近义词表；不传就没法用 learn_synonym 记新词。 */
  synonyms?: SynonymStore;
  now?: () => Date;
}

export interface Agent {
  reply(messages: ChatMessage[]): Promise<string>;
  /** 定时器触发的主动提醒：把「该提醒什么」变成一句给用户看的话。 */
  notify(instruction: string): Promise<string>;
}

export function createAgent({
  tasks,
  chat,
  scorer,
  synonyms,
  now = () => new Date(),
}: AgentOptions): Agent {
  const runChat = chat ?? createModelChat();
  const semanticScorer = scorer ?? createSemanticScorerFromEnv();

  return {
    async reply(messages) {
      try {
        return await converse(messages, runChat, tasks, now(), semanticScorer, synonyms);
      } catch (error) {
        console.error("[agent] 处理对话失败", error);
        return describeFailure(error);
      }
    },

    /**
     * 主动提醒：定时器叫醒智能体，让它根据「该提醒什么」写一句给用户看的话。
     * 抛错时由调度器兜底，不会影响其它任务。
     */
    async notify(instruction) {
      return await converse(
        [{ role: "user", content: instruction }],
        runChat,
        tasks,
        now(),
        semanticScorer,
        synonyms,
        { proactive: true },
      );
    },
  };
}

async function converse(
  messages: ChatMessage[],
  runChat: ModelChat,
  tasks: TaskStore,
  at: Date,
  scorer: SemanticScorer | undefined,
  synonyms: SynonymStore | undefined,
  options: { proactive?: boolean } = {},
): Promise<string> {
  const today = localDateString(at);
  const conversation: ModelMessage[] = [
    {
      role: "system",
      content: buildSystemPrompt(tasks.list(), today, options),
    },
    ...toModelMessages(messages, at),
  ];
  const runner = createToolRunner(tasks, today, {
    scorer,
    synonyms,
    userText: messages.at(-1)?.content ?? "",
    now: at,
  });
  let changed = false;
  let listed = false;
  // 主动提醒是一次性的一句话，不要往里面塞清单。
  const showBoard = () => !options.proactive && (changed || listed);

  for (let round = 0; round < maxToolRounds; round += 1) {
    const turn = await runChat({ messages: conversation, tools: toolDefinitions });

    if (turn.toolCalls.length === 0) {
      return withBoard(turn.content.trim(), showBoard(), tasks, today);
    }

    conversation.push({
      role: "assistant",
      content: turn.content.length > 0 ? turn.content : null,
      tool_calls: turn.toolCalls.map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: call.arguments },
      })),
    });

    for (const call of turn.toolCalls) {
      const outcome = await runner.execute(call);
      changed = changed || outcome.changed;
      listed = listed || outcome.listed;
      conversation.push({
        role: "tool",
        tool_call_id: call.id,
        content: JSON.stringify(outcome.payload),
      });
    }
  }

  // 轮数用完还没给出文字：直接把清单给用户，避免什么都不回。
  return withBoard("", showBoard(), tasks, today);
}

/**
 * 用户能看到的消息最多这么多条、每条最多这么长，避免把整段历史塞进模型。
 * 最新那条用户消息前面加 [HH:mm] 时间戳：模型要靠它把「10 分钟后」换算成具体钟点。
 * 历史消息不带时间戳——服务端只知道「现在」，给旧消息打时间戳就是撒谎。
 */
function toModelMessages(messages: ChatMessage[], at: Date): ModelMessage[] {
  const recent = messages.slice(-maxHistoryMessages);
  const stamp = `[${formatMoment(at).slice(11)}]`;
  return recent.map((message, index) => {
    const clipped =
      message.content.length > maxMessageChars
        ? message.content.slice(0, maxMessageChars) + "…"
        : message.content;
    // 历史里的清单是服务端拼上去的，发给模型前去掉，否则它会照着这个格式自己再画一遍。
    const content = stripBoard(clipped);
    const isLatest = index === recent.length - 1 && message.role === "user";
    return { role: message.role, content: isLatest ? `${stamp} ${content}` : content };
  });
}

/** 去掉回复里由服务端追加的清单块（以 📋 开头的那段）。 */
function stripBoard(text: string): string {
  const marker = text.search(/(^|\n)\s*📋/);
  return marker >= 0 ? text.slice(0, marker).trim() : text;
}

/** 模型偶尔会把 [HH:mm] 时间戳抄进回复，去掉。 */
function stripTimestamp(text: string): string {
  return text.replace(/^\s*\[\d{2}:\d{2}\]\s*/, "");
}

function withBoard(text: string, showBoard: boolean, tasks: TaskStore, today: string): string {
  // 模型偶尔会自己照着历史画一遍清单、或者把时间戳抄进回复，这些都由服务端兜底清掉。
  const cleaned = stripTimestamp(stripBoard(text)).trim();
  const body =
    cleaned.length > 0 ? cleaned : showBoard ? "好了，清单已更新。" : "我在的，想记点什么？";
  if (!showBoard) return body;
  return `${body}\n\n${formatTaskBoard(tasks.list(), today)}`;
}

function describeFailure(error: unknown): string {
  if (error instanceof ModelConfigurationError) {
    return "我还没有接入模型：请在项目根目录的 .env 中填写 DEEPSEEK_API_KEY 后重启服务。任务 API（/api/tasks）本身可以正常使用。";
  }
  if (error instanceof TaskStoreError) {
    return "任务清单文件读不出来了，请检查 data/tasks.json 是否损坏。";
  }
  return "抱歉，我这边暂时没能处理这条消息（模型服务不可用），请稍后重试。";
}
