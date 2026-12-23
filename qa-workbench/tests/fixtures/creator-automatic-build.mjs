import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { automaticBuildFixture } from "./automatic-build.mjs";

const fixture = automaticBuildFixture();
const id = "creator-build";
const plugin = { id, name: "Creator 自动构建样例", version: "1" };
const chain = fixture.descriptor.chains[0];
const sampleRows = fixture.request.target.versionItems;
const reason = "已建 GI 工程首次启动受阻";
const livePhase = () =>
  readFile(process.env.QA_AUTO_STUDIO_GATE, "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return "";
  });
const writeJSON = (path, value) => writeFile(path, JSON.stringify(value));

function materialNote(target, row) {
  const file = row.agcServiceConfigPath ?? target.agcServiceConfigPath;
  if (!file) return;
  if (row.agcServiceConfigPath)
    return "AGC 补充文件将在 " + row.version + " 执行时核对";
  const replace = row.replaceAgcServiceConfig ?? target.replaceAgcServiceConfig;
  return [
    "AGC 使用整轮默认补充文件",
    file,
    replace ? "允许替换无效配置" : "保留已有文件",
  ].join(" · ");
}

function planFor(request, mode) {
  const rows = request.target.versionItems;
  const preview = {
    ...fixture.preview,
    id: randomUUID(),
    pluginId: id,
    requestId: request.requestId,
    title: request.title,
    selectedCount: rows.length,
  };
  if (mode === "bad-template") {
    const first = rows[0];
    delete preview.automaticPlan;
    return {
      ...preview,
      canStart: false,
      reason: "某版本需要更换工程模板",
      items: [
        {
          id: first.versionItemId,
          targetItemId: first.versionItemId,
          title: first.version,
          status: "blocked",
          reason: "此安装缺少所选模板",
        },
      ],
    };
  }
  return {
    ...preview,
    items: rows
      .map((row) => ({
        id: row.versionItemId,
        targetItemId: row.versionItemId,
        title: row.version,
        status: "ready",
        reason: materialNote(request.target, row),
      }))
      .reverse(),
    automaticPlan: {
      ...preview.automaticPlan,
      requiresGroupVerification: true,
      targets: rows.map((row) => ({
        targetItemId: row.versionItemId,
        project: row.projectPath
          ? { source: "existing", projectPath: row.projectPath }
          : {
              source: "template",
              template: row.template ?? request.target.defaultTemplate,
              expectedProjectPath: join(
                request.target.projectRoot,
                "creator-" + row.version,
              ),
            },
      })),
    },
  };
}

