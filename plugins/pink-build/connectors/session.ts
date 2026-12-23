import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { type Browser, type Page } from "playwright-core";
import { macAppForExecutable, resolvePinkInstallation } from "./pink-installation.js";
import { connectWorkbench } from "./workbench-cdp.js";
import { waitFor } from "./wait.js";
import {
  assertWindowIdentity,
  readWorkspaceObservation,
  sameCanonicalPath,
  verifyWorkspaceObservation,
} from "./workspace-identity.js";

const run = promisify(execFile);

export interface ConnectionOptions {
  pink: string;
  project: string;
  port: number;
}

export const defaultPinkDebugPort = 9222;

export async function engineSelection(project?: string): Promise<{
  basis: string;
  type?: string;
  version?: string;
}> {
  try {
    const globalSettings = JSON.parse(
      await readFile(resolve(homedir(), ".pink/settings.json"), "utf8"),
    );
    const projectSettings = project
      ? await readFile(resolve(project, ".pink/settings.json"), "utf8")
          .then((raw) => JSON.parse(raw))
          .catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return {};
            throw error;
          })
      : {};
    const settings = { ...globalSettings, ...projectSettings };
    return {
      basis: project
        ? "configured-selection; project overrides global; not a loaded-runtime fingerprint"
        : "configured-selection; not a loaded-runtime fingerprint",
      type:
        typeof settings["cocos.engine.type"] === "string"
          ? settings["cocos.engine.type"]
          : undefined,
      version:
        typeof settings["cocos.engine.version"] === "string"
          ? settings["cocos.engine.version"]
          : undefined,
    };
  } catch {
    return { basis: "unavailable" };
  }
}
interface PinkProcess {
  ProcessId: number;
  ExecutablePath: string;
}

async function mainProcesses(executable: string): Promise<PinkProcess[]> {
  if (process.platform === "darwin") {
    const { stdout } = await run("/bin/ps", ["-axo", "pid=,comm="], { timeout: 15_000 });
    const processes: PinkProcess[] = [];
    for (const line of stdout.split("\n")) {
      const match = /^\s*(\d+)\s+(.*)$/.exec(line);
      if (!match || !macAppForExecutable(match[2])) continue;
      const name = basename(match[2]);
      if (name !== basename(executable) && name !== "PinK") continue;
      const path = await realpath(match[2]).catch(() => match[2]);
      processes.push({ ProcessId: Number(match[1]), ExecutablePath: path });
    }
    return processes;
  }

  const script = `@(Get-CimInstance Win32_Process -Filter "Name = 'PinK.exe'" | Where-Object { $_.CommandLine -notmatch '--type=|--node-ipc|bootstrap-fork|--clientProcessId' } | Select-Object ProcessId,ExecutablePath,CommandLine) | ConvertTo-Json -Compress`;
  const { stdout } = await run(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { windowsHide: true, timeout: 15_000 },
  );
  if (!stdout.trim()) return [];
  const processes = JSON.parse(stdout) as PinkProcess | PinkProcess[];
  return Array.isArray(processes) ? processes : [processes];
}

async function portOwner(port: number): Promise<number | undefined> {
  if (process.platform === "darwin") {
    const { stdout } = await run(
      "/usr/sbin/lsof",
      ["-nP", "-a", "-iTCP:" + port, "-sTCP:LISTEN", "-Fp"],
      { timeout: 15_000 },
    ).catch((error: { stdout?: string; stderr?: string; code?: number }) => {
      if (error.code === 1 && !error.stdout?.trim() && !error.stderr?.trim()) return { stdout: "" };
      throw error;
    });
    const owners = [...new Set(stdout.split("\n").filter((line) => /^p\d+$/.test(line)))];
    if (owners.length > 1) throw new Error("调试端口对应多个进程，无法确认实例归属");
    return owners.length ? Number(owners[0].slice(1)) : undefined;
  }

  const script = `Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique`;
  const { stdout } = await run(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { windowsHide: true, timeout: 15_000 },
  ).catch((error: { stdout?: string; code?: number }) => {
    if (error.code === 1 && !error.stdout?.trim()) return { stdout: "" };
    throw error;
  });
  const owners = stdout.trim().split(/\s+/).filter(Boolean).map(Number);
  if (owners.length > 1) throw new Error("调试端口对应多个进程，无法确认实例归属");
  return owners[0];
}

