import { versionTitle } from "./BuildVersionTargets";
import { CollectionLibrary } from "./CollectionLibrary";
import { StableLibrary } from "./StableCases";
import { type StudioParts } from "./useBuildStudio";
export function StudioLibrary({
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
}: StudioParts["studioLibrary"]) {
  return (
    <section className="studio-editor">
      {creatorWorkflow ? (
        <>
          <StableLibrary
            saved={saved}
            save={save}
            pluginName={plugin.name}
            collection={roundDraft.collection}
            catalogs={[
              ...versionRows.map((row) => ({
                label: versionTitle(row.target),
                definitions:
                  targetDrafts.find((t) => t.targetItemId === row.id)
                    ?.definitions ?? [],
              })),
              {
                label: "当前工程",
                definitions: roundDraft.definitions ?? [],
              },
            ]}
            activeId={applied?.snapshot.collection.id}
            boundId={choice?.binding?.snapshot.collection.id}
            boundIds={Object.values(roundDraft.choices ?? {}).flatMap((c) =>
              c.binding
                ? [
                    c.binding.replaySource?.collectionId ??
                      c.binding.snapshot.collection.id,
                  ]
                : [],
            )}
            apply={(v) => useStable(v)}
            open={openSaved}
            history={(id) => switchPage("history", id)}
          />
          {error && <p role="alert">{error}</p>}
        </>
      ) : (
        <>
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
        </>
      )}
    </section>
  );
}
