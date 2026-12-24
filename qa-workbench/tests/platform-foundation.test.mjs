import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
  canonicalAppPath,
  fileUrlToPathKey,
  isAbsolutePath,
  pathsSeparate,
  sameFileUrl,
  sameInstallation,
  samePath,
  sortRelativePaths,
  toPosixRelativePath,
} from "../dist-electron/shared/platformPaths.js";
import {
  publishImmutable,
  readJson,
  safeRemove,
} from "../dist-electron/main/files.js";
import { pluginSource } from "../dist-electron/main/plugin-host/source.js";
import {
  validateAutomaticPlan,
  discoveredScope,
} from "../dist-electron/main/plugin-host/automatic-accounting.js";
import { SettingsStore } from "../dist-electron/main/settings.js";
import { PluginHost } from "../dist-electron/main/plugin-host/index.js";
import { treeDigest } from "../scripts/stage-trial-resources.mjs";

const normalizeNewlines = (text) => text.replace(/\r\n/g, "\n");
const workbenchRoot = resolve(import.meta.dirname, "..");

test("workbench platformPaths mirror and dist-electron output match repo source of truth", async () => {
  const sourcePath = resolve(workbenchRoot, "../shared/platform/paths.mjs");
  const mirrorPath = resolve(workbenchRoot, "src/shared/platformPaths.js");
  const builtPath = resolve(
    workbenchRoot,
    "dist-electron/shared/platformPaths.js",
  );
  const header = [
    "// GENERATED FROM shared/platform/paths.mjs — DO NOT EDIT DIRECTLY.",
    "// Run: node scripts/sync-platform-shared.mjs",
    "",
  ].join("\n");
  const source = normalizeNewlines(await readFile(sourcePath, "utf8"));
  const mirror = normalizeNewlines(await readFile(mirrorPath, "utf8"));
  const built = normalizeNewlines(await readFile(builtPath, "utf8"));
  assert.equal(mirror, header + source);
  assert.equal(built, mirror);
});

test("dist-electron platformPaths handles Windows and macOS adversarial inputs", () => {
  assert.equal(isAbsolutePath("/foo", "win32"), false);
  assert.equal(isAbsolutePath("\\foo", "win32"), false);
  assert.equal(isAbsolutePath("D:\\Games\\Demo", "win32"), true);
  assert.equal(samePath("C:/Foo/Bar/", "c:\\foo\\bar", "win32"), true);
  assert.equal(samePath("\\\\?\\D:\\Demo\\", "d:/demo", "win32"), true);
  assert.equal(pathsSeparate("C:\\", "C:\\foo", "win32"), false);
  assert.equal(pathsSeparate("C:\\a", "C:\\ab", "win32"), true);
  assert.equal(
    sameInstallation("C:\\Cocos\\CocosCreator.exe", "c:/cocos/", "win32"),
    true,
  );
  assert.equal(
    canonicalAppPath(
      "/Applications/Creator.app/Contents/MacOS/Creator",
      "darwin",
    ),
    "/Applications/Creator.app",
  );
  assert.equal(
    sameFileUrl(
      "file:///C:/Demo/sub.html",
      "file:///c:/demo/sub.html",
      "win32",
    ),
    true,
  );
  assert.equal(
    fileUrlToPathKey("file:///C:/foo/100%/a.json", "win32"),
    "c:\\foo\\100%\\a.json",
  );
  assert.equal(
    sameFileUrl(
      "file:///fixture/sub.html",
      "file:///fixture/sub.html?x=1#y",
      "win32",
    ),
    true,
  );
  assert.equal(
    sameFileUrl(
      "file:///C:/fixture/sub.html",
      "file:///fixture/sub.html",
      "win32",
    ),
    false,
  );
  const mixed = ["a\\b.js", "a2\\c.js", "a/a.js"];
  assert.deepEqual(sortRelativePaths(mixed).map(toPosixRelativePath), [
    "a/a.js",
    "a/b.js",
    "a2/c.js",
  ]);
});

test("workbench files.ts strips UTF-8 BOM, enforces immutable publish, and removes safely", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "qa-files-")));
  t.after(() => rm(root, { recursive: true, force: true }));

  const bom = join(root, "bom.json");
  await writeFile(bom, '\uFEFF{"ok":true}\n', "utf8");
  assert.deepEqual(await readJson(bom), { ok: true });

  const decision = join(root, "decision.json");
  await publishImmutable(decision, '{"id":"one"}\n');
  await assert.rejects(
    publishImmutable(decision, '{"id":"two"}\n'),
    (error) => error.code === "EEXIST",
  );
  assert.deepEqual(await readJson(decision), { id: "one" });

  await safeRemove(decision);
  await assert.rejects(readJson(decision), (error) => error.code === "ENOENT");
});

test("pluginSource bundled check is case-insensitive on Windows and treeDigest hashes deterministically", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "qa-source-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bundledDir = join(root, "bundled-plugins");
  const pluginDir = join(bundledDir, "demo-plugin");
  await mkdir(join(pluginDir, "plugin", "a"), { recursive: true });
  await mkdir(join(pluginDir, "plugin", "a2"), { recursive: true });
  await writeFile(
    join(pluginDir, "qa-plugin.json"),
    JSON.stringify({ id: "demo-plugin", entry: "plugin/index.mjs" }),
  );
  const entry = join(pluginDir, "plugin", "index.mjs");
  await writeFile(entry, "export function createPlugin() {}\n");
  await writeFile(
    join(pluginDir, "plugin", "a", "b.js"),
    "export const b = 1;\n",
  );
  await writeFile(
    join(pluginDir, "plugin", "a2", "c.js"),
    "export const c = 2;\n",
  );

  const queryBundled =
    process.platform === "win32" ? bundledDir.toUpperCase() : bundledDir;
  const info = await pluginSource(pluginDir, entry, queryBundled);
  assert.equal(info.bundled, true);
  assert.match(info.codeDigest, /^[a-f0-9]{64}$/);
  assert.match(await treeDigest(pluginDir), /^[a-f0-9]{64}$/);
});

