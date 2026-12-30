// Assemble an internal resources directory only. No Electron launch, archive or signing.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { requireNodeVersion } from "../../plugins/pink-build/connectors/node-version.js";
import { stagePinkBuild } from "../../plugins/pink-build/scripts/stage-runtime.mjs";
import { pinEditorPair, stageCreatorInputs, stageTrialApplication, treeDigest } from "./stage-trial-resources.mjs";

const repo = resolve(import.meta.dirname, "../..");
const node = await realpath(process.execPath);
const bin = dirname(node);
const nodeRoot = basename(bin) === "bin" ? dirname(bin) : bin;
const npm = process.env.npm_execpath || join(nodeRoot, process.platform === "win32" ? "" : "lib", "node_modules/npm/bin/npm-cli.js");
const json = async file => JSON.parse(await readFile(file, "utf8"));
const write = (file, data) => writeFile(file, JSON.stringify(data, null, 2) + "\n");

async function copy(from, to, names) {
  await mkdir(to, { recursive: true });
  for (const name of names) await cp(join(from, name), join(to, name), { recursive: true });
}

function install(cwd, build = false) {
  const run = args => execFileSync(node, [npm, ...args], {
    cwd, stdio: "inherit", env: { ...process.env, npm_config_offline: "true" },
  });
  run(["ci", "--offline", "--ignore-scripts", "--no-audit", "--no-fund",
    ...(build ? [] : ["--omit=dev", "--no-bin-links"])]);
  if (build) run(["run", "build"]);
}

export async function assembleRuntime(source, resources, desktop) {
  requireNodeVersion();
  const workbench = join(source, "qa-workbench");
  const contract = join(source, "contracts/automation");
  const creator = join(source, "plugins/creator-build");
  const build = join(source, "plugins/pink-build");
  const editor = join(source, "plugins/pink-editor");
  const installed = join(resources, "plugins");
  const pkg = ["package.json", "package-lock.json"];
  const scripts = ["scripts/suite.mjs", "scripts/runtime-digest.mjs", "scripts/verify-runtime.mjs"];
  await copy(join(repo, "contracts/automation"), contract, [...pkg, "src", "tsconfig.json"]);
  await copy(join(repo, "qa-workbench"), workbench, [...pkg, "src", "index.html",
    "tsconfig.json", "tsconfig.node.json", "vite.config.ts", "scripts/build.mjs", ...scripts]);
  const creatorInfo = await stageCreatorInputs(join(repo, "plugins/creator-build"), creator);
  await copy(join(repo, "plugins/pink-build"), build, [...pkg, "qa-plugin.json", "tsconfig.json",
    "cli", "connectors", "executor", "plugin", "scripts/build.mjs",
    "builtin-cases/schema.json", "builtin-cases/presentation.json"]);
  const editorSource = join(repo, "plugins/pink-editor");
  const editorPkg = await json(join(editorSource, "package.json"));
  await copy(editorSource, editor, [...pkg, ...editorPkg.files]);
  const inputsSha256 = await treeDigest(source);

  install(contract, true);
  install(workbench, true);
  install(build, true);
  install(creator);
  await mkdir(installed);
  await rename(creator, join(installed, "creator-build"));
  const buildDest = join(installed, "pink-build");
  await copy(build, buildDest, ["qa-plugin.json"]);
  await stagePinkBuild(build, buildDest);
  const editorDest = join(installed, "pink-editor");
  await rename(editor, editorDest);
  await pinEditorPair(editorDest);
  const plugins = [];
  for (const id of ["creator-build", "pink-build", "pink-editor"]) {
    const dir = join(installed, id);
    const info = await json(join(dir, "qa-plugin.json"));
    if (info.id !== id) throw Error("插件目录与标识不符：" + id);
    const { version } = await json(join(dir, "package.json"));
    const details = desktop && id === "creator-build" ? {
      inputsSha256: creatorInfo.inputsSha256,
      dependencies: { "playwright-core": (await json(join(dir, "node_modules/playwright-core/package.json"))).version },
    } : {};
    plugins.push({ id, entry: info.entry, version, ...details, filesSha256: await treeDigest(dir) });
  }

  const runtime = join(resources, "runtime");
  const binary = process.platform === "win32" ? "node.exe" : "node";
  await mkdir(runtime);
  await cp(node, join(runtime, binary));
  await cp(join(nodeRoot, "LICENSE"), join(runtime, "LICENSE"));
  const app = join(resources, "app");
  const workbenchPkg = await json(join(workbench, "package.json"));
  await stageTrialApplication(workbench, app, "QA Workbench", {
    buildId: desktop?.buildId ?? randomUUID(), createdAt: new Date().toISOString(),
    ...(desktop && { deliveryKind: "integrated", executable: desktop.executable, signing: desktop.signing }),
    version: workbenchPkg.version, electronVersion: workbenchPkg.devDependencies.electron,
    platform: process.platform, arch: process.arch,
    source: { inputsSha256, ...(desktop && { baseCommit: desktop.baseCommit }) },
    contractVersion: (await json(join(contract, "package.json"))).version,
    contractDistSha256: await treeDigest(join(contract, "dist")),
    bundledPlugins: plugins,
    bundledNode: { executable: (desktop ? "resources/runtime/" : "runtime/") + binary, version: process.version,
      sha256: createHash("sha256").update(await readFile(node)).digest("hex") },
  });
  await copy(workbench, app, scripts);
  const info = join(app, "build-info.json");
  const applicationSha256 = { "package.json": createHash("sha256").update(await readFile(join(app, "package.json"))).digest("hex") };
  for (const name of ["scripts", "dist", "dist-electron", "node_modules"])
    applicationSha256[name] = await treeDigest(join(app, name));
  const result = { ...await json(info), applicationSha256 };
  await write(info, result);
  execFileSync(join(runtime, binary), [join(app, "scripts/verify-runtime.mjs")], { stdio: "inherit" });
  return result;
}

if (import.meta.main) {
  if (process.argv.length !== 3 || !isAbsolute(process.argv[2]))
    throw Error("请指定源码树外尚不存在的运行根目录绝对路径");
  const dest = resolve(process.argv[2]);
  const parent = await realpath(dirname(dest));
  const outside = relative(repo, parent);
  if (!(outside === ".." || outside.startsWith(".." + sep) || isAbsolute(outside)))
    throw Error("运行根目录必须在源码树外");
  const scratch = await mkdtemp(join(parent, ".qa-runtime-"));
  try {
    const resources = join(scratch, "resources");
    await mkdir(resources);
    await assembleRuntime(join(scratch, "source"), resources);
    // Reserve the requested path without replacing an existing directory.
    await mkdir(dest);
    for (const name of ["app", "plugins", "runtime"])
      await rename(join(resources, name), join(dest, name));
    console.log(dest);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
