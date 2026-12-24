import type { Page } from "playwright-core";
import { Builder } from "./builder.js";
import { waitForPanel } from "./cdp.js";
import { readForm } from "./configuration-page.js";
import { WaitTimeoutError, waitFor } from "./common.js";
import { ConfigurationOperationError, type ExecutionContext } from "./configuration-context.js";
import { platformCardNames, type PlatformUiNames } from "./platform-ui-names.js";
import {
  activateBuilderEntry,
  builderCategoryEntryKey,
  readBuilderEntries,
  uniqueBuilderEntries,
  type BuilderEntry,
  type PlatformCardTarget,
} from "./builder-entries.js";

export interface PlatformIdentity extends PlatformUiNames {
  id: string;
  categoryId?: string;
}
export interface DiscoveredBuilder {
  entry: BuilderEntry;
  builder: Builder;
  home: Awaited<ReturnType<Builder["discoverHome"]>>;
}

/** A declared category scopes discovery and the existing absence probe. */
export function platformRouteScope(entries: DiscoveredBuilder[], categoryId?: string) {
  if (categoryId === undefined) return entries;
  const scoped = entries.filter(({ home }) => home.categoryId === categoryId);
  if (scoped.length > 1)
    throw new ConfigurationOperationError(
      "context",
      `构建分类 ${categoryId} 对应多个入口，停止导航`,
      "stop",
      {
        diagnostic: {
          phase: "entry-discovery",
          observations: { categoryId, entries: scoped.map(({ entry }) => entry) },
        },
      },
    );
  return scoped;
}

export function resolvePlatformRoute(entries: DiscoveredBuilder[], platform: PlatformIdentity) {
  const names = platformCardNames(platform);
  const scoped = platformRouteScope(entries, platform.categoryId);
  const matches = scoped.flatMap((binding) =>
    binding.home.cards
      .filter((card) =>
        card.platform ? card.platform === platform.id : names.includes(card.label),
      )
      .map((card) => ({ binding, card })),
  );
  if (matches.length > 1)
    throw new ConfigurationOperationError(
      "context",
      `平台 ${platform.id} 对应多个构建卡片，停止导航`,
      "stop",
      {
        diagnostic: {
          phase: "entry-discovery",
          observations: {
            platform: platform.id,
            categoryId: platform.categoryId,
            expectedCardNames: names,
            entries: matches.map(({ binding, card }) => ({
              entry: binding.entry,
              categoryId: binding.home.categoryId,
              label: card.label,
            })),
          },
        },
      },
    );
  if (!matches.length)
    throw new ConfigurationOperationError(
      "precondition",
      platform.categoryId === undefined
        ? `执行能力不足：当前构建入口没有唯一可识别的平台卡片 ${platform.id}`
        : scoped.length
          ? `执行能力不足：构建分类 ${platform.categoryId} 中未找到平台卡片 ${platform.id}`
          : `执行能力不足：未发现指定构建分类 ${platform.categoryId}`,
      "blocked",
      {
        diagnostic: {
          phase: "runtime-capability",
          observations: {
            kind: "execution-support",
            platform: platform.id,
            categoryId: platform.categoryId,
            expectedCardNames: names,
            entries: entries.map(({ entry, home }) => ({
              entry,
              categoryId: home.categoryId,
              complete: home.complete,
              cards: home.cards,
            })),
          },
        },
      },
    );
  const { binding, card } = matches[0];
  const target: PlatformCardTarget = {
    categoryId: binding.home.categoryId,
    id: platform.id,
    names,
    observed: card,
  };
  return { binding, card, target };
}

