import {
  type AutomationRecord,
  type CaseTargets,
  type Collection,
  type TargetDefinitions,
  type AutomationTask,
  reusableDiscoverySchema,
} from "@qa/automation-contracts";
import {
  automaticVersions,
  creatorSettingsSchema,
  defaultCreatorSettings,
  freshMaterialTarget,
} from "./automaticBuild.js";
import type { BuildDraft } from "./buildDraft.js";
import {
  selectedDefinitions,
  sourceRows,
  type CaseSource,
} from "./stableCases.js";
import { recordedSources } from "./versionChoices.js";
import type { TaskOrigin } from "../../shared/automationHost.js";
import { targetFingerprint } from "./targetDrafts.js";

export const creatorRetryPrefix = "creator-retry-";

function emptyReplay(collection: Collection): Collection {
  return {
    ...collection,
    id: creatorRetryPrefix + crypto.randomUUID(),
    cases: [],
  };
}

// The caller chooses intent explicitly. An empty failure set must never widen a request.
export function replayGroups(
  source: CaseSource,
  intent: "failed" | "round",
): BuildDraft {
  if (source.target.buildMode === "automatic")
    throw new Error("全部平台仅支持按原规则整轮重跑。");
  const descriptor = source.descriptor;
  const multi =
    descriptor && Array.isArray(source.target[descriptor.itemsKey])
      ? descriptor
      : undefined;
  if (!multi && Array.isArray(source.target.versionItems))
    throw new Error("原报告缺少版本项归属。");
  const collection = emptyReplay(source.collection);
  const groups: NonNullable<Collection["groups"]> = [];
  const result: BuildDraft = {
    collection,
    target: {},
    creatorSettings: {
      ...defaultCreatorSettings,
      previewScope: "selected-groups",
      retry: true,
    },
  };
  const failed = new Set(source.failed);
  const rows: BuildDraft["target"][] = [];
  const origins: NonNullable<BuildDraft["origins"]> = {};
  for (const row of sourceRows(source)) {
    const chosen = row.groups.filter(
      (g) => intent === "round" || failed.has(g.groupId),
    );
    if (!chosen.length) {
      if (intent === "round") throw new Error("原报告缺少该版本的组合。");
      continue;
    }
    const {
      agcServiceConfigPath,
      replaceAgcServiceConfig,
      materialsPath,
      retainAfterBuild,
      ...target
    } = row.target;
    const definitions = selectedDefinitions(
      { ...collection, groups: chosen },
      row.definitions,
    );
    const stable = source.sources?.[row.id ?? "single"];
    const targetItemId = multi ? crypto.randomUUID() : undefined;
    if (multi && targetItemId) {
      target[multi.itemIdKey] = targetItemId;
      rows.push(target);
      if (!stable)
        (result.targetDrafts ??= []).push({
          targetItemId,
          definitions,
          preparedFingerprint: targetFingerprint(target, collection.pluginId),
        });
    } else {
      result.target = target;
      result.definitions = stable ? [] : definitions;
      if (descriptor) {
        const id = crypto.randomUUID();
        result.singleItem = {
          targetItemId: id,
          preparedFingerprint: targetFingerprint(
            { ...target, platformIds: [], [descriptor.itemIdKey]: id },
            collection.pluginId,
          ),
        };
      }
    }
    const replayed: NonNullable<Collection["groups"]> = [];
    for (const group of chosen) {
      if (!group.members.length) throw new Error("原报告没有可复跑的成员。");
      const { targetItemId: oldId, ...rest } = group;
      replayed.push({
        ...rest,
        ...(targetItemId && { targetItemId }),
        groupId: crypto.randomUUID(),
        members: group.members.map((member) => {
          const instanceId = crypto.randomUUID();
          origins[instanceId] = {
            label: source.source,
            parameters: member.parameters,
          };
          return { ...structuredClone(member), instanceId };
        }),
      });
    }
    // The archived subset is the complete replay baseline, even when the
    // original library entry was subsequently revised or removed.
    if (source.sources) {
      const slot = targetItemId ?? "single";
      (result.choices ??= {})[slot] = stable
        ? {
            checked: true,
            source: "stable",
            binding: {
              replaySource: stable,
              changes: {},
              snapshot: {
                collection: {
                  ...collection,
                  id: crypto.randomUUID(),
                  title: stable.title ?? source.collection.title,
                  groups: replayed.map(({ targetItemId, ...g }) => g),
                },
                definitions,
                pluginName: "Creator",
                target: {},
                stable: {
                  familyId: stable.familyId,
                  revision: stable.revision,
                  parentRevision: stable.parentRevision,
                  source: source.source,
                },
              },
            },
          }
        : { checked: true, source: "config" };
    }
    if (!stable) groups.push(...replayed);
  }
  const expected =
    intent === "failed"
      ? failed.size
      : (source.collection.groups?.length ?? source.collection.cases.length);
  const count =
    groups.length +
    Object.values(result.choices ?? {}).reduce(
      (n, c) => n + (c.binding?.snapshot.collection.groups?.length ?? 0),
      0,
    );
  if (!count || count !== expected)
    throw new Error("原报告缺少对应的执行组合，未扩大复跑范围。");
  if (multi) {
    result.target = { [multi.itemsKey]: rows };
    result.caseTargets = multi;
  }
  result.origins = origins;
  collection.groups = groups;
  return result;
}

