import type {
  AutomationRecord,
  AutomationTask,
  PluginDescriptor,
  PrepareCasesRequest,
  PrepareCasesResult,
  TaskPreview,
  TaskRef,
  TaskRequest,
  SetupActionRequest,
  SetupActionResult,
  TaskActionRequest,
  DraftScope,
  StartRef,
  StartResolution,
} from "@qa/automation-contracts";
import type {
  PreviewContext,
  PreparationContext,
  StartConfirmation,
  ControlContext,
  ConfirmedStart,
  HostTaskDetail,
} from "./automationHost.js";
export type * from "./automationHost.js";
export type {
  DraftScope,
  StartRef,
  StartResolution,
} from "@qa/automation-contracts";
import type { Bootstrap, Attachment, Route, Run, State } from "./model.js";
import type { ProjectSelection } from "./projectSelection.js";
import type { LaunchRequest, LaunchResult } from "./launch.js";
import type {
  SettingsInput,
  EnvironmentSettings,
  WorkbenchSettings,
  SettingsDirectory,
} from "./settings.js";
export type PluginCatalog = {
  sources?: Record<string, import("./automationHost.js").PluginSource>;
  plugins: PluginDescriptor[];
  errors: string[];
  hostId?: string;
};
import type { SuiteBridge } from "./suite.js";
export interface DesktopBridge extends Partial<SuiteBridge> {
  bootstrap(): Promise<Bootstrap>;
  saveState(state: State, expectedRevision: number): Promise<State>;
  pickPath(kind: "file" | "directory" | "editor"): Promise<string | null>;
  inspectBuildApp(path: string): Promise<{ exists: boolean; version?: string }>;
  pickProject(): Promise<ProjectSelection | null>;
  launchTarget(request: LaunchRequest): Promise<LaunchResult>;
  plugins(): Promise<PluginCatalog>;
  setupAction(
    pluginId: string,
    request: SetupActionRequest,
    control?: ControlContext,
  ): Promise<SetupActionResult>;
  taskAction(
    ref: TaskRef,
    request: TaskActionRequest,
    control?: ControlContext,
  ): Promise<void>;
  prepareCases(
    pluginId: string,
    request: PrepareCasesRequest,
    context?: PreparationContext,
  ): Promise<PrepareCasesResult & { hostId?: string }>;
  previewTask(
    pluginId: string,
    request: TaskRequest,
    context?: PreviewContext,
  ): Promise<TaskPreview & { hostId?: string }>;
  invalidateDraft?(pluginId: string, scope: DraftScope): Promise<void>;
  startTask(
    pluginId: string,
    previewId: string,
    confirmation?: StartConfirmation,
  ): Promise<AutomationTask>;
  resolveStart?(ref: StartRef): Promise<StartResolution>;
  listPendingStarts?(): Promise<StartRef[]>;
  confirmedStart?(ref: StartRef): Promise<ConfirmedStart | null>;
  listTasks(
    source?: "archive",
  ): Promise<{ tasks: AutomationTask[]; errors: string[] }>;
  taskDetail(ref: TaskRef): Promise<HostTaskDetail>;
  stopTask(ref: TaskRef, control?: ControlContext): Promise<void>;
  importRecord(record: AutomationRecord): Promise<void>;
  readArtifact(ref: TaskRef, artifactId: string): Promise<string>;
  openTaskDirectory(ref: TaskRef): Promise<void>;
  getSettings(): Promise<EnvironmentSettings>;
  useBundledEnvironment?(confirmation: {
    confirmed: true;
    settings: EnvironmentSettings;
  }): Promise<void>;
  saveSettings(settings: SettingsInput): Promise<WorkbenchSettings>;
  openSettingsDirectory(kind: SettingsDirectory): Promise<void>;
  exportBackup(): Promise<string | null>;
  restoreBackup(expectedRevision: number): Promise<State | null>;
  exportRoute(route: Route): Promise<string | null>;
  importRoute(): Promise<Route | null>;
  pickEvidence(): Promise<Attachment | null>;
  addAttachment(
    runId: string,
    issueId: string,
    expectedRevision: number,
  ): Promise<State | null>;
  openAttachment(
    runId: string,
    issueId: string,
    attachmentId: string,
  ): Promise<void>;
  exportRun(runId: Run["id"]): Promise<string | null>;
}
export type Reply<T> = { ok: true; value: T } | { ok: false; error: string };
declare global {
  interface Window {
    qa: DesktopBridge;
  }
}
