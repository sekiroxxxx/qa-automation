import type { ConfirmedStart } from "../../../shared/bridge";
import type { Progress } from "./BuildProgress";
import {
  ResultTable,
  ResultRow,
  VersionStage,
  windowReport,
} from "./CreatorResults";
import type {
  AutomationRecord,
  AutomationTask,
  TargetDiscovery,
  TaskDetail,
} from "@qa/automation-contracts";
import { versionValue, type BuildTaskVersion } from "./BuildVersionTargets";
import { ResultFacts } from "./ExecutionResults";
import {
  automaticTemplateLabel,
  effectiveAgcMaterial,
} from "./automaticBuildDraft";
import { agcSummary } from "./BuildMaterials";

import { statusLabels } from "./presentation";
import { samePath } from "../../../shared/platformPaths.js";

const sameProject = (left: string, right: string) =>
  samePath(
    left,
    right,
    left.includes("\\") ||
      right.includes("\\") ||
      /^[A-Za-z]:/.test(left.trim()) ||
      /^[A-Za-z]:/.test(right.trim())
      ? "win32"
      : "darwin",
  );

type Platform = TargetDiscovery["platforms"][number];
type Artifact = AutomationRecord["artifacts"][number];
type Status = AutomationTask["items"][number]["status"];
const statusPriority: Status[] = [
  "unknown",
  "running",
  "failed",
  "blocked",
  "stopped",
  "pending",
  "skipped",
  "not-applicable",
  "passed",
];

function resultLabel(status: Status) {
  return status === "pending" ? "等待执行" : statusLabels[status];
}

