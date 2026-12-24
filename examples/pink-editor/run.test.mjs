import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { run } from "./run.mjs";

const scene = "db://assets/selfcheck.scene";
const assets = "db://assets";
const uuid = "67342b60-b0c8-43b6-a1d1-0a801a972819";
const wrong = "00000000-0000-0000-0000-000000000000";

async function fixture(t, options = {}) {
  const project = await mkdtemp(join(tmpdir(), "pink-editor-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  await mkdir(join(project, "assets"));
  const file = join(project, "assets", "selfcheck.scene");
  await writeFile(file, "[]");
  await writeFile(file + ".meta", JSON.stringify({ importer: "scene", uuid }));
  const events = [];
  let selected = options.initial ?? scene;
  const tree = {
    async read(url) {
      return {
        selected: [selected],
        focused: selected === url,
        label: url === scene ? (options.label ?? "selfcheck") : "assets",
        uuid: url === scene ? (options.uuid ?? uuid) : "assets",
      };
    },
    async click(from, to) {
      assert.equal(selected, from);
      events.push(to);
      if (options.interrupt && to === assets) {
        selected = to;
        throw Error("中途断言被打断");
      }
      if (to !== options.ignore) selected = to;
    },
    async close() {
      events.push("close");
      if (options.closeError) throw Error("断开失败");
    },
  };
  const connect = async (args) => {
    assert.equal(args.attachOnly, true);
    assert.equal(args.project, project);
    if (options.block) throw Object.assign(Error("弹窗阻塞"), { code: "workbench-dialog" });
    return {
      mode: "attached",
      pid: 123,
      startedAt: "stamp",
      identity: { windowId: 1, project },
      async finish(settled) {
        events.push(["finish", settled]);
        if (!settled) throw Error("未确认交接");
      },
    };
  };
  const { file: evidence, report } = await run(
    { project, pink: "/mock/PinK.app", expectUuid: options.expectUuid },
    { connect, treeFor: async () => tree, output: project },
  );
  const saved = JSON.parse(await readFile(evidence, "utf8"));
  assert.equal(saved.taskId, report.taskId);
  return { saved, events };
}

test("先选根再选场景，核对文件名和 meta，确认恢复后才释放", async (t) => {
  const { saved, events } = await fixture(t, { label: "selfcheck.scene" });
  assert.equal(saved.status, "pass");
  assert.equal(saved.expected.uuid, uuid);
  assert.deepEqual(saved.root.selected, [assets]);
  assert.deepEqual(saved.actual.selected, [scene]);
  assert.equal(saved.restored, true);
  assert.equal(saved.finish, "released");
  assert.deepEqual(events, [assets, scene, "close", ["finish", true]]);
});

test("仅替换预期 UUID，操作与恢复不变，确实得到失败", async (t) => {
  const { saved, events } = await fixture(t, { expectUuid: wrong });
  assert.equal(saved.status, "fail");
  assert.equal(saved.expected.metaUuid, uuid);
  assert.equal(saved.expected.uuid, wrong);
  assert.equal(saved.actual.uuid, uuid);
  assert.deepEqual(saved.checks, { selected: true, label: true, uuid: false });
  assert.deepEqual(events, [assets, scene, "close", ["finish", true]]);
});

test("界面自身的错误不会变成预期", async (t) => {
  const { saved } = await fixture(t, { uuid: wrong, label: "other" });
  assert.equal(saved.status, "fail");
  assert.deepEqual(saved.checks, { selected: true, label: false, uuid: false });
});

test("初态不符不输入，原地不动不能通过", async (t) => {
  const initial = await fixture(t, { initial: assets });
  assert.equal(initial.saved.phase, "initial");
  assert.deepEqual(initial.events, ["close", ["finish", true]]);
  const unchanged = await fixture(t, { ignore: assets });
  assert.equal(unchanged.saved.status, "error");
  assert.equal(unchanged.saved.phase, "select-root");
  assert.equal(unchanged.saved.restored, true);
});

test("切走后异常仍恢复，原错误保留", async (t) => {
  const { saved, events } = await fixture(t, { interrupt: true });
  assert.equal(saved.status, "error");
  assert.equal(saved.error.message, "中途断言被打断");
  assert.equal(saved.restored, true);
  assert.deepEqual(events, [assets, scene, "close", ["finish", true]]);
});

test("恢复或断开未确认，保留两处错误并拒绝交接", async (t) => {
  for (const option of [{ ignore: scene, interrupt: true }, { closeError: true }]) {
    const { saved, events } = await fixture(t, option);
    assert.equal(saved.status, "error");
    assert.ok(saved.restoreError || saved.closeError);
    assert.equal(saved.finishError.message, "未确认交接");
    assert.deepEqual(events.at(-1), ["finish", false]);
  }
});

test("接入受阻也有证据", async (t) => {
  const { saved, events } = await fixture(t, { block: true });
  assert.equal(saved.status, "error");
  assert.equal(saved.phase, "attach");
  assert.equal(saved.error.code, "workbench-dialog");
  assert.deepEqual(events, []);
});
