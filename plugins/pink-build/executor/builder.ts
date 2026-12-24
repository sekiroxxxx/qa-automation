import type { Page } from "playwright-core";
import { builderDocument, Cdp, waitForPanel } from "./cdp.js";
import { randomUUID } from "node:crypto";
import { readHistory, readTaskBatch, readSuccessCard, type HistoryView } from "./history-page.js";
import { readForm, type FormView } from "./configuration-page.js";
import { verifyPageUse } from "../connectors/index.js";
import {
  errorMessage,
  waitFor,
  type Configuration,
  type FieldValue,
  type Task,
  type TaskSnapshot,
  type TaskObservation,
} from "./common.js";
import {
  selectionLabel,
  type Platform,
  type SpecialField,
  type SpecialFieldContract,
} from "./profiles.js";
import { platformEntry } from "./platform-catalog.js";
import { platformCardNames, platformConfigurationTitles } from "./platform-ui-names.js";
import { fieldFingerprint } from "./existing-platforms.js";
import { readOpenpaasPage, assertExistingGameSelectable, type OpenpaasGame } from "./openpaas.js";
import { ConfigurationOperationError } from "./configuration-context.js";
import { builderUiLabels } from "./builder-ui-labels.js";
import {
  activateBuilderEntry,
  readBuilderHomeScope,
  type BuilderEntry,
  type PlatformCardTarget,
} from "./builder-entries.js";

interface Probe {
  owner: string;
  configurationGeneration: number;
  observeEngineModules?: boolean;
  lastResponseSequence?: number;
  engineModulesAfter?: number;
  engineModules?: { generation: number; sequence: number; options: Record<string, string> };
  lastTaskRequestSequence?: number;
  pendingEmpty?: { at: number; requestSequence: number };
  openpaasGames?: OpenpaasGame[];
  snapshots: TaskSnapshot[];
  observations: Record<string, TaskObservation>;
  listener: (event: MessageEvent) => void;
}
type ProbeWindow = Window & { __pinkBuildUiProbe?: Probe };
interface Target {
  type: string;
  url: string;
  webSocketDebuggerUrl: string;
}

export interface ConfigurationReadiness {
  openedAt: number;
  readyAt?: number;
  timeoutMs: number;
  states: Array<{ at: number; state: string; missingField?: string; optionCount?: number }>;
}

interface PlatformClickEvidence {
  x: number;
  y: number;
  hit: string;
  scroll: Array<{ tag: string; left: number; top: number }>;
  at: number;
}

export class ConfigurationReadinessError extends Error {
  constructor(
    message: string,
    readonly evidence: ConfigurationReadiness,
  ) {
    super(message);
  }
}

/** Current Windows Builder UI adapter. No product commands or build RPCs are invoked. */
export class Builder {
  private readonly probeOwner = randomUUID();
  private configurationGenerationValue = 0;
  private probeAttempted = false;
  private probeDocument?: number;
  private probePhase = "not-installed";
  private readiness?: ConfigurationReadiness;
  private expectedConfigurationTitles?: string[];
  private revealedBatchLabel?: string;
  private revealedTaskId?: string;
  private readonly historyPlatformTitles = new Map<string, string>();
  private lastCardEvidence?: {
    platform: string;
    batchLabel?: string;
    expectedTitle: string;
    matches: number;
    status?: string;
  };
  private fingerprintKeys = new Set<string>();

  get configurationGeneration(): number {
    return this.configurationGenerationValue;
  }

  async configurationIdentity() {
    const instance = await this.cdp.configurationNode();
    const title = await this.cdp.dom((document) => {
      const heading = document.querySelector(".builder-application-page .builder-workflow-title strong");
      if (heading?.getClientRects().length) return heading.textContent?.trim() ?? "";
      const close = document.querySelector<HTMLButtonElement>('button[aria-label="Close"]');
      if (!close?.getClientRects().length) return "";
      return close.parentElement?.querySelector("span")?.textContent?.trim() ?? "";
    });
    return { title, generation: this.configurationGeneration, instance };
  }

  readinessEvidence(): ConfigurationReadiness | undefined {
    return this.readiness ? structuredClone(this.readiness) : undefined;
  }

  private constructor(
    private readonly page: Page,
    private readonly cdp: Cdp,
    private readonly hostName: string,
    private readonly signal: AbortSignal,
    private readonly configurationTimeoutMs: number,
  ) {}

  static async open(
    page: Page,
    endpoint: string,
    signal: AbortSignal,
    category: string | BuilderEntry = "X-Device",
    configurationTimeoutMs = 120_000,
    readOnly = false,
    cleanupSignal = signal,
  ): Promise<Builder> {
    // The activity tabs avoid the toolbar menu overlapping editor Webviews.
    await verifyPageUse(page);
    if (!readOnly) await page.keyboard.press("Escape");
    if (typeof category === "string") {
      const tab = page.getByRole("tab", { name: category, exact: true });
      if ((await tab.getAttribute("aria-expanded")) !== "true")
        await tab.click({ timeout: 60_000 });
      await waitFor(
        `展开 ${category} 构建分类`,
        async () => ((await tab.getAttribute("aria-expanded")) === "true" ? true : undefined),
        30_000,
        signal,
      );
    } else await activateBuilderEntry(page, category, signal);
    const target = await waitFor(
      "可见 Builder Webview",
      async () => {
        const response = await fetch(`${endpoint}/json/list`, {
          signal: AbortSignal.timeout(3000),
        });
        if (!response.ok) throw new Error("读取 Chromium 目标列表失败");
        const targets = (await response.json()) as Target[];
        const visible: Array<{ target: Target; name: string }> = [];
        for (const target of targets) {
          if (target.type !== "iframe") continue;
          const url = new URL(target.url);
          if (url.searchParams.get("extensionId") !== "SUD.pink-builder") continue;
          const name = url.searchParams.get("id");
          if (!name) continue;
          const host = page.locator("iframe").filter({ visible: true });
          for (const element of await host.all()) {
            if ((await element.getAttribute("name")) === name) visible.push({ target, name });
          }
        }
        if (visible.length > 1) throw new Error("多个 Builder Webview 同时可见，无法唯一选择");
        return visible[0];
      },
      60_000,
      signal,
    );
    const cdp = await Cdp.connect(target.target.webSocketDebuggerUrl);
    try {
      const builder = new Builder(page, cdp, target.name, cleanupSignal, configurationTimeoutMs);
      await builder.waitForReady("open", signal);
      return builder;
    } catch (error) {
      cdp.close();
      throw error;
    }
  }

  private frameState(inspectUi = true) {
    return this.cdp.evaluate((inspectUi) => {
      const active = document.querySelectorAll<HTMLIFrameElement>("#active-frame");
      const pending = document.querySelectorAll<HTMLIFrameElement>("#pending-frame");
      const inner = active[0]?.contentDocument;
      const content = inner && builderDocument(inner);
      return {
        activeFrames: active.length,
        pendingFrames: pending.length,
        readyState: content?.readyState,
        uiReady: !inspectUi ? undefined : Boolean(
          content &&
          (content.querySelector(".builder-application-page .builder-back-button, .history-page .builder-back-button")?.getClientRects().length ||
          Array.from(content.querySelectorAll<HTMLButtonElement>("button")).some(
            (button) =>
              button.getClientRects().length > 0 &&
              [
                "查看构建记录",
                "编译与打包结果",
                "View build history",
                "Build & Package Results",
              ].includes(button.innerText.trim()),
          )),
        ),
      };
    }, inspectUi);
  }

  /** Reuse after activation: a still-visible old document is not ready while its replacement loads. */
  async waitForReady(phase: string, signal = this.signal): Promise<void> {
    let frame: Awaited<ReturnType<Builder["frameState"]>> | undefined;
    try {
      await waitForPanel(
        "Builder 内部 UI 容器加载",
        async () => {
          const host = this.page.locator(`iframe[name="${this.hostName}"]`);
          const count = await host.count();
          if (count > 1) throw new Error("目标 Builder Webview 不唯一");
          if (!count || !(await host.isVisible())) return undefined;
          frame = await this.frameState();
          if (frame.activeFrames > 1 || frame.pendingFrames > 1)
            throw new Error("Builder 内容 Frame 不唯一");
          return frame.activeFrames === 1 &&
            frame.pendingFrames === 0 &&
            frame.readyState === "complete" &&
            frame.uiReady
            ? true
            : undefined;
        },
        60_000,
        signal,
      );
    } catch (cause) {
      if (signal.aborted) throw cause;
      throw new ConfigurationOperationError(
        "context",
        "Builder 内容页面未就绪，未安装或重建观察器",
        "stop",
        {
          cause,
          diagnostic: {
            phase: "builder-readiness",
            observations: { hostName: this.hostName, phase, frame },
          },
        },
      );
    }
    if (this.probeAttempted) await this.checkProbe(`${phase}.ready`);
  }

