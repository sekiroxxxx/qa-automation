import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { compileCatalogDefinition } from "./catalog-definition-steps.js";
import { assertBuildTaskValues, assertCapturedTaskParameters } from "./build-task-values.js";
import type { Task } from "./common.js";
import type { CaseValues } from "./finalized-cases.js";
import { fieldFingerprint } from "./existing-platforms.js";

test("queued UUID and terminal db URL must independently resolve to the same project scene", () => {
  const evidence = {
    values: { startScene: "scene-a" },
    preserved: [],
    sceneCandidates: [
      { uuid: "scene-a", path: "db://assets/a.scene" },
      { uuid: "scene-b", path: "db://assets/b.scene" },
    ],
  };
  const task = (startScene: unknown) =>
    ({
      id: "task-scene",
      platform: "web-desktop",
      caseOptions: { startScene, scenes: [{ uuid: "scene-a", url: startScene }] },
    }) as unknown as Task;
  assert.doesNotThrow(() => assertBuildTaskValues(task("scene-a"), evidence));
  assert.doesNotThrow(() => assertBuildTaskValues(task("db://assets/a.scene"), evidence));
  for (const wrong of ["scene-b", "db://assets/b.scene", "db://assets/unknown.scene", undefined])
    assert.throws(() => assertBuildTaskValues(task(wrong), evidence), /startScene/);
  // A task cannot prove an arbitrary URI by claiming the expected UUID in its own scenes.
  assert.throws(
    () => assertBuildTaskValues(task("db://assets/spoofed.scene"), evidence),
    /startScene/,
  );
  assert.throws(
    () =>
      assertBuildTaskValues(task("db://assets/a.scene"), {
        values: evidence.values,
        preserved: [],
      }),
    /startScene/,
  );
  assert.throws(
    () =>
      assertBuildTaskValues(task("scene-a"), {
        ...evidence,
        sceneCandidates: [...evidence.sceneCandidates, { uuid: "duplicate", path: "scene-a" }],
      }),
    /startScene/,
  );
});

test("successful Android debug tasks use SDK signing values only in the terminal assertion", () => {
  for (const [platform, debugPath] of [
    ["android", "/sdk/static/tools/keystore/debug.keystore"],
    ["google-play", "C:\\sdk\\tools\\keystore\\debug.keystore"],
  ]) {
    const prefix = `packages.${platform}.`;
    const mode = prefix + "useDebugKeystore";
    const path = prefix + "keystorePath";
    const alias = prefix + "keystoreAlias";
    const password = prefix + "keystorePassword";
    const aliasPassword = prefix + "keystoreAliasPassword";
    const ui = {
      [mode]: true,
      [path]: "",
      [alias]: "",
      [password]: fieldFingerprint(""),
      [aliasPassword]: fieldFingerprint(""),
    };
    const evidence = { values: ui, preserved: [path, alias, password, aliasPassword] };
    const terminal = {
      [mode]: true,
      [path]: debugPath,
      [alias]: "debug_keystore",
      [password]: fieldFingerprint("123456"),
      [aliasPassword]: fieldFingerprint("123456"),
    };
    const task = (state: string, caseOptions: Record<string, unknown>): Task => ({
      id: "task-signing",
      platform,
      state,
      progress: 1,
      caseOptions,
    });

    assert.doesNotThrow(() => assertBuildTaskValues(task("waiting", ui), evidence));
    assert.throws(() => assertBuildTaskValues(task("waiting", terminal), evidence), /keystorePath/);
    assert.doesNotThrow(() =>
      assertBuildTaskValues(task("success", terminal), evidence, "terminal"),
    );
    for (const [field, value] of [
      [mode, false],
      [path, "/other/debug.keystore"],
      [path, undefined],
      [alias, "wrong_alias"],
      [password, fieldFingerprint("wrong")],
    ] as const)
      assert.throws(
        () =>
          assertBuildTaskValues(
            task("success", { ...terminal, [field]: value }),
            evidence,
            "terminal",
          ),
        { message: `四组任务参数不一致：${field}（值已省略）` },
      );
    const custom = { ...ui, [mode]: false, [path]: "/qa/custom.keystore" };
    const customEvidence = { ...evidence, values: custom };
    assert.doesNotThrow(() =>
      assertBuildTaskValues(task("success", custom), customEvidence, "terminal"),
    );
    assert.throws(
      () =>
        assertBuildTaskValues(
          task("success", { ...custom, [path]: debugPath }),
          customEvidence,
          "terminal",
        ),
      /keystorePath/,
    );
  }
});

