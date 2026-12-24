import { advanceDraft } from "../../../domain/automation/buildPlan";
import { invalidatePreview } from "./taskRuntime";
import { draftIdentity } from "../../../domain/automation/buildDraft";
import { lazy, useState } from "react";
import { useBuildWorkspace, type WorkspaceProps } from "./useWorkspace";
import { PersonalBuildStudio, type PersonalProps } from "./PersonalBuildStudio";
import { useBuildStudio, type StudioProps } from "./useBuildStudio";
import { EnvironmentDialogs } from "./EnvironmentDialogs";
import { StudioFeedback } from "./StudioFeedback";
import { StudioPreview } from "./StudioPreview";
import { StudioInspector } from "./StudioInspector";
import { CreatorStudio } from "./BuildStudio";
import type { SavedCollection } from "../../../domain/automation/collections";
import { readDraft, replaceStoredDraft } from "../../components/useDraft";
import { Dialog } from "../../components/Dialog";
import { ChainPicker } from "./ChainPicker";
import { readBuildRound } from "./automaticBuildDraft";
import {
  buildDraftSchema,
  freshMaterialTarget,
  isBuildStudio,
  isCreatorBuild,
  loadBuildSelection,
  hasBuildContent,
  newTestChains,
  roundKey,
} from "./buildStudioModel";
import { statusLabels, taskKey, message } from "./presentation";
import { CollectionLibrary } from "./CollectionLibrary";
import { TargetQueuePanel } from "./TargetQueuePanel";

const CollectionEditor = lazy(() =>
  import("./CollectionEditor").then((m) => ({ default: m.CollectionEditor })),
);
const SavedRunPreparation = lazy(() =>
  import("./SavedRunPreparation").then((m) => ({
    default: m.SavedRunPreparation,
  })),
);
const TaskContinuation = lazy(() =>
  import("./TaskContinuation").then((m) => ({ default: m.TaskContinuation })),
);

// Route after loading the draft. A saved Creator revision and a personal
// collection can share a chain, but neither panel should dispatch to the other.
export function WorkspaceStudio(props: StudioProps & PersonalProps) {
  const parts = useBuildStudio(props);
  return parts.shell.creatorWorkflow ? (
    <CreatorStudio parts={parts} />
  ) : (
    <PersonalBuildStudio
      parts={parts}
      feedback={<StudioFeedback {...parts.studioFeedback} />}
      plan={<StudioPreview {...parts.studioPreview} />}
      environment={<EnvironmentDialogs {...parts.environmentDialogs} />}
      scene={<StudioInspector {...parts.studioInspector} />}
      useSaved={props.useSaved}
      useDraftInRound={props.useDraftInRound}
      exit={props.exit}
    />
  );
}

