import { isDeepStrictEqual } from "node:util";
import type { CaseControl } from "./case-form.js";
import type { CaseValue } from "./finalized-cases.js";
import { ConfigurationContext, ConfigurationOperationError } from "./configuration-context.js";
import type { FormView } from "./configuration-page.js";
import { assertOpenpaasBuildReady, type OpenpaasPageState } from "./openpaas.js";
import { ConfigurationStages, type StagePort } from "./configuration-stages.js";
import type { TargetObservation, CandidateObservation, CandidateMatch } from "./standard-fields.js";

/** Existing UI adapters implement this port; it deliberately has no build or task mutation. */
export interface ConfigurationPort extends Partial<StagePort> {
  inspect(field: string): Promise<CaseControl | null>;
  read(field: string): Promise<CaseControl>;
  set(field: string, value: CaseValue, input?: string, enumLabel?: string): Promise<boolean>;
  restoreControl(field: string, original: CaseControl): Promise<void>;
  alerts(field: string): Promise<string[]>;
  primaryBuildEnabled(): Promise<boolean>;
  reopen(): Promise<void>;
  cancelFileChoice(field: string): Promise<void>;
  clearAllScenes?(): Promise<void>;
  ready?(): Promise<void>;
  expandSection?(label: string): Promise<void>;
  googleIcon?(file: string): Promise<void>;
  openpaasPage?(): Promise<OpenpaasPageState>;
  selectOpenpaasGame?(id: string): Promise<void>;
  configurationPage?(): Promise<FormView>;
  fieldFamilies?(fields: string[]): ConfigurationFamily[];
  probe?(field: string): Promise<TargetObservation>;
  candidates?(field: string): Promise<CandidateObservation>;
  selectCandidate?(
    field: string,
    match: CandidateMatch,
  ): Promise<{ changed: boolean; selected: { value?: string | number | boolean; label: string } }>;
}

export interface ConfigurationFamily {
  parent: string;
  enabled: CaseValue;
  children: string[];
  requiresReadableOriginals?: boolean;
}
export interface ConfigurationAssertion {
  phase: string;
  field: string;
  passed: boolean;
}

/** UI dependencies, shared by preparation and recovery rather than tied to FORM sample IDs. */
export function configurationFamilies(
  fields: string[],
  declared: ConfigurationFamily[] = [],
): ConfigurationFamily[] {
  const found = new Map<string, ConfigurationFamily>();
  for (const field of fields) {
    const prefix = field.startsWith("packages.")
      ? field.split(".").slice(0, 2).join(".") + "."
      : "";
    const candidates: ConfigurationFamily[] = [
      ...declared,
      {
        parent: prefix + "useDebugKeystore",
        enabled: false,
        children: [
          "keystorePath",
          "keystorePassword",
          "keystoreAlias",
          "keystoreAliasPassword",
        ].map((key) => prefix + key),
      },
      {
        parent: prefix + "useDebugKey",
        enabled: false,
        children: [prefix + "privatePemPath", prefix + "certificatePemPath"],
      },
      {
        parent: prefix + "encrypted",
        enabled: true,
        children: [prefix + "xxteaKey", prefix + "compressZip"],
      },
      { parent: prefix + "globalAdapter", enabled: false, children: [prefix + "globalVariable"] },
      {
        parent: prefix + "resizeableActivity",
        enabled: false,
        children: [prefix + "maxAspectRatio"],
      },
      { parent: "md5Cache", enabled: true, children: ["md5CacheOptions.handleTemplateMd5Link"] },
      { parent: "binGroupConfig.enable", enabled: true, children: ["binGroupConfig.threshold"] },
      {
        parent: "packages.google-play.customIcon",
        enabled: "custom",
        children: ["packages.google-play.customIconFile"],
      },
      {
        parent: "packages.google-play.androidInstant",
        enabled: true,
        children: ["packages.google-play.remoteUrl"],
      },
      { parent: "nativeCodeBundleMode", enabled: "wasm", children: ["wasmCompressionMode"] },
    ];
    for (const family of candidates)
      if ((family.parent === field || family.children.includes(field)) && !found.has(family.parent))
        found.set(family.parent, family);
  }
  return [...found.values()];
}

