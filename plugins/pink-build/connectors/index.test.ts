import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import type { Browser } from "playwright-core";
import { pinkHost } from "./host.js";
import { defaultPinkDebugPort, openPink, PinkDialogError, type PinkLaunch } from "./index.js";
import { readPinkProduct } from "./pink-installation.js";
import { beforeSession } from "./step.js";

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function dialog({
  title = "private-project-name",
  button = "private-action",
  shield = false,
  trustLink = false,
  hidden = false,
  monaco = true,
} = {}) {
  const field = (textContent: string) => ({
    getClientRects: () => [{}],
    textContent,
    click: () => assert.fail("unexpected dialog action"),
  });
  return {
    getClientRects: () => (hidden ? [] : [{}]),
    matches: (selector: string) => monaco && selector === ".monaco-dialog-box",
    querySelector(selector: string) {
      if (selector === ".dialog-message-text") return field(title);
      if (selector === ".dialog-icon.codicon-shield" && shield) return field("");
      if (
        selector === '.dialog-message-body a[data-href="https://aka.ms/vscode-workspace-trust"]' &&
        trustLink
      )
        return field("private-link-label");
      return null;
    },
    querySelectorAll: (selector: string) =>
      selector === ".dialog-buttons .monaco-button" ? [field(button)] : [],
  };
}

// Only OS, CDP and renderer observations are simulated. Use the real admission
// decision, installation resolver, exclusive claim, window checks and cleanup.
async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pink-connector-")));
  const key = process.platform === "win32" ? "USERPROFILE" : "HOME";
  const original = process.env[key];
  process.env[key] = root;
  t.after(async () => {
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
    await rm(root, { recursive: true, force: true });
  });
  assert.equal(homedir(), root);
  const mac = process.platform === "darwin";
  const pink = join(root, mac ? "QA build.app" : "QA build");
  const bin = mac ? join(pink, "Contents", "MacOS") : pink;
  const executable = join(bin, mac ? "PinK" : "PinK.exe");
  const resources = mac
    ? join(pink, "Contents", "Resources", "app")
    : join(pink, "resources", "app");
  const productFile = join(resources, "product.json");
  await mkdir(resources, { recursive: true });
  await writeFile(productFile, JSON.stringify({ nameShort: "PinK", pinkVersion: "fixture" }));
  await mkdir(bin, { recursive: true });
  await writeFile(executable, "", { mode: 0o700 });
  if (mac)
    await writeFile(
      join(pink, "Contents", "Info.plist"),
      '<plist version="1.0"><dict><key>CFBundleExecutable</key><string>PinK</string></dict></plist>',
    );
  const project = join(root, "QA project");
  await mkdir(project);
  const controller = new AbortController();
  const target = { pink, project, taskId: "first", signal: controller.signal };
  const calls: string[] = [];
  const hooks: {
    connect?: () => Promise<void>;
    afterEvaluate?: (action: string, result: unknown) => Promise<void>;
    disconnect?: () => Promise<void>;
  } = {};
  const pid = 37;
  const state = {
    owner: pid as number | undefined,
    running: true,
    startedAt: "original",
    windowId: 8,
    dialogs: [] as ReturnType<typeof dialog>[],
    duplicate: false,
    launches: 0,
    connections: 0,
    disconnects: 0,
  };
  const path = process.platform === "win32" ? "/" + project.replaceAll("\\", "/") : project;
  const window = Object.assign(new EventTarget(), {
    vscode: {
      process: { execPath: executable },
      context: {
        configuration: () => ({
          windowId: state.windowId,
          workspace: { uri: { scheme: "file", path } },
        }),
      },
    },
  });
  const document = {
    readyState: "complete",
    querySelector: () => null,
    querySelectorAll: () => state.dialogs,
  };
  t.mock.method(pinkHost, "mainProcesses", async () =>
    state.running ? [{ ProcessId: pid, ExecutablePath: executable }] : [],
  );
  t.mock.method(pinkHost, "portOwner", async () => state.owner);
  t.mock.method(pinkHost, "processStamp", async (id: number, port?: number) => {
    if (port !== undefined && state.owner !== id) throw new Error("端口归属已变化");
    return state.startedAt;
  });
  t.mock.method(pinkHost, "launchPink", async (app: string, folder: string, port: number) => {
    state.launches++;
    assert.equal(app, executable);
    assert.equal(folder, project);
    assert.equal(port, defaultPinkDebugPort);
    state.running = true;
    state.owner = pid;
    return pid;
  });
  t.mock.method(pinkHost, "waitForMainWindow", async () => {});
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ Browser: "fixture", webSocketDebuggerUrl: "offline" }),
  );
  t.mock.method(pinkHost, "connectWorkbench", async () => {
    state.connections++;
    await hooks.connect?.();
    const page = {
      url: () => "file:///workbench.html",
      async evaluate(fn: Function, arg?: { action: string }) {
        const action = arg?.action ?? "read";
        calls.push(action);
        const result = runInNewContext("(" + fn.toString() + ")(arg)", {
          arg,
          window,
          document,
          AbortController,
        });
        await hooks.afterEvaluate?.(action, result);
        return result;
      },
    };
    return {
      contexts: () => [{ pages: () => (state.duplicate ? [page, { ...page }] : [page]) }],
      async close() {
        state.disconnects++;
        await hooks.disconnect?.();
      },
    } as unknown as Browser;
  });
  return { target, controller, executable, productFile, state, pid, hooks, calls, window };
}

