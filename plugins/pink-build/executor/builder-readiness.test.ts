import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import type { Page } from "playwright-core";
import { Builder } from "./builder.js";
import { Cdp } from "./cdp.js";
import { ConfigurationOperationError } from "./configuration-context.js";

// Simulated Webview documents and input delivery; Builder readiness, probe and baseline are real.
async function fixture(t: TestContext) {
  if (!globalThis.CSS) Object.assign(globalThis, { CSS: { escape: (s: string) => s } });
  const signal = new AbortController();
  let clicks = 0,
    installs = 0,
    sequence = 0;
  let afterInput: (() => void) | undefined;
  class Button {
    disabled = false;
    constructor(readonly ownerDocument: ReturnType<typeof makeDocument>) {}
    get innerText() {
      return this.ownerDocument.history ? "Build & Package Results" : "View build history";
    }
    getClientRects() {
      return [{}];
    }
    getAttribute() {
      return null;
    }
    contains(element: unknown) {
      return element === this;
    }
    scrollIntoView() {}
    getBoundingClientRect() {
      return { left: 10, top: 10, width: 80, height: 20 };
    }
  }
  function makeDocument(id: number) {
    const listeners = new Set<(event: { data: unknown }) => void>();
    const visible = { getClientRects: () => [{}] };
    const list = { ...visible, textContent: "No build tasks" };
    const search = { ...visible, value: "" };
    const filter = { ...visible, textContent: "All Platforms" };
    const doc = {
      id,
      history: false,
      list,
      search,
      filter,
      readyState: "complete",
      listeners,
      defaultView: {
        HTMLButtonElement: Button,
        getComputedStyle: () => ({ visibility: "visible", pointerEvents: "auto" }),
        addEventListener: (_name: string, listener: (event: { data: unknown }) => void) => {
          installs++;
          listeners.add(listener);
        },
        removeEventListener: (_name: string, listener: (event: { data: unknown }) => void) =>
          listeners.delete(listener),
      },
      querySelector: () => null,
      querySelectorAll: (selector: string): unknown[] => {
        if (selector === "button") return [button];
        if (!doc.history) return [];
        if (selector === ".pk-build-inner") return [list];
        if (selector === "input[placeholder]") return [search];
        if (selector === 'button[data-slot="dropdown-menu-trigger"]:not([aria-label])')
          return [filter];
        return [];
      },
      elementFromPoint: () => button,
    };
    const button = new Button(doc);
    return doc;
  }
  let active = makeDocument(124),
    pending: ReturnType<typeof makeDocument> | undefined;
  function reply(id: number, result: unknown[] = []) {
    for (const listener of active.listeners)
      listener({
        data: { source: "host", kind: "response", ok: true, id: `webview:${id}`, result },
      });
  }
  let activeFrames = 1;
  const frame = {
    get contentDocument() {
      return active;
    },
    getClientRects: () => [{}],
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
    clientLeft: 0,
    clientTop: 0,
    get ownerDocument() {
      return outer;
    },
  };
  const outer = {
    querySelector: (selector: string) => (selector === "#active-frame" ? frame : null),
    querySelectorAll: (selector: string): unknown[] =>
      selector === "#active-frame"
        ? Array(activeFrames).fill(frame)
        : selector === "#pending-frame"
          ? pending
            ? [{ contentDocument: pending }]
            : []
          : selector === "iframe"
            ? [frame]
            : [],
    defaultView: { getComputedStyle: () => ({ visibility: "visible" }) },
    elementFromPoint: () => frame,
  };
  function evaluate(fn: (...args: never[]) => unknown, args: unknown[], doc: unknown) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
    Object.defineProperty(globalThis, "document", { value: doc, configurable: true });
    try {
      return structuredClone(fn(...(args as never[])));
    } finally {
      if (previous) Object.defineProperty(globalThis, "document", previous);
      else Reflect.deleteProperty(globalThis, "document");
    }
  }
  // Exercise production CDP serialization, including the per-call builderDocument proxy.
  const cdp = Object.assign(Object.create(Cdp.prototype), {
    evaluateExpression: async (expression: string) =>
      structuredClone(runInNewContext(expression, { document: outer, CSS: globalThis.CSS })),
    contentDocumentNode: async () => active.id,
    close: () => {},
  });
  const page = {
    getByRole: () => ({ getAttribute: async () => "true" }),
    locator: () => ({
      count: async () => 1,
      isVisible: async () => true,
      boundingBox: async () => ({ x: 0, y: 0 }),
      filter: () => ({ all: async () => [{ getAttribute: async () => "fixture" }] }),
    }),
    evaluate: async (fn: (...args: never[]) => unknown, ...args: unknown[]) =>
      evaluate(fn, args, {
        elementFromPoint: () => ({ getAttribute: () => "fixture" }),
      }),
    mouse: {
      click: async () => {
        clicks++;
        active.history = !active.history;
        if (active.history) reply(++sequence);
        const delivered = afterInput;
        afterInput = undefined;
        delivered?.();
      },
    },
  };
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(
        JSON.stringify([
          {
            type: "iframe",
            url: "https://fixture/?extensionId=SUD.pink-builder&id=fixture",
            webSocketDebuggerUrl: "ws://offline",
          },
        ]),
      ),
  );
  t.mock.method(Cdp, "connect", async () => cdp as unknown as Cdp);
  const builder = await Builder.open(
    page as unknown as Page,
    "http://offline",
    signal.signal,
    "category",
    1000,
    true,
  );
  t.after(() => builder.close());
  return {
    builder,
    signal,
    reply,
    active: () => active,
    clicks: () => clicks,
    installs: () => installs,
    afterNextInput: (action: () => void) => {
      afterInput = action;
    },
    beginReplacement: () => {
      pending = makeDocument(291);
    },
    finishReplacement: () => {
      assert.ok(pending);
      active = pending;
      pending = undefined;
    },
    duplicateActive: () => {
      activeFrames = 2;
    },
  };
}

