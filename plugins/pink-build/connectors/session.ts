import { resolve } from "node:path";
import type { SuiteContinuation } from "@qa/automation-contracts";
import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { type Browser, type Page } from "playwright-core";
import { macAppForExecutable, resolvePinkTarget } from "./pink-installation.js";
import { pinkHost } from "./host.js";
import { waitFor, WaitTimeoutError } from "./wait.js";
import { claimInstallation } from "./installation-use.js";
import {
  assertWindowIdentity,
  readWorkspaceObservation,
  sameCanonicalPath,
  verifyWorkspaceObservation,
} from "./workspace-identity.js";

export interface ConnectionOptions {
  pink: string;
  project: string;
  port: number;
  continuation?: SuiteContinuation;
}

export const defaultPinkDebugPort = 9222;

// A renderer may never answer page.evaluate. Bound individual operations, not the
// whole session: an abandoned continuation must never bind or release an installation.
const windowTimeout = 60_000;
const cleanupTimeout = 2_000;

async function connectionStep<T>(
  description: string,
  action: () => Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const timeout = () => new WaitTimeoutError(`等待超时：${description}`);
  if (timeoutMs <= 0) throw timeout();
  let fail!: (error: unknown) => void;
  const interrupted = new Promise<never>((_, reject) => {
    fail = reject;
  });
  const timer = setTimeout(() => fail(timeout()), timeoutMs);
  const cancel = () => fail(signal?.reason);
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const value = await Promise.race([
      interrupted,
      Promise.resolve().then(() => {
        signal?.throwIfAborted();
        return action();
      }),
    ]);
    signal?.throwIfAborted();
    return value;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}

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

async function connectProcess(
  options: ConnectionOptions,
  signal: AbortSignal,
  attachOnly: boolean,
) {
  const endpoint = `http://127.0.0.1:${options.port}`;
  if (process.platform === "darwin" && !macAppForExecutable(options.pink))
    throw new Error("macOS 执行需要 PinK .app 安装包");
  const processes = await pinkHost.mainProcesses(options.pink);
  signal.throwIfAborted();
  const owner = await pinkHost.portOwner(options.port);
  signal.throwIfAborted();
  const hasMatchingProcess = processes.some((p) => {
    if (owner !== undefined && p.ProcessId !== owner) return false;
    if (typeof p.ExecutablePath !== "string" || !p.ExecutablePath.trim())
      throw new Error(
        `无法读取 PinK 进程 ${p.ProcessId} 的程序路径，实例身份不明，请核对进程所属用户和权限。`,
      );
    return sameCanonicalPath(resolve(p.ExecutablePath), options.pink);
  });
  let pid: number;
  let mode: "started" | "attached";
  if (owner !== undefined) {
    if (!hasMatchingProcess) throw new Error("调试端口未由指定 PinK 主进程持有，请选择空闲端口");
    pid = owner;
    mode = "attached";
  } else {
    if (attachOnly) throw new Error("原 PinK 实例不存在，核对时不能启动新实例");
    if (hasMatchingProcess) {
      throw new Error(
        "指定 PinK 已运行但未开放所选调试端口。请保存并正常退出后重试；工具不会强制关闭实例。",
      );
    }
    if (
      processes.length &&
      (process.platform !== "darwin" ||
        !(await pinkHost.canLaunchAlongsideMacProcesses(options.pink, processes)))
    ) {
      throw new Error(
        "已有其他路径的 PinK 主进程运行。请使用该实例对应的打包版，或保存并正常退出后重试；工具不会启动另一个版本以免被现有实例接管。",
      );
    }
    signal.throwIfAborted();
    pid = await pinkHost.launchPink(options.pink, options.project, options.port);
    mode = "started";
  }
  signal.throwIfAborted();
  const startedAt = await pinkHost.processStamp(pid);
  await waitFor(
    "PinK Chromium 调试端口",
    async () => {
      try {
        const response = await fetch(`${endpoint}/json/version`, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]),
        });
        const version = (await response.json()) as {
          Browser?: string;
          webSocketDebuggerUrl?: string;
        };
        return response.ok && version.Browser && version.webSocketDebuggerUrl ? version : undefined;
      } catch {
        signal.throwIfAborted();
        return undefined;
      }
    },
    60_000,
    signal,
  );
  signal.throwIfAborted();
  if ((await pinkHost.processStamp(pid, options.port)) !== startedAt)
    throw new Error("启动后调试端口归属发生变化，停止连接");
  signal.throwIfAborted();
  await pinkHost.waitForMainWindow(pid, signal);
  signal.throwIfAborted();
  const browser = await pinkHost.connectWorkbench(endpoint);
  return { browser, endpoint, pid, mode, startedAt };
}

