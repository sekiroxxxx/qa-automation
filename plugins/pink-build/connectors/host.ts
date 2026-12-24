import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { basename, dirname, join, resolve } from "node:path";
import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { macAppForExecutable, resolvePinkInstallation } from "./pink-installation.js";
import { connectWorkbench } from "./workbench-cdp.js";
import { waitFor } from "./wait.js";
import { sameCanonicalPath } from "./workspace-identity.js";

const run = promisify(execFile);

async function runPowerShell(script: string) {
  const command = `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$ErrorActionPreference = 'Stop'
${script}`;
  const { stdout } = await run(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", command],
    { windowsHide: true, timeout: 15_000, encoding: "utf8" },
  );
  return stdout.replace(/^\uFEFF/, "").trim();
}

interface PinkProcess {
  ProcessId: number;
  ExecutablePath?: string | null;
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

  const stdout = await runPowerShell(`
$items = @(Get-CimInstance Win32_Process -Filter "Name = 'PinK.exe'" -ErrorAction Stop |
  Where-Object { -not $_.ExecutablePath -or $_.CommandLine -notmatch '--type=|--node-ipc|bootstrap-fork|--clientProcessId' } |
  Select-Object ProcessId,ExecutablePath)
ConvertTo-Json -InputObject $items -Compress`);
  const processes = JSON.parse(stdout);
  if (!Array.isArray(processes)) throw new Error("无法确认 PinK 进程列表");
  return processes;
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

  // Filtering by port in the cmdlet itself can turn an unused port into a CIM error.
  const stdout = await runPowerShell(`
$owners = @(Get-NetTCPConnection -ErrorAction Stop |
  Where-Object { $_.LocalPort -eq ${Number(port)} -and $_.State -eq 'Listen' } |
  ForEach-Object { [uint32]$_.OwningProcess } | Sort-Object -Unique)
ConvertTo-Json -InputObject $owners -Compress`);
  const owners = JSON.parse(stdout);
  if (!Array.isArray(owners) || owners.some((pid) => !Number.isInteger(pid) || pid <= 0))
    throw new Error("无法确认调试端口归属");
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

async function processStamp(pid: number, port?: number) {
  const stdout =
    process.platform === "darwin"
      ? (
          await run("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
            timeout: 5000,
            env: { ...process.env, LC_ALL: "C" },
          })
        ).stdout
      : await runPowerShell(
          `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`,
        );
  if (!stdout.trim() || (port !== undefined && (await portOwner(port)) !== pid))
    throw new Error("PinK 进程或端口归属已变化");
  return stdout.trim();
}

async function launchPink(pink: string, project: string, port: number) {
  // A QA run must open its requested project, independent of the last restored window.
  const child = spawn(pink, [project, `--remote-debugging-port=${port}`], {
    detached: true,
    stdio: "ignore",
  });
  await new Promise<void>((res, rej) => {
    child.once("spawn", res);
    child.once("error", rej);
  });
  if (!child.pid) throw new Error("启动 PinK 后未获得进程 ID");
  child.unref();
  return child.pid;
}

async function waitForMainWindow(pid: number, signal: AbortSignal) {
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
        const stdout = await runPowerShell(script);
        if (!stdout) return undefined;
        const state = JSON.parse(stdout) as { ready: boolean; restored: boolean };
        if (state.restored) console.log("[window] 已恢复最小化的指定 PinK 窗口");
        return state.ready ? true : undefined;
      },
      60_000,
      signal,
    );
}

// Keep process discovery and OS interaction separate from the decision to start or attach.
export const pinkHost = {
  mainProcesses,
  portOwner,
  canLaunchAlongsideMacProcesses,
  processStamp,
  launchPink,
  waitForMainWindow,
  connectWorkbench,
};
