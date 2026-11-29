import {
  countTasks,
  effortLabels,
  formatReminderLabel,
  formatTaskWhen,
  isOverdue,
  orderTaskLines,
  priorityLabels,
  taskWindow,
  type Task,
} from "../shared/task.ts";

interface TaskPanelProps {
  tasks: Task[];
  /** 服务器本地日期，用于「今天到期 / 逾期」的标注。 */
  today: string;
  busy: boolean;
  onToggle: (task: Task) => void;
}

export function TaskPanel({ tasks, today, busy, onToggle }: TaskPanelProps) {
  const counts = countTasks(tasks);
  const lines = orderTaskLines(tasks);

  return (
    <aside className="panel" aria-label="任务清单">
      <div className="panel-head">
        <h2>清单</h2>
        <span>
          {counts.pending} 条待办{counts.done > 0 ? ` · ${counts.done} 条已完成` : ""}
        </span>
      </div>

      {lines.length === 0 ? (
        <p className="panel-empty">还没有任务。跟小明说一句「提醒我买牛奶」试试。</p>
      ) : (
        <ul className="panel-list">
          {lines.map((line) => {
            const task = line.task;
            const overdue = isOverdue(task, today);
            const when = formatTaskWhen(task, today);
            const reminder = formatReminderLabel(task);
            const window = taskWindow(task);
            return (
              <li
                key={task.id}
                className={`panel-row${task.done ? " done" : ""}${overdue ? " overdue" : ""}`}
                style={{ paddingLeft: `${8 + line.depth * 18}px` }}
                data-start={window.start}
                data-end={window.end}
              >
                <button
                  type="button"
                  className="panel-check"
                  aria-pressed={task.done}
                  aria-label={`${task.done ? "恢复为待办" : "标记完成"}：${task.title}`}
                  disabled={busy}
                  onClick={() => onToggle(task)}
                >
                  {task.done ? "☑" : "☐"}
                </button>
                <div className="panel-main">
                  <span className="panel-title">{task.title}</span>
                  {(task.priority ?? task.effort ?? when) && (
                    <span className="panel-meta">
                      {task.priority && (
                        <em className={`badge ${task.priority}`}>
                          {priorityLabels[task.priority]}
                        </em>
                      )}
                      {task.effort && <em className="badge">工作量{effortLabels[task.effort]}</em>}
                      {when && <em className={`badge ${overdue ? "overdue" : "due"}`}>{when}</em>}
                      {reminder && (
                        <em className={`badge ${reminder === "不提醒" ? "overdue" : "remind"}`}>
                          {reminder === "不提醒" ? "🔕 " : "⏰ "}
                          {reminder}
                        </em>
                      )}
                    </span>
                  )}
                </div>
                <span className="panel-ordinal">{line.ordinal}</span>
              </li>
            );
          })}
        </ul>
      )}
    </aside>
  );
}
