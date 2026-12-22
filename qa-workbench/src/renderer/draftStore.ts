import {
  localStores,
  localTransaction,
  PersistenceError,
} from "./localDatabase";

import {
  detachedOnReplace,
  draftStorageKey,
  loadDraftRows,
  type StoredDraft as DraftRow,
} from "../domain/automation/creatorDraftStorage";
import type { PreparationUse } from "../domain/automation/buildDraft";

// A normal reload retains this renderer's unconsumed material selections.
// A new session, including a rollback from another app version, must not
// silently reuse a permission from a previous launch.
function draftOwner() {
  const id = crypto.randomUUID();
  try {
    const key = "qa.creator.draft-window.v1";
    const previous = sessionStorage.getItem(key);
    if (
      previous &&
      performance
        .getEntriesByType("navigation")
        .some(
          (entry) => (entry as PerformanceNavigationTiming).type === "reload",
        )
    )
      return previous;
    sessionStorage.setItem(key, id);
  } catch {
    /* No storage means no permission reuse across reloads. */
  }
  return id;
}
const owner = draftOwner();
const detached = new Map<string, PreparationUse[]>();
const invalid = new Set<string>();
const sources = new Map<string, DraftRow["source"]>();
const values = new Map<string, unknown>();
const versions = new Map<string, number>();
const generations = new Map<string, number>();
const queues = new Map<string, Promise<void>>();
const pending = new Map<string, boolean>();
const failures = new Map<
  string,
  { error: PersistenceError; critical: boolean }
>();
const listeners = new Set<() => void>();
let revision = 0;
let initialization: Promise<void> | undefined;
let loaded = false;
let resolveDrafts: () => void;
export const draftsReady = new Promise<void>((resolve) => {
  resolveDrafts = resolve;
});
function changed() {
  revision++;
  listeners.forEach((listener) => listener());
}
export const draftRevision = () => revision;
export function subscribeDrafts(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function initializeDraftStore() {
  initialization ||= localTransaction<ReturnType<typeof loadDraftRows>>(
    [localStores.drafts],
    "readwrite",
    "读取草稿",
    (transaction, result, fail) => {
      const rows = new Map<string, DraftRow>();
      const store = transaction.objectStore(localStores.drafts);
      const request = store.openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (cursor) {
          rows.set(String(cursor.key), cursor.value);
          cursor.continue();
          return;
        }
        try {
          result(loadDraftRows(rows, owner, (key, row) => store.put(row, key)));
        } catch (error) {
          fail(error);
        }
      };
    },
  )
    .then((snapshot) => {
      for (const [key, row] of snapshot.current) {
        if (row.detached?.length) detached.set(key, row.detached);
        sources.set(key, row.source);
        versions.set(key, row.revision);
        if (row.value != null) values.set(key, row.value);
      }
      for (const [key, error] of snapshot.invalid) {
        invalid.add(key);
        failures.set(key, {
          error: new PersistenceError(
            "读取原草稿，请核对原件或明确放弃后再编辑",
            error,
          ),
          critical: false,
        });
      }
      loaded = true;
      resolveDrafts();
      changed();
    })
    .catch((error: PersistenceError) => {
      // Never publish a partially migrated snapshot.
      initialization = undefined;
      throw error;
    });
  return initialization;
}
export function readStoredDraft(key: string) {
  return values.get(key) ?? null;
}
export function storedDraftKeys(prefix: string) {
  return [...values.keys()].filter((key) => key.startsWith(prefix));
}
export function draftPending(key: string) {
  return pending.has(key);
}
// A synchronous write only queued the IndexedDB transaction. Before invoking
// an external operation, require the current draft (or its successor) on disk.
export async function awaitDraftWrite(key: string) {
  while (queues.has(key)) await queues.get(key);
  const error = draftFailure(key);
  if (error) throw error;
  if (!loaded || draftPending(key))
    throw new Error("草稿尚未保存，未发起操作。");
}
export function draftFailure(key: string) {
  return failures.get(key)?.error;
}
export function unreadableDraft(key: string) {
  return invalid.has(key);
}
export function detachedPreparations(key: string): readonly PreparationUse[] {
  return detached.get(key) ?? [];
}
export function preparationDraftKeys() {
  const keys = new Set(detached.keys());
  for (const [key, value] of values)
    if (
      value &&
      typeof value === "object" &&
      "preparationUses" in value &&
      Array.isArray(value.preparationUses) &&
      value.preparationUses.length
    )
      keys.add(key);
  return keys;
}
export async function acknowledgeDetachedPreparation(
  key: string,
  releaseId: string,
) {
  await awaitDraftWrite(key);
  const pendingUses = detached.get(key);
  if (!pendingUses?.some((use) => use.releaseId === releaseId)) return;
  detached.set(
    key,
    pendingUses.filter((use) => use.releaseId !== releaseId),
  );
  const problem = writeStoredDraft(key, readStoredDraft(key));
  if (problem) throw new Error(problem);
  await awaitDraftWrite(key);
}
export function hasPendingContent() {
  return (
    [...pending.values()].some(Boolean) ||
    [...failures.values()].some((failure) => failure.critical)
  );
}

