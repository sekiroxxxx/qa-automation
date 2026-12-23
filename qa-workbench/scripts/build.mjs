import { copyFile, mkdir, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { resolve } from "node:path";
const require = createRequire(import.meta.url),
  root = resolve(import.meta.dirname, "..");
// Always remove generated host files so removed integrations cannot leak into a package.
await rm(resolve(root, "dist-electron"), { recursive: true, force: true });
function run(script, args) {
  const result = spawnSync(
    process.execPath,
    [require.resolve(script), ...args],
    { cwd: root, stdio: "inherit" },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status || 1);
}
run("typescript/bin/tsc", ["-p", "tsconfig.node.json"]);
await mkdir(resolve(root, "dist-electron/shared"), { recursive: true });
await copyFile(
  resolve(root, "src/shared/platformPaths.js"),
  resolve(root, "dist-electron/shared/platformPaths.js"),
);
if (!process.argv.includes("--host-only")) {
  const result = spawnSync(
    process.execPath,
    [resolve(root, "node_modules/vite/bin/vite.js"), "build"],
    { cwd: root, stdio: "inherit" },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status || 1);
}