function resultFor(request, preview, mode) {
  const record = structuredClone(
    mode === "interrupted" ? fixture.interrupted : fixture.record,
  );
  const bySample = new Map(
    request.target.versionItems.map((row) => [
      sampleRows.find((sample) => sample.version === row.version).versionItemId,
      row,
    ]),
  );
  const targetId = (sampleId) => bySample.get(sampleId)?.versionItemId;
  const task = record.task;
  const sourceFor = (itemId) =>
    preview.automaticPlan.targets.find(
      (target) => target.targetItemId === itemId,
    ).project;
  const b = bySample.get("B");
  if (mode === "agc-checks") {
    for (const discovery of task.discoveries) {
      const platform = discovery.platforms.find((p) => p.platformId === "web");
      platform.platformId = "huawei-agc";
      platform.title = "AppGallery Connect";
    }
    for (const entry of [...task.groups, ...task.items]) {
      if (entry.platformId === "web") entry.platformId = "huawei-agc";
    }
    for (const group of task.groups.filter(
      (g) => g.platformId === "huawei-agc",
    )) {
      group.checks = [
        {
          id: "agc.service-config",
          title: "华为 AGC 服务配置文件",
          status: "passed",
          actual:
            group.targetItemId === "A" ? "沿用工程配置" : "已导入并核对内容",
        },
      ];
    }
  }
  if (mode === "launch-failed" || mode === "stopped-after-creation") {
    const stopped = mode === "stopped-after-creation";
    const versionReason = stopped ? "已建工程，停止在 Creator 启动前" : reason;
    const version = task.actualTarget.versionItems[1];
    delete version.actualVersion;
    delete version.verified;
    Object.assign(version, {
      status: stopped ? "stopped" : "blocked",
      outcome: stopped ? "stopped" : "blocked",
      reason: versionReason,
      creationStatus: "created",
    });
    if (stopped) task.outcome = "stopped";
    task.discoveries[1] = {
      targetItemId: "B",
      status: "pending",
      platforms: [],
      reason: versionReason,
    };
    task.groups = task.groups.filter((row) => row.targetItemId !== "B");
    task.items = task.items.filter((row) => row.targetItemId !== "B");
    record.artifacts = record.artifacts.filter(
      (artifact) => artifact.title !== "B-web",
    );
  }
  if (mode === "complete") {
    task.discoveries[0].platforms.push({
      platformId: "sdk",
      title: "SDK 平台",
      groups: [],
      status: "blocked",
      reason: "缺少此平台的工具链",
    });
  }
  if (mode === "retry") {
    if (
      !b ||
      b.creationReceiptId !== fixture.retry.creationReceiptId ||
      b.template !== undefined
    )
      throw new Error("重试没有沿用原版本项的建项回执");
    task.errors = [];
    task.outcome = "passed";
  }
  Object.assign(task, {
    id: randomUUID(),
    pluginId: id,
    chainId: request.chainId,
    requestId: request.requestId,
    collectionId: request.collection.id,
    title: request.title,
    requestedTarget: request.target,
    actualTarget: {
      versionItems: task.actualTarget.versionItems
        .filter((row) => targetId(row.versionItemId))
        .map((row) => {
          const requested = bySample.get(row.versionItemId);
          const project = sourceFor(requested.versionItemId);
          return {
            ...row,
            versionItemId: requested.versionItemId,
            ...(row.projectPath && {
              projectPath:
                project.source === "existing"
                  ? project.projectPath
                  : project.expectedProjectPath,
            }),
            ...(requested.creationReceiptId && {
              creationReceiptId: requested.creationReceiptId,
            }),
          };
        })
        .reverse(),
    },
  });
  for (const key of ["discoveries", "groups", "items"]) {
    task[key] = task[key]
      .filter((row) => targetId(row.targetItemId))
      .map((row) => ({ ...row, targetItemId: targetId(row.targetItemId) }))
      .reverse();
  }
  if (task.counts.total != null)
    task.counts = { total: task.items.length, completed: task.items.length };
  const check = { id: "native-build", title: "原生构建" };
  for (const discovery of task.discoveries)
    for (const platform of discovery.platforms)
      for (const group of platform.groups)
        group.verification = { checks: [{ ...check, required: true }] };
  for (const group of task.groups)
    if (group.status === "passed")
      group.checks = [
        ...(group.checks ?? []),
        { ...check, status: "passed", actual: "passed" },
      ];
  const artifactPaths = new Set(
    task.groups.flatMap((group) => group.evidence.map((e) => e.path)),
  );
  record.artifacts = record.artifacts.filter((artifact) =>
    artifactPaths.has(artifact.path),
  );
  return { ...record, plugin, task, request, preview };
}

function liveSnapshot(record, phase) {
  const { task, request } = record;
  const ids = request.target.versionItems.map(
    (version) => version.versionItemId,
  );
  const first = ids[0];
  const finalTarget = task.actualTarget.versionItems.find(
    (row) => row.versionItemId === first,
  );
  const opened = phase === "discover" || phase === "close";
  const discovery =
    phase === "close"
      ? task.discoveries.find((row) => row.targetItemId === first)
      : undefined;
  const target = {
    versionItemId: first,
    status: "running",
    state: opened ? "running" : "opening",
    creationStatus: phase === "create" ? "creating" : "created",
    ...(phase !== "create" && {
      creationReceiptId: finalTarget.creationReceiptId,
      projectPath: finalTarget.projectPath,
    }),
    ...(opened && { actualVersion: finalTarget.actualVersion, verified: true }),
    ...(phase === "close" && { state: "finished", cleanupState: "closing" }),
  };
  const stages = {
    create: { id: "creating-project", label: "创建工程" },
    open: { id: "connecting", label: "接入 Creator" },
    discover: { id: "discovering", label: "发现 Builder 平台" },
    close: { id: "closing-creator", label: "等待 Creator 窗口关闭" },
  };
  const { finishedAt, ...live } = task;
  return {
    ...live,
    lifecycle: "running",
    outcome: "pending",
    phase: stages[phase],
    counts: { total: null, completed: 0 },
    discoveries: ids.map((targetItemId) =>
      targetItemId === first && discovery
        ? discovery
        : { targetItemId, status: "pending", platforms: [] },
    ),
    actualTarget: {
      versionItems: ids.map((versionItemId, index) =>
        index === 0 ? target : { versionItemId, status: "pending" },
      ),
    },
    groups: discovery
      ? task.groups.filter((row) => row.targetItemId === first)
      : [],
    items: discovery
      ? task.items.filter((row) => row.targetItemId === first)
      : [],
    errors: [],
  };
}

