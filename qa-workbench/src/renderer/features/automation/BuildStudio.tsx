import { lazy, Suspense } from "react";
import { RunHistory } from "../creator/RunHistory";
import { BuildProgressHeader } from "./BuildProgress";
import { BuildComparison } from "./BuildStudioPanels";
import { CreatorGroupEditor } from "./CreatorStudioParts";
import { CreatorNav } from "./CreatorWorkspace";
import { StudioActions } from "./StudioActions";
import { StudioDirectory } from "./StudioDirectory";
import { StudioLibrary } from "./StudioLibrary";
import { CreatorConfiguration } from "./CreatorConfiguration";

import { StudioInspector } from "./StudioInspector";
import { GroupDialogs } from "./GroupDialogs";
import { EnvironmentDialogs } from "./EnvironmentDialogs";
import { CollectionDialogs } from "./CollectionDialogs";

import { StudioFeedback } from "./StudioFeedback";
import { StudioPreview } from "./StudioPreview";
import { CatalogStatus } from "./CatalogStatus";
import { type StudioProps, useBuildStudio } from "./useBuildStudio";
// PinK and the pre-version collection editor still consume these panels.
const LegacyFields = lazy(() =>
  import("./LegacyFields").then((m) => ({ default: m.LegacyFields })),
);
const LegacyTarget = lazy(() =>
  import("./LegacyTarget").then((m) => ({ default: m.LegacyTarget })),
);
export function BuildStudio(props: StudioProps) {
  const parts = useBuildStudio(props);
  const {
    region,
    tab,
    creatorBuild,
    creatorWorkflow,
    page,
    adjusting,
    preview,
    scene,
    needsInstallation,
    dashboardQueue,
    showComparison,
    showProgressHeader,
    showInspector,
    narrowTabs,
    setScene,
    setTab,
    setComparing,
    setPreview,
    stableEditor,
    returnToRound,
    switchPage,
    activeTask,
    openTask,
    c,
    progress,
    busy,
    plugin,
    chain,
    historyId,
    saved,
    tasks,
    tasksLoading,
    importRecord,
    editor,
    showingScene,
    platformDef,
    railScope,
    platform,
    selectUnit,
    setFieldSearch,
    setOnly,
    setFieldFocus,
    localUnits,
    active,
    excluded,
    comparing,
    fieldSearch,
    only,
    followProject,
    open,
    exclude,
    add,
    move,
    setDeleteGroup,
    setPlatform,
    updateParam,
    editorScroll,
    compareEntry,
    platformDefs,
    interactive,
    firstRead,
    draft,
  } = parts.shell;
  const actions = <StudioActions {...parts.studioActions} />;
  return (
    <section
      ref={region}
      className={
        "build-studio tab-" + tab + (creatorBuild ? " creator-studio" : "")
      }
      data-page="build-studio"
      data-creator-view={
        creatorWorkflow
          ? page !== "work"
            ? page
            : adjusting
              ? "edit"
              : preview
                ? "preview"
                : scene
                  ? "scene"
                  : "setup"
          : undefined
      }
      data-v4={creatorWorkflow || undefined}
      data-starter={needsInstallation || undefined}
      data-dashboard-build={dashboardQueue || undefined}
      data-compare={showComparison}
      data-stage-progress={showProgressHeader}
      data-inspector={showInspector}
    >
      {!creatorWorkflow && narrowTabs}
      {creatorWorkflow && (
        <CreatorNav
          page={page}

          go={(p) => {
            setScene(false);
            setTab("edit");
            setComparing(false);
            setPreview(undefined);
            if (stableEditor && returnToRound && p !== "history")
              returnToRound(p);
            else switchPage(p);
          }}
        >
          {activeTask && (
            <button
              onClick={() =>
                openTask({
                  pluginId: activeTask.pluginId,
                  taskId: activeTask.id,
                })
              }
            >
              查看运行进度
            </button>
          )}
          {stableEditor && <strong>编辑 · {c.title}</strong>}
        </CreatorNav>
      )}
      {showProgressHeader && progress && (
        <BuildProgressHeader progress={progress} />
      )}
      <fieldset
        className="studio-layout plain-fieldset"
        disabled={busy}
        aria-busy={busy}
      >
        <StudioDirectory {...parts.studioDirectory} />
        {page === "library" ? (
          <StudioLibrary {...parts.studioLibrary} />
        ) : page === "history" ? (
          <RunHistory
            pluginId={plugin.id}
            chainId={chain.id}
            historyId={historyId}
            saved={saved}
            tasks={tasks}
            tasksLoading={tasksLoading}
            clear={() => switchPage("history")}
            openTask={openTask}
            importRecord={importRecord}
          />
        ) : (
          <section
            className="studio-editor"
            aria-label="构建编辑区"
            ref={editor}
            hidden={showComparison}
          >
            <CreatorConfiguration {...parts.creatorConfiguration} />
            {!creatorWorkflow && (
              <Suspense>
                <LegacyTarget {...parts.legacyTarget} />
              </Suspense>
            )}
            <StudioFeedback {...parts.studioFeedback} />
            {preview ? (
              <StudioPreview {...parts.studioPreview} />
            ) : (
              <>
                <CatalogStatus {...parts.catalogStatus} />{" "}
                {adjusting && platformDef && (
                  <CreatorGroupEditor
                    key={railScope + ":" + platform?.id}
                    definition={platformDef}
                    editCell={(unit, key) => {
                      selectUnit(unit);
                      setFieldSearch(
                        key === "useCurrentConfiguration" ? "" : key,
                      );
                      setOnly(false);
                      setFieldFocus(key);
                    }}
                    units={localUnits}
                    active={active}
                    excluded={!!active && excluded.has(active.id)}
                    comparing={comparing}
                    compare={setComparing}
                    query={fieldSearch}
                    onQuery={setFieldSearch}
                    only={only}
                    setOnly={setOnly}
                    follow={followProject}
                    create={() =>
                      open("newGroup", "组合 " + (localUnits.length + 1))
                    }
                    toggle={
                      active
                        ? () => exclude([active.id], !excluded.has(active.id))
                        : undefined
                    }
                    clone={() => add(true)}
                    rename={() => open("rename", active?.title)}
                    move={(dir) => active && move(active.id, dir)}
                    remove={() => setDeleteGroup(active)}
                    onlyPlatform={() =>
                      platform && setPlatform(platform.id, false, true)
                    }
                    updateParam={updateParam}
                  />
                )}
                {!creatorWorkflow && (
                  <Suspense>
                    <LegacyFields {...parts.legacyFields} />
                  </Suspense>
                )}
              </>
            )}{" "}
          </section>
        )}
        {showComparison && (
          <section
            className="studio-editor studio-compare-editor"
            aria-label="组合对照"
          >
            <div className="section-heading">
              <div>
                <h2>组合对照</h2>
                <small>{platform?.title ?? chain.title}</small>
              </div>
              <button
                onClick={() => {
                  setComparing(false);
                  requestAnimationFrame(() => {
                    if (editor.current)
                      editor.current.scrollTop = editorScroll.current;
                    compareEntry.current?.focus({ preventScroll: true });
                  });
                }}
              >
                返回配置
              </button>
            </div>
            {platform && (
              <BuildComparison
                key={platform.id}
                units={localUnits}
                definitions={platformDefs(platform.id)}
              />
            )}
          </section>
        )}
        {showInspector && (
          <StudioInspector {...parts.studioInspector} actions={actions} />
        )}{" "}
        {creatorBuild &&
          page === "work" &&
          ((interactive && !needsInstallation) ||
            adjusting ||
            showingScene ||
            preview ||
            (dashboardQueue && !showComparison) ||
            (creatorWorkflow && !!activeTask) ||
            (!firstRead && !showComparison)) &&
          actions}
      </fieldset>
      {!creatorBuild && (
        <footer className="studio-status">
          <small>
            {draft.storageError
              ? "草稿保存异常"
              : draft.hasDraft
                ? "本机草稿"
                : "当前工作区"}
          </small>
          <small>
            {plugin.name} · {plugin.version}
          </small>
        </footer>
      )}
      <GroupDialogs {...parts.groupDialogs} />
      <EnvironmentDialogs {...parts.environmentDialogs} />
      <CollectionDialogs {...parts.collectionDialogs} />{" "}
    </section>
  );
}
