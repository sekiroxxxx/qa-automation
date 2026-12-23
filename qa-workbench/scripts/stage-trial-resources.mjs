import { createHash } from "node:crypto";
import {
  cp,
  mkdir,
  readdir,
  readFile,
  writeFile,
  realpath,
} from "node:fs/promises";
import { join, relative, sep } from "node:path";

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

export async function treeDigest(directory, omitDependencies = false) {
  const entries = await readdir(directory, {
    recursive: true,
    withFileTypes: true,
  });
  const files = [];
  for (const entry of entries) {
    const file = relative(directory, join(entry.parentPath, entry.name));
    if (entry.isSymbolicLink())
      throw new Error("组包资源不能引用符号链接：" + file);
    if (
      entry.isFile() &&
      !(omitDependencies && file.startsWith("node_modules" + sep))
    )
      files.push(file);
  }
  const hash = createHash("sha256");
  const normalized = files
    .map((file) => [file, file.split(sep).join("/")])
    .sort(([, a], [, b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [file, posixPath] of normalized) {
    const digest = createHash("sha256")
      .update(await readFile(join(directory, file)))
      .digest("hex");
    hash.update(JSON.stringify([posixPath, digest]));
  }
  return hash.digest("hex");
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
  const { name, version, type, main } = JSON.parse(
    await readFile(join(root, "package.json"), "utf8"),
  );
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