export async function createPlugin(context) {
  const plans = new Map();
  const runs = new Map();
  const log = (action, value) =>
    appendFile(
      process.env.QA_AUTO_STUDIO_LOG,
      JSON.stringify({ action, value }) + "\n",
    );

  async function saveDiscoveries(output, task) {
    const discovery = join(output, "discovery");
    await mkdir(discovery, { recursive: true });
    for (const row of task.discoveries.filter(
      (row) => row.status !== "pending",
    )) {
      await writeJSON(join(discovery, row.targetItemId + ".json"), {
        ...row,
        taskId: task.id,
        requestId: task.requestId,
      });
    }
  }

  async function finalize(entry) {
    const { record, output } = entry;
    const { task } = record;
    await saveDiscoveries(output, task);
    for (const artifact of record.artifacts) {
      const path = join(output, artifact.path);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, "<h1>证据 · " + artifact.title + "</h1>");
    }
    await writeJSON(join(output, "record.json"), record);
    await writeJSON(join(output, "task.json"), task);
    entry.detail = { task, record, logs: "自动构建夹具" };
  }

  return {
    async describe() {
      return {
        ...fixture.descriptor,
        ...plugin,
        chains: [
          {
            ...chain,
            supportsPrepareCases: true,
            supportsExecutionGroups: true,
            supportsGroupVerification: true,
            targetSchema: {
              type: "object",
              properties: {
                agcServiceConfigPath: {
                  type: "string",
                  title: "华为 AGC 服务配置文件",
                  format: "file",
                },
                replaceAgcServiceConfig: {
                  type: "boolean",
                  title: "允许替换未通过校验的 AGC 配置",
                },
              },
            },
          },
          {
            ...chain,
            id: "connect",
            title: "版本接入",
            selectionMode: "target",
            caseTargets: undefined,
            supportsAutomaticBuild: undefined,
            setupActions: [
              {
                id: "listCreators",
                title: "读取 Dashboard 版本",
                inputSchema: { type: "object" },
              },
            ],
          },
        ],
      };
    },
    async setupAction(request) {
      await log(request.actionId, request.input);
      return {
        message: "已读取两个版本",
        items: sampleRows.map(({ version, creatorPath }) => ({
          title: "Creator " + version,
          values: { version, creatorPath },
        })),
      };
    },
    async prepareCases(request) {
      await log("prepareCases", request);
      throw new Error("自动构建不应从前端请求用例");
    },
    async preview(request) {
      await log("preview", request);
      const mode = await readFile(process.env.QA_AUTO_STUDIO_MODE, "utf8");
      const plan = planFor(request, mode);
      plans.set(plan.id, { request, plan, mode });
      return plan;
    },
    async start(previewId) {
      const { request, plan, mode } = plans.get(previewId);
      plans.delete(previewId);
      await log("start", { previewId, requestId: request.requestId });
      if (mode === "agc-start-error") throw new Error("模拟派发回报中断");
      const record = resultFor(request, plan, mode);
      const output = join(context.outputDirectory, record.task.id);
      const phase = await livePhase();
      const entry = {
        record,
        output,
        phase,
        detail: { task: liveSnapshot(record, phase || "create"), logs: "" },
      };
      runs.set(record.task.id, entry);
      if (!phase) await finalize(entry);
      return entry.detail.task;
    },
    async detail(taskId) {
      const entry = runs.get(taskId);
      const phase = await livePhase();
      if (!entry.detail.record && !phase) {
        entry.finalizing ??= finalize(entry);
        await entry.finalizing;
      } else if (!entry.detail.record && phase !== entry.phase) {
        const task = liveSnapshot(entry.record, phase);
        if (phase === "close") await saveDiscoveries(entry.output, task);
        entry.detail = { task, logs: "" };
        entry.phase = phase;
      }
      return entry.detail;
    },
    async list() {
      return [...runs.values()].map(({ detail }) => detail.task);
    },
    async stop() {},
    async shutdown() {},
  };
}