test("all workbench tests and scripts .mjs files pass node --check syntax validation", async () => {
  for (const dir of ["tests", "scripts"]) {
    const folder = resolve(workbenchRoot, dir);
    const files = (await readdir(folder)).filter((name) =>
      name.endsWith(".mjs"),
    );
    assert.ok(files.length > 0, `expected .mjs files in ${dir}`);
    for (const file of files) {
      execFileSync(process.execPath, ["--check", join(folder, file)], {
        stdio: "pipe",
      });
    }
  }
});

test("automatic-accounting normalizes Windows paths and rejects duplicate trailing-slash destinations", () => {
  const descriptor = { itemsKey: "versionItems", itemIdKey: "versionItemId" };
  const request = {
    requestId: "req-1",
    chainId: "build",
    title: "win-auto",
    collection: {
      id: "c1",
      pluginId: "creator-build",
      chainId: "build",
      cases: [],
    },
    target: {
      buildMode: "automatic",
      projectRoot: "D:\\Projects",
      versionItems: [
        { versionItemId: "v1", projectPath: "D:/Projects/Existing/" },
      ],
    },
  };
  const preview = {
    id: "p1",
    pluginId: "creator-build",
    chainId: "build",
    requestId: "req-1",
    canStart: true,
    selectedCount: 1,
    resolvedCount: null,
    plannedSubmissions: null,
    items: [],
    automaticPlan: {
      platformScope: "all",
      groupingRevision: 1,
      targets: [
        {
          targetItemId: "v1",
          project: {
            source: "existing",
            projectPath: "d:\\projects\\existing",
          },
        },
      ],
    },
  };
  assert.doesNotThrow(() =>
    validateAutomaticPlan(request, preview, descriptor),
  );

  const issues = [];
  discoveredScope(
    {
      id: "t1",
      requestId: "req-1",
      pluginId: "creator-build",
      chainId: "build",
      lifecycle: "finished",
      outcome: "passed",
      items: [],
      groups: [],
      discoveries: [{ targetItemId: "v1", status: "complete", platforms: [] }],
      actualTarget: {
        versionItems: [
          { versionItemId: "v1", projectPath: "d:\\projects\\existing" },
        ],
      },
    },
    {
      automaticPlan: preview.automaticPlan,
      caseTargets: descriptor,
      target: request.target,
      groups: [],
      items: [],
    },
    issues,
    true,
  );
  assert.equal(
    issues.some((msg) => msg.includes("实际工程路径与预览不一致")),
    false,
  );

  assert.throws(
    () =>
      validateAutomaticPlan(
        {
          ...request,
          target: {
            buildMode: "automatic",
            projectRoot: "D:\\Projects",
            versionItems: [{ versionItemId: "v1" }, { versionItemId: "v2" }],
          },
        },
        {
          ...preview,
          selectedCount: 2,
          automaticPlan: {
            platformScope: "all",
            groupingRevision: 1,
            targets: [
              {
                targetItemId: "v1",
                project: {
                  source: "template",
                  template: "hello-world",
                  expectedProjectPath: "D:\\Projects\\App\\",
                },
              },
              {
                targetItemId: "v2",
                project: {
                  source: "template",
                  template: "hello-world",
                  expectedProjectPath: "d:/projects/app",
                },
              },
            ],
          },
        },
        descriptor,
      ),
    /路径重复/,
  );
});

test("SettingsStore resolves stored paths and PluginHost.list deduplicates Windows casing", async (t) => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "qa-win-settings-")),
  );
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const pluginsDir = join(root, "plugins");
  const outDir = join(root, "out");
  await mkdir(dataDir, { recursive: true });
  await mkdir(pluginsDir, { recursive: true });
  await mkdir(outDir, { recursive: true });

  const store = new SettingsStore(dataDir, {
    pluginsDirectory: pluginsDir,
    nodePath: "",
  });
  await writeFile(
    store.file,
    JSON.stringify({
      pluginsDirectory: pluginsDir,
      outputDirectory: outDir.replace(/\\/g, "/"),
      outputDirectories: [
        process.platform === "win32" ? outDir.toUpperCase() : outDir,
      ],
    }),
  );
  const settings = await store.read();
  assert.equal(settings.outputDirectory, resolve(outDir));
  assert.equal(
    settings.outputDirectories.filter((dir) => samePath(dir, outDir)).length,
    1,
  );

  if (process.platform === "win32") {
    await assert.rejects(
      store.save({
        pluginsDirectory: pluginsDir,
        outputDirectory: "/drive-relative-out",
        nodePath: "",
      }),
      /完整/,
    );
  }

  const host = new PluginHost({
    pluginsDirectory: pluginsDir,
    dataDirectory: dataDir,
    outputDirectory: outDir,
    outputDirectories: [
      process.platform === "win32" ? outDir.toUpperCase() : outDir,
    ],
    nodePath: process.execPath,
  });
  await host.load();
  const listed = await host.list("archive");
  assert.deepEqual(listed.errors, []);
});
