import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { openTree, root } from "./asset-tree.mjs";

async function expectedScene(project, asset, override) {
  if (!/^[^/\\:]+\.scene$/.test(asset)) throw Error("请指定 assets 根目录下的 .scene 文件名");
  const path = join(project, "assets", asset);
  if (!(await stat(path)).isFile()) throw Error("场景文件不存在");
  const meta = JSON.parse(await readFile(path + ".meta", "utf8"));
  if (meta.importer !== "scene" || typeof meta.uuid !== "string" || !meta.uuid.trim())
    throw Error("场景 .meta 缺少 scene 导入器或 UUID");
  return {
    url: `${root}/${asset}`,
    labels: [asset.slice(0, -6), asset],
    metaUuid: meta.uuid,
    uuid: override ?? meta.uuid,
  };
}

function selectedOnly(state, url) {
  return state.selected.length === 1 && state.selected[0] === url && state.focused;
}

async function exercise(tree, report) {
  const { url, labels, uuid, metaUuid } = report.expected;
  report.phase = "initial";
  report.before = await tree.read(url);
  if (!selectedOnly(report.before, url)) throw Error("请在资源树中单击目标场景后再运行");
  await tree.read(root); // Check that the root is also visible before changing selection.
  report.phase = "select-root";
  report.restored = false;
  try {
    await tree.click(url, root);
    report.root = await tree.read(root);
    if (!selectedOnly(report.root, root)) throw Error("未观察到单选 assets 根行");
    report.phase = "select-scene";
    await tree.click(root, url);
    const actual = await tree.read(url);
    report.actual = actual;
    report.checks = {
      selected: selectedOnly(actual, url),
      label: labels.includes(actual.label),
      uuid: actual.uuid === metaUuid && actual.uuid === uuid,
    };
  } finally {
    try {
      const state = await tree.read(url);
      report.after = state;
      if (state.selected.length === 1 && state.selected[0] === root) {
        await tree.click(root, url);
        report.after = await tree.read(url);
      }
      report.restored = selectedOnly(report.after, url) && report.after.uuid === report.before.uuid;
      if (!report.restored) throw Error("未确认恢复原场景选择");
    } catch (error) {
      report.restoreError = error.message;
    }
  }
}

const results = resolve(import.meta.dirname, "../../results");

export async function run(
  { pink, project, port = 9222, asset = "selfcheck.scene", expectUuid },
  { connect, treeFor = openTree, output = results } = {},
) {
  const taskId = "pink-editor-" + randomUUID();
  const directory = join(output, taskId);
  await mkdir(directory, { recursive: true });
  const file = join(directory, "result.json");
  const report = {
    taskId,
    started: new Date().toISOString(),
    pink,
    project,
    port,
    asset,
    phase: "fixture",
    status: "error",
    finish: "no-session",
  };
  let session, tree;
  try {
    report.expected = await expectedScene(project, asset, expectUuid);
    report.phase = "attach";
    const openPink =
      connect ?? (await import("../../plugins/pink-build/dist/connectors/index.js")).openPink;
    session = await openPink({
      pink,
      project,
      port,
      taskId,
      attachOnly: true,
      signal: AbortSignal.timeout(120000),
    });
    const { mode, pid, startedAt, identity } = session;
    report.instance = { mode, pid, startedAt, identity };
    report.phase = "asset-tree";
    tree = await treeFor(session);
    await exercise(tree, report);
    report.phase = "assert";
    report.status = Object.values(report.checks).every(Boolean) ? "pass" : "fail";
  } catch (error) {
    report.error = { message: error.message, code: error.code };
  } finally {
    if (tree) {
      try {
        await tree.close();
      } catch (error) {
        report.closeError = error.message;
      }
    }
    if (session) {
      report.settled = report.restored !== false && !report.closeError;
      try {
        await session.finish(report.settled);
        report.finish = report.settled ? "released" : "unresolved";
      } catch (error) {
        report.finish = "unresolved";
        report.finishError = { message: error.message, code: error.code };
      }
      if (report.finish !== "released") report.status = "error";
    }
    report.ended = new Date().toISOString();
    await writeFile(file, JSON.stringify(report, null, 2) + "\n");
  }
  return { file, report };
}

const entry = process.argv[1];
if (
  import.meta.main ??
  (entry && existsSync(entry) && realpathSync(entry) === import.meta.filename)
) {
  const {
    values,
    positionals: [pink, project, ...extra],
  } = parseArgs({
    allowPositionals: true,
    options: { port: { type: "string" }, asset: { type: "string" }, "expect-uuid": { type: "string" } },
  });
  if (!pink || !project || extra.length)
    throw Error(
      "用法：node examples/pink-editor/run.mjs <PinK> <工程> [--port 9222] [--asset selfcheck.scene] [--expect-uuid UUID]",
    );
  const { file, report } = await run({
    pink,
    project,
    port: Number(values.port ?? 9222),
    asset: values.asset,
    expectUuid: values["expect-uuid"],
  });
  console.log(report.status, file);
  if (report.status !== "pass") {
    for (const message of [
      report.error?.message,
      report.checks,
      report.restoreError,
      report.closeError,
      report.finishError?.message,
    ]) {
      if (message) console.error(message);
    }
    process.exitCode = report.status === "fail" ? 1 : 2;
  }
}
