import {
  usePlanNavigation,
  useReviewFocus,
} from "../creator/usePlanNavigation";
import { useEditorPosition } from "../creator/useEditorPosition";
import { versionSummary } from "../creator/versionSummary";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  advanceDraft,
  creatorMode,
  effectiveFingerprint,
  effectiveInput,
  subsetForPreview,
} from "../../../domain/automation/buildPlan";
import {
  taskStarts,
  previewTask,
  startTask,
  invalidatePreview,
} from "./taskRuntime";
import {
  draftIdentity,
  originalProjectTarget,
  creationIsStale,
} from "../../../domain/automation/buildDraft";
import {
  addBuildVersions,
  changeBuildTarget,
  toolApplicationKey,
  singleBucket,
} from "../../../domain/automation/buildTargets";
import { awaitDraftWrite, detachedPreparations } from "../../draftStore";
import { z } from "zod";
import {
  collectionMembers,
  type CaseDefinition,
  type Collection,
  type CollectionMember,
  type PluginDescriptor,
  type PrepareCasesResult,
  type TaskPreview,
  type TaskRef,
  type AutomationTask,
} from "@qa/automation-contracts";
import { type SavedCollection } from "../../../domain/automation/collections";
import {
  targetFingerprint,
  updateCaseTargets,
} from "../../../domain/automation/targetDrafts";
import {
  readDraft,
  replaceStoredDraft,
  useDraft,
  useViewState,
} from "../../components/useDraft";
import { collectionDraftKey } from "./collectionDrafts";
import {
  asGroups,
  buildDraftSchema,
  buildRoundStorageKey,
  collectionOrigins,
  creatorRetryPrefix,
  defaultCreatorSettings,
  freshMaterialTarget,
  isCreatorBuild,
  legacyRoundKey,
  loadBuildSelection,
  hasBuildContent,
  scopeOf,
  sameCreatorTarget,
  selectedCollection,
  studioUnits,
  type BuildChain,
  type BuildDraft,
  type BuildTarget,
  type BuildUnit,
  type CreatorSettings,
} from "./buildStudioModel";
import {
  DashboardReadButton,
  environmentValues,
  rememberedEnvironment,
  withEnvironment,
} from "./BuildEnvironment";
import { ChainPicker } from "./ChainPicker";
import {
  automaticVersions,
  clearAgcApprovals,
  migrateCreatorRound,
  updateAutomaticMaterials,
} from "./automaticBuildDraft";
import { automaticBuildStages } from "./automaticBuildProgress";
import {
  creationNeedsReview,
  matchesCreationTarget,
  matchesCreatedReceipt,
  projectInstallation,
  useProjectCreationJournal,
  type CreatedProject,
  type ProjectCreationAttempt,
} from "./projectCreation";
import { creatorPlatformCategory } from "./BuildPlatformTree";
import {
  applyVersionEdits,
  versionEditorDraft,
  versionPreparation,
} from "./BuildVersionEditor";
import { buildVersionRows, versionValue } from "./BuildVersionTargets";
import {
  buildDraftProgress,
  type BuildOperation,
  type Progress,
} from "./BuildProgress";
import { copyGroup } from "./ExecutionGroups";
import { newMember } from "./ExecutionMembers";
import { requestCollectionPreview } from "./previewCollection";
import {
  pendingVersionPreparations,
  prepareBuildVersion,
} from "./prepareBuildVersion";
import { message } from "./presentation";
import {
  stableVersion,
  editStableVersion,
  singleSlot,
  type StableCase,
  type StableBinding,
  type CaseSource,
} from "../../../domain/automation/stableCases";
import { usePreparationSession } from "../creator/usePreparationSession";
import { checkRetirements, confirmPreparations } from "./buildReferences";
import { cachePlan } from "./stableSources";
import {
  explicitWorkspace,
  workspaceSource,
  recordedSources,
  type VersionChoice,
} from "../../../domain/automation/versionChoices";
export type StudioProps = {
  standalone?: boolean;
  importRecord?: () => void;
  hostId?: string;
  visible: boolean;
  plugin: PluginDescriptor;
  chain: BuildChain;
  plugins: PluginDescriptor[];
  switchChain: (pluginId: string, chainId: string) => void;
  collectionId: string;
  round: boolean;
  saved: SavedCollection[];
  save: (rows: SavedCollection[]) => Promise<boolean>;
  openTask: (ref: TaskRef, versionItemId?: string) => void;
  returnToRound?: (page?: "work" | "library") => void;
  page: "work" | "library" | "history";
  historyId?: string;
  tasks: AutomationTask[];
  tasksLoading: boolean;
  switchPage: (
    page: "work" | "library" | "history",
    historyId?: string,
  ) => void;
  openSaved: (id: string) => void;
  useSaved: (s: SavedCollection) => void;
  useDraftInRound: (s: SavedCollection) => void;
  exit: () => void;
};
export type Modal =
  | "environment"
  | "environmentDirect"
  | "environmentDashboard"
  | "buildVersion"
  | "buildVersions"
  | "automaticProject"
  | "roundAgc"
  | "versionAgc"
  | "newBuildVersion"
  | "removeBuildVersion"
  | "project"
  | "createProject"
  | "materials"
  | "load"
  | "save"
  | "rename"
  | "newGroup"
  | "revision"
  | "discardReplay"
  | "newRound"
  | "convertLegacy"
  | null;