  private async point(
    kind:
      | "button"
      | "platform"
      | "checkbox"
      | "select"
      | "native-select"
      | "text"
      | "option"
      | "enum-option"
      | "close"
      | "history-search"
      | "history-filter"
      | "history-option"
      | "batch"
      | "section"
      | "case-hover"
      | "case-control",
    label: string,
    uiLabel?: string,
    choiceLabel?: string,
    safeEdges = false,
    cardTarget?: string[] | PlatformCardTarget,
  ) {
    const platformTarget = Array.isArray(cardTarget) ? undefined : cardTarget;
    return this.cdp.evaluate(
      (kind, label, uiLabel, choiceLabel, safeEdges, acceptedLabels, platformTarget) => {
        const matches: Array<{
          element: HTMLElement;
          chain: HTMLIFrameElement[];
          label: string;
          platformId?: string;
          clickable: boolean;
        }> = [];
        function scan(doc: Document, chain: HTMLIFrameElement[]) {
          const selectors = {
            button: "button",
            section: '[role="button"][tabindex]',
            "case-control": label,
            "case-hover": label,
            platform: ".platform-card, .pk-card",
            checkbox: `[data-option-key="${CSS.escape(label)}"] [role="checkbox"]`,
            select: `[data-option-key="${CSS.escape(label)}"] [role="combobox"]`,
            "native-select": `[data-option-key="${CSS.escape(label)}"] select`,
            text: `[data-option-key="${CSS.escape(label)}"] input:not([type="hidden"]):not([type="checkbox"])`,
            option: '[role="option"]',
            "enum-option": '[role="option"][data-pink-enum-value]',
            close: 'button[aria-label="Close"],.builder-application-page button.builder-back-button',
            batch: "button.pk-batch-header, .history-page button.history-group-toggle",
            "history-search": "input[placeholder]",
            "history-filter": 'button[data-slot="dropdown-menu-trigger"]:not([aria-label])',
            "history-option": '[role="menuitem"]',
          };
          const view = builderDocument(doc);
          const selector = selectors[kind];
          const customRows = uiLabel
            ? Array.from(view.querySelectorAll<HTMLElement>('[data-slot="field"]')).filter(
                (row) =>
                  row.querySelector(':scope > [data-slot="field-label"]')?.textContent?.trim() ===
                  uiLabel,
              )
            : [];
          const customSelector =
            kind === "native-select"
              ? "select"
              : kind === "checkbox"
                ? '[role="checkbox"]'
                : 'input:not([type="hidden"]):not([type="checkbox"])';
          const inCaseDocument =
            (kind !== "case-control" && kind !== "case-hover") ||
            doc === document.querySelector<HTMLIFrameElement>("#active-frame")?.contentDocument;
          const elements = !inCaseDocument
            ? []
            : uiLabel
              ? customRows.flatMap((row) =>
                  choiceLabel
                    ? Array.from(row.querySelectorAll<HTMLLabelElement>("label"))
                        .filter((item) => item.textContent?.trim() === choiceLabel)
                        .flatMap((item) =>
                          Array.from(item.querySelectorAll<HTMLElement>(customSelector)),
                        )
                    : Array.from(row.querySelectorAll<HTMLElement>(customSelector)),
                )
              : Array.from(view.querySelectorAll<HTMLElement>(selector));
          for (const element of elements) {
            const text =
              kind === "button" ||
              kind === "section" ||
              kind === "option" ||
              kind === "batch" ||
              kind === "history-option"
                ? element.innerText.trim()
                : kind === "enum-option"
                  ? element.getAttribute("data-pink-enum-value") === label
                    ? label
                    : undefined
                  : kind === "platform"
                    ? element
                        .querySelector(".platform-card-title, .pk-card-foot")
                        ?.textContent?.trim()
                    : label;
            const platformId = platformTarget
              ? (element.getAttribute("data-platform-id") ??
                  element.getAttribute("data-platform")) ||
                undefined
              : undefined;
            const historyBack =
              kind === "button" && label === "编译与打包结果" && element.matches?.(".history-page .builder-back-button");
            const matched = platformId
              ? platformId === platformTarget?.id
              : historyBack || acceptedLabels.includes(text ?? "");
            if (!matched || !element.getClientRects().length) continue;
            const style = doc.defaultView!.getComputedStyle(element);
            if (style.visibility !== "visible") continue;
            const clickable =
              style.pointerEvents !== "none" &&
              (kind === "case-hover" ||
                (!(element instanceof doc.defaultView!.HTMLButtonElement && element.disabled) &&
                  element.getAttribute("aria-disabled") !== "true"));
            if (platformTarget || clickable)
              matches.push({ element, chain, label: text ?? "", platformId, clickable });
          }
          for (const frame of doc.querySelectorAll<HTMLIFrameElement>("iframe")) {
            if (frame.getClientRects().length === 0) continue;
            if (doc.defaultView!.getComputedStyle(frame).visibility !== "visible") continue;
            // Only the same-origin nesting actually verified for this package is supported.
            if (!frame.contentDocument) continue;
            scan(frame.contentDocument, [...chain, frame]);
          }
        }
        if (platformTarget) {
          const frame = document.querySelector<HTMLIFrameElement>("#active-frame");
          const content = frame?.contentDocument;
          const window = content?.defaultView as
            (Window & { __pink__?: { category?: unknown } }) | undefined;
          if (
            !frame ||
            !content ||
            !frame.getClientRects().length ||
            (platformTarget.categoryId !== undefined &&
              window?.__pink__?.category !== platformTarget.categoryId)
          )
            throw new Error(
              `当前构建分类与已核对入口不一致：${platformTarget.categoryId ?? label}`,
            );
          scan(content, [frame]);
        } else scan(document, []);
        if (matches.length > 1) throw new Error(`UI 目标不唯一：${label}`);
        const match = matches[0];
        if (!match) return null;
        if (
          platformTarget &&
          (match.platformId !== (platformTarget.observed.platform || undefined) ||
            (!match.platformId && match.label !== platformTarget.observed.label))
        )
          throw new Error(`平台卡片身份已变化：${label}`);
        if (!match.clickable) return null;
        match.element.scrollIntoView({ block: "center", inline: "center" });
        const rect = match.element.getBoundingClientRect();
        const candidates = safeEdges
          ? [
              [0.5, 0.5],
              [0.2, 0.5],
              [0.8, 0.5],
              [0.2, 0.8],
              [0.8, 0.8],
            ]
          : [[0.5, 0.5]];
        for (const [rx, ry] of candidates) {
          let x = rect.left + rect.width * rx,
            y = rect.top + rect.height * ry;
          const owner = match.element.ownerDocument;
          const root = match.element.getRootNode?.() as Document | ShadowRoot | undefined;
          const outer = owner.elementFromPoint(x, y);
          if (root && "host" in root && outer !== root.host) continue;
          const hit = root && "host" in root ? root.elementFromPoint(x, y) : outer;
          if (!hit || !match.element.contains(hit)) continue;
          let covered = false;
          for (const frame of [...match.chain].reverse()) {
            const rect = frame.getBoundingClientRect();
            x += rect.left + frame.clientLeft;
            y += rect.top + frame.clientTop;
            if (frame.ownerDocument.elementFromPoint(x, y) !== frame) {
              covered = true;
              break;
            }
          }
          if (!covered) {
            if (kind !== "platform") return { x, y };
            const scroll = [];
            for (
              let element: HTMLElement | null = match.element;
              element;
              element = element.parentElement
            ) {
              if (
                element.scrollHeight > element.clientHeight ||
                element.scrollWidth > element.clientWidth
              )
                scroll.push({
                  tag: element.tagName,
                  left: element.scrollLeft,
                  top: element.scrollTop,
                });
            }
            return { x, y, platform: { hit: hit.tagName, scroll } };
          }
        }
        return null;
      },
      kind,
      label,
      uiLabel,
      choiceLabel,
      safeEdges,
      Array.isArray(cardTarget)
        ? cardTarget
        : (platformTarget?.names ?? builderUiLabels(kind, label)),
      platformTarget,
    );
  }

  async click(
    kind:
      | "button"
      | "platform"
      | "checkbox"
      | "select"
      | "native-select"
      | "text"
      | "option"
      | "enum-option"
      | "close"
      | "history-search"
      | "history-filter"
      | "history-option"
      | "batch"
      | "section"
      | "case-control",
    label: string,
    uiLabel?: string,
    choiceLabel?: string,
    beforeInput?: () => Promise<void>,
    safeEdges = false,
    recordPlatformClick?: (evidence: PlatformClickEvidence) => void,
    onDispatch?: (at: number) => void,
    cardTarget?: string[] | PlatformCardTarget,
  ): Promise<number> {
    let previousPoint: { x: number; y: number } | undefined;
    const point = await waitForPanel(
      `可点击的 ${label}`,
      async () => {
        const last = previousPoint;
        previousPoint = undefined;
        const current = await this.point(kind, label, uiLabel, choiceLabel, safeEdges, cardTarget);
        if (kind !== "platform") return current ?? undefined;
        const stable =
          current &&
          last &&
          Math.abs(current.x - last.x) < 1 &&
          Math.abs(current.y - last.y) < 1;
        previousPoint = current ?? undefined;
        return stable ? current : undefined;
      },
      30_000,
      this.signal,
    );
    await beforeInput?.();
    const host = this.page.locator(`iframe[name="${this.hostName}"]`);
    const box = await host.boundingBox();
    if (!box) throw new Error("Builder Frame 不可见");
    const x = box.x + point.x;
    const y = box.y + point.y;
    const hit = await this.page.evaluate(
      ({ x, y, name }) => {
        const element = document.elementFromPoint(x, y);
        return element?.getAttribute("name") === name;
      },
      { x, y, name: this.hostName },
    );
    if (!hit) {
      const message = `工作台覆盖了目标控件：${label}`;
      if (onDispatch)
        throw new ConfigurationOperationError(
          "precondition",
          "构建按钮被工作台遮挡，未发出点击",
          "blocked",
          {
            cause: new Error(message),
            diagnostic: { phase: "build-before-click", observations: { x, y } },
          },
        );
      throw new Error(message);
    }
    if (kind === "platform" && cardTarget && !Array.isArray(cardTarget)) {
      const current = await this.point(kind, label, uiLabel, choiceLabel, safeEdges, cardTarget);
      if (!current || Math.abs(current.x - point.x) >= 1 || Math.abs(current.y - point.y) >= 1)
        throw new ConfigurationOperationError(
          "context",
          `平台卡片在点击前发生变化：${label}`,
          "stop",
        );
    }
    await verifyPageUse(this.page);
    this.signal.throwIfAborted();
    const clickedAt = Date.now();
    if (point.platform) recordPlatformClick?.({ x, y, ...point.platform, at: clickedAt });
    // A write is performed exactly once, without a retry after uncertain delivery.
    onDispatch?.(clickedAt);
    await this.page.mouse.click(x, y);
    return clickedAt;
  }

  async clickBuild(verify: () => Promise<void>, onDispatch: (at: number) => void) {
    return this.click("button", "构建", undefined, undefined, verify, false, undefined, onDispatch);
  }

