import type {
  CaseDefinition,
  CaseTargets,
  ExecutionGroup,
  ParameterSchema,
} from "@qa/automation-contracts";
import type { BuildDraft } from "./buildDraft.js";
import { fieldIssue, selectionIssues } from "./buildPlan.js";
import {
  caseTargetRows,
  currentCatalog,
  targetFingerprint,
  type TargetCaseDraft,
} from "./targetDrafts.js";

export type CombinationContext = {
  descriptor: CaseTargets;
  slot: string;
  platform: string;
  // Absent when importing a group into this version.
  sourceId?: string;
};

export function catalogIssue(
  bucket: TargetCaseDraft | undefined,
  fingerprint: string,
) {
  if (bucket?.replacement) return "请确认新目录";
  if (bucket?.attempt?.dispatchHold) return "请先确认取例现场";
  if (!bucket?.definitions.length) return "请先获取用例";
  try {
    currentCatalog(bucket, fingerprint, "Creator");
  } catch {
    return "目录未就绪或工程已变化，请重新获取用例";
  }
}

function platformSlots(
  draft: BuildDraft,
  { descriptor, platform }: CombinationContext,
) {
  return caseTargetRows(draft.target, descriptor).map((target) => {
    const id = String(target[descriptor.itemIdKey]);
    const choice = draft.choices?.[id];
    const bucket = draft.targetDrafts?.find((b) => b.targetItemId === id);
    const label = [
      target.version || "版本待选择",
      target.projectPath || "工程待选择",
    ].join(" · ");
    function resolve() {
      if (choice?.source !== "config") return "请先切换至配置用例";
      const issue = catalogIssue(
        bucket,
        targetFingerprint(target, draft.collection.pluginId),
      );
      if (issue || !bucket) return issue ?? "请先获取用例";
      const matches = bucket.definitions.filter(
        (d) => d.groupScopes?.length === 1 && d.groupScopes[0].id === platform,
      );
      if (matches.length !== 1)
        return matches.length ? "平台定义不唯一" : "当前目录未提供此平台";
      return matches[0];
    }
    const definition = resolve();
    const groups = (draft.collection.groups ?? []).filter(
      (g) =>
        g.targetItemId === id &&
        (g.scopeId === platform ||
          (!g.scopeId &&
            typeof definition !== "string" &&
            g.members.some((m) => m.caseId === definition.id))),
    );
    return { id, label, definition, groups, checked: !!choice?.checked };
  });
}

// Only transfer editable scalar fields. Never copy a target, session, material,
// credential, field default or the source definition's revision.
function protectedField(key: string, schema?: ParameterSchema) {
  return (
    /password|secret|token|certificate|keyStore|credential|privateKey|xxtea|signing|session|(?:^|[.])(?:sdk|ndk|project|creator|dashboard|build|agcServiceConfig|serviceConfig)Path$|^(__proto__|constructor|prototype)$/i.test(
      key,
    ) ||
    !!schema?.["x-reference"] ||
    ["file", "directory", "password"].includes(schema?.format ?? "")
  );
}

function values(group: ExecutionGroup, def: CaseDefinition) {
  const fields = new Map<string, unknown>();
  for (const member of group.members) {
    if (member.caseId !== def.id || member.caseRevision !== def.revision)
      return "组合与当前目录不匹配，请重新核对";
    for (const [key, value] of Object.entries(member.parameters)) {
      if (fields.has(key) && !Object.is(fields.get(key), value))
        return "组合内存在冲突字段，请先调整";
      fields.set(key, value);
    }
  }
  return fields;
}

function compare(
  source: ExecutionGroup,
  from: CaseDefinition,
  to: CaseDefinition,
  target?: ExecutionGroup,
) {
  const incoming = values(source, from);
  const existing = target ? values(target, to) : new Map<string, unknown>();
  if (typeof incoming === "string") return incoming;
  if (typeof existing === "string") return existing;
  if (!incoming.size) return "来源组合尚未配置";
  if (incoming.get("useCurrentConfiguration") === true && incoming.size > 1)
    return "来源同时指定了工程配置和字段，请先调整";
  const modeChange =
    existing.size > 0 &&
    (incoming.get("useCurrentConfiguration") === true) !==
      (existing.get("useCurrentConfiguration") === true);
  const fields = [...new Set([...incoming.keys(), ...existing.keys()])].map(
    (key) => {
      const a = from.parameters.properties?.[key];
      const b = to.parameters.properties?.[key];
      const value = incoming.get(key);
      const before = existing.get(key);
      const keep = !incoming.has(key);
      const hidden = protectedField(key, a) || protectedField(key, b);
      const issue = hidden
        ? "受保护或与环境绑定"
        : keep
          ? undefined
          : !a || !b
            ? "目录未提供此字段"
            : !["string", "number", "integer", "boolean"].includes(b.type ?? "")
              ? "需单独配置"
              : (fieldIssue(a, value) ?? fieldIssue(b, value));
      return {
        key,
        title: b?.title || a?.title || key,
        issue,
        keep,
        conflict: existing.has(key) && !keep && !Object.is(value, before),
        before: hidden || !b ? undefined : before,
        value: issue ? undefined : value,
      };
    },
  );
  const blocked =
    modeChange && fields.some((f) => f.issue)
      ? "取值方式不同且有不可迁移的字段，请在目标版本单独调整"
      : undefined;
  return { fields, modeChange, blocked };
}

