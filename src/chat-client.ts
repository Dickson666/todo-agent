import type { ChatMessage } from "../shared/chat.ts";
import type { Task } from "../shared/task.ts";

export interface ChatResult {
  reply: string;
  /** 服务端在这次回复里返回的最新清单，面板直接用它，避免再拉一次导致和回复对不上。 */
  tasks: Task[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function toTasks(value: unknown): Task[] {
  return Array.isArray(value) ? (value as Task[]) : [];
}

function messageOf(body: unknown): string {
  if (isRecord(body) && typeof body.error === "string") return body.error;
  return "服务暂时不可用。";
}

export async function requestReply(messages: ChatMessage[]): Promise<ChatResult> {
  const response = await fetch("/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messages }),
  });
  const body: unknown = await response.json();
  if (response.ok && isRecord(body) && typeof body.reply === "string") {
    return { reply: body.reply, tasks: toTasks(body.tasks) };
  }
  throw new Error(messageOf(body));
}

export async function fetchTasks(): Promise<Task[]> {
  const response = await fetch("/api/tasks");
  const body: unknown = await response.json();
  if (!response.ok) throw new Error(messageOf(body));
  return toTasks(body);
}

export async function setTaskDone(task: Task, done: boolean): Promise<Task> {
  const response = await fetch(`/api/tasks/${encodeURIComponent(task.id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ done }),
  });
  const body: unknown = await response.json();
  if (!response.ok || !isRecord(body)) throw new Error(messageOf(body));
  return body as unknown as Task;
}