export const configurationEqual = (a: unknown, b: unknown) =>
  isDeepStrictEqual(Array.isArray(a) ? [...a].sort() : a, Array.isArray(b) ? [...b].sort() : b);

export function matchesConfigurationInput(
  key: string,
  actual: CaseValue,
  target: CaseValue,
): boolean {
  if (typeof target === "number" && typeof actual === "string")
    return actual.trim() !== "" && Number(actual) === target;
  if (key === "sourceMaps") return actual === target || actual === String(target);
  if (
    key.endsWith(".targetLanguageMap") &&
    actual &&
    typeof actual === "object" &&
    !Array.isArray(actual) &&
    target &&
    typeof target === "object" &&
    !Array.isArray(target)
  ) {
    return (
      Object.entries(actual).every(([locale, item]) =>
        isDeepStrictEqual(item, target[locale] ?? { locale, value: false }),
      ) && Object.keys(target).every((locale) => locale in actual)
    );
  }
  return configurationEqual(actual, target);
}

const presetFields = [
  "engineModulesConfigKey",
  "overwriteProjectSettings.includeModules.physics",
  "overwriteProjectSettings.includeModules.physics-2d",
  "overwriteProjectSettings.includeModules.gfx-webgl2",
  "overwriteProjectSettings.macroConfig.cleanupImageCache",
];

/** Raw control values stay in memory. Do not put snapshots/recovery records in public reports. */
export interface ConfigurationSnapshot {
  readonly context: ConfigurationContext;
  readonly revision: number;
  readonly fields: Readonly<Record<string, CaseControl | null>>;
  readonly button: boolean;
}
export interface ConfigurationRecord {
  readonly session: ConfigurationContext["session"];
  readonly platform: string;
  readonly initial: Map<string, CaseControl | null>;
  readonly expected: Map<string, CaseControl | null>;
  pending?: { field: string; value: CaseValue };
  readonly restore: Map<string, CaseControl>;
  readonly prompts: Map<string, string[]>;
  readonly families: ConfigurationFamily[];
  readonly button?: boolean;
  mutated: boolean;
  outputNameEdited?: boolean;
  restorationTrace: Array<{
    phase: string;
    field?: string;
    startedAt: string;
    finishedAt?: string;
    state: "running" | "passed" | "failed";
  }>;
}

// Only the parent controls documented here can explain changes to another field.
// A family permits visibility changes, not arbitrary values in visible siblings.
function linkedChange(
  record: ConfigurationRecord,
  written: string,
  field: string,
  before: CaseControl | null,
  after: CaseControl | null,
) {
  const visibilityChanged = (before === null) !== (after === null);
  if (record.families.some((f) => f.parent === written && f.children.includes(field)))
    return (
      visibilityChanged ||
      (written.endsWith(".useDebugKeystore") &&
        record.pending?.value === true &&
        after?.value === "")
    );
  switch (written) {
    case "engineModulesConfigKey":
      return presetFields.includes(field);
    case "overwriteProjectSettings.includeModules.physics":
      return (
        visibilityChanged && (field === "nativeCodeBundleMode" || field === "wasmCompressionMode")
      );
    case "startScene": {
      const oldScenes = before?.value,
        scenes = after?.value;
      return (
        field === "scenes" &&
        Array.isArray(oldScenes) &&
        Array.isArray(scenes) &&
        scenes.length === oldScenes.length + 1 &&
        oldScenes.every((scene) => scenes.includes(scene))
      );
    }
    case "mainBundleCompressionType":
      return field === "mainBundleIsRemote" && after?.value === true && after.disabled;
    case "packages.localization-editor.targetLanguageMap":
      return (
        before?.disabled !== after?.disabled &&
        (field === "packages.localization-editor.defaultLanguage" ||
          field === "packages.localization-editor.fallbackLanguage")
      );
    default:
      return false;
  }
}

/** Independently callable operations over a verified modal, without a case/profile dependency. */
export class ConfigurationOperations implements ConfigurationPort {
  private readonly records = new Set<ConfigurationRecord>();
  readonly stages: ConfigurationStages;

