import { collectionMembers } from "@qa/automation-contracts";
import { savedCollectionSchema } from "../../../domain/automation/collections";
import { Dialog } from "../../components/Dialog";
import { chooseFile } from "../../browserBridge";
import type { SavedCollection } from "../../../domain/automation/collections";
import {
  collectionOrigins,
  loadBuildSelection,
  selectedCollection,
  studioUnits,
  hasBuildContent,
  freshMaterialTarget,
} from "./buildStudioModel";
import { buildVersionRows } from "./BuildVersionTargets";
import { message } from "./presentation";
import type { StudioParts } from "./useBuildStudio";

export function PersonalDialogs({ parts }: { parts: StudioParts }) {
  const {
    modal,
    setModal,
    chain,
    target,
    plugin,
    perform,
    error,
    busy,
    name,
    stale,
    data,
    c,
    defs,
    setName,
    isolatedRetry,
    resetPreview,
    draft,
    creator,
    caseTargets,
    setPrep,
    setError,
    setNotice,
    selectVersion,
    selectUnit,
  } = parts.collectionDialogs;
  const {
    roundDraft,
    round,
    version,
    versionRows,
    scoped,
    targetDrafts,
    base,
  } = parts.studioActions;
  const { saved, save } = parts.studioLibrary;
  if (modal !== "load" && modal !== "save") return null;
  const relevant = saved
    .filter((v) => !v.stable)
    .filter(
      (v) =>
        v.collection.pluginId === plugin.id &&
        v.collection.chainId === chain.id,
    );
  const hasRoundContent = hasBuildContent(roundDraft);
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
  return (
    <>
      {" "}
      {modal === "load" && (
        <Dialog title="载入用例集合" onClose={() => setModal(null)}>
          {relevant.map((s) => (
            <div className="section-heading" key={s.collection.id}>
              <strong>{s.collection.title}</strong>
              <div className="toolbar">
                <button onClick={() => load(s, hasRoundContent)}>
                  {hasRoundContent ? "追加到本轮" : "载入本轮"}
                </button>
                {hasRoundContent && (
                  <button onClick={() => load(s, false)}>替换本轮</button>
                )}
              </div>
            </div>
          ))}
          {chain.presets.map((p) => (
            <button
              key={p.id}
              onClick={() =>
                load(
                  {
                    collection: p,
                    target,
                    definitions: chain.cases,
                    pluginName: plugin.name,
                  },
                  hasRoundContent,
                )
              }
            >
              取用预设 · {p.title}
            </button>
          ))}
          {!relevant.length && !chain.presets.length && (
            <p>当前链路没有已保存集合，可直接选取本轮用例。</p>
          )}
          <button
            onClick={() =>
              void perform("other", async () => {
                const file = await chooseFile();
                if (file) {
                  const v = savedCollectionSchema.parse(
                    JSON.parse(await file.text()),
                  );
                  load(v, hasRoundContent);
                }
              })
            }
          >
            导入集合文件
          </button>
          {error && <p role="alert">{error}</p>}
        </Dialog>
      )}
      {modal === "save" && (
        <Dialog
          title="保存个人集合"
          onClose={() => {
            if (!busy) setModal(null);
          }}
          footer={
            <>
              <button disabled={busy} onClick={() => setModal(null)}>
                取消
              </button>
              <button
                className="primary"
                disabled={busy || !name.trim() || stale}
                onClick={() => void perform("other", storeCollection)}
              >
                确认
              </button>
            </>
          }
        >
          <label className="field">
            名称
            <input value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          {error && <p role="alert">{error}</p>}
        </Dialog>
      )}
    </>
  );
}
