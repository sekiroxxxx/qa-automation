import { PreparationNotice } from "../creator/PreparationNotice";
import { adoptBuildCatalog } from "../../../domain/automation/buildTargets";
import { preparationDiagnostics } from "./preparationDiagnostics";
import { isPreparationStopped } from "./presentation";
import { type StudioParts } from "./useBuildStudio";
export function CatalogStatus({
  staleMessage,
  stale,
  open,
  creatorWorkflow,
  progress,
  dashboardVersion,
  prepareAction,
  stableMode,
  prep,
  defs,
  fetchButton,
  platform,
  incompatibleGroups,
  excluded,
  openAdjust,
  caseTargets,
  version,
  roundDraft,
  resetPreview,
  draft,
  change,
  data,
  c,
  setPrep,
}: StudioParts["catalogStatus"]) {
  return (
    <>
      {" "}
      {staleMessage && (
        <p role="alert" className="notice">
          {staleMessage}{" "}
          {stale && (
            <button onClick={() => open("revision")}>核对当前修订</button>
          )}
        </p>
      )}
      {!creatorWorkflow && !progress && !dashboardVersion && prepareAction && (
        <div className="studio-first-read">
          <p>
            从所选 Creator 和工程获取全部 Builder 平台用例，准备阶段提交 0
            次构建。
          </p>
          {prepareAction}
        </div>
      )}
      {!stableMode &&
        prep?.result.dispatchHold &&
        !prep.result.dispatchHold.lifecycle && (
          <p role="status" className="operation-problem">
            上次取例记录 · {prep.result.dispatchHold.reason}
            。请先核对原请求，不会自动重发。
          </p>
        )}
      {!stableMode &&
        prep &&
        !isPreparationStopped(prep.result) &&
        (prep.result.status !== "ready" ||
          prep.replace ||
          prep.result.diagnostics.length > 0) && (
          <div
            className={
              prep.result.status === "failed" ? "notice error-text" : "notice"
            }
            role={prep.result.status === "failed" ? "alert" : "status"}
          >
            {prep.result.status === "failed" && !defs.length ? (
              <>
                <strong>获取用例失败</strong>
                {preparationDiagnostics(
                  prep.result.diagnostics,
                  prep.result,
                ).map((line, i) => (
                  <p key={i}>{line}</p>
                ))}
                <div className="toolbar">{fetchButton}</div>
              </>
            ) : (
              <PreparationNotice result={prep.result} platform={platform?.id} />
            )}
            {incompatibleGroups.map((group) => (
              <p
                key={group.id}
                className={
                  excluded.has(group.id) ? "hint" : "operation-problem"
                }
              >
                {group.title} ·{" "}
                {excluded.has(group.id)
                  ? "未选入，保留原配置。再次选入时需核对。"
                  : "当前目录缺少原修订，请调整或移出。"}
                <button
                  className="text-button"
                  onClick={() => openAdjust(group.id)}
                >
                  核对组合
                </button>
              </p>
            ))}
            {prep.replace &&
              prep.result.status !== "failed" &&
              (incompatibleGroups.length === 0 ||
                incompatibleGroups.some(
                  (group) => !excluded.has(group.id),
                )) && (
                <button
                  onClick={() => {
                    if (caseTargets && (version || roundDraft.singleItem)) {
                      resetPreview();
                      draft.setDraft((previous) =>
                        adoptBuildCatalog(previous, caseTargets, version?.id),
                      );
                      return;
                    }
                    change({
                      ...data,
                      definitions: prep.result.definitions,
                      ...(data.singleItem && {
                        singleItem: {
                          ...data.singleItem,
                          replacement: undefined,
                          preparedFingerprint:
                            data.singleItem.attempt?.fingerprint,
                        },
                      }),
                      collection: {
                        ...c,
                        cases: [],
                        groups: undefined,
                      },
                      origins: {},
                      excluded: [],
                    });
                    setPrep(undefined);
                  }}
                >
                  {caseTargets
                    ? "采用新目录并清除已选组中不兼容的成员"
                    : "使用新用例并清空本轮组合"}
                </button>
              )}
          </div>
        )}
    </>
  );
}
