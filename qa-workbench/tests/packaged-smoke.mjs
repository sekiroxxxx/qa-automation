import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { treeDigest } from "../scripts/stage-trial-resources.mjs";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    "expect-creator": { type: "boolean" },
    "expect-empty": { type: "boolean" },
    launch: { type: "boolean" },
  },
});
const [archive] = positionals;
if (
  !archive ||
  positionals.length !== 1 ||
  (values["expect-creator"] && values["expect-empty"])
)
  throw new Error(
    "用法：npm run test:packaged -- <体验包.zip> [--expect-creator | --expect-empty] [--launch]",
  );
const { platform, arch } = process;
if (platform !== "win32" && platform !== "darwin")
  throw new Error("请在对应平台验证体验包。");

const root = await mkdtemp(join(tmpdir(), "qa-workbench-release-"));
try {
  const zip = resolve(archive);
  const sha256 = createHash("sha256")
    .update(await readFile(zip))
    .digest("hex");
  const recorded = await readFile(zip + ".sha256", "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (recorded !== undefined)
    assert.equal(recorded.trim().split(/\s+/)[0], sha256);
  if (platform === "darwin") {
    execFileSync("/usr/bin/ditto", ["-x", "-k", zip, root]);
  } else {
    execFileSync("tar.exe", ["-xf", zip, "-C", root]);
  }
  const entries = await readdir(root, { withFileTypes: true });
  assert.equal(entries.length, 1, "体验包应包含一个交付目录");
  assert.ok(entries[0].isDirectory());
  const directory = join(root, entries[0].name);
  const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
  const build = await readJson(join(directory, "build-info.json"));
  assert.equal(build.platform, platform);
  assert.equal(build.arch, arch);
  // The delivery identifies the full release, including its prerelease tag.
  // Electron Packager writes the numeric appVersion into the runtime package.
  const appVersion = build.version.split(/[-+]/)[0];
  assert.match(appVersion, /^\d+\.\d+\.\d+$/);
  assert.ok(
    entries[0].name.startsWith(
      `QA-Workbench-${build.version}-${platform}-${arch}-`,
    ),
  );
  assert.ok(entries[0].name.endsWith("-" + build.buildId));
  const bundle = join(directory, "QA Workbench.app");
  const resources =
    platform === "darwin"
      ? join(bundle, "Contents", "Resources")
      : join(directory, "resources");
  const executable =
    platform === "darwin"
      ? "QA Workbench.app/Contents/MacOS/QA-Workbench"
      : "QA-Workbench.exe";
  assert.equal(build.executable, executable);
  const executablePath = join(directory, executable);
  await access(executablePath);
  const app = join(resources, "app");
  assert.deepEqual(await readJson(join(app, "build-info.json")), build);
  const pkg = await readJson(join(app, "package.json"));
  assert.equal(pkg.version, appVersion);
  assert.equal(pkg.main, "dist-electron/main/index.js");
  await access(join(app, pkg.main));
  await access(join(app, "dist-electron/preload/index.cjs"));
  await access(join(app, "dist/index.html"));
  await access(join(directory, "使用说明.md"));
  const plugins = join(resources, "plugins");
  const bundled = build.bundledPlugins ?? [];
  const creator = bundled.length > 0;
  if (values["expect-creator"] || values["expect-empty"])
    assert.equal(creator, !!values["expect-creator"], "交付包类型不符");
  const expected = creator ? ["creator-build"] : [];
  assert.deepEqual(
    bundled.map((p) => p.id),
    expected,
  );
  assert.deepEqual(await readdir(plugins), expected);
  const contract = join(resources, "app/node_modules/@qa/automation-contracts");
  if (build.contractDistSha256 || creator) {
    assert.equal(
      await treeDigest(join(contract, "dist")),
      build.contractDistSha256,
    );
    await access(join(contract, "dist/coordination.js"));
  }
  if (creator) {
    assert.equal(platform, "darwin");
    assert.equal(arch, "arm64");
    const [info] = bundled;
    const root = join(plugins, info.id);
    assert.ok(typeof info.version === "string" && info.version.length > 0);
    assert.equal(info.entry, "plugin/index.mjs");
    assert.deepEqual(await readJson(join(root, "qa-plugin.json")), {
      id: info.id,
      entry: info.entry,
    });
    assert.equal(
      (await readJson(join(root, "package.json"))).version,
      info.version,
    );
    await access(join(root, info.entry));
    const lock = await readJson(join(root, "package-lock.json"));
    const pw = await readJson(
      join(root, "node_modules/playwright-core/package.json"),
    );
    assert.equal(
      pw.version,
      lock.packages["node_modules/playwright-core"].version,
    );
    assert.equal(pw.version, info.dependencies["playwright-core"]);
    assert.equal(await treeDigest(root, true), info.inputsSha256);
    assert.equal(await treeDigest(root), info.filesSha256);
    for (const file of [
      "executor/index.mjs",
      "connectors/launcher/index.mjs",
      "connectors/launcher/dashboard-ownership.mjs",
      "connectors/launcher/observed-controls.mjs",
    ])
      await access(join(root, file));
  }
  assert.equal(
    (await readJson(join(contract, "package.json"))).version,
    build.contractVersion,
  );
  if (platform === "darwin") {
    execFileSync("/usr/bin/codesign", [
      "--verify",
      "--deep",
      "--strict",
      bundle,
    ]);
    const info = join(bundle, "Contents", "Info.plist");
    const plist = (key) =>
      execFileSync(
        "/usr/bin/plutil",
        ["-extract", key, "raw", "-o", "-", info],
        { encoding: "utf8" },
      ).trim();
    assert.equal(plist("CFBundleIdentifier"), "com.pinktest.qa-workbench");
    assert.equal(plist("CFBundleExecutable"), "QA-Workbench");
    assert.equal(plist("CFBundleShortVersionString"), appVersion);
    assert.equal(plist("QAWorkbenchBuildId"), build.buildId);
  }

  let launches;
  if (values.launch) {
    const { checkPackagedLaunch } = await import("./packaged-launch.mjs");
    launches = await checkPackagedLaunch({
      root,
      executablePath,
      resources,
      creator: bundled[0],
    });
  }
  console.log(
    JSON.stringify({
      buildId: build.buildId,
      sha256,
      checksum: recorded === undefined ? "not-provided" : "matched",
      bundledPlugins: bundled,
      contractDistSha256: build.contractDistSha256,
      platform,
      arch,
      signing: build.signing,
      signatureCheck: platform === "darwin" ? "verified" : "not-run",
      packageCheck: "passed",
      launch: launches ? "passed" : "not-run",
      pluginSource: !launches ? "not-run" : creator ? "verified" : "empty",
      launches,
      business: "not-run",
    }),
  );
} finally {
  await rm(root, { recursive: true, force: true });
}
