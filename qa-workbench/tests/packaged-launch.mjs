import assert from "node:assert/strict";
import {
  access,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  writeFile,
} from "node:fs/promises";
import { join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { _electron } from "playwright-core";
import { workbenchEnvironment } from "./automation-navigation.mjs";

const pathKey = (value) =>
  process.platform === "win32" ? value.toLowerCase() : value;

async function assertSamePath(actual, expected) {
  assert.equal(
    pathKey(await realpath(actual)),
    pathKey(await realpath(expected)),
  );
}

async function checkCreatorSource(app, catalog, directory, creator) {
  assert.deepEqual(
    catalog.plugins
      .filter((p) => p.id === creator.id)
      .map((p) => [p.id, p.version]),
    [[creator.id, creator.version]],
  );
  const build = catalog.plugins
    .find((p) => p.id === creator.id)
    .chains.find((c) => c.id === "build");
  assert.ok(
    build?.supportsPrepareCases &&
      build.supportsAutomaticBuild &&
      build.supportsResolveStart,
  );
  assert.ok(
    build.setupActions.some((action) => action.id === "queryLifecycle"),
  );

  // The previous directory has the same ID and version. Check the modules
  // actually loaded by this process before changing any settings.
  const loaded = await app.evaluate(() =>
    Object.keys(
      process.getBuiltinModule("node:module").createRequire(process.execPath)
        .cache,
    ),
  );
  const root = await realpath(join(directory, creator.id));
  await access(join(root, "shared", "platform-paths.mjs"));
  const source = catalog.sources?.[creator.id];
  if (source) {
    assert.equal(pathKey(source.entry), pathKey(join(root, creator.entry)));
    assert.match(source.codeDigest, /^[a-f0-9]{64}$/);
  }
  function loadedModule(...parts) {
    const path = join(...parts);
    const suffix = pathKey(sep + path);
    const matches = loaded.filter((file) => pathKey(file).endsWith(suffix));
    assert.deepEqual(matches.map(pathKey), [pathKey(join(root, path))]);
    return matches[0];
  }
  return {
    executor: loadedModule(
      "executor",
      "core",
      "evidence",
      "builder-diagnostics.js",
    ),
    playwright: loadedModule("node_modules", "playwright-core", "index.js"),
    version: creator.version,
    source,
  };
}

export async function checkPackagedLaunch({
  root,
  executablePath,
  resources,
  creator,
  bundled = creator ? [creator] : [],
  bundledNode,
}) {
  const bundledDir = join(resources, "plugins");
  const launches = [];
  async function check(profile, directory, scenario) {
    const env = workbenchEnvironment(profile);
    // A packaged host must load its own page even with development flags set.
    env.QA_DEV_URL = "http://127.0.0.1:5187";
    env.QA_WEB_DEV_SERVICE = "1";
    const app = await _electron.launch({
      executablePath,
      args: [],
      cwd: profile,
      env,
    });
    try {
      const page = await app.firstWindow();
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      if (creator)
        await page
          .getByRole("button", { name: "通过 Dashboard", exact: true })
          .waitFor();
      else await page.getByRole("button", { name: "选择执行器目录" }).waitFor();
      const runtime = await app.evaluate(({ app }) => ({
        packaged: app.isPackaged,
        executable: process.execPath,
        appPath: app.getAppPath(),
        resources: process.resourcesPath,
      }));
      assert.equal(runtime.packaged, true);
      await assertSamePath(runtime.executable, executablePath);
      await assertSamePath(runtime.resources, resources);
      await assertSamePath(runtime.appPath, join(resources, "app"));
      await assertSamePath(
        fileURLToPath(page.url()),
        join(runtime.appPath, "dist/index.html"),
      );
      const packagedModulePath = join(
        runtime.appPath,
        "dist-electron/shared/platformPaths.js",
      );
      await access(packagedModulePath);
      const packagedPlatform = await import(
        pathToFileURL(packagedModulePath).href
      );
      assert.equal(
        packagedPlatform.samePath("C:/Foo/Bar/", "c:\\foo\\bar", "win32"),
        true,
      );
      assert.equal(
        packagedPlatform.pathsSeparate("C:\\", "C:\\foo", "win32"),
        false,
      );
      assert.equal(
        packagedPlatform.sameInstallation(
          "C:\\Cocos\\CocosCreator.exe",
          "c:/cocos/",
          "win32",
        ),
        true,
      );
      const { settings, catalog } = await page.evaluate(async () => ({
        settings: await window.qa.getSettings(),
        catalog: await window.qa.plugins(),
      }));
      await assertSamePath(settings.dataPath, env.QA_DATA_DIR);
      await assertSamePath(settings.pluginsDirectory, directory);
      if (bundledNode)
        await assertSamePath(
          settings.nodePath,
          join(
            resources,
            "runtime",
            process.platform === "win32" ? "node.exe" : "node",
          ),
        );
      else assert.equal(settings.nodePath, "");
      assert.deepEqual(
        catalog.plugins.map((p) => p.id).sort(),
        bundled.map((p) => p.id).sort(),
      );
      assert.deepEqual(catalog.errors, []);
      const evidence = {
        scenario,
        ...runtime,
        pluginsDirectory: settings.pluginsDirectory,
      };
      if (creator) {
        const loaded = await checkCreatorSource(
          app,
          catalog,
          directory,
          creator,
        );
        if (loaded.source) {
          assert.equal(
            loaded.source.bundled,
            pathKey(directory) === pathKey(bundledDir),
          );
          const release = JSON.parse(
            await readFile(join(runtime.appPath, "build-info.json"), "utf8"),
          );
          assert.equal(loaded.source.workbenchBuild, release.buildId);
        }
        launches.push({ ...evidence, ...loaded });
      } else {
        assert.equal(
          catalog.plugins.some((p) => p.id === "creator-build"),
          false,
        );
        launches.push(evidence);
      }

      // A working external plugin has no settings panel in V4. Exercise
      // persistence via the host, then verify the loaded modules after restart.
      if (pathKey(directory) !== pathKey(bundledDir))
        await page.evaluate(async (pluginsDirectory) => {
          const { nodePath, outputDirectory } = await window.qa.getSettings();
          await window.qa.saveSettings({
            pluginsDirectory,
            nodePath,
            outputDirectory,
          });
        }, bundledDir);
      assert.deepEqual(errors, []);
    } finally {
      await app.close();
    }
  }

  const clean = await mkdtemp(join(root, "clean-"));
  await check(clean, bundledDir, creator ? "clean-bundle" : "clean-empty");
  if (creator) {
    const profile = await mkdtemp(join(root, "upgrade-"));
    const previous = join(profile, "previous", "plugins");
    await cp(bundledDir, previous, { recursive: true });
    await mkdir(join(profile, "data"));
    await writeFile(
      join(profile, "data/settings-v2.json"),
      JSON.stringify({ pluginsDirectory: previous }),
    );
    await check(profile, previous, "saved-external");
    await check(profile, bundledDir, "restored-bundle");
  }
  return launches;
}
