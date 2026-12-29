import { cp, mkdir, realpath, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

// Shared by the independent CLI and the workbench layout. Each caller owns
// its Node runtime, usage material and manifest.
export async function stagePinkBuild(root, destination) {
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
}
