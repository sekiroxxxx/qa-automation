import { useState, useEffect } from "react";
import type { AutomationTask, TaskRef } from "@qa/automation-contracts";
import type { SavedCollection } from "../../../domain/automation/collections";
import { statusLabels } from "../automation/presentation";
import { isCreatorBuild } from "../automation/buildStudioModel";

export function RunHistory({
  pluginId,
  chainId,
  historyId,
  tasks,
  tasksLoading,
  saved,
  clear,
  openTask,
  importRecord,
}: {
  pluginId: string;
  chainId: string;
  historyId?: string;
  tasks: AutomationTask[];
  tasksLoading: boolean;
  saved: SavedCollection[];
  clear: () => void;
  openTask: (ref: TaskRef) => void;
  importRecord?: () => void;
}) {
  const creatorBuild = isCreatorBuild(pluginId, chainId);
  const [historyMatches, setHistoryMatches] = useState<{
    id: string;
    requests: string[];
    missed: number;
  }>();
  const recordList = tasks.filter(
    (t) => t.pluginId === pluginId && t.chainId === chainId,
  );
  const records = recordList.filter(
    (t) =>
      !historyId ||
      t.collectionId === historyId ||
      (historyMatches?.id === historyId &&
        historyMatches.requests.includes(t.requestId)),
  );
  // A single round may reference multiple revisions. Resolve only when the
  // user opens that revision's history, without restoring any controls.
  const taskIds = JSON.stringify(recordList.map((t) => [t.id, t.requestId]));
  useEffect(() => {
    if (
      !creatorBuild ||
      !historyId ||
      !saved.some((s) => s.collection.id === historyId && s.stable)
    )
      return;
    let cancelled = false;
    setHistoryMatches(undefined);
    void (async () => {
      const requests: string[] = [];
      let missed = 0;
      for (const task of recordList) {
        if (cancelled) return;
        if (task.collectionId === historyId) continue;
        try {
          const { host } = await window.qa.taskDetail({
            pluginId: task.pluginId,
            taskId: task.id,
          });
          const origin = host?.origin;
          if (
            origin?.taskId === task.id &&
            origin.requestId === task.requestId &&
            origin.targets?.some((t) => t.stable?.collectionId === historyId)
          )
            requests.push(task.requestId);
        } catch {
          missed++;
        }
      }
      if (!cancelled) setHistoryMatches({ id: historyId, requests, missed });
    })();
    return () => {
      cancelled = true;
    };
  }, [creatorBuild, historyId, taskIds, saved]);

  const loading =
    tasksLoading ||
    (historyId &&
      historyMatches?.id !== historyId &&
      saved.some((s) => s.collection.id === historyId && s.stable));
  return (
    <section className="studio-editor history-page">
      <div className="section-heading">
        <h1>运行记录</h1>
        <div className="toolbar">
          {historyId && <button onClick={clear}>全部运行记录</button>}
          {importRecord && <button onClick={importRecord}>导入本轮记录</button>}
        </div>
      </div>
      {historyId &&
        historyMatches?.id === historyId &&
        historyMatches.missed > 0 && (
          <p>有 {historyMatches.missed} 条记录的来源未能核对。</p>
        )}
      {records.length ? (
        <div className="history-table">
          <div className="history-labels">
            <span>任务</span>
            <span>开始时间</span>
            <span>执行范围</span>
            <span>状态</span>
            <span />
          </div>
          {records.map((t) => (
            <button
              className="run-row"
              key={t.id}
              onClick={() => openTask({ pluginId: t.pluginId, taskId: t.id })}
            >
              <strong>{t.title}</strong>
              <time>{new Date(t.startedAt).toLocaleString()}</time>
              <span>
                {t.groups?.length ? t.groups.length + " 个组合" : t.phase.label}
              </span>
              <span data-outcome={t.outcome}>
                {statusLabels[t.outcome] || t.phase.label}
              </span>
              <span>查看 ›</span>
            </button>
          ))}
        </div>
      ) : (
        <p role="status">
          {loading ? "正在读取任务记录…" : "当前范围还没有运行记录。"}
        </p>
      )}
    </section>
  );
}
