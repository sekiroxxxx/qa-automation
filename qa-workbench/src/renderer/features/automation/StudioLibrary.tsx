import { versionTitle } from "./BuildVersionTargets";
import { StableLibrary } from "./StableCases";
import { type StudioParts } from "./useBuildStudio";
export function StudioLibrary({
  saved,
  save,
  plugin,
  openSaved,
  switchPage,
  roundDraft,
  versionRows,
  targetDrafts,
  applied,
  choice,
  useStable,
  error,
}: StudioParts["studioLibrary"]) {
  return (
    <section className="studio-editor">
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
    </section>
  );
}
