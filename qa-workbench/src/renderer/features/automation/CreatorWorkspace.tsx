import { createContext, useContext, useId, type ReactNode } from "react";
import type { VersionChoice } from "../../../domain/automation/versionChoices";

import { StudioIcon } from "./StudioIcon";
import { versionPreparationLabel } from "./BuildVersionEditor";
import type { TargetCaseDraft } from "../../../domain/automation/targetDrafts";
import {
  versionWindowStatus,
  versionTitle,
  versionProject,
} from "./BuildVersionTargets";
import type { BuildTarget } from "./buildStudioModel";

type Page = "work" | "library" | "history";

// A location within this open workbench, never a persisted session reference.
export type ReportOwner = {
  hostId: string;
  taskId: string;
  requestId: string;
  startedAt: string;
};
export type ReportLocation = ReportOwner & {
  targetItemId: string;
};
export type RetainedReport = ReportOwner & {
  targetItemIds: string[];
};
export function reportWindowKey(owner: ReportOwner, targetItemId: string) {
  return JSON.stringify([
    owner.hostId,
    owner.taskId,
    owner.requestId,
    targetItemId,
  ]);
}
export const ReportNavigation = createContext<{
  restored?: boolean;
  returning?: ReportLocation;
  follow?: (owner: ReportOwner) => void;
  remember?: (report: RetainedReport) => void;
  ended?: ReadonlyMap<string, string>;
  forget?: (key: string, status: string) => void;
  resume?: () => void;
}>({});

export function CreatorNav({
  page,
  go,
  preventResume,
  children,
}: {
  page: Page;
  go: (p: Page) => void;
  preventResume?: boolean;
  children?: ReactNode;
}) {
  const { resume } = useContext(ReportNavigation);
  return (
    <header className="v4-head">
      <div className="workspace-brand">
        <svg
          aria-hidden="true"
          viewBox="0 0 42 42"
          fill="none"
          strokeLinejoin="round"
        >
          <path
            d="M21 2 39 12 21 22 3 12Z"
            fill="#ecde50"
            stroke="#2e2e2c"
            strokeWidth="1.8"
          />
          <path
            d="M3 16 20 25.5V40L3 30.4zM23 25.5 39 16v14.4L23 40z"
            fill="currentColor"
          />
          <path
            d="m28 27 7-4m-7 9 7-4"
            stroke="var(--panel)"
            strokeWidth="1.7"
          />
          <path
            d="m10 8.3 18 10M16 5l18 10"
            stroke="#2e2e2c"
            strokeWidth="1.5"
          />
        </svg>
        <strong>Creator 测试</strong>
      </div>
      <nav aria-label="Creator 测试">
        {(["work", "library", "history"] as const).map((id, i) => (
          <button
            key={id}
            aria-current={page === id ? "page" : undefined}
            onClick={() => go(id)}
          >
            <StudioIcon name={id} />
            {["测试工作区", "稳定用例库", "运行记录"][i]}
          </button>
        ))}
      </nav>
      {children}
      {resume && (
        <button
          className="text-button"
          onClick={resume}
          disabled={preventResume}
          title="回到最近有保留窗口的报告，重新查询现场"
        >
          返回本轮报告
        </button>
      )}
    </header>
  );
}

export function VersionRail({
  rows,
  current,
  select,
  check,
  ready,
  add,
  folded,
  fold,
  children,
  locked,
}: {
  rows: {
    id: string;
    target: BuildTarget;
    choice?: VersionChoice;
    status?: string;
    bucket?: TargetCaseDraft;
  }[];
  current: string;
  select: (id: string) => void;
  check: (id: string, value: boolean) => void;
  ready: () => void;
  add: () => void;
  folded: boolean;
  fold: () => void;
  children?: ReactNode;
  locked: boolean;
}) {
  const id = useId();
  return (
    <section className="v4-versions" aria-label="Creator 版本">
      <header>
        <strong>Creator 版本</strong>
        <small>
          {folded && !locked
            ? "已选 " +
              rows.filter((row) => row.choice?.checked).length +
              "/" +
              rows.length
            : rows.length}
        </small>
        <button
          onClick={fold}
          aria-label={folded ? "展开版本" : "收起版本"}
          aria-expanded={!folded}
        >
          <StudioIcon name={folded ? "next" : "down"} />
        </button>
        {!locked && (
          <>
            <button popoverTarget={id} aria-label="管理版本">
              <StudioIcon name="more" />
            </button>
            <div
              id={id}
              popover="auto"
              className="v4-pop"
              onClick={(event) => event.currentTarget.hidePopover()}
            >
              <button
                onClick={ready}
                title="按工作区可核对的配置选择，最终以执行器预览为准"
              >
                选择就绪版本
              </button>
              {children}
            </div>
            <button onClick={add} aria-label="添加版本">
              <StudioIcon name="plus" />
            </button>
          </>
        )}
      </header>
      <div className="v4-list build-version-list">
        {rows.map((row) => {
          const chosen = current === row.id;
          const title = versionTitle(row.target);
          const project = versionProject(row.target);
          const last = versionWindowStatus(row.bucket?.attempt?.actualTarget);
          const description = [
            title,
            project,
            row.choice?.source === "stable"
              ? "稳定用例"
              : versionPreparationLabel(
                  row,
                  row.bucket,
                  false,
                  "creator-build",
                ),
            last && "上次观察 · " + last,
          ]
            .filter(Boolean)
            .join(" · ");
          if (folded && !chosen) return null;
          return (
            <div className="v4-version" key={row.id} data-current={chosen}>
              {!locked && (
                <input
                  type="checkbox"
                  aria-label={"选入 " + title}
                  checked={!!row.choice?.checked}
                  onChange={(e) => check(row.id, e.target.checked)}
                />
              )}
              <button
                aria-current={chosen || undefined}
                onClick={() => select(row.id)}
                title={description}
              >
                <span>
                  <strong>{title}</strong>
                  <small>
                    {project.split(/[\\/]/).filter(Boolean).at(-1) ||
                      "未选工程"}
                  </small>
                </span>
                <small>
                  {row.choice?.source === "stable"
                    ? "稳定" +
                      (row.choice.binding
                        ? " · r" + row.choice.binding.snapshot.stable.revision
                        : "")
                    : locked
                      ? "原范围"
                      : ""}
                  {(row.choice?.source === "stable" || locked) && <br />}
                  {row.status}
                </small>
              </button>
            </div>
          );
        })}
      </div>
    </section>
  );
}
