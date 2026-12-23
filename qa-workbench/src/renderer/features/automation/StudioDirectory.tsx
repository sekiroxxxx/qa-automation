import { CreatorDirectory } from "./CreatorFrame";
import { creatorRoundBeforeRetry } from "./automaticBuildDraft";
import { CreatorCaseTree } from "./BuildPlatformTree";
import { VersionRail } from "./CreatorWorkspace";
import { type StudioParts } from "./useBuildStudio";
export function StudioDirectory({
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
  preview,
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
}: StudioParts["studioDirectory"]) {
  if (page !== "work" || preview || needsInstallation || unavailableLegacy)
    return null;
  const directoryItems = (
    <>
      {!stableEditor && (
        <VersionRail
          rows={previewAllPlatforms ? visibleRows : summaries}
          locked={previewAllPlatforms}
          current={slot}
          select={selectVersion}
          check={(id, checked) => updateChoice(id, (c) => ({ ...c, checked }))}
          ready={pickReady}
          add={openAddVersion}
          folded={!!rail.draft.versionsFolded}
          fold={() =>
            rail.setDraft((prev) => ({
              ...prev,
              versionsFolded: !prev.versionsFolded,
            }))
          }
        >
          <button onClick={() => open("removeBuildVersion")}>
            移出当前版本
          </button>
          <button onClick={() => open("newRound")}>新一轮测试</button>
        </VersionRail>
      )}
      {adjusting && (
        <CreatorCaseTree
          rows={platformRows}
          preparation={!stableMode && !stableEditor ? prep?.result : undefined}
          current={platform?.id}
          currentGroup={active?.id}
          excluded={excluded}
          query={query}
          search={setQuery}
          folded={platformFold.platforms}
          categoriesFolded={platformFold.categories}
          foldCategory={(id, value) =>
            setPlatformFold((prev) => ({
              ...prev,
              categories: { ...prev.categories, [id]: value },
            }))
          }
          groupSelection={(ids, off) => exclude(ids, off)}
          toggle={(platforms) =>
            setPlatformFold((prev) => ({ ...prev, platforms }))
          }
          choose={(unit, id) => {
            selectUnit(unit);
            view.setDraft(id);
            setFieldSearch("");
            setOnly(false);
          }}
          blank={(id) => {
            view.setDraft(id);
            setFieldSearch("");
            setOnly(false);
            setComparing(false);
            setTab("edit");
            setPlatformFold((prev) => ({
              ...prev,
              platforms: prev.platforms?.filter((k) => k !== id),
            }));
          }}
          include={(id, off) => exclude([id], off)}
        />
      )}
    </>
  );
  return (
    <CreatorDirectory
      context={adjusting ? "editor" : showingScene ? "scene" : "setup"}
    >
      {directoryItems}
      {configuring && (creatorSettings.retry || previewAllPlatforms) && (
        <div className="creator-directory-bottom">
          {previewAllPlatforms && (
            <button onClick={() => open("newRound")}>新一轮测试</button>
          )}
          {isolatedRetry && roundDraft.replayOf && (
            <button onClick={() => open("discardReplay")}>放弃复跑修改</button>
          )}
          {creatorSettings.retry && (
            <button
              onClick={() => {
                if (isolatedRetry && returnToRound) {
                  returnToRound();
                  return;
                }
                const previous = creatorRoundBeforeRetry(chain, envPath);
                if (!previous) {
                  setError("没有找到原队列，可在这里重新选择版本。");
                  return;
                }
                resetPreview();
                draft.setDraft(previous);
              }}
            >
              返回完整队列
            </button>
          )}
        </div>
      )}
    </CreatorDirectory>
  );
}
