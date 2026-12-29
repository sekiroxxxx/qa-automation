import { lstat, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  caseTargetIds,
  collectionMembers,
  parseStartResolution,
  previewSchema,
  requestSchema,
  startRefSchema,
  startResolutionSchema,
  recordSchema,
  type AutomationRecord,
  type CaseTargets,
  type StartRef,
  type StartResolution,
  type TaskPreview,
  type TaskRef,
  type TaskRequest,
} from "@qa/automation-contracts";
import {
  previewContextSchema,
  taskOriginSchema,
  pluginSourceSchema,
  type PluginSource,
  type ConfirmedStart,
  type PreviewContext,
  type TaskOrigin,
} from "../../shared/automationHost.js";
import {
  atomicWrite,
  hash,
  json,
  publishImmutable,
  readJson,
  Serial,
} from "../files.js";
import { expectedExecutions } from "./result-accounting.js";
import { samePath } from "../../shared/platformPaths.js";

const snapshotSchema = z.object({
  request: requestSchema,
  preview: previewSchema,
  context: previewContextSchema.optional(),
});
const entrySchema = z.object({
  ref: startRefSchema,
  pluginVersion: z.string(),
  output: z.string(),
  entry: z.string(),
  pluginSource: pluginSourceSchema.optional(),
  explicitReport: z.boolean(),
  requestDigest: z.string(),
  previewDigest: z.string(),
  contextDigest: z.string(),
  snapshot: snapshotSchema.optional(),
  resolution: startResolutionSchema,
});
type Entry = z.infer<typeof entrySchema>;
export type StartSnapshot = z.infer<typeof snapshotSchema>;
export class IntentWriteError extends Error {}
export const unknownStart = (
  ref: StartRef,
  reason: string,
): StartResolution => ({
  ...startRefSchema.parse(ref),
  status: "unknown",
  reason,
});
export function startRef(p: TaskPreview): StartRef {
  return {
    pluginId: p.pluginId,
    chainId: p.chainId,
    requestId: p.requestId,
    previewId: p.id,
  };
}
export function digest(input: unknown) {
  return hash(
    JSON.stringify(input, (_, value) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((key) => [key, value[key]]),
          )
        : value,
    ),
  );
}

export function checkOrigin(
  request: TaskRequest,
  context?: PreviewContext,
  targets?: CaseTargets,
) {
  const origin = context?.origin;
  if (!origin) return;
  const ids =
    targets && Object.hasOwn(request.target, targets.itemsKey)
      ? caseTargetIds(request.target, targets)
      : undefined;
  const mapped = origin.targets?.map((t) => t.targetItemId);
  if (
    mapped &&
    (ids
      ? !isDeepStrictEqual(mapped, ids)
      : mapped.length > 1 ||
        (request.target.versionItemId !== undefined &&
          request.target.versionItemId !== mapped[0]))
  )
    throw new Error("来源目标与预览顺序不一致");
  const members = origin.members;
  if (!members) return;
  if (
    new Set(members.map((m) => m.instanceId)).size !== members.length ||
    members.length !== collectionMembers(request.collection).length
  )
    throw new Error("来源成员重复或不完整");
  const groups = new Map(
    request.collection.groups?.flatMap((g) =>
      g.members.map((m) => [m.instanceId, g] as const),
    ),
  );
  const instances = new Set(
    collectionMembers(request.collection).map((m) => m.instanceId),
  );
  for (const m of members) {
    const group = groups.get(m.instanceId);
    if (
      !instances.has(m.instanceId) ||
      m.groupId !== group?.groupId ||
      (m.targetItemId !== undefined &&
        m.targetItemId !==
          (group?.targetItemId ?? (!ids ? mapped?.[0] : undefined)))
    )
      throw new Error("来源组、版本或成员与预览不一致");
  }
}

async function optionalRead(file: string) {
  try {
    return await readJson(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    if (process.platform === "win32") {
      try {
        const parent = await lstat(dirname(file));
        if (!parent.isDirectory()) {
          throw Object.assign(
            new Error(`ENOTDIR: not a directory, open '${file}'`),
            { code: "ENOTDIR", path: file },
          );
        }
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException).code !== "ENOENT") {
          throw statError;
        }
      }
    }
  }
}