export async function discoverBuilderRoutes(
  page: Page,
  endpoint: string,
  session: ExecutionContext,
  signal: AbortSignal,
  timeoutMs: number,
  platforms: readonly PlatformIdentity[],
  register: (binding: DiscoveredBuilder) => Promise<void>,
  cleanupSignal: AbortSignal = signal,
) {
  let observedTabs: Array<{ label: string | null }> = [];
  let entries: BuilderEntry[];
  const categories = new Set(platforms.map(({ categoryId }) => categoryId));
  const requiredKeys = categories.has(undefined)
    ? undefined
    : new Set([...categories].map((categoryId) => builderCategoryEntryKey(categoryId!)));
  try {
    entries = await waitFor(
      "当前实例的构建入口标识",
      async () => {
        await session.verify();
        const found = await page.evaluate(readBuilderEntries, undefined);
        if (found.length)
          return uniqueBuilderEntries(
            requiredKeys ? found.filter((entry) => requiredKeys.has(entry.key)) : found,
          );
        observedTabs = await page
          .getByRole("tab")
          .evaluateAll((tabs) => tabs.map((tab) => ({ label: tab.getAttribute("aria-label") })));
        return undefined;
      },
      60_000,
      signal,
    );
  } catch (cause) {
    if (signal.aborted) throw cause;
    throw new ConfigurationOperationError(
      "context",
      "执行能力不足：未发现可唯一识别的 Builder 活动入口",
      "stop",
      {
        cause,
        diagnostic: {
          phase: "entry-discovery",
          observations: { kind: "execution-support", observedTabs },
        },
      },
    );
  }
  const bindings: DiscoveredBuilder[] = [];
  const unready = new Map<string, ConfigurationOperationError>();
  const recordUnready = (entry: BuilderEntry, cause: unknown, home?: DiscoveredBuilder["home"]) => {
    let observation = "打开 Builder 超时，未取得首页状态";
    if (home) {
      if (home.reason === "inaccessible-frame") observation = "部分内嵌页面无法读取";
      else if (home.reason === "loading-frame") observation = "内嵌页面尚未加载完成";
      else if (!home.cards.length) observation = "首页尚未显示平台卡片";
      else observation = `首页已显示 ${home.cards.length} 张平台卡片，仍未满足就绪条件`;
    }
    unready.set(
      entry.key,
      new ConfigurationOperationError(
        "precondition",
        `构建入口 ${entry.label || entry.key} 的平台列表尚未完整就绪（${observation}）`,
        "blocked",
        {
          cause,
          diagnostic: {
            phase: "entry-readiness",
            observations: { kind: "runtime-readiness", entry, home },
          },
        },
      ),
    );
  };
  for (const entry of entries) {
    await session.verify();
    let builder: Builder;
    try {
      builder = await Builder.open(page, endpoint, signal, entry, timeoutMs, true, cleanupSignal);
    } catch (cause) {
      const readinessTimeout =
        cause instanceof WaitTimeoutError ||
        (cause instanceof ConfigurationOperationError &&
          cause.diagnostic?.phase === "builder-readiness" &&
          cause.cause instanceof WaitTimeoutError);
      if (signal.aborted || !readinessTimeout) throw cause;
      recordUnready(entry, cause);
      continue;
    }
    const binding: DiscoveredBuilder = {
      entry,
      builder,
      home: {
        categoryId: undefined,
        categoryTitle: undefined,
        complete: false,
        ready: false,
        reason: "awaiting-platform-cards",
        cards: [],
      },
    };
    // Own the connection immediately, including when a later readiness check fails.
    await register(binding);
    const view = await waitForPanel(
      "检查构建入口配置页", () => builder.caseDom(readForm), Math.min(timeoutMs, 10_000), signal,
    );
    if (view.state !== "awaiting-dialog")
      throw new ConfigurationOperationError(
        "context",
        "构建入口中存在未归属配置页，保留原页面",
        "stop",
        {
          diagnostic: { phase: "entry-discovery", observations: { entry } },
        },
      );
    await builder.home(() => session.verify());
    let previous = "";
    try {
      binding.home = await waitForPanel(
        "当前构建入口的平台首页",
        async () => {
          const home = await builder.discoverHome();
          binding.home = home;
          const state = JSON.stringify(home);
          if (state !== previous) {
            previous = state;
            await register(binding);
          }
          return home.ready ? home : undefined;
        },
        Math.min(timeoutMs, 60_000),
        signal,
      );
    } catch (cause) {
      if (signal.aborted || !(cause instanceof WaitTimeoutError)) throw cause;
      recordUnready(entry, cause, binding.home);
      continue;
    }
    bindings.push(binding);
    await register(binding);
  }
  return {
    bindings,
    resolve(platform: PlatformIdentity) {
      const unavailable =
        platform.categoryId === undefined
          ? unready.values().next().value
          : unready.get(builderCategoryEntryKey(platform.categoryId));
      if (unavailable) throw unavailable;
      return resolvePlatformRoute(bindings, platform);
    },
    activate: async (binding: DiscoveredBuilder) => {
      await session.verify();
      await activateBuilderEntry(page, binding.entry, cleanupSignal);
      await binding.builder.waitForReady("activate", cleanupSignal);
    },
  };
}