  constructor(
    protected contextValue: ConfigurationContext,
    protected readonly port: ConfigurationPort,
    private readonly rebind: () => Promise<ConfigurationContext>,
  ) {
    this.stages = new ConfigurationStages(
      () => this.context,
      port,
      (action) => this.mutate(action),
    );
  }

  get context(): ConfigurationContext {
    return this.contextValue;
  }

  get platform(): string {
    return this.context.platform;
  }

  check(phase: string, field: string, passed: boolean): ConfigurationAssertion {
    if (!passed)
      throw new ConfigurationOperationError(
        "assertion",
        `配置断言失败：${phase}/${field}（值已省略）`,
        "failed",
      );
    return { phase, field, passed };
  }

  private field(field: string): void {
    if (
      field.startsWith("packages.") &&
      !field.startsWith(`packages.${this.platform}.`) &&
      !field.startsWith("packages.localization-editor.")
    )
      throw new ConfigurationOperationError(
        "precondition",
        `配置字段属于其他平台：${field}`,
        "blocked",
      );
  }

  async inspect(field: string): Promise<CaseControl | null> {
    this.field(field);
    await this.context.verify();
    const control = await this.port.inspect(field);
    await this.context.verify();
    return control && structuredClone(control);
  }

  async ready(): Promise<void> {
    if (!this.port.ready)
      throw new ConfigurationOperationError("precondition", "缺少配置联动就绪适配", "blocked");
    await this.context.verify();
    await this.port.ready();
    await this.context.verify();
    // Dependent controls can disappear while a preset is being applied.
    for (const record of this.records) {
      if (record.pending?.field !== "engineModulesConfigKey") continue;
      for (const field of presetFields.slice(1))
        if (record.expected.get(field) === null)
          record.expected.set(field, await this.inspect(field));
      record.pending = undefined;
    }
  }

  async expandSection(label: string): Promise<void> {
    if (!this.port.expandSection)
      throw new ConfigurationOperationError("precondition", "缺少配置分组展开适配", "blocked");
    await this.context.verify();
    await this.port.expandSection(label);
    await this.context.verify();
  }

  async googleIcon(file: string): Promise<void> {
    if (this.platform !== "google-play" || !this.port.googleIcon)
      throw new ConfigurationOperationError(
        "precondition",
        "Google 图标操作缺少对应平台适配",
        "blocked",
      );
    // Capture the exposed original file before the existing adapter replaces it.
    await this.set("packages.google-play.customIcon", "custom");
    await this.mutate(() => this.port.googleIcon!(file), "packages.google-play.customIconFile");
  }

  async openpaasPage(): Promise<OpenpaasPageState> {
    if (this.platform !== "openpaas" || !this.port.openpaasPage)
      throw new ConfigurationOperationError(
        "precondition",
        "缺少 OpenPaaS 已有游戏观察适配",
        "blocked",
      );
    await this.context.verify();
    const result = await this.port.openpaasPage();
    await this.context.verify();
    return result;
  }

  async selectOpenpaasGame(id: string): Promise<void> {
    if (this.platform !== "openpaas" || !this.port.selectOpenpaasGame)
      throw new ConfigurationOperationError(
        "precondition",
        "缺少 OpenPaaS 已有游戏选择适配",
        "blocked",
      );
    await this.mutate(() => this.port.selectOpenpaasGame!(id), "packages.openpaas.appid", id);
  }

  async assertOpenpaasReady() {
    if (!this.port.configurationPage)
      throw new ConfigurationOperationError(
        "precondition",
        "缺少 OpenPaaS 必填项页面观察",
        "blocked",
      );
    await this.context.verify();
    const result = assertOpenpaasBuildReady(
      await this.port.configurationPage(),
      await this.openpaasPage(),
    );
    await this.context.verify();
    return result;
  }

  async read(field: string): Promise<CaseControl> {
    this.field(field);
    await this.context.verify();
    const control = await this.port.read(field);
    await this.context.verify();
    return structuredClone(control);
  }

  async alerts(field: string): Promise<string[]> {
    this.field(field);
    await this.context.verify();
    const alerts = await this.port.alerts(field);
    await this.context.verify();
    return [...alerts];
  }

