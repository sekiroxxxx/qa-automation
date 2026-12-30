import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  access,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import {
  stageTrialApplication,
  pinEditorPair,
  stageCreatorInputs,
  treeDigest,
} from "./stage-trial-resources.mjs";

const root = resolve(import.meta.dirname, "..");
const repoRoot = resolve(root, "..");
const contractRoot = resolve(root, "../contracts/automation");
const pluginsRoot = resolve(root, "../plugins");
const { platform, arch } = process;
const productName = "QA Workbench";
const executableName = "QA-Workbench";
const bundleId = "com.pinktest.qa-workbench";
const args = process.argv.slice(2);

const integrated = args.length === 1 && args[0] === "--integrated";
let notarize = false;
let bundleNode;
const requestedPlugins = [];
for (let i = 0; !integrated && i < args.length; i++) {
  const arg = args[i];
  if (arg === "--notarize") {
    notarize = true;
  } else if (arg === "--bundle-plugins") {
    const value = args[++i];
    if (!value || value.startsWith("--"))
      throw new Error("--bundle-plugins 需要指定插件名。");
    requestedPlugins.push(
      ...value
        .split(",")
        .map((v) => v.trim())
        .filter(Boolean),
    );
  } else if (arg.startsWith("--bundle-plugins=")) {
    requestedPlugins.push(
      ...arg
        .slice("--bundle-plugins=".length)
        .split(",")
        .map((v) => v.trim())
        .filter(Boolean),
    );
  } else if (arg === "--bundle-node") {
    const next = args[i + 1];
    if (next && !next.startsWith("--")) {
      bundleNode = resolve(next);
      i++;
    } else {
      bundleNode = process.execPath;
    }
  } else if (arg.startsWith("--bundle-node=")) {
    const value = arg.slice("--bundle-node=".length).trim();
    bundleNode = value ? resolve(value) : process.execPath;
  } else {
    throw new Error(
      "可单独使用 --integrated，或使用 --notarize、--bundle-plugins <name[,name]>、--bundle-node [path]。",
    );
  }
}

const bundlePlugins = [...new Set(requestedPlugins)];
if (bundlePlugins.includes("pink-editor") && !bundlePlugins.includes("pink-build"))
  throw new Error("pink-editor 需要配套连接器，请同时指定 --bundle-plugins pink-build,pink-editor。");
for (const plugin of bundlePlugins) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(plugin))
    throw new Error(`--bundle-plugins 包含无效插件名：${plugin}`);
}
if (platform !== "win32" && platform !== "darwin")
  throw new Error("请在 macOS 或 Windows 上构建对应平台的体验包。");
if (notarize && platform !== "darwin")
  throw new Error("--notarize 适用于 macOS。");

const readJson = async (file) => JSON.parse(await readFile(file, "utf8"));
const signIdentity = process.env.QA_WORKBENCH_MAC_SIGN_IDENTITY?.trim();
const notaryProfile = process.env.QA_WORKBENCH_MAC_NOTARY_PROFILE?.trim();
if (notarize && (!signIdentity || signIdentity === "-" || !notaryProfile))
  throw new Error("请配置 Developer ID 签名身份和公证钥匙串配置。");

const explicitElectronZipDir = process.env.QA_ELECTRON_ZIP_DIR?.trim()
  ? resolve(process.env.QA_ELECTRON_ZIP_DIR.trim())
  : undefined;

async function findCachedElectronZipDir(electronVersion) {
  if (explicitElectronZipDir) return explicitElectronZipDir;
  const filename = `electron-v${electronVersion}-${platform}-${arch}.zip`;
  const roots = [
    process.env.electron_config_cache?.trim(),
    platform === "win32" && process.env.LOCALAPPDATA
      ? join(process.env.LOCALAPPDATA, "electron", "Cache")
      : undefined,
    platform === "darwin"
      ? join(homedir(), "Library", "Caches", "electron")
      : undefined,
  ].filter(Boolean);
  for (const cacheRoot of roots) {
    try {
      const direct = join(cacheRoot, filename);
      if ((await stat(direct).catch(() => null))?.isFile()) return cacheRoot;
      const entries = await readdir(cacheRoot, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const candidateDir = join(cacheRoot, entry.name);
        const candidate = join(candidateDir, filename);
        if ((await stat(candidate).catch(() => null))?.isFile())
          return candidateDir;
      }
    } catch {
      // Ignore unreadable cache roots and let @electron/packager fall back.
    }
  }
  return undefined;
}

if (
  ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"].some(
    (key) => process.env[key],
  )
)
  process.env.ELECTRON_GET_USE_PROXY ??= "1";