test("suite attach refuses a changed product before acquiring the installation", async t => {
  const { target, productFile, executable, state } = await fixture(t);
  const expectedInstallation = await readPinkProduct({ productFile, executable });
  await writeFile(productFile, JSON.stringify({ nameShort: "PinK", pinkVersion: "replacement" }));
  await assert.rejects(openPink({ ...target, expectedInstallation }), error => {
    assert.equal(beforeSession(error, target.signal).pending, false);
    return /安装与预览不符/.test(String(error));
  });
  assert.equal(state.connections, 0);
  assert.equal(state.launches, 0);
});

for (const failedCleanup of [false, true]) {
  test("suite attach cancelled during real window polling, disconnect failure=" + failedCleanup,
    { timeout: 5000 }, async t => {
      const { target, controller, state, hooks } = await fixture(t);
      hooks.afterEvaluate = async (action, result) => {
        assert.equal(action, "read");
        Object.assign(result as object, { available: false });
        // Leave the observation first, then abort during waitFor's timer.
        setImmediate(() => controller.abort(Error("cancel while waiting")));
      };
      if (failedCleanup) hooks.disconnect = async () => { throw Error("disconnect failed"); };
      await assert.rejects(openPink({ ...target, attachOnly: true }), error => {
        const handoff = beforeSession(error, target.signal);
        assert.equal(handoff.pending, failedCleanup);
        assert.equal(handoff.released, !failedCleanup);
        assert.equal(handoff.instance, undefined);
        return failedCleanup ? error instanceof AggregateError : error === controller.signal.reason;
      });
      assert.equal(state.disconnects, 1);
      assert.equal(state.launches, 0);
      hooks.afterEvaluate = hooks.disconnect = undefined;
      // No business input was possible. Only a fresh, independently checked use is allowed.
      const fresh = await openPink({ ...target, signal: new AbortController().signal, taskId: "fresh", attachOnly: true });
      await fresh.finish(true);
    });
}

test("suite attach cannot replace an unresolved business use even after disconnect failure", async t => {
  const { target, hooks, state } = await fixture(t);
  const original = await openPink({ ...target, attachOnly: true });
  hooks.disconnect = async () => { throw Error("disconnect failed"); };
  await assert.rejects(original.finish(false), /disconnect failed/);
  await assert.rejects(openPink({ ...target, taskId: "other", attachOnly: true }), /正在使用|未确认/);
  assert.equal(state.connections, 1);
});

for (const at of [1, 2, 3]) {
  test("cancel during window acquisition before reply " + at, { timeout: 5000 }, async (t) => {
    const { target, controller, state, hooks, calls, window } = await fixture(t);
    hooks.afterEvaluate = async () => {
      if (calls.length === at) controller.abort(new Error("cancelled during observation"));
    };
    await assert.rejects(openPink({ ...target, attachOnly: true }), /cancelled during observation/);
    assert.deepEqual(
      calls,
      at === 3 ? ["read", "read", "install", "remove"] : Array(at).fill("read"),
    );
    assert.equal(getEventListeners(window, "input").length, 0);
    assert.equal(getEventListeners(target.signal, "abort").length, 0);
    assert.equal(state.disconnects, 1);
    assert.equal(state.launches, 0);
    const next = await openPink({
      ...target,
      attachOnly: true,
      signal: new AbortController().signal,
    });
    await next.finish(true);
  });
}

