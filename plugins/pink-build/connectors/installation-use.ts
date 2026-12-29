import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SuiteContinuation } from "@qa/automation-contracts";

export interface PinkInstance {
  pid: number;
  startedAt: string;
  project: string;
  windowId: number;
}

// The worker owns this file, independently of any plugin, port or results directory.
// An interrupted write or a dead worker is not proof that native work has stopped.
export async function claimInstallation(executable: string, taskId: string) {
  const root = join(homedir(), ".pink-build", "uses");
  const key = createHash("sha256").update(executable.normalize().toLowerCase()).digest("hex");
  const file = join(root, key + ".active");
  const last = join(root, key + ".last");
  const owner = { useId: randomUUID(), taskId, worker: process.pid, executable };
  await mkdir(root, { recursive: true, mode: 0o700 });
  try {
    await writeFile(file, JSON.stringify(owner), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    throw new Error("该 PinK 安装正在使用或上轮收尾未确认，请核对原任务和现场记录 " + file);
  }

  let released = false;
  async function verifyOwner() {
    if (JSON.parse(await readFile(file, "utf8")).useId !== owner.useId)
      throw new Error("本轮 PinK 使用权已失效");
  }
  async function verify() {
    if (released) throw new Error("本轮 PinK 使用权已释放");
    await verifyOwner();
  }
  return {
    useId: owner.useId,
    verify,
    // Called only after exclusive acquisition. History can veto a stale
    // handoff but cannot grant control or replace the live window check.
    async verifyPrevious({ fromTaskId, instance }: SuiteContinuation) {
      const previous = await readFile(last, "utf8").then(JSON.parse).catch(() => null);
      if (!fromTaskId || previous?.taskId !== fromTaskId ||
          previous.instance?.pid !== instance.pid || previous.instance.startedAt !== instance.startedAt ||
          previous.instance.windowId !== instance.windowId)
        throw Error("原步骤的释放记录缺失或已有其他任务使用，禁止接续");
    },
    async bind(instance: PinkInstance) {
      await verify();
      await writeFile(file, JSON.stringify({ ...owner, instance }));
      // A later user invalidates the old release even if their own final
      // window check fails. A rejected lookup never reaches bind().
      await unlink(last).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    },
    async release(outcome: "unused" | "settled" | "unresolved") {
      if (released) return;
      released = true;
      await verifyOwner();
      if (outcome === "unresolved")
        throw Object.assign(new Error("PinK 业务操作待核对，已保留现场，禁止重复执行 " + file), {
          code: "PINK_USAGE_UNRESOLVED",
        });
      if (outcome === "unused") await unlink(file);
      else await rename(file, last);
    },
  };
}