// Use the frozen request, never the actual paths of the last template builds.
export function replayRound(
  record: AutomationRecord,
  descriptor?: CaseTargets,
  origin?: TaskOrigin,
): BuildDraft {
  const { request, task, preview } = record;
  if (
    request.requestId !== task.requestId ||
    preview.requestId !== request.requestId ||
    request.collection.id !== task.collectionId ||
    request.collection.pluginId !== task.pluginId ||
    request.chainId !== task.chainId ||
    task.lifecycle !== "finished" ||
    task.outcome === "unknown" ||
    task.actualTarget?.dispatchHold
  )
    throw new Error("请先核实原任务、执行范围及终态。");
  if (request.target.buildMode !== "automatic")
    return replayGroups(
      {
        ...request,
        sources: origin && recordedSources(origin, !!request.targetDefinitions),
        descriptor: task.caseTargets ?? descriptor,
        definitions: request.definitions ?? record.cases,
        source: "原任务 " + task.id,
      },
      "round",
    );
  const input = request.target;
  const versions =
    Array.isArray(input.versionItems) && automaticVersions(input.versionItems);
  const planned = preview.automaticPlan?.targets;
  if (
    !descriptor ||
    !versions ||
    !versions.length ||
    versions.length !== planned?.length
  )
    throw new Error("原报告缺少完整的工程来源。");
  const settings = creatorSettingsSchema.parse({
    ...defaultCreatorSettings,
    ...input,
    previewScope: "all-platforms",
    retry: true,
  });
  delete settings.replaceAgcServiceConfig;
  const rows = versions.map((row, i) => {
    const entry = planned[i];
    const project = entry.project;
    if (
      row.versionItemId !== entry.targetItemId ||
      (project.source === "existing"
        ? !row.projectPath ||
          row.projectPath !== project.projectPath ||
          row.template !== undefined
        : row.projectPath !== undefined ||
          row.creationReceiptId !== undefined ||
          !settings.projectRoot.trim() ||
          (row.template ?? settings.defaultTemplate) !== project.template)
    )
      throw new Error("原工程与已确认的建项来源不一致。");
    const { retainAfterBuild, ...fresh } = freshMaterialTarget(row);
    return {
      ...fresh,
      [descriptor.itemIdKey]: crypto.randomUUID(),
      platformIds: [],
    };
  });
  const collection = emptyReplay(request.collection);
  delete collection.groups;
  return {
    collection,
    caseTargets: descriptor,
    creatorSettings: settings,
    target: {
      [descriptor.itemsKey]: rows,
      launchMode: "dashboard",
      dashboardPath: versions[0].dashboardPath,
    },
  };
}

// Only declarations verified against the original discovery checkpoint are
// eligible. The caller supplies the host's archive verdict, not a local catalog.
export function discoverySource(
  task: AutomationTask,
  source: CaseSource,
  verified: boolean,
): CaseSource | undefined {
  if (!verified || !task.discoveries?.length || !task.caseTargets) return;
  const groups: NonNullable<Collection["groups"]> = [];
  const targetDefinitions: TargetDefinitions[] = [];
  for (const row of task.discoveries) {
    const parsed = reusableDiscoverySchema.safeParse({
      ...row,
      taskId: task.id,
      requestId: task.requestId,
    });
    if (!parsed.success) continue;
    const defs = new Map<string, TargetDefinitions["definitions"][number]>();
    for (const platform of parsed.data.platforms)
      for (const group of platform.groups) {
        const members = group.expectedItems.map((m) => {
          const { definition, caseRevision } = m.reuse!;
          defs.set(definition.id, definition);
          return {
            instanceId: m.instanceId,
            caseId: m.caseId,
            caseRevision,
            parameters: { useCurrentConfiguration: true },
          };
        });
        groups.push({
          groupId: group.groupId,
          title: group.title,
          targetItemId: row.targetItemId,
          scopeId: platform.platformId,
          members,
        });
      }
    targetDefinitions.push({
      targetItemId: row.targetItemId,
      definitions: [...defs.values()],
    });
  }
  if (!groups.length) return;
  return {
    ...source,
    collection: { ...source.collection, groups },
    source: "全平台报告 · 沿用工程配置",
    targetDefinitions,
    definitions: undefined,
  };
}