for (const late of ["resolve", "reject"] as const) {
  test(
    "a stalled read cannot delay cancellation or resume on late " + late,
    { timeout: 5000 },
    async (t) => {
      const { target, controller, state, hooks, calls } = await fixture(t);
      const waiting = deferred();
      const reply = deferred();
      hooks.afterEvaluate = async () => {
        waiting.resolve();
        await reply.promise;
      };
      const opening = openPink({ ...target, attachOnly: true });
      await waiting.promise;
      controller.abort();
      await assert.rejects(opening, { name: "AbortError" });
      assert.equal(state.disconnects, 1);
      hooks.afterEvaluate = undefined;
      const next = await openPink({
        ...target,
        attachOnly: true,
        signal: new AbortController().signal,
      });
      const before = calls.slice();
      if (late === "reject") reply.reject(new Error("late rejection"));
      else reply.resolve();
      await new Promise(setImmediate);
      assert.deepEqual(calls, before);
      await next.verify(true);
      await next.finish(true);
      assert.equal(state.disconnects, 2);
    },
  );
}

test("a late browser is disconnected before any launch callback or observation", async (t) => {
  const { target, controller, state, hooks, calls } = await fixture(t);
  hooks.connect = async () => controller.abort();
  await assert.rejects(
    openPink({ ...target, attachOnly: true, onLaunch: () => assert.fail("unexpected callback") }),
    { name: "AbortError" },
  );
  assert.equal(state.disconnects, 1);
  assert.deepEqual(calls, []);
});

test("after acquisition a stop leaves the session available for caller-owned cleanup", async (t) => {
  const { target, controller, state, window } = await fixture(t);
  const session = await openPink(target);
  controller.abort();
  assert.equal(state.disconnects, 0);
  assert.equal(getEventListeners(window, "input").length, 1);
  await session.verify(true);
  await session.finish(true);
  assert.equal(state.disconnects, 1);
  assert.equal(getEventListeners(window, "input").length, 0);
});

test(
  "a stalled window read respects its deadline even without an external stop",
  { timeout: 5000 },
  async (t) => {
    const { target, hooks, state } = await fixture(t);
    const waiting = deferred();
    hooks.afterEvaluate = async () => {
      waiting.resolve();
      await new Promise<void>(() => {});
    };
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const opening = openPink(target);
    await waiting.promise;
    t.mock.timers.tick(60_000);
    await assert.rejects(opening, /等待超时.*工作台窗口/);
    assert.equal(state.disconnects, 1);
  },
);

for (const pending of ["install", "remove", "disconnect"]) {
  test(
    "cancelled " + pending + " reports cleanup failure without holding a business claim",
    { timeout: 5000 },
    async (t) => {
      const { target, hooks, controller, state } = await fixture(t);
      const waiting = deferred();
      const reply = deferred();
      const delay = async (stage: string) => {
        if (stage === "install") controller.abort();
        if (pending === stage) {
          waiting.resolve();
          await reply.promise;
        }
      };
      hooks.afterEvaluate = delay;
      hooks.disconnect = () => delay("disconnect");
      const retry = () =>
        openPink({ ...target, signal: new AbortController().signal, attachOnly: true });
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const opening = openPink(target);
      await waiting.promise;
      await assert.rejects(retry(), /正在使用/);
      t.mock.timers.tick(60_000);
      await assert.rejects(
        opening,
        (error) =>
          error instanceof AggregateError &&
          error.cause === controller.signal.reason &&
          /清理连接时出错/.test(error.message),
      );
      hooks.afterEvaluate = hooks.disconnect = undefined;
      const next = await retry();
      reply.resolve();
      await new Promise(setImmediate);
      await assert.rejects(retry(), /正在使用/);
      await next.finish(true);
      assert.equal(state.connections, 2);
      assert.equal(state.disconnects, 2);
    },
  );
}

