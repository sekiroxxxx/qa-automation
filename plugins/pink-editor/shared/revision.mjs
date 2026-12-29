import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

// Preserve the shared revision format used by existing selection records.
export async function sharedRevision(editor) {
  const connectors = join(editor, "../pink-build/dist/connectors");
  const names = (await readdir(connectors))
    .filter((name) => name.endsWith(".js") && !name.endsWith(".test.js"))
    .sort();
  const hash = createHash("sha256");
  for (const [dir, files] of [
    [join(editor, "shared"), ["scene-selection.mjs", "scene-panels.mjs"]],
    [connectors, names],
  ]) {
    for (const name of files) {
      const bytes = await readFile(join(dir, name));
      hash.update(JSON.stringify([name, createHash("sha256").update(bytes).digest("hex")]));
    }
  }
  return hash.digest("hex");
}
