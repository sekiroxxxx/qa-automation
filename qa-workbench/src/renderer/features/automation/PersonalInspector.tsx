import { studioUnits } from "./buildStudioModel";
import { buildVersionRows } from "./BuildVersionTargets";
import { StudioIcon } from "./StudioIcon";
import { BuildUnitList } from "./BuildStudioPanels";
import { type StudioParts, pathName } from "./useBuildStudio";
import { StudioInspector } from "./StudioInspector";

export function PersonalInspector(
  props: StudioParts["studioInspector"] & { actions: React.ReactNode },
) {
  const {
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
    switchPage,
    materialAvailable,
    automaticAgc,
    showVersionCombinations,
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
  } = props;
  if (showingScene) return <StudioInspector {...props} />;
  return (
    <aside className="studio-inspector">
      <div className="studio-inspector-scroll">
        {(!dashboardVersion || preview?.versioned) && (
          <header className="studio-round-heading">
            <h2>{preview ? "本轮计划" : "本轮"}</h2>
            <small>
              {preview
                ? "已预览"
                : firstRead
                  ? operation === "prepare"
                    ? "获取用例中"
                    : "准备中"
                  : "编辑中"}
            </small>
          </header>
        )}
        {!dashboardVersion && !preview?.versioned && (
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
            {showVersionCombinations && (
              <div className="studio-scope-head">
                <h3>
                  {dashboardVersion
                    ? "此版本组合"
                    : version
                      ? "此版本清单"
                      : round
                        ? "本轮清单"
                        : "集合草稿"}
                </h3>
                <div>
                  <small>
                    {selected.length} / {units.length} 组
                  </small>
                  {!preview &&
                    !creatorBuild &&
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
