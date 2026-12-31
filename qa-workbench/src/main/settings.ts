import { constants } from "node:fs";
import { access, mkdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { atomicWrite, json, readJson, Serial } from "./files.js";
import type { StorageChecks } from "./plugin-host/runtime.js";
import { isAbsolutePath, normalizePathKey } from "../shared/platformPaths.js";
import {
  settingsInputSchema,
  type SettingsInput,
  type WorkbenchSettings,
} from "../shared/settings.js";

const storedSchema = z
  .object({
    pluginsDirectory: z.string().min(1).optional(),
    outputDirectory: z.string().min(1).optional(),
    nodePath: z.string().optional(),
    outputDirectories: z.array(z.string().min(1)).optional(),
  })
  .passthrough();

export function distinctDirectories(paths: string[]) {
  return [
    ...new Map(
      paths.map((path) => {
        const full = resolve(path);
        return [normalizePathKey(full), full];
      }),
    ).values(),
  ];
}

export class SettingsStore {
  readonly file: string;
  private serial = new Serial();
  constructor(
    readonly dataPath: string,
    private defaults: { pluginsDirectory: string; nodePath: string },
    private storage?: StorageChecks,
  ) {
    this.file = join(dataPath, "settings-v2.json");
  }
  private async stored() {
    try {
      return storedSchema.parse(await readJson(this.file));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw new Error(
        "设置读取失败，原文件已保留。请检查 settings-v2.json 后重启。",
        { cause: error },
      );
    }
  }
  defaultValues(): WorkbenchSettings {
    const outputDirectory = join(this.dataPath, "automation");
    return {
      ...this.defaults,
      dataPath: this.dataPath,
      outputDirectory,
      defaultOutputDirectory: outputDirectory,
      outputDirectories: [outputDirectory],
    };
  }
  async read(): Promise<WorkbenchSettings> {
    return this.effective(await this.stored());
  }
  // Reading, validating and preflighting a save must agree on the paths.
  // An empty Node override is persisted as such, but uses this host's default.
  effective(stored: z.infer<typeof storedSchema>): WorkbenchSettings {
    const defaults = this.defaultValues();
    const pluginsDirectory = stored.pluginsDirectory
      ? resolve(stored.pluginsDirectory)
      : defaults.pluginsDirectory;
    const outputDirectory = stored.outputDirectory
      ? resolve(stored.outputDirectory)
      : defaults.outputDirectory;
    const nodePath = stored.nodePath
      ? resolve(stored.nodePath)
      : defaults.nodePath;
    return {
      ...defaults,
      pluginsDirectory,
      outputDirectory,
      nodePath,
      outputDirectories: distinctDirectories([
        defaults.outputDirectory,
        ...(stored.outputDirectories || []),
        outputDirectory,
      ]),
    };
  }
  // Keep the current session, output roots and unrelated preferences intact.
  async saveEnvironment(
    current: WorkbenchSettings,
    target: Pick<SettingsInput, "pluginsDirectory" | "nodePath">,
  ) {
    return this.serial.run(async () => {
      const stored = await this.stored();
      if (!isDeepStrictEqual(current, this.effective(stored)))
        throw Error("原设置已变化，请重启工作台后重新核对");
      this.storage?.userData(this.dataPath);
      this.storage?.output(current.outputDirectory);
      const { pluginsDirectory, nodePath } = target;
      await atomicWrite(this.file, json({ ...stored, pluginsDirectory, nodePath }));
    });
  }
  async save(value: unknown): Promise<WorkbenchSettings> {
    return this.serial.run(async () => {
      const input = settingsInputSchema.parse(value);
      if (
        !isAbsolutePath(input.outputDirectory) ||
        !isAbsolutePath(input.pluginsDirectory)
      )
        throw new Error("请选择完整的本机目录路径");
      const { pluginsDirectory, outputDirectory, nodePath } = this.effective(input);
      if (!(await stat(pluginsDirectory)).isDirectory())
        throw new Error("插件位置不是目录");
      if (nodePath) {
        if (!isAbsolutePath(input.nodePath || nodePath))
          throw new Error("请选择 Node.js 程序的完整路径");
        const node = await stat(nodePath).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
        if (!node?.isFile())
          throw new Error("Node.js 程序不可用，未修改设置。请先恢复原程序：" + nodePath);
      }
      const stored = await this.stored(),
        previous = await this.read();
      this.storage?.userData(this.dataPath);
      this.storage?.output(outputDirectory);
      try {
        await mkdir(outputDirectory, { recursive: true });
        await access(outputDirectory, constants.R_OK | constants.W_OK);
      } catch (error) {
        throw new Error("测试输出目录不可用或不可写，请重新选择。", {
          cause: error,
        });
      }
      await atomicWrite(
        this.file,
        json({
          ...stored,
          ...input,
          pluginsDirectory,
          outputDirectory,
          outputDirectories: distinctDirectories([
            ...previous.outputDirectories,
            previous.outputDirectory,
            outputDirectory,
          ]),
        }),
      );
      return this.read();
    });
  }
}