  async primaryBuildEnabled(): Promise<boolean> {
    await this.context.verify();
    const enabled = await this.port.primaryBuildEnabled();
    await this.context.verify();
    return enabled;
  }

  async snapshot(fields: string[]): Promise<ConfigurationSnapshot> {
    await this.context.verify();
    const context = this.context,
      revision = context.revision;
    const values: Record<string, CaseControl | null> = {};
    for (const field of fields) values[field] = await this.inspect(field);
    const snapshot = {
      context,
      revision,
      fields: values,
      button: await this.primaryBuildEnabled(),
    };
    await this.assertSnapshotCurrent(snapshot);
    return snapshot;
  }

  async assertSnapshotCurrent(snapshot: ConfigurationSnapshot): Promise<void> {
    await this.context.verify();
    if (snapshot.context !== this.context || snapshot.revision !== this.context.revision)
      throw new ConfigurationOperationError("snapshot", "配置快照已过期，必须重新回读", "stop");
    for (const [field, original] of Object.entries(snapshot.fields)) {
      const actual = await this.inspect(field);
      if (
        original === null
          ? actual !== null
          : actual === null ||
            !configurationEqual(actual.value, original.value) ||
            actual.kind !== original.kind ||
            actual.disabled !== original.disabled ||
            actual.protocol !== original.protocol
      )
        throw new ConfigurationOperationError(
          "snapshot",
          "配置回读后页面值或控件状态发生变化，停止使用旧快照",
          "stop",
        );
    }
    if (snapshot.button !== (await this.primaryBuildEnabled()))
      throw new ConfigurationOperationError("snapshot", "配置回读后构建按钮状态发生变化", "stop");
  }

  async assertValues(
    snapshot: ConfigurationSnapshot,
    expected: Record<string, CaseValue>,
  ): Promise<ConfigurationAssertion[]> {
    await this.assertSnapshotCurrent(snapshot);
    return Object.entries(expected).map(([field, value]) =>
      this.check(
        "readback",
        field,
        !!snapshot.fields[field] && configurationEqual(snapshot.fields[field]!.value, value),
      ),
    );
  }

  async assertPrompt(
    field: string,
    expected: { kind: "none" | "present" | "contains"; text?: string },
  ): Promise<ConfigurationAssertion> {
    if (expected.kind === "contains" && !expected.text)
      throw new ConfigurationOperationError("precondition", "提示断言缺少预期文本", "blocked");
    const prompts = await this.alerts(field);
    return this.check(
      "prompt",
      field,
      expected.kind === "none"
        ? prompts.length === 0
        : expected.kind === "present"
          ? prompts.length > 0
          : prompts.some((p) => p.toLowerCase().includes(expected.text!.toLowerCase())),
    );
  }

  async assertState(
    field: string,
    expected: { visible?: boolean; disabled?: boolean },
  ): Promise<ConfigurationAssertion[]> {
    const control = await this.inspect(field),
      results: ConfigurationAssertion[] = [];
    if (expected.visible !== undefined)
      results.push(this.check("visible", field, !!control === expected.visible));
    if (expected.disabled !== undefined)
      results.push(
        this.check("disabled", field, !!control && control.disabled === expected.disabled),
      );
    return results;
  }

  async record(
    fields: string[],
    families = this.port.fieldFamilies?.(fields) ?? configurationFamilies(fields),
    button?: boolean,
  ): Promise<ConfigurationRecord> {
    const initial = new Map<string, CaseControl | null>(),
      restore = new Map<string, CaseControl>(),
      prompts = new Map<string, string[]>();
    for (const field of new Set([
      ...fields,
      ...families.flatMap((f) => [f.parent, ...f.children]),
    ])) {
      const control = await this.inspect(field);
      initial.set(field, control);
      if (control) {
        restore.set(field, structuredClone(control));
        prompts.set(field, await this.alerts(field));
      }
    }
    if (
      families.some(
        (family) =>
          family.requiresReadableOriginals &&
          [family.parent, ...family.children].some((field) => !initial.get(field)),
      )
    )
      throw new ConfigurationOperationError(
        "precondition",
        "新增联动的原值当前不可读取，不能保证恢复；未修改配置",
        "blocked",
      );
    const record: ConfigurationRecord = {
      session: this.context.session,
      platform: this.platform,
      initial,
      expected: new Map(initial),
      restore,
      prompts,
      families: structuredClone(families),
      button: button ?? (await this.primaryBuildEnabled()),
      mutated: false,
      restorationTrace: [],
    };
    this.records.add(record);
    return record;
  }