export function combinationOptions(
  draft: BuildDraft,
  context: CombinationContext,
) {
  const slots = platformSlots(draft, context);
  const current = slots.find((s) => s.id === context.slot);
  const outgoing = context.sourceId;
  const source = current?.groups.find((g) => g.groupId === outgoing);
  return slots
    .filter((s) => s !== current)
    .flatMap((other) => {
      const { id, label, checked } = other;
      const unavailable = (reason: string) => ({
        id,
        label,
        checked,
        reason,
        options: [],
      });
      if (!current || (outgoing && !source))
        return unavailable("当前组合已变化");
      if (typeof current.definition === "string")
        return unavailable("当前版本 · " + current.definition);
      const here = current.definition;
      if (typeof other.definition === "string")
        return unavailable(other.definition);
      const there = other.definition;
      if (!other.groups.length)
        return unavailable(
          outgoing ? "暂无目标组合，请先在该版本选用" : "暂无同平台组合",
        );
      return {
        id,
        label,
        checked,
        reason: "",
        options: other.groups.map((group, index) => ({
          groupId: group.groupId,
          title: index + 1 + " · " + group.title,
          excluded: draft.excluded?.includes(group.groupId),
          diff: source
            ? compare(source, here, there, group)
            : compare(group, there, here),
        })),
      };
    });
}

export type CombinationEdit = {
  slot: string;
  groupId: string;
  overwrite: string[];
};

// Re-resolve every selection by identity. Commit all edits together or none.
export function applyCombinations(
  draft: BuildDraft,
  context: CombinationContext,
  edits: CombinationEdit[],
) {
  if (
    !edits.length ||
    (!context.sourceId && edits.length !== 1) ||
    new Set(edits.map((e) => e.slot)).size !== edits.length
  )
    throw new Error("请明确选择版本和组合");
  const slots = platformSlots(draft, context);
  const current = slots.find((s) => s.id === context.slot);
  let groups = [...(draft.collection.groups ?? [])];
  let created: string | undefined;
  for (const edit of edits) {
    const other = slots.find((s) => s.id === edit.slot && s !== current);
    const from = context.sourceId ? current : other;
    const to = context.sourceId ? other : current;
    const source = from?.groups.find(
      (g) => g.groupId === (context.sourceId ?? edit.groupId),
    );
    const target = context.sourceId
      ? to?.groups.find((g) => g.groupId === edit.groupId)
      : undefined;
    if (
      !from ||
      !to ||
      !source ||
      (context.sourceId && !target) ||
      typeof from.definition === "string" ||
      typeof to.definition === "string"
    )
      throw new Error("版本或组合已变化，请重新选择");
    const diff = compare(source, from.definition, to.definition, target);
    if (typeof diff === "string") throw new Error(diff);
    if (diff.blocked) throw new Error(diff.blocked);
    const params = new Map<string, unknown>();
    for (const f of diff.fields) {
      if (f.keep || f.issue || (f.conflict && !edit.overwrite.includes(f.key)))
        continue;
      params.set(f.key, f.value);
    }
    if (!params.size) throw new Error("没有可应用的字段，请检查差异");
    const id = target?.groupId ?? crypto.randomUUID();
    const def = to.definition;
    const members =
      !diff.modeChange && target?.members.length
        ? structuredClone(target.members)
        : [
            {
              instanceId: target?.members[0]?.instanceId ?? crypto.randomUUID(),
              caseId: def.id,
              caseRevision: def.revision,
              parameters: {} as Record<string, unknown>,
            },
          ];
    for (const [key, value] of params) {
      const owners = members.filter((m) => Object.hasOwn(m.parameters, key));
      for (const m of owners.length ? owners : [members[0]])
        m.parameters[key] = value;
    }
    // Validate the merged values together, including unmodified target fields.
    // The Creator executor checks this pair again during preview.
    const merged = Object.fromEntries(
      members.flatMap((m) => Object.entries(m.parameters)),
    );
    if (
      (merged.compression === "zip" && merged.remote === false) ||
      (merged.compression === "subpackage" && merged.remote === true)
    )
      throw new Error(
        to.label + " · 压缩方式与主包远程设置冲突，请一起调整这两个字段。",
      );
    const group: ExecutionGroup = {
      groupId: id,
      targetItemId: to.id,
      scopeId: context.platform,
      title: target?.title ?? source.title,
      members,
    };
    const [issue] = selectionIssues(
      { ...draft.collection, groups: [group] },
      [def],
      to.id,
    );
    if (issue)
      throw new Error(
        to.label + " · " + (issue.fieldId ?? "") + " " + issue.reason,
      );
    if (target)
      groups = groups.map((g) => (g === target ? { ...g, members } : g));
    else {
      created = id;
      groups.push(group);
    }
  }
  return {
    draft: { ...draft, collection: { ...draft.collection, groups } },
    created,
  };
}
