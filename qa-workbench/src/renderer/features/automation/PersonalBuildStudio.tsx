import { RunHistory } from "./RunHistory";
import { BuildProgressHeader } from "./BuildProgress";
import { BuildComparison } from "./BuildStudioPanels";
import { PersonalDirectory } from "./PersonalDirectory";
import { GroupDialogs } from "./GroupDialogs";
import { CollectionDialogs } from "./CollectionDialogs";

import { CatalogStatus } from "./CatalogStatus";
import { LegacyFields } from "./LegacyFields";
import { LegacyTarget } from "./LegacyTarget";
import { CollectionLibrary } from "./CollectionLibrary";
import { PersonalDialogs } from "./PersonalDialogs";
import { PersonalInspector } from "./PersonalInspector";
import type { StudioParts } from "./useBuildStudio";
import type { SavedCollection } from "../../../domain/automation/collections";
import { freshMaterialTarget, selectedCollection } from "./buildStudioModel";

export type PersonalProps = {
  useSaved: (s: SavedCollection) => void;
  useDraftInRound: (s: SavedCollection) => void;
  exit: () => void;
};

export function PersonalBuildStudio(
  props: PersonalProps & {
    parts: StudioParts;
    feedback: React.ReactNode;
    plan: React.ReactNode;
    environment: React.ReactNode;
    scene: React.ReactNode;
  },
) {
  const { parts } = props;
  const {
    region,
    tab,
    creatorBuild,
    page,
    preview,
    needsInstallation,
    dashboardQueue,
    showComparison,
    showProgressHeader,
    showInspector,
    narrowTabs,
    setComparing,
    switchPage,
    openTask,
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
    platform,
    localUnits,
    editorScroll,
    compareEntry,
    platformDefs,
    firstRead,
    draft,
  } = parts.shell;
  const actions = (
    <PersonalActions
      {...parts.studioActions}
      useDraftInRound={props.useDraftInRound}
    />
  );
  return (
    <section
      ref={region}
      className={
        "build-studio tab-" + tab + (creatorBuild ? " creator-studio" : "")
      }
      data-page="build-studio"
      data-starter={needsInstallation || undefined}
      data-dashboard-build={dashboardQueue || undefined}
      data-compare={showComparison}
      data-stage-progress={showProgressHeader}
      data-inspector={showInspector}
    >
      {narrowTabs}
      {showProgressHeader && progress && (
        <BuildProgressHeader progress={progress} />
      )}
      <fieldset
        className="studio-layout plain-fieldset"
        disabled={busy}
        aria-busy={busy}
      >
        <PersonalDirectory {...parts.studioDirectory} />
        {page === "library" ? (
          <PersonalLibrary
            {...parts.studioLibrary}
            exit={props.exit}
            useSaved={props.useSaved}
          />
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
            <LegacyTarget {...parts.legacyTarget} />
            {props.feedback}
            {preview ? (
              props.plan
            ) : (
              <>
                {!creatorBuild &&
                  parts.catalogStatus.prep?.result.status !== "failed" &&
                  parts.catalogStatus.fetchButton}
                <CatalogStatus {...parts.catalogStatus} />
                <LegacyFields {...parts.legacyFields} />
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
        {showInspector &&
          (showingScene ? (
            props.scene
          ) : (
            <PersonalInspector {...parts.studioInspector} actions={actions} />
          ))}
        {creatorBuild &&
          page === "work" &&
          (showingScene ||
            preview ||
            ((dashboardQueue || !firstRead) && !showComparison)) &&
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
      {props.environment}
      <CollectionDialogs {...parts.collectionDialogs} creator={creatorBuild} />
      <PersonalDialogs parts={parts} />
    </section>
  );
}

function PersonalLibrary({
  saved,
  save,
  plugins,
  plugin,
  chain,
  openSaved,
  useSaved,
  switchPage,
  open,
  standalone,
  exit,
  setTab,
  round,
  creatorBuild,
}: StudioParts["studioLibrary"] & Pick<PersonalProps, "exit" | "useSaved">) {
  return (
    <section className="studio-editor">
      <div className="section-heading">
        <h2>集合与草稿</h2>
        <div className="toolbar">
          <button onClick={() => open("load")}>载入已有集合</button>
          {!standalone && <button onClick={exit}>查看全部链路</button>}
        </div>
      </div>
      <button
        onClick={() => {
          switchPage("work");
          setTab("edit");
        }}
      >
        继续{round ? (creatorBuild ? "配置" : "本轮") : "编辑"}
      </button>
      <CollectionLibrary
        saved={saved}
        save={save}
        plugins={plugins}
        scope={{ pluginId: plugin.id, chainId: chain.id }}
        open={(_p, _c, id) => openSaved(id)}
        prepare={useSaved}
        history={(ref) => switchPage("history", ref.id)}
      />
    </section>
  );
}

function PersonalActions({
  setActionHost,
  base,
  defs,
  reviewRound,
  preview,
  versionRows,
  showingScene,
  firstRead,
  previewAllPlatforms,
  needsProjectRoot,
  creatorSettings,
  automaticAvailable,
  dashboardQueue,
  version,
  roundDraft,
  open,
  c,
  round,
  useDraftInRound,
  plugin,
  scoped,
  target,
  caseTargets,
  targetDrafts,
  staleMessage,
}: StudioParts["studioActions"] & Pick<PersonalProps, "useDraftInRound">) {
  return (
    <div
      className="studio-foot"
      role="group"
      aria-label="本轮操作"
      ref={setActionHost}
    >
      {!preview && !showingScene && (dashboardQueue || !firstRead) && (
        <>
          {version && !previewAllPlatforms && (
            <small className="studio-action-scope">
              整轮 {versionRows.length} 个版本 ·{" "}
              {selectedCollection(roundDraft).groups?.length ?? 0} 组
            </small>
          )}
          {!firstRead && (
            <button
              onClick={() => open("save", base?.collection.title ?? c.title)}
            >
              {round ? "另存为集合" : "保存个人集合"}
            </button>
          )}
          {!round && (
            <button
              className="text-button"
              onClick={() =>
                useDraftInRound({
                  pluginName: plugin.name,
                  collection: {
                    ...(version ? selectedCollection(roundDraft) : scoped),
                    title: c.title + " · 草稿",
                  },
                  target: version
                    ? roundDraft.target
                    : freshMaterialTarget(target),
                  definitions: version ? [] : defs,
                  ...(version && { caseTargets, targetDrafts }),
                })
              }
            >
              追加草稿到本轮
            </button>
          )}
          <button
            className="primary"
            disabled={
              previewAllPlatforms
                ? needsProjectRoot && !creatorSettings.projectRoot.trim()
                : !!staleMessage
            }
            onClick={reviewRound}
          >
            {automaticAvailable ? "预览整轮" : "预览执行计划"}
          </button>
        </>
      )}
    </div>
  );
}