export function pathName(value: unknown) {
  return typeof value === "string"
    ? (value.split(/[\\/]/).filter(Boolean).at(-1) ?? value)
    : "";
}
export function metaFor(d: CaseDefinition) {
  const ctx = d.source?.context;
  return ctx
    ? [ctx.creatorVersion, ctx.projectPath]
        .filter((x) => typeof x === "string" && x)
        .join(" · ")
    : "";
}
function startupTarget(creator: boolean, defaults: BuildTarget): BuildTarget {
  if (!creator) return { ...defaults };
  return withEnvironment(defaults, environmentValues(rememberedEnvironment()));
}
export function useBuildStudio({
  standalone = false,
  importRecord,
  hostId,
  visible,
  plugin,
  chain,
  collectionId,
  plugins,
  switchChain,
  round,
  saved,
  save,
  openTask,
  returnToRound,
  page,
  switchPage,
  openSaved,
  useSaved,
  useDraftInRound,
  tasks,
  tasksLoading,
  historyId,
  exit,
}: StudioProps) {
  const creator = !!chain.supportsPrepareCases;
  const creatorBuild = isCreatorBuild(plugin.id, chain.id);
  const unresolved = useSyncExternalStore(
    taskStarts.subscribe,
    taskStarts.snapshot,
  ).some(
    (n) =>
      n.ref.pluginId === plugin.id &&
      n.ref.chainId === chain.id &&
      !n.task &&
      !n.rejected,
  );
  const activeTask =
    creatorBuild && round
      ? tasks.find(
          (task) =>
            task.pluginId === plugin.id &&
            task.chainId === chain.id &&
            ["preparing", "running", "stopping"].includes(task.lifecycle),
        )
      : undefined;
  const base = round
    ? undefined
    : saved.find(
        (s) =>
          s.collection.pluginId === plugin.id &&
          s.collection.chainId === chain.id &&
          s.collection.id === collectionId,
      );
  const isolatedRetry =
    creatorBuild && round && collectionId.startsWith(creatorRetryPrefix);
  const [migrated] = useState(() =>
    round && creatorBuild && !isolatedRetry
      ? migrateCreatorRound(chain)
      : undefined,
  );
  const [initialDraftId] = useState(() => crypto.randomUUID());
  const initial: BuildDraft = migrated ?? {
    ...(creatorBuild && {
      draftId: initialDraftId,
      creatorSettings: {
        ...defaultCreatorSettings,
        previewScope: "selected-groups" as const,
      },
    }),
    target: base
      ? freshMaterialTarget(base.target)
      : startupTarget(creator, chain.targetDefaults),
    collection: base?.collection ?? {
      id: collectionId,
      title: chain.title,
      pluginId: plugin.id,
      chainId: chain.id,
      revision: chain.revision,
      cases: [],
    },
    ...(base && creator && { definitions: base.definitions }),
    ...(base?.caseTargets && {
      caseTargets: base.caseTargets,
      targetDrafts: base.targetDrafts,
    }),
    ...(base && {
      origins: collectionOrigins(base.collection, base.collection.title),
    }),
  };
  const [storage] = useState(() =>
    round
      ? buildRoundStorageKey(plugin.id, chain.id, collectionId)
      : collectionDraftKey(initial.collection),
  );
  const stored = useDraft<BuildDraft>(
    storage,
    initial,
    buildDraftSchema,
    undefined,
    {
      followStoredValue: creator && !!chain.caseTargets,
    },
  );
  const automaticAvailable =
    round &&
    creatorBuild &&
    !!chain.caseTargets &&
    chain.supportsAutomaticBuild === true;
  function workspace(value: BuildDraft) {
    if (
      !round ||
      !creatorBuild ||
      !chain.caseTargets ||
      creatorMode(value, automaticAvailable) === "all-platforms" ||
      value.creatorSettings?.previewScope === "all-platforms"
    )
      return value;
    return explicitWorkspace(value, chain.caseTargets);
  }
  const draft = {
    ...stored,
    draft: workspace(stored.draft),
    setDraft(next: Parameters<typeof stored.setDraft>[0]) {
      stored.setDraft((previous) => {
        const updated = workspace(
          typeof next === "function" ? next(workspace(previous)) : next,
        );
        return creatorBuild && chain.caseTargets && round
          ? advanceDraft(
              previous,
              updated,
              chain.caseTargets,
              automaticAvailable,
            )
          : updated;
      });
    },
  };
  const ownerId = draftIdentity(draft.draft);
  const projectCreations = useProjectCreationJournal(
    round && creatorBuild ? legacyRoundKey(plugin.id, chain.id) : storage,
    ownerId,
  );
  const [creationRecovery, setCreationRecovery] =
    useState<ProjectCreationAttempt>();
  const roundDraft = draft.draft;
  const caseTargets = chain.caseTargets;
  const versionRows = caseTargets
    ? buildVersionRows(roundDraft.target, caseTargets)
    : [];
  const targetDrafts = roundDraft.targetDrafts ?? [];
  const creatorSettings = roundDraft.creatorSettings ?? defaultCreatorSettings;
  const automaticRows = automaticAvailable
    ? automaticVersions(versionRows.map((row) => row.target))
    : undefined;
  const dashboardQueue = !!(
    automaticRows?.length &&
    automaticRows.every(
      (row) => row.dashboardPath === automaticRows[0].dashboardPath,
    )
  );
  const stableEditor =
    creatorBuild && !round && !!(base?.stable || roundDraft.stableEditing);
  const creatorWorkflow =
    creatorBuild && ((round && !!caseTargets) || stableEditor);
  const previewAllPlatforms =
    !roundDraft.choices &&
    dashboardQueue &&
    creatorMode(roundDraft, automaticAvailable) === "all-platforms";
  const unavailableLegacy =
    creatorWorkflow &&
    round &&
    !previewAllPlatforms &&
    creatorSettings.previewScope === "all-platforms";
  const interactive =
    creatorWorkflow && round && !previewAllPlatforms && !unavailableLegacy;
  const convertLegacy = !creatorSettings.retry &&
    (previewAllPlatforms || unavailableLegacy) && (
      <button type="button" onClick={() => open("convertLegacy")}>
        保留队列并改用配置用例
      </button>
    );
  const needsProjectRoot =
    dashboardQueue && automaticRows!.some((row) => !row.projectPath);
  const versionFocus = useViewState("build-version:" + storage, "", z.string());
  const version =
    versionRows.find((row) => row.id === versionFocus.draft) ?? versionRows[0];
  const dashboardVersion = dashboardQueue
    ? automaticRows!.find((row) => row.versionItemId === version?.id)
    : undefined;
  const bucket = version
    ? targetDrafts.find((item) => item.targetItemId === version.id)
    : singleBucket(roundDraft);
  const acquiring = pendingVersionPreparations(
    !version && bucket ? [bucket] : targetDrafts,
  );
  const rowData = version
    ? versionEditorDraft(roundDraft, version)
    : roundDraft;
  const slot = version?.id ?? singleSlot;
  const choice = roundDraft.choices?.[slot];
  const stableMode = interactive && choice?.source === "stable";
  const applied = stableMode ? choice.binding : undefined;
  function updateChoice(
    id: string,
    update: (c: VersionChoice) => VersionChoice,
  ) {
    resetPreview();
    draft.setDraft((previous) => {
      const value = previous.choices?.[id];
      return value
        ? { ...previous, choices: { ...previous.choices, [id]: update(value) } }
        : previous;
    });
  }
  const data: BuildDraft =
    stableMode && !applied
      ? {
          ...rowData,
          collection: { ...rowData.collection, groups: [], cases: [] },
          definitions: [],
        }
      : applied
        ? {
            ...stableVersion(applied, slot),
            target: rowData.target,
            definitions: applied.snapshot.definitions,
          }
        : rowData;
  const [capture, setCapture] = useState<CaseSource>();
  const [restored, setRestored] = useState<{
    slot: string;
    caseId: string;
    previous: StableBinding["changes"][string];
    platform: string;
    group: string;
  }>();
  const [switchTo, setSwitchTo] = useState<StableCase>();
  const editorLocation = useViewState(
    "creator-edit:" + storage,
    undefined,
    z
      .object({
        from: z.enum(["preview", "round"]),
        id: z.string().optional(),
        groupId: z.string().optional(),
      })
      .optional(),
  );
  const edit = editorLocation.draft,
    setEdit = editorLocation.setDraft;
  const [fieldSearch, setFieldSearch] = useState("");
  const [deleteGroup, setDeleteGroup] = useState<BuildUnit>();
  const [clearFields, setClearFields] = useState(false);
  const c = data.collection;
  const defs = creator ? (data.definitions ?? chain.cases) : chain.cases;
  const editor = useRef<HTMLElement>(null);
  const {
    changePlanPosition,
    leavePlan,
    planPosition,
    preview,
    setPreview,
    returnGroup,
    setReturnGroup,
    beginPlan,
  } = usePlanNavigation(
    editor,
    (v) => setComparing(v),
    () => setTab("edit"),
  );
  const target =
    (preview?.versioned || preview?.automatic ? undefined : preview?.target) ??
    (creator && !version ? { ...data.target, platformIds: [] } : data.target);
  const units = studioUnits(c, defs),
    scoped = selectedCollection(data),
    selected = studioUnits(scoped, defs);
  const versionSchema =
    caseTargets && chain.targetSchema.properties?.[caseTargets.itemsKey]?.items;
  const itemChain =
    version && versionSchema
      ? { ...chain, targetSchema: versionSchema }
      : chain;
  const properties = itemChain.targetSchema.properties ?? {};
  const canRetain = !!(
    creatorBuild &&
    version &&
    chain.supportsTargetUses &&
    chain.supportsSessionRefs &&
    properties.retainAfterBuild?.type === "boolean"
  );
  const platforms = creator
    ? defs.map((d) => ({
        id: scopeOf(d) ?? d.id,
        title: d.title,
        category: creatorPlatformCategory(d),
      }))
    : (properties.platforms?.items?.enum ?? []).map((v) => ({
        id: String(v),
        title: properties.platforms.items?.enumLabels?.[String(v)] ?? String(v),
        category: "other" as const,
      }));
  const {
    view,
    focus,
    rail,
    railScope,
    platformFold,
    setPlatformFold,
    promote,
    reveal,
  } = useEditorPosition(
    storage,
    plugin.id,
    chain.id,
    collectionId,
    round,
    version,
    applied,
  );
  const focused = units.find((u) => u.id === focus.draft);
  const platform =
    platforms.find((p) => p.id === view.draft) ??
    platforms.find((p) => p.id === focused?.scopeId) ??
    platforms[0];
  const platformDef = defs.find((d) => (scopeOf(d) ?? d.id) === platform?.id);
  const onPlatform = (u: BuildUnit) =>
    !creator ||
    !platform ||
    u.scopeId === platform.id ||
    u.members.some((m) => m.caseId === platformDef?.id);
  const localUnits = units.filter(onPlatform);
  const active = localUnits.find((u) => u.id === focus.draft) ?? localUnits[0];
  const chosenPlatforms = Array.isArray(target.platforms)
    ? (target.platforms as string[])
    : [];
  const excluded = new Set(data.excluded ?? []);
  const [scene, setScene] = useState(false);
  const [startedQueue, setStartedQueue] = useState<{
    task: AutomationTask;
    path: string;
  }>();
  const [editQueue, setEditQueue] = useState(false);
  const connect = plugin.chains.find(
    (c) => c.id === "connect" && c.targetQueue,
  );
  const [fieldFocus, setFieldFocus] = useState("");
  const [memberFocus, setMemberFocus] = useState("");
  const [query, setQuery] = useState(""),
    [only, setOnly] = useState(
      () => !!base || Object.keys(data.origins ?? {}).length > 0,
    ),
    [tab, setTab] = useState<"directory" | "edit" | "scope">("edit");
  const [modal, setModal] = useState<Modal>(null),
    [name, setName] = useState(""),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const toolKey =
    creatorBuild && modal === "materials"
      ? toolApplicationKey(roundDraft, slot)
      : undefined;
  const [operation, setOperation] = useState<BuildOperation | "other">();
  const [starting, setStarting] = useState(false);
  const [progressFailure, setProgressFailure] = useState<{
    operation: BuildOperation;
    reason: string;
  }>();
  const [comparing, setComparing] = useState(false);
  const busy = operation !== undefined;
  const [singlePrep, setPrep] = useState<{
    result: PrepareCasesResult;
    target: BuildTarget;
    replace: boolean;
  }>();
  const result = versionPreparation(bucket);
  const prep =
    version || bucket
      ? result && {
          result,
          target: version?.target ?? roundDraft.target,
          replace: !!bucket?.replacement,
        }
      : singlePrep;
  const preparingVersion = !!(bucket && acquiring[bucket.targetItemId]);
  const [referenceError, setReferenceError] = useState("");
  const detached = creatorBuild ? detachedPreparations(storage) : [];
  const pendingIds = [...(roundDraft.preparationUses ?? []), ...detached]
    .filter((use) => use.releaseId && !use.confirmation)
    .map((use) => use.releaseId)
    .join(",");
  const supportsRefs =
    creatorBuild &&
    chain.supportsSessionRefs &&
    ["resolvePreparation", "releaseSessionRef"].every((id) =>
      chain.setupActions?.some((a) => a.id === id),
    );
  const checkReferences = () =>
    void checkRetirements(storage).then(
      () => {
        if (mounted.current) setReferenceError("");
      },
      (e) => {
        if (mounted.current) setReferenceError(message(e));
      },
    );
  useEffect(() => {
    if (pendingIds && supportsRefs) checkReferences();
  }, [pendingIds, supportsRefs, storage]);
  // An old preparation result describes the read, not a live connection.
  const binding = roundDraft.preparationUses?.find(
    (use) =>
      !use.releaseId &&
      use.targetItemId === bucket?.targetItemId &&
      use.requestId === bucket?.attempt?.requestId &&
      use.draftId === ownerId &&
      use.bindingRev === (roundDraft.bindingRevisions?.[use.targetItemId] ?? 0),
  );
  const activeUse = binding?.hostId === hostId ? binding : undefined;
  const {
    owner: sessionOwner,
    setObservedOwner,
    bindingNotice,
    setBindingNotice,
    check: checkBinding,
  } = usePreparationSession(
    // Clearing a preview remounts the editor before admission finishes.
    // Its live session query would compete for the same Creator executor.
    starting || operation === "preview" ? undefined : activeUse,
    hostId,
    scene || (creatorWorkflow && page === "work" && !preview && !stableEditor),
    visible,
    supportsRefs,
  );
  function endPreparationBinding(status: string) {
    if (!activeUse) return;
    const original = activeUse;
    const sameUse = (use: typeof original) =>
      use.requestId === original.requestId &&
      use.hostId === original.hostId &&
      use.targetItemId === original.targetItemId;
    const latest = buildDraftSchema.safeParse(readDraft(storage)).data;
    if (!latest?.preparationUses?.some(sameUse)) return;
    draft.setDraft((previous) => ({
      ...previous,
      preparationUses: previous.preparationUses?.filter((use) => !sameUse(use)),
    }));
    setBindingNotice((previous) =>
      previous && previous.requestId !== original.requestId
        ? previous
        : {
            requestId: original.requestId,
            note:
              status === "closed"
                ? "原 Creator 窗口已关闭。"
                : status === "handed-off"
                  ? "原窗口已交给 QA。"
                  : "本次现场绑定已解除。",
          },
    );
    setObservedOwner((previous) =>
      previous?.requestId === original.requestId ? undefined : previous,
    );
  }
  const incompatibleGroups = prep?.replace
    ? units.filter((u) =>
        u.members.some(
          (m) =>
            !prep.result.definitions.some(
              (d) => d.id === m.caseId && d.revision === m.caseRevision,
            ),
        ),
      )
    : [];
  const [multiProject, setMultiProject] = useState("");
  const [actionHost, setActionHost] = useState<HTMLDivElement | null>(null);
  const mounted = useRef(true),
    working = useRef(false),
    region = useRef<HTMLElement>(null);

  const compareEntry = useRef<HTMLButtonElement>(null);
  const editorScroll = useRef(0);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    projectCreations.supersede((attempt) =>
      creationIsStale(
        roundDraft,
        caseTargets,
        attempt,
        (original) =>
          matchesCreationTarget(attempt, original) ||
          matchesCreatedReceipt(attempt, original),
      ),
    );
  }, [roundDraft, caseTargets, projectCreations.attempts]);
  const envPath = String(
    creator
      ? target.launchMode === "dashboard"
        ? (target.dashboardPath ?? "")
        : (target.creatorPath ?? "")
      : (target.executable ?? ""),
  );
  const stale = c.revision !== chain.revision;
  const relevant = saved
    .filter((v) => !v.stable)
    .filter(
      (v) =>
        v.collection.pluginId === plugin.id &&
        v.collection.chainId === chain.id,
    );
  const missing = collectionMembers(scoped).some(
    (m) =>
      !defs.some(
        (d) => d.id === m.caseId && (!creator || m.caseRevision === d.revision),
      ),
  );
  const selectedSources = [
    ...new Set(
      collectionMembers(preview?.collection ?? scoped).flatMap((m) => {
        const d = defs.find(
            (d) =>
              d.id === m.caseId && (!creator || d.revision === m.caseRevision),
          ),
          ctx = d?.source?.context;
        return d &&
          ctx &&
          ((ctx.creatorVersion && ctx.creatorVersion !== target.version) ||
            (ctx.projectPath && ctx.projectPath !== target.projectPath))
          ? [metaFor(d)]
          : [];
      }),
    ),
  ];
  useEffect(() => {
    if (!fieldFocus) return;
    const row = region.current?.querySelector<HTMLElement>(
      (memberFocus && fieldFocus !== "useCurrentConfiguration"
        ? '[data-member-id="' + CSS.escape(memberFocus) + '"] '
        : "") +
        '[data-field-key="' +
        CSS.escape(fieldFocus) +
        '"]',
    );
    const input = row?.matches("select")
      ? row
      : (row?.querySelector<HTMLElement>(
          "input:not([type=checkbox]),select,button",
        ) ?? row?.querySelector<HTMLElement>("input"));
    const section = row?.closest("details");
    if (section) section.open = true;
    input?.focus();
    row?.scrollIntoView({ block: "nearest" });
    setFieldFocus("");
    setMemberFocus("");
  }, [fieldFocus, memberFocus, platform?.id]);
  function resetPreview() {
    setRestored(undefined);
    setPreview(undefined);
    setProgressFailure(undefined);
    setError("");
    setNotice("");
  }
  function changeCreatorSettings(
    update: (settings: CreatorSettings) => CreatorSettings,
  ) {
    resetPreview();
    draft.setDraft((previous) =>
      updateAutomaticMaterials(previous, {
        ...previous,
        creatorSettings: update(
          previous.creatorSettings ?? defaultCreatorSettings,
        ),
      }),
    );
  }
  function change(next: BuildDraft) {
    resetPreview();
    if (applied && next.target === data.target) {
      updateChoice(slot, (current) =>
        current.binding?.snapshot.collection.id ===
        applied.snapshot.collection.id
          ? {
              ...current,
              binding: editStableVersion(
                current.binding,
                slot,
                next.collection,
                next.excluded ?? [],
              ),
            }
          : current,
      );
      return;
    }
    if (caseTargets && version) {
      const { id } = version;
      draft.setDraft((previous) => {
        const edited = applyVersionEdits(previous, caseTargets, id, next);
        return automaticAvailable && data.target !== next.target
          ? updateAutomaticMaterials(previous, edited)
          : edited;
      });
    } else draft.setDraft(next);
  }
  function selectVersion(id: string) {
    setPreview(undefined);
    setOnly(false);
    setFieldSearch("");
    if (
      !applied &&
      !targetDrafts.find((d) => d.targetItemId === id)?.definitions.length
    )
      setEdit(undefined);
    versionFocus.setDraft(id);
    setScene(false);
    setComparing(false);
    setFieldFocus("");
    setQuery("");
    setError("");
    setNotice("");
    setTab("edit");
  }
  function addVersions(targets: BuildTarget[]) {
    if (!caseTargets || !targets.length) return;
    resetPreview();
    const next = addBuildVersions(roundDraft, caseTargets, targets);
    const rows = buildVersionRows(next.target, caseTargets);
    draft.setDraft(next);
    const added = rows.find(
      (r) =>
        !versionRows.some((old) => old.id === r.id) &&
        r.id !== roundDraft.singleItem?.targetItemId,
    );
    if (!version && !singleDirect && rows.length) selectVersion(rows[0].id);
    else if (added) selectVersion(added.id);
    if (singleDirect && rows.length) promote(rows[0].id, choice?.binding);
  }
  function openAddVersion() {
    if (target.launchMode === "dashboard" && target.dashboardPath)
      open("buildVersions");
    else open("newBuildVersion");
  }
  function changeTarget(next: BuildTarget) {
    if (creatorBuild && next.projectPath && next.template) {
      next = { ...next };
      delete next.template;
    }
    if (!sameCreatorTarget(data.target, next)) {
      next = freshMaterialTarget(next);
      delete next.creationReceiptId;
      projectCreations.supersede(
        (attempt) =>
          attempt.roundId === ownerId &&
          attempt.input.targetItemId === version?.id,
      );
    }
    if (
      next.launchMode !== target.launchMode ||
      next.dashboardPath !== target.dashboardPath
    ) {
      setScene(false);
      setEditQueue(false);
    }
    setPrep(undefined);
    if (creatorBuild) {
      resetPreview();
      draft.setDraft((previous) =>
        changeBuildTarget(previous, caseTargets, version?.id, next),
      );
    } else change({ ...rowData, target: next });
  }
  function useCreatedProject(
    attempt: ProjectCreationAttempt,
    result: CreatedProject,
  ) {
    if (attempt.superseded || !mounted.current) return false;
    let applied = false;
    draft.setDraft((previous) => {
      const original = originalProjectTarget(previous, caseTargets, attempt);
      if (original && matchesCreatedReceipt(attempt, original)) {
        applied = true;
        return previous;
      }
      if (!original || !matchesCreationTarget(attempt, original))
        return previous;
      const target = freshMaterialTarget({
        ...original,
        projectPath: result.projectPath,
        creationReceiptId: result.creationReceiptId,
      });
      delete target.template;
      applied = true;
      return changeBuildTarget(
        previous,
        caseTargets,
        attempt.input.targetItemId,
        target,
      );
    });
    if (applied) {
      resetPreview();
      setPrep(undefined);
      setNotice(
        "Creator " +
          result.version +
          " 已使用新建工程 " +
          pathName(result.projectPath) +
          "。",
      );
    }
    return applied;
  }

  function changeEnvironment(environment: BuildTarget) {
    if (
      dashboardQueue &&
      caseTargets &&
      environment.launchMode === "dashboard" &&
      typeof environment.dashboardPath === "string" &&
      environment.dashboardPath
    ) {
      const path = environment.dashboardPath;
      if (envPath === path) return;
      projectCreations.supersede((attempt) => attempt.roundId === ownerId);
      resetPreview();
      draft.setDraft((previous) => {
        const next = updateCaseTargets(
          previous,
          caseTargets,
          buildVersionRows(previous.target, caseTargets).map((row) => {
            const target: BuildTarget = { ...row.target, dashboardPath: path };
            delete target.creationReceiptId;
            return target;
          }),
        );
        return updateAutomaticMaterials(previous, next);
      });
      return;
    }
    changeTarget(withEnvironment(target, environment));
  }
  function open(m: Modal, title = "") {
    // Personal collection files cannot represent per-version choices.
    if (creatorBuild && (m === "save" || m === "load")) return;
    if (m === "newGroup") setNewPlatform(platform?.id ?? "");
    if (m === "project" && (version || interactive))
      setMultiProject(versionValue(target.projectPath));
    setName(title);
    setError("");
    setModal(m);
  }
  function openProjectCreation(recovery?: ProjectCreationAttempt) {
    setCreationRecovery(recovery);
    open("createProject");
  }
  function openCreatorScene() {
    setScene(true);
    if (creatorWorkflow) return;
    setTab("scope");
    requestAnimationFrame(() => {
      region.current
        ?.querySelector<HTMLElement>("#dashboard-session-panel")
        ?.focus({ preventScroll: true });
    });
  }
  function selectUnit(u: BuildUnit) {
    setComparing(false);
    focus.setDraft(u.id);
    if (creator) {
      const id =
        u.scopeId ?? scopeOf(defs.find((d) => d.id === u.members[0]?.caseId));
      if (id) view.setDraft(id);
    }
    setTab("edit");
  }
  function exclude(ids: string[], off: boolean) {
    const next = new Set(data.excluded);
    for (const id of ids) {
      if (off) next.add(id);
      else next.delete(id);
    }
    change({ ...data, excluded: [...next] });
  }
  function writeMembers(u: BuildUnit | undefined, members: CollectionMember[]) {
    let collection: Collection,
      unitId = u?.id;
    if (c.groups || (interactive && !u && !c.cases.length)) {
      if (u)
        collection = {
          ...c,
          groups: (c.groups ?? []).map((g) =>
            g.groupId === u.id ? { ...g, members } : g,
          ),
        };
      else {
        unitId = crypto.randomUUID();
        collection = {
          ...c,
          groups: [
            ...(c.groups ?? []),
            {
              groupId: unitId,
              title: interactive ? "组合 1" : (platform?.title ?? "本轮配置"),
              ...(creator && platform && { scopeId: platform.id }),
              members,
            },
          ],
        };
      }
    } else if (!creator) collection = { ...c, cases: members };
    else
      collection = {
        ...c,
        cases: u
          ? c.cases.flatMap((m) => (m.instanceId === u.id ? members : [m]))
          : [...c.cases, ...members],
      };
    change({ ...data, collection });
    if (unitId) focus.setDraft(unitId);
  }
  function followProject(value: boolean, confirmed = false) {
    if (!platformDef) return;
    const m = active?.members[0] ?? newMember(platformDef, true, false);
    if (value && Object.keys(m.parameters).length && !confirmed) {
      setClearFields(true);
      return;
    }
    writeMembers(active, [
      { ...m, parameters: value ? { useCurrentConfiguration: true } : {} },
    ]);
    setOnly(false);
    setClearFields(false);
  }
  function updateParam(
    def: CaseDefinition,
    member: CollectionMember | undefined,
    key: string,
    next: unknown,
    enabled: boolean,
  ) {
    const peers = active?.members ?? [];
    const m = member ?? newMember(def, creator, false);
    const parameters = { ...m.parameters };
    if (enabled) parameters[key] = next;
    else delete parameters[key];
    const updated = { ...m, parameters };
    writeMembers(
      active,
      member
        ? peers.map((item) =>
            item.instanceId === m.instanceId ? updated : item,
          )
        : [...peers, updated],
    );
  }
  const [newPlatform, setNewPlatform] = useState("");
  function add(copy: boolean) {
    const groups = asGroups(c, defs),
      src = groups.find((g) => g.groupId === active?.id);
    const g =
      copy && src
        ? { ...copyGroup(src), title: src.title + " · 副本" }
        : {
            groupId: crypto.randomUUID(),
            title: name.trim(),
            ...(creator && platform && { scopeId: newPlatform || platform.id }),
            members: [],
          };
    const copyOrigins = { ...origins };
    if (copy && src)
      src.members.forEach((m, i) => {
        if (origins[m.instanceId])
          copyOrigins[g.members[i].instanceId] = origins[m.instanceId];
      });
    change({
      ...data,
      collection: { ...c, cases: [], groups: [...groups, g] },
      origins: copyOrigins,
    });
    focus.setDraft(g.groupId);
    if (adjusting && g.scopeId) {
      view.setDraft(g.scopeId);
      setPlatformFold((prev) => ({
        ...prev,
        platforms: (prev.platforms ?? []).filter((id) => id !== g.scopeId),
      }));
      setComparing(false);
      setQuery("");
      setOnly(false);
      setFieldSearch("");
    }
    setModal(null);
  }
  function move(id: string, direction = -1) {
    const groups = [...asGroups(c, defs)],
      i = groups.findIndex((g) => g.groupId === id);
    const other = creatorWorkflow
      ? localUnits[localUnits.findIndex((u) => u.id === id) + direction]?.id
      : groups[i + direction]?.groupId;
    const j = groups.findIndex((g) => g.groupId === other);
    if (i < 0 || j < 0) return;
    [groups[i], groups[j]] = [groups[j], groups[i]];
    change({ ...data, collection: { ...c, cases: [], groups } });
  }
  function setPlatform(id: string, off: boolean, onlyThis = false) {
    if (!creator) {
      changeTarget({
        ...target,
        platforms: onlyThis
          ? [id]
          : off
            ? chosenPlatforms.filter((x) => x !== id)
            : [...new Set([...chosenPlatforms, id])],
      });
      return;
    }
    const matches = units.filter(
      (u) =>
        u.scopeId === id ||
        u.members.some(
          (m) => m.caseId === defs.find((d) => (scopeOf(d) ?? d.id) === id)?.id,
        ),
    );
    if (onlyThis) {
      change({
        ...data,
        excluded: units
          .filter((u) => !matches.some((m) => m.id === u.id))
          .map((u) => u.id),
      });
      return;
    }
    if (matches.length)
      exclude(
        matches.map((u) => u.id),
        off,
      );
    else {
      const d = defs.find((d) => (scopeOf(d) ?? d.id) === id);
      if (!d) return;
      const m = newMember(d, true, true);
      const collection = c.groups
        ? {
            ...c,
            groups: [
              ...c.groups,
              {
                groupId: crypto.randomUUID(),
                scopeId: id,
                title: d.title,
                members: [m],
              },
            ],
          }
        : { ...c, cases: [...c.cases, m] };
      change({ ...data, collection });
      view.setDraft(id);
    }
  }
  async function perform(
    operation: BuildOperation | "other",
    fn: () => Promise<void>,
  ) {
    const background = creatorWorkflow && operation === "start";
    if (working.current || (background && starting)) return;
    if (background) setStarting(true);
    else {
      working.current = true;
      setOperation(operation);
    }
    setProgressFailure(undefined);
    setError("");
    try {
      await fn();
    } catch (e) {
      if (mounted.current) {
        const reason = message(e);
        // StartRecovery owns the changing receipt, including later recovery.
        if (
          operation === "start" &&
          taskStarts
            .snapshot()
            .some((n) => n.ref.requestId === preview?.plan.requestId)
        )
          return;
        setError(reason);
        if (operation !== "other") setProgressFailure({ operation, reason });
      }
    } finally {
      if (background) setStarting(false);
      else {
        working.current = false;
        if (mounted.current) setOperation(undefined);
      }
    }
  }
  const hasRoundContent = hasBuildContent(roundDraft);
  const inputRev = roundDraft.inputRev ?? 0;
  const bindingRevisions = roundDraft.bindingRevisions ?? {};
  const bindingFingerprint = JSON.stringify(bindingRevisions);
  const scopeRef = useRef({
    chainId: chain.id,
    draftId: ownerId,
    inputRev,
    bindings: bindingRevisions,
  });
  useEffect(() => {
    const old = scopeRef.current;
    const bindingChanged = Object.entries(old.bindings).some(
      ([item, rev]) =>
        old.draftId !== ownerId || bindingRevisions[item] !== rev,
    );
    if (old.draftId === ownerId && old.inputRev === inputRev && !bindingChanged)
      return;
    scopeRef.current = {
      chainId: chain.id,
      draftId: ownerId,
      inputRev,
      bindings: bindingRevisions,
    };
    if (!creatorWorkflow) return;
    if (preview?.inputRev !== inputRev) setPreview(undefined);
    const { bindings, ...previousScope } = old;
    const scope = bindingChanged
      ? {
          ...previousScope,
          inputRev: old.draftId === ownerId ? inputRev : old.inputRev + 1,
          origin: {
            targets:
              old.draftId === ownerId
                ? Object.entries(bindingRevisions).map(
                    ([targetItemId, bindingRev]) => ({
                      targetItemId,
                      bindingRev,
                    }),
                  )
                : [],
          },
        }
      : previousScope;
    void invalidatePreview(plugin.id, scope).catch((e) => {
      if (mounted.current) setError(message(e));
    });
  }, [
    inputRev,
    ownerId,
    chain.id,
    plugin.id,
    creatorWorkflow,
    bindingFingerprint,
  ]);

  function verifyCasePreview(fingerprint: string, revision: number) {
    const latest = buildDraftSchema.safeParse(
      readDraft(storage) ?? initial,
    ).data;
    if (latest && (latest.inputRev ?? 0) === revision) {
      try {
        if (
          effectiveFingerprint(
            workspace(latest),
            caseTargets,
            creatorMode(workspace(latest), automaticAvailable),
          ) === fingerprint
        )
          return true;
      } catch {
        /* invalidated below */
      }
    }
    resetPreview();
    setError("本轮配置或用例已变化，请重新预览。");
    return false;
  }
  function review(
    scope: Collection,
    subset?: NonNullable<ReturnType<typeof subsetForPreview>>,
  ) {
    if (
      subset &&
      (!preview?.fingerprint ||
        !verifyCasePreview(preview.fingerprint, preview.inputRev ?? 0))
    )
      return;
    void perform("preview", async () => {
      setPreview(undefined);
      if (!creatorWorkflow) {
        const plan = await requestCollectionPreview(chain, scope, target, defs);
        if (mounted.current)
          setPreview({ plan, collection: scope, target, definitions: defs });
        return;
      }
      if (roundDraft.collection.revision !== chain.revision)
        throw new Error("集合修订已变化，请核对当前定义。");
      const mode = creatorMode(roundDraft, automaticAvailable);
      if (mode !== "all-platforms" && !chain.supportsExecutionGroups)
        throw new Error("此链路未开放执行组合。");
      const fingerprint = effectiveFingerprint(roundDraft, caseTargets, mode);
      const input =
        subset?.input ?? effectiveInput(roundDraft, caseTargets, mode);
      const { request, origin, issues, originalGroups, originalMembers } =
        input;
      const automatic = mode === "all-platforms";
      if (
        !canRetain &&
        caseTargets &&
        buildVersionRows(request.target, caseTargets).some(
          (row) => row.target.retainAfterBuild === true,
        )
      )
        throw new Error("当前执行器无法保留构建窗口，请取消保留或更新执行器。");
      const versioned =
        !automatic && request.targetDefinitions && caseTargets
          ? {
              descriptor: caseTargets,
              request: {
                target: request.target,
                targetDefinitions: request.targetDefinitions,
              },
            }
          : undefined;
      const plan: TaskPreview = issues.length
        ? {
            pluginId: plugin.id,
            chainId: chain.id,
            id: crypto.randomUUID(),
            requestId: request.requestId,
            title: request.title,
            reason: "请先修正下列选值，再更新预览。",
            canStart: false,
            diagnostics: issues,
            selectedCount: collectionMembers(request.collection).length,
            resolvedCount: null,
            plannedSubmissions: null,
            items: [],
          }
        : await previewTask(plugin.id, request, {
            chainId: chain.id,
            draftId: ownerId,
            inputRev,
            origin,
          });
      if (!mounted.current || !verifyCasePreview(fingerprint, inputRev)) return;
      beginPlan(
        versioned,
        edit?.from === "preview" ? edit.id : version?.id,
        !!subset,
        comparing,
      );
      setReturnGroup(edit);
      setEdit(undefined);
      setComparing(false);
      setPreview({
        plan,
        subset: subsetForPreview(input, plan, caseTargets),
        omitted: subset && [...(preview?.omitted ?? []), ...subset.omitted],
        collection: request.collection,
        definitions: request.definitions,
        target: request.target,
        originalGroups,
        sources: recordedSources(origin, !!versioned),
        originalMembers,
        localValidation: !!issues.length,
        versioned,
        fingerprint,
        inputRev,
        ...(automatic && { automatic: true }),
      });
      setTab("edit");
    });
  }
  function start() {
    if (
      (creatorWorkflow &&
        (unresolved || !!activeTask || !!draft.storageError)) ||
      !preview?.plan.canStart ||
      preview.plan.diagnostics?.some((d) => d.status === "blocked") ||
      (preview.automatic && !preview.plan.automaticPlan)
    )
      return;
    if (
      preview.fingerprint &&
      !verifyCasePreview(preview.fingerprint, preview.inputRev ?? 0)
    )
      return;
    void perform("start", async () => {
      setPreview(undefined);
      let submission: unknown;
      const task = await startTask(
        plugin.id,
        preview.plan,
        creatorBuild
          ? async () => {
              draft.setDraft((previous) => {
                if (
                  draftIdentity(previous) !== ownerId ||
                  (previous.inputRev ?? 0) !== inputRev
                )
                  throw new Error("确认的草稿已变化，请重新预览。");
                const consumed = clearAgcApprovals(previous);
                return supportsRefs
                  ? confirmPreparations(
                      consumed,
                      {
                        pluginId: plugin.id,
                        chainId: chain.id,
                        requestId: preview.plan.requestId,
                        previewId: preview.plan.id,
                      },
                      preview.versioned
                        ? new Set(
                            preview.versioned.request.targetDefinitions?.map(
                              (t) => t.targetItemId,
                            ),
                          )
                        : undefined,
                    )
                  : consumed;
              });
              submission = readDraft(storage);
              await awaitDraftWrite(storage);
            }
          : undefined,
      );
      const editedAfterStart = readDraft(storage) !== submission;
      if (roundDraft.replayOf && submission && !editedAfterStart) {
        const { replayOf, ...accepted } = buildDraftSchema.parse(submission);
        replaceStoredDraft(storage, accepted);
      }
      if (supportsRefs) checkReferences();
      if (creatorWorkflow && !preview.automatic)
        cachePlan(
          task,
          preview.collection,
          preview.definitions,
          preview.versioned?.request.targetDefinitions,
        );
      if (mounted.current) {
        if (creatorWorkflow && editedAfterStart)
          setNotice("原计划已启动。本轮修改保留在草稿中，可回到任务查看进度。");
        else openTask({ pluginId: task.pluginId, taskId: task.id });
      }
    });
  }
  function fetchCases() {
    if (caseTargets && (version || creatorBuild)) {
      resetPreview();
      void prepareBuildVersion(
        storage,
        roundDraft,
        caseTargets,
        version?.id,
        supportsRefs && hostId
          ? { hostId, automatic: automaticAvailable }
          : undefined,
      ).catch((error) => {
        if (mounted.current) setError(message(error));
      });
      return;
    }
    void perform("prepare", async () => {
      setPrep(undefined);
      const result = await window.qa.prepareCases(plugin.id, {
        chainId: chain.id,
        target,
      });
      if (!mounted.current) return;
      const replace = collectionMembers(c).some(
        (m) =>
          !result.definitions.some(
            (d) => d.id === m.caseId && d.revision === m.caseRevision,
          ),
      );
      if (result.status !== "failed" && !replace)
        change({ ...data, target, definitions: result.definitions });
      setPrep({ result, replace, target });
      setTab("edit");
    });
  }
  function prepareCurrentVersion() {
    if (!versionValue(target.projectPath).trim()) {
      if (
        canUseProjectCreation &&
        installation &&
        (currentCreation || !projectCreations.error)
      )
        openProjectCreation(currentCreation);
      else open("automaticProject");
      return;
    }
    fetchCases();
  }
  function load(value: SavedCollection, append: boolean) {
    try {
      if (value.stable) throw new Error("请从稳定用例库导入。");
      if (value.collection.revision !== chain.revision)
        throw new Error("请先在集合编辑中核对当前修订");
      const next = loadBuildSelection(
        roundDraft,
        value,
        append,
        creator,
        roundDraft.definitions ?? defs,
      );
      if (!round || isolatedRetry)
        next.collection = { ...next.collection, id: c.id, title: c.title };

      resetPreview();
      if (next.caseTargets) {
        const rows = buildVersionRows(next.target, next.caseTargets);
        if (!rows.some((row) => row.id === version?.id) && rows[0])
          selectVersion(rows[0].id);
      } else setPrep(undefined);
      draft.setDraft(next);
      setModal(null);
      setNotice(append ? "已追加到本轮" : "已载入保存版");
      const u = studioUnits(next.collection, next.definitions ?? defs).at(-1);
      if (u && !next.caseTargets) selectUnit(u);
    } catch (e) {
      setError(message(e));
    }
  }
  async function storeCollection() {
    const wholeScope = selectedCollection(roundDraft);
    const savedScope = version
      ? round
        ? wholeScope
        : roundDraft.collection
      : round
        ? scoped
        : c;
    const value: SavedCollection = {
      collection: {
        ...savedScope,
        id: round ? crypto.randomUUID() : c.id,
        title: name.trim(),
      },
      pluginName: plugin.name,
      target:
        version && caseTargets
          ? {
              ...roundDraft.target,
              [caseTargets.itemsKey]: versionRows.map((row) =>
                freshMaterialTarget(row.target),
              ),
            }
          : freshMaterialTarget(target),
      ...(version &&
        caseTargets && {
          caseTargets,
          targetDrafts: targetDrafts.map((entry) =>
            entry.attempt?.status ? entry : { ...entry, attempt: undefined },
          ),
        }),
      definitions: version
        ? []
        : creator
          ? defs
          : defs.filter((d) =>
              collectionMembers(savedScope).some((m) => m.caseId === d.id),
            ),
    };
    if (!(await save([...saved.filter((s) => s !== base || round), value])))
      throw new Error("集合保存未完成");
    if (!round) {
      const next = {
        ...roundDraft,
        collection: value.collection,
        origins: collectionOrigins(value.collection, value.collection.title),
        excluded: [],
        target: value.target,
      };
      draft.setDraft(next);
      draft.clearDraft(false, next);
      if (data.excluded?.length)
        draft.setDraft({ ...next, excluded: data.excluded });
    }
    setModal(null);
    setNotice("已保存「" + value.collection.title + "」");
  }
  const term = query.trim().toLowerCase();
  const fieldTerm =
    platform?.title.toLowerCase().includes(term) ||
    platform?.id.toLowerCase().includes(term) ||
    active?.title.toLowerCase().includes(term)
      ? ""
      : term;
  const platformDefs = (id: string) =>
    creator
      ? defs.filter((d) => (scopeOf(d) ?? d.id) === id)
      : defs.filter((d) => !d.platforms || d.platforms.includes(id));
  function matches(d: CaseDefinition) {
    return (
      !term ||
      [
        d.id,
        d.title,
        ...Object.entries(d.parameters.properties ?? {}).flatMap(([k, f]) => [
          k,
          f.title ?? "",
        ]),
      ].some((s) => s.toLowerCase().includes(term))
    );
  }
  const platformRows = platforms.map((row) => {
    const definitions = platformDefs(row.id);
    const definitionIds = new Set(
      definitions.map((definition) => definition.id),
    );
    const groups = units.filter(
      (unit) =>
        unit.scopeId === row.id ||
        unit.members.some((member) => definitionIds.has(member.caseId)),
    );
    return {
      ...row,
      groups,
      selected: creator
        ? groups.some((unit) => !excluded.has(unit.id))
        : chosenPlatforms.includes(row.id),
      matches:
        row.title.toLowerCase().includes(term) ||
        row.id.toLowerCase().includes(term) ||
        definitions.some(matches) ||
        groups.some((unit) => unit.title.toLowerCase().includes(term)),
      hits: term
        ? definitions.flatMap((definition) =>
            creator
              ? Object.entries(definition.parameters.properties ?? {})
                  .filter(([key, field]) =>
                    [key, field.title ?? ""].some((value) =>
                      value.toLowerCase().includes(term),
                    ),
                  )
                  .map(([key, field]) => ({ key, title: field.title || key }))
              : matches(definition)
                ? [{ key: definition.id, title: definition.title }]
                : [],
          )
        : [],
    };
  });
  const origins = {
    ...(base ? collectionOrigins(base.collection, base.collection.title) : {}),
    ...data.origins,
  };
  const adjusting =
    creatorWorkflow &&
    page === "work" &&
    !preview &&
    (stableEditor || (interactive && defs.length > 0));
  const configuring =
    creatorWorkflow && page === "work" && !stableEditor && !preview;
  const showComparison =
    creator && comparing && page === "work" && !preview && !creatorWorkflow;
  const showInspector = creatorWorkflow
    ? !!scene
    : !showComparison && (!creatorBuild || (page === "work" && !!envPath));
  const picker = !standalone && (
    <ChainPicker
      plugins={plugins}
      pluginId={plugin.id}
      chainId={chain.id}
      choose={switchChain}
    />
  );
  const narrowTabs = (
    <div className="studio-narrow-tabs">
      {picker}
      {(["directory", "edit", "scope"] as const)
        .filter((k) => showInspector || k !== "scope")
        .map((k, i) => (
          <button aria-pressed={tab === k} key={k} onClick={() => setTab(k)}>
            {
              [
                "目录",
                showComparison ? "对照" : "配置",
                (creator && target.launchMode === "dashboard"
                  ? "启动与本轮 "
                  : "本轮 ") + selected.length,
              ][i]
            }
          </button>
        ))}
    </div>
  );
  const staleMessage =
    c.groups && !chain.supportsExecutionGroups
      ? "此链路未开放执行组合。"
      : stale
        ? "集合修订已变化，请核对当前定义。"
        : missing
          ? "所选成员缺少匹配的定义，请重新获取用例或移出缺项。"
          : "";
  const showingScene = scene && !preview && creator;
  const firstRead = creator && round && page === "work" && !defs.length;
  const dashboard = creator && target.launchMode === "dashboard";
  const setup =
    !envPath || (!dashboard && target.launchMode !== "direct")
      ? "environment"
      : !target.version || !target.creatorPath
        ? dashboard
          ? "dashboard-version"
          : "direct-version"
        : !target.projectPath
          ? "project"
          : undefined;
  const installation = projectInstallation(data.target);
  const canUseProjectCreation =
    plugin.id === "creator-build" &&
    chain.id === "build" &&
    ["listProjectTemplates", "createProject", "getProjectCreationStatus"].every(
      (id) => chain.setupActions?.some((action) => action.id === id),
    );
  const reviewable = projectCreations.attempts.filter((attempt) => {
    if (creationNeedsReview(attempt)) return true;
    if (
      !attempt.applied ||
      attempt.superseded ||
      attempt.result.status !== "created"
    )
      return false;
    // If the renderer closed before the target draft was saved, let QA recover
    // the receipt against the original target.
    const original = originalProjectTarget(roundDraft, caseTargets, attempt);
    return !!original && matchesCreationTarget(attempt, original);
  });
  const currentCreation = reviewable.findLast(
    (attempt) =>
      !attempt.superseded &&
      attempt.roundId === ownerId &&
      attempt.input.targetItemId === version?.id &&
      matchesCreationTarget(attempt, data.target),
  );
  const reviewCreation = currentCreation ?? reviewable.at(-1);
  const projectCreationActions = canUseProjectCreation &&
    !preview &&
    page === "work" && (
      <>
        {installation && !currentCreation && (
          <button
            type="button"
            disabled={preparingVersion || !!projectCreations.error}
            onClick={() => openProjectCreation()}
          >
            新建工程
          </button>
        )}
        {reviewCreation && (
          <button
            type="button"
            className="text-button"
            onClick={() => openProjectCreation(reviewCreation)}
          >
            核对建项结果
          </button>
        )}
        {projectCreations.error && (
          <small className="error-text" role="alert">
            {projectCreations.error}
          </small>
        )}
      </>
    );
  const fetchLabel = version ? "获取此版本用例" : "接入并获取用例";
  const caseProgress =
    creatorBuild && round && page === "work"
      ? buildDraftProgress({
          target,
          setup,
          fetchLabel,
          selectMultipleVersions: !!caseTargets && !version,
          hasDefinitions:
            !stableMode &&
            defs.length > 0 &&
            (!version
              ? !roundDraft.singleItem ||
                !!roundDraft.singleItem.preparedFingerprint
              : !!bucket?.attempt?.status &&
                bucket.preparedFingerprint ===
                  targetFingerprint(target, plugin.id)),
          operation: preparingVersion
            ? "prepare"
            : dashboardVersion || operation === "other"
              ? undefined
              : operation,
          failure: dashboardVersion ? undefined : progressFailure,
          preparation: prep?.result,
          needsAdoption:
            !!prep?.replace &&
            prep.result.status !== "failed" &&
            incompatibleGroups.some((g) => !excluded.has(g.id)),
          preview: dashboardVersion ? undefined : preview?.plan,
          scope:
            version && (operation === "preview" || preview?.versioned)
              ? (selectedCollection(roundDraft).groups?.length ?? 0)
              : selected.length,
        })
      : undefined;
  const progress: Progress | undefined =
    dashboardVersion && page === "work"
      ? {
          labels: automaticBuildStages,
          stage: "plan",
          tone: operation
            ? "active"
            : preview?.plan.canStart === false
              ? "blocked"
              : "wait",
          current:
            operation === "preview"
              ? "执行器正在确认整轮计划"
              : preview
                ? "核对本轮版本和工程"
                : "选择版本和工程后预览整轮",
          next: preview ? "确认后开始构建" : "预览整轮",
        }
      : caseProgress;
  const fetchButton = creator &&
    (!defs.length || !!version || (creatorWorkflow && !stableMode)) && (
      <button
        className={defs.length ? undefined : "primary"}
        disabled={preparingVersion}
        onClick={fetchCases}
      >
        {preparingVersion || operation === "prepare"
          ? "正在获取用例…"
          : fetchLabel}
      </button>
    );
  let prepareAction = fetchButton;
  if (
    (firstRead || ((version || creatorWorkflow) && setup)) &&
    operation !== "prepare" &&
    !preparingVersion
  ) {
    if (setup === "environment")
      prepareAction = (
        <>
          <button onClick={() => open("environmentDirect")}>
            直接启动 Creator
          </button>
          <button onClick={() => open("environmentDashboard")}>
            通过 Dashboard
          </button>
        </>
      );
    if (setup === "dashboard-version")
      prepareAction = (
        <>
          {!showingScene && (
            <DashboardReadButton
              plugin={plugin}
              path={envPath}
              className="primary"
              onRead={
                caseTargets && !version
                  ? () => open("buildVersions")
                  : openCreatorScene
              }
            />
          )}
          <button
            onClick={() =>
              open(caseTargets && !version ? "buildVersions" : "buildVersion")
            }
          >
            选择本轮构建版本
          </button>
        </>
      );
    if (setup === "direct-version")
      prepareAction = (
        <button className="primary" onClick={() => open("environmentDirect")}>
          填写 Creator 版本
        </button>
      );
    if (setup === "project")
      prepareAction = (
        <>
          <button className="primary" onClick={() => open("project")}>
            选择工程
          </button>
          {projectCreationActions}
        </>
      );
  }
  const automaticAgc =
    previewAllPlatforms &&
    !!chain.targetSchema.properties?.agcServiceConfigPath;
  const materialAvailable = !!(
    (!automaticAgc &&
      (properties.agcServiceConfigPath || properties.materialsPath)) ||
    chain.setupActions?.some((a) => a.id === "configureAndroidTools")
  );
  const showVersionCombinations = !dashboardVersion || defs.length > 0;
  const manageCollections =
    creatorBuild && round && !preview && relevant.length > 0;
  const showProgressHeader =
    !creatorWorkflow &&
    !!progress &&
    (!creatorBuild || (!!envPath && setup !== "dashboard-version"));
  function reviewRound() {
    switchPage("work");
    review(scoped);
  }
  const selectedTotal = version
    ? (selectedCollection(roundDraft).groups?.length ?? 0)
    : selected.length;
  function setScope(source: VersionChoice["source"]) {
    setEdit(undefined);
    setComparing(false);
    setOnly(false);
    setQuery("");
    setFieldSearch("");
    updateChoice(slot, (c) => ({ ...c, source }));
  }
  function useStable(item: StableCase, confirmed = false) {
    if (item.collection.revision !== chain.revision) {
      setError("该用例来自不同链路修订，请核对来源。");
      return;
    }
    if (!interactive || (!version && !singleDirect)) {
      setError("请先在测试工作区添加版本，再应用到当前版本。");
      return;
    }
    const binding = choice?.binding;
    const same = binding?.snapshot.collection.id === item.collection.id;
    if (!same && binding && Object.keys(binding.changes).length && !confirmed) {
      setSwitchTo(item);
      return;
    }
    resetPreview();
    setSwitchTo(undefined);
    setEdit(undefined);
    setOnly(false);
    setQuery("");
    setFieldSearch("");
    setComparing(false);
    updateChoice(slot, (c) => ({
      ...c,
      source: "stable",
      binding: same ? binding : { snapshot: item, changes: {} },
    }));
    switchPage("work");
    setTab("edit");
  }
  function restoreStable() {
    if (!applied?.changes[slot]) return;
    const previous = applied.changes[slot];
    const changes = { ...applied.changes };
    delete changes[slot];
    resetPreview();
    updateChoice(slot, (c) => ({ ...c, binding: { ...applied, changes } }));
    setComparing(false);
    setOnly(false);
    setFieldSearch("");
    setQuery("");
    setRestored({
      slot,
      caseId: applied.snapshot.collection.id,
      previous,
      platform: view.draft,
      group: focus.draft,
    });
  }
  const undoRestore = restored &&
    restored.slot === slot &&
    applied?.snapshot.collection.id === restored.caseId &&
    !applied.changes[slot] && (
      <button
        className="text-button"
        onClick={() => {
          resetPreview();
          updateChoice(slot, (c) => ({
            ...c,
            binding: {
              ...applied,
              changes: { ...applied.changes, [slot]: restored.previous },
            },
          }));
          view.setDraft(restored.platform);
          focus.setDraft(restored.group);
        }}
      >
        撤销恢复
      </button>
    );
  function captureCurrent() {
    const item = applied?.snapshot ?? base;
    if (preview) {
      setCapture({
        collection: preview.collection,
        target: preview.target,
        definitions: preview.definitions,
        descriptor: preview.versioned?.descriptor,
        targetDefinitions: preview.versioned?.request.targetDefinitions,
        current: preview.versioned?.request.targetDefinitions?.some(
          (t) => t.targetItemId === version?.id,
        )
          ? version?.id
          : preview.versioned?.request.targetDefinitions?.[0]?.targetItemId,
        source: "执行计划",
        sources: preview.sources,
        originalGroups: preview.originalGroups,
        base: item,
      });
      return;
    }
    if (interactive && caseTargets) {
      setCapture({
        ...workspaceSource(roundDraft, caseTargets, version?.id),
        base: item,
      });
      return;
    }
    const source = {
      ...c,
      cases: [],
      groups: asGroups(c, defs).map(({ targetItemId, ...g }) => g),
    };
    setCapture({
      collection: source,
      definitions: defs,
      target: data.target,
      excluded: data.excluded,
      source: stableEditor ? "用例库编辑" : "本轮编辑",
      base: item,
    });
  }
  function openAdjust(
    groupId?: string,
    targetId = version?.id,
    fromPreview = false,
  ) {
    const row = versionRows.find((r) => r.id === targetId);
    const destination = roundDraft.choices?.[targetId ?? singleSlot];
    const bound =
      destination?.source === "stable" ? destination.binding : undefined;
    const d = bound
      ? {
          ...stableVersion(bound, targetId),
          definitions: bound.snapshot.definitions,
        }
      : row
        ? versionEditorDraft(roundDraft, row)
        : roundDraft;
    const original =
      (groupId && preview?.originalGroups?.get(groupId)) || groupId;
    const u = studioUnits(d.collection, d.definitions ?? []).find(
      (g) => g.id === original,
    );
    if (original && !u) {
      setError("原组合已变化，请重新预览。");
      return;
    }
    resetPreview();
    setOnly(false);
    setQuery("");
    setFieldSearch("");
    setComparing(false);
    setTab("edit");
    if (row) versionFocus.setDraft(row.id);
    if (u) {
      const dfn = d.definitions?.find((x) => x.id === u.members[0]?.caseId);
      const platformId = u.scopeId ?? scopeOf(dfn) ?? dfn?.id;
      reveal(u.id, platformId, dfn, row?.id, bound);
    }
    setEdit({
      from: fromPreview ? "preview" : "round",
      id: targetId,
      groupId: original,
    });
    if (editor.current) editor.current.scrollTop = 0;
  }
  const reviewId = useReviewFocus(
    editor,
    preview,
    returnGroup,
    adjusting,
    creatorWorkflow,
  );
  const singleDirect =
    creatorWorkflow &&
    !version &&
    !dashboard &&
    !!target.creatorPath &&
    !!target.version;
  const needsInstallation =
    creatorWorkflow && !stableEditor && !singleDirect && !version;
  const visibleRows = singleDirect
    ? [{ id: singleSlot, target: roundDraft.target }]
    : versionRows;
  const summaries =
    interactive && caseTargets
      ? visibleRows.map((row) => {
          return versionSummary(roundDraft, caseTargets, row, acquiring);
        })
      : [];
  const picked = summaries.filter((r) => r.choice?.checked);
  const pickedGroups = picked.flatMap((r) => r.selected);
  function pickReady() {
    if (!caseTargets || !roundDraft.choices) return;
    const choices = { ...roundDraft.choices };
    for (const row of summaries) {
      const trial = {
        ...roundDraft,
        choices: Object.fromEntries(
          Object.entries(choices).map(([id, c]) => [
            id,
            { ...c, checked: id === row.id },
          ]),
        ),
      };
      let ready = false;
      try {
        ready =
          effectiveInput(trial, caseTargets, "selected-groups").issues
            .length === 0;
      } catch {
        /* Missing target or catalog. */
      }
      choices[row.id] = { ...choices[row.id], checked: ready };
    }
    resetPreview();
    draft.setDraft({ ...roundDraft, choices });
  }

  // Each surface receives a projection of the same round. No view owns a second draft or execution selection.
  return {
    studioActions: {
      setActionHost,
      stableEditor,
      adjusting,
      selected,
      returnToRound,
      stale,
      captureCurrent,
      base,
      interactive,
      configuring,
      draft,
      picked,
      pickedGroups,
      defs,
      units,
      activeTask,
      openTask,
      reviewRound,
      edit,
      creatorWorkflow,
      preview,
      versionRows,
      selectedTotal,
      review,
      unresolved,
      start,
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
    },
    studioDirectory: {
      creatorWorkflow,
      page,
      stableEditor,
      previewAllPlatforms,
      visibleRows,
      summaries,
      slot,
      selectVersion,
      updateChoice,
      pickReady,
      needsInstallation,
      open,
      openAddVersion,
      rail,
      adjusting,
      platformRows,
      stableMode,
      prep,
      platform,
      active,
      excluded,
      query,
      setQuery,
      platformFold,
      setPlatformFold,
      exclude,
      selectUnit,
      view,
      setFieldSearch,
      setOnly,
      setComparing,
      setTab,
      creatorBuild,
      preview,
      plugin,
      operation,
      preparingVersion,
      setPlatform,
      setFieldFocus,
      showingScene,
      configuring,
      creatorSettings,
      isolatedRetry,
      roundDraft,
      returnToRound,
      chain,
      envPath,
      setError,
      resetPreview,
      draft,
      unavailableLegacy,
      picker,
      switchPage,
      round,
      activeTask,
      openTask,
    },
    studioLibrary: {
      saved,
      save,
      plugins,
      plugin,
      chain,
      openSaved,
      useSaved,
      switchPage,
      creatorWorkflow,
      roundDraft,
      versionRows,
      targetDrafts,
      applied,
      choice,
      useStable,
      error,
      open,
      standalone,
      exit,
      setTab,
      round,
      creatorBuild,
    },
    creatorConfiguration: {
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
      activeUse:
        bindingNotice?.ended && bindingNotice.requestId === activeUse?.requestId
          ? undefined
          : activeUse,
      hostChanged: !!binding && binding.hostId !== hostId,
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
      version,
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
    },
    legacyFields: {
      creatorWorkflow,
      only,
      platform,
      active,
      setOnly,
      localUnits,
      selectUnit,
      open,
      units,
      add,
      move,
      creator,
      platformDef,
      fieldTerm,
      updateParam,
      platformDefs,
      matches,
      writeMembers,
      plugin,
      chain,
      version,
      fetchCases,
    },
    studioInspector: {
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
    },
    groupDialogs: {
      capture,
      plugin,
      saved,
      save,
      stableEditor,
      setCapture,
      draft,
      returnToRound,
      setNotice,
      switchTo,
      setSwitchTo,
      useStable,
      clearFields,
      setClearFields,
      active,
      followProject,
      deleteGroup,
      setDeleteGroup,
      change,
      data,
      c,
      defs,
    },
    environmentDialogs: {
      modal,
      dashboard,
      plugin,
      envPath,
      setModal,
      addVersions,
      caseTargets,
      target,
      dashboardVersion,
      creatorSettings,
      data,
      changeTarget,
      version,
      singleDirect,
      versionRows,
      resetPreview,
      draft,
      selectVersion,
      creator,
      changeEnvironment,
      chain,
      installation,
      creationRecovery,
      ownerId,
      projectCreations,
      useCreatedProject,
      storage,
      interactive,
      multiProject,
      setMultiProject,
      properties,
      automaticAgc,
      toolKey,
      creatorBuild,
      itemChain,
      bucket,
      activeUse,
      roundDraft,
      slot,
      setPreview,
      initial,
      setNotice,
    },
    collectionDialogs: {
      modal,
      setModal,
      relevant,
      load,
      hasRoundContent,
      chain,
      target,
      plugin,
      perform,
      error,
      busy,
      name,
      stale,
      storeCollection,
      add,
      change,
      data,
      c,
      defs,
      active,
      adjusting,
      newPlatform,
      setNewPlatform,
      platforms,
      setName,
      missing,
      isolatedRetry,
      storage,
      supportsRefs,
      checkReferences,
      returnToRound,
      convertLegacy,
      resetPreview,
      draft,
      creatorSettings,
      creator,
      caseTargets,
      setScene,
      setEditQueue,
      creatorBuild,
      initial,
      collectionId,
      setPrep,
    },
    legacyTarget: {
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
    },
    studioFeedback: {
      visible,
      creatorBuild,
      hostId,
      chain,
      ownerId,
      slot,
      target,
      bucket,
      preparingVersion,
      operation,
      currentCreation,
      creatorWorkflow,
      activeUse,
      supportsRefs,
      showingScene,
      preview,
      openCreatorScene,
      detached,
      roundDraft,
      referenceError,
      checkReferences,
      error,
      notice,
      draft,
      adjusting,
      applied,
      selectedSources,
    },
    studioPreview: {
      preview,
      automaticRows,
      leavePlan,
      planPosition,
      changePlanPosition,
      creatorSettings,
      selectVersion,
      editor,
      creatorWorkflow,
      defs,
      openAdjust,
      setFieldSearch,
      setMemberFocus,
      setFieldFocus,
      version,
      roundDraft,
      origins,
      returnGroup,
      reviewId,
      applied,
      selectedTotal,
      scoped,
      actionHost,
      setPreview,
      units,
      selectUnit,
      review,
      start,
      automaticAvailable,
    },
    catalogStatus: {
      staleMessage,
      stale,
      open,
      creatorWorkflow,
      progress,
      dashboardVersion,
      prepareAction,
      stableMode,
      prep,
      defs,
      fetchButton,
      platform,
      incompatibleGroups,
      excluded,
      openAdjust,
      caseTargets,
      version,
      roundDraft,
      resetPreview,
      draft,
      change,
      data,
      c,
      setPrep,
    },
    shell: {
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
    },
  };
}
export type StudioParts = ReturnType<typeof useBuildStudio>;
