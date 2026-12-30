import { treeDigest } from "./runtime-digest.mjs";
import {
  cp,
  mkdir,
  readFile,
  writeFile,
  realpath,
} from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";

export { treeDigest };

// Include untracked runtime files, but never copy a developer's installed
// packages, launch scenarios, fixtures or project data into the application.
export async function stageCreatorInputs(root, destination) {
  const manifest = JSON.parse(
    await readFile(join(root, "qa-plugin.json"), "utf8"),
  );
  if (manifest.id !== "creator-build" || manifest.entry !== "plugin/index.mjs")
    throw new Error("Creator 插件标识或入口与工作台不匹配。");
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  await mkdir(destination, { recursive: true });
  for (const name of [
    "qa-plugin.json",
    "package.json",
    "package-lock.json",
    "README.md",
    "cli",
    "plugin",
    "executor",
    "connectors",
    "shared",
  ]) {
    await cp(join(root, name), join(destination, name), {
      recursive: true,
      filter: (path) => {
        const part = relative(root, path).split(sep).at(-1);
        return (
          !part.startsWith(".") &&
          ![
            "node_modules",
            "test",
            "tests",
            "scenarios",
            "work",
            "results",
            "release",
          ].includes(part)
        );
      },
    });
  }
  return {
    id: manifest.id,
    entry: manifest.entry,
    version: pkg.version,
    inputsSha256: await treeDigest(destination),
  };
}

// Always take the readers and connectors from the same installed tree.
export async function pinEditorPair(editor) {
  const file = join(editor, "qa-plugin.json");
  const manifest = JSON.parse(await readFile(file, "utf8"));
  const peer = JSON.parse(await readFile(join(editor, "../pink-build/package.json"), "utf8"));
  if (!peer.version || manifest.requires["pink-build"] !== peer.version)
    throw Error("PinK 编辑器与构建插件版本不配套");
  const { sharedRevision } = await import(pathToFileURL(join(editor, "shared/revision.mjs")).href);
  manifest.sharedSha256 = await sharedRevision(editor);
  await writeFile(file, JSON.stringify(manifest, null, 2) + "\n");
}

export async function stageTrialApplication(root, app, productName, build) {
  await mkdir(join(app, "node_modules"), { recursive: true });
  for (const dir of ["dist", "dist-electron"])
    await cp(join(root, dir), join(app, dir), {
      recursive: true,
      filter: (path) => !path.endsWith(".test.js"),
    });
  await cp(join(root, "node_modules/zod"), join(app, "node_modules/zod"), {
    recursive: true,
    dereference: true,
  });
  const { name, version: release, type, main } = JSON.parse(
    await readFile(join(root, "package.json"), "utf8"),
  );
  // Electron Packager writes the numeric app version before signing.
  // Freeze that exact file in the integrated manifest.
  const version = build.deliveryKind === "integrated" ? release.split(/[-+]/)[0] : release;
  await writeFile(
    join(app, "package.json"),
    JSON.stringify({ name, productName, version, type, main }, null, 2),
  );
  await writeFile(
    join(app, "build-info.json"),
    JSON.stringify(build, null, 2) + "\n",
  );

  const contract = await realpath(
    join(root, "node_modules/@qa/automation-contracts"),
  );
  const destination = join(app, "node_modules/@qa/automation-contracts");
  await mkdir(destination, { recursive: true });
  await cp(join(contract, "package.json"), join(destination, "package.json"));
  await cp(join(contract, "dist"), join(destination, "dist"), {
    recursive: true,
  });
}
