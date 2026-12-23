// Load the actual archived hosts and plugins in isolated data directories.
// No Electron launch, product connection or build. Use trusted Mac bundles only.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { treeDigest } from "../scripts/stage-trial-resources.mjs";
import { caseTargetFixture } from "../../contracts/automation/tests/fixtures/case-targets.mjs";
import { PluginHost } from "../dist-electron/main/plugin-host/index.js";

const archives = process.argv.slice(2);
assert.ok(
  archives.length === 2 || archives.length === 3,
  "依次提供旧版、带验证清单的版本和可选的当前版 macOS 配套 ZIP",
);
const root = await realpath(await mkdtemp(join(tmpdir(), "qa-upgrade-")));
const read = async (path) => JSON.parse(await readFile(path, "utf8"));

async function unpack(archive) {
  const dir = await mkdtemp(join(root, "release-"));
  execFileSync("/usr/bin/ditto", ["-x", "-k", resolve(archive), dir]);
  const entries = await readdir(dir);
  assert.equal(entries.length, 1);
  const folder = join(dir, entries[0]);
  const info = await read(join(folder, "build-info.json"));
  const resources = join(folder, "QA Workbench.app/Contents/Resources");
  const app = join(resources, "app");
  assert.deepEqual(await read(join(app, "build-info.json")), info);
  const plugins = join(resources, "plugins");
  const creator = info.bundledPlugins.find((p) => p.id === "creator-build");
  assert.equal(
    await treeDigest(join(plugins, creator.id)),
    creator.filesSha256,
  );
  assert.equal(
    await treeDigest(join(app, "node_modules/@qa/automation-contracts/dist")),
    info.contractDistSha256,
  );
  const { PluginHost: Host } = await import(
    pathToFileURL(join(app, "dist-electron/main/plugin-host/index.js"))
  );
  return { Host, name: info.buildId, creator, plugins };
}

try {
  const packages = await Promise.all(archives.map(unpack));
  const [legacy, verified, candidate] = packages;
  assert.notEqual(
    legacy.creator.filesSha256,
    verified.creator.filesSha256,
    "同一执行器的目录副本不能证明跨代兼容",
  );
  const current = candidate ?? {
    Host: PluginHost,
    name: "current",
    plugins: undefined,
  };

  const fingerprints = new Set();
  for (const host of [legacy, verified, current]) {
    for (const pkg of packages) {
      const dir = await mkdtemp(join(root, "profile-"));
      const reader = new host.Host({
        pluginsDirectory: pkg.plugins,
        bundledDirectory: host.plugins,
        dataDirectory: join(dir, "data"),
        outputDirectory: join(dir, "out"),
        nodePath: process.execPath,
      });
      try {
        const { plugins, errors, sources } = await reader.load();
        const build = plugins
          .find((p) => p.id === "creator-build")
          ?.chains.find((c) => c.id === "build");
        if (host === current && pkg === legacy) {
          assert.equal(build, undefined);
          assert.match(errors.join(" "), /缺少构建验证清单能力/);
          const { record } = caseTargetFixture();
          const pluginId = "creator-build";
          record.plugin.id =
            record.task.pluginId =
            record.request.collection.pluginId =
            record.preview.pluginId =
              pluginId;
          const ref = { pluginId, taskId: record.task.id };
          await reader.importRecord(record);
          const detail = await reader.detail(ref);
          assert.equal(detail.task.id, ref.taskId);
          assert.equal(detail.host.canControl, false);
          assert.equal(detail.host.source, "import");
          await assert.rejects(reader.stop(ref));
          await assert.rejects(reader.preview(pluginId, record.request));
        } else {
          assert.deepEqual(errors, []);
          assert.ok(build?.supportsPrepareCases);
          assert.equal(
            !!build.supportsGroupVerification,
            host !== legacy && pkg !== legacy,
          );
          if (host === current) {
            const source = sources["creator-build"];
            assert.equal(
              source.entry,
              join(pkg.plugins, "creator-build", pkg.creator.entry),
            );
            assert.equal(source.bundled, host === pkg);
            assert.match(source.codeDigest, /^[a-f0-9]{64}$/);
            fingerprints.add(source.codeDigest);
          }
        }
        console.log(
          host.name,
          pkg.name,
          pkg.creator.version,
          build
            ? build.supportsGroupVerification
              ? "verification"
              : "legacy-only"
            : "read-only",
        );
      } finally {
        await reader.shutdown();
      }
    }
  }

  assert.equal(fingerprints.size, packages.length - 1);
} finally {
  await rm(root, { recursive: true, force: true });
}
