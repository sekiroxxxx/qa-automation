import { CreatorDirectory } from "./CreatorFrame";
import { creatorRoundBeforeRetry } from "./automaticBuildDraft";
import { BuildPlatformTree, CreatorCaseTree } from "./BuildPlatformTree";
import { StudioIcon } from "./StudioIcon";
import { VersionRail } from "./CreatorWorkspace";
import { type StudioParts } from "./useBuildStudio";
export function StudioDirectory({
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
}: StudioParts["studioDirectory"]) {
  const resourcePage = creatorWorkflow && page !== "work";
  const directoryItems = (
    <>
      {creatorWorkflow && !stableEditor && (
        <VersionRail
          rows={previewAllPlatforms ? visibleRows : summaries}
          locked={previewAllPlatforms}
          current={slot}
          select={selectVersion}
          check={(id, checked) => updateChoice(id, (c) => ({ ...c, checked }))}
          ready={pickReady}
          add={needsInstallation ? () => open("environment") : openAddVersion}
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
      {!creatorWorkflow &&
        (!creatorBuild || (platformRows.length > 0 && !preview)) && (
          <BuildPlatformTree
            rows={platformRows}
            query={query}
            onQuery={setQuery}
            current={platform?.id}
            currentGroup={active?.id}
            grouped={plugin.id === "creator-build"}
            preparing={operation === "prepare" || preparingVersion}
            reviewing={!!preview}
            foldedCategories={platformFold.categories}
            foldedPlatforms={platformFold.platforms}
            setCategoryFolded={(id, folded) =>
              setPlatformFold((previous) => ({
                ...previous,
                categories: { ...previous.categories, [id]: folded },
              }))
            }
            setPlatformFolded={(id, folded) =>
              setPlatformFold((previous) => ({
                ...previous,
                platforms: folded
                  ? [
                      ...(previous.platforms ?? []).filter(
                        (item) => item !== id,
                      ),
                      id,
                    ]
                  : previous.platforms?.filter((item) => item !== id),
              }))
            }
            choosePlatform={(id) => {
              view.setDraft(id);
              setTab("edit");
            }}
            includePlatform={(id, included) => setPlatform(id, !included)}
            chooseGroup={(unit, id) => {
              selectUnit(unit);
              view.setDraft(id);
            }}
            chooseField={(key, id) => {
              setComparing(false);
              view.setDraft(id);
              setOnly(false);
              setFieldSearch("");
              setFieldFocus(key);
              setTab("edit");
            }}
          />
        )}
    </>
  );
  const creatorMenu = (
    <CreatorDirectory
      context={
        adjusting
          ? "editor"
          : preview
            ? "preview"
            : showingScene
              ? "scene"
              : "setup"
      }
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
  return (
    <>
      {" "}
      {creatorWorkflow ? (
        resourcePage ||
        preview ||
        needsInstallation ||
        unavailableLegacy ? null : (
          creatorMenu
        )
      ) : (
        <aside className="studio-directory">
          {picker}
          <nav className="studio-navigation" aria-label="构建工作区">
            <div className="work-route-line">
              <button
                aria-current={page === "work" ? "page" : undefined}
                onClick={() => {
                  setComparing(false);
                  switchPage("work");
                  setTab("edit");
                }}
              >
                <StudioIcon name="work" />
                {round ? (creatorBuild ? "本轮配置" : "本轮工作") : "集合编辑"}
              </button>
              {round && (
                <button
                  className="new-round"
                  aria-label="新一轮测试"
                  title="新一轮测试"
                  onClick={() => open("newRound")}
                >
                  {creatorBuild ? "新一轮" : "＋"}
                </button>
              )}
            </div>
            {activeTask && (
              <button
                onClick={() =>
                  openTask({
                    pluginId: activeTask.pluginId,
                    taskId: activeTask.id,
                  })
                }
              >
                回到任务
              </button>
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
            {(!creatorBuild || !round) && (
              <button
                aria-current={page === "library" ? "page" : undefined}
                onClick={() => {
                  setComparing(false);
                  switchPage("library");
                  setTab("edit");
                }}
              >
                <StudioIcon name="library" />
                集合与草稿
              </button>
            )}
          </nav>
          {page === "work" && directoryItems}
        </aside>
      )}
    </>
  );
}
