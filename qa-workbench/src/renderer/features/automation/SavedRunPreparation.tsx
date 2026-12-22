import { useEffect, useRef, useState } from "react";
import {
  collectionMembers,
  type Collection,
  type CollectionMember,
  type PluginDescriptor,
  type TaskPreview,
  type TaskRef,
} from "@qa/automation-contracts";
import type { SavedCollection } from "../../../domain/automation/collections";
import { Dialog } from "../../components/Dialog";
import { readDraft } from "../../components/useDraft";
import { SchemaInput } from "../structured/SchemaInput";
import { collectionDraftKey } from "./collectionDrafts";
import { CreatorBuildTarget } from "./CreatorBuildTarget";
import { ExecutionPreview } from "./ExecutionPreview";
import { CollectionSnapshot, memberValues } from "./CollectionSnapshot";
import { message } from "./presentation";
import { startTask } from "./taskRuntime";
import { usePreviewScope } from "./useTasks";
import { requestCollectionPreview } from "./previewCollection";

type Chain = PluginDescriptor["chains"][number];
type Values = CollectionMember["parameters"];

export function SavedRunPreparation({
  saved,
  plugin,
  chain,
  close,
  edit,
  openTask,
}: {
  saved: SavedCollection;
  plugin: PluginDescriptor;
  chain: Chain;
  close: () => void;
  edit: () => void;
  openTask: (ref: TaskRef) => void;
}) {
  const base = saved.collection;
  const dynamic = !!chain.supportsPrepareCases;
  const definitions = dynamic ? saved.definitions : chain.cases;
  const definitionOf = (m: CollectionMember) =>
    definitions.find(
      (d) => d.id === m.caseId && (!dynamic || d.revision === m.caseRevision),
    );
  // These edits belong to this dialog. Only the request confirmed by the executor is archived.
  const [target, setTarget] = useState(() =>
    plugin.id === "creator-build" && chain.id === "build"
      ? { ...saved.target, platformIds: [] }
      : saved.target,
  );
  const [excluded, setExcluded] = useState(new Set<string>());
  const [parameters, setParameters] = useState(new Map<string, Values>());
  const [targetOpen, setTargetOpen] = useState(false);
  const [scopeOpen, setScopeOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [activeId, setActiveId] = useState("");
  const [preview, setPreview] = useState<{
    plan: TaskPreview;
    collection: Collection;
  }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  function updated(member: CollectionMember) {
    const values = parameters.get(member.instanceId);
    return values === undefined ? member : { ...member, parameters: values };
  }
  const collection: Collection = base.groups
    ? {
        ...base,
        groups: base.groups
          .filter((g) => !excluded.has(g.groupId))
          .map((g) => ({ ...g, members: g.members.map(updated) })),
      }
    : {
        ...base,
        cases: base.cases
          .filter((m) => !excluded.has(m.instanceId))
          .map(updated),
      };
  const fingerprint = JSON.stringify([collection, target]);
  const previewScope = usePreviewScope(
    plugin.id,
    chain.id,
    "saved:" + base.id,
    fingerprint,
  );
  useEffect(() => {
    setPreview(undefined);
  }, [fingerprint]);
  const units =
    base.groups?.map((g) => ({
      id: g.groupId,
      title: g.title,
      members: g.members,
    })) ??
    base.cases.map((m) => ({
      id: m.instanceId,
      title: definitionOf(m)?.title ?? m.caseId,
      members: [m],
    }));
  const included = units.filter((u) => !excluded.has(u.id));
  const active = included.find((u) => u.id === activeId) ?? included[0];
  const hasDraft = !!readDraft(collectionDraftKey(base));
  const hasScope = chain.selectionMode === "cases";
  const scopeLabel = base.groups ? "组" : "项";
  const problem =
    base.revision !== chain.revision
      ? "集合修订已变更，请在集合编辑中核对并保存。"
      : base.groups && !chain.supportsExecutionGroups
        ? "本链路当前未开放执行组合。"
        : collectionMembers(collection).some((m) => !definitionOf(m))
          ? "所选成员缺少匹配的用例定义，请调整范围或在集合编辑中核对。"
          : "";
  const summary =
    [
      chain.targetSchema.properties?.launchMode?.enumLabels?.[
        String(target.launchMode)
      ],
      target.version,
      typeof target.projectPath === "string"
        ? target.projectPath.split(/[\\/]/).filter(Boolean).at(-1)
        : undefined,
    ]
      .filter((v) => typeof v === "string" && v)
      .join(" · ") ||
    Object.values(target)
      .filter((v) => typeof v === "string" && v)
      .join(" · ");
  const source = definitions.find((d) => d.source?.kind === "prepared")?.source
    ?.context;
  const provenance = [source?.creatorVersion, source?.projectPath]
    .filter((v) => typeof v === "string" && v)
    .join(" · ");

  function selectUnit(id: string, checked: boolean) {
    setExcluded((old) => {
      const next = new Set(old);
      if (checked) next.delete(id);
      else next.add(id);
      return next;
    });
    setError("");
  }
  function override(id: string, values?: Values) {
    setParameters((old) => {
      const next = new Map(old);
      if (values === undefined) next.delete(id);
      else next.set(id, values);
      return next;
    });
    setError("");
  }
  async function perform(action: () => Promise<void>) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (e) {
      if (mounted.current) setError(message(e));
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  function review(scope: Collection) {
    void perform(async () => {
      setPreview(undefined);
      const plan = await requestCollectionPreview(
        chain,
        scope,
        target,
        definitions,
        undefined,
        previewScope(),
      );
      if (mounted.current) setPreview({ plan, collection: scope });
    });
  }
  function start() {
    if (!preview?.plan.canStart) return;
    const plan = preview.plan;
    void perform(async () => {
      setPreview(undefined);
      const task = await startTask(plugin.id, plan);
      if (mounted.current)
        openTask({ pluginId: task.pluginId, taskId: task.id });
    });
  }
  function adjust(groupId?: string, instanceId?: string) {
    setPreview(undefined);
    if (groupId || instanceId) {
      setActiveId(groupId ?? instanceId!);
      setEditing(true);
      requestAnimationFrame(() => {
        const el = document.getElementById(
          "run-adjust-" + (instanceId ?? "unit"),
        );
        el?.focus();
        el?.scrollIntoView({ block: "nearest" });
      });
    }
  }
  return (
    <Dialog
      title="准备本轮测试"
      wide
      footer={
        !preview && (
          <>
            <button disabled={busy} onClick={close}>
              取消本轮
            </button>
            <button
              className="primary"
              disabled={
                busy ||
                !!problem ||
                (hasScope && !collectionMembers(collection).length)
              }
              onClick={() => review(collection)}
            >
              预览执行计划
            </button>
          </>
        )
      }
      onClose={() => {
        if (!inFlight.current) close();
      }}
    >
      <section className="saved-run-preparation">
        <div className="section-heading">
          <div>
            <small>
              {plugin.name} · {chain.title}
            </small>
            <h3>{base.title}</h3>
          </div>
          <span className="hint">取自已保存集合</span>
        </div>
        {!preview && hasDraft && (
          <p className="notice">
            有未保存的编辑草稿，本轮从保存值开始。{" "}
            <button className="text-button" disabled={busy} onClick={edit}>
              退出准备并继续编辑草稿
            </button>
          </p>
        )}
        <fieldset className="plain-fieldset" disabled={busy} aria-busy={busy}>
          <div className="automation-target-summary section-heading">
            <div>
              <strong
                title={
                  typeof target.projectPath === "string"
                    ? target.projectPath
                    : undefined
                }
              >
                本轮目标{summary ? " · " + summary : ""}
              </strong>
              {provenance && (
                <small>
                  定义来源 ·{" "}
                  {source?.creatorVersion === target.version &&
                  source?.projectPath === target.projectPath
                    ? "本轮版本和工程"
                    : provenance}
                </small>
              )}
            </div>
            {!preview && (
              <button onClick={() => setTargetOpen(!targetOpen)}>
                {targetOpen ? "收起目标" : "更改目标"}
              </button>
            )}
          </div>
          {preview ? (
            <>
              {!preview.collection.groups &&
                preview.collection.cases.length > 0 && (
                  <details>
                    <summary>本轮选值</summary>
                    <CollectionSnapshot
                      collection={preview.collection}
                      definitions={definitions}
                    />
                  </details>
                )}
              <ExecutionPreview
                plan={preview.plan}
                collection={preview.collection}
                definitions={definitions}
                totalGroups={collection.groups?.length ?? 0}
                byTarget={!hasScope}
                adjust={adjust}
                previewReady={review}
                start={start}
              />
            </>
          ) : (
            <>
              {targetOpen &&
                (plugin.id === "creator-build" &&
                chain.id === "build" &&
                dynamic ? (
                  <CreatorBuildTarget
                    plugin={plugin}
                    chain={chain}
                    target={target}
                    change={(v) => {
                      setError("");
                      setTarget(v);
                    }}
                  />
                ) : (
                  <SchemaInput
                    label="本轮测试目标"
                    schema={chain.targetSchema}
                    value={target}
                    change={(v) => {
                      setError("");
                      setTarget(v as Values);
                    }}
                  />
                ))}
              {hasScope && (
                <>
                  <div className="section-heading">
                    <h3>
                      本轮范围 · {included.length} / {units.length} {scopeLabel}
                    </h3>
                    <button
                      onClick={() => setScopeOpen(!scopeOpen)}
                      aria-expanded={scopeOpen}
                    >
                      {scopeOpen ? "收起范围" : "选择范围"}
                    </button>
                  </div>
                  {scopeOpen && (
                    <div className="run-scope-list">
                      {units.map((u) => (
                        <label key={u.id}>
                          <input
                            type="checkbox"
                            checked={!excluded.has(u.id)}
                            onChange={(e) => selectUnit(u.id, e.target.checked)}
                          />
                          {u.title}
                          {base.groups && (
                            <small> · {u.members.length} 项</small>
                          )}
                        </label>
                      ))}
                    </div>
                  )}
                  <details className="run-scope-values">
                    <summary>查看本轮用例与取值</summary>
                    <CollectionSnapshot
                      collection={collection}
                      definitions={definitions}
                    />
                  </details>
                  {!!included.length && (
                    <button
                      className="text-button"
                      onClick={() => setEditing(!editing)}
                      aria-expanded={editing}
                    >
                      {editing ? "收起本轮参数" : "仅调整本轮参数"}
                    </button>
                  )}
                  {editing && active && (
                    <section
                      className="run-parameter-edits"
                      aria-label="仅本轮参数"
                    >
                      <label className="field">
                        调整对象
                        <select
                          id="run-adjust-unit"
                          value={active.id}
                          onChange={(e) => setActiveId(e.target.value)}
                        >
                          {included.map((u) => (
                            <option key={u.id} value={u.id}>
                              {u.title}
                            </option>
                          ))}
                        </select>
                      </label>
                      {active.members.map((m) => {
                        const d = definitionOf(m);
                        if (!d)
                          return (
                            <p key={m.instanceId} className="error-text">
                              无法读取 {m.caseId} 的来源定义。
                            </p>
                          );
                        return (
                          <section
                            key={m.instanceId}
                            id={"run-adjust-" + m.instanceId}
                            tabIndex={-1}
                          >
                            <h4>{d.title}</h4>
                            <small>
                              保存值 · {memberValues(d, m.parameters)}
                            </small>
                            <SchemaInput
                              label="本轮取值"
                              schema={d.parameters}
                              fieldGroups={d.fieldGroups}
                              value={updated(m).parameters}
                              change={(v) =>
                                override(m.instanceId, v as Values)
                              }
                            />
                            {parameters.has(m.instanceId) && (
                              <button
                                className="text-button"
                                onClick={() => override(m.instanceId)}
                              >
                                恢复本项保存值
                              </button>
                            )}
                          </section>
                        );
                      })}
                    </section>
                  )}
                </>
              )}
              {problem && (
                <p role="alert" className="notice">
                  {problem} <button onClick={edit}>退出准备并编辑集合</button>
                </p>
              )}
            </>
          )}
          {error && (
            <p className="error-text" role="alert">
              {error}
            </p>
          )}
        </fieldset>
      </section>
    </Dialog>
  );
}
