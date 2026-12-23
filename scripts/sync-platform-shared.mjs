import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const repoRoot = resolve(import.meta.dirname, "..");
const sourcePath = resolve(repoRoot, "shared/platform/paths.mjs");
const header = [
  "// GENERATED FROM shared/platform/paths.mjs — DO NOT EDIT DIRECTLY.",
  "// Run: node scripts/sync-platform-shared.mjs",
  "",
].join("\n");

const targets = [
  resolve(repoRoot, "plugins/creator-build/shared/platform-paths.mjs"),
  resolve(repoRoot, "qa-workbench/src/shared/platformPaths.js"),
];

const normalizeNewlines = (text) => text.replace(/\r\n/g, "\n");
const checkOnly = process.argv.includes("--check");
const source = normalizeNewlines(await readFile(sourcePath, "utf8"));
const expected = header + source;

const drifted = [];
for (const target of targets) {
  const actual = await readFile(target, "utf8").then(
    normalizeNewlines,
    (error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    },
  );
  if (actual === expected) continue;
  if (checkOnly) {
    drifted.push(target);
    continue;
  }
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, expected, "utf8");
  console.log(`synced: ${target}`);
}

if (checkOnly) {
  if (drifted.length) {
    console.error("Platform shared mirrors are out of sync:");
    for (const file of drifted) console.error(`  - ${file}`);
    process.exit(1);
  }
  console.log("Platform shared mirrors are in sync.");
}
