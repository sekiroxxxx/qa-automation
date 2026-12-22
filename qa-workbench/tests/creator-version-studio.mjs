import assert from "node:assert/strict";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchWorkbench, chooseChain } from "./automation-navigation.mjs";

const temp = await mkdtemp(join(tmpdir(), "qa-creator-version-studio-"));
const plugins = join(temp, "plugins");
const plugin = join(plugins, "creator-build");
const pink = join(plugins, "pink-build");
await mkdir(plugin, { recursive: true });
await mkdir(pink, { recursive: true });
// Only the PinK material picker is needed while a Creator request is pending.
await writeFile(
  join(pink, "plugin.mjs"),
  `
export function createPlugin() {
  const unexpected = async () => { throw new Error("材料选择不应派发任务"); };
  return {
    describe: async () => ({
      kind: "qa-automation-plugin", protocolVersion: 1, id: "pink-build", name: "PinK", version: "1",
      chains: [{
        id: "build", title: "PinK 构建", description: "材料选择", revision: "1",
        selectionMode: "cases", supportsExecutionGroups: true, cases: [], presets: [],
        targetSchema: { type: "object", properties: {
          materialsPath: { type: "string", title: "材料清单位置", format: "file" }
        } },
        targetDefaults: {},
      }],
    }),
    list: async () => [], shutdown: async () => {},
    preview: unexpected, start: unexpected, detail: unexpected, stop: unexpected,
  };
}
`,
);
await writeFile(
  join(pink, "qa-plugin.json"),
  JSON.stringify({ id: "pink-build", entry: "plugin.mjs" }),
);
await copyFile(
  new URL(
    "../../contracts/automation/tests/fixtures/case-targets.mjs",
    import.meta.url,
  ),
  join(plugin, "case-targets.mjs"),
);
await writeFile(
  join(plugin, "qa-plugin.json"),
  JSON.stringify({ id: "creator-build", entry: "plugin.mjs" }),
);
const logPath = join(temp, "calls.ndjson");
const gatePath = join(temp, "prepare-b");
const buildGate = join(temp, "build-active");
await writeFile(gatePath, "hold");
await writeFile(
  join(plugin, "plugin.mjs"),
  String.raw`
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
  const log = (action, value) => appendFile(process.env.QA_VERSION_STUDIO_LOG, JSON.stringify({ action, value }) + "\n");
  return {
    describe: async () => ({
      ...fixture.descriptor, id, version, name: "Creator 多版本样例",
      chains: [
        { ...build, supportsAutomaticBuild: true, targetSchema: { type: "object", properties: {
          projectPath: {type:"string",title:"工程目录",format:"directory"},
          agcServiceConfigPath: { type: "string", title: "华为 AGC 服务配置文件", format: "file" },
          replaceAgcServiceConfig: { type: "boolean", title: "允许替换未通过校验的 AGC 配置" }
        } }, setupActions:
          ["listProjectTemplates", "createProject", "getProjectCreationStatus"].map(id => ({id, title:id, inputSchema:{type:"object"}})) },
        { ...build, id: "connect", caseTargets: undefined, targetQueue: build.caseTargets,
          selectionMode: "target", setupActions: [{ id: "listCreators", title: "读取 Dashboard 版本", inputSchema: {type:"object"} }] },
      ],
    }),
    async setupAction(request) {
      const { actionId, input } = request;
      if (actionId === "listProjectTemplates") return {
        message: "模板可用", items: [{ title:"Hello World", values:{ template:"hello-world",
          status:"available", version:input.version, creatorPath:input.creatorPath } }],
      };
      if (actionId === "createProject") {
        await log("create", input);
        receipts.set(input.requestId,{requestId:input.requestId, targetItemId:input.targetItemId,
          version:input.version, status:"created", creationReceiptId:input.requestId,
          projectPath:join(input.parentDirectory,input.projectName)});
        throw new Error("模拟建项成功后回包丢失");
      }
      if (actionId === "getProjectCreationStatus") {
        await log("lookup", input);
        const values = receipts.get(input.requestId);
        if (!values) throw new Error("未找到原建项请求");
        return {message:"工程已创建",items:[{title:"工程",values}]};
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
      const sample = fixture.prepare.find(({ request: item }) => item.target.version === target.version);
      if (target.projectPath === projectPaths[1]) {
        for (let i = 0; i < 350; i++) {
          try { await access(process.env.QA_VERSION_STUDIO_GATE); }
          catch { break; }
          await new Promise((resolve) => setTimeout(resolve, 35));
        }
      }
      const sampleDefinition = sample.result.definitions[0];
      const definitions = [
        { ...sampleDefinition, source: { ...sampleDefinition.source,
           context: { ...sampleDefinition.source.context, platform: { categoryId: "native", platformId: "package" } } } },
        ...[
          ["wechatgame", "微信小游戏", "game", "appId", "应用 ID"],
          ["gi-preview", "场景预览", "gi", "sceneId", "场景 ID"],
        ].map(([platformId, title, categoryId, key, fieldTitle]) => ({
          ...sampleDefinition,
          id: platformId, title, groupScopes: [{id:platformId,title}],
          parameters: {type:"object", properties:{[key]: {title:fieldTitle, type:"string"}}},
          source: { ...sampleDefinition.source, context: { ...sampleDefinition.source.context,
            platform:{categoryId,platformId} } },
        })),
      ];
      await log("prepare-result", {targetItemId, requestId});
      return {
        ...sample.result, targetItemId, requestId, definitions,
        actualTarget: { actualVersion: target.version, projectPath: target.projectPath,
          state: "disconnected", processState: "running" },
      };
    },
    async preview(request) {
      await log("preview", request);
      const id = randomUUID();
      if (request.target.buildMode === "automatic") return {
        id, pluginId: request.collection.pluginId, chainId: request.chainId, requestId: request.requestId,
        title: request.title, selectedCount: request.target.versionItems.length,
        resolvedCount:null, plannedSubmissions:null, canStart:true, reason:"", items:[],
        automaticPlan: { platformScope:"all", groupingRevision:"version-studio", targets:request.target.versionItems.map(row => ({
          targetItemId:row.versionItemId, project:row.projectPath ? {source:"existing", projectPath:row.projectPath}
            : {source:"template", template:row.template ?? request.target.defaultTemplate,
              expectedProjectPath:join(request.target.projectRoot,"creator-"+row.version)} })) },
      };
      const groups = request.collection.groups;
      const expectedItems = groups.flatMap((group) => group.members.map((member) => ({
        id: group.groupId + "-" + member.instanceId, targetItemId: group.targetItemId,
        groupId: group.groupId, instanceId: member.instanceId,
      })));
      const plan = { ...fixture.preview, id, pluginId: request.collection.pluginId,
        requestId: request.requestId, title: request.title, selectedCount: expectedItems.length,
        resolvedCount: expectedItems.length, plannedSubmissions: groups.length, expectedItems,
        groups: groups.map((group) => ({ groupId: group.groupId, targetItemId: group.targetItemId,
          status: "ready", plannedSubmissions: 1, title: group.title })),
        items: expectedItems.map((item) => ({...item, title: "预检通过", status:"ready"})),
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
        groupId: group.groupId, title: group.title, targetItemId: group.targetItemId,
        status: "passed", nativeTasks: [{ id: "42", state: "success" }],
        evidence: [{ title: "同任务产物", path: group.targetItemId + "/report.txt" }],
      }));
      const items = plan.expectedItems.map((entry) => ({
        ...entry, caseId:"package", title:"示例平台", target:"package",
        status:"passed", checks:[], nativeTasks:[], evidence:[],
      }));
      const task = { ...fixture.task, id, pluginId: request.collection.pluginId,
        pluginVersion: version, chainId: request.chainId, requestId: request.requestId,
        collectionId: request.collection.id, title: request.title,
        requestedTarget: request.target, actualTarget: { versionItems: rows.map((row) => ({
          versionItemId: row.versionItemId, actualVersion:row.version, projectPath:row.projectPath,
          state:"finished", outcome:"passed", sessionState:"closed",
        })).reverse() },
        groups: [...groups].reverse(), items: [...items].reverse(),
      };
      if(request.collection.title==="A 版回归"){
        const failed=rows.at(-1).versionItemId;
        task.outcome="failed";task.counts.failed=1;
        for(const g of [...groups,...items])if(g.targetItemId===failed)g.status="failed";
      }
      const artifacts = groups.map((group) => ({
        id: "report-" + group.targetItemId, title: "版本产物", kind:"evidence", path:group.evidence[0].path,
      }));
      for (const artifact of artifacts) {
        const row = rows.find((target) => artifact.id === "report-" + target.versionItemId);
        await mkdir(join(directory, row.versionItemId), { recursive: true });
        await writeFile(join(directory, artifact.path), "证据 · " + row.version);
      }
      const record = { ...fixture.record, plugin:{ id:request.collection.pluginId, version, name:"Creator 多版本样例" },
        request, preview:plan, task, artifacts };
      const finish = async () => {
        await writeFile(join(directory, "task.json"), JSON.stringify(task));
        await writeFile(join(directory, "record.json"), JSON.stringify(record));
        tasks.set(id, {task, record, logs:""});
      };
      const [first] = rows;
      const live = { ...task, lifecycle:"running", outcome:"running", finishedAt:undefined,
        phase:{id:"building",label:"构建 Creator " + first.version}, counts:{total:items.length,completed:0},
        actualTarget:{ versionItems:rows.map(row => row === first ? { versionItemId:row.versionItemId,
          actualVersion:row.version, projectPath:row.projectPath, state:"running", verified:true }
          : {versionItemId:row.versionItemId,state:"pending"}) },
        groups:groups.map(group => ({...group, status:group.targetItemId === first.versionItemId ? "running" : "pending", nativeTasks:[], evidence:[]})),
        items:items.map(item => ({...item, status:item.targetItemId === first.versionItemId ? "running" : "pending"})),
      };
      tasks.set(id, { task:live, logs:"", finish });
      return live;
    },
    async detail(id) {
      const entry = tasks.get(id);
      if (entry.finish && !(await access(process.env.QA_VERSION_BUILD_GATE).then(() => true, () => false))) {
        entry.finishing ||= entry.finish();
        await entry.finishing;
        return tasks.get(id);
      }
      return {task:entry.task, record:entry.record, logs:entry.logs};
    },
    async list() { return [...tasks.values()].map(({task}) => task); },
    async stop() {},
    async shutdown() {},
  };
}
`,
);

