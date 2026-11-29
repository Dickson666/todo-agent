import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { localDateString, type Task } from "../shared/task.ts";
import type { ChatMessage } from "../shared/chat.ts";
import { fetchTasks, requestReply, setTaskDone } from "./chat-client.ts";
import { ChatHistory } from "./ChatHistory.tsx";
import { TaskPanel } from "./TaskPanel.tsx";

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
