import { z } from "zod";
import { taskRefSchema } from "@qa/automation-contracts";
import type { PluginHost } from "./index.js";
import type { DesktopBridge } from "../../shared/bridge.js";
import type { SuiteBridge } from "../../shared/suite.js";

// Both Electron IPC and the authenticated development service call these
// handlers. Always resolve the current host, never capture a replaced instance.
export function automationHandlers(getHost: () => PluginHost) {
  const id = z.string().min(1).max(300);
  return {
    previewSuite: input => getHost().suites.preview(input),
    startSuite: confirmation => getHost().suites.start(confirmation),
    listSuiteRuns: () => getHost().suites.list(),
    listSuiteHistory: () => getHost().suites.history(),
    suiteDetail: runId => getHost().suites.detail(runId),
    stopSuite: (runId, hostId) => getHost().suites.stop(runId, hostId),
    prepareCases: (plugin, request, context) =>
      getHost().prepareCases(id.parse(plugin), request, context),
    setupAction: (plugin, request, control) =>
      getHost().setupAction(id.parse(plugin), request, control),
    previewTask: (plugin, request, context) =>
      getHost().preview(id.parse(plugin), request, context),
    invalidateDraft: (plugin, scope) =>
      getHost().invalidateDraft(id.parse(plugin), scope),
    startTask: (plugin, preview, confirmation) =>
      getHost().start(id.parse(plugin), id.parse(preview), confirmation),
    resolveStart: (ref) => getHost().resolveStart(ref),
    confirmedStart: (ref) => getHost().confirmedStart(ref),
    listPendingStarts: () => getHost().listPendingStarts(),
    taskAction: (ref, input, control) =>
      getHost().taskAction(taskRefSchema.parse(ref), input, control),
    taskDetail: (ref) => getHost().detail(taskRefSchema.parse(ref)),
    stopTask: (ref, control) =>
      getHost().stop(taskRefSchema.parse(ref), control),
  } satisfies SuiteBridge & Required<
    Pick<
      DesktopBridge,
      | "prepareCases"
      | "setupAction"
      | "previewTask"
      | "invalidateDraft"
      | "startTask"
      | "resolveStart"
      | "confirmedStart"
      | "listPendingStarts"
      | "taskAction"
      | "taskDetail"
      | "stopTask"
    >
  >;
}
