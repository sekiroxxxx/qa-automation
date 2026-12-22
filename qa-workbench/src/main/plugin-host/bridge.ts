import { z } from "zod";
import { taskRefSchema } from "@qa/automation-contracts";
import type { PluginHost } from "./index.js";
import type { DesktopBridge } from "../../shared/bridge.js";

// Both Electron IPC and the authenticated development service call these
// handlers. Always resolve the current host, never capture a replaced instance.
export function automationHandlers(getHost: () => PluginHost) {
  const id = z.string().min(1).max(300);
  return {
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
  } satisfies Required<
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
