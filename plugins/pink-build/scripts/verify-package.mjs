import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { requireNodeVersion } from "../connectors/node-version.js";

requireNodeVersion();

const exec = promisify(execFile);
const json = async (path) => JSON.parse(await readFile(path, "utf8"));

// Only installation metadata and a project manifest are needed for offline preview.
async function createTarget(dir) {
  const projectPath = join(dir, "测试工程");
  await mkdir(projectPath);
  await writeFile(join(projectPath, "package.json"), '{"pink":{"version":"fixture"}}');
  const mac = process.platform === "darwin";
  const executable = join(dir, mac ? "PinK.app" : "PinK.exe");
  const resources = mac ? join(executable, "Contents", "Resources") : join(dir, "resources");
  await mkdir(join(resources, "app"), { recursive: true });
  await writeFile(join(resources, "app/product.json"), '{"pinkVersion":"1.2.3"}');
  if (mac) {
    const contents = join(executable, "Contents");
    await mkdir(join(contents, "MacOS"));
    await writeFile(join(contents, "MacOS/PinK"), "offline only", { mode: 0o700 });
    await writeFile(
      join(contents, "Info.plist"),
      '<plist version="1.0"><dict><key>CFBundleExecutable</key><string>PinK</string></dict></plist>',
    );
  } else await writeFile(executable, "offline only");
  return { executable, projectPath, version: "1.2.3" };
}

export async function verifyPackage(root) {
  const manifest = await json(join(root, "qa-plugin.json"));
  assert.equal(manifest.runtime.platform, process.platform);
  assert.equal(manifest.runtime.arch, process.arch);
  const node = join(root, "runtime", process.platform === "win32" ? "node.exe" : "node");
  const cli = join(root, "dist/cli/index.js");
  for (const file of [
    manifest.entry,
    "runtime/LICENSE",
    "connectors/scenarios/usage.mjs",
    "dist/connectors/index.js",
    "node_modules/@qa/automation-contracts/dist/index.js",
    "node_modules/playwright-core/package.json",
    "node_modules/zod/package.json",
  ])
    await access(join(root, file));

  // Both guides ship offline. A link into the source checkout can work locally but fail on handoff.
  for (const file of ["README.md", "connectors/README.md"]) {
    const guide = join(root, file);
    const text = await readFile(guide, "utf8");
    for (const [, link] of text.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)) {
      const target = resolve(dirname(guide), link);
      const path = relative(root, target);
      assert.ok(!isAbsolute(path) && !path.startsWith(".."), `${file} 引用了包外路径 ${link}`);
      await access(target);
    }
  }

  const cwd = await mkdtemp(join(tmpdir(), "PinK QA "));
  try {
    const target = await createTarget(cwd);
    const input = join(cwd, "request.json");
    const describe = await exec(node, [cli, "describe"], { cwd });
    const chain = JSON.parse(describe.stdout).chains.find((item) => item.id === "build");
    for (const [name, mode, fields] of [
      ["configuration.json", "configuration", { debug: false }],
      ["web-desktop-build.json", "build", { debug: false, md5Cache: true }],
    ]) {
      const request = await json(join(root, "examples", name));
      assert.equal(request.collection.revision, chain.revision, name);
      assert.equal(request.target.mode, mode, name);
      Object.assign(request.target, target);
      await writeFile(input, JSON.stringify(request));
      const { stdout } = await exec(node, [cli, "preview", input, cwd], { cwd });
      const plan = JSON.parse(stdout);
      assert.ok(plan.canStart && plan.items.every((item) => item.status === "ready"), name);
      assert.equal(plan.plannedSubmissions, mode === "build" ? 1 : 0, name);
      assert.equal(plan.expectedItems.length, Object.keys(fields).length, name);
      const checks = ["readback"];
      if (mode === "build") {
        assert.equal(plan.groups.length, 1, name);
        checks.push("task-submission", "task-terminal", "native-build", "success-card");
      }
      for (const item of plan.expectedItems) {
        assert.equal(item.platformId, "web-desktop", name);
        const required = item.verification.checks.filter((c) => c.required).map((c) => c.id);
        assert.equal(required.includes("restore"), mode === "configuration", name);
        for (const id of checks) assert.ok(required.includes(id), `${name} 缺少检查 ${id}`);
      }
      const native = await json(join(cwd, "pink-build", plan.id, "preview.json"));
      assert.equal(native.runtimeVerified, false);
      assert.equal(native.buildSubmitted, false);
      assert.equal(native.steps.cases.length, 1, name);
      assert.equal(
        native.steps.cases[0].finally.some((step) => step.op === "restore"),
        mode === "configuration",
        name,
      );
      const steps = native.steps.cases.flatMap((entry) => entry.steps);
      for (const [key, value] of Object.entries(fields))
        assert.equal(steps.find((s) => s.op === "set" && s.field === key)?.value, value, name);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const root = resolve(process.argv[2] || join(import.meta.dirname, "../release/pink-build"));
  await verifyPackage(root);
  console.log(`独立包离线核对通过：${root}`);
}