  async installProbe(
    specialFields: SpecialFieldContract[] = [],
    observeOpenpaas = false,
    caseKeys: string[] = [],
  ): Promise<void> {
    this.probePhase = "install";
    await this.waitForReady("probe.install");
    this.probeDocument = await this.cdp.contentDocumentNode();
    this.fingerprintKeys = new Set(
      specialFields.filter((field) => field.fingerprint).map((field) => field.key),
    );
    const install = (
      document: Document,
      specialFields: SpecialFieldContract[],
      observeOpenpaas: boolean,
      caseKeys: string[],
      owner: string,
      generation: number,
    ) => {
      const window = document.defaultView as ProbeWindow;
      if (window.__pinkBuildUiProbe) throw new Error("该 Builder 已有工具观察器，请先结束原运行");
      const probe: Probe = {
        owner,
        configurationGeneration: generation,
        snapshots: [],
        observations: {},
        listener: () => {},
      };
      probe.listener = (event) => {
        const message = event.data as {
          source?: string;
          id?: string;
          kind?: string;
          ok?: boolean;
          result?: unknown;
        };
        const responseId = typeof message?.id === "string" && /^webview:(\d+)$/.exec(message.id);
        const sequence = responseId ? Number(responseId[1]) : undefined;
        if (
          message?.source === "host" &&
          message.kind === "response" &&
          sequence !== undefined &&
          Number.isSafeInteger(sequence)
        )
          probe.lastResponseSequence = Math.max(probe.lastResponseSequence ?? -1, sequence);
        // Capture only the reviewed getEngineModules response shape, never the full host result.
        if (
          probe.observeEngineModules &&
          message?.source === "host" &&
          message.kind === "response" &&
          message.ok === true &&
          sequence !== undefined &&
          Number.isSafeInteger(sequence) &&
          sequence > (probe.engineModulesAfter ?? -1) &&
          sequence > (probe.engineModules?.sequence ?? -1)
        ) {
          const result = message.result as {
            physics?: { options?: Record<string, { label?: unknown }> };
            physics2d?: unknown;
            gfxWebgl2?: unknown;
            nativeCodeModules?: unknown;
          } | null;
          if (
            result &&
            typeof result === "object" &&
            !Array.isArray(result) &&
            Object.hasOwn(result, "physics2d") &&
            Object.hasOwn(result, "gfxWebgl2") &&
            Array.isArray(result.nativeCodeModules) &&
            result.nativeCodeModules.every((id) => typeof id === "string")
          ) {
            const options = result.physics?.options;
            if (
              options &&
              typeof options === "object" &&
              !Array.isArray(options) &&
              Object.keys(options).length &&
              Object.entries(options).every(
                ([id, option]) =>
                  id.length > 0 &&
                  option &&
                  typeof option === "object" &&
                  typeof option.label === "string" &&
                  option.label.trim().length > 0,
              )
            )
              probe.engineModules = {
                generation: probe.configurationGeneration,
                sequence,
                options: Object.fromEntries(
                  Object.entries(options).map(([id, option]) => [id, option.label as string]),
                ),
              };
          }
        }
        if (
          observeOpenpaas &&
          message?.source === "host" &&
          message.kind === "response" &&
          message.ok === true &&
          message.result &&
          typeof message.result === "object" &&
          !Array.isArray(message.result) &&
          "games" in message.result &&
          Array.isArray(message.result.games)
        ) {
          const games = message.result.games as Array<{ id?: unknown; codeVersion?: unknown }>;
          if (
            games.every(
              (game) =>
                typeof game.id === "string" &&
                /^\d+$/.test(game.id) &&
                (game.codeVersion === undefined || typeof game.codeVersion === "string"),
            )
          )
            probe.openpaasGames = games.map((game) => ({
              id: game.id as string,
              codeVersion: (game.codeVersion as string | undefined) ?? "",
            }));
          // Never retain the response's account token, environment or game names.
        }
        if (
          message?.source !== "host" ||
          message.kind !== "response" ||
          message.ok !== true ||
          !Array.isArray(message.result)
        )
          return;
        const tasks = message.result as Task[];
        if (
          !tasks.every(
            (task) =>
              task &&
              typeof task.id === "string" &&
              typeof task.platform === "string" &&
              typeof task.state === "string",
          )
        )
          return;
        // The packaged bridge numbers requests per Webview. A slower old getTasks response
        // must not overwrite a newer state or contaminate processing/terminal observations.
        const match = typeof message.id === "string" && /^webview:(\d+)$/.exec(message.id);
        if (!match) return;
        const requestSequence = Number(match[1]);
        if (
          !Number.isSafeInteger(requestSequence) ||
          requestSequence <= (probe.lastTaskRequestSequence ?? -1)
        )
          return;
        const at = Date.now();
        if (!tasks.length) {
          // The listener outlives the panel. Only a fresh history read may confirm emptiness.
          if (requestSequence > (probe.pendingEmpty?.requestSequence ?? -1))
            probe.pendingEmpty = { at, requestSequence };
          return;
        }
        probe.lastTaskRequestSequence = requestSequence;
        probe.pendingEmpty = undefined;
        for (const task of tasks) {
          const observation = (probe.observations[task.id] ??= { firstSeenAt: at });
          if (task.state === "waiting") observation.waitingAt ??= at;
          if (task.state === "processing") observation.processingAt ??= at;
          if (["success", "failure", "cancelled", "generated"].includes(task.state))
            observation.terminalAt ??= at;
        }
        probe.snapshots.push({
          at,
          requestSequence,
          tasks: tasks.map((task) => ({
            caseOptions: Object.fromEntries(
              caseKeys.map((path) => {
                let value: unknown = task.options;
                for (const part of path.split("."))
                  value =
                    value && typeof value === "object" && Object.hasOwn(value, part)
                      ? (value as Record<string, unknown>)[part]
                      : undefined;
                return [path, value];
              }),
            ),
            id: task.id,
            platform: task.platform,
            state: task.state,
            progress: task.progress,
            outputName: task.outputName,
            createdAt: task.createdAt,
            groupId: task.groupId,
            groupCreatedAt: task.groupCreatedAt,
            completedAt: task.completedAt,
            message: task.message?.slice(0, 1200),
            displayName: task.displayName,
            parentTaskId: task.parentTaskId,
            childTaskIds: task.childTaskIds,
            observation: { ...probe.observations[task.id] },
            specialOptions: specialFields.some((field) => field.key.split(".")[1] === task.platform)
              ? Object.fromEntries(
                  specialFields
                    .filter((field) => field.key.split(".")[1] === task.platform)
                    .map((field) => {
                      let value: unknown = task.options;
                      let present = true;
                      for (const key of field.key.split(".")) {
                        if (!value || typeof value !== "object" || !Object.hasOwn(value, key)) {
                          present = false;
                          value = undefined;
                          break;
                        }
                        value = (value as Record<string, unknown>)[key];
                      }
                      if (
                        field.arrayChoices &&
                        present &&
                        Array.isArray(value) &&
                        value.every((item) => typeof item === "string")
                      )
                        value = JSON.stringify([...value].sort());
                      if (field.redact && present) {
                        value =
                          typeof value === "string"
                            ? value
                              ? "[redacted:nonempty]"
                              : "[redacted:empty]"
                            : undefined;
                      }
                      return [
                        field.key,
                        {
                          present,
                          ...(typeof value === "boolean" ||
                          typeof value === "string" ||
                          typeof value === "number"
                            ? { value }
                            : {}),
                        },
                      ];
                    }),
                )
              : undefined,
            // Retain only this suite's inputs, never unrelated platform credentials.
            options:
              task.options &&
              Object.fromEntries(
                [
                  "name",
                  "buildPath",
                  "outputName",
                  "startScene",
                  "scenes",
                  "debug",
                  "sourceMaps",
                  "mangleProperties",
                  "inlineEnum",
                  "experimentalEraseModules",
                  "useSplashScreen",
                  "bundleCommonChunk",
                  "md5Cache",
                  "mainBundleIsRemote",
                  "server",
                  "mainBundleCompressionType",
                  "skipCompressTexture",
                  "packAutoAtlas",
                  "startSceneAssetBundle",
                  "nativeCodeBundleMode",
                  "wasmCompressionMode",
                  "overwriteProjectSettings",
                  "nextStages",
                  "buildStageGroup",
                ]
                  .filter((key) => Object.hasOwn(task.options!, key))
                  .map((key) => [key, task.options![key]]),
              ),
          })),
        });
        if (probe.snapshots.length > 24) probe.snapshots.shift();
      };
      window.__pinkBuildUiProbe = probe;
      window.addEventListener("message", probe.listener);
    };
    this.probeAttempted = true;
    await this.cdp.dom(
      install,
      specialFields,
      observeOpenpaas,
      caseKeys,
      this.probeOwner,
      this.configurationGeneration,
    );
    await this.checkProbe("installed");
  }

  /** Prepare passive metadata capture before opening a configuration; no task baseline or RPC. */
  async observeEngineModules(): Promise<void> {
    if (!this.probeAttempted) await this.installProbe();
    await this.checkProbe("engine-modules.prepare");
    await this.cdp.dom((document, owner) => {
      const probe = (document.defaultView as ProbeWindow).__pinkBuildUiProbe;
      if (!probe || probe.owner !== owner) throw new Error("候选观察器归属失效");
      probe.observeEngineModules = true;
    }, this.probeOwner);
  }

  private async beginConfigurationObservation() {
    this.configurationGenerationValue++;
    if (!this.probeAttempted) return;
    await this.checkProbe("configuration.open");
    await this.cdp.dom(
      (document, owner, generation) => {
        const probe = (document.defaultView as ProbeWindow).__pinkBuildUiProbe;
        if (!probe || probe.owner !== owner) throw new Error("候选观察器归属失效");
        probe.configurationGeneration = generation;
        probe.engineModulesAfter = probe.lastResponseSequence;
        delete probe.engineModules;
      },
      this.probeOwner,
      this.configurationGeneration,
    );
  }

  async enginePhysicsOptions(): Promise<Record<string, string>> {
    await this.checkProbe("engine-modules.read");
    try {
      return await waitFor(
        "当前配置页的 3D 物理候选元数据",
        async () => {
          const observed = await this.cdp.dom(
            (document, owner, generation) => {
              const probe = (document.defaultView as ProbeWindow).__pinkBuildUiProbe;
              if (!probe || probe.owner !== owner || probe.configurationGeneration !== generation)
                return { invalid: true as const };
              return {
                options:
                  probe.engineModules?.generation === generation
                    ? probe.engineModules.options
                    : undefined,
              };
            },
            this.probeOwner,
            this.configurationGeneration,
          );
          if ("invalid" in observed)
            throw new ConfigurationOperationError("context", "候选元数据不属于当前配置页", "stop");
          return observed.options;
        },
        15_000,
        this.signal,
      );
    } catch (cause) {
      if (this.signal.aborted || cause instanceof ConfigurationOperationError) throw cause;
      throw new ConfigurationOperationError(
        "precondition",
        "未观察到当前配置页的 3D 物理候选元数据",
        "blocked",
        {
          cause,
          diagnostic: {
            phase: "engine-modules.metadata",
            observations: {
              field: "overwriteProjectSettings.includeModules.physics",
              generation: this.configurationGeneration,
            },
          },
        },
      );
    }
  }

