import { useState, useEffect } from "react";
import type { AutomationTask, TaskRef } from "@qa/automation-contracts";
import type { SavedCollection } from "../../../domain/automation/collections";
import {
  isStableCase,
  matchesStableRevision,
  type StableCase,
} from "../../../domain/automation/stableCases";
import { statusLabels } from "../automation/presentation";
import { isCreatorBuild } from "../automation/buildStudioModel";
import { checkedDetail, refOf } from "../automation/taskStatus";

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
  const revision =
    historyId && isCreatorBuild(pluginId, chainId)
      ? saved.find(
          (s): s is StableCase =>
            isStableCase(s) && s.collection.id === historyId,
        )
      : undefined;
  const [historyMatches, setHistoryMatches] = useState<{
    key: string;
    taskIds: string[];
    missed: number;
  }>();
  const recordList = tasks.filter(
    (t) => t.pluginId === pluginId && t.chainId === chainId,
  );
  // A single round may reference multiple revisions. Resolve only when the
  // user opens that revision's history, without restoring any controls.
  const candidates = revision
    ? recordList.filter((t) => t.collectionId !== historyId)
    : [];
  const key =
    revision && candidates.length
      ? JSON.stringify([
          pluginId,
          chainId,
          historyId,
          revision.stable.familyId,
          revision.stable.revision,
          candidates.map((t) => [t.id, t.requestId]),
        ])
      : undefined;
  useEffect(() => {
    if (!revision || !key) return;
    let cancelled = false;
    void (async () => {
      const taskIds: string[] = [];
      let missed = 0;
      for (const task of candidates) {
        if (cancelled) return;
        try {
          const ref = refOf(task);
          const { host } = checkedDetail(
            ref,
            await window.qa.taskDetail(ref),
            task.requestId,
          );
          const origin = host?.origin;
          if (
            origin?.chainId === chainId &&
            origin.targets?.some(
              (t) => t.stable && matchesStableRevision(revision, t.stable),
            )
          )
            taskIds.push(task.id);
        } catch {
          missed++;
        }
      }
      if (!cancelled) setHistoryMatches({ key, taskIds, missed });
    })();
    return () => {
      cancelled = true;
    };
  }, [key]);

  const matches =
    key && historyMatches?.key === key ? historyMatches : undefined;
  const records = recordList.filter(
    (t) =>
      !historyId ||
      t.collectionId === historyId ||
      matches?.taskIds.includes(t.id),
  );
  const loading = tasksLoading || (key && !matches);
  return (
    <section className="studio-editor history-page">
      <div className="section-heading">
        <h1>运行记录</h1>
        <div className="toolbar">
          {historyId && <button onClick={clear}>全部运行记录</button>}
          {importRecord && <button onClick={importRecord}>导入本轮记录</button>}
        </div>
      </div>
      {matches && matches.missed > 0 && (
        <p>有 {matches.missed} 条记录的来源未能核对。</p>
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
