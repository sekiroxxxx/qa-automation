import type { ReactNode } from "react";
import type { AutomationTask, TaskRef } from "@qa/automation-contracts";
import type { PreparationUse } from "../../../domain/automation/buildDraft";
import { ActionMenu } from "../../components/ActionMenu";
import {
  SessionControls,
  type SessionOwner,
} from "../automation/SessionControls";
import { taskObserver } from "../automation/taskRuntime";
import { refOf, executing, sameRun } from "../automation/taskStatus";

// A queue row, project path or previous preparation alone cannot establish
// who currently controls the window. A live task may own a different reference.
export function ConnectionMenu({
  owner,
  use,
  tasks,
  hostId,
  preparing,
  hostChanged,
  end,
  details,
  check,
  openTask,
  fetchAction,
}: {
  owner?: SessionOwner;
  use?: PreparationUse;
  tasks: AutomationTask[];
  hostId?: string;
  preparing: boolean;
  hostChanged: boolean;
  end: (status: string) => void;
  details: () => void;
  check: () => void;
  openTask: (ref: TaskRef, version?: string) => void;
  fetchAction: ReactNode;
}) {
  if (hostId && owner)
    for (const task of tasks) {
      if (task.pluginId !== "creator-build" || !executing(task)) continue;
      const { detail, error } = taskObserver.get(refOf(task));
      if (
        error ||
        !detail ||
        detail.host?.hostId !== hostId ||
        detail.host.source !== "live" ||
        detail.host.issues.length ||
        !sameRun(task, detail.task) ||
        !executing(detail.task)
      )
        continue;
      const match = detail.task.targetUses?.find(
        (row) =>
          row.state === "connected" &&
          row.sessionId === owner.sessionRef.sessionId,
      );
      if (match)
        return (
          <ActionMenu label="使用中">
            <button onClick={() => openTask(refOf(task), match.targetItemId)}>
              查看关联任务
            </button>
            <button onClick={details}>查看接入详情</button>
          </ActionMenu>
        );
    }
  if (owner && use && !preparing)
    return (
      <SessionControls
        owner={owner}
        targetItemId={use.targetItemId}
        onEnded={end}
        details={details}
      />
    );
  return (
    <ActionMenu
      label={preparing ? "接入中" : use || hostChanged ? "待核对" : "未接入"}
    >
      {use && !use.awaitingResult && <button onClick={check}>核对绑定</button>}
      {!use && !preparing && fetchAction}
      <button onClick={details}>查看接入详情</button>
    </ActionMenu>
  );
}
