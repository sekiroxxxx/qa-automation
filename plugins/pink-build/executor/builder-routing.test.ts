import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import type { Page } from "playwright-core";
import {
  readBuilderEntries,
  readBuilderHomeScope,
  uniqueBuilderEntries,
} from "./builder-entries.js";
import { builderDocument } from "./cdp.js";
import { Builder } from "./builder.js";
import {
  discoverBuilderRoutes,
  resolvePlatformRoute,
  type DiscoveredBuilder,
  type PlatformIdentity,
} from "./builder-routing.js";
import { WaitTimeoutError } from "./common.js";
import { ConfigurationOperationError, ExecutionContext } from "./configuration-context.js";
import { BuilderConfiguration } from "./configuration-runtime.js";
import type { FormView } from "./configuration-page.js";
import { platformEntry } from "./platform-catalog.js";
import { validateConfigurationTargets } from "./configuration-targets.js";

test("registered Builder identities survive renamed and additional categories without a title map", () => {
  const tabs = [
    {
      label: "原生平台",
      classes: ["pink-activity-image", "pink-activity-builder-native-mask-ab123"],
    },
    {
      label: "新的分类",
      classes: ["pink-activity-image", "pink-activity-builder-qa-extra-color-cd456"],
    },
    { label: "资源", classes: ["pink-activity-image", "pink-activity-assets-mask-aa11"] },
  ].map(({ label, classes }) => ({
    getClientRects: () => [{}],
    getAttribute: () => label,
    querySelectorAll: () => [{ classList: classes }],
  }));
  const document = { querySelectorAll: () => tabs } as unknown as Document;
  assert.deepEqual(uniqueBuilderEntries(readBuilderEntries(document)), [
    { key: "pink-activity-builder-native", label: "原生平台" },
    { key: "pink-activity-builder-qa-extra", label: "新的分类" },
  ]);
  assert.throws(
    () => uniqueBuilderEntries([...readBuilderEntries(document), readBuilderEntries(document)[0]]),
    (error: unknown) =>
      error instanceof ConfigurationOperationError && error.disposition === "stop",
  );
});

type Card = DiscoveredBuilder["home"]["cards"][number];
const binding = (key: string, cards: Card[], categoryId?: string) =>
  ({
    entry: { key, label: "任意显示名" },
    home: { ready: true, complete: true, cards, categoryId },
  }) as DiscoveredBuilder;

test("platform names come from built-in or authored definitions and ambiguous cards still stop", () => {
  const vivo = platformEntry("vivo-mini-game");
  const [custom] = validateConfigurationTargets([
    {
      id: "qa-localized",
      label: "测试平台",
      configurationTitle: "测试配置",
      fields: {},
      uiNames: { en: { cardNames: ["Test platform"], configurationTitles: ["Test settings"] } },
    },
  ]);
  for (const [definition, label] of [
    [vivo, "vivo"],
    [custom, "Test platform"],
  ] as const) {
    const card = { label };
    const entry = binding("current", [card]);
    assert.equal(resolvePlatformRoute([entry], definition).card, card);
    assert.throws(
      () => resolvePlatformRoute([entry, binding("duplicate", [card])], definition),
      /对应多个构建卡片/,
    );
  }
  assert.throws(
    () => resolvePlatformRoute([binding("wrong-card", [{ label: "Test settings" }])], custom),
    /没有唯一可识别的平台卡片/,
  );
});

test("a ready footer with an empty or not-yet-loaded embedded home cannot prove platform absence", () => {
  const cards: unknown[] = [];
  const child = {
    URL: "about:blank",
    readyState: "complete",
    defaultView: { getComputedStyle: () => ({ visibility: "visible" }) },
    querySelectorAll: (selector: string) => (selector === ".platform-card,.pk-card" ? cards : []),
  };
  const doc = {
    URL: "vscode-webview://builder/active.html",
    readyState: "complete",
    defaultView: {
      __pink__: { category: "native", categoryTitle: "终端" },
      getComputedStyle: () => ({ visibility: "visible" }),
    },
    querySelectorAll: (selector: string): unknown[] =>
      selector === "iframe" ? [frame] : selector === "button" ? [footer] : [],
  };
  const frame = { ownerDocument: doc, contentDocument: child, getClientRects: () => [{}] };
  const footer = { ownerDocument: doc, textContent: "查看构建记录", getClientRects: () => [{}] };
  assert.equal(readBuilderHomeScope(doc as unknown as Document).ready, false);
  child.URL = "vscode-webview://builder/home.html";
  const empty = readBuilderHomeScope(doc as unknown as Document);
  assert.equal(empty.complete, false);
  assert.equal(empty.reason, "awaiting-platform-cards");
  for (const label of ["OHOS", "NEXT", "AGC", "Android", "Web Desktop", "Web Mobile", "Windows"])
    cards.push({
      ownerDocument: child,
      getClientRects: () => [{}],
      getAttribute: () => null,
      querySelector: () => ({ textContent: label }),
    });
  const ready = readBuilderHomeScope(doc as unknown as Document);
  assert.equal(ready.ready, true);
  assert.equal(ready.complete, true);
  assert.equal(ready.cards.length, 7);
});

