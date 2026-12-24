// Exercise the renderer's actual IndexedDB transactions with an ephemeral origin.
import assert from "node:assert/strict";
import { test } from "node:test";
import { resolve } from "node:path";
import { chromium } from "playwright-core";
import { build } from "vite";

const root = resolve(import.meta.dirname, "..");
async function source() {
  const [bundle] = await build({
    root,
    configFile: false,
    logLevel: "error",
    publicDir: false,
    plugins: [
      {
        name: "storage-fixture",
        resolveId(id) {
          if (
            id === "qa-storage-fixture" ||
            /[\\/]qa-storage-fixture$/.test(id)
          )
            return "qa-storage-fixture";
        },
        load(id) {
          if (id !== "qa-storage-fixture") return;
          const exports = [
            "renderer/draftStore",
            "renderer/localDatabase",
            "renderer/browserStore",
            "renderer/browserRecovery",
            "renderer/browserBackup",
            "shared/model",
          ];
          return exports
            .map(
              (file) =>
                "export * from " +
                JSON.stringify(resolve(root, "src", file + ".ts")),
            )
            .join(";");
        },
      },
    ],
    build: {
      write: false,
      lib: {
        entry: "qa-storage-fixture",
        name: "qaStorage",
        formats: ["iife"],
      },
    },
  });
  const script = bundle.output.find((row) => row.type === "chunk").code;
  return script + "\nwindow.qaStorage = qaStorage;";
}
async function openPage(browser, code) {
  const page = await browser.newPage();
  await page.route("**/*", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<title>QA storage</title>",
    }),
  );
  await page.goto("https://qa-storage.invalid/");
  await page.addScriptTag({ content: code });
  return page;
}

test("W4: isolated upgrade, rollback, attachment recovery, concurrent conflict, clear and reload", async (t) => {
  const code = await source();
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CREATOR_TEST_BROWSER,
  });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const page = await openPage(context, code);
  const key = "build-round:creator-build:build:v2";
  const seed = await page.evaluate(async (key) => {
    const api = window.qaStorage;
    const collection = {
      pluginId: "creator-build",
      chainId: "build",
      id: "current",
      title: "QA",
      revision: "1",
      cases: [],
    };
    const item = {
      collection,
      pluginName: "Creator",
      target: {},
      definitions: [],
      stable: { familyId: "regression", revision: 7, source: "test" },
    };
    const state = api.emptyState();
    state.automationCollections.push(item);
    const draft = {
      collection,
      target: { launchMode: "direct", replaceAgcServiceConfig: true },
      preparationUses: [
        {
          requestId: "q",
          draftId: "current",
          targetItemId: "old",
          bindingRev: 1,
        },
      ],
    };
    await api.localTransaction(
      ["state", "drafts", "attachments"],
      "readwrite",
      "seed",
      (tx) => {
        tx.objectStore("state").put(state, "current");
        tx.objectStore("drafts").put({ revision: 8, value: draft }, key);
        tx.objectStore("attachments").put("YQ==", "i");
      },
    );
    const original = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      const result = original.apply(this, args);
      this.transaction.abort();
      return result;
    };
    let failed = false;
    try {
      await api.initializeDraftStore();
    } catch {
      failed = true;
    } finally {
      IDBObjectStore.prototype.put = original;
    }
    const absent = api.readStoredDraft(key) === null;
    await api.initializeDraftStore();
    const migrated = api.readStoredDraft(key);
    const initial = await api.initializeBrowserStore();
    const oldAttachment = await api.readBrowserAttachment("i");
    const exported = api.browserBackup(await api.readBrowserEnvelope());
    await api.saveBrowserState(initial, 0, { other: "Yg==" });
    const originalValues = await api.localTransaction(
      ["state", "attachments", "drafts"],
      "readonly",
      "legacy",
      (tx, ok) => {
        const state = tx.objectStore("state").get("current");
        const file = tx.objectStore("attachments").get("i");
        const draft = tx.objectStore("drafts").get(key);
        draft.onsuccess = () =>
          ok([
            state.result.revision,
            file.result,
            draft.result.revision,
            draft.result.value.target.replaceAgcServiceConfig,
          ]);
      },
    );
    await api.localTransaction(
      ["state", "attachments"],
      "readwrite",
      "old write",
      (tx) => {
        tx.objectStore("state").put(api.emptyState(), "current");
        tx.objectStore("attachments").clear();
      },
    );
    const now = await api.readBrowserEnvelope();
    await api.saveBrowserRecovery(JSON.stringify(now), null);
    const recovery = JSON.parse(await api.readBrowserRecovery());
    return {
      failed,
      absent,
      migrated: !!migrated.singleItem,
      grant: migrated.target.replaceAgcServiceConfig === true,
      oldAttachment,
      originalValues,
      backup: exported.schemaVersion,
      retained: recovery.state.automationCollections[0].stable.revision,
      files: now.files,
    };
  }, key);
  assert.deepEqual(seed, {
    failed: true,
    absent: true,
    migrated: true,
    grant: false,
    oldAttachment: "YQ==",
    originalValues: [0, "YQ==", 8, true],
    backup: 2,
    retained: 7,
    files: { other: "Yg==" },
  });
  const other = await openPage(context, code);
  await other.evaluate(() => window.qaStorage.initializeDraftStore());
  await page.evaluate(async (k) => {
    const d = window.qaStorage;
    d.writeStoredDraft(k, null);
    await d.awaitDraftWrite(k);
  }, key);
  await assert.rejects(
    other.evaluate(async (k) => {
      const d = window.qaStorage;
      d.writeStoredDraft(k, d.readStoredDraft(k));
      await d.awaitDraftWrite(k);
    }, key),
    /保存草稿/,
  );
  await page.reload();
  await page.addScriptTag({ content: code });
  const after = await page.evaluate(async (k) => {
    const d = window.qaStorage;
    await d.initializeDraftStore();
    const retired = d.detachedPreparations(k);
    await d.acknowledgeDetachedPreparation(k, retired[0].releaseId);
    return [
      d.readStoredDraft(k),
      retired[0].requestId,
      d.detachedPreparations(k).length,
    ];
  }, key);
  assert.deepEqual(after, [null, "q", 0]);
});
