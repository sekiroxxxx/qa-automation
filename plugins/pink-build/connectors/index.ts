import { stat } from "node:fs/promises";
import type { SuiteContinuation } from "@qa/automation-contracts";
import { basename, isAbsolute } from "node:path";
import { macAppForExecutable, readPinkProduct, resolvePinkInstallation } from "./pink-installation.js";
import { defaultPinkDebugPort, startSession, type PinkLaunch } from "./session.js";

export { resolvePinkInstallation };
export {
  defaultPinkDebugPort,
  engineSelection,
  PinkDialogError,
  verifyPageUse,
  type ConnectionOptions,
  type PinkLaunch,
} from "./session.js";
export { sameCanonicalPath } from "./workspace-identity.js";

export interface OpenPinkOptions {
  pink: string;
  project: string;
  port?: number;
  taskId: string;
  signal: AbortSignal;
  /** Never launch. A continuation must also compare the original process and window. */
  attachOnly?: boolean;
  continuation?: SuiteContinuation;
  expectedInstallation?: { executable: string; sha256: string };
  /** Process connection evidence only. The window is verified before openPink resolves. */
  onLaunch?: (launch: PinkLaunch) => void;
}

/** Resolve a packaged installation and a local project before claiming the installation. */
export async function openPink({
  pink,
  project,
  port = defaultPinkDebugPort,
  taskId,
  signal,
  attachOnly = false,
  continuation,
  expectedInstallation,
  onLaunch,
}: OpenPinkOptions) {
  signal.throwIfAborted();
  if (typeof taskId !== "string" || !taskId.trim()) throw new Error("请提供本轮任务标识");
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    throw new Error("PinK 调试端口必须是 1024 到 65535 之间的整数");
  if (typeof attachOnly !== "boolean") throw new TypeError("attachOnly 必须是布尔值");
  if (onLaunch !== undefined && typeof onLaunch !== "function")
    throw new TypeError("onLaunch 必须是函数");
  if (!isAbsolute(pink)) throw new Error("请选择 PinK 安装的绝对路径");
  if (!isAbsolute(project) || !(await stat(project).catch(() => null))?.isDirectory())
    throw new Error("请选择有效的测试工程目录，再启动并接入 PinK。");

  // Keep the offline installation resolver independent of the execution host.
  const { executable, productFile } = await resolvePinkInstallation(pink);
  if (process.platform === "darwin") {
    if (!macAppForExecutable(executable) || basename(executable) !== "PinK")
      throw new Error("macOS 执行需要主程序为 PinK 的 .app 安装包");
  } else if (process.platform === "win32") {
    if (basename(executable).toLowerCase() !== "pink.exe")
      throw new Error("Windows 执行需要 PinK.exe 或其安装目录");
  } else {
    throw new Error("PinK 实机接入仅支持 macOS 和 Windows");
  }
  const installation = await readPinkProduct({ executable, productFile }, expectedInstallation);
  signal.throwIfAborted();
  const session = await startSession(
    { pink: executable, project, port, continuation },
    signal,
    onLaunch ?? (() => {}),
    taskId,
    attachOnly,
  );
  return { ...session, installation };
}

export type PinkSession = Awaited<ReturnType<typeof openPink>>;