  async captureExposed(record: ConfigurationRecord): Promise<void> {
    this.assertRecord(record);
    for (const [field, original] of record.initial) {
      if (original !== null || record.restore.has(field)) continue;
      const exposed = await this.inspect(field);
      if (exposed) record.restore.set(field, exposed);
    }
  }

  // Identity alone does not entitle us to overwrite a later edit. Compare
  // the current controls with the last readback, including before recovery.
  private async verifyValues(record: ConfigurationRecord, written?: string, restoring = false) {
    this.assertRecord(record);
    for (const [field, expected] of record.expected) {
      const actual = await this.inspect(field);
      if (
        field === written &&
        record.pending?.field === field &&
        (!actual || !matchesConfigurationInput(field, actual.value, record.pending.value))
      ) {
        this.context.invalidate();
        throw new ConfigurationOperationError(
          restoring ? "restore" : "context",
          "写入后字段值与本轮目标不符，保留现场：" + field,
          "stop",
        );
      }
      if (
        field === written ||
        (written && linkedChange(record, written, field, expected, actual))
      ) {
        record.expected.set(field, actual);
        continue;
      }
      if (
        actual?.kind === expected?.kind &&
        actual?.protocol === expected?.protocol &&
        (configurationEqual(actual?.value, expected?.value) ||
          (record.pending?.field === field &&
            configurationEqual(actual?.value, record.pending.value)))
      ) {
        if (record.pending?.field === field) record.expected.set(field, actual);
        continue;
      }
      throw new ConfigurationOperationError(
        "context",
        "配置已被本轮以外的操作改变，禁止覆盖或恢复：" + field,
        "stop",
      );
    }
  }

  /** Runs one existing UI mutation. An attempted write invalidates snapshots even if it throws. */
  protected async mutate<T>(
    action: () => Promise<T>,
    field?: string,
    value?: CaseValue,
    mode: "input" | "rebind" | "restore" = "input",
  ): Promise<T> {
    if (field)
      for (const record of this.records) {
        await this.verifyValues(record);
        await this.captureExposed(record);
        record.pending = value === undefined ? undefined : { field, value };
      }
    const context = this.context;
    await context.verify();
    context.beginMutation();
    if (field) for (const record of this.records) record.mutated = true;
    let result: T | undefined;
    try {
      result = await action();
    } finally {
      context.endMutation();
      // A failed input may already have reached the UI. A no-op set returns false.
      if (field === "outputName" && mode === "input" && result !== false)
        for (const record of this.records) record.outputNameEdited = true;
    }
    if (mode === "rebind") this.contextValue = await this.rebind();
    await this.context.verify();
    if (field)
      for (const record of this.records) {
        await this.verifyValues(record, mode === "rebind" ? undefined : field, mode === "restore");
        await this.captureExposed(record);
        if (field !== "engineModulesConfigKey") record.pending = undefined;
      }
    return result;
  }

  async set(field: string, value: CaseValue, input?: string, enumLabel?: string): Promise<boolean> {
    this.field(field);
    return this.mutate(() => this.port.set(field, value, input, enumLabel), field, value);
  }

  async probe(field: string): Promise<TargetObservation> {
    this.field(field);
    await this.context.verify();
    if (!this.port.probe)
      throw new ConfigurationOperationError("precondition", "缺少结构化目标探查适配", "blocked");
    const observed = await this.port.probe(field);
    await this.context.verify();
    return observed;
  }
  async candidates(field: string): Promise<CandidateObservation> {
    this.field(field);
    await this.context.verify();
    if (!this.port.candidates)
      throw new ConfigurationOperationError("precondition", "缺少候选观察适配", "blocked");
    const observed = await this.port.candidates(field);
    await this.context.verify();
    return observed;
  }
  async selectCandidate(field: string, match: CandidateMatch) {
    this.field(field);
    if (!this.port.selectCandidate)
      throw new ConfigurationOperationError("precondition", "缺少标准候选选择适配", "blocked");
    return this.mutate(() => this.port.selectCandidate!(field, match), field);
  }