const { packager } = await import("@electron/packager");

function npm(directory, ...command) {
  const npmCli = process.env.npm_execpath;
  if (!npmCli || basename(npmCli).toLowerCase().includes("pnpm"))
    throw new Error("请使用 npm run package:trial（不要用 pnpm）出包。");
  execFileSync(process.execPath, [npmCli, "--prefix", directory, ...command], {
    cwd: directory,
    stdio: "inherit",
  });
}

async function copyInputs(from, to, entries) {
  await mkdir(to, { recursive: true });
  for (const file of entries)
    await cp(join(from, file), join(to, file), { recursive: true });
}

async function sha256File(file) {
  return createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
}

function baseCommit() {
  try {
    return execFileSync(
      "git",
      ["-c", `safe.directory=${repoRoot}`, "rev-parse", "--verify", "HEAD"],
      {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    ).trim();
  } catch (error) {
    if (
      error.code === "ENOENT" ||
      /not a git repository/.test(error.stderr ?? "")
    )
      return null;
    throw error;
  }
}

async function stageBundledPlugin(pluginName, scratchPlugins) {
  const sourceRoot = join(pluginsRoot, pluginName);
  const manifest = await readJson(join(sourceRoot, "qa-plugin.json"));
  if (manifest.id !== pluginName) throw new Error("插件目录与标识不一致");
  const pluginPkg = await readJson(join(sourceRoot, "package.json"));
  await access(join(sourceRoot, "package-lock.json"));
  if (pluginName === "pink-editor") {
    const destination = join(scratchPlugins, pluginName);
    await copyInputs(sourceRoot, destination, ["package.json", "package-lock.json", ...pluginPkg.files]);
    const inputsSha256 = await treeDigest(destination);
    await pinEditorPair(destination);
    return { id: manifest.id, version: pluginPkg.version, entry: manifest.entry,
      inputsSha256, filesSha256: await treeDigest(destination) };
  }
  if (pluginName === "creator-build") {
    const destination = join(scratchPlugins, pluginName);
    const info = await stageCreatorInputs(sourceRoot, destination);
    await access(join(destination, info.entry));
    npm(
      destination,
      "ci",
      "--omit=dev",
      "--no-bin-links",
      "--ignore-scripts",
      "--prefer-offline",
      "--no-audit",
      "--no-fund",
    );
    const playwright = await readJson(
      join(destination, "node_modules/playwright-core/package.json"),
    );
    return {
      ...info,
      dependencies: { "playwright-core": playwright.version },
      filesSha256: await treeDigest(destination),
    };
  }
  const hasBuildScript = Boolean(pluginPkg.scripts?.build);
  const destination = join(scratchPlugins, manifest.id);
  const excludedTop = new Set([
    "node_modules",
    ".git",
    "tests",
    "work",
    "results",
    "release",
    ...(hasBuildScript ? ["dist"] : []),
  ]);

  await cp(sourceRoot, destination, {
    recursive: true,
    filter: (item) => {
      const rel = relative(sourceRoot, item).split(sep).join("/");
      if (!rel) return true;
      const top = rel.split("/")[0];
      if (excludedTop.has(top)) return false;
      if (
        rel === "connectors/launcher/test" ||
        rel.startsWith("connectors/launcher/test/") ||
        rel === "connectors/launcher/scenarios" ||
        rel.startsWith("connectors/launcher/scenarios/")
      )
        return false;
      return true;
    },
  });

  const inputsSha256 = await treeDigest(destination);
  if (hasBuildScript) {
    npm(
      destination,
      "ci",
      "--ignore-scripts",
      "--prefer-offline",
      "--no-audit",
      "--no-fund",
    );
    npm(destination, "run", "build");
    npm(destination, "prune", "--omit=dev", "--ignore-scripts");
  } else {
    npm(
      destination,
      "ci",
      "--omit=dev",
      "--ignore-scripts",
      "--prefer-offline",
      "--no-audit",
      "--no-fund",
    );
  }
  // Local contract dependencies are installed as links. Publish real files only.
  if (
    pluginPkg.dependencies?.["@qa/automation-contracts"]?.startsWith("file:")
  ) {
    const dep = join(destination, "node_modules/@qa/automation-contracts");
    const contract = await realpath(dep);
    await rm(dep, { recursive: true, force: true });
    await mkdir(dep, { recursive: true });
    await copyInputs(contract, dep, ["package.json", "dist"]);
  }
  await rm(join(destination, "node_modules/.bin"), {
    recursive: true,
    force: true,
  });
  await access(resolve(destination, manifest.entry));
  return {
    id: manifest.id,
    version: pluginPkg.version,
    entry: manifest.entry,
    filesSha256: await treeDigest(destination),
    inputsSha256,
  };
}

async function stageBundledNode(nodeInput, runtimeDir) {
  const resolved = await realpath(nodeInput);
  const info = await stat(resolved);
  if (!info.isFile()) throw new Error(`内置 Node 路径不是文件：${resolved}`);
  const nodeVersion = execFileSync(resolved, ["-v"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  if (!/^v\d+\.\d+\.\d+/.test(nodeVersion))
    throw new Error(`无法确认内置 Node 版本：${resolved}`);
  await mkdir(runtimeDir, { recursive: true });
  const targetName = platform === "win32" ? "node.exe" : "node";
  await cp(resolved, join(runtimeDir, targetName));
  const licensePath = join(dirname(resolved), "LICENSE");
  try {
    if ((await stat(licensePath)).isFile())
      await cp(licensePath, join(runtimeDir, "LICENSE"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return {
    version: nodeVersion,
    executable: `resources/runtime/${targetName}`,
    sha256: await sha256File(join(runtimeDir, targetName)),
  };
}

async function prepare(scratch) {
  const source = join(scratch, "source");
  const workbench = join(source, "qa-workbench");
  const contract = join(source, "contracts", "automation");
  const commit = baseCommit();
  const createdAt = new Date().toISOString();
  const buildId =
    createdAt.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z") +
    "-" +
    randomUUID().slice(0, 8);

  const desktop = {
    executable:
      platform === "darwin"
        ? `${productName}.app/Contents/MacOS/${executableName}`
        : `${executableName}.exe`,
    signing:
      platform === "darwin"
        ? notarize
          ? "developer-id-notarized"
          : "ad-hoc"
        : "unsigned",
  };
  if (integrated) {
    const { assembleRuntime } = await import("./stage-runtime.mjs");
    const build = await assembleRuntime(source, scratch, {
      ...desktop, buildId, baseCommit: commit,
    });
    return {
      build, workbench, plugins: join(scratch, "plugins"),
      runtimeDir: join(scratch, "runtime"), guide: join(root, "scripts/RUNTIME.md"),
    };
  }

  const trialGuide = bundlePlugins.includes("creator-build") ? "TRIAL-BUNDLED.md" : "TRIAL.md";
  await copyInputs(contractRoot, contract, [
    "package.json",
    "package-lock.json",
    "src",
    "tsconfig.json",
  ]);
  await copyInputs(root, workbench, [
    "package.json",
    "package-lock.json",
    "src",
    "scripts",
    "index.html",
    "tsconfig.json",
    "tsconfig.node.json",
    "vite.config.ts",
    trialGuide,
  ]);

  const pkg = await readJson(join(workbench, "package.json"));
  const contractPkg = await readJson(join(contract, "package.json"));
  const inputsSha256 = await treeDigest(source);
  const contractDist = join(contract, "dist");
  for (const directory of [contract, workbench]) {
    // The release assembler provides the pinned Electron binary.
    npm(
      directory,
      "ci",
      "--ignore-scripts",
      "--prefer-offline",
      "--no-audit",
      "--no-fund",
    );
    npm(directory, "run", "build");
  }

  const plugins = join(source, "plugins");
  await mkdir(plugins, { recursive: true });
  const bundledPlugins = [];
  // The editor pins the connectors after pink-build has been staged.
  for (const pluginName of bundlePlugins.toSorted((a, b) =>
    Number(a === "pink-editor") - Number(b === "pink-editor"))) {
    bundledPlugins.push(await stageBundledPlugin(pluginName, plugins));
  }

  let runtimeDir;
  let bundledNode;
  if (bundleNode) {
    runtimeDir = join(scratch, "runtime");
    bundledNode = await stageBundledNode(bundleNode, runtimeDir);
  }

  const build = {
    buildId,
    createdAt,
    version: pkg.version,
    contractVersion: contractPkg.version,
    electronVersion: pkg.devDependencies.electron,
    platform,
    arch,
    source: { baseCommit: commit, inputsSha256 },
    contractDistSha256: await treeDigest(contractDist),
    ...desktop,
    ...(bundledPlugins.length > 0 && { bundledPlugins }),
    ...(bundledNode && { bundledNode }),
  };

  const app = join(scratch, "app");
  await stageTrialApplication(workbench, app, productName, build);
  return { build, workbench, plugins, runtimeDir, guide: join(workbench, trialGuide) };
}

const releaseRoot = join(root, "release");
await mkdir(releaseRoot, { recursive: true });
const scratch = await mkdtemp(join(releaseRoot, ".trial-"));
try {
  const { build, workbench, plugins, runtimeDir, guide } = await prepare(scratch);
  const { buildId, bundledPlugins = [], bundledNode, version } = build;
  const app = join(scratch, "app");
  const appVersion = version.split(/[-+]/)[0];
  const electronZipDir = await findCachedElectronZipDir(build.electronVersion);
  if (integrated && !electronZipDir)
    throw Error("集成候选需要锁定版本的 Electron 缓存，请检查 QA_ELECTRON_ZIP_DIR。");
  if (electronZipDir) {
    const filename = `electron-v${build.electronVersion}-${platform}-${arch}.zip`;
    const checksums = await readJson(
      join(workbench, "node_modules/electron/checksums.json"),
    );
    if (
      (await sha256File(join(electronZipDir, filename))) !== checksums[filename]
    )
      throw new Error("本地 Electron ZIP 与锁定版本的校验值不一致。");
  }
  if (integrated && platform === "darwin")
    execFileSync("/usr/bin/codesign", ["--verify", "--strict", join(runtimeDir, "node")]);
  const [assembled] = await packager({
    dir: app,
    out: join(scratch, "bundles"),
    tempdir: scratch,
    name: productName,
    executableName,
    appVersion,
    electronVersion: build.electronVersion,
    ...(electronZipDir && { electronZipDir }),
    platform,
    arch,
    asar: false,
    prune: false,
    extraResource: runtimeDir ? [plugins, runtimeDir] : plugins,
    ...(platform === "win32" && {
      win32metadata: { CompanyName: "qa-automation" },
    }),
    ...(platform === "darwin" && {
      appBundleId: bundleId,
      extendInfo: { QAWorkbenchBuildId: buildId },
      osxSign: notarize
        ? {
            identity: signIdentity,
            continueOnError: false,
          }
        : {
            identity: "-",
            // The bundled Node is already signed and pinned by its byte digest.
            ...(integrated && { ignore: (file) => file.endsWith("/Contents/Resources/runtime/node") }),
            identityValidation: false,
            preAutoEntitlements: false,
            continueOnError: false,
            optionsForFile: () => ({
              hardenedRuntime: false,
              timestamp: "none",
            }),
          },
      ...(notarize && { osxNotarize: { keychainProfile: notaryProfile } }),
    }),
  });

  const bundleSuffix =
    bundledPlugins.length > 0
      ? ["with", ...bundledPlugins.map((p) => p.id)]
      : bundledNode
        ? ["with-node"]
        : [];
  const name = [
    executableName,
    version,
    platform,
    arch,
    ...(integrated ? ["integrated"] : bundleSuffix),
    buildId,
  ].join("-");
  const delivery = join(scratch, name);
  await rename(assembled, delivery);
  if (platform === "win32") {
    await rename(
      join(delivery, "electron_wer.dll"),
      join(delivery, `${executableName}_wer.dll`),
    ).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
  await access(join(delivery, build.executable));
  if (platform === "darwin") {
    execFileSync(
      "/usr/bin/codesign",
      ["--verify", "--deep", "--strict", join(delivery, `${productName}.app`)],
      {
        stdio: "inherit",
      },
    );
  }
  if (integrated) {
    const resources = platform === "darwin"
      ? join(delivery, productName + ".app", "Contents", "Resources")
      : join(delivery, "resources");
    const { verifyRuntimeFiles } = await import("./verify-runtime.mjs");
    const checked = await verifyRuntimeFiles(resources);
    if (checked.buildId !== buildId) throw Error("封装后构建号变化");
    await cp(join(root, "TRIAL-BUNDLED.md"), join(delivery, "Creator使用说明.md"));
  }
  await cp(guide, join(delivery, "使用说明.md"));
  await writeFile(
    join(delivery, "build-info.json"),
    JSON.stringify(build, null, 2) + "\n",
  );
  const zip = join(scratch, `${name}.zip`);
  if (platform === "darwin") {
    execFileSync("/usr/bin/ditto", ["-c", "-k", "--keepParent", delivery, zip]);
  } else {
    execFileSync("tar.exe", [
      "-a",
      "-cf",
      zip,
      "-C",
      dirname(delivery),
      basename(delivery),
    ]);
  }
  const output = join(releaseRoot, `${name}.zip`);
  await rename(zip, output);
  const digest = await sha256File(output);
  await writeFile(`${output}.sha256`, `${digest}  ${basename(output)}\n`);
  console.log(output);
} finally {
  await rm(scratch, { recursive: true, force: true });
}
