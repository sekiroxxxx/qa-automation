import { contextBridge, ipcRenderer } from "electron";
import type { DesktopBridge, Reply } from "../shared/bridge.js";

async function call<T>(name: string, ...args: unknown[]): Promise<T> {
  const reply = (await ipcRenderer.invoke("qa:" + name, ...args)) as Reply<T>;
  if (!reply.ok) throw new Error(reply.error);
  return reply.value;
}
const bridge: DesktopBridge = {
  bootstrap: () => call("bootstrap"),
  saveState: (state, expected) => call("saveState", state, expected),
  pickPath: (kind) => call("pickPath", kind),
  inspectBuildApp: (path) => call("inspectBuildApp", path),
  pickProject: () => call("pickProject"),
  launchTarget: (request) => call("launchTarget", request),
  plugins: () => call("plugins"),
  previewSuite: (...args) => call("previewSuite", ...args),
  startSuite: (...args) => call("startSuite", ...args),
  listSuiteRuns: (...args) => call("listSuiteRuns", ...args),
  listSuiteHistory: () => call("listSuiteHistory"),
  suiteDetail: (...args) => call("suiteDetail", ...args),
  stopSuite: (...args) => call("stopSuite", ...args),
  setupAction: (...args) => call("setupAction", ...args),
  taskAction: (...args) => call("taskAction", ...args),
  prepareCases: (...args) => call("prepareCases", ...args),
  previewTask: (...args) => call("previewTask", ...args),
  invalidateDraft: (...args) => call("invalidateDraft", ...args),
  startTask: (...args) => call("startTask", ...args),
  resolveStart: (ref) => call("resolveStart", ref),
  listPendingStarts: () => call("listPendingStarts"),
  confirmedStart: (ref) => call("confirmedStart", ref),
  listTasks: (source) => call("listTasks", source),
  taskDetail: (ref) => call("taskDetail", ref),
  stopTask: (...args) => call("stopTask", ...args),
  readArtifact: (ref, id) => call("readArtifact", ref, id),
  openTaskDirectory: (ref) => call("openTaskDirectory", ref),
  importRecord: (record) => call("importRecord", record),
  getSettings: () => call("getSettings"),
  useBundledEnvironment: (confirmation) => call("useBundledEnvironment", confirmation),
  saveSettings: (value) => call("saveSettings", value),
  openSettingsDirectory: (kind) => call("openSettingsDirectory", kind),
  exportBackup: () => call("exportBackup"),
  restoreBackup: (rev) => call("restoreBackup", rev),
  exportRoute: (route) => call("exportRoute", route),
  importRoute: () => call("importRoute"),
  pickEvidence: () => call("pickEvidence"),
  addAttachment: (run, issue, rev) => call("addAttachment", run, issue, rev),
  openAttachment: (run, issue, attachment) =>
    call("openAttachment", run, issue, attachment),
  exportRun: (run) => call("exportRun", run),
};
contextBridge.exposeInMainWorld("qa", bridge);