  async probeEvidence() {
    const errors: Array<{ phase: string; reason: string }> = [];
    const unavailable = (phase: string, error: unknown) => {
      errors.push({ phase, reason: error instanceof Error ? error.message : "观察器现场不可用" });
      return undefined;
    };
    const document = await this.cdp
      .contentDocumentNode()
      .catch((error: unknown) => unavailable("document", error));
    // The document and owner must survive a panel transition, not its outgoing controls.
    const frame = await this.frameState(false).catch((error: unknown) => unavailable("frame", error));
    const state = await this.cdp
      .dom((document) => {
        const probe = (document.defaultView as ProbeWindow).__pinkBuildUiProbe;
        return { owner: probe?.owner, readyState: document.readyState };
      })
      .catch((error: unknown) => unavailable("probe", error));
    return {
      hostName: this.hostName,
      phase: this.probePhase,
      installedDocument: this.probeDocument,
      currentDocument: document,
      frame,
      documentChanged:
        document !== undefined && this.probeDocument !== undefined
          ? document !== this.probeDocument
          : undefined,
      expectedOwner: this.probeOwner,
      currentOwner: state?.owner,
      readyState: state?.readyState,
      errors,
    };
  }

  private async checkProbe(phase: string) {
    this.probePhase = phase;
    const evidence = await this.probeEvidence();
    if (
      evidence.currentDocument !== this.probeDocument ||
      evidence.currentOwner !== this.probeOwner ||
      evidence.frame?.activeFrames !== 1 ||
      evidence.frame.pendingFrames !== 0
    )
      throw new ConfigurationOperationError(
        "task",
        `任务观察器归属失效（${phase}；文档 ${evidence.installedDocument ?? "未知"} → ${evidence.currentDocument ?? "不可用"}；监听${evidence.currentOwner === this.probeOwner ? "存在" : evidence.currentOwner ? "归属不符" : "缺失"}；待切换 Frame ${evidence.frame?.pendingFrames ?? "未知"}），停止后续提交`,
        "stop",
        { diagnostic: { phase: "task-observer", observations: evidence } },
      );
  }

  async snapshots(): Promise<TaskSnapshot[]> {
    const snapshots = await this.cdp.dom((document) => {
      const probe = (document.defaultView as ProbeWindow).__pinkBuildUiProbe;
      if (!probe) throw new Error("任务观察器丢失，Frame 可能已重建；本次执行无法继续取证");
      return probe.snapshots;
    });
    return snapshots.map((snapshot) => this.fingerprintSnapshot(snapshot));
  }

  async latestSnapshot(since?: number, historyOpen = false): Promise<TaskSnapshot | undefined> {
    const snapshot = await this.cdp.dom(
      (document, since, owner, historyOpen) => {
        const probe = (document.defaultView as ProbeWindow).__pinkBuildUiProbe;
        if (!probe || probe.owner !== owner) return { lost: true as const };
        const pending = probe.pendingEmpty;
        if (
          historyOpen &&
          pending &&
          typeof since === "number" &&
          pending.at >= since &&
          pending.requestSequence > (probe.lastTaskRequestSequence ?? -1)
        ) {
          const visible = (el: HTMLElement) =>
            el.getClientRects().length > 0 &&
            document.defaultView!.getComputedStyle(el).visibility === "visible";
          const shown = <T extends HTMLElement = HTMLElement>(selector: string) =>
            Array.from(document.querySelectorAll<T>(selector)).filter(visible);
          const unfilteredEmpty = () => {
            const pages = shown(".history-page");
            const lists = shown(".pk-build-inner");
            if (pages.length + lists.length !== 1) return false;
            if (pages.length) {
              const empty = shown(".history-page .history-empty");
              return (
                empty.length === 1 &&
                ["暂无构建记录", "No build records"].includes(empty[0].textContent?.trim() ?? "") &&
                !shown(".history-page .history-row").length &&
                !shown<HTMLInputElement>('.history-page input[type="search"]').some(
                  (input) => input.value,
                )
              );
            }
            const back = shown("button").filter((button) =>
              ["编译与打包结果", "Build & Package Results"].includes(button.innerText.trim()),
            );
            const search = shown<HTMLInputElement>("input[placeholder]");
            const filter = shown('button[data-slot="dropdown-menu-trigger"]:not([aria-label])');
            return (
              back.length === 1 &&
              ["暂无构建任务", "No build tasks"].includes(lists[0].textContent?.trim() ?? "") &&
              search.length === 1 &&
              !search[0].value &&
              filter.length === 1 &&
              ["All Platforms", "全部平台"].includes(filter[0].textContent?.trim() ?? "")
            );
          };
          let confirmed: boolean;
          try {
            confirmed = unfilteredEmpty();
          } catch (error) {
            // Both panels may be visible for a frame. Retry with a new scoped document.
            if (error instanceof Error && error.message === "可见 Builder 面板不唯一")
              return { latest: undefined };
            throw error;
          }
          if (confirmed) {
            probe.snapshots.push({ ...pending, tasks: [] });
            if (probe.snapshots.length > 24) probe.snapshots.shift();
            probe.lastTaskRequestSequence = pending.requestSequence;
            probe.pendingEmpty = undefined;
          }
        }
        const latest = probe.snapshots.at(-1);
        return {
          latest: latest && (since === undefined || latest.at >= since) ? latest : undefined,
        };
      },
      since,
      this.probeOwner,
      historyOpen,
    );
    if ("lost" in snapshot) {
      await this.checkProbe(this.probePhase);
      throw new Error("任务观察器在读取时失效，停止后续提交");
    }
    return snapshot.latest ? this.fingerprintSnapshot(snapshot.latest) : undefined;
  }

  private fingerprintSnapshot(snapshot: TaskSnapshot): TaskSnapshot {
    for (const task of snapshot.tasks) {
      for (const [key, value] of Object.entries(task.caseOptions ?? {})) {
        if (/(?:password|appkey|xxteaKey|appid)$/i.test(key) && typeof value === "string")
          task.caseOptions![key] = fieldFingerprint(value);
      }
      for (const key of this.fingerprintKeys) {
        const field = task.specialOptions?.[key];
        if (field?.present && typeof field.value === "string")
          field.value = fieldFingerprint(field.value);
      }
    }
    return snapshot;
  }

  private async verifyNavigation(beforeInput?: () => Promise<void>): Promise<void> {
    await beforeInput?.();
    if ((await this.caseDom(readForm)).state !== "awaiting-dialog")
      throw new ConfigurationOperationError(
        "context",
        "构建入口已有未归属配置页，保留原页面并停止导航",
        "stop",
      );
  }

  async home(beforeInput?: () => Promise<void>): Promise<void> {
    await beforeInput?.();
    const back = await waitForPanel(
      "定位构建记录返回按钮",
      async () => {
        await this.verifyNavigation();
        return this.point("button", "编译与打包结果");
      },
      10_000,
      this.signal,
    );
    if (!back) return;
    // After resolving coordinates never wait through a panel replacement.
    await this.click("button", "编译与打包结果", undefined, undefined, () =>
      this.verifyNavigation(beforeInput),
    );
    await waitForPanel(
      "构建记录关闭并返回首页",
      async () => (await this.onHomePage()) || undefined,
      10_000,
      this.signal,
    );
  }

  async historySnapshot(readOnly = false): Promise<TaskSnapshot> {
    if (
      readOnly &&
      (await this.cdp.dom((document) =>
        Boolean(
          document.querySelector('[data-option-key="name"] input, button[aria-label="Close"]'),
        ),
      ))
    )
      throw new Error("配置弹窗正在打开；历史只读检查不会关闭或保存用户配置，请先正常关闭弹窗");
    // The real history page mounts and requests its own tasks; the observer only reads responses.
    await this.checkProbe("history.before-home");
    await this.home(() => this.checkProbe("history.before-home-input"));
    await this.checkProbe("history.before-open");
    const openedAt = await this.click("button", "查看构建记录", undefined, undefined, () =>
      this.verifyNavigation(() => this.checkProbe("history.before-open-input")),
    );
    await this.checkProbe("history.after-open");
    return waitFor("历史页面的任务基线", () => this.latestSnapshot(openedAt, true), 30_000, this.signal);
  }

  async baseline(readOnly = false): Promise<Task[]> {
    this.probePhase = "baseline.history";
    const snapshot = await this.historySnapshot(readOnly);
    if (snapshot.tasks.some((task) => ["waiting", "processing"].includes(task.state))) {
      throw new Error("当前存在活动构建任务，本轮不混入既有队列");
    }
    this.probePhase = "baseline.return-home";
    await this.home();
    await this.checkProbe("baseline.complete");
    return snapshot.tasks;
  }

  async configuration(
    platform?: Pick<Platform, "id" | "label">,
    fieldKeys: string[] = ["debug"],
    onState?: (state: ConfigurationReadiness["states"][number]) => void,
  ): Promise<Configuration> {
    await this.home();
    await this.beginConfigurationObservation();
    const definition = platformEntry(platform?.id ?? "web-desktop");
    this.expectedConfigurationTitles = platformConfigurationTitles(definition);
    const openedAt = await this.click(
      "platform",
      definition.label,
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      platformCardNames(definition),
    );
    const configuration = await this.readConfiguration(fieldKeys, openedAt, onState);
    this.bindHistoryPlatformTitle(
      platform?.id ?? "web-desktop",
      (await this.configurationIdentity()).title,
    );
    return configuration;
  }

  async openConfigurationPage(
    target: string | string[] | PlatformCardTarget,
    beforeInput?: () => Promise<void>,
  ): Promise<FormView> {
    await this.home(beforeInput);
    await this.beginConfigurationObservation();
    this.expectedConfigurationTitles = undefined;
    const cardTarget = typeof target === "string" ? [target] : target;
    const label = Array.isArray(cardTarget)
      ? cardTarget.join(" / ")
      : cardTarget.observed.label || cardTarget.id;
    let click: PlatformClickEvidence | undefined;
    let firstState: FormView["state"] | undefined;
    let lastState: FormView["state"] | undefined;
    try {
      await this.click(
        "platform",
        label,
        undefined,
        undefined,
        () => this.verifyNavigation(beforeInput),
        false,
        (evidence) => {
          click = evidence;
        },
        undefined,
        cardTarget,
      );
      return await this.configurationPage((state) => {
        firstState ??= state;
        lastState = state;
      });
    } catch (cause) {
      if (!click || this.signal.aborted) throw cause;
      throw new ConfigurationOperationError("context", "配置页未能确认，停止后续输入", "stop", {
        cause,
        diagnostic: {
          phase: "configuration-open",
          observations: { platform: label, click, firstState, lastState },
        },
      });
    }
  }