test("platform routes follow current cards, not persisted categories; ambiguity stops and absence is execution support", () => {
  const native = binding("builder-anywhere", [{ label: "Web Desktop", platform: "web-desktop" }]);
  const added = binding("builder-new", [{ label: "QA 新平台" }]);
  assert.equal(
    resolvePlatformRoute([added, native], { id: "web-desktop", label: "旧显示名" }).binding,
    native,
  );
  assert.equal(
    resolvePlatformRoute([added, native], { id: "qa-new", label: "QA 新平台" }).binding,
    added,
  );
  assert.throws(
    () => resolvePlatformRoute([added, added], { id: "qa-new", label: "QA 新平台" }),
    (error: unknown) =>
      error instanceof ConfigurationOperationError &&
      error.code === "context" &&
      error.disposition === "stop",
  );
  assert.throws(
    () => resolvePlatformRoute([native], { id: "qa-missing", label: "未安装平台" }),
    (error: unknown) =>
      error instanceof ConfigurationOperationError &&
      error.disposition === "blocked" &&
      error.diagnostic?.phase === "runtime-capability",
  );
  assert.throws(
    () =>
      resolvePlatformRoute(
        [binding("different-id", [{ label: "QA 新平台", platform: "another-platform" }])],
        { id: "qa-new", label: "QA 新平台" },
      ),
    ConfigurationOperationError,
  );
});

test("discovery waits only for selected scopes and blocks unresolved routes individually", async (t) => {
  const game = binding("pink-activity-builder-game", [{ label: "Douyin" }], "game");
  const native = binding("pink-activity-builder-native", [{ label: "Web Desktop" }], "native");
  const third = binding("pink-activity-builder-qa-third", [], "qa.third");
  third.home.ready = third.home.complete = false;
  const entries = [game, third, native];
  const opened: string[] = [];
  let loadingBeforeCards = false;
  let gameHasForeignPage = false;
  t.mock.method(Builder, "open", async (...[, , , entry]: Parameters<typeof Builder.open>) => {
    assert.ok(entry && typeof entry !== "string");
    const binding = entries.find((binding) => binding.entry.key === entry.key);
    assert.ok(binding);
    opened.push(entry.key);
    if (binding === third && loadingBeforeCards)
      throw new ConfigurationOperationError("context", "Builder still loading", "stop", {
        cause: new WaitTimeoutError("waiting for the Builder frame"),
        diagnostic: { phase: "builder-readiness" },
      });
    return {
      caseDom: async () => ({
        state: binding === game && gameHasForeignPage ? "loading-options" : "awaiting-dialog",
      }),
      home: async () => {},
      discoverHome: async () => binding.home,
    } as unknown as Builder;
  });
  const page = { evaluate: async () => entries.map(({ entry }) => entry) } as unknown as Page;
  const identity = { executable: "fixture", project: "fixture", windowId: 1 };
  const session = new ExecutionContext(identity, async () => identity);
  const discover = (...platforms: PlatformIdentity[]) =>
    discoverBuilderRoutes(
      page,
      "http://fixture",
      session,
      new AbortController().signal,
      50,
      platforms,
      async () => {},
    );
  const scoped = { id: "bytedance-mini-game", label: "Douyin", categoryId: "game" };
  const unscoped = { id: "web-desktop", label: "Web Desktop" };
  const waiting = { id: "qa-new", label: "QA New", categoryId: "qa.third" };
  const blockedByThird = (error: unknown) =>
    error instanceof ConfigurationOperationError &&
    error.disposition === "blocked" &&
    error.diagnostic?.phase === "entry-readiness" &&
    error.message.includes(third.entry.label);

  assert.deepEqual((await discover(scoped)).resolve(scoped).binding.entry, game.entry);
  assert.deepEqual(opened.splice(0), [game.entry.key]);

  const mixed = await discover(scoped, unscoped, waiting);
  assert.deepEqual(
    opened.splice(0),
    entries.map(({ entry }) => entry.key),
  );
  assert.deepEqual(mixed.resolve(scoped).binding.entry, game.entry);
  assert.throws(() => mixed.resolve(unscoped), blockedByThird);
  assert.throws(() => mixed.resolve(waiting), blockedByThird);
  assert.throws(() => mixed.resolve(waiting), /首页尚未显示平台卡片/);

  loadingBeforeCards = true;
  const loading = await discover(waiting, scoped);
  assert.deepEqual(opened.splice(0), [game.entry.key, third.entry.key]);
  assert.throws(() => loading.resolve(waiting), blockedByThird);
  assert.throws(() => loading.resolve(waiting), /打开 Builder 超时，未取得首页状态/);
  assert.deepEqual(loading.resolve(scoped).binding.entry, game.entry);

  const absent = { ...scoped, categoryId: "not-registered" };
  const empty = await discover(absent);
  assert.deepEqual(opened, []);
  assert.throws(() => empty.resolve(absent), /未发现指定构建分类/);

  gameHasForeignPage = true;
  await assert.rejects(discover(scoped), /存在未归属配置页/);
});

