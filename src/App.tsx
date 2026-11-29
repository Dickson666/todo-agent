import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { localDateString, type Task } from "../shared/task.ts";
import type { ChatMessage } from "../shared/chat.ts";
import { fetchReminders, fetchTasks, requestReply, setTaskDone } from "./chat-client.ts";
import { ChatHistory } from "./ChatHistory.tsx";
import { TaskPanel } from "./TaskPanel.tsx";

/** 主动提醒的轮询间隔。 */
const reminderPollMs = 15_000;
/** 提醒游标存在本地，刷新页面不会把过去的提醒再播一遍。 */
const reminderCursorKey = "xiaoming.reminderCursor";

function readReminderCursor(): number {
  try {
    const value = Number(window.localStorage.getItem(reminderCursorKey));
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  } catch {
    return 0;
  }
}

function writeReminderCursor(cursor: number) {
  try {
    window.localStorage.setItem(reminderCursorKey, String(cursor));
  } catch {
    // 隐私模式下写不了，就退化成「本次会话内记住」。
  }
}

function isSendShortcut(event: KeyboardEvent<HTMLTextAreaElement>) {
  // 中文输入法会用 Enter 确认选词，部分浏览器此时只报告键码 229。
  const composing = event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
  return event.key === "Enter" && !event.shiftKey && !composing;
}

export default function App() {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [tasks, setTasks] = useState<Task[]>([]);
  const [saving, setSaving] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const reminderCursor = useRef(readReminderCursor());
  const today = localDateString(new Date());

  // 刷新页面后聊天记录会丢，但任务在服务端，进来先把清单拉一遍。
  useEffect(() => {
    let active = true;
    fetchTasks()
      .then((list) => {
        if (active) setTasks(list);
      })
      .catch(() => {
        if (active) setError("任务清单加载失败，请稍后刷新页面重试。");
      });
    return () => {
      active = false;
    };
  }, []);

  // 主动提醒由后台调度器生成，这里轮询收件箱，到了就当成小明的消息插进对话。
  useEffect(() => {
    let active = true;
    const poll = async () => {
      try {
        const result = await fetchReminders(reminderCursor.current);
        if (!active) return;
        reminderCursor.current = result.cursor;
        writeReminderCursor(result.cursor);
        if (result.reminders.length === 0) return;
        setMessages((current) => [
          ...current,
          ...result.reminders.map((reminder) => ({
            role: "assistant" as const,
            content: `⏰ ${reminder.message}`,
          })),
        ]);
        // 提醒可能对应刚完成/刚到期变化的任务，顺手把面板刷新一下。
        const list = await fetchTasks();
        if (active) setTasks(list);
      } catch {
        // 轮询失败就等下一次，不打扰用户。
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), reminderPollMs);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  async function send(text: string) {
    const content = text.trim();
    if (!content || pending) return;
    const outgoing: ChatMessage[] = [...messages, { role: "user", content }];
    setMessages(outgoing);
    setDraft("");
    setPending(true);
    setError("");
    try {
      const answer = await requestReply(outgoing);
      setMessages([...outgoing, { role: "assistant", content: answer.reply }]);
      setTasks(answer.tasks);
    } catch (cause) {
      setMessages(messages);
      setDraft(text);
      setError(cause instanceof Error ? `发送失败：${cause.message}` : "发送失败，请重试。");
    } finally {
      setPending(false);
      requestAnimationFrame(() => input.current?.focus());
    }
  }

  async function toggle(task: Task) {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      const updated = await setTaskDone(task, !task.done);
      setTasks((current) => current.map((item) => (item.id === updated.id ? updated : item)));
    } catch (cause) {
      setError(cause instanceof Error ? `更新失败：${cause.message}` : "更新失败，请重试。");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="app">
      <header>
        <img src="/logo.png" alt="" />
        <strong>TokeNow</strong>
        <span>小明智能体</span>
      </header>
      <main>
        <div className="chat">
          <ChatHistory messages={messages} pending={pending} onSelectPrompt={send} />
          <div className="compose">
            {error && (
              <p className="error" role="alert">
                {error}
              </p>
            )}
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void send(draft);
              }}
            >
              <textarea
                aria-label="消息"
                ref={input}
                placeholder="输入消息…"
                rows={2}
                value={draft}
                readOnly={pending}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (isSendShortcut(event)) {
                    event.preventDefault();
                    void send(draft);
                  }
                }}
              />
              <button className="send" disabled={pending || !draft.trim()} aria-label="发送消息">
                ↑
              </button>
            </form>
            <small>Enter 发送 · Shift + Enter 换行 · 右侧清单可直接勾选</small>
          </div>
        </div>
        <TaskPanel
          tasks={tasks}
          today={today}
          busy={saving}
          onToggle={(task) => void toggle(task)}
        />
      </main>
    </div>
  );
}
