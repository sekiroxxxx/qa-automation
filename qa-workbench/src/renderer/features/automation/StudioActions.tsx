import { StudioIcon } from "./StudioIcon";
import { type StudioParts } from "./useBuildStudio";
export function StudioActions({
  setActionHost,
  stableEditor,
  adjusting,
  selected,
  returnToRound,
  stale,
  captureCurrent,
  base,
  interactive,
  configuring,
  draft,
  picked,
  pickedGroups,
  defs,
  units,
  activeTask,
  openTask,
  reviewRound,
  edit,
  creatorWorkflow,
  preview,
  versionRows,
  selectedTotal,
  review,
  unresolved,
  start,
  previewAllPlatforms,
  needsProjectRoot,
  creatorSettings,
  automaticAvailable,
}: StudioParts["studioActions"]) {
  return (
    <div
      className="studio-foot"
      role="group"
      aria-label="本轮操作"
      ref={setActionHost}
    >
      {stableEditor && adjusting && (
        <>
          <small className="studio-action-scope">
            已选 {selected.length} 组
          </small>
          <button onClick={() => returnToRound?.("library")}>返回用例库</button>
          <button
            className="primary"
            disabled={stale || !selected.length}
            onClick={captureCurrent}
          >
            {base?.stable ? "保存新修订" : "保存稳定用例"}
          </button>
        </>
      )}
      {interactive && configuring && (
        <>
          <small className="studio-action-scope">
            <StudioIcon name="cloud" />{" "}
            {draft.storageError
              ? "草稿保存异常"
              : draft.saving
                ? "正在保存草稿…"
                : draft.hasDraft
                  ? "草稿已保存"
                  : "新草稿"}
            <span>
              已选 {picked.length} 个版本 ·{" "}
              {
                new Set(
                  pickedGroups.map((g) => g.scopeId ?? g.members[0]?.caseId),
                ).size
              }{" "}
              个平台 · {pickedGroups.length} 个组合
            </span>
          </small>
          {defs.length > 0 && (
            <button
              className="text-button"
              onClick={captureCurrent}
              disabled={!units.length}
            >
              <StudioIcon name="save" /> 保存为稳定用例
            </button>
          )}
          {activeTask ? (
            <button
              className="primary"
              onClick={() =>
                openTask({
                  pluginId: activeTask.pluginId,
                  taskId: activeTask.id,
                })
              }
            >
              回到任务
            </button>
          ) : (
            <button
              className="primary"
              disabled={!picked.length || !!draft.storageError}
              onClick={reviewRound}
            >
              {edit?.from === "preview" ? "更新预览" : "预览测试"}
              <StudioIcon name="arrow" />
            </button>
          )}
        </>
      )}
      {creatorWorkflow && preview && (
        <>
          <small className="studio-action-scope">
            {preview.versioned?.request.targetDefinitions?.length ??
              (versionRows.length || 1)}{" "}
            个版本 ·{" "}
            {preview.automatic
              ? "全部平台"
              : (preview.collection.groups?.length ?? selectedTotal) +
                " 个组合"}{" "}
            · 串行执行
          </small>
          {preview.subset && (
            <button
              className="primary"
              onClick={() => review(preview.collection, preview.subset)}
            >
              仅预览就绪组（
              {preview.subset.input.request.collection.groups?.length}）
            </button>
          )}
          {!preview.automatic && !preview.omitted && (
            <button className="text-button" onClick={captureCurrent}>
              <StudioIcon name="save" /> 保存为稳定用例
            </button>
          )}
          <button
            className="primary"
            disabled={
              unresolved ||
              !!activeTask ||
              !!draft.storageError ||
              !preview.plan.canStart ||
              preview.plan.diagnostics?.some((d) => d.status === "blocked") ||
              (!!preview.automatic && !preview.plan.automaticPlan)
            }
            onClick={start}
          >
            <StudioIcon name="play" />
            {preview.omitted ? "确认缩减范围并开始" : "开始构建"}
          </button>
        </>
      )}
      {configuring && previewAllPlatforms && (
        <>
          <small className="studio-action-scope">
            {versionRows.length || 1} 个版本 · 全部平台
          </small>
          {activeTask ? (
            <button
              className="primary"
              onClick={() =>
                openTask({
                  pluginId: activeTask.pluginId,
                  taskId: activeTask.id,
                })
              }
            >
              回到任务
            </button>
          ) : (
            <button
              className="primary"
              disabled={needsProjectRoot && !creatorSettings.projectRoot.trim()}
              onClick={reviewRound}
            >
              {automaticAvailable ? "预览整轮" : "预览执行计划"}
              <StudioIcon name="arrow" />
            </button>
          )}
        </>
      )}
    </div>
  );
}