test("probe installation waits for a pending replacement instead of listening to the visible old page", async (t) => {
  const f = await fixture(t);
  const old = f.active();
  f.beginReplacement();
  const installing = f.builder.installProbe();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(f.installs(), 0);
  assert.equal(f.clicks(), 0);
  f.finishReplacement();
  await installing;
  assert.equal(old.listeners.size, 0);
  assert.equal(f.active().listeners.size, 1);
  assert.deepEqual(await f.builder.baseline(true), []);
  assert.equal(f.clicks(), 2, "one history open and one return, with no retries");
});

test("a pending or changed document after installation stops before history input and never reinstalls", async (t) => {
  const f = await fixture(t);
  await f.builder.installProbe();
  f.beginReplacement();
  await assert.rejects(f.builder.baseline(true), (error: unknown) => {
    assert.ok(error instanceof ConfigurationOperationError);
    assert.equal(error.disposition, "stop");
    const observations = error.diagnostic?.observations as {
      phase: string;
      frame: { pendingFrames: number };
    };
    assert.equal(observations.phase, "history.before-home");
    assert.equal(observations.frame.pendingFrames, 1);
    return true;
  });
  assert.equal(f.clicks(), 0);
  f.finishReplacement();
  await assert.rejects(f.builder.waitForReady("activate"), /文档 124 → 291/);
  assert.equal(f.installs(), 1);
  assert.equal(f.active().listeners.size, 0);
});

test("readiness cancellation performs no installation or UI input", async (t) => {
  const f = await fixture(t);
  f.beginReplacement();
  const installing = f.builder.installProbe();
  await new Promise<void>((resolve) => setImmediate(resolve));
  f.signal.abort(new Error("QA stopped"));
  await assert.rejects(installing, /abort|QA stopped/i);
  assert.equal(f.installs(), 0);
  assert.equal(f.clicks(), 0);
});

test("replacement during history input records the exact boundary and does not retry the delivered click", async (t) => {
  const f = await fixture(t);
  await f.builder.installProbe();
  f.afterNextInput(() => {
    f.beginReplacement();
    f.finishReplacement();
  });
  await assert.rejects(f.builder.baseline(true), (error: unknown) => {
    assert.ok(error instanceof ConfigurationOperationError);
    assert.equal(error.disposition, "stop");
    const observations = error.diagnostic?.observations as {
      phase: string;
      installedDocument: number;
      currentDocument: number;
    };
    assert.equal(observations.phase, "history.after-open");
    assert.equal(observations.installedDocument, 124);
    assert.equal(observations.currentDocument, 291);
    return true;
  });
  assert.equal(f.clicks(), 1);
  assert.equal(f.installs(), 1);
});

test("ambiguous active frames fail with readiness evidence before installation", async (t) => {
  const f = await fixture(t);
  f.duplicateActive();
  await assert.rejects(f.builder.installProbe(), (error: unknown) => {
    assert.ok(error instanceof ConfigurationOperationError);
    assert.equal(error.diagnostic?.phase, "builder-readiness");
    return true;
  });
  assert.equal(f.installs(), 0);
  assert.equal(f.clicks(), 0);
});