export async function findWindow(
  browser: Browser,
  projectPath: string,
  signal: AbortSignal,
  executable: string,
): Promise<Page> {
  const deadline = Date.now() + windowTimeout;
  return waitFor(
    "指定工程的唯一工作台窗口",
    async () => {
      const candidates: Page[] = [];
      const mismatches: string[] = [];
      let pending = false;
      for (const context of browser.contexts())
        for (const page of context.pages()) {
          if (!page.url().includes("/workbench.html")) continue;
          const observed = await connectionStep(
            "读取 PinK 工作台窗口",
            () => readWorkspaceObservation(page),
            deadline - Date.now(),
            signal,
          );
          if (!observed.available) {
            pending = true;
            continue;
          }
          try {
            await connectionStep(
              "核对 PinK 工程路径",
              () => verifyWorkspaceObservation(observed, projectPath, executable),
              deadline - Date.now(),
              signal,
            );
            candidates.push(page);
          } catch (error) {
            signal.throwIfAborted();
            if (error instanceof WaitTimeoutError) throw error;
            mismatches.push(error instanceof Error ? error.message : String(error));
          }
        }
      signal.throwIfAborted();
      if (candidates.length > 1)
        throw new Error("存在多个相同工程和程序路径的工作台，无法唯一选择");
      if (!candidates.length && !pending && mismatches.length)
        throw new Error(`没有匹配完整工程身份的窗口：${mismatches.join("；")}`);
      return pending ? undefined : candidates[0];
    },
    windowTimeout,
    signal,
  );
}

export class PinkDialogError extends Error {
  constructor(readonly code: "workspace-trust" | "workbench-dialog") {
    super(
      code === "workspace-trust"
        ? "[workspace-trust] PinK 有待处理的对话框（工作区信任）。请由操作人核实内容来源并决定如何处理，自动化不会代答。"
        : "[workbench-dialog] PinK 有待处理的对话框。请由操作人核对并处理，自动化不会代答。",
    );
    this.name = "PinkDialogError";
  }
}

// Evaluated in the workbench document. Never return dialog text, paths or links.
function observeWorkbench({ id, action }: { id: string; action: "install" | "verify" | "remove" }) {
  const key = Symbol.for("pink-qa-" + id);
  const host = window as unknown as Record<
    symbol,
    { edited: boolean; controller: AbortController }
  >;
  if (action === "install") {
    const marker = { edited: false, controller: new AbortController() };
    host[key] = marker;
    for (const name of ["beforeinput", "input", "change", "paste", "drop"]) {
      window.addEventListener(
        name,
        (event) => {
          if (event.isTrusted) marker.edited = true;
        },
        { capture: true, signal: marker.controller.signal },
      );
    }
  }
  if (action === "remove") {
    host[key]?.controller.abort();
    delete host[key];
    return;
  }
  if (!host[key]) throw new Error("原窗口已重载，工作台监听已失效");
  if (host[key].edited) return "检测到人工编辑";
  if (document.querySelector(".tab.dirty, .editor-dirty, [data-dirty=true], [data-modified=true]"))
    return "PinK 存在未保存的修改";
  const visible = (node: Element | null) => Boolean(node?.getClientRects().length);
  const dialogs = [
    ...document.querySelectorAll(
      "dialog[open], [aria-modal=true], .monaco-dialog-box, .quick-input-widget",
    ),
  ].filter(visible);
  if (!dialogs.length) return;
  const trust = dialogs.some((dialog) => {
    if (!dialog.matches(".monaco-dialog-box")) return false;
    // PinK's workspace trust prompts pair the shield with a dedicated Markdown link.
    if (
      visible(dialog.querySelector(".dialog-icon.codicon-shield")) &&
      visible(
        dialog.querySelector(
          '.dialog-message-body a[data-href="https://aka.ms/vscode-workspace-trust"]',
        ),
      )
    )
      return true;

    // The English request can also be identified by the matching question and action.
    const title = dialog.querySelector(".dialog-message-text");
    if (!visible(title)) return false;
    const kind = /^Do you trust the authors of the files in this (folder|workspace)\?$/.exec(
      title?.textContent?.trim() ?? "",
    )?.[1];
    if (!kind) return false;
    const label = kind === "folder" ? "Trust Folder & Continue" : "Trust Workspace & Continue";
    return [...dialog.querySelectorAll(".dialog-buttons .monaco-button")].some(
      (button) => visible(button) && button.textContent?.trim() === label,
    );
  });
  return trust ? "workspace-trust" : "workbench-dialog";
}

