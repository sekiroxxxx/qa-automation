import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import type { Browser, Page } from "playwright-core";
import { ExecutionContext } from "../executor/configuration-context.js";
import { Builder } from "../executor/builder.js";
import { Cdp } from "../executor/cdp.js";
import {
  ConfigurationOperations,
  type ConfigurationPort,
} from "../executor/configuration-operations.js";
import { ConfigurationRunSession } from "../executor/configuration-run-session.js";
import { startSession, verifyPageUse } from "./session.js";
import type { SuiteContinuation } from "@qa/automation-contracts";

// Only process discovery and the external renderer are simulated. Use the
// production installation claim, identity checks, guards and worker cleanup.
async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pink-use-")));
  const homeKey = process.platform === "win32" ? "USERPROFILE" : "HOME";
  const original = process.env[homeKey];
  process.env[homeKey] = root;
  t.after(async () => {
    if (original === undefined) delete process.env[homeKey];
    else process.env[homeKey] = original;
    await rm(root, { recursive: true, force: true });
  });
  assert.equal(homedir(), root);
  const pink = join(root, "PinK"),
    project = join(root, "project"),
    other = join(root, "other");
  await writeFile(pink, "");
  await mkdir(project);
  await mkdir(other);
  const state = {
    pid: 45,
    startedAt: "first",
    windowId: 7,
    project,
    dirty: false,
    quickInput: false,
    launches: 0,
    attachOnly: false,
    disconnected: 0,
  };
  const events = new Map<string, (event: object) => void>();
  const window = {
    vscode: {
      process: { execPath: pink },
      context: {
        configuration: () => ({
          windowId: state.windowId,
          workspace: {
            uri: {
              scheme: "file",
              path:
                process.platform === "win32"
                  ? "/" + state.project.replaceAll("\\", "/")
                  : state.project,
            },
          },
        }),
      },
    },
    addEventListener(name: string, handler: (event: object) => void) {
      events.set(name, handler);
    },
  };
  const document = {
    querySelector: () => state.dirty,
    querySelectorAll: () => state.quickInput ? [{ getClientRects: () => [{}], matches: () => false }] : [],
  };
  const host = {
    async connectProcess(_options: unknown, _signal: AbortSignal, attachOnly: boolean) {
      state.attachOnly = attachOnly;
      const page = {
        url: () => "file:///app/workbench.html",
        getByRole: () => ({ getAttribute: async () => "true" }),
        locator: () => ({
          count: async () => 1,
          isVisible: async () => true,
          filter: () => ({ all: async () => [{ getAttribute: () => "fixture" }] }),
        }),
        evaluate: (fn: Function, arg: unknown) =>
          runInNewContext("(" + fn.toString() + ")(arg)", {
            window,
            document,
            AbortController,
            arg,
          }),
      } as unknown as Page;
      const browser = {
        contexts: () => [{ pages: () => [page] }],
        async close() {
          state.disconnected++;
        },
      } as unknown as Browser;
      return {
        browser,
        endpoint: "offline",
        pid: state.pid,
        startedAt: state.startedAt,
        mode: state.launches++ ? ("attached" as const) : ("started" as const),
      };
    },
    async processStamp() {
      return state.startedAt;
    },
  };
  const uses: string[] = [];
  const acquire = (id: string, path = project, continuation?: SuiteContinuation) =>
    startSession(
      { pink, project: path, port: 9222, continuation },
      new AbortController().signal,
      (info) => uses.push(info.useId),
      id,
      false,
      host,
    );
  const contender = () =>
    spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import {claimInstallation} from "${new URL("./installation-use.js", import.meta.url).href}";
     import {homedir} from "node:os";
     if (homedir() !== process.argv[1]) throw new Error("temporary home required");
     await claimInstallation(process.argv[2], "other-process");`,
        root,
        pink,
      ],
      { encoding: "utf8" },
    );
  return { acquire, state, other, contender, uses, events, window };
}

for (const interference of ["search", "quick-input"]) {
  test("task source stays readable without renewed control after " + interference, async (t) => {
    const { acquire, state, events } = await fixture(t);
    const owned = await acquire("submitted");
    if (interference === "search") events.get("input")!({ isTrusted: true });
    else state.quickInput = true;
    await owned.verifyTaskSource();
    state.quickInput = false;
    await assert.rejects(verifyPageUse(owned.page));
    await owned.verifyTaskSource();
    await owned.finish(true);
    await assert.rejects(owned.verifyTaskSource());
    await assert.rejects(acquire("follow", state.project, {
      fromTaskId: "submitted", fromStepId: "web", instance: {
        pid: owned.pid, startedAt: owned.startedAt, windowId: state.windowId,
        projectPath: state.project, executable: owned.identity.executable, port: 9222,
      },
    }), /释放记录/);
    await (await acquire("fresh")).finish(true);
  });
}

for (const change of ["process", "window", "project", "reload"]) {
  test("task source cannot survive changed " + change, async (t) => {
    const { acquire, state, events, other, window, uses } = await fixture(t);
    const session = await acquire("submitted");
    events.get("input")!({ isTrusted: true });
    await assert.rejects(session.verify(true));
    await session.verifyTaskSource();
    if (change === "process") state.startedAt = "replacement";
    if (change === "window") state.windowId++;
    if (change === "project") state.project = other;
    if (change === "reload") Reflect.deleteProperty(window, Symbol.for("pink-qa-" + uses[0]));
    await assert.rejects(session.verifyTaskSource());
    await assert.rejects(session.finish(false), { code: "PINK_USAGE_UNRESOLVED" });
    await assert.rejects(acquire("other"), /正在使用/);
  });
}

test("suite continuation verifies the released task and the live process/window", async (t) => {
  const { acquire, state, events } = await fixture(t);
  const first = await acquire("editor");
  await first.finish(true);
  const instance = { executable: first.identity.executable, projectPath: first.identity.project,
    pid: first.pid, startedAt: first.startedAt, windowId: first.identity.windowId!, port: 9222 };
  const source = { fromTaskId: "editor", fromStepId: "check", instance };
  const resume = (s = source) => acquire("build", state.project, s);
  await assert.rejects(resume({ ...source, fromTaskId: "foreign" }), /释放记录/);
  await assert.rejects(resume({ ...source, instance: { ...instance, port: 9333 } }), /端口/);
  assert.equal(state.launches, 1);
  state.startedAt = "reopened";
  await assert.rejects(resume(), /进程已变化/);
  assert.equal(state.attachOnly, true);
  state.startedAt = instance.startedAt;
  state.windowId++;
  await assert.rejects(resume(), /窗口已变化/);
  state.windowId--;
  const second = await resume();
  await second.finish(true);
  await assert.rejects(resume(), /释放记录/);
  const other = await acquire("unrelated");
  events.get("input")!({ isTrusted: true });
  await assert.rejects(other.finish(true));
  await assert.rejects(resume({ ...source, fromTaskId: "build" }), /释放记录/);
});

test("a steps worker hands the same verified instance to a separate history consumer after cleanup", async (t) => {
  const { acquire, state, other, uses, contender } = await fixture(t);
  const first = await acquire("build");
  const run = new ConfigurationRunSession();
  const context = new ExecutionContext(first.identity, first.verify);
  const form = context.bind("web-desktop", "Web", 1, async () => ({ title: "Web", generation: 1 }));
  const operations = new ConfigurationOperations(
    form,
    {
      read: async () => ({ kind: "string", value: "fixture", disabled: false, selector: "#name" }),
    } as unknown as ConfigurationPort,
    async () => form,
  );
  assert.equal((await operations.read("name")).value, "fixture");
  run.ownContext(context);
  run.ownBuilder("builder", {
    close: async () => {
      await assert.rejects(acquire("history", other), /正在使用/);
      assert.match(contender().stderr, /正在使用/);
    },
  });
  run.ownBrowser({ close: () => first.finish(true) });
  await run.finish(async () => {});
  assert.ok(run.cleanup.every((item) => item.outcome === "passed"));
  const second = await acquire("history");
  assert.equal(second.pid, first.pid);
  assert.equal(second.mode, "attached");
  assert.notEqual(second.page, first.page);
  assert.notEqual(uses[0], uses[1]);
  await assert.rejects(verifyPageUse(first.page), /已释放/);
  await first.finish(true);
  await assert.rejects(acquire("third"), /正在使用/);
  await assert.rejects(operations.read("name"), /失效/);
  t.mock.method(globalThis, "fetch", async () =>
    Response.json([
      {
        type: "iframe",
        url: "https://fixture/?extensionId=SUD.pink-builder&id=fixture",
        webSocketDebuggerUrl: "offline",
      },
    ]),
  );
  t.mock.method(Cdp, "connect", async () => ({
    evaluate: async () => ({
      activeFrames: 1,
      pendingFrames: 0,
      readyState: "complete",
      uiReady: true,
    }),
    dom: async (fn: Function) =>
      fn({ querySelector: (selector: string) => selector === ".pk-build-inner" }),
    close() {},
  }));
  const history = await Builder.open(
    second.page,
    second.endpoint,
    new AbortController().signal,
    "X-Device",
    1000,
    true,
  );
  assert.equal(await history.isHistoryOpen(), true);
  await history.close();
  await second.finish(true);
  assert.equal(state.disconnected, 2);
});

test("a dead worker cannot silently surrender the installation", async (t) => {
  const { acquire, state, contender } = await fixture(t);
  const child = contender();
  assert.equal(child.status, 0, child.stderr);
  await assert.rejects(acquire("next"), /收尾未确认/);
  assert.equal(state.launches, 0);
});

test("unresolved business retains the claim even after a second finish or restart", async (t) => {
  const { acquire, state } = await fixture(t);
  const first = await acquire("pending");
  const pending = { code: "PINK_USAGE_UNRESOLVED" };
  await assert.rejects(first.finish(false), pending);
  await assert.rejects(first.finish(true), pending);
  state.startedAt = "replacement";
  await assert.rejects(acquire("next"), /收尾未确认/);
  assert.equal(state.launches, 1);
  assert.equal(state.disconnected, 1);
});

for (const reason of ["project", "process", "edit"]) {
  test("an invalid session stops after " + reason + " and permits a fresh task", async (t) => {
    const { acquire, state, other, events } = await fixture(t);
    const first = await acquire("first");
    if (reason === "project") state.project = other;
    if (reason === "process") state.startedAt = "replacement";
    if (reason === "edit") events.get("input")!({ isTrusted: true });
    await assert.rejects(verifyPageUse(first.page));
    await assert.rejects(first.finish(true), /已失效/);
    const next = await acquire("next", state.project);
    await assert.rejects(verifyPageUse(first.page), /已释放/);
    await next.finish(true);
  });
}

test("uncommitted editor changes and PID reuse prevent attaching for input", async (t) => {
  const { acquire, state } = await fixture(t);
  state.dirty = true;
  await assert.rejects(acquire("dirty"), /未保存/);
  state.dirty = false;
  const clean = await acquire("clean");
  state.startedAt = "same PID another process";
  await assert.rejects(verifyPageUse(clean.page), /进程身份已变化/);
  await assert.rejects(clean.finish(true), /已失效/);
});