export function AutomationWorkspace(props: WorkspaceProps) {
  const { recordsOnly, saved, save, openTask } = props;
  const {
    taskView,
    loaded,
    error,
    setError,
    catalogErrors,
    errors,
    tasks,
    tasksLoading,
    current,
    plugins,
    plugin,
    chain,
    enterChain,
    go,
    openEditor,
    importRecord,
    studioProps,
    studioKey,
  } = useBuildWorkspace(props, false);
  const [preparing, setPreparing] = useState<SavedCollection>();
  const [loadChoice, setLoadChoice] = useState<SavedCollection>();
  if (taskView) return taskView;
  const scope =
    current.view === "new"
      ? {}
      : { pluginId: current.pluginId, chainId: current.chainId };
  const preparePlugin = plugins.find(
    (p) => p.id === preparing?.collection.pluginId,
  );
  const prepareChain = preparePlugin?.chains.find(
    (c) => c.id === preparing?.collection.chainId && !c.targetQueue,
  );
  function prepare(value: SavedCollection) {
    if (isBuildStudio(value.collection.pluginId, value.collection.chainId)) {
      const def = plugins
        .find((p) => p.id === value.collection.pluginId)
        ?.chains.find((ch) => ch.id === value.collection.chainId);
      const queued = def && readBuildRound(value.collection.pluginId, def);
      if (queued && hasBuildContent(queued)) {
        setLoadChoice(value);
        return;
      }
      loadRound(value, false);
      return;
    }
    setPreparing(structuredClone(value));
  }
  function loadRound(value: SavedCollection, append: boolean) {
    try {
      const c = value.collection,
        def = plugins
          .find((p) => p.id === c.pluginId)
          ?.chains.find((ch) => ch.id === c.chainId);
      if (!def || def.revision !== c.revision)
        throw new Error("请先在集合编辑中核对当前修订");
      const key = roundKey(c.pluginId, c.chainId),
        raw = readDraft(key);
      const currentRound = raw
        ? buildDraftSchema.parse(raw)
        : (readBuildRound(c.pluginId, def) ?? {
            target: freshMaterialTarget(value.target),
            collection: { ...c, cases: [], groups: undefined },
          });
      const next = loadBuildSelection(
        currentRound,
        value,
        append,
        !!def.supportsPrepareCases,
        currentRound.definitions ?? def.cases,
      );
      const updated =
        def.caseTargets && isCreatorBuild(c.pluginId, c.chainId)
          ? advanceDraft(
              currentRound,
              next,
              def.caseTargets,
              !!def.supportsAutomaticBuild,
            )
          : next;
      const issue = replaceStoredDraft(key, updated);
      if (issue) throw new Error(issue);
      if (isCreatorBuild(c.pluginId, c.chainId))
        void invalidatePreview(c.pluginId, {
          chainId: c.chainId,
          draftId: draftIdentity(currentRound),
          inputRev: currentRound.inputRev ?? 0,
        }).catch((e) => setError(message(e)));
      setLoadChoice(undefined);
      go({
        view: "round",
        pluginId: c.pluginId,
        chainId: c.chainId,
        collectionId: next.collection.id,
      });
    } catch (e) {
      setError(message(e));
    }
  }
  const visibleTasks = tasks.filter(
    (t) =>
      current.view === "history" &&
      (!current.pluginId || t.pluginId === current.pluginId) &&
      (!current.chainId || t.chainId === current.chainId) &&
      (!current.collectionId || t.collectionId === current.collectionId),
  );
  const studio =
    (current.view === "round" || current.view === "editor") &&
    chain &&
    plugin &&
    (isBuildStudio(plugin.id, chain.id) ||
      (plugin.id === "creator-build" &&
        chain.id === "connect" &&
        chain.targetQueue));
  return (
    <section
      className={
        "automation-workspace" +
        (!studio && !recordsOnly ? " generic-workspace" : "")
      }
      data-page="automation-entry"
    >
      {recordsOnly && <h2>自动化记录</h2>}
      {!recordsOnly && !studio && (
        <nav
          className="automation-nav compact-route-nav"
          aria-label="自动化导航"
        >
          <ChainPicker
            plugins={plugins}
            pluginId={scope.pluginId}
            chainId={scope.chainId}
            choose={enterChain}
          />
          {chain && plugin && (
            <button onClick={() => enterChain(plugin.id, chain.id)}>
              本轮工作
            </button>
          )}
          {current.view === "editor" &&
            chain &&
            !chain.targetQueue &&
            plugin && (
              <button onClick={() => openEditor(plugin.id, chain.id)}>
                新一轮测试
              </button>
            )}
          <button
            aria-current={current.view === "resume" ? "page" : undefined}
            onClick={() => go({ view: "resume", ...scope })}
          >
            集合与草稿
          </button>
          <button
            aria-current={current.view === "history" ? "page" : undefined}
            onClick={() => go({ view: "history", ...scope })}
          >
            运行历史
          </button>
        </nav>
      )}
      <div className="automation-workbody">
        {error && (
          <p role="alert" className="error-text">
            {error}
          </p>
        )}
        {[...new Set([...catalogErrors, ...errors])].map((e) => (
          <p role="status" className="notice" key={e}>
            {e}
          </p>
        ))}
        {current.view === "new" && (
          <p role="status">
            {loaded && !plugins.some((p) => newTestChains(p).length)
              ? "当前没有可用的业务链路。可查看已保存的集合和运行历史，或在设置中更换插件目录。"
              : "正在打开工作区…"}
          </p>
        )}
        {(current.view === "resume" || current.view === "history") &&
          current.pluginId && (
            <div className="toolbar">
              <strong>
                {plugin?.name ?? current.pluginId} ·{" "}
                {chain?.title ?? current.chainId}
              </strong>
              {current.collectionId && <span>当前集合的记录</span>}
              <button
                className="text-button"
                onClick={() => go({ view: current.view })}
              >
                查看全部链路
              </button>
            </div>
          )}
        {current.view === "resume" && (
          <>
            <TaskContinuation
              tasks={tasks.filter(
                (t) =>
                  (!scope.pluginId || t.pluginId === scope.pluginId) &&
                  (!scope.chainId || t.chainId === scope.chainId),
              )}
              open={openTask}
            />
            {plugins.flatMap((p) =>
              p.chains.flatMap((c) => {
                if (
                  !isBuildStudio(p.id, c.id) ||
                  (scope.pluginId && scope.pluginId !== p.id) ||
                  (scope.chainId && scope.chainId !== c.id)
                )
                  return [];
                const key = roundKey(p.id, c.id);
                const round = readBuildRound(p.id, c);
                if (!round) return [];
                return [
                  <button
                    key={key}
                    data-round={p.id + ":" + c.id}
                    className="run-row"
                    onClick={() =>
                      go({
                        view: "round",
                        pluginId: p.id,
                        chainId: c.id,
                        collectionId: round.collection.id,
                        studioPage: "work",
                      })
                    }
                  >
                    <strong>{round.collection.title}</strong>
                    <span>{p.name} · 继续本轮</span>
                  </button>,
                ];
              }),
            )}
            <CollectionLibrary
              saved={saved}
              save={save}
              plugins={plugins}
              scope={scope}
              open={openEditor}
              prepare={prepare}
              history={(c) =>
                go({
                  view: "history",
                  pluginId: c.pluginId,
                  chainId: c.chainId,
                  collectionId: c.id,
                })
              }
            />
            {plugins
              .filter((p) => !scope.pluginId || p.id === scope.pluginId)
              .flatMap((p) =>
                p.chains
                  .filter(
                    (c) =>
                      c.targetQueue &&
                      (!scope.chainId || scope.chainId === c.id),
                  )
                  .map((c) => {
                    const key = "target-queue:" + p.id + ":" + c.id;
                    const draft = readDraft(key) as { title?: string } | null;
                    if (!draft) return null;
                    return (
                      <button
                        className="run-row"
                        key={key}
                        onClick={() => openEditor(p.id, c.id)}
                      >
                        <strong>{draft.title || c.title}</strong>
                        <span>{p.name} · 继续准备队列</span>
                      </button>
                    );
                  }),
              )}
          </>
        )}
        {(current.view === "editor" || current.view === "round") &&
          plugin &&
          chain &&
          (chain.targetQueue ? (
            <TargetQueuePanel
              plugins={plugins}
              switchChain={enterChain}
              exit={() => go({ view: "resume" })}
              history={() => go({ view: "history", ...scope })}
              key={plugin.id + ":" + chain.id}
              plugin={plugin}
              chain={chain}
              queue={chain.targetQueue}
              openTask={openTask}
            />
          ) : studioProps ? (
            <WorkspaceStudio
              key={studioKey}
              {...studioProps}
              useSaved={prepare}
              useDraftInRound={(v) => loadRound(v, true)}
              exit={() => go({ view: "resume" })}
            />
          ) : (
            <CollectionEditor
              key={plugin.id + ":" + chain.id + ":" + current.collectionId}
              plugin={plugin}
              chain={chain}
              collectionId={current.collectionId}
              saved={saved}
              save={save}
              openTask={openTask}
              openCollection={(id) => openEditor(plugin.id, chain.id, id)}
              switchCollection={() => go({ view: "resume", ...scope })}
              history={() =>
                go({
                  view: "history",
                  ...scope,
                  collectionId: current.collectionId,
                })
              }
            />
          ))}
        {(current.view === "editor" || current.view === "round") &&
          loaded &&
          !chain && (
            <p role="status">
              当前链路不可用，可在「继续编辑」查看已保存的集合快照。
            </p>
          )}
        {current.view === "history" && (
          <section>
            <div className="section-heading">
              <h2>任务与运行记录</h2>
              <button onClick={() => void importRecord()}>导入本轮记录</button>
            </div>
            {visibleTasks.map((t) => (
              <button
                className="run-row"
                key={taskKey(t)}
                onClick={() => openTask({ pluginId: t.pluginId, taskId: t.id })}
              >
                <strong>{t.title}</strong>
                <span>
                  {t.pluginId} · {t.phase.label} · {statusLabels[t.outcome]}
                </span>
                <small>{new Date(t.startedAt).toLocaleString()}</small>
              </button>
            ))}
            {!visibleTasks.length && (
              <p>
                {tasksLoading
                  ? "正在读取任务记录…"
                  : "当前范围还没有自动化任务。"}
              </p>
            )}
          </section>
        )}
        {loadChoice && (
          <Dialog title="载入已有集合" onClose={() => setLoadChoice(undefined)}>
            <p>
              当前已有本轮配置。追加会保留本轮版本和选值。替换会使用「
              {loadChoice.collection.title}」的保存配置。
            </p>
            <div className="toolbar">
              <button onClick={() => setLoadChoice(undefined)}>取消</button>
              <button onClick={() => loadRound(loadChoice, false)}>
                替换本轮
              </button>
              <button
                className="primary"
                onClick={() => loadRound(loadChoice, true)}
              >
                追加到本轮
              </button>
            </div>
            {error && (
              <p role="alert" className="error-text">
                {error}
              </p>
            )}
          </Dialog>
        )}
        {preparing && preparePlugin && prepareChain && (
          <SavedRunPreparation
            saved={preparing}
            plugin={preparePlugin}
            chain={prepareChain}
            close={() => setPreparing(undefined)}
            edit={() => {
              setPreparing(undefined);
              openEditor(
                preparePlugin.id,
                prepareChain.id,
                preparing.collection.id,
              );
            }}
            openTask={(ref) => {
              setPreparing(undefined);
              openTask(ref);
            }}
          />
        )}
      </div>
    </section>
  );
}
