import { app, BrowserWindow, dialog, ipcMain, Menu, shell } from "electron";
import {
  join,
  dirname,
  resolve,
  relative,
  isAbsolute,
  basename,
  extname,
} from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { isDeepStrictEqual, promisify } from "node:util";
import { copyFile, mkdir, readFile, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { recordSchema, taskRefSchema } from "@qa/automation-contracts";
import {
  StateStore,
  serializeState,
  personalBackup,
  backupSchema,
  checkedState,
} from "./store.js";
import { SettingsStore } from "./settings.js";
import { settingsInputSchema } from "../shared/settings.js";
import { atomicWrite, json, readJson, Serial } from "./files.js";
import { recognizeProject } from "../shared/projectSelection.js";
import { launchTarget } from "./desktop/launch.js";
import { automationHandlers } from "./plugin-host/bridge.js";
import { PluginHost } from "./plugin-host/index.js";
import { workbenchRuntime } from "./plugin-host/runtime.js";
import { startWebHost } from "../development/hostService.js";
import { routeFileSchema } from "../shared/model.js";
const directory = dirname(fileURLToPath(import.meta.url));
const webDevelopment =
  !app.isPackaged && process.env.QA_WEB_DEV_SERVICE === "1";
const hiddenTest =
  !app.isPackaged &&
  !!process.env.QA_DATA_DIR &&
  !!process.env.QA_PLUGINS_DIR &&
  process.env.QA_HIDDEN_TEST === "1";
if (hiddenTest) app.dock?.hide();
const runtime = workbenchRuntime(
  app.getAppPath(),
  app.isPackaged ? process.resourcesPath : undefined,
);
app.setName("QA Workbench");
try {
  const requested = process.env.QA_DATA_DIR && resolve(process.env.QA_DATA_DIR);
  runtime.storage?.userData(requested || app.getPath("userData"));
  if (requested) app.setPath("userData", requested);
} catch (error) {
  dialog.showErrorBox("请检查工作台数据目录", String(error));
  app.quit();
  process.exit(1);
}
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}
let window: BrowserWindow;
let pickerOpen = false;
const openDialog = async (options: Electron.OpenDialogOptions) => {
  if (pickerOpen) throw new Error("已有系统选择窗口，请先完成选择");
  pickerOpen = true;
  try {
    if (webDevelopment) {
      if (process.platform === "darwin") app.focus({ steal: true });
      return await dialog.showOpenDialog(options);
    }
    return await dialog.showOpenDialog(window, options);
  } finally {
    pickerOpen = false;
  }
};
async function boot() {
  await app.whenReady();
  if (process.platform === "win32") Menu.setApplicationMenu(null);
  const store = new StateStore(app.getPath("userData"));
  const settings = new SettingsStore(
    store.root,
    {
      pluginsDirectory: process.env.QA_PLUGINS_DIR || runtime.pluginsDirectory,
      nodePath: process.env.QA_AUTOMATION_NODE || runtime.nodePath,
    },
    runtime.storage,
  );
  let preferences = settings.defaultValues(),
    settingsError = "";
  try {
    preferences = await settings.read();
  } catch (e) {
    settingsError = e instanceof Error ? e.message : String(e);
  }
  const createHost = async (selected = preferences) =>
    new PluginHost({
      ...selected,
      ...(await runtime.hostOptions(selected)),
      dataDirectory: join(store.root, "plugins"),
    });
  let host = await createHost();
  if (!settingsError) await host.load();
  const mutations = new Serial();
  const id = z.string().min(1).max(300);
  const revision = z.number().int().nonnegative();
  const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  function invoke(
    name: string,
    handler: (...args: unknown[]) => Promise<unknown>,
  ) {
    handlers.set(name, handler);
    ipcMain.handle("qa:" + name, async (event, ...args: unknown[]) => {
      if (
        event.sender !== window.webContents ||
        event.senderFrame !== window.webContents.mainFrame
      )
        return { ok: false, error: "无效调用来源" };
      try {
        return { ok: true, value: await handler(...args) };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    });
  }
  const saveDialog = async (name: string) =>
    (
      await dialog.showSaveDialog(window, {
        defaultPath: name,
        filters: [{ name: "JSON", extensions: ["json"] }],
      })
    ).filePath;
  const pickJson = async () =>
    (
      await openDialog({
        properties: ["openFile"],
        filters: [{ name: "JSON", extensions: ["json"] }],
      })
    ).filePaths[0];
  const inside = (path: string) => {
    const rel = relative(store.root, resolve(path));
    return !!rel && !rel.startsWith("..") && !isAbsolute(rel);
  };

  invoke("bootstrap", async () => ({
    state: await store.read(),
    dataPath: store.root,
  }));
  invoke("saveState", (value, expected) =>
    mutations.run(() => store.save(value, revision.parse(expected))),
  );
  invoke(
    "pickPath",
    async (kind) =>
      (
        await openDialog({
          properties:
            z.enum(["directory", "file", "editor"]).parse(kind) === "directory"
              ? ["openDirectory"]
              : ["openFile"],
        })
      ).filePaths[0] || null,
  );
  invoke("launchTarget", (value) => launchTarget(value));
  invoke("inspectBuildApp", async (value) => {
    const path = z.string().min(1).parse(value);
    if (!isAbsolute(path)) return { exists: false };
    const entry = await stat(path).catch(() => undefined);
    if (!entry) return { exists: false };
    if (
      process.platform === "darwin" &&
      entry.isDirectory() &&
      extname(path).toLowerCase() === ".app"
    ) {
      const result = await promisify(execFile)(
        "/usr/bin/plutil",
        [
          "-extract",
          "CFBundleShortVersionString",
          "raw",
          "-o",
          "-",
          join(path, "Contents", "Info.plist"),
        ],
        { timeout: 3000 },
      ).catch(() => undefined);
      return { exists: true, version: result?.stdout.trim() || undefined };
    }
    return { exists: entry.isFile() };
  });
  invoke("plugins", async () => {
    const catalog = host.catalog();
    return {
      ...catalog,
      errors: [...catalog.errors, ...(settingsError ? [settingsError] : [])],
    };
  });
  for (const [method, handler] of Object.entries(
    automationHandlers(() => host),
  )) {
    invoke(method, handler as (...args: unknown[]) => Promise<unknown>);
  }
  invoke("listTasks", async (source) => {
    const result = await host.list(
      z.literal("archive").optional().parse(source),
    );
    return {
      ...result,
      errors: [...result.errors, ...(settingsError ? [settingsError] : [])],
    };
  });
  invoke("readArtifact", (ref, artifact) =>
    host.artifact(taskRefSchema.parse(ref), id.parse(artifact)),
  );
  invoke("importRecord", (value) =>
    mutations.run(() => host.importRecord(value)),
  );
  const openDirectory = async (path: string) => {
    if (!(await stat(path)).isDirectory()) throw new Error("目录不存在");
    const error = await shell.openPath(path);
    if (error) throw new Error(error);
  };
  invoke("openTaskDirectory", (ref) =>
    openDirectory(host.runDirectory(taskRefSchema.parse(ref))),
  );
  let restartRequired = false;
  const environmentSettings = () => {
    if (settingsError) throw new Error(settingsError);
    return {
      ...preferences,
      ...(runtime.bundledEnvironment && { bundledEnvironment: runtime.bundledEnvironment }),
      ...(restartRequired && { restartRequired }),
    };
  };
  invoke("getSettings", async () => environmentSettings());
  invoke("useBundledEnvironment", (confirmation) =>
    mutations.run(async () => {
      const current = environmentSettings();
      const target = runtime.bundledEnvironment;
      if (!target) throw Error("此工作台未提供可核验的随包环境");
      if (restartRequired || !isDeepStrictEqual(confirmation, { confirmed: true, settings: current }))
        throw Error("请重新核对当前和随包路径后确认");
      try {
        await runtime.verifyEnvironment();
      } catch (error) {
        throw Error("随包环境核验失败，请恢复完整配套目录。" + String(error));
      }
      await host.changeSettings(
        () => settings.saveEnvironment(preferences, target),
        "restart",
        () => createHost({ ...preferences, ...target }),
      );
      restartRequired = true;
    }),
  );
  invoke("saveSettings", (value) =>
    mutations.run(async () => {
      if (restartRequired) throw Error("随包环境已保存，请先退出并重新打开工作台");
      const input = settingsInputSchema.parse(value);
      preferences = await host.changeSettings(
        () => settings.save(input),
        "reload",
        () => createHost(settings.effective({ ...preferences, ...input })),
      );
      settingsError = "";
      host = await createHost();
      await host.load();
      return preferences;
    }),
  );
  invoke("openSettingsDirectory", async (value) => {
    const kind = z.enum(["output", "plugins", "data"]).parse(value);
    const path =
      kind === "output"
        ? preferences.outputDirectory
        : kind === "plugins"
          ? preferences.pluginsDirectory
          : store.root;
    if (kind === "output") runtime.storage?.output(path);
    if (!runtime.storage || kind !== "plugins") await mkdir(path, { recursive: true });
    await openDirectory(path);
  });
  invoke("pickProject", async () => {
    const folder = (
      await openDialog({
        title: "选择测试项目目录",
        properties: ["openDirectory"],
      })
    ).filePaths[0];
    if (!folder) return null;
    const descriptors: Record<string, string> = {};
    for (const name of ["project.json", "package.json"]) {
      try {
        const path = join(folder, name);
        if ((await stat(path)).size <= 256 * 1024)
          descriptors[name] = await readFile(path, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          throw new Error("无法读取项目描述文件，请检查目录权限");
      }
    }
    return recognizeProject(
      basename(folder) || folder,
      folder,
      "absolute",
      descriptors,
    );
  });
  invoke("exportRoute", async (value) => {
    const route = routeFileSchema.parse({
      ...(value as object),
      kind: "qa-personal-route",
      schemaVersion: 1,
    });
    const path = await saveDialog("personal-route.json");
    if (!path) return null;
    await atomicWrite(path, json(route));
    return path;
  });
  invoke("importRoute", async () => {
    const path = await pickJson();
    if (!path) return null;
    const route = routeFileSchema.parse(await readJson(path));
    return {
      id: randomUUID(),
      name: route.name,
      items: route.items.map((item) => ({ ...item, id: randomUUID() })),
    };
  });
  const pickEvidence = async () => {
    const path = (
      await dialog.showOpenDialog(window, { properties: ["openFile"] })
    ).filePaths[0];
    if (!path) return null;
    if ((await stat(path)).size > 8 * 1024 * 1024)
      throw new Error("第一版单个证据文件最多 8 MB");
    const attachmentId = randomUUID();
    const destination = join(
      store.root,
      "attachments",
      attachmentId + extname(path),
    );
    runtime.storage?.userData(store.root);
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(path, destination);
    return { id: attachmentId, name: basename(path), path: destination };
  };
  invoke("pickEvidence", pickEvidence);
  invoke("addAttachment", async (runId, issueId, expected) =>
    mutations.run(async () => {
      const r = id.parse(runId),
        i = id.parse(issueId),
        rev = revision.parse(expected);
      const state = await store.read();
      if (state.revision !== rev) throw new Error("记录已更新，请重试");
      const issue = state.runs
        .find((run) => run.id === r)
        ?.issues.find((issue) => issue.id === i);
      if (!issue) throw new Error("问题记录不存在");
      const attachment = await pickEvidence();
      if (!attachment) return null;
      issue.attachments.push(attachment);
      return store.save(state, rev);
    }),
  );
  invoke("openAttachment", async (runId, issueId, attachmentId) => {
    const state = await store.read();
    const attachment = state.runs
      .find((r) => r.id === id.parse(runId))
      ?.issues.find((i) => i.id === id.parse(issueId))
      ?.attachments.find((a) => a.id === id.parse(attachmentId));
    if (!attachment?.path || !inside(attachment.path))
      throw new Error("证据文件缺失，请重新补充");
    // Reveal rather than execute potentially active files supplied as evidence.
    await stat(attachment.path);
    shell.showItemInFolder(attachment.path);
  });
  invoke("exportRun", async (runId) => {
    const run = (await store.read()).runs.find((r) => r.id === id.parse(runId));
    if (!run) throw new Error("测试记录不存在");
    const path = await saveDialog("manual-test-result.json");
    if (!path) return null;
    const portable = structuredClone(run);
    for (const issue of portable.issues)
      for (const a of issue.attachments) a.path = "";
    await atomicWrite(
      path,
      json({
        kind: "qa-manual-result",
        schemaVersion: 1,
        run: portable,
        note: "人工测试结果；附件仅列文件名，完整证据请使用个人备份。包含本轮对象与环境快照。",
      }),
    );
    return path;
  });
  invoke("exportBackup", async () => {
    const state = await store.read();
    const files: Record<string, string> = {};
    const portable = structuredClone(state);
    for (const run of portable.runs)
      for (const issue of run.issues)
        for (const a of issue.attachments) {
          if (a.path && inside(a.path))
            files[a.id] = (await readFile(a.path)).toString("base64");
          a.path = "";
        }
    const content = json(personalBackup(portable, files));
    if (Buffer.byteLength(content) > 32 * 1024 * 1024)
      throw new Error("备份超过第一版 32 MB 限制，请减少附件后再试");
    const path = await saveDialog("qa-personal-backup.json");
    if (!path) return null;
    await atomicWrite(path, content);
    return path;
  });
  invoke("restoreBackup", async (expected) =>
    mutations.run(async () => {
      const rev = revision.parse(expected),
        path = await pickJson();
      if (!path) return null;
      const input = backupSchema.parse(await readJson(path));
      const candidate = checkedState(input.state);
      const current = await store.read();
      if (current.revision !== rev) throw new Error("记录已更新，请重新恢复");
      const confirmation = await dialog.showMessageBox(window, {
        type: "question",
        message: "用备份替换本机记录？",
        detail: `备份包含 ${candidate.projects.length} 个项目、${candidate.runs.length} 次测试。当前记录会先保存为本机恢复前备份。环境路径需重新核对。`,
        buttons: ["取消", "备份当前并恢复"],
        defaultId: 0,
        cancelId: 0,
      });
      if (confirmation.response !== 1) return null;
      runtime.storage?.userData(store.root);
      const restoredFiles: { path: string; bytes: Buffer }[] = [];
      for (const run of candidate.runs)
        for (const issue of run.issues)
          for (const a of issue.attachments) {
            const content = input.files[a.id];
            a.path = "";
            if (content !== undefined) {
              const bytes = Buffer.from(content, "base64");
              if (bytes.length > 8 * 1024 * 1024)
                throw new Error("备份中的单个附件超过限制");
              a.path = join(
                store.root,
                "attachments",
                randomUUID() + extname(basename(a.name)),
              );
              restoredFiles.push({ path: a.path, bytes });
            }
          }
      serializeState({ ...candidate, revision: rev + 1 });
      await atomicWrite(
        join(store.root, "before-restore-" + Date.now() + ".json"),
        json(current),
      );
      for (const file of restoredFiles)
        await atomicWrite(file.path, file.bytes);
      return store.save(candidate, rev);
    }),
  );

  window = new BrowserWindow({
    width: 1320,
    height: 900,
    show: !webDevelopment && !hiddenTest,
    webPreferences: {
      backgroundThrottling: !hiddenTest,
      preload: join(directory, "../preload/index.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  if (process.platform === "win32") window.removeMenu();
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (e) => e.preventDefault());
  window.webContents.session.setPermissionRequestHandler((_c, _p, cb) =>
    cb(false),
  );
  let closing = false;
  let closePending = false;
  let cleanupWebHost: (() => Promise<void>) | undefined;
  const confirmDiscard = () =>
    dialog.showMessageBoxSync(window, {
      type: "question",
      message: "仍有未保存修改，确认退出？",
      buttons: ["返回保存", "放弃并退出"],
      defaultId: 0,
      cancelId: 0,
    }) === 1;
  window.on("close", (event) => {
    if (closing) return;
    event.preventDefault();
    if (closePending) return;
    closePending = true;
    void (async () => {
      // Ask the renderer's existing unload guards before shutting down any plugin.
      const canUnload: boolean = await window.webContents.executeJavaScript(
        'window.dispatchEvent(new Event("beforeunload", { cancelable: true }))',
      );
      if (!canUnload && !confirmDiscard()) return;
      await window.webContents.executeJavaScript(
        "document.documentElement.inert = true",
      );
      try {
        await host.shutdown();
        await cleanupWebHost?.();
        closing = true;
        // Unload was already approved; prevent a second prompt after plugins are closed.
        window.destroy();
      } finally {
        if (!closing && !window.isDestroyed())
          await window.webContents.executeJavaScript(
            "document.documentElement.inert = false",
          );
      }
    })()
      .catch((e) => dialog.showErrorBox("任务收尾失败", String(e)))
      .finally(() => {
        closePending = false;
      });
  });
  window.webContents.on("will-prevent-unload", (event) => {
    if (confirmDiscard()) event.preventDefault();
  });
  if (webDevelopment) {
    const infoPath = process.env.QA_WEB_BRIDGE_INFO;
    if (!infoPath || !isAbsolute(infoPath))
      throw new Error("缺少本机连接文件位置");
    cleanupWebHost = await startWebHost(
      infoPath,
      async (name, args) => {
        const handler = handlers.get(name);
        if (!handler) throw new Error("未开放该操作");
        return handler(...args);
      },
      async () => {
        window.close();
      },
    );
  } else if (
    !app.isPackaged &&
    process.env.QA_DEV_URL === "http://127.0.0.1:5187"
  )
    await window.loadURL(process.env.QA_DEV_URL);
  else await window.loadFile(join(directory, "../../dist/index.html"));
  app.on("second-instance", () => {
    if (hiddenTest) return;
    window.show();
    window.focus();
  });
  app.on("window-all-closed", () => app.quit());
}
void boot().catch((e) => {
  dialog.showErrorBox("QA 工作台启动失败", String(e));
  app.quit();
});
