import type { AutomationTask, PrepareCasesResult } from "@qa/automation-contracts";
export { statusLabels } from "../../components/statusLabels";
export const taskKey = (task: AutomationTask) => task.pluginId + ":" + task.id;
export const message = (e: unknown) =>
  e instanceof Error ? e.message : String(e);

export function isPreparationStopped(result?: Partial<PrepareCasesResult>) {
  return (
    result?.status === "failed" &&
    !result.dispatchHold &&
    result.diagnostics?.length === 1 &&
    result.diagnostics[0].status === "blocked" &&
    result.diagnostics[0].code === "CREATOR_PREPARATION_STOPPED"
  );
}
