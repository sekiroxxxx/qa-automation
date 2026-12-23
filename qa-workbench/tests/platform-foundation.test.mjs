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
