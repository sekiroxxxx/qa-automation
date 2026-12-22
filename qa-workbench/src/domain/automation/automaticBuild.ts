import type { AutomationTask } from "@qa/automation-contracts";
import { z } from "zod";
import { targetFingerprint } from "./targetDrafts.js";

const template = z.enum(["hello-world", "gi"]);
const materialSchema = z.object({
  agcServiceConfigPath: z.string().trim().optional(),
  replaceAgcServiceConfig: z.boolean().optional(),
});
export type AgcMaterial = z.infer<typeof materialSchema>;
export const creatorSettingsSchema = z.object({
  projectRoot: z.string(),
  defaultTemplate: template,
  previewScope: z
    .enum(["all-platforms", "selected-groups", "stable"])
    .optional(),
  retry: z.boolean().optional(),
  ...materialSchema.shape,
});
export type CreatorSettings = z.infer<typeof creatorSettingsSchema>;
export const defaultCreatorSettings: CreatorSettings = {
  projectRoot: "",
  defaultTemplate: "hello-world",
};
const dashboardVersion = z.object({
  launchMode: z.literal("dashboard"),
  dashboardPath: z.string().min(1),
  creatorPath: z.string().min(1),
  version: z.string().min(1),
  versionItemId: z.string().min(1),
});
export const automaticVersionSchema = dashboardVersion.extend({
  template: template.optional(),
  retainAfterBuild: z.boolean().optional(),
  projectPath: z.string().min(1).optional(),
  creationReceiptId: z.string().min(1).optional(),
  ...materialSchema.shape,
});
export type AutomaticBuildVersion = z.infer<typeof automaticVersionSchema>;
export type AutomaticBuildTemplate = z.infer<typeof template>;
type Target = Record<string, unknown>;
type Draft = { target: Target; creatorSettings?: CreatorSettings };

export function automaticVersions(rows: Target[]) {
  return z.array(automaticVersionSchema).safeParse(rows).data;
}

