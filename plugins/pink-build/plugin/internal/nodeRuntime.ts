import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { requireNodeVersion } from "../../connectors/node-version.js";

const exec = promisify(execFile);

export async function verifyNodeRuntime(node: string) {
  const { stdout } = await exec(node, ["--version"], { windowsHide: true }).catch(
    (error: Error) => {
      throw new Error("无法启动指定的 Node.js：" + error.message);
    },
  );
  requireNodeVersion(stdout.trim().replace(/^v/, ""));
}
