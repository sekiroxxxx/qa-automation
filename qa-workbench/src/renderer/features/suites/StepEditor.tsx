import { useState, type ComponentProps } from "react";
import {
  collectionMembers,
  type CollectionMember,
  type ExecutionGroup,
  type CaseDefinition,
  type ParameterSchema,
} from "@qa/automation-contracts";
import { Segmented, SearchField } from "../../components/Controls";
import { Dialog } from "../../components/Dialog";
import { BuildValue } from "../automation/BuildStudioPanels";
import { StudioIcon } from "../automation/StudioIcon";
import { SchemaInput } from "../structured/SchemaInput";
import { member, uid, valueText, type Business, type Step } from "./model";
import { editorGuidance, reviewOnlyParameter } from "./PinkSelection";

export type EditorProps = {
  step: Step;
  business: Business;
  change: (s: Step) => void;
};

export function Overrides({
  step,
  definitions,
}: {
  step: Step;
  definitions: CaseDefinition[];
}) {
  const rows = collectionMembers(step.collection).flatMap((m) => {
    const definition = definitions.find((d) => d.id === m.caseId);
    return Object.entries(m.parameters).map(([key, value]) => ({
      name: definition?.parameters.properties?.[key]?.title ?? key,
      locked: definition && reviewOnlyParameter(definition, key),
      value,
      id: m.instanceId + "." + key,
    }));
  });
  if (!rows.length) return null;
  return (
    <div className="ps-note warn">
      <strong>已指定用例参数</strong>
      {rows.map(({ name, id, value, locked }) => (
        <p key={id}>
          {name} · <b>{valueText(value)}</b>
          {locked && "（只读）"}
        </p>
      ))}
      请核对本轮预期。反例会有意改变预期，结果按改动后的值判定。
    </div>
  );
}

// SchemaInput also renders removable controls for keys in the value. Pass
// only the editable slice, then restore protected values from this instance.
function editorForm(def: CaseDefinition) {
  const editable = <T,>(values: Record<string, T>) =>
    Object.fromEntries(
      Object.entries(values).filter(([key]) => !reviewOnlyParameter(def, key)),
    );
  const schema = {
    ...def.parameters,
    properties: editable(def.parameters.properties ?? {}),
    required: def.parameters.required?.filter(
      (key) => !reviewOnlyParameter(def, key),
    ),
  };
  function merge(previous: Record<string, unknown>, next: unknown) {
    const values = editable(next as Record<string, unknown>);
    for (const [key, value] of Object.entries(previous)) {
      if (reviewOnlyParameter(def, key)) values[key] = value;
    }
    return values;
  }
  return { schema, editable, merge };
}