const app = await launchWorkbench(temp, {
  QA_VERSION_STUDIO_LOG: logPath,
  QA_VERSION_STUDIO_GATE: gatePath,
  QA_VERSION_BUILD_GATE: buildGate,
});
try {
  const page = await app.firstWindow();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const button = (scope, name) =>
    scope.getByRole("button", { name, exact: typeof name === "string" });
  const dialog = (name) => page.getByRole("dialog", { name, exact: true });
  async function reloadSavedRound() {
    await studio.getByText("草稿已保存", { exact: true }).waitFor();
    await page.waitForFunction(() =>
      window.dispatchEvent(new Event("beforeunload", { cancelable: true })),
    );
    await page.reload({ waitUntil: "domcontentloaded" });
  }
  async function checkWindow(root) {
    const r = await root.evaluate((el) => {
      const box = (selector) =>
        el.querySelector(selector).getBoundingClientRect().toJSON();
      return {
        width: innerWidth,
        height: innerHeight,
        scrollWidth: document.documentElement.scrollWidth,
        nav: box(".creator-directory"),
        body: box(".studio-editor,.studio-result-layout>div"),
        footer: box(".studio-foot,.creator-run-actions"),
        primary: box(
          ".studio-foot .primary,.creator-run-actions button:last-child",
        ),
      };
    });
    assert.equal(await page.locator(".workbench-dock").isVisible(), false);
    assert.equal(r.scrollWidth, r.width);
    assert.equal(r.nav.x, 0);
    assert.equal(r.nav.y, 0);
    if (r.width > 760) {
      assert.equal(r.nav.height, r.height);
      assert.ok(Math.abs(r.nav.right - r.body.left) < 1);
      assert.ok(Math.abs(r.nav.right - r.footer.left) < 1);
    } else {
      assert.equal(r.body.x, 0);
      assert.ok(r.body.y >= r.nav.bottom);
    }
    assert.ok(Math.abs(r.footer.bottom - r.height) < 1);
    assert.ok(
      r.primary.left >= r.footer.left &&
        r.primary.right <= r.width &&
        r.primary.bottom <= r.height,
    );
    assert.ok(Math.abs(r.body.bottom - r.footer.top) < 1);
  }
  const read = async () =>
    (await readFile(logPath, "utf8")).trim().split("\n").map(JSON.parse);
  async function waitForCall(action, accepts) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const entries = (await read()).filter((entry) => entry.action === action);
      const match = entries.find((entry, index) => accepts(entry.value, index));
      if (match) return match.value;
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    throw new Error("Missing fixture reply for " + action);
  }

  const studio = page.locator('[data-page="build-studio"]');
  const rail = studio.getByRole("region", { name: "本轮构建版本" });
  const openVersion = (pattern) => button(rail, pattern).click();
  await button(studio, "通过 Dashboard").click();
  await dialog("启动环境")
    .getByLabel("Dashboard 安装路径")
    .fill("/sample/Dashboard");
  await button(dialog("启动环境"), "保存环境").click();
  await button(studio, "开启 Dashboard").click();
  const picker = dialog("选择本轮构建版本");
  await picker.getByRole("checkbox", { name: /2.4.12/ }).check();
  await picker.getByRole("checkbox", { name: /3.8.7/ }).check();
  await button(picker, "加入本轮构建 · 2 项").click();
  await button(rail, /1.*Creator 2.4.12/).waitFor();
  await button(rail, /2.*Creator 3.8.7/).waitFor();
  const config = studio.getByRole("region", { name: "本轮工程配置" });
  const actions = studio.getByRole("group", { name: "本轮操作", exact: true });
  await config.getByLabel("新建工程根目录").fill("/sample");
  assert.equal(await button(studio, "接入并获取用例").count(), 0);
  await button(studio, "自定义用例").click();
  await button(studio, "接入并获取用例").click();
  assert.equal(await button(studio, "手工构建").count(), 0);
  await button(rail, /1.*Creator 2.4.12/).waitFor();
  await button(rail, /2.*Creator 3.8.7/).waitFor();
  const creation = dialog("新建工程");
  await creation.getByLabel(/工程名称/).fill("A");
  await button(creation, "创建并用于此版本").click();
  await creation.getByText("结果待核对", { exact: true }).waitFor();
  await button(creation, "关闭").click();
  await reloadSavedRound();
  await button(rail, /1.*Creator 2.4.12/).waitFor();
  if (!(await button(studio, "核对建项结果").isVisible()))
    await studio.getByLabel("本轮设置").click();
  await button(studio, "核对建项结果").click();
  const recovery = dialog("核对工程创建结果");
  await recovery.getByText("工程已创建并用于此版本").waitFor();
  await button(recovery, "完成").click();
  await config.getByText("/sample/A", { exact: true }).waitFor();
  const setProject = async (version, project) => {
    await button(config, "工程设置").click();
    const settings = dialog("Creator " + version + " 工程设置");
    await settings.getByLabel("工程来源").selectOption("existing");
    await settings.getByLabel("已有工程目录").fill(project);
    await button(settings, "使用此工程").click();
  };
  const newGroup = async (name) => {
    await button(studio, "新增组合").click();
    const sheet = dialog("新建执行组");
    await sheet.getByLabel("名称").fill(name);
    await button(sheet, "确认").click();
  };
  await button(studio, "接入并获取用例").click();
  await studio.getByText("用例已就绪，可以配置测试组合").waitFor();
  const history = await read();
  const creates = history.filter((e) => e.action === "create");
  assert.equal(creates.length, 1);
  const { requestId, targetItemId } = creates[0].value;
  assert.ok(requestId && targetItemId);
  assert.deepEqual(
    history.filter((e) => e.action === "lookup").map((e) => e.value),
    [{ requestId }],
  );
  const first = history.find((e) => e.action === "prepare").value;
  assert.equal(first.targetItemId, targetItemId);
  assert.equal(first.target.creationReceiptId, requestId);
  await config.getByText("/sample/A", { exact: true }).waitFor();
  await openVersion(/2.*Creator 3.8.7/);
  assert.equal(
    await button(studio, "自定义用例").getAttribute("aria-pressed"),
    "true",
  );
  await button(studio, "全部平台").click();
  await config.getByText("构建时新建 · Hello World", { exact: true }).waitFor();
  assert.equal(
    await button(studio, "全部平台").getAttribute("aria-pressed"),
    "true",
  );
  await button(actions, "预览整轮").click();
  const allPlatforms = studio.getByRole("region", {
    name: "执行器确认的自动构建计划",
  });
  await button(allPlatforms, "全部展开").click();
  await allPlatforms.getByText("/sample/A", { exact: true }).waitFor();
  await allPlatforms
    .getByText("/sample/creator-3.8.7", { exact: true })
    .waitFor();
  assert.equal(await button(actions, "开始构建").isEnabled(), true);
  await button(studio, "返回配置").click();
  await button(studio, "自定义用例").click();
  await openVersion(/1.*Creator 2.4.12/);
  const adjust = async () => button(studio, "调整此版").click();
  const complete = async () => button(studio, "完成调整").click();
  await adjust();
  assert.equal(await button(studio, "预览整轮").count(), 0);
  assert.equal(await button(studio, /管理稳定用例/).count(), 0);
  await newGroup("A 组合");
  await studio
    .getByRole("checkbox", { name: "选入compress", exact: true })
    .check();
  await button(
    studio.getByRole("group", { name: "compress", exact: true }),
    "关",
  ).click();
  const tree = studio.getByRole("region", { name: "平台与组合", exact: true });
  const terminal = tree.getByRole("region", { name: "示例平台", exact: true });
  const packageDisclosure = button(terminal, /示例平台/);
  const foldVersions = button(rail, /^本轮版本/);
  const search = studio.getByLabel("搜索平台或组合");
  for (const width of [1360, 1080, 820, 700]) {
    await page.setViewportSize({ width, height: width === 1360 ? 850 : 720 });
    await checkWindow(studio);
  }
  await button(studio, "打开目录").click();
  await dialog("目录").getByLabel("切换当前版本").waitFor();
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 1080, height: 720 });
  await button(studio, "工作台菜单").click();
  await button(page, "自己测试").click();
  await button(page, "自动化测试").click();
  await button(studio, "完成调整").waitFor();
  await button(studio, "复制").click();
  const toggle = studio.getByRole("group", { name: "compress", exact: true });
  await button(toggle, "开").click();
  await button(studio, "组合对照").click();
  await button(studio, "A 组合 · compress").click();
  assert.equal(await button(toggle, "关").getAttribute("aria-pressed"), "true");
  assert.equal(await studio.getByLabel("搜索字段").inputValue(), "compress");
  await button(tree, "A 组合 · 副本").click();
  assert.equal(await button(toggle, "开").getAttribute("aria-pressed"), "true");
  await studio.getByLabel("执行组操作").click();
  await button(studio, "删除组合").click();
  await button(dialog("删除组合"), "确认删除").click();
  await button(tree, "A 组合").click();
  assert.equal(await foldVersions.getAttribute("aria-expanded"), "false");
  assert.match(
    await rail.getByLabel("切换当前版本").locator("option:checked").innerText(),
    /Creator 2.4.12/,
  );
  assert.equal(await button(rail, "添加版本").count(), 0);
  await foldVersions.click();
  await search.fill("微信");
  await button(tree, /微信小游戏/).waitFor();
  await search.fill("不存在的平台");
  await tree.getByText("未找到匹配项").waitFor();
  await search.clear();
  const include = tree.getByLabel("选入组合 A 组合");
  const wasIncluded = await include.isChecked();
  await packageDisclosure.click();
  assert.equal(await packageDisclosure.getAttribute("aria-expanded"), "false");
  await packageDisclosure.click();
  assert.equal(await packageDisclosure.getAttribute("aria-expanded"), "true");
  assert.equal(await include.isChecked(), wasIncluded);
  await packageDisclosure.click();
  await complete();
  await button(rail, "管理版本").click();
  await button(rail, "添加版本").click();
  await button(picker, "开启 Dashboard").click();
  await picker.getByRole("checkbox", { name: /2.4.12/ }).check();
  await button(picker, "加入本轮构建 · 1 项").click();
  await openVersion(/3.*Creator 2.4.12/);
  await setProject("2.4.12", "/sample/A-alt");
  await button(rail, /1.*Creator 2.4.12.*A$/).waitFor();
  await button(rail, /3.*Creator 2.4.12.*A-alt$/).waitFor();
  await button(rail, "移出此版本").click();
  await button(dialog("移出本轮版本"), "确认移出").click();
  await openVersion(/2.*Creator 3.8.7/);
  await setProject("3.8.7", "/sample/B");
  await button(config, "接入并获取用例").click();
  const acquiringB = button(rail, /2.*Creator 3.8.7.*正在获取用例/);
  const readyB = button(rail, /2.*Creator 3.8.7.*用例已就绪/);
  await acquiringB.waitFor();
  await openVersion(/1.*Creator 2.4.12/);
  await adjust();
  await studio
    .getByRole("checkbox", { name: "选入compress", exact: true })
    .waitFor();
  assert.equal(
    await studio
      .getByRole("checkbox", { name: "选入compress", exact: true })
      .isChecked(),
    true,
  );
  const compress = studio.getByRole("group", { name: "compress", exact: true });
  await button(compress, "开").click();
  await button(compress, "关").click();
  await complete();
  await chooseChain(page, "pink-build:build");
  const materials = dialog("材料与工具");
  const manifest = materials.getByLabel("材料清单位置");
  const openMaterials = () => button(studio, /^材料与工具/).click();
  await openMaterials();
  await manifest.fill(join(temp, "private-materials.json"));
  await button(materials, "用于本轮").click();
  await openMaterials();
  assert.equal(
    await manifest.inputValue(),
    join(temp, "private-materials.json"),
  );
  await button(materials, "取消").click();
  await chooseChain(page, "creator-build:build");
  await acquiringB.waitFor();
  await unlink(gatePath);
  await readyB.waitFor();
  await button(rail, /1.*Creator 2.4.12.*用例已就绪.*窗口保留/).waitFor();
  await openVersion(/2.*Creator 3.8.7/);
  await writeFile(gatePath, "hold");
  await button(config, "接入并获取用例").click();
  await acquiringB.waitFor();
  const obsolete = (await waitForCall("prepare", (_, index) => index === 2))
    .requestId;
  await setProject("3.8.7", "/sample/B-next");
  await unlink(gatePath);
  await waitForCall("prepare-result", (value) => value.requestId === obsolete);
  await assert.rejects(readyB.waitFor({ timeout: 500 }), {
    name: "TimeoutError",
  });
  await config.getByText("/sample/B-next", { exact: true }).waitFor();
  await button(rail, /2.*Creator 3.8.7.*有旧目录，需重新获取/).waitFor();
  await button(config, "接入并获取用例").click();
  await readyB.waitFor();
  await adjust();
  if ((await foldVersions.getAttribute("aria-expanded")) === "false")
    await foldVersions.click();
  await newGroup("B 组合");
  await button(terminal, "B 组合").waitFor();
  assert.equal(await packageDisclosure.getAttribute("aria-expanded"), "true");
  await openVersion(/1.*Creator 2.4.12/);
  assert.equal(await packageDisclosure.getAttribute("aria-expanded"), "false");
  await openVersion(/2.*Creator 3.8.7/);
  await studio
    .getByRole("checkbox", { name: "选入format", exact: true })
    .check();
  await studio.getByLabel("format", { exact: true }).selectOption("zip");
  const prepared = (await read()).filter((e) => e.action === "prepare");
  assert.equal(prepared.length, 4);
  assert.equal(prepared.at(-1).value.target.projectPath, "/sample/B-next");
  assert.notEqual(
    prepared[0].value.targetItemId,
    prepared[1].value.targetItemId,
  );
  assert.notEqual(prepared[0].value.requestId, prepared[1].value.requestId);
  assert.equal(
    (await read()).some((entry) => entry.action === "start"),
    false,
  );
  await complete();
  await studio.getByLabel("本轮设置").click();
  await button(studio, "另存为集合").click();
  await dialog("保存个人集合").getByLabel("名称").fill("多版本保存回看");
  await button(dialog("保存个人集合"), "确认").click();
  await dialog("保存个人集合").waitFor({ state: "hidden" });
  const saved = await page.evaluate(async () =>
    (await window.qa.bootstrap()).state.automationCollections.find(
      (entry) => entry.collection.title === "多版本保存回看",
    ),
  );
  assert.equal(saved.targetDrafts.length, 2);
  assert.equal(saved.caseTargets.itemsKey, "versionItems");
  assert.equal(await button(studio, "集合与草稿").count(), 0);
  await button(studio, /管理稳定用例/).click();
  await studio.getByText(/旧版个人集合/).click();
  await button(studio, "用于测试").waitFor();
  assert.equal(await button(studio, "预览整轮").count(), 0);
  assert.equal(await studio.locator(".studio-inspector").isVisible(), false);
  await button(studio, "返回本轮配置").click();
  await button(studio, "全部平台").click();
  assert.equal(
    await button(studio, "全部平台").getAttribute("aria-pressed"),
    "true",
  );
  const roundAgc = dialog("整轮 AGC 材料");
  await studio.locator("summary").filter({ hasText: "材料与工具" }).click();
  await button(studio, "整轮 AGC 材料").click();
  await roundAgc
    .getByLabel(/华为 AGC 服务配置文件/)
    .fill("/sample/default.json");
  await roundAgc.getByRole("checkbox", { name: /允许替换/ }).check();
  await button(roundAgc, "用于整轮").click();
  await button(studio, "自定义用例").click();
  await button(studio, /^材料与工具/).click();
  const files = dialog("材料与工具");
  await files
    .getByLabel("华为 AGC 服务配置文件", { exact: true })
    .fill("/sample/version-B.json");
  await files.getByLabel("允许替换未通过校验的 AGC 配置").check();
  await button(files, "用于本轮").click();
  const editActionBounds = await button(actions, "预览整轮").boundingBox();
  await button(actions, "预览整轮").click();
  const preview = studio.getByRole("region", { name: "执行器确认的计划" });
  await preview
    .getByRole("region", { name: "1. Creator 2.4.12", exact: true })
    .waitFor();
  await preview
    .getByRole("region", { name: "2. Creator 3.8.7", exact: true })
    .waitFor();
  assert.equal(
    await button(preview, /2.*Creator 3.8.7/).getAttribute("aria-expanded"),
    "true",
  );
  assert.equal(
    await button(preview, /1.*Creator 2.4.12/).getAttribute("aria-expanded"),
    "false",
  );
  await preview.getByText("/sample/B-next", { exact: true }).waitFor();
  await preview.getByText(/2 个版本 · 2 个组合.*预计构建 2 次/).waitFor();
  await openVersion(/1.*Creator 2.4.12/);
  assert.equal(await preview.isVisible(), true);
  assert.equal(
    (await read()).filter(
      (entry) =>
        entry.action === "preview" &&
        entry.value.target.buildMode !== "automatic",
    ).length,
    1,
  );
  const startActionBounds = await button(actions, "开始构建").boundingBox();
  assert.ok(Math.abs(editActionBounds.x - startActionBounds.x) <= 1);
  assert.ok(Math.abs(editActionBounds.y - startActionBounds.y) <= 1);
  assert.equal(
    await studio
      .locator(".studio-inspector")
      .getByText("此版本清单", { exact: true })
      .count(),
    0,
  );
  const request = (await read()).find(
    (entry) =>
      entry.action === "preview" &&
      entry.value.target.buildMode !== "automatic",
  ).value;
  assert.equal(request.target.agcServiceConfigPath, undefined);
  assert.equal(
    request.target.versionItems[1].agcServiceConfigPath,
    "/sample/version-B.json",
  );
  assert.equal(request.target.versionItems[1].replaceAgcServiceConfig, true);
  assert.deepEqual(
    request.targetDefinitions.map((d) => d.definitions[0].revision),
    ["revision-A", "revision-B"],
  );
  assert.deepEqual(
    request.collection.groups.map((group) => group.members[0].parameters),
    [{ compress: false }, { format: "zip" }],
  );

  // A frozen preview must be reusable without overwriting the per-version
  // manual draft or fetching any more cases.
  const saveStable = async (scope, name) => {
    await button(scope, "保存为稳定用例").click();
    const save = dialog("保存为稳定用例");
    assert.equal(await save.locator("input[type=checkbox]:checked").count(), 1);
    await save.getByLabel("用例名称").fill(name);
    await button(save, "确认保存").click();
    await save.waitFor({ state: "hidden" });
  };
  await saveStable(actions, "A 版回归");
  await button(studio, "返回配置").click();
  await button(studio, "稳定用例").click();
  await studio.getByLabel("用例修订").waitFor();
  await openVersion(/2.*Creator 3.8.7/);
  await adjust();
  await button(compress, "开").click();
  await complete();
  await studio.getByLabel("用例修订").waitFor();
  // The editor position is written separately and does not block beforeunload.
  await page.waitForFunction(
    () =>
      new Promise((resolve, reject) => {
        const open = indexedDB.open("qa-workbench-architecture-v3");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction("drafts");
          const position = tx
            .objectStore("drafts")
            .get(
              "creator-workspace:v3:view:creator-edit:build-round:creator-build:build:v2",
            );
          tx.oncomplete = () =>
            resolve(!!position.result && position.result.value == null);
          tx.onabort = () => reject(tx.error);
          db.close();
        };
      }),
  );
  await reloadSavedRound();
  await studio.getByLabel("用例修订").waitFor();
  await button(actions, "预览整轮").click();
  await preview.waitFor();
  const lastPreview = async () =>
    (await read()).filter((e) => e.action === "preview").at(-1).value;
  let latest = await lastPreview();
  assert.equal(latest.collection.title, "A 版回归");
  assert.deepEqual(
    latest.collection.groups.map((g) => g.members[0].parameters.compress),
    [false, true],
  );
  assert.deepEqual(
    latest.target.versionItems.map((r) => r.projectPath),
    ["/sample/A", "/sample/B-next"],
  );
  assert.equal(new Set(latest.collection.groups.map((g) => g.groupId)).size, 2);
  assert.equal(
    new Set(latest.collection.groups.map((g) => g.members[0].instanceId)).size,
    2,
  );
  assert.equal(latest.targetDefinitions.length, 2);
  await checkWindow(studio);
  assert.equal(await button(preview, "调整此组").count(), 1);
  await button(preview, /1.*Creator 2.4.12/).click();
  await button(preview, "调整此组").first().click();
  await studio
    .locator(".creator-local-head")
    .getByText("Creator 2.4.12")
    .waitFor();
  assert.equal(
    await button(compress, "关").getAttribute("aria-pressed"),
    "true",
  );
  await button(actions, "完成并更新预览").click();
  await preview.waitFor();
  assert.deepEqual(
    (await lastPreview()).collection.groups.map(
      (g) => g.members[0].parameters.compress,
    ),
    [false, true],
  );
  await button(studio, "返回配置").click();
  await button(studio, /管理稳定用例/).click();
  await button(studio, "编辑").click();
  await button(compress, "开").click();
  await button(actions, "保存新修订").click();
  const revisionSave = dialog("保存为稳定用例");
  await button(revisionSave, "确认保存").click();
  const stableLibrary = studio.getByRole("region", {
    name: "稳定用例库",
    exact: true,
  });
  await stableLibrary.getByText("本轮使用修订 1").waitFor();
  assert.match(
    await stableLibrary.locator("option:checked").innerText(),
    /修订 1/,
  );
  await button(studio, "返回本轮配置").click();
  assert.match(
    await studio.getByLabel("用例修订").locator("option:checked").innerText(),
    /修订 1/,
  );
  const storedCases = await page.evaluate(async () =>
    (await window.qa.bootstrap()).state.automationCollections.filter(
      (c) => c.stable,
    ),
  );
  assert.deepEqual(
    storedCases.map((s) => s.stable.revision),
    [1, 2],
  );
  assert.deepEqual(
    storedCases.map(
      (s) => s.collection.groups[0].members[0].parameters.compress,
    ),
    [false, true],
  );
  assert.deepEqual(storedCases[0].target, {});
  assert.ok(!JSON.stringify(storedCases).includes("/sample"));
  assert.equal((await read()).filter((e) => e.action === "prepare").length, 4);
  assert.equal((await read()).filter((e) => e.action === "start").length, 0);
  await button(studio, "自定义用例").click();
  await button(studio, /管理稳定用例/).click();
  await stableLibrary.waitFor();
  assert.equal(await stableLibrary.getByText(/本轮使用修订/).count(), 0);
  await button(studio, "返回本轮配置").click();
  await button(actions, "预览整轮").click();
  await preview.waitFor();
  assert.deepEqual(
    (await lastPreview()).collection.groups.map((g) => g.members[0].parameters),
    [{ compress: false }, { format: "zip" }],
  );

  await writeFile(buildGate, "hold");
  await button(studio.locator(".studio-foot"), "开始构建").click();
  const task = page.locator('section[data-page="automation-run"]');
  const versions = task.getByRole("region", { name: "本轮版本结果" });
  const progress = task.locator(".build-progress-panel");
  await progress.getByText("正在构建 A 组合", { exact: true }).waitFor();
  await checkWindow(task);
  await saveStable(task, "运行中计划");
  await button(versions, /2.*Creator 3.8.7/).click();
  await progress.getByText("等待派发此版本", { exact: true }).waitFor();
  await unlink(buildGate);
  await task
    .getByRole("row")
    .filter({ hasText: "B 组合" })
    .getByRole("button", { name: "详情" })
    .click();
  await task.getByRole("heading", { name: /B 组合/, level: 3 }).waitFor();
  await task
    .getByText("Creator 构建任务 #42 · 成功", { exact: true })
    .waitFor();
  await button(task, "查看此组产物").click();
  await dialog("版本产物").getByText("证据 · 3.8.7").waitFor();
  await page.keyboard.press("Escape");
  await button(versions, /1.*Creator 2.4.12/).click();
  await task
    .getByRole("row")
    .filter({ hasText: "A 组合" })
    .getByRole("button", { name: "详情" })
    .click();
  await task.getByRole("heading", { name: /A 组合/, level: 3 }).waitFor();
  await button(task, "查看此组产物").click();
  await dialog("版本产物").getByText("证据 · 2.4.12").waitFor();
  await page.keyboard.press("Escape");
  await saveStable(task, "归档回归");
  await button(task, "返回本轮配置").click();
  await button(studio, "全部平台").click();
  await studio.locator("summary").filter({ hasText: "材料与工具" }).click();
  await button(studio, "整轮 AGC 材料").click();
  assert.equal(
    await roundAgc.getByRole("checkbox", { name: /允许替换/ }).isChecked(),
    false,
  );
  await button(roundAgc, "取消").click();
  await openVersion(/2.*Creator 3.8.7/);
  await studio.locator("summary").filter({ hasText: "材料与工具" }).click();
  await button(studio, "此版本 AGC 材料").click();
  const versionAgc = dialog("此版本 AGC 材料");
  assert.equal(
    await versionAgc.getByLabel(/华为 AGC 服务配置文件/).inputValue(),
    "/sample/version-B.json",
  );
  assert.equal(
    await versionAgc.getByRole("checkbox", { name: /允许替换/ }).isChecked(),
    false,
  );
  await button(versionAgc, "取消").click();
  await button(studio, "稳定用例").click();
  await button(actions, "预览整轮").click();
  assert.equal((await lastPreview()).collection.title, "A 版回归");
  await button(actions, "开始构建").click();
  await button(task, "保存失败组").waitFor();
  await checkWindow(task);
  await button(task, /定位失败组/).click();
  await task.locator(".creator-result[data-result=failed] tr:focus").waitFor();
  await task
    .locator(".studio-result-layout>div")
    .evaluate((el) => el.scrollTo(0, 0));
  await button(task, "保存失败组").click();
  const failSave = dialog("保存为稳定用例");
  assert.equal(
    await failSave.locator("input[type=checkbox]:checked").count(),
    1,
  );
  await button(failSave, "确认保存").click();
  await failSave.waitFor({ state: "hidden" });
  const failedCase = await page.evaluate(async () =>
    (await window.qa.bootstrap()).state.automationCollections.at(-1),
  );
  assert.equal(failedCase.collection.groups.length, 1);
  assert.equal(
    failedCase.collection.groups[0].members[0].parameters.compress,
    true,
  );
  assert.deepEqual(failedCase.stable.versions, ["3.8.7"]);
  await button(task, "复跑失败组").click();
  await button(studio, "返回完整队列").waitFor();
  await button(actions, "预览整轮").click();
  await preview.waitFor();
  const retryRequest = await lastPreview();
  assert.equal(retryRequest.target.versionItems.length, 1);
  assert.equal(
    retryRequest.target.versionItems[0].projectPath,
    "/sample/B-next",
  );
  assert.equal(
    retryRequest.target.versionItems[0].replaceAgcServiceConfig,
    undefined,
  );
  assert.equal(
    retryRequest.target.versionItems[0].agcServiceConfigPath,
    undefined,
  );
  await button(studio, "返回配置").click();
  await button(studio, "返回完整队列").click();
  await button(rail, /2.*Creator 3.8.7/).waitFor();
  assert.equal((await read()).filter((e) => e.action === "start").length, 2);
  // A single direct installation can preview a stored revision without reading Builder.
  await button(studio, "新一轮测试").click();
  await button(dialog("开始新一轮测试？"), "开始新一轮").click();
  await button(studio, "更改环境").click();
  const environment = dialog("启动环境");
  await button(environment, "直接启动 Creator").click();
  await environment.getByLabel("Creator 安装路径").fill("/sample/Creator");
  await environment.getByLabel("Creator 版本").fill("3.8.7");
  await button(environment, "保存环境").click();
  await button(studio, "更换工程").click();
  await dialog("本轮目标").getByLabel("工程目录").fill("/sample/direct");
  await button(dialog("本轮目标"), "用于本轮").click();
  await button(studio, /管理稳定用例/).click();
  await button(
    stableLibrary
      .locator("tr")
      .filter({ has: page.getByText("A 版回归", { exact: true }) }),
    "用于本轮",
  ).click();
  await button(actions, "预览整轮").click();
  await preview.waitFor();
  const direct = await lastPreview();
  assert.equal(direct.target.launchMode, "direct");
  assert.equal(direct.target.projectPath, "/sample/direct");
  assert.equal(direct.collection.groups.length, 1);
  assert.equal(direct.collection.groups[0].targetItemId, undefined);
  await button(preview, "调整此组").click();
  await button(compress, "关").click();
  await button(studio, "恢复原用例").click();
  assert.equal(
    await button(compress, "开").getAttribute("aria-pressed"),
    "true",
  );
  await button(studio, "撤销恢复").click();
  assert.equal(
    await button(compress, "关").getAttribute("aria-pressed"),
    "true",
  );
  await button(actions, "完成并更新预览").click();
  await preview.waitFor();
  assert.equal(
    (await lastPreview()).collection.groups[0].members[0].parameters.compress,
    false,
  );
  await button(studio, "返回配置").click();
  await button(rail, "管理版本").click();
  await button(rail, "添加版本").click();
  await environment.getByLabel("Creator 安装路径").fill("/sample/CreatorB");
  await environment.getByLabel("Creator 版本").fill("3.8.8");
  await button(environment, "加入本轮构建").click();
  await openVersion(/2.*Creator 3.8.8/);
  await button(studio, "选择工程").click();
  await dialog("本轮目标").getByLabel("工程目录").fill("/sample/second");
  await button(dialog("本轮目标"), "用于此版本").click();
  await button(actions, "预览整轮").click();
  await preview.waitFor();
  const promoted = await lastPreview();
  assert.deepEqual(
    promoted.target.versionItems.map((v) => v.projectPath),
    ["/sample/direct", "/sample/second"],
  );
  assert.deepEqual(
    promoted.collection.groups.map((g) => g.members[0].parameters.compress),
    [false, true],
  );
  assert.equal((await read()).filter((e) => e.action === "prepare").length, 4);
  assert.equal((await read()).filter((e) => e.action === "start").length, 2);
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      passed: true,
      temp,
      checks:
        "Lost receipt recovery without duplicate creation, PinK materials, all-platform preview after reading just A, case preparation across chain navigation, stale result after editing B, selected-group preview, stable snapshot restore and revision pinning, cross-version adjustment, per-version build progress, evidence after reversed result order, and isolated failure replay",
    }),
  );
} catch (error) {
  const page = await app.firstWindow();
  await page.screenshot({ path: join(temp, "failure.png"), scale: "css" });
  console.error(temp);
  console.error((await page.locator("body").innerText()).slice(-3000));
  throw error;
} finally {
  await app.close();
}