// Publish an immutable, complete file. A concurrent host or a restart can
// neither overwrite the first intent nor use a partial write as permission.
async function publish(file: string, data: unknown) {
  const content = json(data);
  if (Buffer.byteLength(content) > 32 * 1024 * 1024)
    throw new Error("启动记录超过读取限制");
  await publishImmutable(file, content);
}

export function matchesRecord(
  record: AutomationRecord,
  stamp: Pick<TaskOrigin, "requestDigest" | "previewDigest" | "pluginVersion">,
) {
  return (
    record.plugin.version === stamp.pluginVersion &&
    digest(record.request) === stamp.requestDigest &&
    digest(record.preview) === stamp.previewDigest
  );
}
export class StartLedger {
  private readonly serial = new Serial();
  // On a collision after restart even all four public IDs may be identical.
  // Do not let the new caller adopt another draft's existing admission.
  private readonly failed = new Map<string, string>();
  private readonly directory: string;
  private readonly origins: string;
  constructor(root: string) {
    this.directory = join(root, ".starts-v1");
    this.origins = join(root, ".task-origins-v1");
  }
  private file(ref: StartRef) {
    return join(
      this.directory,
      digest([ref.pluginId, ref.requestId]) + ".json",
    );
  }
  private originFile(ref: TaskRef) {
    return join(this.origins, digest([ref.pluginId, ref.taskId]) + ".json");
  }
  private identity(entry: Entry) {
    return digest([
      entry.requestDigest,
      entry.previewDigest,
      entry.contextDigest,
      entry.pluginVersion,
      entry.entry,
      entry.pluginSource?.codeDigest,
      entry.output,
    ]);
  }
  async begin(
    snapshot: StartSnapshot,
    pluginVersion: string,
    entry: string,
    output: string,
    explicitReport: boolean,
    pluginSource?: PluginSource,
  ) {
    const ref = startRef(snapshot.preview);
    const initial: Entry = {
      ref,
      pluginVersion,
      pluginSource,
      entry,
      output,
      explicitReport,
      snapshot,
      contextDigest: digest(snapshot.context ?? null),
      requestDigest: digest(snapshot.request),
      previewDigest: digest(snapshot.preview),
      resolution: unknownStart(ref, "启动已登记，受理情况待核对"),
    };
    try {
      await publish(this.file(ref), initial);
    } catch (e) {
      this.failed.set(digest(ref), this.identity(initial));
      const target =
        (e as { dest?: string }).dest ?? (e as NodeJS.ErrnoException).path;
      if (
        (e as NodeJS.ErrnoException).code === "EEXIST" &&
        target &&
        samePath(target, this.file(ref))
      )
        throw new Error("该请求已登记，请按原请求核对，不能重复启动");
      throw new IntentWriteError("启动意图写入失败，未派发：" + String(e));
    }
  }
  async read(ref: StartRef) {
    const data = await optionalRead(this.file(ref));
    if (data === undefined) return;
    const entry = entrySchema.parse(data);
    if (!isDeepStrictEqual(entry.ref, ref))
      throw new Error("同号启动请求与原链路或预览不一致");
    const failed = this.failed.get(digest(ref));
    if (failed && failed !== this.identity(entry))
      throw new Error("同号启动请求与原确认内容不一致");
    parseStartResolution(ref, entry.resolution);
    const snapshot = entry.snapshot;
    if (
      snapshot &&
      (!isDeepStrictEqual(startRef(snapshot.preview), ref) ||
        snapshot.request.requestId !== ref.requestId ||
        snapshot.request.chainId !== ref.chainId ||
        snapshot.request.collection.pluginId !== ref.pluginId ||
        entry.contextDigest !== digest(snapshot.context ?? null) ||
        entry.requestDigest !== digest(snapshot.request) ||
        entry.previewDigest !== digest(snapshot.preview))
    )
      throw new Error("启动意图与确认快照不一致");
    return entry;
  }
  async pending() {
    const names = await readdir(this.directory).catch(
      (e: NodeJS.ErrnoException) => {
        if (e.code === "ENOENT") return [];
        throw e;
      },
    );
    const refs: StartRef[] = [];
    for (const name of names.filter((n) => n.endsWith(".json"))) {
      const entry = entrySchema.parse(
        await readJson(join(this.directory, name)),
      );
      if (entry.snapshot && entry.resolution.status !== "not-accepted")
        refs.push(entry.ref);
    }
    return refs;
  }
  async origin(ref: TaskRef) {
    const raw = await optionalRead(this.originFile(ref));
    if (raw === undefined) return;
    const stored = z
      .object({ origin: taskOriginSchema, checksum: z.string() })
      .parse(raw);
    const value = stored.origin;
    if (stored.checksum !== digest(value))
      throw new Error("任务来源索引校验失败");
    if (value.pluginId !== ref.pluginId || value.taskId !== ref.taskId)
      throw new Error("任务来源与原任务不一致");
    return value;
  }
  async settle(value: StartResolution) {
    return this.serial.run(async () => {
      const ref = startRefSchema.parse(value);
      const entry = await this.read(ref);
      if (!entry) throw new Error("缺少原启动意图");
      const result = parseStartResolution(ref, value);
      if (entry.resolution.status !== "unknown") {
        if (!isDeepStrictEqual(entry.resolution, result))
          throw new Error("受理回报与已有记录冲突");
        return;
      }
      const snapshot = entry.snapshot;
      if (!snapshot || result.status === "unknown") return;
      if (result.status === "accepted") {
        const { context, preview } = snapshot;
        const origin: TaskOrigin = {
          ...ref,
          taskId: result.taskId,
          pluginVersion: entry.pluginVersion,
          pluginSource: entry.pluginSource,
          explicitReport: entry.explicitReport,
          requestDigest: entry.requestDigest,
          previewDigest: entry.previewDigest,
          draftId: context?.draftId,
          inputRev: context?.inputRev,
          ...context?.origin,
          executions: (expectedExecutions(preview) ?? []).map(
            ({ id, targetItemId, groupId, instanceId, platformId }) => ({
              executionItemId: id,
              platformId,
              targetItemId,
              groupId,
              instanceId,
            }),
          ),
        };
        const prior = await this.origin(origin);
        if (prior && digest(prior) !== digest(origin))
          throw new Error("任务编号已被其他启动请求使用");
        if (!prior)
          await publish(this.originFile(origin), {
            origin,
            checksum: digest(origin),
          });
      }
      await atomicWrite(this.file(ref), json({ ...entry, resolution: result }));
    });
  }
  async confirmed(ref: StartRef): Promise<ConfirmedStart | null> {
    const entry = await this.read(ref);
    if (!entry) return null;
    const { resolution, snapshot } = entry;
    const origin =
      resolution.status === "accepted"
        ? await this.origin(resolution)
        : undefined;
    if (snapshot)
      return {
        request: snapshot.request,
        preview: snapshot.preview,
        origin,
        resolution,
      };
    if (resolution.status !== "accepted" || !origin) return null;
    const raw = await optionalRead(
      join(entry.output, ref.pluginId, resolution.taskId, "record.json"),
    );
    if (!raw) return null;
    const record = recordSchema.parse(raw);
    if (record.task.id !== origin.taskId || !matchesRecord(record, entry))
      throw new Error("已归档内容与确认请求不一致");
    return {
      request: record.request,
      preview: record.preview,
      origin,
      resolution,
    };
  }
  async finish(origin: TaskOrigin, record: AutomationRecord, compact = true) {
    return this.serial.run(async () => {
      const ref = startRefSchema.parse(origin);
      const entry = await this.read(ref);
      if (
        !entry?.snapshot ||
        entry.resolution.status !== "accepted" ||
        entry.resolution.taskId !== origin.taskId
      )
        return origin;
      if (!matchesRecord(record, entry) || record.task.id !== origin.taskId)
        throw new Error("归档与原启动凭据不一致");
      if (!compact) return origin;
      if (record.preview.automaticPlan) {
        const executions = record.task.discoveries?.flatMap((d) =>
          d.platforms.flatMap((p) =>
            p.groups.flatMap((g) =>
              g.expectedItems.map((m) => ({
                executionItemId: m.id,
                instanceId: m.instanceId,
                groupId: g.groupId,
                targetItemId: d.targetItemId,
              })),
            ),
          ),
        );
        if (executions?.length) {
          origin = { ...origin, executions };
          await atomicWrite(
            this.originFile(origin),
            json({ origin, checksum: digest(origin) }),
          );
        }
      }
      await atomicWrite(
        this.file(ref),
        json({ ...entry, snapshot: undefined }),
      );
      return origin;
    });
  }
}
