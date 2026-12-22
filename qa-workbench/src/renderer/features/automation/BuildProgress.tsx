import { useState, type ReactNode } from "react";
import type {
  PrepareCasesResult,
  TaskDetail,
  TaskPreview,
} from "@qa/automation-contracts";
import { Dialog } from "../../components/Dialog";
import type { BuildTarget } from "./buildStudioModel";
import { isPreparationStopped, statusLabels } from "./presentation";
import { platformSummary } from "./preparationDiagnostics";

const stages = {
  connect: "启动与接入",
  readiness: "就绪检查",
  cases: "生成用例",
  plan: "编辑与预览",
  build: "执行构建",
  archive: "产物与归档",
};
const stageStates = {
  pending: "待进行",
  active: "进行中",
  wait: "等待 QA",
  done: "已确认",
  reused: "使用快照",
  partial: "部分就绪",
  blocked: "受阻",
  unknown: "待确认",
  stopped: "已停止",
  skipped: "未执行",
  unreported: "暂无单独回报",
};
type Stage = keyof typeof stages;
type Tone = keyof typeof stageStates;
type Milestone = { state: Tone; detail?: string };
export type Progress = {
  stage: Stage;
  tone: Tone;
  current: string;
  confirmed?: string;
  next: string;
  fraction?: number;
  milestones?: Partial<Record<Stage, Milestone>>;
  labels?: Partial<Record<Stage, string>>;
};
export type BuildOperation = "prepare" | "preview" | "start";

function builderVersions(target: BuildTarget | undefined) {
  return [
    typeof target?.builderUiVersion === "string" &&
      "Builder UI " + target.builderUiVersion,
    typeof target?.builderWebVersion === "string" &&
      "Builder Web " + target.builderWebVersion,
  ]
    .filter(Boolean)
    .join(" · ");
}

const readinessPurpose =
  "执行器核对 Builder 页面是否可读，以及原生构建队列是否空闲。";

