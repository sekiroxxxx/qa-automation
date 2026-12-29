import { stagePinkBuild } from "./stage-runtime.mjs";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve, join, dirname, basename } from "node:path";
import { verifyPackage } from "./verify-package.mjs";

const root = resolve(import.meta.dirname, "..");
const destination = resolve(process.argv[2] || join(root, "release/pink-build"));
const nodeRoot =
  basename(dirname(process.execPath)) === "bin"
    ? dirname(dirname(process.execPath))
    : dirname(process.execPath);
const license = await readFile(join(nodeRoot, "LICENSE"));
await mkdir(dirname(destination), { recursive: true });
await mkdir(destination, { recursive: false });
for (const file of [
  "qa-plugin.json",
  "connectors/scenarios/usage.mjs",
  "examples/configuration.json",
  "examples/web-desktop-build.json",
])
  await cp(join(root, file), join(destination, file));
await cp(join(root, "USAGE.md"), join(destination, "README.md"));
await writeFile(
  join(destination, "connectors/README.md"),
  "# PinK 实例交接\n\n请先阅读[同一安装的串行使用](../README.md#同一安装的串行使用)，再使用[已有实例交接示例](scenarios/usage.mjs)。\n",
);
await stagePinkBuild(root, destination);
await mkdir(join(destination, "runtime"));
await cp(
  process.execPath,
  join(destination, "runtime", process.platform === "win32" ? "node.exe" : "node"),
);
await writeFile(join(destination, "runtime/LICENSE"), license);
const manifest = JSON.parse(await readFile(join(destination, "qa-plugin.json"), "utf8"));
manifest.runtime = { platform: process.platform, arch: process.arch, nodeVersion: process.version };
await writeFile(join(destination, "qa-plugin.json"), JSON.stringify(manifest, null, 2) + "\n");
await verifyPackage(destination);
console.log(destination);
