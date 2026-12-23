import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import {
  collectionMembers,
  type CaseDefinition,
  type Collection,
  type TaskPreview,
} from "@qa/automation-contracts";
import { comparisonKeys, SelectedValues } from "./CollectionSnapshot";
import { VerificationPlan } from "./CreatorPlan";
import { statusLabels } from "./presentation";
import type { BuildOrigins } from "./buildStudioModel";
import { memberValues } from "./CollectionSnapshot";
import {
  BuildVersionFacts,
  buildVersionRows,
  versionLabel,
  type VersionPreview,
} from "./BuildVersionTargets";

export function ExecutionPreview({
  plan,
  collection,
  definitions,
  totalGroups,
  byTarget,
  adjust,
  previewReady,
  start,
  startLabel = "开始执行",
  origins,
  stableSource,
  actionHost,
  versioned,
}: {
  plan: TaskPreview;
  collection: Collection;
  definitions: CaseDefinition[];
  totalGroups: number;
  byTarget: boolean;
  adjust: (group?: string, member?: string, targetItemId?: string) => void;
  previewReady: (subset: Collection) => void;
  start: () => void;
  startLabel?: string;
  origins?: BuildOrigins;
  stableSource?: (id?: string) => string;
  actionHost?: HTMLElement | null;
  versioned?: VersionPreview;
}) {
  const region = useRef<HTMLElement>(null);
  useEffect(() => {
    region.current?.focus({ preventScroll: true });
    region.current?.scrollIntoView({ block: "start" });
  }, [plan]);
  const groups = collection.groups;
  const keys = comparisonKeys(collectionMembers(collection));
  const versionRows = versioned
    ? buildVersionRows(versioned.request.target, versioned.descriptor)
    : [];
  const scopedKeys = new Map(
    (versioned?.request.targetDefinitions ?? []).map(({ targetItemId }) => [
      targetItemId,
      comparisonKeys(
        groups
          ?.filter((group) => group.targetItemId === targetItemId)
          .flatMap((group) => group.members) ?? [],
      ),
    ]),
  );
  const creator = plan.pluginId === "creator-build";
  const submissionText =
    plan.plannedSubmissions == null
      ? "构建次数待确认"
      : "预计构建 " + plan.plannedSubmissions + " 次";
  const ready = new Set(
    plan.groups?.filter((g) => g.status === "ready").map((g) => g.groupId),
  );
  function itemRow(item: TaskPreview["items"][number]) {
    const member = groups
      ?.find(
        (g) =>
          g.groupId === item.groupId && g.targetItemId === item.targetItemId,
      )
      ?.members.find((m) => m.instanceId === item.instanceId);
    return (
      <p
        key={item.id}
        className={item.status === "blocked" ? "error-text" : undefined}
      >
        {item.title} ·{" "}
        {item.status === "ready" ? "就绪" : statusLabels[item.status]}{" "}
        {item.reason}
        {member && item.status === "blocked" && (
          <button
            onClick={() =>
              adjust(item.groupId, member.instanceId, item.targetItemId)
            }
          >
            定位受阻成员
          </button>
        )}
      </p>
    );
  }
  function groupRow(
    g: NonNullable<Collection["groups"]>[number],
    index: number,
  ) {
    const verdict = plan.groups?.find(
      (x) => x.groupId === g.groupId && x.targetItemId === g.targetItemId,
    );
    const items = plan.items.filter(
      (item) =>
        item.groupId === g.groupId && item.targetItemId === g.targetItemId,
    );
    const status = verdict?.status ?? "pending";
    return (
      <section
        className="execution-group-result review-group"
        key={g.groupId}
        data-review-group={g.groupId}
        tabIndex={-1}
        aria-label={g.title + " · 组合预览"}
      >
        <div className="review-group-head">
          <h4>
            <span className="group-position">{index + 1}.</span> {g.title}
          </h4>
          <span className={"review-state " + status}>
            {status === "ready" ? "就绪" : statusLabels[status]}
          </span>
          <strong className="group-submissions">
            计划提交 {verdict?.plannedSubmissions ?? "待确认"}
            {verdict?.plannedSubmissions != null && <small> 次</small>}
          </strong>
        </div>
        {verdict?.reason && (
          <p className={status === "blocked" ? "operation-problem" : "hint"}>
            {verdict.reason}
          </p>
        )}
        {verdict?.verification && <VerificationPlan plan={verdict.verification} />}
        {g.members.map((member) => {
          const definitionsForGroup = g.targetItemId
            ? versioned?.request.targetDefinitions?.find(
                (entry) => entry.targetItemId === g.targetItemId,
              )?.definitions
            : definitions;
          const definition = definitionsForGroup?.find(
            (d) =>
              d.id === member.caseId &&
              (!member.caseRevision || member.caseRevision === d.revision),
          );
          return (
            <div className="review-member-values" key={member.instanceId}>
              <strong>{definition?.title || member.caseId}</strong>
              {stableSource && (
                <small className="studio-origin">
                  {stableSource(g.targetItemId)}
                </small>
              )}
              {!stableSource && origins && (
                <small className="studio-origin">
                  {origins[member.instanceId]
                    ? "来自 " +
                      origins[member.instanceId].label +
                      (JSON.stringify(origins[member.instanceId].parameters) !==
                      JSON.stringify(member.parameters)
                        ? " · 保存值 " +
                          memberValues(
                            definition,
                            origins[member.instanceId].parameters,
                          )
                        : "")
                    : "本轮临时"}
                </small>
              )}
              <SelectedValues
                member={member}
                definition={definition}
                keys={
                  stableSource
                    ? Object.keys(member.parameters)
                    : (g.targetItemId
                        ? (scopedKeys.get(g.targetItemId) ?? keys)
                        : keys)(member)
                }
              />
            </div>
          );
        })}
        {items.length > 0 && (
          <details
            className="review-secondary"
            open={items.some((i) => i.status !== "ready")}
          >
            <summary>逐项预检（{items.length}）</summary>
            {items.map(itemRow)}
          </details>
        )}
        <button onClick={() => adjust(g.groupId, undefined, g.targetItemId)}>
          调整此组
        </button>
      </section>
    );
  }
  const actions = (
    <footer className="toolbar review-actions">
      <button onClick={() => adjust()}>返回调整</button>
      {!versioned && groups && ready.size > 0 && ready.size < groups.length && (
        <button
          onClick={() =>
            previewReady({
              ...collection,
              groups: groups.filter((g) => ready.has(g.groupId)),
            })
          }
        >
          仅预览就绪组
        </button>
      )}
      <button className="primary" disabled={!plan.canStart} onClick={start}>
        {startLabel}
      </button>
    </footer>
  );
  return (
    <section
      ref={region}
      tabIndex={-1}
      className="execution-preview review-panel"
      aria-label="执行器确认的计划"
    >
      <header className="review-heading">
        <div>
          <h3>执行器确认的计划</h3>
          <p>
            {creator ? (
              <>
                {versioned && versionRows.length + " 个版本 · "}
                {groups
                  ? groups.length + " 个组合"
                  : "已选 " + plan.selectedCount + " 项"}{" "}
                · {submissionText}
              </>
            ) : (
              <>
                {byTarget ? "按目标选择范围" : "所选成员 " + plan.selectedCount}{" "}
                · 实际展开 {plan.resolvedCount ?? "待确认"} · 计划提交{" "}
                {plan.plannedSubmissions ?? "待确认"}
              </>
            )}
          </p>
        </div>
        {groups && (
          <small>
            本次预览 {groups.length} / {totalGroups} 个组合
          </small>
        )}
      </header>
      {plan.reason && (
        <p className={plan.canStart ? "hint" : "operation-problem"}>
          {plan.reason}
        </p>
      )}
      {versioned
        ? versionRows.map((row, index) => {
            const rows =
              groups?.filter((group) => group.targetItemId === row.id) ?? [];
            const diagnostics = plan.items.filter(
              (item) => item.targetItemId === row.id && !item.groupId,
            );
            return (
              <section
                key={row.id}
                className="review-group build-version-review"
                aria-label={versionLabel(row, index)}
                data-preview-target={row.id}
              >
                <h4>{versionLabel(row, index)}</h4>
                <BuildVersionFacts planned={row.target} />
                {diagnostics.map(itemRow)}
                {rows.length ? (
                  rows.map(groupRow)
                ) : (
                  <p className="hint">本版本未选入执行组</p>
                )}
              </section>
            );
          })
        : groups?.map(groupRow)}
      {plan.items
        .filter(
          (item) =>
            !groups?.some(
              (g) =>
                g.groupId === item.groupId &&
                g.targetItemId === item.targetItemId,
            ) &&
            !versionRows.some(
              (row) => row.id === item.targetItemId && !item.groupId,
            ),
        )
        .map(itemRow)}
      {actionHost ? createPortal(actions, actionHost) : actions}
    </section>
  );
}
