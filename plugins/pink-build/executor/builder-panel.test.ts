import { scenePathForLabel } from "./build-steps-runtime.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { builderDocument } from "./cdp.js";
import { readSuccessCard, readTaskBatch } from "./history-page.js";
import { readStageUi } from "./stage-ui.js";

const visible = { getClientRects: () => [{}] };
test("Builder reads the visible panel and keeps document observation during a transition", () => {
  const win = {};
  const hosts = [false, true].map((shown) => ({
    shadowRoot: {
      getElementById: () => shown ? "active-id" : "stale-id",
      querySelector: (query: string) =>
        query === ".builder-panel-root" ? { getClientRects: () => shown ? [{}] : [] } : shown ? "active" : "stale",
    },
  }));
  const doc = {
    defaultView: win,
    querySelectorAll: () => hosts,
    querySelector: () => "old-ui",
    getElementById: () => "old-id",
  } as unknown as Document;
  assert.equal(builderDocument(doc).querySelector("button"), "active");
  assert.equal(builderDocument(doc).getElementById("choices"), "active-id");
  hosts.push(hosts[1]);
  const transition = builderDocument(doc);
  assert.equal(transition.defaultView, win);
  assert.throws(() => transition.querySelector("button"), /不唯一/);
  hosts.length = 0;
  assert.equal(builderDocument(doc).querySelector("button"), "old-ui");
  assert.equal(builderDocument(doc).getElementById("choices"), "old-id");
});

test("a modern history card must match native task, platform, output and visible success status", () => {
  const status = { ...visible, innerText: "✓ 成功", classList: { contains: (name: string) => name === "history-status-success" } };
  const toggle = { ...visible, innerText: "构建 12:34:56", getAttribute: () => "true" };
  const makeRow = (id: string) => ({
    ...visible,
    getAttribute: () => id,
    closest: () => ({ querySelector: () => toggle }),
    querySelector: () => ({ textContent: "Web 桌面端 - web-desktop" }),
    querySelectorAll: () => [status],
  });
  const rows = [makeRow("old"), makeRow("new")];
  const doc = { querySelector: () => visible, querySelectorAll: () => rows } as unknown as Document;
  const check = (id: string, output = "web-desktop") =>
    readSuccessCard(doc, output, "Web 桌面端", undefined, id);
  assert.equal(readTaskBatch(doc, 0, "new")?.expanded, true);
  assert.equal(check("new").status, "成功");
  assert.equal(check("new", "wrong").matches, 0);
  assert.equal(check("absent").matches, 0);
  status.getClientRects = () => [];
  assert.equal(check("new").status, undefined);
  rows.push(makeRow("new"));
  assert.throws(() => check("new"), /重复任务/);
  assert.throws(() => readTaskBatch(doc, 0, "new"), /重复任务/);
});

test("modern Build and Run stay separate and combined actions are not inferred", () => {
  const buttons = ["build", "run"].map((id) => ({
    ...visible, dataset: { buildAction: id }, innerText: id, disabled: id === "run", closest: () => null,
  }));
  const link = { ...visible, disabled: false, closest: () => null };
  const groups = buttons.map((button, index) => ({ ...visible, contains: (el: unknown) => el === button || (index === 1 && el === link) }));
  const bar = { ...visible, querySelectorAll: (selector: string) =>
    selector === "button[data-build-action]" ? buttons : selector === ".build-button-group" ? groups : [link] };
  const doc = {
    querySelector: () => null, querySelectorAll: () => [bar],
    defaultView: { getComputedStyle: () => ({ visibility: "visible" }) },
  } as unknown as Document;
  const view = readStageUi(doc);
  assert.deepEqual(view.groups, [["build"], ["run"]]);
  assert.deepEqual(view.buttons.map(b => b.disabled), [false, true]);
  groups.pop();
  assert.throws(() => readStageUi(doc), /阶段组合/);
});

test("a displayed scene name requires exactly one matching project resource", () => {
  const first = { path: "db://assets/sub/selfcheck.scene", uuid: "a" };
  const second = { path: "db://assets/selfcheck.scene", uuid: "b" };
  assert.equal(scenePathForLabel("selfcheck", [first]), first.path);
  assert.throws(() => scenePathForLabel("wrong", [first]), /无法唯一/);
  assert.throws(() => scenePathForLabel("selfcheck", [first, second]), /无法唯一/);
});