export function buildDraftProgress({
  target,
  setup,
  fetchLabel,
  selectMultipleVersions,
  hasDefinitions,
  operation,
  failure,
  preparation,
  needsAdoption,
  preview,
  scope,
}: {
  target: BuildTarget;
  setup?: "environment" | "dashboard-version" | "direct-version" | "project";
  fetchLabel: string;
  selectMultipleVersions: boolean;
  hasDefinitions: boolean;
  operation?: BuildOperation;
  failure?: { operation: BuildOperation; reason: string };
  preparation?: PrepareCasesResult;
  needsAdoption?: boolean;
  preview?: TaskPreview;
  scope: number;
}): Progress {
  const project =
    typeof target.projectPath === "string"
      ? target.projectPath.split(/[\\/]/).filter(Boolean).at(-1)
      : undefined;
  const launch =
    target.launchMode === "dashboard"
      ? "通过 Dashboard"
      : target.launchMode === "direct"
        ? "Creator 直启"
        : undefined;
  const desired = [launch, target.version, project].filter(
    (value): value is string => typeof value === "string" && !!value,
  );
  const selectedTarget = desired.length
    ? "本轮目标 · " + desired.join(" · ")
    : undefined;
  const targetResult = preparation?.actualTarget;
  const identity = [
    targetResult?.actualVersion ?? targetResult?.creatorVersion,
    targetResult?.projectPath,
  ].filter((value): value is string => typeof value === "string" && !!value);
  const milestones: Progress["milestones"] = {};
  if (identity.length === 2)
    milestones.connect = { state: "done", detail: identity.join(" · ") };
  if (preparation?.status === "ready" || preparation?.status === "partial") {
    milestones.cases = {
      state: preparation.status === "ready" ? "done" : "partial",
      detail:
        "已读取 " +
        preparation.definitions.length +
        " 个平台的用例 · 构建提交 0 次",
    };
    milestones.readiness = {
      state: preparation.status === "ready" ? "done" : "partial",
      detail: [
        preparation.definitions.length > 0
          ? "已读取 Builder 配置"
          : "执行器未返回可用目录",
        builderVersions(targetResult),
        preparation.status === "partial"
          ? platformSummary(preparation) || preparation.diagnostics[0]?.reason
          : undefined,
      ]
        .filter(Boolean)
        .join(" · "),
    };
  } else if (hasDefinitions) {
    milestones.cases = { state: "reused", detail: "当前可查看已有用例定义" };
  }

  if (operation === "prepare")
    return {
      stage: "connect",
      tone: "active",
      current: "正在接入并获取用例",
      confirmed: selectedTarget,
      next: "等待执行器回报接入结果和 Builder 用例目录",
      milestones: {
        readiness: {
          state: "unreported",
          detail:
            readinessPurpose +
            " 等待执行器回报，检查结果会随用例目录一起返回。",
        },
      },
    };
  const planFailure = failure?.operation === "prepare" ? undefined : failure;
  if (
    operation === "preview" ||
    operation === "start" ||
    planFailure ||
    preview
  ) {
    const planFailed = !!planFailure || preview?.canStart === false;
    return {
      stage: "plan",
      tone: operation ? "active" : planFailed ? "blocked" : "wait",
      current:
        operation === "start"
          ? "正在开始执行"
          : operation === "preview"
            ? "正在校验执行计划"
            : planFailure?.operation === "start"
              ? "开始执行失败"
              : planFailed
                ? "执行计划受阻"
                : "等待 QA 确认开始",
      confirmed:
        planFailure?.reason ??
        (planFailed ? preview?.reason : undefined) ??
        (preview
          ? preview.plannedSubmissions == null
            ? "构建次数待确认"
            : "预计构建 " + preview.plannedSubmissions + " 次"
          : "已选 " + scope + " 组"),
      next: operation
        ? "等待执行器回报"
        : planFailed
          ? "检查诊断并重新预览"
          : "开始执行后，执行器将复核现场并运行所选组合",
      milestones,
    };
  }
  if (!failure && isPreparationStopped(preparation))
    return {
      stage: "connect",
      tone: "stopped",
      current: "已停止获取用例",
      confirmed: selectedTarget,
      next: "需要继续时，重新获取此版本的用例",
      milestones,
    };
  if (failure?.operation === "prepare" || preparation?.status === "failed")
    return {
      stage: "connect",
      tone: "blocked",
      current: "获取用例失败",
      confirmed: selectedTarget,
      next: /CREATOR_PROJECT_NOT_READY|BUILDER_EXTENSION_NOT_READY/.test(
        failure?.reason ?? preparation?.diagnostics[0]?.reason ?? "",
      )
        ? "检查 Creator 是否有未处理的提示或登录已过期，待工程加载完成后再取例"
        : "核对执行器诊断，调整本轮目标后重试",
      milestones: {
        ...milestones,
        readiness: {
          state: "unknown",
          detail: [
            "本次未获得 Builder 就绪确认",
            builderVersions(targetResult),
            !preparation?.diagnostics.length && failure?.reason,
          ]
            .filter(Boolean)
            .join(" · "),
        },
      },
    };
  if (needsAdoption)
    return {
      stage: "cases",
      tone: "wait",
      current: "已读取新目录，等待 QA 确认采用",
      confirmed: milestones.cases?.detail,
      next: "核对新旧用例修订和已有组合",
      milestones,
    };
  if (hasDefinitions)
    return {
      stage: "plan",
      tone: "wait",
      current:
        preparation?.status === "ready"
          ? "用例已就绪，可以配置测试组合"
          : preparation?.status === "partial"
            ? "可以为已读取的平台配置测试组合"
            : "可以继续编辑已保存的测试组合",
      confirmed: milestones.cases?.detail,
      next: scope
        ? "预览本轮构建，核对测试范围"
        : "选择平台，添加组合并设置字段",
      milestones,
    };
  const instruction =
    setup === "environment"
      ? ["选择本轮启动方式", "选择 Creator 直启或通过 Dashboard"]
      : setup === "dashboard-version"
        ? [
            "选择要测试的 Creator 版本",
            selectMultipleVersions
              ? "从 Dashboard 勾选本轮要构建的版本"
              : "选择此目标使用的 Creator 版本",
          ]
        : setup === "direct-version"
          ? ["等待填写 Creator 版本", "确认实际安装版本后选择工程"]
          : setup === "project"
            ? ["等待选择构建工程", "选择工程后接入 Creator 并获取用例"]
            : [
                target.launchMode === "dashboard"
                  ? "等待通过 Dashboard 接入 Creator"
                  : "等待发起 Creator 接入",
                "点击「" + fetchLabel + "」",
              ];
  return {
    stage: "connect",
    tone: "wait",
    current: instruction[0],
    confirmed: setup === "environment" ? undefined : selectedTarget,
    next: instruction[1],
  };
}