test("a cancelled launch before any business access permits a fresh attachment", async (t) => {
  const { target, controller, state, pid } = await fixture(t);
  state.running = false;
  state.owner = undefined;
  t.mock.method(pinkHost, "launchPink", async () => {
    controller.abort();
    return pid;
  });
  await assert.rejects(openPink(target), { name: "AbortError" });
  assert.equal(state.connections, 0);
  state.running = true;
  state.owner = pid;
  const next = await openPink({
    ...target,
    signal: new AbortController().signal,
    attachOnly: true,
  });
  await next.finish(true);
});

test("manual restart permits a fresh task but attach-only never starts a missing instance", async (t) => {
  const { target, state } = await fixture(t);
  const attach = () => openPink({ ...target, taskId: "reader", attachOnly: true });
  await (await attach()).finish(true);
  state.startedAt = "manual restart";
  const restarted = await openPink({ ...target, taskId: "after-restart" });
  assert.equal(restarted.startedAt, state.startedAt);
  assert.equal(restarted.mode, "attached");
  await restarted.finish(true);
  state.owner = undefined;
  state.running = false;
  await assert.rejects(attach(), /不能启动新实例/);
  assert.equal(state.launches, 0);
  state.startedAt = "controlled restart";
  const fresh = await openPink({ ...target, taskId: "new-task", attachOnly: false });
  assert.equal(fresh.mode, "started");
  await fresh.finish(true);
  const next = await attach();
  assert.equal(next.mode, "attached");
  assert.equal(next.startedAt, fresh.startedAt);
  await next.finish(true);
  assert.equal(state.launches, 1);
});

test("two independent readers run the published example on the same existing instance", async (t) => {
  const { target, state, pid, executable, hooks } = await fixture(t);
  const { inspectExistingPink } = await import(
    new URL("../../connectors/scenarios/usage.mjs", import.meta.url).href
  );
  const result = await inspectExistingPink(target.pink, target.project);
  assert.deepEqual(result.instance, {
    executable,
    project: target.project,
    windowId: state.windowId,
    pid,
    startedAt: state.startedAt,
  });
  assert.deepEqual(result.workbench, { mode: "attached", readyState: "complete" });
  assert.equal(state.launches, 0);
  assert.equal(state.connections, 2);
  assert.equal(state.disconnects, 2);
  const inspect = () => inspectExistingPink(target.pink, target.project);
  state.startedAt = "manual restart";
  state.windowId++;
  assert.equal((await inspect()).instance.startedAt, state.startedAt);
  for (const key of ["windowId", "startedAt"]) {
    hooks.disconnect = async () => {
      hooks.disconnect = undefined;
      if (key === "windowId") state.windowId++;
      else state.startedAt = "different process";
    };
    await assert.rejects(inspect(), { name: "AssertionError" });
  }
  hooks.afterEvaluate = async (_, result) => {
    if (result === "complete") throw new Error("read failed");
  };
  await assert.rejects(inspect(), /read failed/);
  hooks.afterEvaluate = undefined;
  await inspect();
  assert.equal(state.connections, state.disconnects);
  assert.equal(state.launches, 0);
});

test("attach-only, occupied ports, a running product and cancellation never fall back to launch", async (t) => {
  const { target, state, controller } = await fixture(t);
  state.owner = undefined;
  state.running = false;
  await assert.rejects(openPink({ ...target, attachOnly: true }), /不能启动新实例/);
  state.running = true;
  await assert.rejects(openPink(target), /未开放/);
  state.owner = 999;
  await assert.rejects(openPink(target), /未由指定/);
  state.running = false;
  t.mock.method(pinkHost, "portOwner", async () => {
    controller.abort();
    return undefined;
  });
  await assert.rejects(openPink(target), { name: "AbortError" });
  assert.equal(state.launches, 0);
  assert.equal(state.connections, 0);
});