  async probePlatform(
    label: string,
    readyLabels: string[] = [],
    target?: Omit<PlatformCardTarget, "observed">,
  ) {
    const observation = await this.caseDom(
      (document, label, readyLabels, target) => {
        const window = document.defaultView as Window & { __pink__?: { category?: unknown } };
        if (target?.categoryId !== undefined && window.__pink__?.category !== target.categoryId)
          return null;
        const visible = (el: Element) =>
          (el as HTMLElement).getClientRects().length > 0 &&
          el.ownerDocument.defaultView!.getComputedStyle(el).visibility === "visible";
        // Same owned Builder scope as point(): visible same-origin descendants only.
        // The home footer and its cards may belong to different nested documents.
        const documents: Document[] = [];
        let unreadable = false;
        const scan = (doc: Document) => {
          if (documents.includes(doc)) return;
          documents.push(doc);
          for (const frame of doc.querySelectorAll<HTMLIFrameElement>("iframe")) {
            if (!visible(frame)) continue;
            let child: Document | null;
            try {
              child = frame.contentDocument;
            } catch {
              child = null;
            }
            if (child) scan(child);
            else unreadable = true;
          }
        };
        scan(document);
        const query = (selector: string) =>
          documents.flatMap((doc) => [...doc.querySelectorAll(selector)]);
        const ready =
          !query('button[aria-label="Close"]').some(visible) &&
          query("button").some(
            (button) =>
              visible(button) &&
              [
                "查看构建记录",
                "编译与打包结果",
                "View build history",
                "Build & Package Results",
              ].includes(button.textContent?.trim() ?? ""),
          ) &&
          !query('[aria-busy="true"],[data-loading="true"]').some(visible);
        const homes = documents
          .map((doc) => [...doc.querySelectorAll(".platform-card,.pk-card")])
          .filter((cards) => cards.length);
        const all = homes.flat();
        const title = (card: Element) =>
          card.querySelector(".platform-card-title,.pk-card-foot")?.textContent?.trim() ?? "";
        const named = (name: string) => all.filter((card) => title(card) === name);
        const cards = target
          ? all.filter((card) => {
              const id =
                card.getAttribute("data-platform-id") ?? card.getAttribute("data-platform");
              return id ? id === target.id : target.names.includes(title(card));
            })
          : named(label);
        const complete =
          ready &&
          homes.length === 1 &&
          !unreadable &&
          !!readyLabels.length &&
          readyLabels.every((name) => named(name).length === 1 && visible(named(name)[0]));
        return {
          scopeReady: ready,
          scopeComplete: complete,
          matchCount: ready ? cards.length : null,
          presence:
            !ready ||
            unreadable ||
            homes.length > 1 ||
            cards.length > 1 ||
            (!cards.length && !complete)
              ? ("undetermined" as const)
              : cards.length
                ? ("present" as const)
                : ("absent" as const),
          visible: cards.length === 1 ? visible(cards[0]) : null,
          readable: false,
          writable: false,
          control: "platform-card",
          reason: !ready
            ? ("not-ready" as const)
            : homes.length > 1 || cards.length > 1
              ? ("ambiguous" as const)
              : unreadable || (!cards.length && !complete)
                ? ("incomplete-scope" as const)
                : undefined,
        };
      },
      label,
      readyLabels,
      target,
    );
    if (!observation)
      throw new ConfigurationOperationError(
        "context",
        `当前构建分类与平台探查范围不一致：${target?.categoryId}`,
        "stop",
      );
    return observation;
  }

  async discoverHome() {
    return this.caseDom(readBuilderHomeScope);
  }

  async configurationPage(observeState?: (state: FormView["state"]) => void): Promise<FormView> {
    let previous = "";
    let stableAt = Date.now();
    return waitForPanel(
      "配置页字段加载稳定（允许校验提示和禁用的构建按钮）",
      async () => {
        const last = previous;
        previous = "";
        const view = await this.cdp.dom(readForm);
        observeState?.(view.state);
        if (view.state === "no-options") throw new Error("配置加载失败：该平台暂无可配置参数");
        if (view.state !== "form") return undefined;
        previous = JSON.stringify(view);
        if (previous !== last) {
          stableAt = Date.now();
          return undefined;
        }
        return Date.now() - stableAt >= 600 ? view : undefined;
      },
      this.configurationTimeoutMs,
      this.signal,
    );
  }

  async openpaasPage(verify?: () => Promise<void>) {
    let last: {
      uiFound: boolean;
      disabled?: boolean;
      candidateCount?: number;
      gamesObserved: boolean;
    } = { uiFound: false, gamesObserved: false };
    return waitFor(
      "OpenPaaS账号的已有游戏列表及UI联动稳定",
      async () => {
        await verify?.();
        const ui = await this.cdp.dom(readOpenpaasPage);
        const games = await this.cdp.dom(
          (document) => (document.defaultView as ProbeWindow).__pinkBuildUiProbe?.openpaasGames,
        );
        await verify?.();
        last = {
          uiFound: !!ui,
          disabled: ui?.disabled,
          candidateCount: ui?.ids.length,
          gamesObserved: !!games,
        };
        if (!ui || ui.disabled || !games) return undefined;
        if (!games.length)
          throw new ConfigurationOperationError(
            "precondition",
            "当前账号没有已有游戏；不会创建游戏",
            "blocked",
            {
              diagnostic: {
                phase: "platform-prerequisite",
                observations: { kind: "account-or-service", platform: "openpaas", ...last },
              },
            },
          );
        if (ui.ids.length !== games.length || games.some((game) => !ui.ids.includes(game.id)))
          return undefined;
        return { ...ui, games };
      },
      this.configurationTimeoutMs,
      this.signal,
    ).catch((cause) => {
      if (
        !(cause instanceof Error) ||
        cause.message !== "等待超时：OpenPaaS账号的已有游戏列表及UI联动稳定"
      )
        throw cause;
      throw new ConfigurationOperationError(
        "precondition",
        last.uiFound
          ? "OpenPaaS 账号、已有游戏或服务前提尚未就绪，未提交构建"
          : "执行能力不足：未识别 OpenPaaS 已有游戏控件，未提交构建",
        "blocked",
        {
          cause,
          diagnostic: {
            phase: last.uiFound ? "platform-prerequisite" : "runtime-capability",
            observations: {
              kind: last.uiFound ? "account-or-service" : "execution-support",
              platform: "openpaas",
              ...last,
            },
          },
        },
      );
    });
  }

  async selectOpenpaasGame(id: string, beforeInput?: () => Promise<void>): Promise<void> {
    const before = await this.openpaasPage();
    assertExistingGameSelectable(before, id);
    await this.click(
      "native-select",
      "packages.openpaas.appid",
      "OpenPaaS 游戏",
      undefined,
      beforeInput,
    );
    // Numeric typeahead goes directly to an existing ID. Do not traverse the create option.
    await beforeInput?.();
    await this.page.keyboard.type(id, { delay: 20 });
    await beforeInput?.();
    await this.page.keyboard.press("Enter");
    await this.page.keyboard.press("Tab");
    await waitFor(
      "已有游戏选择及代码版本联动回读",
      async () => {
        const after = await this.openpaasPage();
        const expected = after.games.find((game) => game.id === id);
        return after.id === id && expected && after.codeVersion === expected.codeVersion
          ? true
          : undefined;
      },
      this.configurationTimeoutMs,
      this.signal,
    );
  }

  async formCheckbox(key: string, value: boolean): Promise<void> {
    const before = await this.configurationPage();
    const field = before.fields.find((field) => field.key === key);
    const checkbox = field?.controls.find((control) => control.type === "checkbox");
    if (!checkbox || checkbox.disabled) throw new Error(`字段不可编辑：${key}`);
    if (checkbox.value !== value) await this.click("checkbox", key);
    const after = await this.configurationPage();
    if (
      after.fields
        .find((field) => field.key === key)
        ?.controls.find((control) => control.type === "checkbox")?.value !== value
    )
      throw new Error(`字段UI回读不一致：${key}`);
  }

