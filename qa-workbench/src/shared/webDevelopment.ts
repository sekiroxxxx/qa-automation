export const webHostMethods = [
  "plugins",
  "previewSuite",
  "startSuite",
  "listSuiteRuns",
  "listSuiteHistory",
  "suiteDetail",
  "stopSuite",
  "pickPath",
  "inspectBuildApp",
  "pickProject",
  "launchTarget",
  "previewTask",
  "prepareCases",
  "setupAction",
  "taskAction",
  "startTask",
  "invalidateDraft",
  "resolveStart",
  "listPendingStarts",
  "confirmedStart",
  "listTasks",
  "taskDetail",
  "stopTask",
  "readArtifact",
  "openTaskDirectory",
  "getSettings",
  "useBundledEnvironment",
  "saveSettings",
  "openSettingsDirectory",
  "importRecord",
] as const;
export type WebHostMethod = (typeof webHostMethods)[number];
export const webOrigins = ["http://127.0.0.1:5187", "http://localhost:5187"];
export const canvasOrigins: string[] = [];
export const canvasRpcAllowed = (_method: string, _args: unknown[]) => false;
export const webRequestLimit = 32 * 1024 * 1024;
