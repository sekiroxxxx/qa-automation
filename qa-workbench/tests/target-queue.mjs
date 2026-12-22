import { launchWorkbench } from "./automation-navigation.mjs";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, copyFile, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
const root = await mkdtemp(join(tmpdir(), "qa-target-queue-")),
  pkgDir = join(root, "plugins", "sample");
await mkdir(pkgDir, { recursive: true });
await writeFile(
  join(pkgDir, "qa-plugin.json"),
  JSON.stringify({ id: "sample-queue", entry: "plugin.mjs" }),
);
await copyFile(
  join(import.meta.dirname, "fixtures/target-queue.mjs"),
  join(pkgDir, "plugin.mjs"),
);
let app = await launchWorkbench(root);
try {
  let page = await app.firstWindow();
  page.setDefaultTimeout(8000);
  const button = (name) => page.getByRole("button", { name, exact: true });
  await page.getByText("读取可用目标", { exact: true }).first().click();
  await button("读取可用目标").click();
  await button("加入队列 · 样例 B").click();
  const fields = page.getByLabel("目标名称", { exact: true });
  assert.deepEqual(await fields.evaluateAll((xs) => xs.map((x) => x.value)), [
    "A",
    "B",
  ]);
  await button("上移").last().click();
  assert.deepEqual(await fields.evaluateAll((xs) => xs.map((x) => x.value)), [
    "B",
    "A",
  ]);
  await button("预览接入队列").click();
  await button("开始接入").waitFor();
  await fields.first().fill("B 调整");
  assert.equal(await button("开始接入").count(), 0);
  await button("预览接入队列").click();
  await button("开始接入").click();
  const row = (n) => page.locator(".queue-result").nth(n);
  await row(0).getByRole("button", { name: "交给 QA" }).click();
  await row(0).getByText("已交接", { exact: true }).waitFor();
  await row(1).getByText("待启动", { exact: true }).waitFor();
  await row(0).getByRole("button", { name: "继续队列" }).click();
  await row(1).getByText("已接入", { exact: true }).waitFor();
  const task = await page.evaluate(
    async () => (await window.qa.listTasks()).tasks[0],
  );
  const ref = { pluginId: task.pluginId, taskId: task.id };
  assert.notEqual(
    task.requestedTarget.destinations[0].rowId,
    task.requestedTarget.destinations[1].rowId,
  );
  await assert.rejects(
    page.evaluate(
      async ({ ref, task }) => {
        const { host } = await window.qa.taskDetail(ref);
        return window.qa.taskAction(
          ref,
          {
            requestId: crypto.randomUUID(),
            actionId: "close",
            targetId: task.requestedTarget.destinations[0].rowId,
          },
          { hostId: host.hostId, requestId: task.requestId },
        );
      },
      { ref, task },
    ),
    /过期|可用|未开放该项操作/,
  );
  await row(1).getByRole("button", { name: "关闭此项" }).click();
  await row(1).getByText("已关闭", { exact: true }).waitFor();
  await app.close();
  await rename(pkgDir, join(root, "removed-package"));
  app = await launchWorkbench(root);
  page = await app.firstWindow();
  await page.getByRole("button", { name: /自动化测试/ }).click();
  await page.getByRole("button", { name: "测试记录", exact: true }).waitFor();
  await button("切换业务链路").click();
  await page
    .getByRole("dialog", { name: "切换业务链路" })
    .getByText("当前没有可用的执行器链路。")
    .waitFor();
  assert.equal(
    await page.locator('[data-chain="sample-queue:verify"]').count(),
    0,
  );
  await page.keyboard.press("Escape");
  await button("测试记录").click();
  await page.locator("button.run-row").filter({ hasText: "样例接入" }).click();
  await row(0).getByText("已交接", { exact: true }).waitFor();
  await row(1).getByText("已关闭", { exact: true }).waitFor();
  assert.equal(await button("继续队列").count(), 0);
  const record = await page.evaluate(
    async (ref) => (await window.qa.taskDetail(ref)).record,
    ref,
  );
  assert.equal(record.preview.plannedSubmissions, 0);
  assert.deepEqual(
    record.task.actualTarget.destinations.map((item) => item.label),
    ["B 调整", "A"],
  );
  console.log(
    JSON.stringify({
      passed: true,
      evidenceRoot: root,
      scope:
        "fixture IPC, list/select, reorder, handoff, explicit continue, stale action, closure, archive after removal",
    }),
  );
} finally {
  await app.close();
}