export function buildTaskProgress(
  detail: TaskDetail,
  readError: string,
  lastRead?: number,
): Progress {
  const { task, record } = detail;
  const milestones: Progress["milestones"] = {
    plan: { state: "done", detail: "已发起构建任务" },
  };
  const actual = [
    task.actualTarget?.actualVersion ?? task.actualTarget?.creatorVersion,
    task.actualTarget?.projectPath,
  ].filter((value): value is string => typeof value === "string" && !!value);
  if (actual.length === 2)
    milestones.connect = { state: "done", detail: actual.join(" · ") };
  const builder = builderVersions(task.actualTarget);
  if (builder)
    milestones.readiness = {
      state: "unreported",
      detail: "执行器已回报 " + builder,
    };
  const groups = task.groups ?? [];
  const active = groups.find((group) => group.status === "running");
  const done = groups.filter((group) => group.status === "passed").length;
  const confirmed = groups.length
    ? "通过 " + done + " / " + groups.length + " 组"
    : "已处理 " +
      task.counts.completed +
      " / " +
      (task.counts.total ?? "待确认") +
      " 项";
  if (readError || task.lifecycle === "unknown")
    return {
      stage: "build",
      tone: "unknown",
      current: readError ? "进度回报中断" : "执行状态待确认",
      confirmed:
        (lastRead && readError
          ? new Date(lastRead).toLocaleTimeString() + " · "
          : "") +
        task.phase.label +
        " · " +
        confirmed,
      next: readError
        ? "等待工作台重新读取执行器状态"
        : "查看运行诊断和上次回报",
      milestones,
    };
  if (task.lifecycle === "finished") {
    const blocked =
      task.outcome === "blocked" &&
      task.phase.id === "blocked" &&
      !task.actualTarget &&
      !record;
    if (blocked)
      return {
        stage: "build",
        tone: "blocked",
        current: task.phase.label,
        confirmed,
        next: "查看执行诊断和未执行项",
        milestones,
      };
    milestones.build = {
      state:
        task.outcome === "passed"
          ? "done"
          : task.outcome === "stopped"
            ? "stopped"
            : "blocked",
      detail: statusLabels[task.outcome] + " · " + confirmed,
    };
    return {
      stage: "archive",
      tone: record ? "done" : "unknown",
      current: record ? "本轮记录可查看" : "构建已结束，报告暂未回报",
      confirmed: statusLabels[task.outcome] + " · " + confirmed,
      next: record ? "查看每组结果、产物与记录" : "查看已回报的结果与诊断",
      milestones,
    };
  }
  const native = (
    active?.nativeTasks ??
    (!groups.length
      ? task.items
          .filter((item) => item.status === "running")
          .flatMap((item) => item.nativeTasks)
      : [])
  ).find((item) => item.progress !== undefined && item.progress < 1);
  const fraction = task.lifecycle === "stopping" ? undefined : native?.progress;
  return {
    stage: "build",
    tone: "active",
    current:
      (active
        ? "第 " +
          (groups.indexOf(active) + 1) +
          " / " +
          groups.length +
          " 组 · "
        : "") + task.phase.label,
    confirmed: confirmed + (native ? " · 原生任务 " + native.id : ""),
    next:
      task.lifecycle === "stopping"
        ? "等待执行器安全收尾"
        : "等待执行器回报本组结果",
    fraction,
    milestones,
  };
}