function builderHome(categoryId: string, cards: Card[], changeCategoryBeforeClick = false) {
  const scope = { category: categoryId };
  const view = {
    __pink__: scope,
    getComputedStyle: () => ({ visibility: "visible", pointerEvents: "auto" }),
    HTMLButtonElement: class {},
  };
  const content = {
    defaultView: view,
    querySelectorAll: (selector: string): unknown[] =>
      selector === ".platform-card, .pk-card" ? elements : [],
    elementFromPoint: (x: number): unknown => elements.find((element) => element.center === x),
  };
  const elements = cards.map((card, index) => ({
    card,
    center: 5 + index * 20,
    tagName: "DIV",
    ownerDocument: content,
    getAttribute: (key: string) => (key === "data-platform-id" ? (card.platform ?? null) : null),
    querySelector: () => ({ textContent: card.label }),
    getClientRects: () => [{}],
    scrollIntoView: () => {},
    getBoundingClientRect: () => ({ left: index * 20, top: 0, width: 10, height: 10 }),
    contains(other: unknown) {
      return other === this;
    },
  }));
  const document = {
    querySelector: (): unknown => frame,
    querySelectorAll: (selector: string): unknown[] => (selector === "iframe" ? [frame] : []),
    elementFromPoint: (): unknown => frame,
    defaultView: view,
  };
  const frame = {
    contentDocument: content,
    ownerDocument: document,
    getClientRects: () => [{}],
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
    clientLeft: 0,
    clientTop: 0,
  };
  const clicked: Card[] = [];
  let modal = false;
  const title = "同名平台配置";
  const builder: Builder = Object.assign(Object.create(Builder.prototype) as Builder, {
    configurationGenerationValue: 0,
    signal: new AbortController().signal,
    page: {
      locator: () => ({ boundingBox: async () => ({ x: 0, y: 0 }) }),
      evaluate: async () => {
        if (changeCategoryBeforeClick) scope.category = "other-category";
        return true;
      },
      mouse: {
        click: async (x: number) => {
          const card = elements.find((element) => element.center === x)?.card;
          assert.ok(card);
          clicked.push(card);
          modal = true;
        },
      },
    },
    cdp: {
      evaluate: async (callback: (...args: never[]) => unknown, ...args: unknown[]) =>
        runInNewContext(`(${callback.toString()})(...args)`, {
          document,
          builderDocument,
          CSS: { escape: (value: string) => value },
          args,
        }),
    },
    caseDom: async () => ({ state: modal ? "form" : "awaiting-dialog" }),
    configurationPage: async () => ({ title }),
    configurationIdentity: async () => ({
      title: modal ? title : "",
      generation: builder.configurationGeneration,
      instance: clicked.length,
    }),
    closeConfiguration: async (verify?: () => Promise<void>) => {
      await verify?.();
      modal = false;
    },
  });
  return { ...binding(categoryId, cards, categoryId), builder, clicked };
}

