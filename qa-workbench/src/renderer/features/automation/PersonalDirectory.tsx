import { creatorRoundBeforeRetry } from "./automaticBuildDraft";
import { BuildPlatformTree } from "./BuildPlatformTree";
import { StudioIcon } from "./StudioIcon";
import { type StudioParts } from "./useBuildStudio";

export function PersonalDirectory({
  page,
  open,
  platformRows,
  platform,
  active,
  query,
  setQuery,
  platformFold,
  setPlatformFold,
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
  creatorSettings,
  isolatedRetry,
  returnToRound,
  chain,
  envPath,
  setError,
  resetPreview,
  draft,
  picker,
  switchPage,
  round,
  activeTask,
  openTask,
}: StudioParts["studioDirectory"]) {
  const directoryItems = (!creatorBuild ||
    (platformRows.length > 0 && !preview)) && (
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
            ? [...(previous.platforms ?? []).filter((item) => item !== id), id]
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
  );
  return (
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
  );
}
