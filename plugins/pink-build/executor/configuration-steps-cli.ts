import { requireNodeVersion } from "../connectors/node-version.js";
import { identifierSchema, suiteContinuationSchema, suiteStepRefSchema } from "@qa/automation-contracts";
import { defaultPinkDebugPort } from "../connectors/index.js";
import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { readRunConfiguration } from "./offline-plan.js";
import { catalogToSteps } from "./catalog-to-steps.js";
import { loadCatalogSteps } from "./catalog-steps-loader.js";
import { fileURLToPath } from "node:url";
import { superviseSteps } from "./steps-process.js";
import { ExecutionStop } from "./execution-stop.js";
import { configurationStepsPlan, loadConfigurationSteps } from "./configuration-steps-contract.js";
import {
  identifyNativeDocument,
  loadNativeCases,
  describeNativeCaseCapabilities,
} from "./native-case-contract.js";
import { readFile } from "node:fs/promises";
import {
  configurationStepsLaunchPlan,
  verifyConfigurationStepsPlan,
  runConfigurationStepsFromStartup,
} from "./configuration-steps-startup.js";

requireNodeVersion();

/** File-only calls remain offline; real execution requires explicit --run and a matching plan. */
export async function runConfigurationStepsCli(args: string[]) {
  const { values, tokens } = parseArgs({
    args,
    tokens: true,
    options: {
      file: { type: "string" },
      input: { type: "string" },
      "run-config": { type: "string" },
      endpoint: { type: "string" },
      describe: { type: "boolean" },
      catalog: { type: "string" },
      cases: { type: "string" },
      groups: { type: "string" },
      materials: { type: "string" },
      output: { type: "string" },
      pink: { type: "string" },
      project: { type: "string" },
      port: { type: "string", default: String(defaultPinkDebugPort) },
      results: { type: "string", default: "results" },
      "configuration-timeout": { type: "string", default: "120" },
      timeout: { type: "string" },
      "queue-timeout": { type: "string" },
      run: { type: "boolean" },
      preview: { type: "boolean" },
      "check-plan": { type: "boolean" },
      "expected-plan": { type: "string" },
      "suite-step": { type: "string" },
      "continue-instance": { type: "string" },
    },
  });
  if (values.describe) {
    if (
      Object.keys(values).some(
        (key) => !["describe", "output", "port", "results", "configuration-timeout"].includes(key),
      )
    )
      throw new Error("describe 不能与执行或用例输入参数混用");
    const json = JSON.stringify(describeNativeCaseCapabilities(), null, 2) + "\n";
    if (values.output) await writeFile(values.output, json, { flag: "wx" });
    else process.stdout.write(json);
    return;
  }
  if (values["run-config"]) {
    if (values.file || values.catalog || values.input)
      throw new Error("run-config 已包含用例目录，不能与 input、file 或 catalog 混用");
    const config = await readRunConfiguration(values["run-config"]);
    values.catalog =
      config.casesFile ??
      fileURLToPath(new URL("../../builtin-cases/public-combinations.json", import.meta.url));
    values.pink ??= config.pink;
    values.project ??= config.project;
    values.materials ??= config.materials;
    values.groups ??= config.groups;
    values.cases ??= config.caseIds?.join(",");
    values["expected-plan"] ??= config.expectedPlan;
    const explicit = (name: string) =>
      tokens.some((token) => token.kind === "option" && token.name === name);
    if (config.port !== undefined && !explicit("port")) values.port = String(config.port);
    if (config.results && !explicit("results")) values.results = config.results;
  }
  if ([values.file, values.catalog, values.input].filter(Boolean).length !== 1)
    throw new Error("需要且仅能选择 --input、--file 或 --catalog");
  if (values.input) {
    let raw: unknown;
    try {
      raw = JSON.parse((await readFile(values.input, "utf8")).replace(/^\uFEFF/, ""));
    } catch {
      throw new Error("原生用例不可读取或不是有效 JSON（内容已省略）");
    }
    if (identifyNativeDocument(raw).format === "catalog") values.catalog = values.input;
  }
  if (values.endpoint !== undefined && (values.endpoint !== "ui" || !values.catalog))
    throw new Error("endpoint 仅支持 catalog 的 ui 终点覆盖");
  if (
    values.catalog &&
    !values.run &&
    !values.preview &&
    !values["check-plan"] &&
    !values["expected-plan"] &&
    !values.pink
  ) {
    const plan = await catalogToSteps(values.catalog, {
      project: values.project,
      materials: values.materials,
      cases: values.cases,
      groups: values.groups,
      endpoint: values.endpoint as "ui" | undefined,
    });
    const json = JSON.stringify(plan, null, 2) + "\n";
    if (values.output) await writeFile(values.output, json, { flag: "wx" });
    else process.stdout.write(json);
    return;
  }
  if (!values.catalog && (values.cases || values.groups))
    throw new Error("cases/groups 仅用于 catalog 选择；步骤文件的顺序由文件决定");
  if ([values.run, values.preview, values["check-plan"]].filter(Boolean).length > 1)
    throw new Error("run/preview/check-plan 不能混用");
  if (
    values.run &&
    !(process.env.PINK_BUILD_STEPS_WORKER === "1" && typeof process.send === "function")
  ) {
    process.exitCode = await superviseSteps(fileURLToPath(import.meta.url), args);
    return;
  }
  const stop = values.run ? new ExecutionStop().listen() : undefined;
  try {
    const loaded = values.catalog
      ? await loadCatalogSteps(values.catalog, {
          project: values.project,
          materials: values.materials,
          cases: values.cases,
          groups: values.groups,
          endpoint: values.endpoint as "ui" | undefined,
        })
      : values.input
        ? await loadNativeCases(values.input, {
            project: values.project,
            materials: values.materials,
          })
        : await loadConfigurationSteps(values.file!, {
            project: values.project,
            materials: values.materials,
          });
    if (values.run || values.preview || values["check-plan"]) {
      if (!values.pink || !values.project) throw new Error("步骤启动计划需要指定 pink 和 project");
      const suite = values["suite-step"] === undefined ? undefined :
        suiteStepRefSchema.extend({ taskId: identifierSchema }).parse(JSON.parse(values["suite-step"]));
      const plan = await configurationStepsLaunchPlan(loaded, {
        suite,
        pink: values.pink,
        project: values.project,
        port: Number(values.port),
        configurationTimeoutMs: Number(values["configuration-timeout"]) * 1000,
        timeoutMs: values.timeout === undefined ? undefined : Number(values.timeout) * 1000,
        queueTimeoutMs:
          values["queue-timeout"] === undefined
            ? undefined
            : Number(values["queue-timeout"]) * 1000,
        resultsRoot: values.results!,
      });
      if (values.preview) {
        const json = JSON.stringify(plan, null, 2) + "\n";
        if (values.output) await writeFile(values.output, json, { flag: "wx" });
        else process.stdout.write(json);
        return;
      }
      if (values.output) throw new Error("output 仅用于预览");
      if (!values["expected-plan"])
        throw new Error("实际执行或核验必须提供 expected-plan，请先预览");
      if (values["check-plan"]) {
        await verifyConfigurationStepsPlan(values["expected-plan"], plan);
        console.log(
          JSON.stringify({
            kind: "pink-build-plan-verification",
            state: "matched",
            sha256: plan.integrity.sha256,
            runtimeVerified: false,
            buildSubmitted: false,
            message: "步骤计划匹配，未连接 PinK",
          }),
        );
        return;
      }
      const continuation = values["continue-instance"] === undefined ? undefined :
        suiteContinuationSchema.parse(JSON.parse(values["continue-instance"]));
      const result = await runConfigurationStepsFromStartup(
        loaded, plan, stop, continuation, values["expected-plan"],
      );
      if (result.outcome !== "passed") process.exitCode = 1;
      return;
    }
    if (values.pink || values["expected-plan"])
      throw new Error("启动参数需要明确 run/preview/check-plan");
    const plan = configurationStepsPlan(loaded);
    const json = JSON.stringify(plan, null, 2) + "\n";
    if (values.output) await writeFile(values.output, json, { flag: "wx" });
    else process.stdout.write(json);
  } finally {
    stop?.dispose();
  }
}

if (import.meta.main)
  runConfigurationStepsCli(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "步骤文件加载失败");
    process.exitCode = 2;
  });