  async readConfiguration(
    fieldKeys: string[],
    openedAt = Date.now(),
    onState?: (state: ConfigurationReadiness["states"][number]) => void,
    purpose: "build" | "ui" = "build",
  ): Promise<Configuration> {
    let last = "";
    let stableSince = Date.now();
    const evidence: ConfigurationReadiness = {
      openedAt,
      timeoutMs: this.configurationTimeoutMs,
      states: [],
    };
    this.readiness = evidence;
    const record = (state: string, missingField?: string, optionCount?: number) => {
      const previous = evidence.states.at(-1);
      if (
        previous?.state !== state ||
        previous?.missingField !== missingField ||
        previous?.optionCount !== optionCount
      ) {
        const entry = { at: Date.now(), state, missingField, optionCount };
        evidence.states.push(entry);
        onState?.(entry);
      }
    };
    return waitForPanel(
      "配置及构建按钮就绪",
      async () => {
        try {
          const snapshot = await this.cdp.dom(
            (document, fieldKeys, expectedTitles, purpose) => {
              const close = document.querySelector<HTMLButtonElement>('button[aria-label="Close"]');
              const modal = close?.parentElement?.parentElement;
              if (!modal || modal.getClientRects().length === 0)
                return { state: "awaiting-dialog" };
              const title = close!.parentElement?.querySelector("span")?.textContent?.trim();
              if (expectedTitles && (!title || !expectedTitles.includes(title)))
                throw new Error(
                  `配置页平台身份不一致，预期 ${expectedTitles.join(" / ")}，实际 ${title || "（空）"}`,
                );
              const hasPrompt = (texts: string[]) =>
                Array.from(modal.querySelectorAll<HTMLElement>("div")).some(
                  (element) =>
                    element.getClientRects().length > 0 &&
                    element.children.length === 0 &&
                    texts.includes(element.textContent?.trim() ?? ""),
                );
              if (hasPrompt(["该平台暂无可配置参数", "No options available for this platform"]))
                return { state: "no-options" };
              if (hasPrompt(["加载参数中…", "正在加载选项…", "Loading options..."]))
                return { state: "loading-options" };
              const optionCount = modal.querySelectorAll("[data-option-key]").length;
              const input = (key: string) =>
                modal.querySelector<HTMLInputElement>(`[data-option-key="${key}"] input`);
              const path = Array.from(
                modal.querySelectorAll<HTMLInputElement>('[data-option-key="buildPath"] input'),
              );
              const scene = modal
                .querySelector('[data-option-key="startScene"] button')
                ?.textContent?.trim();
              if (!input("name") || path.length !== 2 || !scene || !input("startScene")?.value)
                return {
                  state: "awaiting-fields",
                  missingField: "name/buildPath/startScene",
                  optionCount,
                };
              if (purpose === "build" && modal.querySelector('[role="alert"]'))
                return { state: "validation-error", optionCount };
              const fields: Record<string, boolean | string> = {};
              for (const key of fieldKeys) {
                const row = modal.querySelector<HTMLElement>(
                  `[data-option-key="${CSS.escape(key)}"]`,
                );
                if (!row || row.getClientRects().length === 0)
                  return { state: "awaiting-fields", missingField: key, optionCount };
                const interactive = row.querySelector<HTMLElement>(
                  '[role="checkbox"],[role="combobox"],input:not([type="hidden"]):not([type="checkbox"])',
                );
                if (
                  !interactive ||
                  interactive.getAttribute("aria-disabled") === "true" ||
                  (key !== "server" &&
                    interactive instanceof document.defaultView!.HTMLInputElement &&
                    interactive.disabled)
                )
                  return { state: "controls-disabled", missingField: key, optionCount };
                const checkbox = row.querySelector('[role="checkbox"]');
                if (checkbox) {
                  const value = checkbox.getAttribute("aria-checked");
                  if (value !== "true" && value !== "false")
                    throw new Error(`无法读取复选框：${key}`);
                  fields[key] = value === "true";
                } else {
                  const control = row.querySelector<HTMLInputElement>(
                    'input:not([type="checkbox"])',
                  );
                  if (!control) throw new Error(`无法读取字段值：${key}`);
                  fields[key] = control.value;
                }
              }
              const selectedScenes = Array.from(
                modal.querySelectorAll<HTMLInputElement>(
                  '[data-option-key="scenes"] input[type="checkbox"]:checked',
                ),
              ).map((checkbox) => {
                let parent: HTMLElement | null = checkbox.parentElement;
                while (parent && !parent.innerText.includes("db://")) parent = parent.parentElement;
                return parent?.innerText.trim() ?? "";
              });
              return {
                state: "form",
                optionCount,
                configuration: {
                  name: input("name")!.value,
                  buildPath: path[0].value,
                  outputName: path[1].value,
                  startScene: scene,
                  startSceneId: input("startScene")!.value,
                  debug: input("debug")?.checked ?? false,
                  selectedScenes,
                  fields,
                },
              };
            },
            fieldKeys,
            this.expectedConfigurationTitles,
            purpose,
          );
          if (snapshot.state !== "form" || !snapshot.configuration) {
            record(snapshot.state, snapshot.missingField, snapshot.optionCount);
            last = "";
            if (snapshot.state === "no-options")
              throw new Error("配置加载失败：页面显示该平台暂无可配置参数");
            if (snapshot.state === "validation-error")
              throw new Error("构建配置存在校验提示，停止提交");
            return undefined;
          }
          if (purpose === "build" && !(await this.point("button", "构建"))) {
            record("controls-disabled", "构建", snapshot.optionCount);
            last = "";
            return undefined;
          }
          const value = JSON.stringify(snapshot.configuration);
          if (value !== last) {
            last = value;
            stableSince = Date.now();
            record("stabilizing", undefined, snapshot.optionCount);
            return undefined;
          }
          if (Date.now() - stableSince < 600) return undefined;
          evidence.readyAt = Date.now();
          record("ready", undefined, snapshot.optionCount);
          return snapshot.configuration;
        } catch (error) {
          if (errorMessage(error).includes("CDP 请求超时：Runtime.evaluate")) {
            record("renderer-unresponsive");
            last = "";
            return undefined;
          }
          throw error;
        }
      },
      this.configurationTimeoutMs,
      this.signal,
    ).catch((error: unknown) => {
      if (this.signal.aborted) throw error;
      const state = evidence.states.at(-1);
      throw new ConfigurationReadinessError(
        `${errorMessage(error)}；配置状态：${state?.state ?? "unknown"}${state?.missingField ? `；未就绪项：${state.missingField}` : ""}`,
        evidence,
      );
    });
  }

  async closeConfiguration(beforeInput?: () => Promise<void>): Promise<void> {
    if (!beforeInput && !(await waitForPanel(
      "定位配置页关闭按钮", () => this.point("close", "Close"), 10_000, this.signal,
    ))) {
      this.configurationGenerationValue++;
      return;
    }
    try {
      await this.click("close", "Close", undefined, undefined, beforeInput);
    } finally {
      this.configurationGenerationValue++;
    }
    await waitForPanel(
      "关闭配置弹窗",
      () =>
        this.cdp.dom((document) =>
          document.querySelector('[data-option-key="name"] input') ||
          document.querySelector(".builder-application-page")?.getClientRects().length ? undefined : true,
        ),
      10_000,
      this.signal,
    );
  }

  async setField(key: string, value: boolean | string): Promise<boolean> {
    if (
      key === "sourceMaps" &&
      (typeof value !== "string" || !["false", "true", "inline"].includes(value))
    )
      throw new Error("Source Map目标值无效");
    const before = await this.readConfiguration([key]);
    if (before.fields[key] === value) return false;
    if (typeof value === "boolean") await this.click("checkbox", key);
    else if (key === "server") {
      await this.click("text", key);
      await this.page.keyboard.press("ControlOrMeta+A");
      if (value) await this.page.keyboard.insertText(value);
      else await this.page.keyboard.press("Backspace");
      await this.page.keyboard.press("Tab");
    } else {
      await this.click("select", key);
      if (key === "sourceMaps")
        await this.click(
          "enum-option",
          JSON.stringify(value === "inline" ? value : value === "true"),
        );
      else await this.click("option", selectionLabel(value));
    }
    const after = await this.readConfiguration([key]);
    if (after.fields[key] !== value)
      throw new Error(
        `字段回读不一致：${key}，期望 ${JSON.stringify(value)}，实际 ${JSON.stringify(after.fields[key])}`,
      );
    return true;
  }

  async specialLayout(fields: SpecialField[]): Promise<{
    variant: "generic" | "vivo-custom";
    fields: SpecialField[];
    uiUncovered: string[];
  }> {
    if (!fields.some((field) => field.key.startsWith("packages.vivo-mini-game.")))
      return { variant: "generic", fields, uiUncovered: [] };
    const custom = await this.cdp.dom((document) => {
      if (document.querySelector('[data-option-key="packages.vivo-mini-game.package"]'))
        return false;
      const labels = Array.from(document.querySelectorAll('[data-slot="field-label"]')).map(
        (label) => label.textContent?.trim(),
      );
      if (
        !document.querySelector('input[buttontext="private.pem 路径"]') ||
        ![
          "游戏包名",
          "屏幕方向",
          "使用调试秘钥库",
          "private.pem 路径",
          "certificate.pem 路径",
        ].every((label) => labels.includes(label))
      )
        throw new Error("未知 vivo 专属表单结构");
      for (const key of ["appid", "appkey", "separateEngine"])
        if (document.querySelector(`[data-option-key="packages.vivo-mini-game.${key}"]`))
          throw new Error("vivo 自定义表单字段集合发生变化");
      return true;
    });
    if (!custom) return { variant: "generic", fields, uiUncovered: [] };
    const labels: Record<string, string> = {
      package: "游戏包名",
      deviceOrientation: "屏幕方向",
      useDebugKey: "使用调试秘钥库",
      privatePemPath: "private.pem 路径",
      certificatePemPath: "certificate.pem 路径",
    };
    const uiUncovered = fields
      .filter((field) =>
        ["appid", "appkey", "separateEngine"].includes(field.key.split(".").at(-1)!),
      )
      .map((field) => field.key);
    return {
      variant: "vivo-custom",
      uiUncovered,
      fields: fields
        .filter((field) => !uiUncovered.includes(field.key))
        .map((field) => {
          const key = field.key.split(".").at(-1)!;
          return labels[key]
            ? {
                ...field,
                uiLabel: labels[key],
                ...(key === "deviceOrientation" ? { nativeSelect: true } : {}),
              }
            : field;
        }),
    };
  }

  async expandSection(label: string, beforeInput?: () => Promise<void>): Promise<void> {
    const expanded = await this.cdp.dom(
      (document, labels) => {
        const headers = Array.from(
          document.querySelectorAll<HTMLElement>('[role="button"][tabindex]'),
        ).filter((el) => labels.includes(el.innerText.trim()) && el.getClientRects().length > 0);
        if (headers.length !== 1) throw new Error(`折叠分组不唯一：${labels[0]}`);
        return Boolean(headers[0].parentElement?.querySelector("input"));
      },
      builderUiLabels("section", label),
    );
    if (!expanded) await this.click("section", label, undefined, undefined, beforeInput);
  }

  async setSpecialField(field: SpecialField, input?: FieldValue): Promise<boolean> {
    if (field.redact) throw new Error(`不写入私密字段：${field.key}`);
    const before = await this.readSpecialFields([field]);
    if (before[field.key] === field.expected) return false;
    if (field.type === "boolean") {
      await this.click("checkbox", field.key, field.uiLabel, field.choiceLabel);
    } else if (field.nativeSelect) {
      const index = await this.cdp.dom((document, field) => {
        const rows = field.uiLabel
          ? Array.from(document.querySelectorAll<HTMLElement>('[data-slot="field"]')).filter(
              (row) =>
                row.querySelector(':scope > [data-slot="field-label"]')?.textContent?.trim() ===
                field.uiLabel,
            )
          : Array.from(
              document.querySelectorAll<HTMLElement>(
                `[data-option-key="${CSS.escape(field.key)}"]`,
              ),
            );
        if (rows.length !== 1) throw new Error(`原生下拉控件不唯一：${field.key}`);
        const options = Array.from(rows[0].querySelectorAll<HTMLOptionElement>("select option"));
        const index = options.findIndex(
          (option) => option.value === field.expected && !option.disabled,
        );
        if (index < 0) throw new Error(`原生下拉值不存在：${field.key}`);
        return index;
      }, field);
      await this.click("native-select", field.key, field.uiLabel);
      await this.page.keyboard.press("Home");
      for (let step = 0; step < index; step++) await this.page.keyboard.press("ArrowDown");
      await this.page.keyboard.press("Enter");
      await this.page.keyboard.press("Tab");
    } else {
      const combo = await this.cdp.dom(
        (document, key) =>
          Boolean(
            document.querySelector(`[data-option-key="${CSS.escape(key)}"] [role="combobox"]`),
          ),
        field.key,
      );
      if (combo) {
        await this.click("select", field.key);
        await this.click("enum-option", JSON.stringify(field.expected));
      } else {
        await this.click("text", field.key, field.uiLabel);
        await this.page.keyboard.press("ControlOrMeta+A");
        if (String(input ?? field.expected))
          await this.page.keyboard.insertText(String(input ?? field.expected));
        else await this.page.keyboard.press("Backspace");
        await this.page.keyboard.press("Tab");
      }
    }
    const after = await this.readSpecialFields([field]);
    if (after[field.key] !== field.expected)
      throw new Error(
        `专属配置回读不一致：${field.key}，期望 ${JSON.stringify(field.expected)}，实际 ${JSON.stringify(after[field.key])}`,
      );
    return true;
  }

