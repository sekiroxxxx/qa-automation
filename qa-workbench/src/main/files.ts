import { createHash, randomUUID } from "node:crypto";
import {
  link,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname } from "node:path";

const windowsRetryCodes = new Set(["EPERM", "EBUSY", "EACCES"]);
const nonHardlinkFallbackCodes = new Set([
  "EPERM",
  "ENOTSUP",
  "EXDEV",
  "EACCES",
]);

async function withWindowsRetry<T>(
  action: () => Promise<T>,
  { maxAttempts = 8, baseDelayMs = 20 } = {},
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await action();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (
        process.platform !== "win32" ||
        !code ||
        !windowsRetryCodes.has(code) ||
        attempt >= maxAttempts - 1
      ) {
        throw error;
      }
      await new Promise((resolve) =>
        setTimeout(resolve, baseDelayMs * (attempt + 1)),
      );
    }
  }
}

export async function safeRemove(
  path: string,
  { recursive = false } = {},
): Promise<void> {
  try {
    await withWindowsRetry(() => rm(path, { force: true, recursive }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
  }
}

export const hash = (bytes: string | Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
export const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
export class JsonFileSizeError extends Error {
  constructor(
    readonly bytes: number,
    readonly limit: number,
  ) {
    super(
      `文件 ${(bytes / 1024 / 1024).toFixed(2)} MiB，超过 ${limit / 1024 / 1024} MiB 读取限制`,
    );
  }
}
export async function readJson(
  path: string,
  maxBytes = 32 * 1024 * 1024,
): Promise<unknown> {
  return withWindowsRetry(async () => {
    const bytes = (await stat(path)).size;
    if (bytes > maxBytes) throw new JsonFileSizeError(bytes, maxBytes);
    return JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/, ""));
  });
}
export async function atomicWrite(path: string, bytes: string | Uint8Array) {
  await mkdir(dirname(path), { recursive: true });
  const temp = path + "." + randomUUID() + ".tmp";
  await writeFile(temp, bytes, { flag: "wx" });
  try {
    await withWindowsRetry(() => rename(temp, path));
  } catch (error) {
    await safeRemove(temp).catch(() => {});
    throw error;
  }
}

export async function publishImmutable(
  path: string,
  bytes: string | Uint8Array,
  unpublished?: (cause: unknown) => Error,
): Promise<void> {
  const temp = path + "." + randomUUID() + ".tmp";
  let handle;
  try {
    await mkdir(dirname(path), { recursive: true });
    handle = await open(temp, "wx", 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (handle) await safeRemove(temp).catch(() => {});
    // Only staging failed. A concurrent entry (even a dangling symlink)
    // or an unreadable destination still precludes a definitive refusal.
    if (
      unpublished &&
      (await lstat(path).then(
        () => false,
        (e) => e.code === "ENOENT",
      ))
    )
      throw unpublished(error);
    throw error;
  }
  // From the first publication attempt on, preserve the original error.
  try {
    try {
      await withWindowsRetry(() => link(temp, path));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (
        process.platform !== "win32" ||
        !code ||
        !nonHardlinkFallbackCodes.has(code)
      ) {
        throw error;
      }
      const output = await open(path, "wx", 0o600);
      try {
        await output.writeFile(bytes);
        await output.sync();
      } finally {
        await output.close();
      }
    }
  } finally {
    await safeRemove(temp).catch(() => {});
  }
}

export class Serial {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(action: () => Promise<T>): Promise<T> {
    const result = this.tail.then(action);
    this.tail = result.catch(() => undefined);
    return result;
  }
}
