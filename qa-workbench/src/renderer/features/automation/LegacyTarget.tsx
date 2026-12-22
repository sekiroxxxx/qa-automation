import { versionTitle } from "./BuildVersionTargets";
import { BuildProgressPanel } from "./BuildProgress";
import { StudioIcon } from "./StudioIcon";
import { type StudioParts } from "./useBuildStudio";
export function LegacyTarget({
  creatorWorkflow,
  creatorBuild,
  preview,
  dashboardVersion,
  platform,
  round,
  chain,
  c,
  creator,
  localUnits,
  setPlatform,
  version,
  units,
  compareEntry,
  editorScroll,
  editor,
  setScene,
  setComparing,
  setTab,
  caseProgress,
  prepareAction,
  setup,
}: StudioParts["legacyTarget"]) {
  return (
    <>
      {" "}
      {!creatorWorkflow && (!creatorBuild || !preview) && (
        <div className="section-heading">
          <div className="studio-platform-heading">
            <span className="studio-device">
              <StudioIcon name="device" />
            </span>
            <div>
              <h2>
                {preview
                  ? "执行计划"
                  : (!dashboardVersion && platform?.title) ||
                    (creatorBuild ? "Creator 构建" : "准备构建用例")}
              </h2>
              <small>
                {round
                  ? (!dashboardVersion && platform?.id) || chain.title
                  : "个人集合 · " + c.title}
                {platform &&
                  !dashboardVersion &&
                  (creator ? " · Builder 配置" : " · 静态用例")}
              </small>
            </div>
          </div>
          {platform && !preview && (
            <div className="toolbar">
              <button
                disabled={creator && !localUnits.length}
                onClick={() => setPlatform(platform.id, false, true)}
              >
                {dashboardVersion
                  ? "仅保留此平台的组合"
                  : creator
                    ? version
                      ? "本版本只测此平台"
                      : "本轮只测此平台"
                    : "只取此平台"}
              </button>
              {creator && units.length >= 2 && (
                <button
                  ref={compareEntry}
                  onClick={() => {
                    editorScroll.current = editor.current?.scrollTop ?? 0;
                    setScene(false);
                    setComparing(true);
                    setTab("edit");
                  }}
                >
                  组合对照
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {!creatorWorkflow &&
        version &&
        !dashboardVersion &&
        (!creatorBuild || !preview) && (
          <p className="hint">正在查看 {versionTitle(version.target)}</p>
        )}
      {!creatorWorkflow &&
        caseProgress &&
        !dashboardVersion &&
        (!creatorBuild || !preview) && (
          <BuildProgressPanel
            progress={caseProgress}
            actions={
              prepareAction ? (
                <>
                  {!setup && (
                    <small>
                      读取实际 Builder 的平台与字段，准备阶段提交 0 次构建。
                    </small>
                  )}
                  {prepareAction}
                </>
              ) : undefined
            }
          />
        )}
    </>
  );
}
