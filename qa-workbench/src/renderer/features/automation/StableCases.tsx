import { useState } from "react";
import type { CaseDefinition, Collection } from "@qa/automation-contracts";
import {
  savedCollectionSchema,
  type SavedCollection,
} from "../../../domain/automation/collections";
import {
  isStableCase,
  sourceRows,
  saveStableCase,
  expansionNotice,
  type StableCase,
  type CaseSource,
} from "../../../domain/automation/stableCases";
import { Dialog } from "../../components/Dialog";
import { chooseFile, download } from "../../browserBridge";
import { replaceStoredDraft } from "../../components/useDraft";
import { collectionDraftKey, collectionDrafts } from "./collectionDrafts";
import { message } from "./presentation";
import { StudioIcon } from "./StudioIcon";

export type StableStore = {
  saved: SavedCollection[];
  save: (values: SavedCollection[]) => Promise<boolean>;
};
function entries(saved: SavedCollection[]) {
  return saved
    .filter(isStableCase)
    .sort((a, b) => b.stable.revision - a.stable.revision);
}
function newest(saved: SavedCollection[]) {
  return entries(saved).filter(
    (s, i, all) =>
      all.findIndex((other) => other.stable.familyId === s.stable.familyId) ===
      i,
  );
}
export function StablePicker({
  saved,
  current,
  replay,
  choose,
}: {
  saved: SavedCollection[];
  current?: SavedCollection;
  replay?: boolean;
  choose: (v: StableCase) => void;
}) {
  const all = entries(saved);
  if (
    current &&
    isStableCase(current) &&
    !all.some((s) => s.collection.id === current.collection.id)
  )
    all.push(current);
  const family = current?.stable?.familyId ?? "";
  return (
    <div className="stable-picker">
      <label>
        <StudioIcon name="library" />
        <select
          aria-label="选择稳定用例"
          value={family}
          onChange={(e) => {
            const t = all.find((s) => s.stable.familyId === e.target.value);
            if (t) choose(t);
          }}
        >
          <option disabled value="">
            选择稳定用例
          </option>
          {newest(all).map((t) => (
            <option key={t.stable.familyId} value={t.stable.familyId}>
              {t.collection.title}
            </option>
          ))}
        </select>
      </label>
      {current && (
        <>
          <select
            aria-label="用例修订"
            value={current.collection.id}
            onChange={(e) => {
              const t = all.find((s) => s.collection.id === e.target.value);
              if (t) choose(t);
            }}
          >
            {all
              .filter((s) => s.stable.familyId === family)
              .map((t) => (
                <option key={t.collection.id} value={t.collection.id}>
                  修订 {t.stable.revision}
                  {t === current && replay ? " · 复跑快照" : ""}
                </option>
              ))}
          </select>
          <small>
            原用例{" "}
            {new Set(current.collection.groups?.map((g) => g.scopeId)).size}{" "}
            个平台 · {current.collection.groups?.length} 组
          </small>
        </>
      )}
      {!all.length && (
        <small>从已编辑的组合、构建计划或报告保存，也可从用例库导入。</small>
      )}
    </div>
  );
}
export function SaveStableDialog({
  saved,
  save,
  source,
  pluginName,
  done,
  close,
  editing = false,
  failuresOnly = false,
}: StableStore & {
  source: CaseSource;
  pluginName: string;
  done: (v: StableCase) => void;
  close: () => void;
  editing?: boolean;
  failuresOnly?: boolean;
}) {
  const rows = sourceRows(source),
    base = source.base,
    latest = entries(saved).find(
      (s) => s.stable.familyId === base?.stable?.familyId,
    );
  const [rev, setRev] = useState(!!latest && editing),
    [title, setTitle] = useState(
      failuresOnly
        ? "失败组回归"
        : base
          ? base.collection.title + " · 副本"
          : editing
            ? source.collection.title
            : "",
    );
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const chosen =
    source.current !== undefined
      ? rows.find((row) => row.id === source.current)
      : rows[0];
  const available = rows.flatMap((r) =>
    r.groups
      .filter((g) =>
        g.members.every(
          (m) =>
            m.caseRevision &&
            r.definitions.some(
              (d) => d.id === m.caseId && d.revision === m.caseRevision,
            ),
        ),
      )
      .map((g) => g.groupId),
  );
  const initial =
    chosen?.groups
      .filter(
        (g) =>
          available.includes(g.groupId) &&
          !source.excluded?.includes(g.groupId),
      )
      .map((g) => g.groupId) ?? [];
  const failed = (source.failed ?? []).filter((id) => available.includes(id));
  const [selected, setSelected] = useState<string[]>(() =>
    failuresOnly ? failed : initial,
  );
  async function submit() {
    if (busy) return;
    setError("");
    try {
      const name = rev && latest ? latest.collection.title : title.trim();
      if (!rev && entries(saved).some((s) => s.collection.title === name))
        throw new Error("名称已存在，请换一个名称或另存新修订。");
      const value = saveStableCase(
        source,
        new Set(selected),
        name,
        pluginName,
        rev ? latest : undefined,
      );
      setBusy(true);
      if (!(await save([...saved, value])))
        throw new Error("未能写入用例库，草稿仍然保留。");
      done(value);
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  }
  return (
    <Dialog
      title="保存为稳定用例"
      onClose={() => {
        if (!busy) close();
      }}
      footer={
        <>
          <button disabled={busy} onClick={close}>
            取消
          </button>
          <button
            className="primary"
            disabled={busy || !selected.length}
            onClick={() => void submit()}
          >
            确认保存
          </button>
        </>
      }
    >
      <div className="stable-save">
        <div className="section-heading">
          <small>{source.source}</small>
          {latest && (
            <select
              aria-label="保存方式"
              value={rev ? "revision" : "new"}
              onChange={(e) => setRev(e.target.value === "revision")}
            >
              <option value="new">另存新用例</option>
              <option value="revision">保存新修订</option>
            </select>
          )}
        </div>
        <label className="field">
          用例名称
          <input
            value={rev && latest ? latest.collection.title : title}
            disabled={rev}
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>
        {rev && latest && (
          <p className="hint">
            将保存为修订 {latest.stable.revision + 1}
            ，本轮选择和原修订保持不变。
          </p>
        )}
        {source.target.buildMode === "automatic" && (
          <p className="notice">
            仅保存原报告已核验的平台范围。复用时沿用目标工程配置，不还原上次工程的实际字段值。
          </p>
        )}
        <div className="toolbar">
          <strong>选择组合</strong>
          {rows.length > 1 && (
            <button onClick={() => setSelected(initial)}>当前版本</button>
          )}
          <button onClick={() => setSelected(available)}>全选</button>
          <button onClick={() => setSelected([])}>清空</button>
          {!!source.failed?.length && (
            <button onClick={() => setSelected(failed)}>仅选失败组</button>
          )}
        </div>
        <div className="stable-picklist">
          {rows
            .filter((row) => row.groups.length)
            .map((row) => (
              <section key={row.id ?? "one"}>
                <h4>{row.title}</h4>
                {row.groups.map((g) => (
                  <label className="studio-check" key={g.groupId}>
                    <input
                      type="checkbox"
                      disabled={!available.includes(g.groupId)}
                      checked={selected.includes(g.groupId)}
                      onChange={(e) =>
                        setSelected(
                          e.target.checked
                            ? [...selected, g.groupId]
                            : selected.filter((id) => id !== g.groupId),
                        )
                      }
                    />
                    <span>{g.title}</span>
                    {!available.includes(g.groupId) && (
                      <small>缺少匹配的字段定义</small>
                    )}
                    <small>
                      {row.definitions.find(
                        (d) => d.id === g.members[0]?.caseId,
                      )?.title ?? g.scopeId}
                    </small>
                    {source.failed?.includes(g.groupId) && (
                      <small className="error-text">失败</small>
                    )}
                    {g.members.some(
                      (m) => m.parameters.useCurrentConfiguration === true,
                    ) && <small>沿用工程配置</small>}
                  </label>
                ))}
              </section>
            ))}
        </div>
        <p className="hint">
          已选 {selected.length} 组。
          {rows.length > 1 && expansionNotice(rows, selected)}
          复用时使用本轮工程和材料。
        </p>
        {error && (
          <p className="error-text" role="alert">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}

export function StableLibrary({
  saved,
  save,
  pluginName,
  collection,
  catalogs,
  activeId,
  boundId,
  boundIds,
  apply,
  open,
  history,
}: StableStore & {
  pluginName: string;
  collection: Collection;
  catalogs: { label: string; definitions: CaseDefinition[] }[];
  activeId?: string;
  boundId?: string;
  boundIds?: string[];
  apply: (s: StableCase) => void;
  open: (id: string) => void;
  history: (id: string) => void;
}) {
  const [filter, setFilter] = useState(""),
    [error, setError] = useState(""),
    [creating, setCreating] = useState(false);
  const [revisions, setRevisions] = useState<Record<string, string>>({});
  const [remove, setRemove] = useState<StableCase>();
  const [name, setName] = useState(""),
    [catalog, setCatalog] = useState(0);
  const all = entries(saved),
    newestEntries = newest(saved);
  const options = [
    ...catalogs,
    ...newestEntries.map((s) => ({
      label: s.collection.title + " · 修订 " + s.stable.revision,
      definitions: s.definitions,
    })),
  ].filter((x) => x.definitions.length);
  const drafts = collectionDrafts().filter(
    (d) =>
      d.stableEditing &&
      d.collection.pluginId === collection.pluginId &&
      d.collection.chainId === collection.chainId,
  );
  const visible = newestEntries.filter((s) =>
    [s.collection.title, ...s.definitions.map((d) => d.title)]
      .join(" ")
      .toLowerCase()
      .includes(filter.trim().toLowerCase()),
  );
  function create() {
    const id = crypto.randomUUID(),
      c = { ...collection, id, title: name.trim(), groups: [], cases: [] };
    const problem = replaceStoredDraft(collectionDraftKey(c), {
      stableEditing: true,
      collection: c,
      definitions: options[catalog].definitions,
      target: {},
    });
    if (problem) {
      setError(problem);
      return;
    }
    setCreating(false);
    open(id);
  }
  async function copyOrImport(item?: StableCase) {
    setError("");
    try {
      let value = item;
      if (!value) {
        const file = await chooseFile();
        if (!file) return;
        const parsed = savedCollectionSchema.parse(
          JSON.parse(await file.text()),
        );
        if (
          !isStableCase(parsed) ||
          parsed.collection.revision !== collection.revision
        )
          throw new Error("请选择同一链路修订导出的 Creator 稳定用例。");
        value = parsed;
      }
      const source = {
        collection: value.collection,
        target: {},
        definitions: value.definitions,
        source: item ? "复制 · " + value.collection.title : "文件导入",
      };
      const ids = new Set(value.collection.groups?.map((g) => g.groupId));
      let title = value.collection.title,
        n = 1;
      while (all.some((x) => x.collection.title === title))
        title = value.collection.title + " · 副本 " + n++;
      const entry = saveStableCase(source, ids, title, pluginName);
      if (!(await save([...saved, entry]))) throw new Error("保存失败");
      setFilter("");
    } catch (e) {
      setError(message(e));
    }
  }
  return (
    <section className="stable-library" aria-label="稳定用例库">
      <div className="section-heading">
        <h2>稳定用例库</h2>
        <div className="toolbar">
          <button onClick={() => void copyOrImport()}>
            <StudioIcon name="materials" /> 导入用例
          </button>
          <button className="primary" onClick={() => setCreating(true)}>
            <StudioIcon name="plus" /> 新建用例
          </button>
        </div>
      </div>
      <div className="library-filter">
        <label>
          <StudioIcon name="search" />
          <input
            type="search"
            aria-label="搜索稳定用例"
            placeholder="搜索用例名称或平台"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        </label>
        <small>{visible.length} 套用例</small>
      </div>
      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
      {drafts
        .filter((d) => !all.some((x) => x.collection.id === d.collection.id))
        .map((d) => (
          <div className="section-heading" key={d.collection.id}>
            <strong>{d.collection.title} · 草稿</strong>
            <button onClick={() => open(d.collection.id)}>继续编辑</button>
          </div>
        ))}
      {!visible.length && (
        <p className="hint">
          {all.length
            ? "未找到匹配用例。"
            : "读取平台字段后可从组合、预览或报告中保存稳定用例。"}
        </p>
      )}
      {!!visible.length && (
        <table className="creator-table library-items">
          <thead>
            <tr>
              <th>用例名称</th>
              <th>平台</th>
              <th>组合</th>
              <th>当前修订</th>
              <th>来源</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {visible.map((entry) => {
              const family = entry.stable.familyId;
              const available = all.filter((v) => v.stable.familyId === family);
              const used = available.find((x) => x.collection.id === activeId);
              const bound = available.some(
                (x) =>
                  x.collection.id === boundId ||
                  boundIds?.includes(x.collection.id),
              );
              const item =
                available.find((x) => x.collection.id === revisions[family]) ??
                used ??
                entry;
              const c = item.collection;
              return (
                <tr className="stable-item" key={family}>
                  <td>
                    <strong>{c.title}</strong>
                    {used && (
                      <small>当前版本使用修订 {used.stable.revision}</small>
                    )}
                    {drafts.some((d) => d.collection.id === c.id) && (
                      <small>有编辑草稿</small>
                    )}
                  </td>
                  <td>{item.definitions.length}</td>
                  <td>{c.groups?.length ?? 0}</td>
                  <td>
                    {available.length === 1 ? (
                      "修订 " + item.stable.revision
                    ) : (
                      <select
                        aria-label={c.title + " 修订"}
                        value={c.id}
                        onChange={(e) =>
                          setRevisions({
                            ...revisions,
                            [family]: e.target.value,
                          })
                        }
                      >
                        {available.map((v) => (
                          <option value={v.collection.id} key={v.collection.id}>
                            修订 {v.stable.revision}
                          </option>
                        ))}
                      </select>
                    )}
                  </td>
                  <td>
                    {item.stable.source}
                    {!!item.stable.versions?.length && (
                      <small>{item.stable.versions.join("、")}</small>
                    )}
                  </td>
                  <td>
                    <div className="toolbar">
                      <button onClick={() => apply(item)}>用于当前版本</button>
                      <button onClick={() => open(c.id)}>编辑</button>
                      <details className="more-menu">
                        <summary aria-label={"管理 " + c.title}>•••</summary>
                        <div>
                          <button onClick={() => void copyOrImport(item)}>
                            复制用例
                          </button>
                          <button
                            onClick={() =>
                              download("creator-stable-case.json", item)
                            }
                          >
                            导出用例
                          </button>
                          <button onClick={() => history(c.id)}>
                            运行记录
                          </button>
                          <button
                            disabled={bound}
                            title={bound ? "当前草稿仍引用这套用例" : undefined}
                            onClick={() => setRemove(item)}
                          >
                            删除整套用例
                          </button>
                        </div>
                      </details>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {creating && (
        <Dialog
          title="新建稳定用例"
          onClose={() => setCreating(false)}
          footer={
            <>
              <button onClick={() => setCreating(false)}>取消</button>
              <button
                className="primary"
                disabled={!options[catalog] || !name.trim()}
                onClick={create}
              >
                开始编辑
              </button>
            </>
          }
        >
          <label className="field">
            用例名称
            <input value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          {options.length ? (
            <label className="field">
              字段来源
              <select
                value={catalog}
                onChange={(e) => setCatalog(Number(e.target.value))}
              >
                {options.map((o, i) => (
                  <option key={i} value={i}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <p>
              暂无字段快照。请先在本轮获取一次用例，或导入已保存的稳定用例。
            </p>
          )}
        </Dialog>
      )}
      {remove && (
        <Dialog title="删除整套用例" onClose={() => setRemove(undefined)}>
          <p>
            删除「{remove.collection.title}
            」的所有修订？已有报告和本地草稿将保留。
          </p>
          <button onClick={() => setRemove(undefined)}>取消</button>
          <button
            onClick={async () => {
              if (
                await save(
                  saved.filter(
                    (s) => s.stable?.familyId !== remove.stable.familyId,
                  ),
                )
              )
                setRemove(undefined);
            }}
          >
            确认删除
          </button>
        </Dialog>
      )}
    </section>
  );
}
