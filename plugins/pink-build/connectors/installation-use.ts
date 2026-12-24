import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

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
    async bind(instance: PinkInstance, attached: boolean) {
      await verify();
      if (attached) {
        const previous = await readFile(last, "utf8").catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
        if (previous) {
          const original = JSON.parse(previous).instance as PinkInstance;
          if (
            original.pid !== instance.pid ||
            original.startedAt !== instance.startedAt ||
            original.windowId !== instance.windowId ||
            original.project !== instance.project
          )
            throw new Error(
              "原 PinK 进程、工程或窗口已变化。请核对现场并保存退出，再由获准启动的新任务打开 PinK。手动重启不能延续原交接。",
            );
        }
      }
      await writeFile(file, JSON.stringify({ ...owner, instance }));
    },
    async release(outcome: "unused" | "settled" | "unresolved") {
      if (released) return;
      released = true;
      await verifyOwner();
      if (outcome === "unresolved")
        throw new Error("PinK 操作或收尾待核对，已保留现场，禁止重复执行 " + file);
      if (outcome === "unused") await unlink(file);
      else await rename(file, last);
    },
  };
}
