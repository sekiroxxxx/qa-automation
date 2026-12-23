import type {
  BuildDraft,
  ReplayOrigin,
} from "../../../domain/automation/buildDraft";
import { sameReplay } from "../../../domain/automation/buildDraft";
import { useEffect, useState } from "react";
import {
  recordSchema,
  type PluginDescriptor,
  type TaskRef,
  type AutomationRecord,
  type AutomationTask,
} from "@qa/automation-contracts";
import type { SavedCollection } from "../../../domain/automation/collections";
import type { AutomationLocation } from "../navigation";
import { chooseFile } from "../../browserBridge";
import {
  draftKeys,
  readDraft,
  replaceStoredDraft,
  useDraftRevision,
} from "../../components/useDraft";
import { lastChain } from "../workspace/navigationMemory";
import {
  creatorRoundBeforeRetry,
  dashboardBuildDraft,
  readBuildRound,
} from "./automaticBuildDraft";
import {
  buildDraftSchema,
  buildRoundStorageKey,
  creatorRetryPrefix,
  isBuildStudio,
  isCreatorBuild,
  newTestChains,
  roundKey,
} from "./buildStudioModel";
import { draftFailure } from "../../draftStore";
import { message } from "./presentation";
import type { StudioProps } from "./useBuildStudio";
import { TaskView } from "./TaskView";
import {
  replayGroups,
  replayRound,
} from "../../../domain/automation/buildReplay";
import { collectionDraftKey } from "./collectionDrafts";
import { useTasks } from "./useTasks";

export type WorkspaceProps = {
  back: () => void;
  backLabel?: string;
  showHistory?: () => void;
  openTask: (ref: TaskRef, versionItemId?: string) => void;
  follow?: (
    record: AutomationRecord,
    item: AutomationTask["items"][number],
  ) => void;
  reference?: TaskRef;
  initialVersionId?: string;
  recordsOnly?: boolean;
  visible?: boolean;
  saved: SavedCollection[];
  save: (values: SavedCollection[]) => Promise<boolean>;
  location?: AutomationLocation;
  navigate?: (next: AutomationLocation) => void;
};

export function creatorBuildChain(plugins: PluginDescriptor[]) {
  const chain = plugins
    .find((p) => p.id === "creator-build")
    ?.chains.find((c) => c.id === "build");
  return chain?.caseTargets &&
    chain.supportsPrepareCases &&
    chain.selectionMode === "cases" &&
    !chain.targetQueue
    ? chain
    : undefined;
}

