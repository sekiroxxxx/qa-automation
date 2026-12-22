import { DraftNotice } from "../../components/useDraft";
import { CreatorLifecycle } from "./CreatorLifecycle";
import { versionValue } from "./BuildVersionTargets";
import { type StudioParts } from "./useBuildStudio";
export function StudioFeedback({
  visible,
  creatorBuild,
  hostId,
  chain,
  ownerId,
  slot,
  target,
  bucket,
  preparingVersion,
  operation,
  currentCreation,
  creatorWorkflow,
  activeUse,
  supportsRefs,
  showingScene,
  preview,
  openCreatorScene,
  detached,
  roundDraft,
  referenceError,
  checkReferences,
  error,
  notice,
  draft,
  adjusting,
  applied,
  selectedSources,
}: StudioParts["studioFeedback"]) {
  return (
    <>
      {" "}
      {visible &&
        creatorBuild &&
        hostId &&
        chain.setupActions?.some(
          (action) => action.id === "queryLifecycle",
        ) && (
          <CreatorLifecycle
            key={JSON.stringify([
              hostId,
              ownerId,
              slot,
              target.projectPath,
              bucket?.attempt?.requestId,
              preparingVersion,
              operation,
              currentCreation?.result.status,
            ])}
            hostId={hostId}
            preparationId={bucket?.attempt?.requestId}
            projectPath={versionValue(target.projectPath)}
            waiting={preparingVersion || operation === "prepare"}
          />
        )}
      {visible &&
        !creatorWorkflow &&
        activeUse &&
        !activeUse.awaitingResult &&
        supportsRefs &&
        !showingScene &&
        !preview && (
          <button onClick={openCreatorScene}>管理本次 Creator 现场</button>
        )}
      {(detached.length > 0 ||
        roundDraft.preparationUses?.some((use) => use.releaseId)) && (
        <p className="notice" role="status">
          取例引用待核对。{referenceError}{" "}
          <button onClick={checkReferences} disabled={!supportsRefs}>
            核对原引用
          </button>
        </p>
      )}
      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="notice">
          {notice}
        </p>
      )}
      {draft.storageError && (
        <div>
          <DraftNotice {...draft} discard={() => draft.clearDraft()} />
          <button onClick={() => draft.setDraft((previous) => previous)}>
            重试保存草稿
          </button>
        </div>
      )}
      {!adjusting && !applied && selectedSources.length > 0 && (
        <div className="notice">
          用例取自 {selectedSources.join("、")}
          <br />
          本轮运行于 {String(target.version ?? "")} ·{" "}
          {String(target.projectPath ?? "")}，执行器将在现场复核。
        </div>
      )}
    </>
  );
}