  async readSpecialFields(fields: SpecialFieldContract[]): Promise<Record<string, FieldValue>> {
    let last = "";
    let stableSince = Date.now();
    let missingField: string | undefined;
    return waitForPanel(
      "专属选项基准就绪",
      async () => {
        const snapshot = await this.cdp.dom((document, fields) => {
          const values: Record<string, FieldValue> = {};
          for (const field of fields) {
            const rows = field.uiLabel
              ? Array.from(document.querySelectorAll<HTMLElement>('[data-slot="field"]')).filter(
                  (row) =>
                    row.querySelector(':scope > [data-slot="field-label"]')?.textContent?.trim() ===
                    field.uiLabel,
                )
              : Array.from(
                  document.querySelectorAll<HTMLElement>(
                    `[data-option-key="${CSS.escape(field.key)}"]`,
                  ),
                );
            if (rows.length > 1) throw new Error(`专属控件不唯一：${field.key}`);
            const row = rows[0];
            if (!row || row.getClientRects().length === 0) return { missingField: field.key };
            if (field.arrayChoices) {
              const selected: string[] = [];
              for (const choice of field.arrayChoices) {
                const choices = Array.from(row.querySelectorAll<HTMLLabelElement>("label")).filter(
                  (label) => label.textContent?.trim() === choice,
                );
                if (choices.length !== 1)
                  throw new Error(`数组候选控件不唯一：${field.key}/${choice}`);
                const checked = choices[0]
                  .querySelector('[role="checkbox"]')
                  ?.getAttribute("aria-checked");
                if (checked !== "true" && checked !== "false")
                  throw new Error(`数组候选不可读：${field.key}/${choice}`);
                if (checked === "true") selected.push(choice);
              }
              values[field.key] = JSON.stringify(selected.sort());
            } else if (field.type === "boolean") {
              const choices = field.choiceLabel
                ? Array.from(row.querySelectorAll<HTMLLabelElement>("label")).filter(
                    (label) => label.textContent?.trim() === field.choiceLabel,
                  )
                : [row];
              if (choices.length !== 1) throw new Error(`专属复选框标签不唯一：${field.key}`);
              const value = choices[0]
                .querySelector('[role="checkbox"]')
                ?.getAttribute("aria-checked");
              if (value !== "true" && value !== "false")
                throw new Error(`无法读取专属复选框：${field.key}`);
              values[field.key] = value === "true";
            } else if (field.nativeSelect) {
              const select = row.querySelector<HTMLSelectElement>("select");
              if (!select || select.selectedOptions.length !== 1)
                throw new Error(`无法读取专属原生下拉框：${field.key}`);
              values[field.key] = field.type === "number" ? Number(select.value) : select.value;
            } else {
              const input = row.querySelector<HTMLInputElement>('input:not([type="checkbox"])');
              if (!input) throw new Error(`无法读取专属控件：${field.key}`);
              if (field.redact)
                values[field.key] = input.value ? "[redacted:nonempty]" : "[redacted:empty]";
              else if (field.type === "number") {
                if (input.type !== "number" || !Number.isFinite(input.valueAsNumber))
                  throw new Error(`专属数字类型不一致：${field.key}`);
                values[field.key] = input.valueAsNumber;
              } else values[field.key] = input.value;
            }
          }
          return { values };
        }, fields);
        if ("missingField" in snapshot) {
          missingField = snapshot.missingField;
          last = "";
          return undefined;
        }
        for (const field of fields.filter((field) => field.minimum !== undefined)) {
          const value = snapshot.values[field.key];
          if (typeof value !== "number" || !Number.isFinite(value) || value < field.minimum!)
            throw new Error(`当前字段不满足用例前提：${field.key} >= ${field.minimum}`);
        }
        for (const field of fields.filter((field) => field.fingerprint)) {
          const value = snapshot.values[field.key];
          if (typeof value !== "string") throw new Error(`摘要字段类型不一致：${field.key}`);
          snapshot.values[field.key] = fieldFingerprint(value);
        }
        missingField = undefined;
        const key = JSON.stringify(snapshot.values);
        if (key !== last) {
          last = key;
          stableSince = Date.now();
          return undefined;
        }
        return Date.now() - stableSince >= 600 ? snapshot.values : undefined;
      },
      60_000,
      this.signal,
    ).catch((error: unknown) => {
      if (missingField) throw new Error(`${errorMessage(error)}；专属字段未显示：${missingField}`);
      throw error;
    });
  }

  async assertSpecialHidden(fields: SpecialField[]): Promise<void> {
    if (!fields.length) return;
    await waitForPanel(
      "条件控件隐藏",
      async () => {
        const hidden = await this.cdp.dom(
          (document, fields) =>
            fields.every((field) => {
              const rows = field.uiLabel
                ? Array.from(document.querySelectorAll<HTMLElement>('[data-slot="field"]')).filter(
                    (row) =>
                      row
                        .querySelector(':scope > [data-slot="field-label"]')
                        ?.textContent?.trim() === field.uiLabel,
                  )
                : Array.from(
                    document.querySelectorAll<HTMLElement>(
                      `[data-option-key="${CSS.escape(field.key)}"]`,
                    ),
                  );
              if (rows.length > 1) throw new Error(`条件控件不唯一：${field.key}`);
              if (!rows.length || !rows[0].getClientRects().length) return true;
              if (field.choiceLabel) {
                const choices = Array.from(
                  rows[0].querySelectorAll<HTMLLabelElement>("label"),
                ).filter((label) => label.textContent?.trim() === field.choiceLabel);
                if (choices.length > 1) throw new Error(`条件候选不唯一：${field.key}`);
                return !choices.length || !choices[0].getClientRects().length;
              }
              return false;
            }),
          fields,
        );
        return hidden ? true : undefined;
      },
      this.configurationTimeoutMs,
      this.signal,
    );
  }

  async checkMobileWebGPUHint(enabled: boolean): Promise<{
    previewProtocol: "http:" | "https:" | "unavailable";
    warningRequired: boolean;
    warningVisible: boolean;
  }> {
    let last = "";
    let stableSince = Date.now();
    return waitForPanel(
      "WebGPU预览提示联动",
      async () => {
        const snapshot = await this.cdp.dom((document, enabled) => {
          const row = (label: string) => {
            const rows = Array.from(
              document.querySelectorAll<HTMLElement>('[data-slot="field"]'),
            ).filter(
              (item) =>
                item.querySelector(':scope > [data-slot="field-label"]')?.textContent?.trim() ===
                  label && item.getClientRects().length > 0,
            );
            if (rows.length !== 1) throw new Error(`Web手机提示行不唯一：${label}`);
            return rows[0];
          };
          const qr = row("预览二维码");
          const preview = row("预览地址");
          if ([qr, preview].some((item) => item.textContent?.includes("Loading...")))
            return undefined;
          const url = preview.querySelector<HTMLAnchorElement>("a[href]")?.href;
          const protocol = url ? new URL(url).protocol : "unavailable";
          if (!["http:", "https:", "unavailable"].includes(protocol))
            throw new Error("未知预览URL协议");
          const warningRequired = enabled && protocol === "http:";
          const warningVisible =
            Boolean(
              qr.querySelector(
                'a[href="https://developer.mozilla.org/en-US/docs/Web/Security/Secure_Contexts"]',
              ),
            ) &&
            Boolean(qr.textContent?.includes("启用 WebGPU 时无法使用本地 HTTP 服务器在手机上预览"));
          if (warningRequired !== warningVisible) return undefined;
          return {
            previewProtocol: protocol as "http:" | "https:" | "unavailable",
            warningRequired,
            warningVisible,
          };
        }, enabled);
        if (!snapshot) {
          last = "";
          return undefined;
        }
        const key = JSON.stringify(snapshot);
        if (key !== last) {
          last = key;
          stableSince = Date.now();
          return undefined;
        }
        return Date.now() - stableSince >= 600 ? snapshot : undefined;
      },
      this.configurationTimeoutMs,
      this.signal,
    );
  }

  bindHistoryPlatformTitle(platform: string, title: string): void {
    if (!platform || !title.trim())
      throw new ConfigurationOperationError("context", "缺少已核对的平台配置页标题", "stop");
    this.historyPlatformTitles.set(platform, title.trim());
  }

  historyCardEvidence() {
    return structuredClone(this.lastCardEvidence);
  }

  async successText(outputName: string, platform: string): Promise<string | undefined> {
    this.lastCardEvidence = undefined;
    const title = this.historyPlatformTitles.get(platform);
    if (!title)
      throw new ConfigurationOperationError("context", "结果卡片缺少本轮已核对的平台身份", "stop");
    const observed = await this.cdp.dom(
      readSuccessCard,
      outputName,
      title,
      this.revealedBatchLabel,
      this.revealedTaskId,
    );
    this.lastCardEvidence = {
      platform,
      batchLabel: this.revealedBatchLabel,
      expectedTitle: `${title} - ${outputName}`,
      ...observed,
    };
    return observed.status !== undefined &&
      builderUiLabels("status", "成功").includes(observed.status)
      ? observed.status
      : undefined;
  }

  private onHomePage() {
    return this.cdp.dom(
      (document, labels) =>
        ![".history-page", ".pk-build-inner"].some((selector) =>
          [...document.querySelectorAll(selector)].some((element) => element.getClientRects().length),
        ) &&
        Array.from(document.querySelectorAll<HTMLButtonElement>("button")).some(
          (button) =>
            button.getClientRects().length > 0 && labels.includes(button.innerText.trim()),
        ),
      builderUiLabels("button", "查看构建记录"),
    );
  }

