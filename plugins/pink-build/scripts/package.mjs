import { cp, mkdir, realpath, readFile, writeFile } from "node:fs/promises";
import { resolve, join, dirname, basename } from "node:path";
import { verifyPackage } from "./verify-package.mjs";

const root = resolve(import.meta.dirname, "..");
const destination = resolve(process.argv[2] || join(root, "release/pink-build"));
if (Number(process.versions.node.split(".")[0]) < 24)
  throw new Error("请用 Node.js 24+ 构建执行器运行包");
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
await cp(join(root, "dist"), join(destination, "dist"), {
  recursive: true,
  filter: (path) => !path.endsWith(".test.js") && !path.endsWith(".test.d.ts"),
});
await mkdir(join(destination, "builtin-cases"));
for (const file of ["schema.json", "presentation.json"])
  await cp(join(root, "builtin-cases", file), join(destination, "builtin-cases", file));
for (const name of ["zod", "playwright-core", "@qa/automation-contracts"]) {
  const source = await realpath(join(root, "node_modules", name));
  const target = join(destination, "node_modules", name);
  await mkdir(target, { recursive: true });
  if (name.startsWith("@qa/")) {
    await cp(join(source, "package.json"), join(target, "package.json"));
    await cp(join(source, "dist"), join(target, "dist"), { recursive: true });
  } else await cp(source, target, { recursive: true });
}
// Keep the runtime entry and record the bundled contract, without a checkout-relative dependency.
const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const contract = JSON.parse(
  await readFile(join(destination, "node_modules/@qa/automation-contracts/package.json"), "utf8"),
);
pkg.dependencies["@qa/automation-contracts"] = contract.version;
pkg.scripts = { start: pkg.scripts.start };
delete pkg.devDependencies;
await writeFile(join(destination, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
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
