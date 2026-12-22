import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import {
  collectionMembers,
  type PrepareCasesResult,
  type PluginDescriptor,
  type Collection,
  type TaskPreview,
  type TaskRef,
} from "@qa/automation-contracts";
import {
  savedCollectionSchema,
  type SavedCollection,
} from "../../../domain/automation/collections";
import {
  DraftNotice,
  readDraft,
  replaceStoredDraft,
  useDraft,
  useViewState,
} from "../../components/useDraft";
import { SchemaInput } from "../structured/SchemaInput";
import { Dialog } from "../../components/Dialog";
import { chooseFile } from "../../browserBridge";

import { statusLabels, message } from "./presentation";
import { commonScopes, ExecutionGroups } from "./ExecutionGroups";
import { ExecutionMembers, newMember } from "./ExecutionMembers";
import { ExecutionPreview } from "./ExecutionPreview";
import {
  collectionDraftKey,
  editorDraftSchema,
  savedDraft,
  type EditorDraft,
} from "./collectionDrafts";
import { CreatorBuildTarget } from "./CreatorBuildTarget";
import { startTask } from "./taskRuntime";
import { usePreviewScope } from "./useTasks";
import { requestCollectionPreview } from "./previewCollection";

export function CollectionEditor({
  plugin,
  chain,
  saved,
  save,
  openTask,
  collectionId,
  openCollection,
  switchCollection,
  history,
}: {
  plugin: PluginDescriptor;
  chain: PluginDescriptor["chains"][number];
  saved: SavedCollection[];
  save: (v: SavedCollection[]) => Promise<boolean>;
  collectionId: string;
  openCollection: (id: string) => void;
  switchCollection: () => void;
  history: () => void;
  openTask: (r: TaskRef) => void;
}) {
  const dynamic = !!chain.supportsPrepareCases;
  const creator =
    plugin.id === "creator-build" && chain.id === "build" && dynamic;
  const ref = { pluginId: plugin.id, chainId: chain.id, id: collectionId };
  const [storageKey] = useState(() => collectionDraftKey(ref));
  const base = saved.find(
    (s) =>
      s.collection.id === collectionId &&
      s.collection.pluginId === plugin.id &&
      s.collection.chainId === chain.id,
  );
  const targetDefaults = { ...chain.targetDefaults };
  if (creator) delete targetDefaults.launchMode;
  const draft = useDraft<EditorDraft>(
    storageKey,
    base
      ? savedDraft(base, dynamic)
      : {
          target: targetDefaults,
          collection: {
            ...ref,
            title: "我的" + chain.title,
            revision: chain.revision,
            cases: [],
          },
        },
    editorDraftSchema,
  );
  const [editTarget, setEditTarget] = useState(false);
  const [preview, setPreview] = useState<{
    key: string;
    value: TaskPreview;
    collection: Collection;
  }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<"prepare" | "action" | undefined>();
  const [reviewRevision, setReviewRevision] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [preparation, setPreparation] = useState<{
    targetKey: string;
    result?: PrepareCasesResult;
    error?: string;
    replacementFor?: string;
  }>();
  const targetKey = JSON.stringify(draft.draft.target);
  const prepared =
    preparation?.targetKey === targetKey ? preparation : undefined;
  const preparedResult = prepared?.result;
  const prepareFailed =
    !!prepared?.error || preparedResult?.status === "failed";
  const targetForm = useRef<HTMLDivElement>(null);
  const failureNotice = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (prepareFailed) {
      failureNotice.current?.focus({ preventScroll: true });
      failureNotice.current?.scrollIntoView({ block: "nearest" });
    }
  }, [prepared, prepareFailed]);
  const availableCases = dynamic
    ? (draft.draft.definitions ?? chain.cases)
    : chain.cases;
  const key = JSON.stringify(draft.draft);
  const previewScope = usePreviewScope(plugin.id, chain.id, storageKey, key);
  useEffect(() => {
    setError("");
  }, [key]);
  const selection = draft.draft.collection;
  const editorRegion = useRef<HTMLElement>(null);
  const focusKey = "execution-group:" + plugin.id + ":" + chain.id;
  const oldFocus = readDraft("view:" + focusKey);
  const focus = useViewState(
    focusKey + ":" + collectionId,
    selection.groups?.find((g) => g.groupId === oldFocus)?.groupId ?? "",
    z.string(),
  );
  const grouped = selection.groups !== undefined;
  const activeGroup =
    selection.groups?.find((g) => g.groupId === focus.draft) ??
    selection.groups?.[0];
  const members = activeGroup?.members ?? selection.cases;
  const allMembers = collectionMembers(selection);
  const unsupported = grouped && !chain.supportsExecutionGroups;
  const canEditMembers = !unsupported && (!grouped || !!activeGroup);
  const needsRevision = selection.revision !== chain.revision;
  const current =
    !needsRevision && preview?.key === key ? preview.value : undefined;
  const missingCases = allMembers.filter(
    (member) => !availableCases.some((c) => c.id === member.caseId),
  );
  const canEdit = !dynamic || availableCases.length > 0;
  const showTarget = !canEdit || editTarget || chain.selectionMode === "target";
  const runtimeTarget = creator
    ? { ...draft.draft.target, platformIds: [] }
    : draft.draft.target;
  const launchLabel =
    chain.targetSchema.properties?.launchMode?.enumLabels?.[
      String(runtimeTarget.launchMode)
    ];
  const targetSummary = [
    launchLabel,
    runtimeTarget.version,
    runtimeTarget.projectPath,
  ]
    .filter((v) => typeof v === "string" && v)
    .join(" · ");
  const source = availableCases.find((c) => c.source?.kind === "prepared")
    ?.source?.context;
  const sourceSummary = [source?.creatorVersion, source?.projectPath]
    .filter((v) => typeof v === "string" && v)
    .join(" · ");
  function changeTarget(value: Record<string, unknown>) {
    setPreparation(undefined);
    setPreview(undefined);
    draft.setDraft((d) => ({ ...d, target: value }));
  }
  const setCollection = (collection: Collection) =>
    draft.setDraft((d) => ({ ...d, collection }));
  async function previewCollection(collection: Collection) {
    setPreview(undefined);
    const value = await requestCollectionPreview(
      chain,
      collection,
      runtimeTarget,
      availableCases,
      undefined,
      previewScope(),
    );
    if (mounted.current) setPreview({ key, value, collection });
  }
  function returnToEditor(groupId?: string, instanceId?: string) {
    if (groupId) focus.setDraft(groupId);
    setPreview(undefined);
    requestAnimationFrame(() => {
      const member =
        instanceId &&
        editorRegion.current?.querySelector<HTMLElement>(
          '[data-member-id="' + CSS.escape(instanceId) + '"]',
        );
      const entry =
        member ||
        editorRegion.current?.querySelector<HTMLElement>(
          '.execution-groups button[aria-pressed="true"], input[aria-label="查找基础用例"]',
        );
      entry?.scrollIntoView({ block: "nearest" });
      entry?.focus({ preventScroll: true });
    });
  }
  function setMembers(next: Collection["cases"]) {
    if (!grouped) {
      setCollection({ ...selection, cases: next });
    } else if (activeGroup && selection.groups) {
      const allowed = commonScopes(next, availableCases);
      const scope =
        !activeGroup.scopeId && allowed?.length === 1
          ? { scopeId: allowed[0].id }
          : {};
      setCollection({
        ...selection,
        groups: selection.groups.map((g) =>
          g.groupId === activeGroup.groupId
            ? { ...g, ...scope, members: next }
            : g,
        ),
      });
    }
  }
  function openImported(value: SavedCollection) {
    const content = savedDraft(value, dynamic);
    // Importing another file must not overwrite a local draft before it is reviewed.
    if (
      readDraft(collectionDraftKey(content.collection)) ||
      saved.some((s) => s.collection.id === content.collection.id)
    ) {
      content.collection = {
        ...content.collection,
        id: crypto.randomUUID(),
        title: content.collection.title + " · 导入副本",
      };
    }
    const error = replaceStoredDraft(
      collectionDraftKey(content.collection),
      content,
    );
    if (error) throw new Error(error);
    openCollection(content.collection.id);
  }
  async function prepare() {
    setPreview(undefined);
    setPreparation(undefined);
    let result: PrepareCasesResult;
    try {
      result = await window.qa.prepareCases(plugin.id, {
        chainId: chain.id,
        target: runtimeTarget,
      });
    } catch (e) {
      if (mounted.current) setPreparation({ targetKey, error: message(e) });
      return;
    }
    if (!mounted.current) return;
    const changed = allMembers.some(
      (m) =>
        !result.definitions.some(
          (d) => d.id === m.caseId && d.revision === m.caseRevision,
        ),
    );
    setPreparation({
      targetKey,
      result,
      replacementFor: changed ? key : undefined,
    });
    if (result.status === "failed" || changed) return;
    setEditTarget(false);
    draft.setDraft((d) => ({
      ...d,
      definitions: result.definitions,
      collection: {
        ...d.collection,
        cases:
          d.collection.groups === undefined &&
          d.definitions === undefined &&
          !d.collection.cases.length
            ? result.definitions
                .filter((c) => Object.keys(c.defaults).length)
                .map((c) => newMember(c, true, true))
            : d.collection.cases,
      },
    }));
  }
  async function perform(
    action: () => Promise<void>,
    kind: "prepare" | "action" = "action",
  ) {
    setBusy(kind);
    setError("");
    try {
      await action();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(undefined);
    }
  }
  return (
    <section className="collection-editor" ref={editorRegion}>
      <div className="section-heading">
        <div>
          <h2>
            {creator && !canEdit
              ? "准备 Creator 构建"
              : canEdit
                ? selection.title
                : chain.title}
          </h2>
          <p>
            {creator && !canEdit
              ? "确认启动方式和本轮工程，再读取实际 Builder 的平台字段。"
              : chain.description}
          </p>
        </div>
      </div>
      {current && error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
      {current && preview ? (
        <fieldset className="plain-fieldset" disabled={!!busy}>
          <ExecutionPreview
            plan={current}
            collection={preview.collection}
            definitions={availableCases}
            byTarget={chain.selectionMode === "target"}
            totalGroups={selection.groups?.length ?? 0}
            adjust={returnToEditor}
            previewReady={(scope) =>
              void perform(() => previewCollection(scope))
            }
            start={() =>
              void perform(async () => {
                setPreview(undefined);
                const task = await startTask(plugin.id, current);
                if (mounted.current)
                  openTask({ pluginId: task.pluginId, taskId: task.id });
              })
            }
          />
        </fieldset>
      ) : (
        <>
          <DraftNotice
            {...draft}
            savedHint="个人集合需显式保存"
            discard={() => {
              setPreparation(undefined);
              setPreview(undefined);
              draft.clearDraft();
            }}
            discardLabel="丢弃草稿并重新选择"
          />
          {draft.storageError && (
            <button
              disabled={!!busy}
              onClick={() => draft.setDraft(draft.draft)}
            >
              重试保存草稿
            </button>
          )}
          <fieldset
            disabled={!!busy}
            aria-busy={!!busy}
            className="plain-fieldset"
          >
            {needsRevision && (
              <div className="notice" role="status">
                <p>
                  集合来源修订为 {selection.revision}，当前链路修订为{" "}
                  {chain.revision}。请核对新版说明和参数后再保存或预览。
                  当前取值和原个人集合仍保留。
                </p>
                <button onClick={() => setReviewRevision(true)}>
                  核对当前修订
                </button>
              </div>
            )}
            <div className="toolbar collection-context">
              {canEdit && (
                <>
                  <button onClick={switchCollection}>切换集合</button>
                  <button onClick={history}>本集合运行历史</button>
                </>
              )}
              <button
                onClick={() =>
                  void perform(async () => {
                    const file = await chooseFile();
                    if (!file) return;
                    const value = savedCollectionSchema.parse(
                      JSON.parse(await file.text()),
                    );
                    if (
                      value.collection.pluginId !== plugin.id ||
                      value.collection.chainId !== chain.id
                    )
                      throw new Error("集合不属于当前链路");
                    openImported(value);
                  })
                }
              >
                导入集合
              </button>
            </div>
            {canEdit && (
              <div className="section-heading automation-target-summary">
                <div>
                  <strong>
                    本轮目标{targetSummary ? " · " + targetSummary : ""}
                  </strong>
                  {sourceSummary && <small>定义来源 · {sourceSummary}</small>}
                </div>
                {chain.selectionMode !== "target" && (
                  <button onClick={() => setEditTarget(!editTarget)}>
                    {editTarget ? "收起目标" : "更改目标"}
                  </button>
                )}
              </div>
            )}
            {showTarget && (
              <div ref={targetForm} className="automation-target-form">
                {creator ? (
                  <CreatorBuildTarget
                    plugin={plugin}
                    chain={chain}
                    target={runtimeTarget}
                    change={changeTarget}
                  />
                ) : (
                  <SchemaInput
                    label="测试目标"
                    schema={chain.targetSchema}
                    value={runtimeTarget}
                    change={(v) => changeTarget(v as Record<string, unknown>)}
                  />
                )}
              </div>
            )}
            {dynamic && (
              <section className="case-preparation">
                {showTarget && (
                  <>
                    <button
                      className="primary"
                      disabled={
                        creator &&
                        (!runtimeTarget.launchMode ||
                          !runtimeTarget.projectPath ||
                          !runtimeTarget.version ||
                          !runtimeTarget.creatorPath ||
                          (runtimeTarget.launchMode === "dashboard" &&
                            !runtimeTarget.dashboardPath))
                      }
                      onClick={() => void perform(prepare, "prepare")}
                    >
                      {busy === "prepare"
                        ? "正在获取用例…"
                        : prepareFailed
                          ? "重新获取用例"
                          : creator
                            ? "接入并获取用例"
                            : "获取用例"}
                    </button>
                    <p className="hint">
                      获取用例可能保存测试工程配置。本次准备不会提交构建。
                    </p>
                  </>
                )}
                {prepared && (
                  <div
                    ref={failureNotice}
                    tabIndex={-1}
                    role={prepareFailed ? "alert" : "status"}
                    className={
                      prepareFailed
                        ? "operation-problem preparation-diagnostic"
                        : "preparation-diagnostic"
                    }
                  >
                    <strong>
                      {prepareFailed
                        ? "获取用例失败"
                        : preparedResult &&
                          {
                            ready: "用例已就绪",
                            partial: "部分用例已就绪",
                            failed: "获取用例失败",
                          }[preparedResult.status]}
                    </strong>
                    {prepared.error && <p>{prepared.error}</p>}
                    {preparedResult?.diagnostics.map((d, i) => (
                      <p key={i}>
                        {d.targetId && d.targetId + " · "}
                        {statusLabels[d.status]} · {d.reason}
                      </p>
                    ))}
                    {prepareFailed && (
                      <>
                        <p>
                          请核对测试目标和可用的启动方式，调整后再点「获取用例」。
                        </p>
                        <button
                          type="button"
                          onClick={() => {
                            const field =
                              targetForm.current?.querySelector<HTMLElement>(
                                "select:not(:disabled), input:not(:disabled), button:not(:disabled)",
                              );
                            field?.focus({ preventScroll: true });
                            (field ?? targetForm.current)?.scrollIntoView({
                              block: "center",
                            });
                          }}
                        >
                          修改测试目标
                        </button>
                      </>
                    )}
                    {preparedResult?.actualTarget && (
                      <details>
                        <summary>准备时核验的目标</summary>
                        <pre>
                          {JSON.stringify(preparedResult.actualTarget, null, 2)}
                        </pre>
                      </details>
                    )}
                    {preparedResult &&
                      preparedResult.status !== "failed" &&
                      prepared.replacementFor === key && (
                        <div>
                          <p>新目录中的用例已变更，原选择仍保留。</p>
                          <button
                            onClick={() =>
                              draft.setDraft((d) => ({
                                ...d,
                                definitions: preparedResult.definitions,
                                collection: {
                                  ...d.collection,
                                  cases: [],
                                  ...(d.collection.groups && {
                                    groups: d.collection.groups.map((g) => ({
                                      ...g,
                                      members: [],
                                    })),
                                  }),
                                },
                              }))
                            }
                          >
                            采用新目录并清空选择
                          </button>
                        </div>
                      )}
                  </div>
                )}
              </section>
            )}
            {canEdit && (
              <>
                <label className="field">
                  集合名称
                  <input
                    value={selection.title}
                    onChange={(e) =>
                      setCollection({ ...selection, title: e.target.value })
                    }
                  />
                </label>
                {chain.presets.length > 0 && (
                  <label>
                    预设集合
                    <select
                      aria-label="预设集合"
                      value=""
                      onChange={(e) => {
                        const preset = chain.presets.find(
                          (p) => p.id === e.target.value,
                        );
                        if (preset)
                          openImported({
                            collection: {
                              ...structuredClone(preset),
                              id: crypto.randomUUID(),
                            },
                            target: runtimeTarget,
                            pluginName: plugin.name,
                            definitions: availableCases,
                          });
                      }}
                    >
                      <option value="">选择预设</option>
                      {chain.presets.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.title}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {unsupported && (
                  <p role="alert">
                    当前链路未开放执行组合，可查看已保存的组合和取值。
                  </p>
                )}
                {chain.selectionMode === "cases" &&
                  (chain.supportsExecutionGroups || grouped) && (
                    <fieldset className="plain-fieldset" disabled={unsupported}>
                      <ExecutionGroups
                        collection={selection}
                        active={activeGroup}
                        definitions={availableCases}
                        select={focus.setDraft}
                        change={setCollection}
                      />
                    </fieldset>
                  )}
                {chain.selectionMode === "target" ? (
                  <p>
                    本链路按所选目标在宿主就绪后展开用例，实际范围由执行器确认。
                  </p>
                ) : (
                  <ExecutionMembers
                    definitions={availableCases}
                    dynamic={dynamic}
                    members={members}
                    activeGroup={activeGroup}
                    disabled={!canEditMembers}
                    change={setMembers}
                  />
                )}
                <div className="toolbar">
                  <button
                    disabled={needsRevision}
                    onClick={() =>
                      void perform(async () => {
                        const value: SavedCollection = {
                          collection: structuredClone(selection),
                          pluginName: plugin.name,
                          definitions: dynamic
                            ? availableCases
                            : availableCases.filter((c) =>
                                allMembers.some((m) => m.caseId === c.id),
                              ),
                          target: structuredClone(draft.draft.target),
                        };
                        if (
                          !(await save([
                            ...saved.filter((s) => s !== base),
                            value,
                          ]))
                        )
                          throw new Error("集合保存未完成，草稿仍保留");
                        draft.clearDraft(false, draft.draft);
                      })
                    }
                  >
                    保存个人集合
                  </button>
                  <button
                    className="primary"
                    disabled={
                      unsupported ||
                      needsRevision ||
                      (chain.selectionMode === "cases" && !allMembers.length)
                    }
                    onClick={() =>
                      void perform(() => previewCollection(selection))
                    }
                  >
                    预览执行计划
                  </button>
                </div>
              </>
            )}
            {error && (
              <p role="alert" className="error-text">
                {error}
              </p>
            )}
          </fieldset>
        </>
      )}
      {reviewRevision && (
        <Dialog
          title="核对用例修订"
          onClose={() => setReviewRevision(false)}
          wide
        >
          <p>
            {selection.revision} → {chain.revision}。请核对以下当前定义。
            采用后保留成员顺序、目标和本轮取值，是否可执行仍由执行器校验。
            原个人集合仅在显式保存后更新。
          </p>
          <p>{chain.description}</p>
          <SchemaInput
            label="本轮测试目标"
            schema={chain.targetSchema}
            value={draft.draft.target}
            change={() => {}}
            disabled
          />
          {allMembers.map((member) => {
            const definition = availableCases.find(
              (c) => c.id === member.caseId,
            );
            return (
              <section key={member.instanceId}>
                <h3>{definition?.title || member.caseId}</h3>
                {definition ? (
                  <>
                    <p>{definition.summary}</p>
                    {definition.steps.map((step, index) => (
                      <div key={index}>
                        <strong>{step.title}</strong>
                        <p>操作：{step.action}</p>
                        <p>预期：{step.expected}</p>
                      </div>
                    ))}
                    <SchemaInput
                      label="保留的本轮取值"
                      schema={definition.parameters}
                      fieldGroups={definition.fieldGroups}
                      value={member.parameters}
                      change={() => {}}
                      disabled
                    />
                  </>
                ) : (
                  <p role="alert">当前修订已无此用例，请先返回移除该成员。</p>
                )}
              </section>
            );
          })}
          <div className="toolbar">
            <button onClick={() => setReviewRevision(false)}>返回调整</button>
            <button
              className="primary"
              disabled={!!missingCases.length}
              onClick={() => {
                setPreview(undefined);
                setCollection({ ...selection, revision: chain.revision });
                setReviewRevision(false);
              }}
            >
              确认采用当前修订
            </button>
          </div>
        </Dialog>
      )}
    </section>
  );
}
