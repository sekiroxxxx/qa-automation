import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  access,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  stageCreatorInputs,
  stageTrialApplication,
  treeDigest,
} from "./stage-trial-resources.mjs";

const root = resolve(import.meta.dirname, "..");
const contractRoot = resolve(root, "../contracts/automation");
const { platform, arch } = process;
const productName = "QA Workbench";
const executableName = "QA-Workbench";
const bundleId = "com.pinktest.qa-workbench";
const {
  values: { notarize, "bundle-plugins": creator },
} = parseArgs({
  options: {
    notarize: { type: "boolean" },
    "bundle-plugins": { type: "string" },
  },
});
if (
  creator !== undefined &&
  (creator !== "creator-build" || platform !== "darwin" || arch !== "arm64")
)
  throw new Error("配套包仅支持 Mac arm64 的 --bundle-plugins creator-build。");
if (platform !== "win32" && platform !== "darwin")
  throw new Error("请在 macOS 或 Windows 上构建对应平台的体验包。");
if (notarize && platform !== "darwin")
  throw new Error("--notarize 适用于 macOS。");

const readJson = async (file) => JSON.parse(await readFile(file, "utf8"));
const signIdentity = process.env.QA_WORKBENCH_MAC_SIGN_IDENTITY?.trim();
const notaryProfile = process.env.QA_WORKBENCH_MAC_NOTARY_PROFILE?.trim();
if (notarize && (!signIdentity || signIdentity === "-" || !notaryProfile))
  throw new Error("请配置 Developer ID 签名身份和公证钥匙串配置。");

if (
  ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"].some(
    (key) => process.env[key],
  )
)
  process.env.ELECTRON_GET_USE_PROXY ??= "1";
const { packager } = await import("@electron/packager");

function npm(directory, ...command) {
  const npmCli = process.env.npm_execpath;
  if (!npmCli) throw new Error("请用 npm run package:trial 出包。");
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

async function sha256(file) {
  return createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
}

function baseCommit() {
  try {
    return execFileSync("git", ["rev-parse", "--verify", "HEAD"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    if (
      error.code === "ENOENT" ||
      /not a git repository/.test(error.stderr ?? "")
    )
      return null;
    throw error;
  }
}

const releaseRoot = join(root, "release");
await mkdir(releaseRoot, { recursive: true });
const scratch = await mkdtemp(join(releaseRoot, ".trial-"));
try {
  const source = join(scratch, "source");
  const workbench = join(source, "qa-workbench");
  const contract = join(source, "contracts", "automation");
  const commit = baseCommit();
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
    creator ? "TRIAL-BUNDLED.md" : "TRIAL.md",
  ]);

  const plugins = join(scratch, "plugins");
  await mkdir(plugins);
  const bundledPlugins = [];
  if (creator) {
    const destination = join(plugins, creator);
    const info = await stageCreatorInputs(
      resolve(root, "../plugins", creator),
      destination,
    );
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
    bundledPlugins.push({
      ...info,
      dependencies: { "playwright-core": playwright.version },
      filesSha256: await treeDigest(destination),
    });
  }

  const pkg = await readJson(join(workbench, "package.json"));
  const contractPkg = await readJson(join(contract, "package.json"));
  const createdAt = new Date().toISOString();
  const buildId =
    createdAt.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z") +
    "-" +
    randomUUID().slice(0, 8);
  const build = {
    buildId,
    createdAt,
    version: pkg.version,
    contractVersion: contractPkg.version,
    electronVersion: pkg.devDependencies.electron,
    platform,
    arch,
    source: { baseCommit: commit, inputsSha256: await treeDigest(source) },
    ...(creator && { bundledPlugins }),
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

  const app = join(scratch, "app");
  build.contractDistSha256 = await treeDigest(join(contract, "dist"));
  await stageTrialApplication(workbench, app, productName, build);
  const appVersion = pkg.version.split(/[-+]/)[0];
  const electronZipDir = process.env.QA_ELECTRON_ZIP_DIR?.trim();
  if (electronZipDir) {
    const filename = `electron-v${build.electronVersion}-${platform}-${arch}.zip`;
    const checksums = await readJson(
      join(workbench, "node_modules/electron/checksums.json"),
    );
    if ((await sha256(join(electronZipDir, filename))) !== checksums[filename])
      throw new Error("本地 Electron ZIP 与锁定版本的校验值不一致。");
  }
  const [assembled] = await packager({
    dir: app,
    out: join(scratch, "bundles"),
    tempdir: scratch,
    name: productName,
    executableName,
    appVersion,
    electronVersion: build.electronVersion,
    ...(electronZipDir && { electronZipDir: resolve(electronZipDir) }),
    platform,
    arch,
    asar: false,
    prune: false,
    extraResource: plugins,
    ...(platform === "win32" && {
      win32metadata: { CompanyName: "PinK Test" },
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

  const name = [
    executableName,
    pkg.version,
    platform,
    arch,
    ...(creator ? ["with", creator] : []),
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
  await cp(
    join(workbench, creator ? "TRIAL-BUNDLED.md" : "TRIAL.md"),
    join(delivery, "使用说明.md"),
  );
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
  await writeFile(
    output + ".sha256",
    `${await sha256(output)}  ${basename(output)}\n`,
  );
  console.log(output);
} finally {
  await rm(scratch, { recursive: true, force: true });
}
