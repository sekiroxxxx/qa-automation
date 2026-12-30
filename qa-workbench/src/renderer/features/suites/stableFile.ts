import { z } from "zod";
import { collectionMembers } from "@qa/automation-contracts";
import type { StableCase } from "../../../domain/automation/stableCases";
import {
  portableSuite,
  suiteAdapterFor,
  suiteCapabilityProblem,
} from "../../../domain/automation/suite";
import { newDraft, stableSnapshot, uid, type Business } from "./model";

// Keep the nested JSON intact until portableSuite has checked the raw fields.
// Neither a suite step nor a saved library record is a portable single case.
const fileSchema = z.strictObject({
  kind: z.literal("pink-stable-case"),
  schemaVersion: z.literal(1),
  collection: z.unknown(),
  options: z.unknown().optional(),
  materialIds: z.unknown().optional(),
});

// The build form describes literal field values. The executor also accepts
// portable references and resolves their meaning during preview.
const buildReference = z.strictObject({
  value: z.union([
    z.strictObject({ $material: z.string().min(1) }),
    z.strictObject({ $scene: z.string().min(1) }),
  ]),
});

function readCase(raw: unknown, business: Business) {
  const parsed = fileSchema.safeParse(raw);
  if (!parsed.success)
    throw Error("请选择从 PinK 稳定用例库导出的单条用例文件。");
  const { collection, options, materialIds } = parsed.data;
  const [step] = portableSuite({
    ...newDraft().suite,
    steps: [{ stepId: uid(), collection, options, materialIds }],
  }).steps;
  const { plugin, chain } = business;
  const c = step.collection;
  const adapter = suiteAdapterFor(c.pluginId, c.chainId);
  if (!adapter || plugin.id !== c.pluginId || chain.id !== c.chainId)
    throw Error("请在对应业务的稳定用例库中导入。");
  const issue = suiteCapabilityProblem(adapter, plugin, step);
  if (issue) throw Error(issue);
  if (!c.title.trim() || c.groups?.some((g) => g.targetItemId || g.scopeId))
    throw Error("请核对用例名称和当前业务的组合范围。");
  const platforms = step.options?.platforms as string[] | undefined;
  const supported = chain.targetSchema.properties?.platforms?.items?.enum;
  if (
    platforms &&
    (new Set(platforms).size !== platforms.length ||
      platforms.some((p) => !supported?.includes(p)))
  )
    throw Error("请核对当前执行器支持的平台，不能重复选择。");
  // Only the installed catalog supplies schemas, never the imported file.
  for (const item of collectionMembers(c)) {
    const def = chain.cases.find(
      (d) => d.id === item.caseId && d.revision === item.caseRevision,
    );
    if (!def) throw Error("缺少用例或修订不对应 · " + item.caseId);
    if (
      def.platforms &&
      platforms &&
      !platforms.some((p) => def.platforms?.includes(p))
    )
      throw Error(def.title + " 不适用于所选平台。");
    const schema = z.fromJSONSchema(
      def.parameters as Parameters<typeof z.fromJSONSchema>[0],
    );
    if (
      !schema.safeParse(item.parameters).success &&
      !(
        adapter.kind === "build" &&
        buildReference.safeParse(item.parameters).success
      )
    )
      throw Error(def.title + " 的参数与当前用例定义不符。");
  }
  if (c.revision !== chain.revision)
    throw Error("用例与已安装链路修订不一致。");
  return step;
}

export function exportStable(entry: StableCase, b: Business) {
  const { collection, options, materialIds } = readCase(
    {
      kind: "pink-stable-case",
      schemaVersion: 1,
      collection: entry.collection,
      options: entry.target.options,
      materialIds: entry.target.materialIds,
    },
    b,
  );
  return {
    kind: "pink-stable-case",
    schemaVersion: 1,
    collection,
    options,
    materialIds,
  };
}

export function importStable(raw: unknown, b: Business, scoped: StableCase[]) {
  const step = readCase(raw, b);
  const c = step.collection;
  const names = new Set(scoped.map((s) => s.collection.title));
  let title = c.title.trim();
  for (let n = 1; names.has(title); n++)
    title = c.title.trim() + " · 导入 " + n;
  for (const group of c.groups ?? []) group.groupId = uid();
  for (const member of collectionMembers(c)) member.instanceId = uid();
  const entry = stableSnapshot(step, b, title);
  entry.stable.source = "PinK 单条导入";
  return entry;
}