test("vivo publish and Android debug compile old task checks into authored comparisons", async () => {
  const catalog = JSON.parse(
    await readFile(
      new URL("../../builtin-cases/public-combinations.json", import.meta.url),
      "utf8",
    ),
  );
  const candidates = [{ uuid: "scene-a", path: "db://assets/a.scene" }];
  for (const [id, platform] of [
    ["review.publish.vivo-mini-game", "vivo-mini-game"],
    ["review.debug.android", "android"],
  ]) {
    const { document } = await compileCatalogDefinition(catalog, id);
    assert.ok(document);
    const steps = document.cases[0].steps;
    const submit = steps.find((step) => step.op === "build.submit")!;
    const result = steps.find((step) => step.op === "assert" && step.check === "build-result")!;
    assert.equal(submit.op, "build.submit");
    assert.ok(result.op === "assert" && result.check === "build-result");
    assert.deepEqual(result.expected, { state: "success", parameters: true, successCard: true });
    const verification = submit.verification!;
    const rules = verification.capturedParameters!;
    const prefix = `packages.${platform}.`;
    const values: CaseValues = Object.fromEntries(Object.keys(rules).map((key) => [key, "same"]));
    Object.assign(values, {
      startScene: "scene-a",
      scenes: ["scene-a"],
      sourceMaps: "false",
      wasmCompressionMode: true,
      "packages.localization-editor.targetLanguageMap": {
        en: { locale: "en", value: true },
        zh: { locale: "zh", value: false },
      },
    });
    const queued: Record<string, unknown> = {
      ...values,
      scenes: [{ uuid: "scene-a" }],
      sourceMaps: false,
      wasmCompressionMode: "brotli",
      "packages.localization-editor.targetLanguageMap": { en: { locale: "en", value: true } },
    };
    const preserved = Object.keys(rules).filter((key) => rules[key].retained);
    const terminal = { ...queued, startScene: "db://assets/a.scene" };
    if (platform === "android") {
      const mode = prefix + "useDebugKeystore";
      Object.assign(values, { [mode]: true });
      Object.assign(queued, { [mode]: true });
      Object.assign(terminal, {
        [mode]: true,
        [prefix + "keystorePath"]: "/sdk/tools/keystore/debug.keystore",
        [prefix + "keystoreAlias"]: "debug_keystore",
        [prefix + "keystorePassword"]: fieldFingerprint("123456"),
        [prefix + "keystoreAliasPassword"]: fieldFingerprint("123456"),
      });
    } else {
      assert.ok(Object.hasOwn(rules, prefix + "versionName"));
    }
    const evidence = { values, preserved, sceneCandidates: candidates };
    const task = (state: string, caseOptions: Record<string, unknown>): Task => ({
      id: "catalog-task",
      platform,
      state,
      progress: 1,
      caseOptions,
    });
    for (const [phase, observation] of [
      ["submission", task("waiting", queued)],
      ["terminal", task("success", terminal)],
    ] as const) {
      assertBuildTaskValues(observation, evidence, phase);
      assertCapturedTaskParameters(observation, evidence, rules, phase, verification.noNextStages);
      const key =
        phase === "terminal" && platform === "android" ? prefix + "keystoreAlias" : "outputName";
      const wrong = { ...observation, caseOptions: { ...observation.caseOptions, [key]: "wrong" } };
      assert.throws(() => assertBuildTaskValues(wrong, evidence, phase), /四组任务参数不一致/);
      assert.throws(
        () =>
          assertCapturedTaskParameters(wrong, evidence, rules, phase, verification.noNextStages),
        /四组任务参数不一致/,
      );
    }
  }
});

test("L10N task comparison accepts omitted unchecked Catalogs but detects changed selections", () => {
  const evidence = {
    values: {
      "packages.localization-editor.targetLanguageMap": {
        en: { locale: "en", value: false },
        "zh-Hans": { locale: "zh-Hans", value: true },
      },
    },
    preserved: ["packages.localization-editor.targetLanguageMap"],
  };
  const task: Task = {
    id: "observed-shape",
    platform: "huawei-agc",
    state: "waiting",
    progress: 0,
    caseOptions: {
      "packages.localization-editor.targetLanguageMap": {
        "zh-Hans": { locale: "zh-Hans", value: true },
      },
    },
  };
  assert.doesNotThrow(() => assertBuildTaskValues(task, evidence));
  task.caseOptions!["packages.localization-editor.targetLanguageMap"] = {};
  assert.throws(() => assertBuildTaskValues(task, evidence), /targetLanguageMap/);
  task.caseOptions!["packages.localization-editor.targetLanguageMap"] = {
    "zh-Hans": { locale: "zh-Hans", value: true },
    en: { locale: "en", value: true },
  };
  assert.throws(() => assertBuildTaskValues(task, evidence), /targetLanguageMap/);
  task.caseOptions!["packages.localization-editor.targetLanguageMap"] = {
    "zh-Hans": { locale: "zh-Hans", value: true },
    en: { locale: "en", value: "false" },
  };
  assert.throws(() => assertBuildTaskValues(task, evidence), /条目格式/);
});
