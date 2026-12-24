import { readFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { createPlugin } from "../plugin/index.js";
import { requestSchema } from "@qa/automation-contracts";
import { requireNodeVersion } from "../connectors/node-version.js";

requireNodeVersion();

const [command, input, output = "results"] = process.argv.slice(2);
const plugin = await createPlugin({
  dataDirectory: resolve(output),
  outputDirectory: join(resolve(output), "pink-build"),
  nodePath: process.execPath,
});
if (command === "describe") console.log(JSON.stringify(await plugin.describe(), null, 2));
else if (["preview", "run"].includes(command) && input) {
  const preview = await plugin.preview(
    requestSchema.parse(JSON.parse((await readFile(input, "utf8")).replace(/^\uFEFF/, ""))),
  );
  console.log(JSON.stringify(preview, null, 2));
  if (command === "run") {
    const task = await plugin.start(preview.id);
    const stop = () => {
      void plugin.stop(task.id).catch((error) => console.error("停止请求未完成：", String(error)));
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    while (true) {
      const detail = await plugin.detail(task.id);
      console.log(JSON.stringify(detail.task));
      if (["finished", "unknown"].includes(detail.task.lifecycle)) {
        process.exitCode = detail.task.outcome === "passed" ? 0 : 1;
        break;
      }
      await new Promise((r) => setTimeout(r, 800));
    }
  }
} else
  throw new Error("用法：describe | preview <request.json> [output] | run <request.json> [output]");
