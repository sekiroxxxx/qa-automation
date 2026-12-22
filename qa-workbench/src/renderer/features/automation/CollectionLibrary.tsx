import type { PluginDescriptor } from "@qa/automation-contracts";
import { collectionMembers } from "@qa/automation-contracts";
import type { SavedCollection } from "../../../domain/automation/collections";
import { download } from "../../browserBridge";
import { CollectionSnapshot } from "./CollectionSnapshot";
import { copyGroup } from "./ExecutionGroups";
import {
  collectionDrafts,
  type CollectionRef,
  type EditorDraft,
} from "./collectionDrafts";

export function CollectionLibrary({
  saved,
  save,
  scope,
  plugins,
  open,
  prepare,
  history,
}: {
  saved: SavedCollection[];
  save: (values: SavedCollection[]) => Promise<boolean>;
  scope: { pluginId?: string; chainId?: string };
  plugins: PluginDescriptor[];
  open: (pluginId: string, chainId: string, id: string) => void;
  prepare: (saved: SavedCollection) => void;
  history: (collection: CollectionRef) => void;
}) {
  const entries = new Map<
    string,
    { base?: SavedCollection; draft?: EditorDraft }
  >();
  const key = (c: CollectionRef) => [c.pluginId, c.chainId, c.id].join(":");
  for (const base of saved)
    if (!base.stable) entries.set(key(base.collection), { base });
  for (const draft of collectionDrafts()) {
    if (
      draft.stableEditing ||
      saved.some((s) => s.stable && key(s.collection) === key(draft.collection))
    )
      continue;
    const id = key(draft.collection);
    entries.set(id, { ...entries.get(id), draft });
  }
  const rows = Array.from(entries.values()).filter(({ draft, base }) => {
    const c = (draft ?? base)!.collection;
    return (
      (!scope.pluginId || c.pluginId === scope.pluginId) &&
      (!scope.chainId || c.chainId === scope.chainId)
    );
  });
  return (
    <section>
      <h2>个人集合与草稿</h2>
      {!rows.length && <p>当前范围没有个人集合或集合编辑草稿。</p>}
      {rows.map(({ base, draft }) => {
        const value = (draft ?? base)!,
          c = value.collection;
        const plugin = plugins.find((p) => p.id === c.pluginId);
        const chain = plugin?.chains.find((x) => x.id === c.chainId);
        const snapshot = base ?? value;
        const definitions = snapshot.definitions ?? chain?.cases ?? [];
        return (
          <article
            data-collection-id={c.id}
            className="automation-collection"
            key={key(c)}
          >
            <div className="section-heading">
              <div>
                <h3>{base?.collection.title ?? c.title}</h3>
                <small>
                  {plugin?.name ?? base?.pluginName ?? c.pluginId} ·{" "}
                  {chain?.title ?? c.chainId} ·{" "}
                  {base
                    ? draft
                      ? "个人集合 · 有编辑草稿"
                      : "个人集合"
                    : "本地草稿"}
                  {base &&
                    draft &&
                    draft.collection.title !== base.collection.title &&
                    " · 草稿名：" + draft.collection.title}
                </small>
              </div>
              <div className="toolbar">
                {base && (
                  <button
                    className="primary"
                    disabled={!chain || !!chain.targetQueue}
                    onClick={() => prepare(base)}
                  >
                    用于测试
                  </button>
                )}
                <button
                  disabled={!chain}
                  onClick={() => open(c.pluginId, c.chainId, c.id)}
                >
                  继续编辑
                </button>
                <button onClick={() => history(c)}>查看运行记录</button>
              </div>
            </div>
            <details>
              <summary>
                {base ? "已保存集合" : "草稿"}详情 ·{" "}
                {collectionMembers(snapshot.collection).length} 项
              </summary>
              <p>来源修订：{snapshot.collection.revision}</p>
              <CollectionSnapshot
                collection={snapshot.collection}
                definitions={definitions}
              />
              {base && (
                <div className="toolbar">
                  <button
                    onClick={() => {
                      const duplicate = structuredClone(base);
                      duplicate.collection.id = crypto.randomUUID();
                      duplicate.collection.title += " · 副本";
                      if (duplicate.collection.groups)
                        duplicate.collection.groups =
                          duplicate.collection.groups.map(copyGroup);
                      void save([...saved, duplicate]);
                    }}
                  >
                    另存个人副本
                  </button>
                  <button onClick={() => download("collection.json", base)}>
                    导出集合
                  </button>
                  <button
                    onClick={() =>
                      void save(
                        saved.filter((s) => key(s.collection) !== key(c)),
                      )
                    }
                  >
                    移除个人集合
                  </button>
                </div>
              )}
            </details>
          </article>
        );
      })}
    </section>
  );
}
