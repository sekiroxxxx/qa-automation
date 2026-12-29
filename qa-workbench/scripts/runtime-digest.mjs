import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";

export async function treeDigest(directory, omitDependencies = false) {
  if (!(await lstat(directory)).isDirectory())
    throw new Error("需要实际目录，不能引用外部链接：" + directory);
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