const guards = new WeakMap<Page, () => Promise<unknown>>();
export async function verifyPageUse(page: Page) {
  await guards.get(page)?.();
}

export interface PinkLaunch {
  pid: number;
  mode: "started" | "attached";
  endpoint: string;
  startedAt: string;
  useId: string;
}

export async function startSession(
  input: ConnectionOptions,
  signal: AbortSignal,
  onLaunch: (launch: PinkLaunch) => void,
  taskId: string,
  attachOnly = false,
  host = { connectProcess, processStamp: pinkHost.processStamp },
) {
  const options = {
    ...input,
    pink: await realpath(input.pink),
    project: await realpath(input.project),
  };
  const use = await claimInstallation(options.pink, taskId);
  let browser: Browser | undefined;
  let trackingOnly = false;
  let installing: Promise<unknown> | undefined;
  let removeWatch: (() => Promise<unknown>) | undefined;
  async function disconnect(settled: boolean, primary?: { stage: string; error: unknown }) {
    const failures: { stage: string; error: unknown }[] = [];
    const record = (stage: string) => (error: unknown) => {
      failures.push({ stage, error });
    };
    // The install may have reached the page before cancellation. Even if its
    // acknowledgement times out, still attempt removal, disconnect and release.
    const pending = installing;
    if (pending)
      await connectionStep("确认监听安装结果", () => pending.catch(() => {}), cleanupTimeout).catch(
        record("确认监听安装"),
      );
    if (removeWatch)
      await connectionStep("移除工作台编辑监听", removeWatch, cleanupTimeout).catch(
        record("移除监听"),
      );
    const connection = browser;
    if (connection)
      await connectionStep("断开 PinK 控制连接", () => connection.close(), cleanupTimeout).catch(
        record("断开连接"),
      );
    if (settled)
      await use
        .release(primary || failures.length || trackingOnly ? "unused" : "settled")
        .catch(record("释放使用权"));
    else if (!failures.length) return use.release("unresolved");

    if (!failures.length) return;
    if (primary) failures.unshift(primary);
    if (failures.length === 1) throw failures[0].error;
    throw new AggregateError(
      failures.map(({ error }) => error),
      "PinK 清理连接时出错，失败步骤包括 " + failures.map(({ stage }) => stage).join("、"),
      { cause: failures[0].error },
    );
  }
  try {
    signal.throwIfAborted();
    const source = input.continuation;
    if (source) {
      await use.verifyPrevious(source);
      const expected = source.instance;
      if (!sameCanonicalPath(expected.executable, options.pink) ||
          !sameCanonicalPath(expected.projectPath, options.project) || expected.port !== options.port)
        throw Error("接续程序、工程或端口与上一步不一致");
    }
    const connection = await host.connectProcess(options, signal, attachOnly || !!source);
    browser = connection.browser;
    signal.throwIfAborted();
    const { pid, mode, startedAt, endpoint } = connection;
    if (source && (mode !== "attached" || source.instance.pid !== pid ||
        source.instance.startedAt !== startedAt))
      throw Error("原 PinK 进程已变化，禁止接续");
    onLaunch({ pid, mode, startedAt, endpoint, useId: use.useId });
    const page = await findWindow(browser, options.project, signal, options.pink);
    const identity = await connectionStep(
      "复核 PinK 窗口身份",
      () => assertWindowIdentity(page, options.project, options.pink),
      windowTimeout,
      signal,
    );
    if (!Number.isInteger(identity.windowId)) throw new Error("缺少唯一 PinK 窗口标识");
    if (source && source.instance.windowId !== identity.windowId)
      throw Error("原 PinK 窗口已变化，禁止接续");
    const instance = { pid, startedAt, project: options.project, windowId: identity.windowId! };
    const checkProcess = async () => {
      if ((await host.processStamp(pid, options.port)) !== startedAt)
        throw new Error("原 PinK 进程身份已变化");
    };
    await connectionStep("复核 PinK 进程", checkProcess, windowTimeout, signal);
    // Let the write finish before any cancellation cleanup touches the same file.
    signal.throwIfAborted();
    await use.bind(instance);
    let dialogBlocker: PinkDialogError | undefined;
    const observe = async (action: "install" | "verify" | "remove", tracking = false) => {
      const issue = await page.evaluate(observeWorkbench, { id: use.useId, action });
      if (issue === "workspace-trust" || issue === "workbench-dialog") {
        dialogBlocker = new PinkDialogError(issue);
        if (!tracking) throw dialogBlocker;
      }
      return issue;
    };
    const problem = await connectionStep(
      "安装工作台编辑监听",
      () => {
        installing = observe("install");
        removeWatch = () => observe("remove");
        return installing;
      },
      windowTimeout,
      signal,
    );
    signal.throwIfAborted();
    if (problem) throw new Error(problem + "，请人工处理后重新预览");
    let closing: Promise<void> | undefined;
    let invalid = false;
    let inputBlocked = false;
    const inspect = async (beforeInput: boolean) => {
      if (closing || invalid) throw new Error("本轮 PinK 连接已释放或失效");
      try {
        if (beforeInput) await checkProcess();
        await use.verify();
        const current = await assertWindowIdentity(page, options.project, options.pink);
        const problem = await observe("verify", true);
        if (current.windowId !== instance.windowId || closing || invalid)
          throw new Error("原 PinK 窗口身份已变化");
        if (problem) inputBlocked = true;
        return { current, problem };
      } catch (error) {
        invalid = true;
        throw error;
      }
    };
    const verify = async (beforeInput = false) => {
      if (inputBlocked) throw new Error("本轮 PinK 连接已释放或失效");
      const { current, problem } = await inspect(beforeInput);
      if (inputBlocked) throw dialogBlocker ?? new Error(problem || "原窗口不再允许输入");
      return current;
    };
    // Only an already associated native receipt can use this read path.
    // Losing input authority is permanent and cannot issue a continuation.
    const verifyTaskSource = async () => {
      await inspect(true);
      if (inputBlocked) trackingOnly = true;
    };
    guards.set(page, () => verify(true));
    const verifyFinalWindow = async () => {
      if (invalid || (inputBlocked && !trackingOnly))
        throw dialogBlocker ?? new Error("本轮 PinK 连接已失效");
      await connectionStep("收尾核对 PinK 进程", checkProcess, windowTimeout);
      const current = await connectionStep(
        "收尾核对 PinK 窗口",
        () => assertWindowIdentity(page, options.project, options.pink),
        windowTimeout,
      );
      if (
        current.windowId !== instance.windowId ||
        ((await connectionStep("收尾核对人工操作", () => observe("verify", trackingOnly), windowTimeout)) &&
          !trackingOnly)
      )
        throw new Error("PinK 收尾时窗口或人工操作状态发生变化");
    };
    const finish = async (settled: boolean) => {
      try {
        if (settled) await verifyFinalWindow();
      } catch (error) {
        await disconnect(true, { stage: "收尾核验", error });
        throw error;
      }
      await disconnect(settled);
    };
    return {
      pid,
      startedAt,
      mode,
      endpoint,
      page,
      identity,
      verify,
      verifyTaskSource,
      finish(settled: boolean) {
        return (closing ??= finish(settled));
      },
    };
  } catch (error) {
    // No session has been handed to a business caller yet.
    await disconnect(true, { stage: "接入", error });
    throw error;
  }
}

/** Prepare the same editor session the executor will attach to when a run starts. */
export async function launchPinkForAutomation(app: string, projectPath: string) {
  const target = await resolvePinkTarget(app, projectPath);
  const signal = AbortSignal.timeout(120_000);
  const session = await startSession(
    { ...target, port: defaultPinkDebugPort },
    signal,
    () => {},
    "launch",
  );
  await session.finish(true);
  return { pid: session.pid, mode: session.mode };
}