test("an unreadable PinK process blocks launch but not a verified port owner", async (t) => {
  const { target, state, pid, executable } = await fixture(t);
  t.mock.method(pinkHost, "mainProcesses", async () => [
    { ProcessId: 999, ExecutablePath: null },
    ...(state.running ? [{ ProcessId: pid, ExecutablePath: executable }] : []),
  ]);
  state.running = false;
  state.owner = undefined;
  await assert.rejects(openPink(target), /无法读取.*999/);
  state.owner = 999;
  await assert.rejects(openPink(target), /无法读取.*999/);
  state.running = true;
  state.owner = pid;
  await (await openPink(target)).finish(true);
  assert.equal(state.launches, 0);
  assert.equal(state.connections, 1);
});

test("reject invalid inputs before probing the host", async (t) => {
  const { target, executable } = await fixture(t);
  const probe = t.mock.method(pinkHost, "mainProcesses", async () =>
    assert.fail("unexpected probe"),
  );
  for (const port of [1023, 65536, 9222.5, NaN])
    await assert.rejects(openPink({ ...target, port }), /调试端口/);
  await assert.rejects(openPink({ ...target, project: executable }), /工程目录/);
  await assert.rejects(openPink({ ...target, pink: "." }), /绝对路径/);
  await assert.rejects(openPink({ ...target, taskId: " " }), /任务标识/);
  await assert.rejects(openPink({ ...target, attachOnly: 0 as any }), /布尔值/);
  assert.equal(probe.mock.callCount(), 0);
});

test("a different main executable cannot start even beside PinK metadata", async (t) => {
  const { target, state } = await fixture(t);
  state.running = false;
  state.owner = undefined;
  if (process.platform === "darwin") {
    const bare = join(target.project, "PinK");
    await writeFile(bare, "", { mode: 0o700 });
    await assert.rejects(openPink({ ...target, pink: bare }), /PinK.*\.app/);
    await writeFile(join(target.pink, "Contents", "MacOS", "Other"), "", { mode: 0o700 });
    await writeFile(
      join(target.pink, "Contents", "Info.plist"),
      '<plist version="1.0"><dict><key>CFBundleExecutable</key><string>Other</string></dict></plist>',
    );
    await assert.rejects(openPink(target), /PinK.*\.app/);
  } else {
    const other = join(target.pink, "Other.exe");
    await writeFile(other, "");
    await assert.rejects(openPink({ ...target, pink: other }), /PinK\.exe/);
  }
  assert.equal(state.launches, 0);
  assert.equal(state.connections, 0);
});

test("a PinK filename without matching product metadata cannot start or attach", async (t) => {
  const { target, state, productFile } = await fixture(t);
  await rm(productFile);
  await assert.rejects(openPink({ ...target, attachOnly: true }), /product\.json/);
  await writeFile(productFile, JSON.stringify({ nameShort: "Other", pinkVersion: "fixture" }));
  await assert.rejects(openPink({ ...target, attachOnly: true }), /product\.json/);
  state.running = false;
  state.owner = undefined;
  for (const contents of [
    "{}",
    "malformed",
    '{"nameShort":"PinK","pinkVersion":" "}',
    '{"nameShort":"Other","pinkVersion":"fixture"}',
  ]) {
    await writeFile(productFile, contents);
    await assert.rejects(openPink(target), /product\.json/);
  }
  assert.equal(state.launches, 0);
  assert.equal(state.connections, 0);
});

test("sessions stay exclusive and recheck port ownership before input", async (t) => {
  const { target, state, executable, pid } = await fixture(t);
  state.owner = undefined;
  state.running = false;
  const launches: PinkLaunch[] = [];
  const first = await openPink({ ...target, onLaunch: (info) => launches.push(info) });
  assert.equal(first.mode, "started");
  assert.equal(first.pid, pid);
  assert.equal(launches[0].startedAt, first.startedAt);
  const next = { ...target, pink: executable, taskId: "reader", attachOnly: true };
  await assert.rejects(openPink({ ...next, port: 9292 }), /正在使用/);
  await first.finish(true);
  const second = await openPink(next);
  assert.equal(second.mode, "attached");
  assert.notEqual(first.page, second.page);
  await assert.rejects(first.verify(true), /已释放/);
  state.owner = 999;
  await assert.rejects(second.verify(true), /端口归属已变化/);
  await assert.rejects(second.finish(true), /已失效/);
  state.owner = pid;
  await (await openPink(next)).finish(true);
  assert.equal(state.launches, 1);
});