async function canLaunchAlongsideMacProcesses(executable: string, processes: PinkProcess[]) {
  const { productFile } = await resolvePinkInstallation(executable);
  const product = JSON.parse(await readFile(productFile, "utf8")) as { nameShort?: string };
  if (!product.nameShort) return false;
  const name = process.env.VSCODE_DEV ? "pink-dev" : product.nameShort;
  const targetData = process.env.VSCODE_PORTABLE
    ? resolve(process.env.VSCODE_PORTABLE, "user-data")
    : resolve(
        process.env.VSCODE_APPDATA || join(homedir(), "Library", "Application Support"),
        name,
      );
  const canonical = (path: string) => realpath(path).catch(() => path);
  const targetDirectory = await canonical(targetData);
  for (const process of processes) {
    const { stdout } = await run(
      "/usr/sbin/lsof",
      ["-a", "-p", String(process.ProcessId), "-U", "-Fn"],
      { timeout: 5000 },
    ).catch(() => ({ stdout: "" }));
    // On macOS PinK binds its main-instance socket inside the user data directory.
    const mainSockets = stdout.split("\n").filter((line) => /^n\/.*-main\.sock$/.test(line));
    if (mainSockets.length !== 1) return false;
    const directory = await canonical(dirname(mainSockets[0].slice(1)));
    if (sameCanonicalPath(directory, targetDirectory)) return false;
  }
  return true;
}

export async function startSession(
  options: ConnectionOptions,
  signal: AbortSignal,
  onLaunch: (launch: { pid: number; mode: string; endpoint: string }) => void,
) {
  const endpoint = `http://127.0.0.1:${options.port}`;
  if (process.platform === "darwin" && !macAppForExecutable(options.pink))
    throw new Error("macOS 执行需要 PinK .app 安装包");
  const processes = await mainProcesses(options.pink);
  const owner = await portOwner(options.port);
  const sameExecutable = (p: PinkProcess) =>
    sameCanonicalPath(resolve(p.ExecutablePath), options.pink);
  let pid: number;
  let mode: "started" | "attached";
  if (owner !== undefined) {
    const process = processes.find((p) => p.ProcessId === owner && sameExecutable(p));
    if (!process) throw new Error("调试端口未由指定 PinK 主进程持有，请选择空闲端口");
    pid = owner;
    mode = "attached";
  } else {
    if (processes.some(sameExecutable)) {
      throw new Error(
        "指定 PinK 已运行但未开放所选调试端口。请保存并正常退出后重试；工具不会强制关闭实例。",
      );
    }
    if (
      processes.length &&
      (process.platform !== "darwin" ||
        !(await canLaunchAlongsideMacProcesses(options.pink, processes)))
    ) {
      throw new Error(
        "已有其他路径的 PinK 主进程运行。请使用该实例对应的打包版，或保存并正常退出后重试；工具不会启动另一个版本以免被现有实例接管。",
      );
    }
    // A QA run must open its requested project, independent of the last restored window.
    const child = spawn(
      options.pink,
      [options.project, `--remote-debugging-port=${options.port}`],
      {
        detached: true,
        stdio: "ignore",
      },
    );
    await new Promise<void>((res, rej) => {
      child.once("spawn", res);
      child.once("error", rej);
    });
    if (!child.pid) throw new Error("启动 PinK 后未获得进程 ID");
    pid = child.pid;
    child.unref();
    mode = "started";
  }
  onLaunch({ pid, mode, endpoint });
  await waitFor(
    "PinK Chromium 调试端口",
    async () => {
      try {
        const response = await fetch(`${endpoint}/json/version`, {
          signal: AbortSignal.timeout(1500),
        });
        const version = (await response.json()) as {
          Browser?: string;
          webSocketDebuggerUrl?: string;
        };
        return response.ok && version.Browser && version.webSocketDebuggerUrl ? version : undefined;
      } catch {
        return undefined;
      }
    },
    60_000,
    signal,
  );
  if ((await portOwner(options.port)) !== pid)
    throw new Error("启动后调试端口归属发生变化，停止连接");
  if (process.platform !== "darwin")
    await waitFor(
      "PinK 主窗口就绪",
      async () => {
        const script = `
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class PinkBuildWindow {
 [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr window);
 [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr window, int command);
 [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
}
'@
$pinkProcess = Get-Process -Id ${pid} -ErrorAction Stop
if ($pinkProcess.MainWindowHandle -eq 0) { return }
$wasMinimized = [PinkBuildWindow]::IsIconic($pinkProcess.MainWindowHandle)
if ($wasMinimized) { [void][PinkBuildWindow]::ShowWindowAsync($pinkProcess.MainWindowHandle, 9) }
[void][PinkBuildWindow]::SetForegroundWindow($pinkProcess.MainWindowHandle)
@{ ready = $true; restored = $wasMinimized } | ConvertTo-Json -Compress
`;
        const { stdout } = await run(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-Command", script],
          { windowsHide: true, timeout: 15_000 },
        );
        if (!stdout.trim()) return undefined;
        const state = JSON.parse(stdout) as { ready: boolean; restored: boolean };
        if (state.restored) console.log("[window] 已恢复最小化的指定 PinK 窗口");
        return state.ready ? true : undefined;
      },
      60_000,
      signal,
    );
  const browser = await connectWorkbench(endpoint);
  return { browser, endpoint, pid, mode };
}

