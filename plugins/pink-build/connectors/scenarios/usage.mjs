import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { openPink } from "../../dist/connectors/index.js";

// The next caller gets only observations. Never pass a Page or a live connection.
async function identify(target) {
  const session = await openPink({
    ...target,
    taskId: "identify-" + randomUUID(),
    signal: AbortSignal.timeout(120_000),
    attachOnly: true,
  });
  let settled = false;
  try {
    const { executable, project, windowId } = await session.verify(true);
    const { pid, startedAt } = session;
    settled = true;
    return { executable, project, windowId, pid, startedAt };
  } finally {
    await session.finish(settled);
  }
}

async function inspectWorkbench(target, expected) {
  const session = await openPink({
    ...target,
    taskId: "inspect-" + randomUUID(),
    signal: AbortSignal.timeout(120_000),
    attachOnly: true,
    onLaunch({ pid, startedAt }) {
      assert.equal(pid, expected.pid);
      assert.equal(startedAt, expected.startedAt);
    },
  });
  let settled = false;
  try {
    const { executable, project, windowId } = await session.verify(true);
    assert.equal(executable, expected.executable);
    assert.equal(project, expected.project);
    assert.equal(windowId, expected.windowId);
    const readyState = await session.page.evaluate(() => document.readyState);
    settled = true;
    return { mode: session.mode, readyState };
  } finally {
    await session.finish(settled);
  }
}

export async function inspectExistingPink(pink, project, port) {
  const target = { pink, project, port };
  const instance = await identify(target);
  const workbench = await inspectWorkbench(target, instance);
  return { instance, workbench };
}

const entry = process.argv[1];
if (
  import.meta.main ??
  (entry && existsSync(entry) && realpathSync(entry) === import.meta.filename)
) {
  const [pink, project, port] = process.argv.slice(2);
  if (!pink || !project) throw new Error("请提供 PinK 安装绝对路径、工程绝对路径和可选调试端口");
  const result = await inspectExistingPink(
    pink,
    project,
    port === undefined ? undefined : Number(port),
  );
  console.log(JSON.stringify(result, null, 2));
}