export function useWorkspace(
  {
    back,
    backLabel,
    showHistory,
    openTask,
    follow,
    reference,
    initialVersionId,
    recordsOnly = false,
    visible = true,
    saved,
    save,
    location,
    navigate,
  }: WorkspaceProps,
  creatorOnly: boolean,
) {
  const [hostId, setHostId] = useState<string>();
  const [plugins, setPlugins] = useState<PluginDescriptor[]>([]);
  const [catalogErrors, setCatalogErrors] = useState<string[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");

  const { tasks, errors, loading: tasksLoading } = useTasks(visible);
  useDraftRevision();
  useEffect(() => {
    let live = true;
    void window.qa
      .plugins()
      .then(
        (c) => {
          if (live) {
            setPlugins(
              creatorOnly
                ? c.plugins.filter((p) => p.id === "creator-build")
                : c.plugins,
            );
            setHostId(c.hostId);
            setCatalogErrors(c.errors);
          }
        },
        (e) => {
          if (live) setError(message(e));
        },
      )
      .finally(() => {
        if (live) setLoaded(true);
      });
    return () => {
      live = false;
    };
  }, [creatorOnly]);
  const creatorChain = creatorBuildChain(plugins);
  useEffect(() => {
    if (
      !visible ||
      !loaded ||
      recordsOnly ||
      reference ||
      (location && location.view !== "new")
    )
      return;
    if (creatorOnly) {
      if (creatorChain && !tasksLoading) enterChain("creator-build", "build");
      return;
    }
    const available = plugins.flatMap((p) =>
      newTestChains(p).map((c) => ({ p, c })),
    );
    const first =
      available.find(
        ({ p, c }) => p.id === "creator-build" && c.id === "build",
      ) ?? available[0];
    if (first && (!isCreatorBuild(first.p.id, first.c.id) || !tasksLoading))
      enterChain(first.p.id, first.c.id);
  }, [
    creatorChain,
    creatorOnly,
    visible,
    loaded,
    plugins,
    recordsOnly,
    reference,
    location,
    tasksLoading,
  ]);
  const retryChain =
    reference?.pluginId === "creator-build" ? creatorChain : undefined;
  function openReplay(origin: ReplayOrigin, create: () => BuildDraft) {
    const { pluginId, chainId } = origin;
    const prefix = roundKey(pluginId, chainId) + ":";
    const existing = draftKeys(prefix + creatorRetryPrefix).filter((key) => {
      const draft = buildDraftSchema.safeParse(readDraft(key)).data;
      return draft && sameReplay(origin, draft);
    });
    if (existing.length > 1)
      throw new Error("存在多份同来源复跑草稿，请先核对。");
    let id = existing[0]?.slice(prefix.length);
    if (!id) {
      const retry = create();
      id = retry.collection.id;
      const problem = replaceStoredDraft(
        buildRoundStorageKey(pluginId, chainId, id),
        {
          ...retry,
          draftId: crypto.randomUUID(),
          replayOf: origin,
        },
      );
      if (problem) throw new Error(problem);
    }
    navigate?.({
      view: "round",
      pluginId,
      chainId,
      collectionId: id,
      studioPage: "work",
    });
  }
  const taskView = reference ? (
    <TaskView
      key={reference.pluginId + ":" + reference.taskId}
      reference={reference}
      lifecycleHost={
        retryChain?.setupActions?.some(
          (action) => action.id === "queryLifecycle",
        )
          ? hostId
          : undefined
      }
      backLabel={backLabel}
      showHistory={showHistory}
      stableStore={{ saved, save }}
      initialVersionId={initialVersionId}
      visible={visible}
      studioNavigate={
        (
          creatorOnly
            ? !!retryChain
            : plugins.some((p) => p.id === reference.pluginId)
        )
          ? (studioPage, chainId) =>
              navigate?.(
                studioPage === "history" &&
                  !isCreatorBuild(reference.pluginId, chainId)
                  ? { view: "history", pluginId: reference.pluginId, chainId }
                  : {
                      view: "round",
                      pluginId: reference.pluginId,
                      chainId,
                      collectionId: crypto.randomUUID(),
                      studioPage,
                    },
              )
          : undefined
      }
      retryRound={
        navigate && retryChain
          ? (record: AutomationRecord, origin) => {
              if (
                record.task.id !== reference.taskId ||
                record.task.pluginId !== reference.pluginId ||
                record.request.collection.revision !== retryChain.revision
              )
                throw new Error("原任务身份或链路修订已变化，请重新核对。");
              if (
                record.request.target.buildMode === "automatic"
                  ? !retryChain.supportsAutomaticBuild ||
                    !retryChain.caseTargets
                  : !retryChain.supportsExecutionGroups
              )
                throw new Error("当前执行器不支持原报告的构建方式。");
              openReplay(
                {
                  ...reference,
                  chainId: retryChain.id,
                  requestId: record.request.requestId,
                  intent: "round",
                },
                () => replayRound(record, retryChain.caseTargets, origin),
              );
            }
          : undefined
      }
      retryGroups={
        navigate && retryChain?.supportsExecutionGroups
          ? (source, requestId) => {
              if (source.collection.revision !== retryChain.revision)
                throw new Error("报告的构建链路修订已变化，请重新确认用例。");
              openReplay(
                {
                  ...reference,
                  chainId: retryChain.id,
                  requestId,
                  intent: "failed",
                },
                () => replayGroups(source, "failed"),
              );
            }
          : undefined
      }
      retryAutomatic={
        navigate && retryChain?.supportsAutomaticBuild && retryChain.caseTargets
          ? (row, requestId) =>
              openReplay(
                {
                  ...reference,
                  chainId: retryChain.id,
                  requestId,
                  intent: "project",
                  targetItemId: row.versionItemId,
                },
                () => {
                  const previous = readBuildRound(
                    reference.pluginId,
                    retryChain,
                  );
                  return dashboardBuildDraft(
                    retryChain,
                    [row],
                    {
                      projectRoot: previous?.creatorSettings?.projectRoot ?? "",
                      defaultTemplate:
                        previous?.creatorSettings?.defaultTemplate ??
                        "hello-world",
                      retry: true,
                    },
                    creatorRetryPrefix + crypto.randomUUID(),
                  );
                },
              )
          : undefined
      }
      back={back}
      follow={follow}
    />
  ) : null;
  const current: AutomationLocation = recordsOnly
    ? { view: "history" }
    : (location ?? { view: "new" });
  const plugin =
    current.view === "new"
      ? undefined
      : plugins.find((p) => p.id === current.pluginId);
  const chain =
    current.view === "new"
      ? undefined
      : plugin?.chains.find((c) => c.id === current.chainId);
  const failure =
    current.view === "round"
      ? draftFailure(
          buildRoundStorageKey(
            current.pluginId,
            current.chainId,
            current.collectionId,
          ),
        )
      : current.view === "editor" &&
        draftFailure(
          chain?.targetQueue
            ? "target-queue:" + current.pluginId + ":" + current.chainId
            : collectionDraftKey({
                pluginId: current.pluginId,
                chainId: current.chainId,
                id: current.collectionId,
              }),
        );
  function go(next: AutomationLocation) {
    if (failure) {
      setError("当前草稿保存失败，请在原处重试或丢弃后再切换。");
      return;
    }
    setError("");
    navigate?.(next);
  }
  function openEditor(
    pluginId: string,
    chainId: string,
    collectionId: string = crypto.randomUUID(),
  ) {
    go({ view: "editor", pluginId, chainId, collectionId });
  }
  function enterChain(pluginId: string, chainId: string) {
    if (isCreatorBuild(pluginId, chainId)) {
      const active = tasks.find(
        (task) =>
          task.pluginId === pluginId &&
          task.chainId === chainId &&
          ["preparing", "running", "stopping"].includes(task.lifecycle),
      );
      if (active) {
        openTask({ pluginId, taskId: active.id });
        return;
      }
    }
    const savedLocation = lastChain(pluginId, chainId);
    if (savedLocation && (!creatorOnly || savedLocation.view === "round")) {
      go(
        isCreatorBuild(pluginId, chainId) &&
          savedLocation.view === "round" &&
          savedLocation.studioPage === "library"
          ? { ...savedLocation, studioPage: "work" }
          : savedLocation,
      );
      return;
    }
    if (isBuildStudio(pluginId, chainId))
      go({
        view: "round",
        pluginId,
        chainId,
        collectionId: crypto.randomUUID(),
      });
    else openEditor(pluginId, chainId);
  }
  async function importRecord() {
    try {
      const file = await chooseFile();
      if (!file) return;
      const record = recordSchema.parse(JSON.parse(await file.text()));
      if (
        creatorOnly &&
        !isCreatorBuild(record.task.pluginId, record.task.chainId)
      )
        throw new Error("请选择 Creator 构建运行记录。");
      await window.qa.importRecord(record);
      openTask({ pluginId: record.task.pluginId, taskId: record.task.id });
    } catch (e) {
      setError(message(e));
    }
  }

  const studioProps: StudioProps | undefined =
    (current.view === "round" || current.view === "editor") &&
    plugin &&
    chain &&
    isBuildStudio(plugin.id, chain.id)
      ? {
          importRecord: creatorOnly ? importRecord : undefined,
          standalone: creatorOnly,
          hostId,
          visible,
          plugins,
          switchChain: enterChain,
          plugin,
          chain,
          round: current.view === "round",
          collectionId: current.collectionId,
          saved,
          save,
          openTask,
          returnToRound: (page = "work") => {
            const savedRound = readBuildRound(plugin.id, chain);
            const original = savedRound?.creatorSettings?.retry
              ? creatorRoundBeforeRetry(
                  chain,
                  String(savedRound.target.dashboardPath ?? ""),
                )
              : savedRound;
            if (savedRound?.creatorSettings?.retry && original) {
              const problem = replaceStoredDraft(
                roundKey(plugin.id, chain.id),
                original,
              );
              if (problem) {
                setError(problem);
                return;
              }
            }
            go({
              view: "round",
              pluginId: plugin.id,
              chainId: chain.id,
              collectionId: original?.collection.id ?? crypto.randomUUID(),
              studioPage: page,
            });
          },
          page: current.studioPage ?? "work",
          historyId: current.historyId,
          tasks,
          tasksLoading,
          switchPage: (studioPage, historyId) =>
            go({ ...current, studioPage, historyId }),
          openSaved: (id) => openEditor(plugin.id, chain.id, id),
        }
      : undefined;
  const studioKey =
    studioProps &&
    [
      current.view,
      studioProps.plugin.id,
      studioProps.chain.id,
      studioProps.collectionId,
    ].join(":");
  return {
    taskView,
    creatorChain,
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
  };
}
