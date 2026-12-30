import { RunHistory } from "./RunHistory";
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
import {
  type StudioProps,
  type StudioParts,
  useBuildStudio,
} from "./useBuildStudio";

export function BuildStudio(props: StudioProps) {
  const parts = useBuildStudio(props);
  return <CreatorStudio parts={parts} />;
}

export function CreatorStudio({ parts }: { parts: StudioParts }) {
  const {
    region,
    tab,
    creatorWorkflow,
    page,
    adjusting,
    preview,
    scene,
    needsInstallation,
    dashboardQueue,
    showInspector,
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
    transfer,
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
    interactive,
    firstRead,
  } = parts.shell;
  if (!creatorWorkflow)
    return <p role="alert">当前草稿不属于 Creator 工作区。</p>;
  const actions = <StudioActions {...parts.studioActions} />;
  return (
    <section
      ref={region}
      className={"build-studio tab-" + tab + " creator-studio"}
      data-page="build-studio"
      data-creator-view={
        page !== "work"
          ? page
          : adjusting
            ? "edit"
            : preview
              ? "preview"
              : scene
                ? "scene"
                : "setup"
      }
      data-v4
      data-starter={needsInstallation || undefined}
      data-dashboard-build={dashboardQueue || undefined}
      data-compare={false}
      data-stage-progress={false}
      data-inspector={showInspector}
    >
      <CreatorNav
        page={page}
        preventResume={busy || !!parts.shell.draft.storageError}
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
          >
            <CreatorConfiguration {...parts.creatorConfiguration} />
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
                    transfer={transfer}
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
              </>
            )}{" "}
          </section>
        )}
        {showInspector && <StudioInspector {...parts.studioInspector} />}
        {page === "work" &&
          ((interactive && !needsInstallation) ||
            adjusting ||
            showingScene ||
            preview ||
            dashboardQueue ||
            !!activeTask ||
            !firstRead) &&
          actions}
      </fieldset>
      <GroupDialogs {...parts.groupDialogs} />
      <EnvironmentDialogs {...parts.environmentDialogs} />
      <CollectionDialogs {...parts.collectionDialogs} />{" "}
    </section>
  );
}
