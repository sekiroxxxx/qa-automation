import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import type { Builder } from "./builder.js";
import { CaseForm } from "./case-form.js";
import { readForm } from "./configuration-page.js";

// Simulate the queried Builder root, not document.body. Only the click port can change a value.
function application() {
  const visible = { getClientRects: () => [{}] };
  const field = (key: string, value: string | boolean) => ({
    ...visible,
    id: 'field-["common","' + key + '"]',
    type: typeof value === "boolean" ? "checkbox" : "text",
    value: typeof value === "string" ? value : "on",
    checked: value === true,
    disabled: false,
    indeterminate: false,
    getAttribute: (name: string) => (name === "aria-label" ? key : null),
    hasAttribute: () => false,
  });
  const fields = [
    field("name", "QA"),
    field("outputName", "desktop"),
    field("buildPath", "build"),
    field("debug", true),
    field("md5Cache", false),
    field("mangleProperties", true),
  ];
  const page = {
    ...visible,
    querySelector: (selector: string) =>
      selector === ".builder-workflow-title strong"
        ? { textContent: "Web Desktop" }
        : selector === ".builder-back-button"
          ? visible
          : null,
    querySelectorAll: (selector: string) =>
      fields.filter((input) => selector === `.builder-application-form input[id='${input.id}']`),
  };
  const find = (selector: string) =>
    fields.filter(
      (input) =>
        selector ===
          `.builder-application-page .builder-application-form input[type="${input.type}"][id='${input.id}']`,
    );
  const root = {
    querySelector: (selector: string) => find(selector)[0] ?? null,
    querySelectorAll: (selector: string) =>
      selector === ".builder-application-page" ? [page] : find(selector),
    defaultView: { getComputedStyle: () => ({ visibility: "visible", pointerEvents: "auto" }) },
  };
  const clicks: string[] = [];
  const builder = {
    caseDom: (fn: Function, ...args: unknown[]) =>
      runInNewContext(`(${fn})(root, ...args)`, { root, args, CSS: { escape: String } }),
    click: (kind: string, selector: string) => {
      assert.equal(kind, "case-control");
      const input = root.querySelector(selector);
      assert.ok(input && !input.disabled);
      clicks.push(input.id);
      fields[fields.indexOf(input)] = { ...input, checked: !input.checked };
      return Date.now();
    },
  } as unknown as Builder;
  const form = new CaseForm(builder, "web-desktop", new AbortController().signal);
  return { fields, clicks, form, view: () => readForm(root as unknown as Document) };
}

test("the original dialog still reads data-option-key fields and ARIA checkboxes", () => {
  const visible = { getClientRects: () => [{}] };
  const rows = ["name", "buildPath", "debug"].map((key) => {
    const row = {
      ...visible,
      hasAttribute: () => true,
      getAttribute: () => key,
      querySelector: () => ({ textContent: key }),
      querySelectorAll: () =>
        (key === "buildPath" ? ["build", "out"] : ["QA"]).map((value) => ({
          closest: (): unknown => row,
          tagName: "INPUT",
          type: "text",
          value,
          getAttribute: (attr: string) =>
            key === "debug"
              ? ({ role: "checkbox", "aria-checked": "true" } as Record<string, string>)[attr]
              : null,
        })),
    };
    return row;
  });
  const dialog = {
    ...visible,
    querySelectorAll: (s: string) => (s === "[data-option-key]" ? rows : []),
  };
  const root = {
    querySelector: () => ({
      parentElement: {
        parentElement: dialog,
        querySelector: () => ({ textContent: "Web Desktop" }),
      },
    }),
    defaultView: { getComputedStyle: () => ({ visibility: "visible" }) },
  };
  const view = readForm(root as unknown as Document);
  assert.equal(view.state, "form");
  assert.equal(view.title, "Web Desktop");
  assert.equal(view.fields[2].controls[0].value, true);
});

