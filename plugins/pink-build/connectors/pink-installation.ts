import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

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