  async restoreControl(field: string, original: CaseControl): Promise<void> {
    this.field(field);
    await this.mutate(
      () => this.port.restoreControl(field, structuredClone(original)),
      field,
      original.value,
      "restore",
    );
  }

  async cancelFileChoice(field: string): Promise<void> {
    this.field(field);
    // The existing file adapter may reopen the modal to regain focus.
    await this.mutate(() => this.port.cancelFileChoice(field), field, undefined, "rebind");
  }

  async clearAllScenes(): Promise<void> {
    if (!this.port.clearAllScenes)
      throw new ConfigurationOperationError("precondition", "场景全不选操作未适配", "blocked");
    await this.mutate(() => this.port.clearAllScenes!(), "scenes");
  }

  async reopen(): Promise<void> {
    const context = this.context;
    await context.verify();
    try {
      await this.port.reopen();
    } finally {
      context.invalidate();
    }
    this.contextValue = await this.rebind();
  }

  private assertRecord(record: ConfigurationRecord): void {
    if (record.session !== this.context.session || record.platform !== this.platform)
      throw new ConfigurationOperationError("context", "恢复记录不属于当前会话或平台", "stop");
  }

  /** Carry a case-owned recovery record into a verified reopening of the same platform. */
  async continueRecord(record: ConfigurationRecord): Promise<void> {
    this.assertRecord(record);
    await this.context.verify();
    // PinK can suggest a new output name when the page reopens.
    if (record.expected.has("outputName"))
      record.expected.set("outputName", await this.inspect("outputName"));
    this.records.add(record);
  }

