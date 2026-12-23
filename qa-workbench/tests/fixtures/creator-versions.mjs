import { appendFile, mkdir, writeFile, access } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { caseTargetFixture } from "./case-targets.mjs";
const fixture = caseTargetFixture();
const build = fixture.descriptor.chains[0];
const projectPaths = ["/sample/A", "/sample/B"];
export async function createPlugin(context) {
  const id = "creator-build";
  const version = "1.0.0";
  const plans = new Map();
  const receipts = new Map();
  const tasks = new Map();
  const log = (action, value) =>
    appendFile(
      process.env.QA_VERSION_STUDIO_LOG,
      JSON.stringify({ action, value }) + "\n",
    );
  return {
    describe: async () => ({
      ...fixture.descriptor,
      id,
      version,
      name: "Creator 多版本样例",
      chains: [
        {
          ...build,
          supportsAutomaticBuild: true,
          supportsGroupVerification: true,
          targetSchema: {
            type: "object",
            properties: {
              projectPath: {
                type: "string",
                title: "工程目录",
                format: "directory",
              },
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
          setupActions: [
            "listProjectTemplates",
            "createProject",
            "getProjectCreationStatus",
          ].map((id) => ({ id, title: id, inputSchema: { type: "object" } })),
        },
        {
          ...build,
          id: "connect",
          caseTargets: undefined,
          targetQueue: build.caseTargets,
          selectionMode: "target",
          setupActions: [
            {
              id: "listCreators",
              title: "读取 Dashboard 版本",
              inputSchema: { type: "object" },
            },
          ],
        },
      ],
    }),
    async setupAction(request) {
      const { actionId, input } = request;
      if (actionId === "listProjectTemplates")
        return {
          message: "模板可用",
          items: [
            {
              title: "Hello World",
              values: {
                template: "hello-world",
                status: "available",
                version: input.version,
                creatorPath: input.creatorPath,
              },
            },
          ],
        };
      if (actionId === "createProject") {
        await log("create", input);
        receipts.set(input.requestId, {
          requestId: input.requestId,
          targetItemId: input.targetItemId,
          version: input.version,
          status: "created",
          creationReceiptId: input.requestId,
          projectPath: join(input.parentDirectory, input.projectName),
        });
        throw new Error("模拟建项成功后回包丢失");
      }
      if (actionId === "getProjectCreationStatus") {
        await log("lookup", input);
        const values = receipts.get(input.requestId);
        if (!values) throw new Error("未找到原建项请求");
        return { message: "工程已创建", items: [{ title: "工程", values }] };
      }
      await log("list", request);
      return {
        message: "已读取 Dashboard 两个版本",
        items: fixture.prepare.map(({ request: { target } }) => ({
          title: "Creator " + target.version,
          values: { version: target.version, creatorPath: target.creatorPath },
        })),
      };
    },
    async prepareCases(request) {
      await log("prepare", request);
      const { targetItemId, requestId, target } = request;
      const sample = fixture.prepare.find(
        ({ request: item }) => item.target.version === target.version,
      );
      if (target.projectPath === projectPaths[1]) {
        for (let i = 0; i < 350; i++) {
          try {
            await access(process.env.QA_VERSION_STUDIO_GATE);
          } catch {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 35));
        }
      }
      const sampleDefinition = sample.result.definitions[0];
      const definitions = [
        {
          ...sampleDefinition,
          source: {
            ...sampleDefinition.source,
            context: {
              ...sampleDefinition.source.context,
              platform: { categoryId: "native", platformId: "package" },
            },
          },
        },
        ...[
          ["wechatgame", "微信小游戏", "game", "appId", "应用 ID"],
          ["gi-preview", "场景预览", "gi", "sceneId", "场景 ID"],
        ].map(([platformId, title, categoryId, key, fieldTitle]) => ({
          ...sampleDefinition,
          id: platformId,
          title,
          groupScopes: [{ id: platformId, title }],
          parameters: {
            type: "object",
            properties: { [key]: { title: fieldTitle, type: "string" } },
          },
          source: {
            ...sampleDefinition.source,
            context: {
              ...sampleDefinition.source.context,
              platform: { categoryId, platformId },
            },
          },
        })),
      ];
      await log("prepare-result", { targetItemId, requestId });
      return {
        ...sample.result,
        targetItemId,
        requestId,
        definitions,
        actualTarget: {
          actualVersion: target.version,
          projectPath: target.projectPath,
          state: "disconnected",
          processState: "running",
        },
      };
    },
    async preview(request) {
      await log("preview", request);
      const id = randomUUID();
      if (request.target.buildMode === "automatic")
        return {
          id,
          pluginId: request.collection.pluginId,
          chainId: request.chainId,
          requestId: request.requestId,
          title: request.title,
          selectedCount: request.target.versionItems.length,
          resolvedCount: null,
          plannedSubmissions: null,
          canStart: true,
          reason: "",
          items: [],
          automaticPlan: {
            requiresGroupVerification: true,
            platformScope: "all",
            groupingRevision: "version-studio",
            targets: request.target.versionItems.map((row) => ({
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
      const groups = request.collection.groups;
      const expectedItems = groups.flatMap((group) =>
        group.members.map((member) => ({
          id: group.groupId + "-" + member.instanceId,
          targetItemId: group.targetItemId,
          groupId: group.groupId,
          instanceId: member.instanceId,
        })),
      );
      const plan = {
        ...fixture.preview,
        id,
        pluginId: request.collection.pluginId,
        requestId: request.requestId,
        title: request.title,
        selectedCount: expectedItems.length,
        resolvedCount: expectedItems.length,
        plannedSubmissions: groups.length,
        expectedItems,
        groups: groups.map((group) => ({
          groupId: group.groupId,
          targetItemId: group.targetItemId,
          status: "ready",
          verification: {
            checks: [{ id: "native-build", title: "原生构建", required: true }],
          },
          plannedSubmissions: 1,
          title: group.title,
        })),
        items: expectedItems.map((item) => ({
          ...item,
          title: "预检通过",
          status: "ready",
        })),
      };
      plans.set(id, { request, plan });
      return plan;
    },
    async start(previewId) {
      await log("start", previewId);
      const { request, plan } = plans.get(previewId);
      plans.delete(previewId);
      const id = randomUUID();
      const rows = request.target.versionItems;
      const directory = join(context.outputDirectory, id);
      await mkdir(directory, { recursive: true });
      const groups = request.collection.groups.map((group) => ({
        groupId: group.groupId,
        title: group.title,
        targetItemId: group.targetItemId,
        status: "passed",
        nativeTasks: [{ id: "42", state: "success" }],
        checks: [
          {
            id: "native-build",
            title: "原生构建",
            status: "passed",
            actual: "success",
          },
        ],
        evidence: [
          { title: "同任务产物", path: group.targetItemId + "/report.txt" },
        ],
      }));
      const items = plan.expectedItems.map((entry) => ({
        ...entry,
        caseId: "package",
        title: "示例平台",
        target: "package",
        status: "passed",
        checks: [],
        nativeTasks: [],
        evidence: [],
      }));
      const task = {
        ...fixture.task,
        id,
        pluginId: request.collection.pluginId,
        pluginVersion: version,
        chainId: request.chainId,
        requestId: request.requestId,
        collectionId: request.collection.id,
        title: request.title,
        requestedTarget: request.target,
        actualTarget: {
          versionItems: rows
            .map((row) => ({
              versionItemId: row.versionItemId,
              actualVersion: row.version,
              projectPath: row.projectPath,
              state: "finished",
              outcome: "passed",
              sessionState: "closed",
            }))
            .reverse(),
        },
        counts: { total: items.length, completed: items.length },
        groups: [...groups].reverse(),
        items: [...items].reverse(),
      };
      if (request.collection.title === "A 版回归") {
        const failed = rows.at(-1).versionItemId;
        task.outcome = "failed";
        task.counts.failed = 1;
        for (const g of [...groups, ...items])
          if (g.targetItemId === failed) g.status = "failed";
      }
      const artifacts = groups.map((group) => ({
        id: "report-" + group.targetItemId,
        title: "版本产物",
        kind: "evidence",
        path: group.evidence[0].path,
      }));
      for (const artifact of artifacts) {
        const row = rows.find(
          (target) => artifact.id === "report-" + target.versionItemId,
        );
        await mkdir(join(directory, row.versionItemId), { recursive: true });
        await writeFile(
          join(directory, artifact.path),
          "证据 · " + row.version,
        );
      }
      const record = {
        ...fixture.record,
        plugin: {
          id: request.collection.pluginId,
          version,
          name: "Creator 多版本样例",
        },
        request,
        preview: plan,
        task,
        artifacts,
      };
      const finish = async () => {
        await writeFile(join(directory, "task.json"), JSON.stringify(task));
        await writeFile(join(directory, "record.json"), JSON.stringify(record));
        tasks.set(id, { task, record, logs: "" });
      };
      const [first] = rows;
      const live = {
        ...task,
        lifecycle: "running",
        outcome: "running",
        finishedAt: undefined,
        phase: { id: "building", label: "构建 Creator " + first.version },
        counts: { total: items.length, completed: 0 },
        actualTarget: {
          versionItems: rows.map((row) =>
            row === first
              ? {
                  versionItemId: row.versionItemId,
                  actualVersion: row.version,
                  projectPath: row.projectPath,
                  state: "running",
                  verified: true,
                }
              : { versionItemId: row.versionItemId, state: "pending" },
          ),
        },
        groups: groups.map((group) => ({
          ...group,
          status:
            group.targetItemId === first.versionItemId ? "running" : "pending",
          nativeTasks: [],
          evidence: [],
        })),
        items: items.map((item) => ({
          ...item,
          status:
            item.targetItemId === first.versionItemId ? "running" : "pending",
        })),
      };
      tasks.set(id, { task: live, logs: "", finish });
      return live;
    },
    async detail(id) {
      const entry = tasks.get(id);
      if (
        entry.finish &&
        !(await access(process.env.QA_VERSION_BUILD_GATE).then(
          () => true,
          () => false,
        ))
      ) {
        entry.finishing ||= entry.finish();
        await entry.finishing;
        return tasks.get(id);
      }
      return { task: entry.task, record: entry.record, logs: entry.logs };
    },
    async list() {
      return [...tasks.values()].map(({ task }) => task);
    },
    async stop() {},
    async shutdown() {},
  };
}
