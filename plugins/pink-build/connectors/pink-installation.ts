import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile, realpath, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

// Only emitted while checking the disk installation, before acquiring a session.
export class PinkInstallationError extends Error {
  constructor(message: string, readonly actual?: Awaited<ReturnType<typeof readPinkProduct>>) {
    super(message);
  }
}

/** On-disk installation evidence only. Does not attest a running process's build. */
export async function readPinkProduct(
  installation: { executable: string; productFile: string },
  expected?: { executable: string; sha256: string },
) {
  let bytes: Buffer, product;
  try {
    bytes = await readFile(installation.productFile);
    product = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, ""));
  } catch {
    throw new PinkInstallationError("无法读取或解析 PinK 安装的 product.json");
  }
  if (product?.nameShort !== "PinK" || typeof product.pinkVersion !== "string" ||
      !product.pinkVersion.trim())
    throw new PinkInstallationError("无法从 product.json 确认 PinK 安装身份，请核对 nameShort 和 pinkVersion");
  const actual = {
    ...installation,
    basis: "installation-product.json" as const,
    version: product.pinkVersion as string,
    ...(typeof product.commit === "string" && { commit: product.commit as string }),
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
  if (expected && (actual.executable !== expected.executable || actual.sha256 !== expected.sha256))
    throw new PinkInstallationError("PinK 安装与预览不符，未执行操作，请重新预览", actual);
  return actual;
}

export async function resolvePinkTarget(app: string, project: string) {
  if (!isAbsolute(project) || !(await stat(project).catch(() => null))?.isDirectory())
    throw new Error("请选择有效的测试工程目录，再启动并接入 PinK。");
  const { executable } = await resolvePinkInstallation(app);
  return { pink: executable, project: await realpath(project) };
}

export function macAppForExecutable(executable: string): string | undefined {
  const macOS = dirname(executable);
  const contents = dirname(macOS);
  const app = dirname(contents);
  if (
    basename(macOS) === "MacOS" &&
    basename(contents) === "Contents" &&
    extname(app).toLowerCase() === ".app"
  )
    return app;
}

export async function resolvePinkInstallation(path: string) {
  const absolute = resolve(path);
  const info = await stat(absolute);
  const bundle =
    info.isDirectory() && extname(absolute).toLowerCase() === ".app"
      ? absolute
      : macAppForExecutable(absolute);
  if (bundle) {
    const app = await realpath(bundle);
    const contents = join(app, "Contents");
    const { stdout } = await run(
      "/usr/libexec/PlistBuddy",
      ["-c", "Print :CFBundleExecutable", join(contents, "Info.plist")],
      { timeout: 5000 },
    );
    const name = stdout.trim();
    if (!name || basename(name) !== name || name === "." || name === "..")
      throw new Error("PinK 安装包没有有效的主程序名称");
    const executable = join(contents, "MacOS", name);
    if (!(await stat(executable)).isFile() || (await realpath(executable)) !== executable)
      throw new Error("PinK 主程序必须是安装包内的文件");
    await access(executable, constants.X_OK);
    if (info.isFile() && (await realpath(absolute)) !== executable)
      throw new Error("请选择 PinK 安装包或其主程序");
    return { executable, productFile: join(contents, "Resources", "app", "product.json") };
  }

  const executable = await realpath(info.isDirectory() ? join(absolute, "PinK.exe") : absolute);
  if (!(await stat(executable)).isFile()) throw new Error("未找到指定 PinK.exe");
  return { executable, productFile: join(dirname(executable), "resources", "app", "product.json") };
}
