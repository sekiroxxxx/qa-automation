import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../cli/index.js", import.meta.url));

test("published example previews offline and refuses a wrong or unverifiable PinK version", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "PinK 示例 "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const request = JSON.parse(
    await readFile(new URL("../../examples/configuration.json", import.meta.url), "utf8"),
  );
  const project = join(root, "project");
  const product = join(root, "resources/app/product.json");
  const input = join(root, "request.json");
  await mkdir(join(root, "resources/app"), { recursive: true });
  await mkdir(project);
  await writeFile(join(project, "package.json"), JSON.stringify({ pink: { version: "fixture" } }));
  await writeFile(join(root, "PinK.exe"), "offline fixture only");
  await writeFile(product, JSON.stringify({ pinkVersion: "1.2.3" }));
  async function preview(version?: string) {
    const target = { ...request.target, executable: root, projectPath: project, version };
    // Windows PowerShell can write a UTF-8 byte order mark.
    await writeFile(input, "\uFEFF" + JSON.stringify({ ...request, target }));
    const { stdout } = await exec(process.execPath, [cli, "preview", input, root]);
    return JSON.parse(stdout);
  }
  const plan = await preview("1.2.3");
  assert.equal(plan.canStart, true);
  assert.equal(plan.plannedSubmissions, 0);
  assert.equal(plan.expectedItems.length, 1);
  assert.equal(plan.expectedItems[0].platformId, "web-desktop");
  assert.deepEqual(
    plan.expectedItems[0].verification.checks.map((c: { id: string }) => c.id),
    ["readback", "restore"],
  );
  const native = JSON.parse(
    await readFile(join(root, "pink-build", plan.id, "preview.json"), "utf8"),
  );
  assert.equal(native.runtimeVerified, false);
  assert.equal(native.buildSubmitted, false);
  assert.deepEqual(native.startup.projectMarkers, ["pink"]);
  await assert.rejects(preview("1.2.4"), /预期版本.*1\.2\.4.*1\.2\.3/);
  await writeFile(product, "{}");
  await assert.rejects(preview("1.2.3"), /预期版本.*1\.2\.3.*无法确认/);
  assert.equal((await preview()).canStart, true);
  await writeFile(join(project, "package.json"), "{malformed");
  await assert.rejects(preview(), /工程清单不是有效 JSON.*package\.json/);
  await rm(join(project, "package.json"));
  await assert.rejects(preview(), /无法读取工程清单.*package\.json/);
  await rm(project, { recursive: true });
  await assert.rejects(preview(), /无法定位测试工程目录.*project/);
});
