import {
  constants,
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import { access, realpath } from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { samePath } from "../../shared/platformPaths.js";
import type { SettingsInput } from "../../shared/settings.js";
import { readJson } from "../files.js";

// Resolve the existing prefix even before a new output directory is created.
function destination(path: string, links = new Set<string>()): string {
  try {
    return realpathSync.native(path);
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code !== "ENOENT" ||
      path === dirname(path)
    )
      throw error;
    const parent = destination(dirname(path), links);
    const candidate = join(parent, basename(path));
    // ENOENT can also mean an existing link whose target isn't there yet.
    // Resolve relative links from their physical parent, including nested ones.
    if (!lstatSync(candidate, { throwIfNoEntry: false })?.isSymbolicLink())
      return candidate;
    if (links.has(candidate)) throw Error("目录链接循环：" + path);
    links.add(candidate);
    const target = readlinkSync(candidate);
    // Keep ".." after a link for realpath to resolve in filesystem order.
    return destination(isAbsolute(target) ? target : parent + sep + target, links);
  }
}

function storageChecks(root: string, installed: string[], integrated: boolean) {
  const installation = destination(root);
  const inputs = ["app", "plugins", "runtime"].map((name) =>
    destination(join(root, name)),
  );
  // Only the loose runtime supports a separate data folder beside its inputs.
  if (integrated) inputs.push(installation);
  function check(path: string, label: string) {
    const actual = destination(resolve(path));
    if (
      samePath(installation, actual) ||
      inputs.some((dir) => {
        const rel = relative(dir, actual);
        return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
      })
    )
      throw Error(label + "与安装输入目录重叠，请选择独立目录：" + path);
  }
  return {
    userData(dir: string) {
      check(dir, "QA_DATA_DIR ");
      check(join(dir, "attachments"), "QA_DATA_DIR ");
      this.data(join(dir, "plugins"));
    },
    data(dir: string, ids: string[] = installed, label = "QA_DATA_DIR ") {
      check(dir, label);
      for (const name of [
        ".suite-runs",
        ".starts-v1",
        ".task-origins-v1",
        ".confirmed-scopes",
      ])
        check(join(dir, name), label);
      for (const id of ids) {
        check(join(dir, id), label);
        check(join(dir, id, "starts"), label);
        if (id === "creator-build") {
          for (const name of [
            "creator-lifecycle",
            ".creator-starts",
            "project-creations",
          ])
            check(join(dir, id, name), label);
        }
        check(join(dir, ".confirmed-scopes", id), label);
      }
    },
    output(dir: string, ids: string[] = installed, label = "测试输出目录") {
      check(dir, label);
      for (const id of ids) check(join(dir, id), label);
    },
  };
}
export type StorageChecks = ReturnType<typeof storageChecks>;

// A damaged installation may have lost the manifest, verifier or Node.
// The directory name alone is not evidence of an installed runtime.
export function hasRuntimeLayout(appPath: string) {
  return (
    basename(appPath) === "app" &&
    existsSync(join(appPath, "scripts/runtime-digest.mjs")) &&
    existsSync(join(appPath, "scripts/suite.mjs")) &&
    !existsSync(join(appPath, "src/main/index.ts"))
  );
}

// Both the integrated package and the loose development layout use the
// same app, plugins and runtime. Legacy packages have no suite manifest.
// Resolve it synchronously before Electron writes its single-instance lock.
export function workbenchRuntime(appPath: string, packagedRoot?: string) {
  const root = packagedRoot ?? dirname(appPath);
  const pluginsDirectory = join(root, "plugins");
  const node = join(
    root,
    "runtime",
    process.platform === "win32" ? "node.exe" : "node",
  );
  const file = join(appPath, "build-info.json");
  const verifier = join(appPath, "scripts/verify-runtime.mjs");
  let info: unknown;
  try {
    info = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    // Missing metadata does not prevent reading existing archives.
  }
  const build = z
    .object({
      buildId: z.string(),
      deliveryKind: z.string().optional(),
      applicationSha256: z.unknown().optional(),
      bundledPlugins: z.unknown().optional(),
    })
    .safeParse(info).data;
  const installed = z
    .array(z.object({ id: z.string() }))
    .safeParse(build?.bundledPlugins).data;
  const integrated = build?.deliveryKind === "integrated";
  const staged =
    integrated || build?.applicationSha256 !== undefined || hasRuntimeLayout(appPath);
  const storage = staged
    ? storageChecks(root, installed?.map((p) => p.id) ?? [], integrated)
    : undefined;
  const workbenchBuild = staged || packagedRoot ? build?.buildId : undefined;

  async function verifySelection(
    runtimeRoot: string,
    nodePath: string,
    pluginIds?: string[],
  ) {
    if (!workbenchBuild)
      throw Error("运行目录缺少有效的 app/build-info.json，请核对配套目录");
    const { verifyRuntime } = await import(pathToFileURL(verifier).href);
    const verified = await verifyRuntime({ runtimeRoot, nodePath, pluginIds });
    if (
      verified.buildId !== workbenchBuild ||
      !isDeepStrictEqual(await readJson(file), info)
    )
      throw Error("运行目录的装配清单已变化，请重新核对原目录");
  }

  return {
    storage,
    pluginsDirectory,
    nodePath: staged || (packagedRoot && existsSync(node)) ? node : "",
    workbenchBuild,
    // Only the staged layout has a verifier for the complete installation.
    // Its paths come from this host, never from saved or environment overrides.
    bundledEnvironment: staged && workbenchBuild
      ? { pluginsDirectory, nodePath: node, buildId: workbenchBuild }
      : undefined,
    async verifyEnvironment() {
      if (!staged) throw Error("此工作台未提供可核验的随包环境");
      await verifySelection(root, node);
      await access(node, constants.X_OK);
    },
    verifySelection: staged ? verifySelection : undefined,
    async hostOptions({ pluginsDirectory: selected, nodePath }: SettingsInput) {
      if (!staged)
        return {
          workbenchBuild,
          bundledDirectory: packagedRoot ? pluginsDirectory : undefined,
        };
      const actual = (path: string) => realpath(path).catch(() => path);
      if (
        workbenchBuild &&
        !samePath(await actual(selected), await actual(pluginsDirectory))
      )
        return { workbenchBuild, storage };
      return {
        workbenchBuild,
        storage,
        bundledDirectory: pluginsDirectory,
        verifyBundledPlugins: (ids: string[]) =>
          verifySelection(root, nodePath, ids),
      };
    },
  };
}