test("scoped same-name platforms open and reopen their own configuration, and ambiguous routes never click", async () => {
  const label = "抖音小游戏";
  const [original, added] = validateConfigurationTargets([
    {
      id: "bytedance-mini-game",
      categoryId: "game",
      label,
      configurationTitle: "同名平台配置",
      fields: {},
    },
    {
      id: "qa-added-douyin",
      categoryId: "qa-added",
      label,
      configurationTitle: "同名平台配置",
      fields: {},
    },
  ]);
  const nameOnlyCard = { label };
  const idCard = { label, platform: added.id };
  const game = builderHome("game", [nameOnlyCard]);
  const extra = builderHome("qa-added", [{ label, platform: "different-id" }, idCard]);
  const native = builderHome("native", [{ label: "Web Desktop" }]);
  const ambiguous = builderHome("ambiguous", [{ label }, { label }]);
  const bindings = [native, extra, game, ambiguous];
  const identity = { executable: "fixture", project: "fixture", windowId: 1 };
  const session = new ExecutionContext(identity, async () => identity);
  const signal = new AbortController().signal;
  const open = async (target: typeof original, entries = bindings) => {
    const route = resolvePlatformRoute(entries, target);
    return BuilderConfiguration.open(
      route.binding.builder,
      session,
      target.id,
      signal,
      target,
      route.target,
    );
  };
  await assert.rejects(open({ ...original, categoryId: "absent" }), /未发现指定构建分类/);
  await assert.rejects(
    open({ ...original, categoryId: "native" }),
    /构建分类 native 中未找到平台卡片/,
  );
  await assert.rejects(open({ ...original, categoryId: "ambiguous" }), /对应多个构建卡片/);
  await assert.rejects(
    open(original, [game, builderHome("game", [{ label: "Other" }])]),
    /对应多个入口/,
  );
  assert.ok(bindings.every((entry) => entry.clicked.length === 0));
  const drifted = builderHome("game", [nameOnlyCard], true);
  await assert.rejects(open(original, [drifted, extra]), /当前构建分类与已核对入口不一致/);
  assert.deepEqual(drifted.clicked, []);
  const duplicated = builderHome("game", [nameOnlyCard, { label }]);
  duplicated.home.cards = [nameOnlyCard];
  await assert.rejects(open(original, [duplicated, extra]), /UI 目标不唯一/);
  assert.deepEqual(duplicated.clicked, []);
  for (const [target, entry, card] of [
    [original, game, nameOnlyCard],
    [added, extra, idCard],
  ] as const) {
    const form = await open(target);
    await form.reopen();
    await form.close();
    assert.deepEqual(entry.clicked, [card, card]);
  }
});

test("opening a platform preserves existing dialogs on the target Builder, including ones still loading", async () => {
  const identity = { executable: "fixture", project: "fixture", windowId: 1 };
  const session = new ExecutionContext(identity, async () => identity);
  const requested = { id: "web-mobile", label: "Web Mobile" };
  const current = binding("native", [{ label: "Web Desktop", platform: "web-desktop" }]);
  const target = binding("application", [{ label: "Web Mobile", platform: "web-mobile" }]);
  let state: FormView["state"] = "form";
  const clicks: string[] = [];
  target.builder = Object.assign(Object.create(Builder.prototype) as Builder, {
    signal: new AbortController().signal,
    caseDom: async () => ({ state }),
    closeConfiguration: async () => {
      clicks.push("close");
    },
    point: async () => null,
    beginConfigurationObservation: async () => {},
    click: async (
      kind: string,
      _label: string,
      _fieldLabel: string | undefined,
      _choiceLabel: string | undefined,
      verify?: () => Promise<void>,
    ) => {
      state = "loading-options";
      await verify?.();
      clicks.push(kind);
    },
  });
  const route = resolvePlatformRoute([current, target], requested);
  assert.equal(route.binding, target);
  for (const initial of ["form", "loading-options", "awaiting-dialog"] as const) {
    state = initial;
    await assert.rejects(
      BuilderConfiguration.open(
        route.binding.builder,
        session,
        requested.id,
        new AbortController().signal,
      ),
      (error: unknown) =>
        error instanceof ConfigurationOperationError &&
        error.disposition === "stop" &&
        /保留原页面/.test(error.message),
    );
    assert.equal(state, initial === "awaiting-dialog" ? "loading-options" : initial);
  }
  assert.deepEqual(clicks, []);
});

test("the close click verifies the modal instance even when the replacement has the same title", async () => {
  for (const replacement of [false, true]) {
    const identity = { executable: "fixture", project: "fixture", windowId: 1 };
    const session = new ExecutionContext(identity, async () => identity);
    let instance = 1;
    let closeClicks = 0;
    const signal = new AbortController().signal;
    const builder: Builder = Object.assign(Object.create(Builder.prototype) as Builder, {
      configurationGenerationValue: 0,
      signal,
      cdp: { dom: async () => true },
      openConfigurationPage: async () => ({ title: "Web Mobile" }),
      configurationIdentity: async () => ({
        title: "Web Mobile",
        instance,
        generation: builder.configurationGeneration,
      }),
      click: async (
        kind: string,
        _label: string,
        _fieldLabel: string | undefined,
        _choiceLabel: string | undefined,
        verify?: () => Promise<void>,
      ) => {
        assert.equal(kind, "close");
        if (replacement) instance++;
        await verify?.();
        closeClicks++;
      },
    });
    const configuration = await BuilderConfiguration.open(builder, session, "web-mobile", signal);
    if (replacement)
      await assert.rejects(configuration.close(), /配置页已关闭、重建或平台身份不一致/);
    else await configuration.close();
    assert.equal(closeClicks, replacement ? 0 : 1);
  }
});