test("application form reads native checked state and preserves path/output control order", () => {
  const { fields, view } = application();
  const page = view();
  assert.equal(page.state, "form");
  assert.equal(page.title, "Web Desktop");
  assert.deepEqual(
    page.fields.map((f) => [f.key, f.controls.map((c) => c.value)]),
    [
      ["name", ["QA"]],
      ["buildPath", ["build", "desktop"]],
      ["debug", [true]],
      ["md5Cache", [false]],
    ],
  );
  fields.splice(1, 1);
  assert.equal(view().state, "awaiting-fields");
});

test("application checkboxes re-resolve on set and restore after the form rerenders", async () => {
  const { form, clicks } = application();
  assert.equal((await form.read("outputName")).value, "desktop");
  for (const key of ["debug", "md5Cache"]) {
    const before = await form.read(key);
    assert.equal(before.kind, "boolean");
    assert.equal(before.value, key === "debug");
    assert.equal(await form.set(key, before.value), false);
    assert.equal(await form.set(key, !before.value), true);
    assert.equal((await form.read(key)).value, !before.value);
    await form.restoreControl(key, before);
    assert.equal((await form.read(key)).value, before.value);
  }
  assert.equal(clicks.length, 4);
});

test("missing, disabled, mixed and duplicate application controls never trigger a click", async () => {
  const { fields, clicks, form, view } = application();
  assert.equal(await form.inspect("mangleProperties"), null);
  const debug = fields[3];
  debug.disabled = true;
  await assert.rejects(form.set("debug", false), /被禁用/);
  debug.indeterminate = true;
  assert.equal(await form.inspect("debug"), null);
  debug.indeterminate = false;
  fields.push({ ...debug });
  assert.throws(view, /不唯一/);
  await assert.rejects(form.inspect("debug"), /不唯一/);
  assert.equal(clicks.length, 0);
});

test("scene list compares total rows against .builder-scene-selection small when partially selected", async () => {
  const visible = { getClientRects: () => [{}] };
  const listSelector =
    ".builder-application-page .builder-application-form .builder-scene-field .builder-scene-list";
  const makeRow = (name: string, checked: boolean, isHome: boolean) => ({
    querySelector: (selector: string) => {
      if (selector === 'input[type="checkbox"]')
        return { checked, indeterminate: false };
      if (selector === "label > span:last-child") return { textContent: name };
      if (selector === '.builder-scene-home[aria-pressed="true"]')
        return isHome ? {} : null;
      return null;
    },
  });
  const rows = [makeRow("scene-2d", true, true), makeRow("scene", false, false)];
  let totalBadge = "2";
  const box = {
    querySelector: (selector: string) =>
      selector === 'input[type="search"]'
        ? { value: "" }
        : selector === ".builder-scene-selection small"
          ? { textContent: totalBadge }
          : null,
  };
  const list = {
    ...visible,
    closest: (selector: string) => (selector === ".builder-scene-box" ? box : null),
    getAttribute: (name: string) => (name === "aria-busy" ? "false" : null),
    querySelectorAll: (selector: string) => (selector === ".builder-scenes > li" ? rows : []),
  };
  const root = {
    querySelector: (selector: string) =>
      selector === "#builder-start-scene .builder-select-value"
        ? { textContent: "scene-2d" }
        : null,
    querySelectorAll: (selector: string) => (selector === listSelector ? [list] : []),
    defaultView: { getComputedStyle: () => ({ visibility: "visible", pointerEvents: "auto" }) },
  };
  const builder = {
    caseDom: (fn: Function, ...args: unknown[]) =>
      runInNewContext(`(${fn})(root, ...args)`, { root, args, CSS: { escape: String } }),
  } as unknown as Builder;
  const form = new CaseForm(builder, "web-desktop", new AbortController().signal);

  const startScene = await form.inspect("startScene");
  assert.equal(startScene?.value, "scene-2d");
  assert.equal(startScene?.sceneLabels, true);
  const scenes = await form.inspect("scenes");
  assert.deepEqual(Array.isArray(scenes?.value) ? [...scenes.value] : scenes?.value, ["scene-2d"]);
  assert.equal(scenes?.sceneLabels, true);

  totalBadge = "3";
  assert.equal(await form.inspect("startScene"), null);
  assert.equal(await form.inspect("scenes"), null);
});
