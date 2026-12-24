import { Segmented } from "../../components/Controls";
import { BuildEnvironment } from "./BuildEnvironment";
import { AutomaticBuildSettings } from "./AutomaticBuildStudio";
import { freshVersionTarget } from "./BuildVersionEditor";
import { versionTitle, versionValue } from "./BuildVersionTargets";
import { BuildProgressPanel } from "./BuildProgress";
import { isPreparationStopped } from "./presentation";
import { StudioIcon } from "./StudioIcon";
import { StablePicker } from "./StableCases";
import { ConnectionMenu } from "../creator/ConnectionMenu";
import { ExecutorInfo } from "../creator/ExecutorRecovery";
import type { StudioParts } from "./useBuildStudio";
import { pathName } from "./buildStudioModel";
export function CreatorConfiguration({
  scene,
  tasks,
  hostId,
  configuring,
  unavailableLegacy,
  convertLegacy,
  open,
  needsInstallation,
  target,
  setup,
  plugin,
  addVersions,
  setModal,
  changeEnvironment,
  reviewCreation,
  projectCreationActions,
  data,
  previewAllPlatforms,
  materialAvailable,
  sessionOwner,
  activeUse,
  hostChanged,
  preparingVersion,
  operation,
  endPreparationBinding,
  openCreatorScene,
  prep,
  checkBinding,
  stableMode,
  fetchButton,
  activeTask,
  openTask,
  automaticAgc,
  canRetain,
  changeTarget,
  interactive,
  choice,
  updateChoice,
  slot,
  summaries,
  unresolved,
  dashboardVersion,
  creatorSettings,
  needsProjectRoot,
  changeCreatorSettings,
  prepareCurrentVersion,
  setScope,
  saved,
  applied,
  useStable,
  restoreStable,
  undoRestore,
  defs,
  fetchCases,
  prepareAction,
  switchPage,
  caseProgress,
  bucket,
  platform,
}: StudioParts["creatorConfiguration"]) {
  return (
    <>
      {" "}
      {configuring && unavailableLegacy && (
        <p className="operation-problem">
          原草稿的全部平台范围当前不可用，未更改执行方式。{convertLegacy}
          <button onClick={() => open("newRound")}>新一轮测试</button>
        </p>
      )}
      {configuring && !unavailableLegacy && needsInstallation && (
        <section className="creator-setup">
          <div className="setup-welcome">
            <StudioIcon name="work" />
            <div>
              <h1>开始 Creator 测试</h1>
              <p>添加要测试的版本，再为每个版本选择工程。</p>
            </div>
          </div>
          <BuildEnvironment
            target={target}
            initialMode={setup === "direct-version" ? "direct" : "dashboard"}
            starter={{
              plugin,
              add: (targets) =>
                addVersions(
                  targets.map((item) => freshVersionTarget(item, false)),
                ),
            }}
            close={() => setModal(null)}
            apply={changeEnvironment}
          />
          {reviewCreation && projectCreationActions}
        </section>
      )}
      {configuring && !unavailableLegacy && !needsInstallation && (
        <>
          <header className="v4-project">
            <h2>{versionTitle(data.target)}</h2>
            <span>/</span>
            <button
              title={versionValue(target.projectPath)}
              onClick={() =>
                open(previewAllPlatforms ? "automaticProject" : "project")
              }
            >
              <StudioIcon name="materials" />
              <span>{pathName(target.projectPath) || "选择工程"}</span>
              <StudioIcon name="down" />
            </button>
            {materialAvailable && (
              <button onClick={() => open("materials")}>
                <StudioIcon name="environment" />
                环境与工具
              </button>
            )}
            {!scene && (
              <ConnectionMenu
                owner={sessionOwner}
                use={activeUse}
                tasks={tasks}
                hostId={hostId}
                preparing={preparingVersion || operation === "prepare"}
                hostChanged={hostChanged}
                end={endPreparationBinding}
                details={openCreatorScene}
                check={checkBinding}
                openTask={openTask}
                fetchAction={
                  !stableMode && !!target.projectPath ? fetchButton : null
                }
              />
            )}
            <details className="more-menu">
              <summary aria-label="工程设置">
                <StudioIcon name="more" />
              </summary>
              <div>
                <button onClick={() => open("environment")}>
                  更改启动环境
                </button>
                {projectCreationActions}
                {automaticAgc && (
                  <>
                    <button onClick={() => open("roundAgc")}>
                      整轮 AGC 材料
                    </button>
                    <button onClick={() => open("versionAgc")}>
                      此版本 AGC 材料
                    </button>
                  </>
                )}
                {(canRetain || target.retainAfterBuild !== undefined) && (
                  <label className="field">
                    构建后此版本窗口
                    <select
                      value={target.retainAfterBuild === undefined ? "default" : target.retainAfterBuild ? "keep" : "close"}
                      onChange={(e) => {
                        const next = { ...data.target };
                        if (e.target.value === "default") delete next.retainAfterBuild;
                        else next.retainAfterBuild = e.target.value === "keep";
                        changeTarget(next);
                      }}
                    >
                      <option value="default">默认（保留交互窗口，回收批量临时窗口）</option>
                      <option value="keep" disabled={!canRetain}>保留</option>
                      <option value="close" disabled={!canRetain}>安全时关闭</option>
                    </select>
                  </label>
                )}
                <ExecutorInfo plugin={plugin} />
              </div>
            </details>
          </header>
          {interactive && choice && !choice.checked && (
            <div className="notice join-test">
              <span>当前版本未加入本次测试，修改仍会保留。</span>
              <button
                onClick={() =>
                  updateChoice(slot, (c) => ({ ...c, checked: true }))
                }
              >
                <StudioIcon name="plus" />
                加入测试
              </button>
            </div>
          )}
          {!stableMode &&
            summaries.find((s) => s.id === slot)?.status === "需重取" && (
              <p className="notice">
                工程或启动环境已变化，保留原组合。请重新获取当前版本的用例。
              </p>
            )}
          {unresolved && (
            <p className="notice">
              原启动回执待核对。可继续编辑，核对前无法再次启动。
            </p>
          )}
          {activeTask && (
            <p className="notice">
              正在执行已确认的计划。当前修改仅用于后续测试。
            </p>
          )}
          {previewAllPlatforms && dashboardVersion ? (
            <>
              <p className="notice">沿用原全部平台范围。{convertLegacy}</p>
              <AutomaticBuildSettings
                settings={creatorSettings}
                current={dashboardVersion}
                hasNewProjects={needsProjectRoot}
                change={changeCreatorSettings}
                editProject={() => open("automaticProject")}
                editAgc={automaticAgc ? open : undefined}
                prepareCases={prepareCurrentVersion}
                preparing={preparingVersion}
                hidePreparation
                scope={null}
                adjustment={null}
              />
            </>
          ) : (
            <>
              <div className="v4-sources">
                <Segmented
                  label="当前版本用例来源"
                  value={stableMode ? "stable" : "config"}
                  options={[
                    ["config", "配置用例"],
                    ["stable", "稳定用例"],
                  ]}
                  onChange={setScope}
                />
                {stableMode ? (
                  <>
                    <StablePicker
                      saved={saved}
                      replay={!!applied?.replaySource}
                      current={applied?.snapshot}
                      choose={useStable}
                    />
                    {applied?.changes[slot] && (
                      <button onClick={restoreStable}>
                        {applied.replaySource ? "恢复复跑快照" : "恢复原用例"}
                      </button>
                    )}
                    {undoRestore}
                  </>
                ) : (
                  !!target.projectPath &&
                  !!defs.length && (
                    <button
                      className="text-button"
                      disabled={preparingVersion}
                      title="重新读取当前工程，提交 0 次构建"
                      onClick={fetchCases}
                    >
                      <StudioIcon name="refresh" />
                      {preparingVersion ? "正在获取用例…" : "重新获取用例"}
                    </button>
                  )
                )}
              </div>
              {!target.projectPath ? (
                <div className="v4-empty">
                  <h2>选择测试工程</h2>
                  <p>
                    当前版本需要实际工程。
                    {stableMode
                      ? "复用稳定用例无需先取例，执行器将核验兼容性。"
                      : "获取用例时读取工程的 Builder 配置，不提交构建。"}
                  </p>
                  <div className="toolbar">{prepareAction}</div>
                </div>
              ) : stableMode && !applied ? (
                <div className="v4-empty">
                  <h2>选择稳定用例及修订</h2>
                  <p>
                    直接使用保存的组合。仅对当前版本生效，执行器将核验目标兼容性。
                  </p>
                  <button onClick={() => switchPage("library")}>
                    浏览稳定用例库
                  </button>
                </div>
              ) : !stableMode &&
                (!defs.length || preparingVersion) &&
                caseProgress &&
                (prep?.result.status !== "failed" ||
                  isPreparationStopped(prep.result)) ? (
                <BuildProgressPanel
                  progress={caseProgress}
                  actions={fetchButton}
                />
              ) : null}
              {!stableMode &&
                bucket?.attempt &&
                !bucket.attempt.status &&
                !preparingVersion && (
                  <p className="notice">
                    上次读取已中断，原组合已保留。请重新获取此版本用例。
                  </p>
                )}
              {materialAvailable &&
                platform &&
                /huawei[-_.]?agc|华为.*AGC/i.test(
                  platform.id + " " + platform.title,
                ) && (
                  <button
                    className="text-button"
                    onClick={() => open("materials")}
                  >
                    华为 AGC · 补充 JSON 与替换许可
                  </button>
                )}
            </>
          )}
        </>
      )}
    </>
  );
}