function stageStatus(progress: Progress, stage: Stage, order: Stage[]): Tone {
  if (stage === progress.stage) return progress.tone;
  return (
    progress.milestones?.[stage]?.state ??
    (order.indexOf(stage) < order.indexOf(progress.stage)
      ? "unreported"
      : "pending")
  );
}

export function BuildProgressHeader({ progress }: { progress: Progress }) {
  const [detail, setDetail] = useState<Stage>();
  const labels = progress.labels ?? stages;
  const list = Object.keys(labels) as Stage[];
  return (
    <section
      className="build-progress-header"
      aria-label={progress.labels ? "自动构建阶段" : "单版本自动构建进度"}
    >
      <ol>
        {list.map((stage, index) => {
          const tone = stageStatus(progress, stage, list);
          return (
            <li key={stage}>
              <button
                data-tone={tone}
                aria-label={labels[stage] + " · " + stageStates[tone]}
                aria-current={
                  stage === progress.stage &&
                  tone !== "skipped" &&
                  tone !== "pending"
                    ? "step"
                    : undefined
                }
                aria-haspopup="dialog"
                onClick={() => setDetail(stage)}
              >
                <span aria-hidden="true">
                  {tone === "done" ? "✓" : index + 1}
                </span>
                {labels[stage]}
              </button>
            </li>
          );
        })}
      </ol>
      <strong className="build-progress-compact">
        {progress.tone === "pending" || progress.tone === "skipped"
          ? progress.current
          : labels[progress.stage] + " · " + stageStates[progress.tone]}
      </strong>
      <button
        className="text-button"
        aria-haspopup="dialog"
        onClick={() => setDetail(progress.stage)}
      >
        阶段详情
      </button>
      {detail && (
        <Dialog title="本轮阶段详情" onClose={() => setDetail(undefined)}>
          <div className="build-stage-details">
            {list.map((stage) => (
              <details key={stage} open={stage === detail}>
                <summary>
                  {labels[stage]} ·{" "}
                  {stageStates[stageStatus(progress, stage, list)]}
                </summary>
                {stage === progress.stage ? (
                  <p>
                    {progress.current}
                    {progress.confirmed && " · " + progress.confirmed}
                  </p>
                ) : (
                  <p>
                    {progress.milestones?.[stage]?.detail ||
                      (stage === "readiness"
                        ? readinessPurpose + " 当前没有这一阶段的执行器回报。"
                        : "暂无这一阶段的单独回报。")}
                  </p>
                )}
              </details>
            ))}
          </div>
        </Dialog>
      )}
    </section>
  );
}

export function BuildProgressPanel({
  progress,
  actions,
}: {
  progress: Progress;
  actions?: ReactNode;
}) {
  return (
    <section
      className="build-progress-panel"
      aria-label="当前阶段工作区"
      data-tone={progress.tone}
    >
      <div role="status" aria-atomic="true">
        <header>
          <strong>
            {progress.labels?.[progress.stage] ?? stages[progress.stage]}
          </strong>
          <small>{stageStates[progress.tone]}</small>
        </header>
        <h3>
          {progress.current}
          {progress.fraction !== undefined &&
            " · " + Math.round(progress.fraction * 100) + "%"}
        </h3>
        {progress.fraction !== undefined && (
          <progress
            aria-label="当前原生构建进度"
            max={1}
            value={progress.fraction}
          />
        )}
        <dl>
          {progress.confirmed && (
            <div>
              <dt>已确认</dt>
              <dd>{progress.confirmed}</dd>
            </div>
          )}
          {progress.milestones?.readiness?.detail && (
            <div>
              <dt>{progress.labels?.readiness ?? "就绪检查"}</dt>
              <dd>{progress.milestones.readiness.detail}</dd>
            </div>
          )}
          <div>
            <dt>下一步</dt>
            <dd>{progress.next}</dd>
          </div>
        </dl>
      </div>
      {actions && <div className="build-progress-actions">{actions}</div>}
    </section>
  );
}