  async showHistory(): Promise<void> {
    const home = await waitForPanel("检查构建首页", () => this.onHomePage(), 10_000, this.signal);
    if (home) await this.click("button", "查看构建记录");
  }

  async readHistory(): Promise<HistoryView> {
    return this.cdp.dom(readHistory);
  }

  async isHistoryOpen(): Promise<boolean> {
    return this.cdp.dom((document) => Boolean(document.querySelector(".pk-build-inner") ||
      document.querySelector(".history-page .builder-back-button")?.getClientRects().length));
  }

  async searchHistory(value: string): Promise<void> {
    await this.click("history-search", "历史搜索");
    await this.page.keyboard.press("Control+A");
    await this.page.keyboard.press("Backspace");
    if (value) await this.page.keyboard.insertText(value);
  }

  async filterHistory(label: string): Promise<void> {
    const view = await this.readHistory();
    if (view.filter === label) {
      if (view.filterExpanded) await this.page.keyboard.press("Escape");
      return;
    }
    if (!view.filterExpanded) await this.click("history-filter", "历史筛选");
    await this.click("history-option", label);
    await waitFor(
      "历史筛选选中且菜单关闭",
      async () => {
        const current = await this.readHistory();
        return current.filter === label && !current.filterExpanded ? true : undefined;
      },
      10_000,
      this.signal,
    );
  }

  async revealTask(task: Task): Promise<void> {
    this.revealedBatchLabel = undefined;
    this.revealedTaskId = undefined;
    await this.showHistory();
    const at = task.groupCreatedAt ?? task.createdAt;
    if (at === undefined) throw new Error("本次任务缺少批次时间，无法复核 UI");
    const batch = await waitForPanel(
      "本次唯一记录批次",
      () => this.cdp.dom(readTaskBatch, at, task.id),
      15_000,
      this.signal,
    );
    if (!batch.expanded) await this.click("batch", batch.label);
    this.revealedBatchLabel = batch.label;
    if ("taskId" in batch) this.revealedTaskId = task.id;
  }

  /** Tool-owned, read-only DOM inspection for reviewed case controls. */
  async caseDom<Args extends unknown[], Result>(
    fn: (document: Document, ...args: Args) => Result,
    ...args: Args
  ): Promise<Awaited<Result>> {
    return this.cdp.dom(fn, ...args);
  }

  async caseHover(selector: string, verify?: () => Promise<void>) {
    await verify?.();
    const point = await this.point("case-hover", selector);
    if (!point) throw new Error("阶段提示目标不可见或被覆盖");
    const box = await this.page.locator(`iframe[name="${this.hostName}"]`).boundingBox();
    if (!box) throw new Error("Builder Frame 不可见");
    const x = box.x + point.x,
      y = box.y + point.y;
    if (
      !(await this.page.evaluate(
        ({ x, y, name }) => document.elementFromPoint(x, y)?.getAttribute("name") === name,
        { x, y, name: this.hostName },
      ))
    )
      throw new Error("工作台覆盖阶段提示目标");
    await verify?.();
    // A new tooltip trigger may mount under the old pointer position; create a real enter.
    await this.page.mouse.move(0, 0);
    await this.page.mouse.move(x, y);
  }

  private async assertCaseKeyboardFocus(selector: string, descendants = false): Promise<void> {
    await waitForPanel(
      "构建配置控件取得键盘焦点（未发送按键）",
      async () => {
        const outer = await this.page.evaluate(
          (name) =>
            document.activeElement?.tagName === "IFRAME" &&
            document.activeElement.getAttribute("name") === name,
          this.hostName,
        );
        const inner = await this.cdp.dom(
          (document, selector, descendants) => {
            const controls = document.querySelectorAll(selector);
            const control = controls[0];
            return (
              controls.length === 1 &&
              (document.activeElement === control ||
                (descendants && control.contains(document.activeElement)))
            );
          },
          selector,
          descendants,
        );
        return outer && inner ? true : undefined;
      },
      3_000,
      this.signal,
    );
  }

  /** Dismiss only the focused listbox controlled by this still-owned combobox. */
  async caseDismissSelect(
    selector: string,
    listId: string,
    beforeInput?: () => Promise<void>,
  ): Promise<void> {
    const focusOwner = () =>
      this.caseDom(
        (document, selector, id) => {
          const controls = document.querySelectorAll(selector);
          const control = controls[0];
          const listSelector = `[id="${CSS.escape(id)}"]`;
          const lists = document.querySelectorAll(listSelector);
          const list = lists[0];
          if (
            controls.length !== 1 ||
            control.getAttribute("role") !== "combobox" ||
            control.getAttribute("aria-controls") !== id ||
            control.getAttribute("aria-expanded") !== "true" ||
            lists.length !== 1 ||
            list.getAttribute("role") !== "listbox" ||
            !list.getClientRects().length
          )
            throw new Error("原下拉控件或受控弹层已失效");
          if (document.activeElement === control) return selector;
          if (list.contains(document.activeElement)) return listSelector;
          const popup = list.closest<HTMLElement>('[data-slot="select-content"]');
          if (
            popup &&
            popup.getClientRects().length &&
            popup.querySelectorAll('[role="listbox"]').length === 1 &&
            popup.contains(document.activeElement)
          ) {
            const popupSelector = `[data-slot="select-content"]:has(${listSelector})`;
            if (document.querySelectorAll(popupSelector).length === 1) return popupSelector;
          }
          throw new Error("键盘焦点不属于原下拉控件或受控弹层");
        },
        selector,
        listId,
      );
    await beforeInput?.();
    const owner = await focusOwner();
    await this.assertCaseKeyboardFocus(owner, true);
    await beforeInput?.();
    if ((await focusOwner()) !== owner) throw new Error("关闭前候选弹层焦点已变化");
    this.signal.throwIfAborted();
    await this.page.keyboard.press("Escape");
  }

  /** Diagnostic-only observations: no field values, document text or focus-changing actions. */
  async caseInputObservation(selector: string) {
    const outer = await this.page.evaluate(
      (name) => ({
        hasFocus: document.hasFocus(),
        visibility: document.visibilityState,
        activeTag: document.activeElement?.tagName,
        expectedFrameFocused: document.activeElement?.getAttribute("name") === name,
      }),
      this.hostName,
    );
    const inner = await this.cdp.dom((document, selector) => {
      const control = document.querySelector<HTMLElement>(selector);
      const rect = control?.getBoundingClientRect();
      return {
        hasFocus: document.hasFocus(),
        visibility: document.visibilityState,
        targetPresent: !!control,
        targetTag: control?.tagName,
        targetRole: control?.getAttribute("role"),
        targetFocused: document.activeElement === control,
        activeTag: document.activeElement?.tagName,
        targetVisible: !!control?.getClientRects().length,
        targetDisabled:
          control?.getAttribute("aria-disabled") === "true" ||
          (control as HTMLInputElement | null)?.disabled === true,
        targetHit: rect
          ? control === document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
          : false,
        rect: rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : undefined,
      };
    }, selector);
    return { capturedAt: new Date().toISOString(), outer, inner };
  }

  async caseText(
    selector: string,
    value: string,
    beforeInput?: () => Promise<void>,
  ): Promise<void> {
    let phase = "text.click";
    try {
      await this.click("case-control", selector, undefined, undefined, beforeInput);
      phase = "text.focus";
      await this.assertCaseKeyboardFocus(selector);
      phase = "text.select-all";
      await beforeInput?.();
      await this.page.keyboard.press("ControlOrMeta+A");
      phase = "text.input";
      await beforeInput?.();
      if (value) await this.page.keyboard.insertText(value);
      else await this.page.keyboard.press("Backspace");
      phase = "text.blur";
      await this.page.keyboard.press("Tab");
    } catch (cause) {
      const observations = await this.caseInputObservation(selector).catch(() => ({
        unavailable: true,
      }));
      throw new ConfigurationOperationError(
        cause instanceof ConfigurationOperationError ? cause.code : "input",
        `配置文本输入失败：${phase}（输入值已省略）`,
        cause instanceof ConfigurationOperationError ? cause.disposition : "failed",
        { cause, diagnostic: { phase, observations } },
      );
    }
  }

  async caseSelect(
    selector: string,
    index: number,
    beforeInput?: () => Promise<void>,
    expectedValue?: string,
  ): Promise<void> {
    if (process.platform === "darwin") {
      if (expectedValue === undefined) throw new Error("原生下拉缺少预期机器值");
      await beforeInput?.();
      this.signal.throwIfAborted();
      await this.cdp.dom(
        (document, selector, index, expectedValue) => {
          const elements = document.querySelectorAll(selector);
          const select = elements[0] as HTMLSelectElement | undefined;
          if (
            elements.length !== 1 ||
            select?.tagName !== "SELECT" ||
            !select.getClientRects().length ||
            document.defaultView!.getComputedStyle(select).visibility !== "visible" ||
            select.matches(":disabled") ||
            select.multiple
          )
            throw new Error("原生下拉失效、不可见或不可编辑");
          const option = select.options[index];
          if (
            !option ||
            option.hidden ||
            option.matches(":disabled") ||
            option.value !== expectedValue ||
            Array.from(select.options).filter((item) => item.value === option.value).length !== 1
          )
            throw new Error("原生下拉候选已变化、禁用或不唯一");
          if (select.value !== option.value) {
            select.value = option.value;
            select.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
            select.dispatchEvent(new Event("change", { bubbles: true }));
          }
        },
        selector,
        index,
        expectedValue,
      );
      return;
    }
    await this.click("case-control", selector, undefined, undefined, beforeInput);
    await this.assertCaseKeyboardFocus(selector);
    await beforeInput?.();
    await this.page.keyboard.press("Home");
    for (let i = 0; i < index; i++) await this.page.keyboard.press("ArrowDown");
    await beforeInput?.();
    await this.page.keyboard.press("Enter");
    await this.page.keyboard.press("Tab");
  }

  async close(): Promise<void> {
    this.configurationGenerationValue++;
    try {
      if (this.probeAttempted)
        await this.cdp.dom((document, owner) => {
          const window = document.defaultView as ProbeWindow;
          const probe = window.__pinkBuildUiProbe;
          if (probe && probe.owner !== owner)
            throw new Error("观察器已不属于本次运行；禁止释放其他执行器的监听");
          if (probe) window.removeEventListener("message", probe.listener);
          delete window.__pinkBuildUiProbe;
          if (window.__pinkBuildUiProbe) throw new Error("本次观察器未释放");
        }, this.probeOwner);
    } finally {
      this.cdp.close();
    }
  }
}