export function EditorCases({
  step,
  business: { chain },
  change,
}: EditorProps) {
  const { collection: c } = step;
  const cases = c.cases;

  const [query, setQuery] = useState("");
  const visible = chain.cases.filter((d) =>
    (d.title + " " + d.id).toLowerCase().includes(query.trim().toLowerCase()),
  );
  function update(next: CollectionMember[]) {
    change({ ...step, collection: { ...c, cases: next } });
  }
  return (
    <>
      <div className="ps-note">
        <strong>仅接入已有实例</strong>　请先保存工程，确认没有弹窗或其他任务。
      </div>
      <Overrides step={step} definitions={chain.cases} />
      <div className="ps-row">
        <h3>
          编辑器用例 <small>已选 {cases.length}</small>
        </h3>
        {chain.cases.length > 4 && (
          <SearchField
            value={query}
            onChange={setQuery}
            placeholder="查找用例"
            icon={<StudioIcon name="search" />}
          />
        )}
      </div>
      {!visible.length && <p>没有匹配的用例，请检查目录或搜索词。</p>}
      {visible.map((def) => {
        const entries = cases.filter((m) => m.caseId === def.id);
        const enabled = !!entries.length;
        const Preparation = editorGuidance.get(def.id)?.Preparation;
        const form = editorForm(def);
        return (
          <section className="ps-case" key={def.id} data-selected={enabled}>
            <label className="ps-line">
              <input
                type="checkbox"
                checked={enabled}
                onChange={() =>
                  update(
                    enabled
                      ? cases.filter((m) => m.caseId !== def.id)
                      : [...cases, member(def)],
                  )
                }
              />
              <strong>{def.title}</strong>
              <small>修订 {def.revision}</small>
            </label>
            <p>{def.summary}</p>
            {enabled && (
              <>
                {Preparation && <Preparation />}
                <ol className="ps-actions">
                  {def.steps.map((s, i) => (
                    <li key={i}>
                      <b>{s.title}</b>
                      <span>{s.action}</span>
                      <span>{s.expected}</span>
                    </li>
                  ))}
                </ol>
                {entries.map((m, i) => (
                  <div key={m.instanceId}>
                    {entries.length > 1 && (
                      <p>
                        实例 {i + 1} · {m.instanceId}
                      </p>
                    )}
                    {Object.keys(form.schema.properties).length > 0 && (
                      <SchemaInput
                        label={def.title}
                        schema={form.schema}
                        value={form.editable(m.parameters)}
                        change={(p) =>
                          update(
                            cases.map((item) =>
                              item === m
                                ? {
                                    ...m,
                                    parameters: form.merge(m.parameters, p),
                                  }
                                : item,
                            ),
                          )
                        }
                      />
                    )}
                  </div>
                ))}
              </>
            )}
          </section>
        );
      })}
    </>
  );
}
// A reference names a material or scene. Keep its object shape even while
// the user clears the name to type a replacement. Preview resolves the name.
function referenceSchema(value: unknown): ParameterSchema | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const entries = Object.entries(value);
  if (entries.length !== 1) return;
  const [key, name] = entries[0];
  if ((key !== "$material" && key !== "$scene") || typeof name !== "string")
    return;
  const title =
    key === "$material" ? "材料引用（$material）" : "场景引用（$scene）";
  return {
    type: "object",
    properties: { [key]: { type: "string", title, minLength: 1 } },
    required: [key],
    additionalProperties: false,
  };
}

function PinkBuildValue(props: ComponentProps<typeof BuildValue>) {
  if (props.schema.type === "array" && Array.isArray(props.value))
    return <SchemaInput {...props} itemSchema={referenceSchema} />;
  return (
    <BuildValue
      {...props}
      schema={referenceSchema(props.value) ?? props.schema}
    />
  );
}