test("ambiguous windows and visible dialogs block access without an automatic retry", async (t) => {
  const { target, state } = await fixture(t);
  state.duplicate = true;
  await assert.rejects(openPink(target), /无法唯一选择/);
  state.duplicate = false;
  state.dialogs = [dialog()];
  await assert.rejects(openPink(target), /待处理的对话框/);
  assert.equal(state.disconnects, 2);
  assert.equal(state.launches, 0);
});

test("trust signals must agree in one visible dialog and only a fixed reason leaves the page", async (t) => {
  const { target, state, hooks, window } = await fixture(t);
  const title = "Do you trust the authors of the files in this folder?";
  const button = "Trust Folder & Continue";
  const markers = { shield: true, trustLink: true };
  const samples = [
    ["workspace-trust", [dialog({ title, button })]],
    ["workspace-trust", [dialog(markers)]],
    ["workbench-dialog", [dialog({ title }), dialog({ button })]],
    ["workbench-dialog", [dialog({ title, button: "Trust Workspace & Continue" })]],
    ["workbench-dialog", [dialog({ shield: true }), dialog({ trustLink: true })]],
    ["workbench-dialog", [dialog({ ...markers, hidden: true }), dialog()]],
    ["workbench-dialog", [dialog({ ...markers, monaco: false })]],
  ] as const;
  for (const [code, dialogs] of samples) {
    state.dialogs = [...dialogs];
    hooks.afterEvaluate = async (action, result) => {
      if (action === "install") assert.equal(result, code);
    };
    await assert.rejects(openPink({ ...target, attachOnly: true }), (error) => {
      assert.ok(error instanceof PinkDialogError);
      assert.equal(error.code, code);
      assert.ok(error.message.includes("[" + code + "]"));
      assert.doesNotMatch(
        error.message + JSON.stringify(error),
        /private-|trust the authors|Continue/,
      );
      return true;
    });
    assert.equal(getEventListeners(window, "input").length, 0);
  }
  assert.equal(state.disconnects, samples.length);
  assert.equal(state.launches, 0);
  hooks.afterEvaluate = undefined;
  state.dialogs = [dialog({ ...markers, hidden: true })];
  await (await openPink(target)).finish(true);
});

for (const stage of ["verify", "finish"]) {
  test(
    "workspace trust detected at " + stage + " fails the run but permits fresh verification",
    async (t) => {
      const { target, state, window } = await fixture(t);
      const session = await openPink(target);
      state.dialogs = [dialog({ shield: true, trustLink: true })];
      const blocked = (error: unknown) =>
        error instanceof PinkDialogError && error.code === "workspace-trust";
      if (stage === "verify") {
        await assert.rejects(session.verify(true), blocked);
        state.dialogs = [];
      }
      await assert.rejects(session.finish(true), blocked);
      assert.equal(getEventListeners(window, "input").length, 0);
      assert.equal(state.disconnects, 1);
      if (stage === "finish") await assert.rejects(openPink(target), blocked);
      state.dialogs = [];
      await (await openPink({ ...target, attachOnly: true })).finish(true);
    },
  );
}

for (const settled of [true, false]) {
  test("disconnect errors are distinct from business holds, settled=" + settled, async (t) => {
    const { target, hooks } = await fixture(t);
    const session = await openPink(target);
    const failure = new Error("disconnect failed");
    hooks.disconnect = async () => {
      throw failure;
    };
    await assert.rejects(session.finish(settled), (error) => error === failure);
    hooks.disconnect = undefined;
    if (settled) await (await openPink(target)).finish(true);
    else await assert.rejects(openPink(target), /收尾未确认/);
  });
}

test("a closed window fails final verification without holding a settled installation", async (t) => {
  const { target, hooks, state } = await fixture(t);
  const session = await openPink(target);
  const closed = new Error("window closed");
  const removal = new Error("remove failed");
  hooks.afterEvaluate = async (action) => {
    throw action === "remove" ? removal : closed;
  };
  await assert.rejects(session.finish(true), (error) => {
    assert.ok(error instanceof AggregateError && error.cause === closed);
    assert.deepEqual(error.errors, [closed, removal]);
    return true;
  });
  assert.equal(state.disconnects, 1);
  hooks.afterEvaluate = undefined;
  await (await openPink(target)).finish(true);
});
