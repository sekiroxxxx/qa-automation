import { Dialog } from "../../components/Dialog";
import { sameCreatorTarget, studioUnits } from "./buildStudioModel";
import { buildVersionRows, versionTitle } from "./BuildVersionTargets";
import { TargetQueuePanel } from "./TargetQueuePanel";
import { DashboardSessionPanel } from "./CreatorSessionPanel";
import { StudioIcon } from "./StudioIcon";
import { BuildUnitList } from "./BuildStudioPanels";
import { type StudioParts, pathName } from "./useBuildStudio";
export function StudioInspector({
  showInspector,
  creatorWorkflow,
  dashboardVersion,
  showingScene,
  preview,
  dashboard,
  firstRead,
  operation,
  open,
  envPath,
  creator,
  target,
  version,
  setup,
  projectCreationActions,
  openCreatorScene,
  sessionOwner,
  activeUse,
  activeTask,
  startedQueue,
  visible,
  roundDraft,
  bindingNotice,
  bucket,
  endPreparationBinding,
  ownerId,
  prep,
  tasks,
  openTask,
  dashboardQueue,
  connect,
  editQueue,
  plugin,
  plugins,
  switchChain,
  setScene,
  switchPage,
  setStartedQueue,
  setEditQueue,
  materialAvailable,
  automaticAgc,
  showVersionCombinations,
  manageCollections,
  round,
  selected,
  units,
  page,
  defs,
  chosenPlatforms,
  origins,
  excluded,
  setPreview,
  selectUnit,
  exclude,
  move,
  change,
  data,
  c,
  creatorBuild,
  actions,
}: StudioParts["studioInspector"] & { actions: React.ReactNode }) {
  if (!showInspector) return null;
  if (showingScene) {
    const close = () => {
      setScene(false);
      setEditQueue(false);
    };
    return (
      <Dialog
        title={versionTitle(target) + " · 接入详情"}
        wide={editQueue}
        onClose={close}
        footer={<button onClick={close}>返回本轮</button>}
      >
        {!sessionOwner && !activeUse && !activeTask && !startedQueue && (
          <p className="notice">
            当前没有已核实的接入实例。可返回工作区选择工程并获取用例。
          </p>
        )}
        <p>
          解除绑定会释放本工作台的引用。关闭会请求退出
          Creator，仍有任务使用或归属未确认时须先核对。
        </p>
        <DashboardSessionPanel
          visible={visible}
          target={target}
          collectionId={roundDraft.collection.id}
          preparationRef={sessionOwner}
          preparationNotice={
            bindingNotice &&
            bindingNotice.requestId === bucket?.attempt?.requestId
              ? bindingNotice.note
              : undefined
          }
          onPreparationEnded={endPreparationBinding}
          draftId={ownerId}
          bindingRev={
            roundDraft.bindingRevisions?.[
              version?.id ?? bucket?.targetItemId ?? ""
            ] ?? 0
          }
          targetItemId={version?.id ?? bucket?.targetItemId}
          recent={
            startedQueue?.path === envPath ? startedQueue.task : undefined
          }
          preparation={
            prep && sameCreatorTarget(prep.target, target)
              ? prep.result.actualTarget
              : undefined
          }
          tasks={tasks}
          openTask={(t, versionItemId) =>
            openTask({ pluginId: t.pluginId, taskId: t.id }, versionItemId)
          }
        />
        {dashboard &&
          (!dashboardQueue || !activeTask) &&
          connect?.targetQueue &&
          (editQueue ? (
            <TargetQueuePanel
              plugin={plugin}
              plugins={plugins}
              chain={connect}
              queue={connect.targetQueue}
              sceneTarget={target}
              switchChain={switchChain}
              exit={close}
              history={() => {
                close();
                switchPage("history");
              }}
              openTask={openTask}
              onStarted={(task) => {
                setStartedQueue({ task, path: envPath });
                setEditQueue(false);
              }}
            />
          ) : (
            <button onClick={() => setEditQueue(true)}>编排接入队列</button>
          ))}
        {dashboard && startedQueue?.path === envPath && (
          <button
            className="text-button"
            onClick={() =>
              openTask({
                pluginId: startedQueue.task.pluginId,
                taskId: startedQueue.task.id,
              })
            }
          >
            查看刚启动的接入任务
          </button>
        )}
      </Dialog>
    );
  }
  return (
    <aside className="studio-inspector">
      <div className="studio-inspector-scroll">
        {!creatorWorkflow &&
          (!dashboardVersion || showingScene || preview?.versioned) && (
            <header className="studio-round-heading">
              <h2>
                {preview
                  ? "本轮计划"
                  : showingScene
                    ? dashboard
                      ? "Dashboard 现场"
                      : "Creator 直启"
                    : "本轮"}
              </h2>
              <small>
                {preview
                  ? "已预览"
                  : showingScene
                    ? "启动环境"
                    : firstRead
                      ? operation === "prepare"
                        ? "获取用例中"
                        : "准备中"
                      : "编辑中"}
              </small>
            </header>
          )}
        {!showingScene && !dashboardVersion && !preview?.versioned && (
          <section className="studio-target-summary">
            <div className="section-heading">
              <h3>{preview ? "计划目标" : "启动与工程"}</h3>
              {!preview && (
                <button
                  className="text-button"
                  onClick={() => open("environment")}
                >
                  {envPath ? "更改环境" : "设置启动环境"}
                </button>
              )}
            </div>
            <dl>
              <div>
                <dt>启动方式</dt>
                <dd title={envPath}>
                  {creator
                    ? dashboard
                      ? "Dashboard"
                      : target.launchMode === "direct"
                        ? "Creator 直启"
                        : "尚未选择"
                    : "PinK 直启"}
                </dd>
              </div>
              <div>
                <dt>{creator ? "构建版本" : "程序"}</dt>
                <dd>
                  {dashboard &&
                  envPath &&
                  !preview &&
                  !((firstRead || version) && setup === "dashboard-version") ? (
                    <button
                      className="text-button"
                      aria-label="选择本轮构建版本"
                      title={String(target.creatorPath ?? "")}
                      onClick={() => open("buildVersion")}
                    >
                      {String(target.version || "选择版本")} ›
                    </button>
                  ) : creator ? (
                    String(target.version || "待选择")
                  ) : (
                    pathName(envPath) || "待选择"
                  )}
                </dd>
              </div>
              <div>
                <dt>构建工程</dt>
                <dd>
                  {(firstRead || version) && setup === "project" ? (
                    "待选择"
                  ) : (
                    <button
                      className="text-button"
                      disabled={!!preview}
                      aria-label={
                        creator
                          ? target.projectPath
                            ? "更换工程"
                            : "选择工程"
                          : "更改目标"
                      }
                      title={String(target.projectPath ?? "")}
                      onClick={() => open("project")}
                    >
                      {pathName(target.projectPath) || "待选择"} ›
                    </button>
                  )}
                </dd>
              </div>
            </dl>
            {!((firstRead || version) && setup === "project") &&
              projectCreationActions && (
                <div className="toolbar">{projectCreationActions}</div>
              )}
            {creator && envPath && !preview && (
              <button className="studio-scene-link" onClick={openCreatorScene}>
                <StudioIcon name="environment" />
                查看启动现场<span aria-hidden="true">›</span>
              </button>
            )}
          </section>
        )}
        {preview?.versioned ? (
          <section className="studio-target-summary" aria-label="整轮清单">
            <h3>整轮清单</h3>
            <small>
              {
                buildVersionRows(
                  preview.versioned.request.target,
                  preview.versioned.descriptor,
                ).length
              }{" "}
              个版本 · {preview.collection.groups?.length ?? 0} 组
            </small>
            <p className="hint">
              {preview.plan.plannedSubmissions == null
                ? "构建次数待确认"
                : "预计构建 " + preview.plan.plannedSubmissions + " 次"}
            </p>
          </section>
        ) : !preview?.automatic ? (
          <>
            {materialAvailable &&
              !preview &&
              (!dashboardVersion || !!target.projectPath) && (
                <button
                  className="studio-material-entry studio-strip"
                  onClick={() => open("materials")}
                >
                  <StudioIcon name="materials" />
                  {automaticAgc ? "Android 工具路径" : "材料与工具"}
                  {!automaticAgc && (
                    <small>
                      {target.agcServiceConfigPath || target.materialsPath
                        ? "已选文件"
                        : "按需配置"}{" "}
                      ›
                    </small>
                  )}
                </button>
              )}
            {(showVersionCombinations || manageCollections) && (
              <div className="studio-scope-head">
                {showVersionCombinations && (
                  <h3>
                    {dashboardVersion
                      ? "此版本组合"
                      : version
                        ? "此版本清单"
                        : round
                          ? "本轮清单"
                          : "集合草稿"}
                  </h3>
                )}
                <div>
                  {showVersionCombinations && (
                    <small>
                      {selected.length} / {units.length} 组
                    </small>
                  )}
                  {!preview &&
                    page === "work" &&
                    (defs.length > 0 || !creator) && (
                      <button
                        className="text-button"
                        title="载入已有集合"
                        aria-label="载入已有集合"
                        onClick={() => open("load")}
                      >
                        ＋
                      </button>
                    )}
                  {manageCollections && (
                    <button
                      className="text-button"
                      onClick={() => switchPage("library")}
                    >
                      管理个人集合
                    </button>
                  )}
                </div>
              </div>
            )}
            {!creator && (
              <p className="hint">
                所选组将在 {chosenPlatforms.length}{" "}
                个所选平台展开，次数以执行器预览为准。
              </p>
            )}
            {showVersionCombinations && (
              <BuildUnitList
                units={preview ? studioUnits(preview.collection, defs) : units}
                defs={defs}
                origins={origins}
                excluded={excluded}
                preview={!!preview}
                select={(u) => {
                  setPreview(undefined);
                  switchPage("work");
                  selectUnit(u);
                }}
                exclude={exclude}
                move={move}
                remove={
                  !round && !preview
                    ? (unit) => {
                        const removedMembers = new Set(
                          unit.members.map((m) => m.instanceId),
                        );
                        change({
                          ...data,
                          collection: c.groups
                            ? {
                                ...c,
                                groups: c.groups.filter(
                                  (g) => g.groupId !== unit.id,
                                ),
                              }
                            : {
                                ...c,
                                cases: c.cases.filter(
                                  (m) => !removedMembers.has(m.instanceId),
                                ),
                              },
                          excluded: data.excluded?.filter(
                            (id) => id !== unit.id,
                          ),
                          origins: Object.fromEntries(
                            Object.entries(origins).filter(
                              ([id]) => !removedMembers.has(id),
                            ),
                          ),
                        });
                      }
                    : undefined
                }
              />
            )}
            {showVersionCombinations && !units.length && (
              <p className="hint">从目录选入本轮组合。</p>
            )}
          </>
        ) : null}
      </div>
      {!creatorBuild && actions}
    </aside>
  );
}
