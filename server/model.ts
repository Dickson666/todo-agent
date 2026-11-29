import OpenAI from "openai";
import type {
  ChatCompletionFunctionTool,
  ChatCompletionMessageParam,
} from "openai/resources/chat/completions";

export const model = process.env.DEEPSEEK_MODEL || "deepseek-flash";

/** 没配置密钥时抛出，便于上层给出「去 .env 填 key」这种可操作的提示。 */
export class ModelConfigurationError extends Error {}

export function getModelClient(): OpenAI {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) throw new ModelConfigurationError("请在 .env 中设置 DEEPSEEK_API_KEY 后重启服务。");
  return new OpenAI({
    apiKey,
    baseURL: "https://api.deepseek.com",
    timeout: 60_000,
    maxRetries: 1,
  });
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface ModelTurn {
  content: string;
  toolCalls: ToolCall[];
}

export interface ModelRequest {
  messages: ChatCompletionMessageParam[];
  tools: ChatCompletionFunctionTool[];
}

export type ModelChat = (request: ModelRequest) => Promise<ModelTurn>;

export type ModelMessage = ChatCompletionMessageParam;

let client: OpenAI | undefined;
let chat: ModelChat | undefined;

/**
 * 懒加载模型调用：没有密钥时服务仍能正常启动、任务 API 仍可用，只有真正聊天时才报错。
 */
export function createModelChat(): ModelChat {
  if (chat) return chat;
  chat = async ({ messages, tools }) => {
    client ??= getModelClient();
    const completion = await client.chat.completions.create({
      model,
      messages,
      tools,
      tool_choice: "auto",
      temperature: 0.2,
    });
    const message = completion.choices[0]?.message;
    if (!message) throw new Error("模型没有返回任何内容。");
    return {
      content: message.content ?? "",
      toolCalls: (message.tool_calls ?? []).flatMap((call) =>
        call.type === "function"
          ? [{ id: call.id, name: call.function.name, arguments: call.function.arguments }]
          : [],
      ),
    };
  };
  return chat;
}
