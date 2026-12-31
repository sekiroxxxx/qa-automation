import { createHash } from "node:crypto";
import { readFile, readdir, realpath } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import type { PluginSource } from "../../shared/automationHost.js";
import {
  normalizePathKey,
  sortRelativePaths,
  toPosixRelativePath,
} from "../../shared/platformPaths.js";

// Imports (including transitive imports) are cached for this process. Never
// label cached code with a digest read from a replacement at the same path.
const loaded = new Map<string, { root: string; codeDigest: string }>();

async function fingerprint(root: string, entry: string) {
  const files = new Set(["qa-plugin.json", relative(root, entry)]);
  // Include built-in cases, runtime code, locked inputs and the plugin's
  // installed contract. The package has a separate full dependency digest.
  async function collect(dir: string) {
    for (const item of await readdir(join(root, dir), {
      withFileTypes: true,
    })) {
      const file = join(dir, item.name);
      if (item.isDirectory()) {
        if (
          !dir &&
          ![
            "builtin-cases",
            "cases",
            "plugin",
            "executor",
            "connectors",
            "shared",
            "dist",
            "cli",
          ].includes(item.name)
        )
          continue;
        if (
          ["node_modules", "test", "tests", "scenarios"].includes(item.name) ||
          item.name.startsWith(".")
        )
          continue;
        await collect(file);
      } else if (
        item.isFile() &&
        (/\.[cm]?js$/.test(item.name) ||
          (dir
            ? item.name.endsWith(".json")
            : ["package.json", "package-lock.json"].includes(item.name))) &&
        !item.name.endsWith(".test.js")
      ) {
        files.add(file);
      }
    }
  }
  await collect("");
  const contract = join("node_modules", "@qa", "automation-contracts");
  const installed = await realpath(join(root, contract)).catch(
    (e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
    },
  );
  if (installed) {
    files.add(join(contract, "package.json"));
    await collect(join(contract, "dist"));
  }
  const hash = createHash("sha256");
  for (const file of sortRelativePaths([...files])) {
    const digest = createHash("sha256")
      .update(await readFile(join(root, file)))
      .digest("hex");
    hash.update(JSON.stringify([toPosixRelativePath(file), digest]));
  }
  return hash.digest("hex");
}

const changed =
  "执行器代码或用例目录已变化，请在任务收尾后重启工作台并重新预览。";

export async function confirmSource(entry: string) {
  const prior = loaded.get(entry);
  if (!prior || prior.codeDigest !== (await fingerprint(prior.root, entry)))
    throw new Error(changed);
}

export async function pluginSource(
  root: string,
  entry: string,
  bundledDirectory?: string,
  expected?: PluginSource,
) {
  if (expected && entry !== expected.entry) throw new Error(changed);
  const codeDigest = await fingerprint(root, entry);
  const bundled =
    bundledDirectory &&
    (await realpath(bundledDirectory).catch(() => undefined));
  const normRoot = normalizePathKey(root);
  const normBundled = bundled ? normalizePathKey(bundled) : "";
  const bundledPrefix = normBundled
    ? normBundled.endsWith(sep)
      ? normBundled
      : normBundled + sep
    : "";
  const source = {
    entry,
    codeDigest,
    bundled: Boolean(bundledPrefix) && normRoot.startsWith(bundledPrefix),
  };
  // A rejected recovery directory must neither be imported nor poison the
  // process's cache when the original files are put back in place.
  const prior = loaded.get(entry);
  if (
    (prior && prior.codeDigest !== codeDigest) ||
    (expected && (codeDigest !== expected.codeDigest || source.bundled !== expected.bundled))
  )
    throw new Error(changed);
  loaded.set(entry, { root, codeDigest });
  return source;
}
