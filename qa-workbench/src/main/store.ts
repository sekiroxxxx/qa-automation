import { join } from "node:path";
import {
  readJson,
  atomicWrite,
  json,
  Serial,
  JsonFileSizeError,
} from "./files.js";
import { emptyState, validateState, type State } from "../shared/model.js";
import { assertStableRoundTrip } from "./plugin-host/stable-round-trip.js";
import { z } from "zod";

const stateLimit = 32 * 1024 * 1024;
export function serializeState(state: State) {
  const content = json(state);
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > stateLimit)
    throw new Error(
      `本次记录 ${(bytes / 1024 / 1024).toFixed(2)} MiB，超过当前 32 MiB 限制，未替换原记录。`,
    );
  return content;
}

// Keep the renderer model compatible with v2. Only the desktop persistence
// boundary owns the newer file version; old installations cannot rewrite it.
export function checkedState(raw: unknown) {
  const state = validateState(raw);
  assertStableRoundTrip(
    JSON.parse(json(raw)),
    JSON.parse(serializeState(state)),
  );
  return state;
}
function diskState(state: State) {
  const content = json({ ...state, schemaVersion: 3 });
  if (Buffer.byteLength(content) > stateLimit)
    throw new Error("个人记录超过 32 MiB，原数据已保留");
  return content;
}
export const backupSchema = z.object({
  kind: z.literal("qa-personal-backup"),
  schemaVersion: z.union([z.literal(1), z.literal(2)]),
  state: z.unknown(),
  files: z.record(z.string(), z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/)),
});
export function personalBackup(state: State, files: Record<string, string>) {
  const portable = checkedState(state);
  // An old reader would silently drop the revision metadata on import.
  return {
    kind: "qa-personal-backup",
    schemaVersion: portable.automationCollections.some((c) => c.stable) ? 2 : 1,
    state: portable,
    files,
  };
}

export class StateStore {
  private serial = new Serial();
  readonly file: string;
  constructor(readonly root: string) {
    this.file = join(root, "personal-v3.json");
  }
  read(): Promise<State> {
    return this.serial.run(() => this.readCurrent());
  }
  private async readCurrent(): Promise<State> {
    try {
      let raw;
      try {
        raw = await readJson(this.file, stateLimit);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        let legacy;
        try {
          legacy = await readJson(
            join(this.root, "personal-v2.json"),
            stateLimit,
          );
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT")
            return emptyState();
          throw error;
        }
        const next = checkedState(legacy);
        await atomicWrite(this.file, diskState(next));
        return next;
      }
      const stored = z
        .object({ schemaVersion: z.literal(3) })
        .passthrough()
        .parse(raw);
      return checkedState({ ...stored, schemaVersion: 2 });
    } catch (error) {
      const reason =
        error instanceof JsonFileSizeError
          ? error.message
          : (error as NodeJS.ErrnoException).code ||
            (error instanceof Error ? error.name : "未知错误");
      throw new Error(
        `本地记录无法读取（${reason}），原文件已保留。请检查或从备份恢复。`,
        {
          cause: error,
        },
      );
    }
  }
  save(candidate: unknown, expected: number): Promise<State> {
    return this.serial.run(async () => {
      const state = checkedState(candidate);
      const previous = await this.readCurrent();
      if (previous.revision !== expected)
        throw new Error("记录已被其他操作更新，请重新打开工作台后重试");
      state.revision = previous.revision + 1;
      const content = diskState(state);
      try {
        await atomicWrite(this.file, content);
      } catch (error) {
        const reason =
          (error as NodeJS.ErrnoException).code ||
          (error instanceof Error ? error.name : "未知错误");
        throw new Error(
          `本地记录保存失败（${reason}），本次 ${(Buffer.byteLength(content) / 1024 / 1024).toFixed(2)} MiB，未替换原记录。`,
          { cause: error },
        );
      }
      return state;
    });
  }
}