export function AutomaticBuildResults({
  detail,
  confirmed,
  progress,
  version,
  busy,
  openArtifact,
  holdReason,
  retry,
  retryDisabled,
}: {
  detail: TaskDetail;
  confirmed?: ConfirmedStart;
  progress?: Progress;
  version: BuildTaskVersion;
  busy: boolean;
  openArtifact: (artifact: Artifact) => void;
  holdReason: string;
  retry?: () => void;
  retryDisabled: boolean;
}) {
  const { task, record } = detail;
  const { target, actual } = version;
  const material = effectiveAgcMaterial(task.requestedTarget, target);
  const materialChecks = (task.groups ?? [])
    .filter((group) => group.targetItemId === version.id)
    .flatMap((group) =>
      (group.checks ?? [])
        .filter((check) => check.id === "agc.service-config")
        .map((check) => ({ group, check })),
    );
  const discovery = task.discoveries?.find(
    (row) => row.targetItemId === version.id,
  );
  const plan = (
    record?.preview ?? confirmed?.preview
  )?.automaticPlan?.targets.find(
    (row) => row.targetItemId === version.id,
  )?.project;
  const projectPath =
    versionValue(actual?.expectedProjectPath) ||
    (plan?.source === "template" ? plan.expectedProjectPath : "") ||
    versionValue(target.projectPath);
  const actualVersion = versionValue(
    actual?.actualVersion ?? actual?.creatorVersion,
  );
  const receipt = versionValue(actual?.creationReceiptId);
  const actualProject =
    receipt ||
    actual?.verified === true ||
    (actualVersion && !actual?.observedProjectPath)
      ? versionValue(actual?.canonicalProjectPath ?? actual?.projectPath)
      : "";
  const observedProject = versionValue(actual?.observedProjectPath);
  const window = windowReport(actual);
  const template = automaticTemplateLabel(
    plan?.source === "template"
      ? plan.template
      : versionValue(target.template ?? task.requestedTarget.defaultTemplate),
  );
  const reason = versionValue(actual?.reason);
  const discoveryReason =
    discovery?.reason !== reason && discovery?.reason !== holdReason
      ? discovery?.reason
      : undefined;
  const matchedProject =
    !!actualProject && sameProject(actualProject, projectPath);
  return (
    <div className="automatic-result">
      <section className="review-group" aria-label="当前查看的版本">
        {progress && (
          <VersionStage task={task} row={version} progress={progress} />
        )}
        {reason &&
          reason !== holdReason &&
          (progress?.tone === "done" || reason !== progress?.confirmed) && (
            <p className="operation-problem">{reason}</p>
          )}
        {retry && (
          <button
            type="button"
            className="primary"
            disabled={retryDisabled}
            onClick={retry}
          >
            沿用此工程重试
          </button>
        )}
        <details
          className="creator-project-facts"
          open={
            !!(
              observedProject && !sameProject(observedProject, actualProject)
            ) ||
            !!material.path ||
            !!materialChecks.length
          }
        >
          <summary>工程与接入详情</summary>
          <dl className="build-version-facts">
            <div>
              <dt>工程来源</dt>
              <dd>{target.projectPath ? "已有工程" : "新建 · " + template}</dd>
            </div>
            {projectPath && !matchedProject && (
              <div>
                <dt>计划路径</dt>
                <dd className="fullpath">{projectPath}</dd>
              </div>
            )}
            {actualVersion && (
              <div>
                <dt>实际版本</dt>
                <dd>{actualVersion}</dd>
              </div>
            )}
            {actualProject && (
              <div>
                <dt>实际工程</dt>
                <dd className="fullpath">{actualProject}</dd>
              </div>
            )}
            {observedProject &&
              !sameProject(observedProject, actualProject) && (
                <div>
                  <dt>现场观察到的路径</dt>
                  <dd className="fullpath">{observedProject}</dd>
                </div>
              )}
            {window && (
              <div>
                <dt>Creator 窗口</dt>
                <dd>{window}</dd>
              </div>
            )}
            {material.path && (
              <div>
                <dt>AGC 补充文件</dt>
                <dd className="agc-summary">{agcSummary(material)}</dd>
              </div>
            )}
            {materialChecks.map(({ group, check }) => (
              <div key={group.groupId}>
                <dt>AGC 核验</dt>
                <dd className="agc-summary">
                  {materialChecks.length > 1 && group.title + " · "}
                  {[
                    statusLabels[check.status],
                    versionValue(check.actual),
                    check.reason,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </dd>
              </div>
            ))}
          </dl>
        </details>
        {receipt && (
          <details>
            <summary>建项回执</summary>
            <code>{receipt}</code>
          </details>
        )}
      </section>
      <section aria-label="此版本的平台结果">
        <h2>平台结果</h2>
        {(!discovery || discovery.status === "pending") && (
          <p>
            尚未发现平台
            {discoveryReason && " · " + discoveryReason}
          </p>
        )}
        {discovery?.status === "interrupted" && (
          <p className="operation-problem">
            平台发现中断 · 已确认 {discovery.platforms.length} 个平台
            {discoveryReason && " · " + discoveryReason}
          </p>
        )}
        {discovery?.status === "complete" && (
          <p>已发现 {discovery.platforms.length} 个平台</p>
        )}
        {discovery && discovery.platforms.length > 0 && (
          <ResultTable>
            {discovery.platforms.map((platform) => (
              <PlatformResult
                key={version.id + ":" + platform.platformId}
                task={task}
                targetItemId={version.id}
                platform={platform}
                artifacts={record?.artifacts}
                busy={busy}
                openArtifact={openArtifact}
              />
            ))}
          </ResultTable>
        )}
      </section>
    </div>
  );
}

function PlatformResult({
  task,
  targetItemId,
  platform,
  artifacts,
  busy,
  openArtifact,
}: {
  task: AutomationTask;
  targetItemId: string;
  platform: Platform;
  artifacts?: Artifact[];
  busy: boolean;
  openArtifact: (artifact: Artifact) => void;
}) {
  const belongs = (row: { targetItemId?: string; platformId?: string }) =>
    row.targetItemId === targetItemId && row.platformId === platform.platformId;
  const platformGroups = task.groups?.filter(belongs) ?? [];
  const platformItems = task.items.filter(belongs);
  const rows = platform.groups.map((group) => ({
    group,
    result: platformGroups.find((row) => row.groupId === group.groupId),
  }));
  const missing =
    task.lifecycle === "finished"
      ? "未上报结果"
      : task.lifecycle === "unknown"
        ? "结果待核对"
        : "等待执行";
  const status =
    platform.status ??
    statusPriority.find((status) =>
      rows.some((row) => row.result?.status === status),
    );
  const evidence = { artifacts, busy, openArtifact, creator: true };
  if (!rows.length)
    return (
      <ResultRow
        platform={platform.title}
        title="—"
        status={status ?? "unknown"}
        diagnostic={platform.reason || (!status ? missing : undefined)}
      />
    );
  return (
    <>
      {rows.map(({ group, result }) => (
        <ResultRow
          key={group.groupId}
          platform={platform.title}
          title={group.title}
          status={
            result?.status ??
            platform.status ??
            (task.lifecycle === "finished" || task.lifecycle === "unknown"
              ? "unknown"
              : "pending")
          }
          diagnostic={
            result?.reason ?? platform.reason ?? (!result ? missing : undefined)
          }
        >
          <section key={group.groupId} aria-label={group.title + " · 构建结果"}>
            {rows.length > 1 && (
              <h4>
                {group.title} · {result ? resultLabel(result.status) : missing}
              </h4>
            )}
            {result?.reason && (
              <p className="operation-problem">{result.reason}</p>
            )}
            {result && (
              <ResultFacts
                checks={result.checks}
                nativeTasks={result.nativeTasks}
                evidence={result.evidence}
                shared
                {...evidence}
              />
            )}
            {group.expectedItems.map((expected) => {
              const member = platformItems.find(
                (item) =>
                  item.groupId === group.groupId &&
                  item.id === expected.id &&
                  item.instanceId === expected.instanceId &&
                  item.caseId === expected.caseId,
              );
              if (!member)
                return (
                  <p className="hint" key={expected.id}>
                    {missing} · {expected.caseId}
                  </p>
                );
              if (
                !member.reason &&
                !member.checks.length &&
                !member.nativeTasks.length &&
                !member.evidence.length
              )
                return null;
              return (
                <div key={expected.id}>
                  {member.reason && member.reason !== result?.reason && (
                    <p>{member.reason}</p>
                  )}
                  <ResultFacts
                    checks={member.checks}
                    nativeTasks={member.nativeTasks}
                    evidence={member.evidence}
                    {...evidence}
                  />
                </div>
              );
            })}
          </section>
        </ResultRow>
      ))}
    </>
  );
}