export async function findWindow(
  browser: Browser,
  projectPath: string,
  signal: AbortSignal,
  executable: string,
): Promise<Page> {
  return waitFor(
    "指定工程的唯一工作台窗口",
    async () => {
      const candidates: Page[] = [];
      const mismatches: string[] = [];
      let pending = false;
      for (const context of browser.contexts())
        for (const page of context.pages()) {
          if (!page.url().includes("/workbench.html")) continue;
          const observed = await readWorkspaceObservation(page);
          if (!observed.available) {
            pending = true;
            continue;
          }
          try {
            await verifyWorkspaceObservation(observed, projectPath, executable);
            candidates.push(page);
          } catch (error) {
            mismatches.push(error instanceof Error ? error.message : String(error));
          }
        }
      if (candidates.length > 1)
        throw new Error("存在多个相同工程和程序路径的工作台，无法唯一选择");
      if (!candidates.length && !pending && mismatches.length)
        throw new Error(`没有匹配完整工程身份的窗口：${mismatches.join("；")}`);
      return candidates[0];
    },
    60_000,
    signal,
  );
}

/** Prepare the same editor session the executor will attach to when a run starts. */
export async function launchPinkForAutomation(app: string, projectPath: string) {
  if (!isAbsolute(projectPath) || !(await stat(projectPath).catch(() => null))?.isDirectory())
    throw new Error("请选择有效的测试工程目录，再启动并接入 PinK。");

  const { executable } = await resolvePinkInstallation(app);
  const project = await realpath(projectPath);
  const signal = AbortSignal.timeout(120_000);
  const session = await startSession(
    { pink: executable, project, port: defaultPinkDebugPort },
    signal,
    () => {},
  );
  try {
    const page = await findWindow(session.browser, project, signal, executable);
    await assertWindowIdentity(page, project, executable);
    return { pid: session.pid, mode: session.mode };
  } finally {
    await session.browser.close();
  }
}