test("home waits through a double mount and a lingering history page without replaying back", async (t) => {
  const f = await fixture(t);
  const doc = f.active();
  doc.history = true;
  const query = doc.querySelectorAll;
  const visible = { getClientRects: () => [{}] };
  const host = { shadowRoot: { querySelector: () => visible } };
  let reads = 0;
  f.afterNextInput(() => {
    doc.querySelectorAll = (selector) => {
      if (selector === "div" && ++reads === 1) return [host, host];
      if (selector === ".history-page" && reads === 2) return [visible];
      return query(selector);
    };
  });
  await f.builder.home();
  assert.ok(reads >= 3);
  assert.equal(f.clicks(), 1);
});

test("late empty history uses the current panel and waits through a double mount", async (t) => {
  const f = await fixture(t);
  await f.builder.installProbe();
  const doc = f.active();
  const visible = { getClientRects: () => [{}] };
  const empty = { ...visible, textContent: "No matching records" };
  const search = { ...visible, value: "" };
  const rows: unknown[] = [];
  const panel = (items: Record<string, unknown[]>) => ({
    shadowRoot: {
      querySelector: (selector: string) => (selector === ".builder-panel-root" ? visible : null),
      querySelectorAll: (selector: string) => items[selector] ?? [],
    },
  });
  const old = panel({});
  const history = panel({
    ".history-page": [visible],
    ".history-page .history-empty": [empty],
    '.history-page input[type="search"]': [search],
    ".history-page .history-row": rows,
  });
  const panels = [old];
  let reads = 0;
  doc.querySelectorAll = (selector) => {
    reads++;
    return selector === "div" ? panels : [];
  };
  const since = Date.now();
  assert.equal(await f.builder.latestSnapshot(since, true), undefined);
  f.reply(1);
  panels.push(history);
  f.reply(2);
  f.reply(1);
  assert.deepEqual((await f.builder.probeEvidence()).errors, []);
  assert.equal(await f.builder.latestSnapshot(since), undefined);
  assert.equal(reads, 0, "polling must never depend on a transitioning UI");
  assert.equal(await f.builder.latestSnapshot(since, true), undefined);
  panels.shift();
  assert.equal(await f.builder.latestSnapshot(since, true), undefined);
  empty.textContent = "暂无构建记录";
  panels.push(history);
  assert.equal(await f.builder.latestSnapshot(since, true), undefined);
  panels.pop();
  search.value = "filtered";
  assert.equal(await f.builder.latestSnapshot(since, true), undefined);
  search.value = "";
  rows.push(visible);
  assert.equal(await f.builder.latestSnapshot(since, true), undefined);
  rows.pop();
  assert.equal(await f.builder.latestSnapshot(Date.now() + 100, true), undefined);
  const confirmed = await f.builder.latestSnapshot(since, true);
  assert.equal(confirmed?.requestSequence, 2);
  assert.deepEqual(confirmed.tasks, []);
});

test("legacy empty baseline rejects a heading alone, filters and no-match results", async (t) => {
  const f = await fixture(t);
  await f.builder.installProbe();
  const doc = f.active();
  const since = Date.now();
  doc.history = true;
  doc.list.textContent = "";
  f.reply(1);
  assert.equal(await f.builder.latestSnapshot(), undefined);
  assert.equal(await f.builder.latestSnapshot(since, true), undefined);
  doc.list.textContent = "没有符合条件的构建任务";
  assert.equal(await f.builder.latestSnapshot(since, true), undefined);
  doc.list.textContent = "暂无构建任务";
  doc.search.value = "desktop";
  assert.equal(await f.builder.latestSnapshot(since, true), undefined);
  doc.search.value = "";
  doc.filter.textContent = "X-Device";
  assert.equal(await f.builder.latestSnapshot(since, true), undefined);
  doc.filter.textContent = "All Platforms";
  assert.deepEqual((await f.builder.latestSnapshot(since, true))?.tasks, []);
});

test("a nonempty task response supersedes an empty candidate without consulting the UI", async (t) => {
  const f = await fixture(t);
  await f.builder.installProbe();
  const doc = f.active();
  const since = Date.now();
  doc.history = true;
  f.reply(1);
  f.reply(2, [{ id: "active", platform: "web-desktop", state: "processing" }]);
  f.reply(1);
  assert.equal((await f.builder.latestSnapshot(since))?.tasks[0].id, "active");
  assert.equal((await f.builder.latestSnapshot(since, true))?.tasks[0].id, "active");
  assert.equal((await f.builder.snapshots()).length, 1);
});