function filePath(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

export function effectiveAgcMaterial(defaults: AgcMaterial, row: AgcMaterial) {
  const override = filePath(row.agcServiceConfigPath);
  const path = override || filePath(defaults.agcServiceConfigPath);
  const source = !path ? "none" : override ? "override" : "default";
  const replace =
    !!path &&
    (row.replaceAgcServiceConfig === true ||
      (row.replaceAgcServiceConfig === undefined &&
        !override &&
        defaults.replaceAgcServiceConfig === true));
  return { path, source, replace } as const;
}

// Missing means inherit. An explicit false must survive serialization even
// when an item uses the round's file.
function materialValues(value: AgcMaterial, inheritedPath = ""): AgcMaterial {
  const path = filePath(value.agcServiceConfigPath);
  const replace = value.replaceAgcServiceConfig;
  return {
    ...(path && { agcServiceConfigPath: path }),
    ...(typeof replace === "boolean" &&
      (!replace || path || inheritedPath) && {
        replaceAgcServiceConfig: replace,
      }),
  };
}

export function automaticBuildTarget(
  settings: CreatorSettings,
  rows: AutomaticBuildVersion[],
) {
  const defaults = materialValues(settings);
  return {
    buildMode: "automatic" as const,
    defaultTemplate: settings.defaultTemplate,
    ...(rows.some((row) => !row.projectPath) && {
      projectRoot: settings.projectRoot.trim(),
    }),
    ...defaults,
    versionItems: rows.map((row) => {
      const { agcServiceConfigPath, replaceAgcServiceConfig, ...identity } =
        automaticVersionSchema.parse(row);
      return {
        ...identity,
        ...materialValues(
          { agcServiceConfigPath, replaceAgcServiceConfig },
          defaults.agcServiceConfigPath,
        ),
      };
    }),
  };
}

export function automaticPreviewMatches(previewTarget: Target, draft: Draft) {
  const settings = draft.creatorSettings ?? defaultCreatorSettings;
  if (
    (settings.previewScope ?? "all-platforms") !== "all-platforms" ||
    !Array.isArray(draft.target.versionItems)
  )
    return false;
  const rows = automaticVersions(draft.target.versionItems);
  // Compare the submitted fields, including material inputs that do not
  // participate in the Builder catalog fingerprint.
  return (
    !!rows?.length &&
    targetFingerprint(previewTarget) ===
      targetFingerprint(automaticBuildTarget(settings, rows))
  );
}

function withoutApproval<T extends AgcMaterial>(value: T): T {
  if (value.replaceAgcServiceConfig !== true) return value;
  const next = { ...value };
  delete next.replaceAgcServiceConfig;
  return next;
}

export function freshMaterialTarget(target: Target): Target {
  const result = { ...target };
  if (result.replaceAgcServiceConfig === true)
    delete result.replaceAgcServiceConfig;
  if (Array.isArray(result.versionItems)) {
    result.versionItems = result.versionItems.map((row) =>
      row && typeof row === "object" ? freshMaterialTarget(row) : row,
    );
  }
  return result;
}

export function clearAgcApprovals<T extends Draft>(draft: T): T {
  return {
    ...draft,
    target: freshMaterialTarget(draft.target),
    ...(draft.creatorSettings && {
      creatorSettings: withoutApproval(draft.creatorSettings),
    }),
  };
}

function withRows<T extends Draft>(
  draft: T,
  update: (row: Target) => Target,
): T {
  if (!Array.isArray(draft.target.versionItems)) return draft;
  return {
    ...draft,
    target: {
      ...draft.target,
      versionItems: draft.target.versionItems.map(update),
    },
  };
}

/** Apply a deliberate change from the material dialog, including a return to inheritance. */
export function setAgcMaterial<T extends Draft>(
  draft: T,
  targetItemId: string | undefined,
  material: AgcMaterial,
): T {
  const settings = draft.creatorSettings ?? defaultCreatorSettings;
  if (targetItemId !== undefined) {
    return withRows(draft, (row) => {
      if (row.versionItemId !== targetItemId) return row;
      const { agcServiceConfigPath, replaceAgcServiceConfig, ...rest } = row;
      return {
        ...rest,
        ...materialValues(material, settings.agcServiceConfigPath),
      };
    });
  }
  const { agcServiceConfigPath, replaceAgcServiceConfig, ...rest } = settings;
  const next = {
    ...draft,
    creatorSettings: { ...rest, ...materialValues(material) },
  };
  if (
    filePath(agcServiceConfigPath) === filePath(material.agcServiceConfigPath)
  )
    return next;
  return withRows(next, (row) =>
    filePath(row.agcServiceConfigPath) ? row : freshMaterialTarget(row),
  );
}

// Explicit row/single selections are applied after the dialog reset the old
// permission. Generic retargeting must never strip the newly checked grant.
export function setTargetMaterial<T extends Draft>(
  draft: T,
  itemId: string | undefined,
  material: AgcMaterial,
): T {
  if (itemId !== undefined) return setAgcMaterial(draft, itemId, material);
  const { agcServiceConfigPath, replaceAgcServiceConfig, ...target } =
    draft.target;
  return { ...draft, target: { ...target, ...materialValues(material) } };
}

export function projectIdentity(row: Target, settings: CreatorSettings) {
  return JSON.stringify([
    row.launchMode,
    row.launchMode === "dashboard" ? row.dashboardPath : undefined,
    row.creatorPath,
    row.version,
    row.projectPath
      ? [row.projectPath, row.creationReceiptId]
      : [settings.projectRoot.trim(), row.template ?? settings.defaultTemplate],
  ]);
}

/** Reordering preserves permission. A new project must not silently acquire an existing grant. */
export function updateAutomaticMaterials<T extends Draft>(
  previous: T,
  next: T,
): T {
  const before = previous.creatorSettings ?? defaultCreatorSettings;
  const after = next.creatorSettings ?? defaultCreatorSettings;
  const changedDefault =
    filePath(before.agcServiceConfigPath) !==
    filePath(after.agcServiceConfigPath);
  const settings = changedDefault ? withoutApproval(after) : after;
  const oldRows = new Map<string, Target>();
  if (Array.isArray(previous.target.versionItems)) {
    for (const row of previous.target.versionItems)
      oldRows.set(row.versionItemId, row);
  }
  return withRows(
    settings === after ? next : { ...next, creatorSettings: settings },
    (row) => {
      const old = oldRows.get(String(row.versionItemId));
      const newProject =
        !old || projectIdentity(old, before) !== projectIdentity(row, settings);
      const override = filePath(row.agcServiceConfigPath);
      const newFile =
        override !== filePath(old?.agcServiceConfigPath) ||
        (!override && changedDefault);
      if (!newProject && !newFile) return row;
      const cleaned = freshMaterialTarget(row);
      if (newProject) delete cleaned.retainAfterBuild;
      if (settings.replaceAgcServiceConfig && !override)
        return { ...cleaned, replaceAgcServiceConfig: false };
      return cleaned;
    },
  );
}

const retrySchema = dashboardVersion.extend({
  projectPath: z.string().min(1),
  creationReceiptId: z.string().min(1),
  ...materialSchema.shape,
});
export type AutomaticBuildRetry = z.infer<typeof retrySchema>;

export function automaticRetryVersion(
  task: AutomationTask,
  row: { id: string; target: Target; actual?: Target },
): AutomaticBuildRetry | undefined {
  if (
    task.lifecycle !== "finished" ||
    task.outcome === "unknown" ||
    task.actualTarget?.dispatchHold ||
    row.target.versionItemId !== row.id ||
    (row.actual?.versionItemId !== undefined &&
      row.actual.versionItemId !== row.id) ||
    (row.actual?.status !== "blocked" && row.actual?.status !== "stopped") ||
    row.actual.verified === true ||
    row.actual.cleanupState === "unconfirmed" ||
    row.actual.processState === "running" ||
    row.actual.processState === "unknown" ||
    task.discoveries?.find((item) => item.targetItemId === row.id)?.status !==
      "pending"
  )
    return undefined;
  // A retry owns a new single-item draft. Resolve its path from the archived
  // request, even if the original round's default has since been changed.
  const path =
    filePath(row.target.agcServiceConfigPath) ||
    filePath(task.requestedTarget.agcServiceConfigPath);
  return retrySchema.safeParse({
    ...freshMaterialTarget(row.target),
    versionItemId: row.id,
    projectPath: row.actual.projectPath,
    creationReceiptId: row.actual.creationReceiptId,
    ...(path && { agcServiceConfigPath: path }),
  }).data;
}