  async restore(
    record: ConfigurationRecord,
    check: (phase: string, field: string, passed: boolean) => void = this.check.bind(this),
    reopen = false,
    restoreSavedOutputName?: () => Promise<void>,
  ): Promise<void> {
    let phase = "verify-context",
      field: string | undefined;
    const stage = async <T>(
      nextPhase: string,
      nextField: string | undefined,
      action: () => Promise<T>,
    ): Promise<T> => {
      phase = nextPhase;
      field = nextField;
      const entry: ConfigurationRecord["restorationTrace"][number] = {
        phase,
        field,
        startedAt: new Date().toISOString(),
        state: "running",
      };
      record.restorationTrace.push(entry);
      try {
        const value = await action();
        entry.state = "passed";
        return value;
      } catch (error) {
        entry.state = "failed";
        throw error;
      } finally {
        entry.finishedAt = new Date().toISOString();
      }
    };
    const restoreField = (key: string) =>
      stage("restore-input", key, () => this.restoreControl(key, record.restore.get(key)!));
    try {
      this.assertRecord(record);
      await stage("verify-context", undefined, () => this.context.verify());
      await this.verifyValues(record);
      const restored = new Set<string>();
      // An observed name belongs to PinK unless this case actually edited it.
      const skipDisplayedName = !record.outputNameEdited || !!restoreSavedOutputName;
      if (skipDisplayedName) restored.add("outputName");
      // A changed physics/preset can expose native controls that the original preset hides.
      // Restore those observed values while they are still reachable, before switching back.
      const native = ["nativeCodeBundleMode", "wasmCompressionMode"];
      if (
        record.mutated &&
        native.some((key) => record.initial.get(key) === null && record.restore.has(key))
      ) {
        if (
          record.restore.has("wasmCompressionMode") &&
          record.initial.get("wasmCompressionMode") === null
        ) {
          await stage("expose-native-before-preset", "nativeCodeBundleMode", () =>
            this.set("nativeCodeBundleMode", "wasm"),
          );
          await this.ready();
          await restoreField("wasmCompressionMode");
          restored.add("wasmCompressionMode");
        }
        if (
          record.restore.has("nativeCodeBundleMode") &&
          record.initial.get("nativeCodeBundleMode") === null
        ) {
          await restoreField("nativeCodeBundleMode");
          restored.add("nativeCodeBundleMode");
        }
      }
      if (record.mutated && record.restore.has("engineModulesConfigKey")) {
        for (const key of presetFields.slice(1))
          if (record.initial.get(key) === null && record.restore.has(key)) {
            await restoreField(key);
            await this.ready();
            restored.add(key);
          }
        for (const key of presetFields)
          if (record.restore.has(key) && !restored.has(key)) {
            await restoreField(key);
            await this.ready();
            restored.add(key);
          }
      }
      const restoreDebugLast =
        record.mutated &&
        record.restore.has("debug") &&
        record.families.some(
          (family) =>
            family.parent.endsWith(".encrypted") &&
            family.children.some((field) => record.restore.has(field)),
        );
      if (restoreDebugLast)
        await stage("unlock-encryption", "debug", () => this.set("debug", false));
      // Restoring selected languages re-enables the default and fallback controls.
      const languageMap = "packages.localization-editor.targetLanguageMap";
      if (record.mutated && record.restore.has(languageMap)) {
        await restoreField(languageMap);
        restored.add(languageMap);
      }
      // The current initial scene is mandatory in the scene selection UI. Restore it first.
      if (record.mutated && record.restore.has("startScene")) {
        await restoreField("startScene");
        restored.add("startScene");
      }
      if (record.mutated && record.restore.has("mainBundleCompressionType")) {
        for (const field of ["mainBundleCompressionType", "mainBundleIsRemote"])
          if (record.restore.has(field)) {
            await restoreField(field);
            restored.add(field);
          }
      }
      for (const family of record.mutated ? record.families : []) {
        if (!record.restore.has(family.parent) || restored.has(family.parent)) continue;
        const children = family.children.filter(
          (field) => record.restore.has(field) && !restored.has(field),
        );
        if (!children.length) continue;
        await stage("enable-parent", family.parent, () => this.set(family.parent, family.enabled));
        for (const child of children) {
          await restoreField(child);
          phase = "verify-child";
          field = child;
          check(
            "restore-child-value",
            child,
            configurationEqual((await this.read(child)).value, record.restore.get(child)!.value),
          );
          restored.add(child);
        }
      }
      for (const key of record.mutated ? [...record.restore.keys()].reverse() : [])
        if (!restored.has(key) && (!restoreDebugLast || key !== "debug")) await restoreField(key);
      if (restoreDebugLast) await restoreField("debug");
      if (record.mutated && reopen) await stage("reopen", undefined, () => this.reopen());
      for (const [key, original] of record.initial) {
        if (skipDisplayedName && key === "outputName") continue;
        field = key;
        phase = "verify-restored-control";
        const actual = await this.inspect(field);
        check(
          "restore-control",
          field,
          original === null
            ? actual === null
            : actual !== null &&
                configurationEqual(actual.value, original.value) &&
                actual.disabled === original.disabled &&
                actual.kind === original.kind,
        );
        if (original?.protocol)
          check("restore-path-protocol", field, actual?.protocol === original.protocol);
        if (original)
          check(
            "restore-prompts",
            field,
            configurationEqual(
              (await this.alerts(field)).sort(),
              [...(record.prompts.get(field) ?? [])].sort(),
            ),
          );
      }
      if (record.button !== undefined)
        await stage("verify-build-button", "build", async () =>
          check(
            "restore-build-button",
            "build",
            (await this.primaryBuildEnabled()) === record.button,
          ),
        );
      if (restoreSavedOutputName)
        await stage("restore-saved-output-name", "outputName", restoreSavedOutputName);
      this.records.delete(record);
    } catch (error) {
      if (error instanceof ConfigurationOperationError && error.disposition === "stop") {
        error.recovery = { phase, field };
        throw error;
      }
      throw new ConfigurationOperationError(
        "restore",
        "条件用例配置恢复失败；停止后续提交，保留当前现场",
        "stop",
        { cause: error, recovery: { phase, field } },
      );
    }
  }
}