export function writeStoredDraft(
  key: string,
  value: unknown,
  critical = true,
  discardUnreadable = false,
): string {
  if (!loaded) return "草稿尚未读取，当前操作未保存。";
  if (invalid.has(key) && !(discardUnreadable && value == null))
    return draftFailure(key)?.message ?? "原草稿无法核实，未覆盖。";
  if (
    value == null &&
    !values.has(key) &&
    !versions.has(key) &&
    !queues.has(key) &&
    !invalid.has(key)
  )
    return "";
  const retired = detachedOnReplace(key, values.get(key), value);
  if (retired.length) {
    const combined = new Map(
      detachedPreparations(key).map((use) => [use.requestId, use]),
    );
    for (const use of retired)
      if (!combined.has(use.requestId)) combined.set(use.requestId, use);
    detached.set(key, [...combined.values()]);
  }
  const pendingUses = detached.get(key);
  if (value == null) values.delete(key);
  else values.set(key, value);
  const generation = (generations.get(key) || 0) + 1;
  generations.set(key, generation);
  let snapshot: unknown;
  try {
    snapshot = structuredClone(value ?? null);
  } catch (cause) {
    const error = new PersistenceError("保存草稿", cause, value);
    failures.set(key, { error, critical });
    changed();
    return error.message;
  }
  pending.set(key, critical);
  failures.delete(key);
  const previous = queues.get(key) || Promise.resolve();
  const next = previous
    .then(async () => {
      if (snapshot != null && generations.get(key) !== generation) return;
      const updated = await localTransaction<number>(
        [localStores.drafts],
        "readwrite",
        value == null ? "清除草稿" : "保存草稿",
        (transaction, result, fail) => {
          const store = transaction.objectStore(localStores.drafts);
          const physical = draftStorageKey(key);
          const request = store.get(physical);
          request.onsuccess = () => {
            if (
              discardUnreadable &&
              invalid.has(key) &&
              request.result !== undefined
            ) {
              fail(new Error("新版已保存草稿无法核实，保留原记录。"));
              return;
            }
            const current =
              (request.result as DraftRow | undefined)?.revision || 0;
            if (current !== (versions.get(key) || 0)) {
              fail(
                new Error(
                  "草稿已在其他窗口更新，当前输入仍保留，请刷新后处理。",
                ),
              );
              return;
            }
            try {
              const next: DraftRow = { revision: current + 1, value: snapshot };
              if (physical !== key) {
                next.owner = owner;
                next.source = sources.get(key);
                if (pendingUses?.length) next.detached = pendingUses;
              }
              store.put(next, physical);
              result(current + 1);
            } catch (error) {
              fail(error);
            }
          };
        },
        snapshot,
      );
      versions.set(key, updated);
      if (snapshot == null) invalid.delete(key);
      if (generations.get(key) === generation) {
        pending.delete(key);
        failures.delete(key);
      }
    })
    .catch((cause) => {
      if (generations.get(key) === generation) {
        pending.delete(key);
        failures.set(key, {
          error:
            cause instanceof PersistenceError
              ? cause
              : new PersistenceError("保存草稿", cause, snapshot),
          critical,
        });
      }
    })
    .finally(() => {
      if (queues.get(key) === next) queues.delete(key);
      changed();
    });
  queues.set(key, next);
  changed();
  return "";
}

window.addEventListener("beforeunload", (event) => {
  if (hasPendingContent()) {
    event.preventDefault();
    event.returnValue = "";
  }
});