export function Builder({ step, business: { chain }, change }: EditorProps) {
  const { collection: c } = step;
  const groups = c.groups;
  const [activeId, setActive] = useState("");
  const [query, setQuery] = useState("");
  const [only, setOnly] = useState(false);
  const [dialog, setDialog] = useState<"add" | "rename" | "copy" | "remove">();
  const [title, setTitle] = useState("");
  const active = groups?.find((g) => g.groupId === activeId) ?? groups?.[0];
  const fields = active?.members ?? c.cases;
  const opts = step.options!;
  const platforms = opts.platforms as string[];
  const items = chain.targetSchema.properties?.platforms?.items;
  const platformIds = items?.enum?.map(String) ?? [];
  const applicable = (d: CaseDefinition) =>
    !d.platforms || platforms.some((p) => d.platforms?.includes(p));
  const has = (d: CaseDefinition) => fields.some((m) => m.caseId === d.id);
  const [initialOrder] = useState(() => new Set(fields.map((m) => m.caseId)));
  const visible = chain.cases
    .filter(
      (d) =>
        (has(d) || (!only && applicable(d))) &&
        (d.title + " " + d.id)
          .toLowerCase()
          .includes(query.toLowerCase().trim()),
    )
    .sort(
      (a, b) => Number(initialOrder.has(b.id)) - Number(initialOrder.has(a.id)),
    );
  const [morePlatforms, setMorePlatforms] = useState(false);
  function updateGroups(rows: ExecutionGroup[]) {
    change({ ...step, collection: { ...c, groups: rows, cases: [] } });
  }
  function updateMembers(members: CollectionMember[]) {
    if (groups)
      updateGroups(groups.map((g) => (g === active ? { ...g, members } : g)));
    else change({ ...step, collection: { ...c, cases: members } });
  }
  function open(action: typeof dialog) {
    setTitle(
      action === "rename"
        ? (active?.title ?? "")
        : action === "copy"
          ? active?.title + " 副本"
          : "组合 " + ((groups?.length ?? 1) + 1),
    );
    setDialog(action);
  }
  function save() {
    const name = title.trim();
    if (dialog === "remove") updateGroups(groups!.filter((g) => g !== active));
    else if (dialog === "rename")
      updateGroups(
        groups!.map((g) => (g === active ? { ...g, title: name } : g)),
      );
    else {
      const group = {
        groupId: uid(),
        title: name,
        members:
          dialog === "copy"
            ? fields.map((m) => ({ ...structuredClone(m), instanceId: uid() }))
            : [],
      };
      updateGroups([
        ...(groups ?? [{ groupId: uid(), title: "组合 1", members: c.cases }]),
        group,
      ]);
      setActive(group.groupId);
    }
    setOnly(false);
    setQuery("");
    setDialog(undefined);
  }
  return (
    <>
      <div className="ps-build-head">
        <label className="field">
          构建平台
          <button onClick={() => setMorePlatforms(true)}>
            {platforms.map((id) => items?.enumLabels?.[id] ?? id).join("、") ||
              "选择平台"}
            <StudioIcon name="down" />
          </button>
        </label>
        <div className="field">
          <span>执行方式</span>
          <Segmented
            label="执行方式"
            value={String(opts.mode)}
            options={[
              ["configuration", "配置检查"],
              ["build", "真实构建"],
            ]}
            onChange={(mode) => change({ ...step, options: { ...opts, mode } })}
          />
        </div>
      </div>
      <p className="ps-help">
        {opts.mode === "configuration"
          ? "会操作配置并核对恢复，不提交构建。"
          : "将提交真实构建。组间恢复初态，正常结束保留末组设置，具体以预览为准。"}
      </p>
      {morePlatforms && (
        <Dialog
          title="选择构建平台"
          onClose={() => setMorePlatforms(false)}
          footer={
            <button className="primary" onClick={() => setMorePlatforms(false)}>
              完成
            </button>
          }
        >
          <div className="ps-platforms">
            {[...new Set([...platforms, ...platformIds])].map((p) => (
              <label className="ps-line" key={p}>
                <input
                  type="checkbox"
                  checked={platforms.includes(p)}
                  onChange={() =>
                    change({
                      ...step,
                      options: {
                        ...opts,
                        platforms: platforms.includes(p)
                          ? platforms.filter((id) => id !== p)
                          : [...platforms, p],
                      },
                    })
                  }
                />
                {items?.enumLabels?.[p] ?? p}
                {!platformIds.includes(p) ? "（目录中不可用）" : ""}
              </label>
            ))}
          </div>
        </Dialog>
      )}
      <div className="ps-row ps-groups">
        <div className="ps-line">
          {groups?.map((g) => (
            <button
              aria-pressed={active === g}
              key={g.groupId}
              onClick={() => {
                setActive(g.groupId);
                setQuery("");
                setOnly(false);
              }}
            >
              {g.title} · {g.members.length}
            </button>
          )) ?? <strong>本轮字段</strong>}
        </div>
        <div className="ps-line">
          {active && (
            <button className="text-button" onClick={() => open("rename")}>
              改名
            </button>
          )}
          <button
            className="text-button"
            disabled={!chain.supportsExecutionGroups}
            onClick={() => open("copy")}
          >
            复制组
          </button>
          <button
            disabled={!chain.supportsExecutionGroups}
            onClick={() => open("add")}
          >
            <StudioIcon name="plus" />
            新组
          </button>
          {groups && groups.length > 1 && (
            <button
              className="text-button danger"
              onClick={() => open("remove")}
            >
              移除组
            </button>
          )}
        </div>
      </div>
      {dialog && (
        <Dialog
          title={
            {
              add: "新建组合",
              rename: "修改组名",
              copy: "复制组合",
              remove: "移除组合",
            }[dialog]
          }
          onClose={() => setDialog(undefined)}
          footer={
            <>
              <button onClick={() => setDialog(undefined)}>取消</button>
              <button
                className="primary"
                disabled={dialog !== "remove" && !title.trim()}
                onClick={save}
              >
                {dialog === "remove" ? "确认移除" : "确定"}
              </button>
            </>
          }
        >
          {dialog === "remove" ? (
            <p>
              移除「{active?.title}」和其中的 {fields.length} 个字段？
            </p>
          ) : (
            <label className="field">
              组合名称
              <input value={title} onChange={(e) => setTitle(e.target.value)} />
            </label>
          )}
          {!groups && (
            <p>当前字段会保留为第一组，新增独立组合可能增加提交次数。</p>
          )}
        </Dialog>
      )}
      <div className="ps-row ps-filter">
        <h3>
          构建字段 <small>已选 {fields.length}</small>
        </h3>
        <div className="ps-line">
          <label className="ps-line">
            <input
              type="checkbox"
              checked={only}
              onChange={(e) => setOnly(e.target.checked)}
            />
            只看已选
          </label>
          <SearchField
            value={query}
            onChange={setQuery}
            placeholder="搜索字段或编号"
            icon={<StudioIcon name="search" />}
          />
        </div>
      </div>
      <small>未选字段沿用现场值。布尔项勾选后可指定开启或关闭。</small>
      {!fields.length && (
        <p className="ps-note">
          请选入至少一个字段。Web Desktop
          示例可以搜索「调试」并关闭调试模式，再搜索「MD5」并开启 MD5 缓存。
        </p>
      )}
      <div className="ps-fields" key={active?.groupId}>
        {visible.map((d) => {
          const m = fields.find((f) => f.caseId === d.id);
          const field = d.parameters.properties?.value;
          const unsupported = platforms.filter(
            (p) => d.platforms && !d.platforms.includes(p),
          );
          const incompatible = groups ? unsupported.length > 0 : !applicable(d);
          return (
            <div className="ps-field" key={d.id} data-selected={!!m}>
              <label className="ps-line">
                <input
                  type="checkbox"
                  checked={!!m}
                  disabled={!m && incompatible}
                  onChange={() =>
                    updateMembers(
                      m
                        ? fields.filter((f) => f !== m)
                        : [...fields, member(d)],
                    )
                  }
                />
                <span>
                  {d.title}
                  <small>{d.id.replace(/^field\./, "")}</small>
                  {incompatible && (
                    <small className="error-text">
                      不适用 ·{" "}
                      {unsupported
                        .map((p) => items?.enumLabels?.[p] ?? p)
                        .join("、") || "请选择平台"}
                    </small>
                  )}
                </span>
              </label>
              {m ? (
                <div>
                  <PinkBuildValue
                    label={d.title + "取值"}
                    schema={field ?? d.parameters}
                    value={field ? m.parameters.value : m.parameters}
                    change={(value) =>
                      updateMembers(
                        fields.map((f) =>
                          f !== m
                            ? f
                            : {
                                ...f,
                                parameters: field
                                  ? { ...m.parameters, value }
                                  : (value as Record<string, unknown>),
                              },
                        ),
                      )
                    }
                  />
                </div>
              ) : (
                <small>未指定</small>
              )}
            </div>
          );
        })}
        {!visible.length && (
          <p className="ps-help">
            没有匹配的字段。请检查平台、搜索词和筛选条件。
          </p>
        )}
      </div>
    </>
  );
}
