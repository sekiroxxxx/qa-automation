import { useSyncExternalStore } from "react";
import type { TaskRef } from "@qa/automation-contracts";
import { taskStarts } from "./taskRuntime";

// A recovery action can only look up the original intent. It never previews,
// starts or restores a command from an imported or historical record.
export function StartRecovery({
  open,
  pluginId,
}: {
  pluginId?: string;
  open: (ref: TaskRef) => void;
}) {
  const notes = useSyncExternalStore(
    taskStarts.subscribe,
    taskStarts.snapshot,
  ).filter((n) => !pluginId || n.ref.pluginId === pluginId);
  if (!notes.length) return null;
  return (
    <aside className="feedback" aria-label="启动回执" aria-live="polite">
      <div className="feedback-message">
        {notes.map(({ ref, reason, task, rejected }) => (
          <div key={ref.pluginId + ":" + ref.requestId + ":" + ref.previewId}>
            <strong>
              {task ? "已找回原任务" : rejected ? "启动未受理" : "启动待核对"}
            </strong>
            {" · "}
            {reason}
            {task ? (
              <button
                onClick={() => {
                  taskStarts.dismiss(ref);
                  open(task);
                }}
              >
                查看原任务
              </button>
            ) : (
              !rejected && (
                <button onClick={() => void taskStarts.check(ref)}>
                  核对原请求
                </button>
              )
            )}
            {(task || rejected) && (
              <button
                aria-label="关闭回执提示"
                onClick={() => taskStarts.dismiss(ref)}
              >
                ×
              </button>
            )}
            <details>
              <summary>技术详情</summary>
              {ref.pluginId} · {ref.chainId} · <code>{ref.requestId}</code>
            </details>
          </div>
        ))}
      </div>
    </aside>
  );
}
