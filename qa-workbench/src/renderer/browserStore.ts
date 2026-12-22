import { emptyState, type State } from "../shared/model";
import { localStores, localTransaction } from "./localDatabase";
import { checkedBrowserState } from "./browserBackup";

// Old builds put("current") and clear the entire attachments store on restore.
// Keep both sides of each generation together so neither restore touches the other.
const stateKey = "current:v3";
const fileKey = (id: string) => ["attachment:v3", id];
const filesRange = () =>
  IDBKeyRange.bound(["attachment:v3"], ["attachment:v3", []], false, true);
export type BrowserEnvelope = { state: State; files: Record<string, string> };

export function initializeBrowserStore() {
  return localTransaction<State>(
    [localStores.state, localStores.attachments],
    "readwrite",
    "读取浏览器记录",
    (transaction, result, fail) => {
      const store = transaction.objectStore(localStores.state);
      const request = store.get(stateKey);
      request.onsuccess = () => {
        try {
          if (request.result !== undefined) {
            result(checkedBrowserState(request.result));
            return;
          }
          const previous = store.get("current");
          previous.onsuccess = () => {
            try {
              const state =
                previous.result === undefined
                  ? emptyState()
                  : checkedBrowserState(previous.result);
              store.add(state, stateKey);
              result(state);
              if (previous.result === undefined) return;
              const files = transaction
                .objectStore(localStores.attachments)
                .openCursor();
              files.onsuccess = () => {
                try {
                  const cursor = files.result;
                  if (!cursor) return;
                  if (
                    typeof cursor.key !== "string" ||
                    typeof cursor.value !== "string"
                  )
                    throw new Error("浏览器旧附件无法识别，保留原记录。");
                  store.add(cursor.value, fileKey(cursor.key));
                  cursor.continue();
                } catch (error) {
                  fail(error);
                }
              };
            } catch (error) {
              fail(error);
            }
          };
        } catch (error) {
          fail(error);
        }
      };
    },
  );
}

export function readBrowserState() {
  return localTransaction<State>(
    [localStores.state],
    "readonly",
    "读取浏览器记录",
    (transaction, result, fail) => {
      const request = transaction.objectStore(localStores.state).get(stateKey);
      request.onsuccess = () => {
        try {
          result(checkedBrowserState(request.result));
        } catch (error) {
          fail(error);
        }
      };
    },
  );
}

export function saveBrowserState(
  candidate: State,
  expected: number,
  files?: Record<string, string>,
) {
  const state = checkedBrowserState(candidate);
  return localTransaction<State>(
    [localStores.state],
    "readwrite",
    "保存浏览器记录",
    (transaction, result, fail) => {
      const store = transaction.objectStore(localStores.state);
      const request = store.get(stateKey);
      request.onsuccess = () => {
        try {
          const current = checkedBrowserState(request.result);
          if (current.revision !== expected)
            throw new Error("记录已被其他窗口更新，请刷新后重试。");
          state.revision = expected + 1;
          store.put(state, stateKey);
          if (files) {
            store.delete(filesRange());
            for (const [id, data] of Object.entries(files))
              store.put(data, fileKey(id));
          }
          result(state);
        } catch (error) {
          fail(error);
        }
      };
    },
    files ? { state, files } : state,
  );
}

export function readBrowserEnvelope() {
  return localTransaction<BrowserEnvelope>(
    [localStores.state],
    "readonly",
    "读取浏览器记录与附件",
    (transaction, result, fail) => {
      const value: BrowserEnvelope = {
        state: emptyState(),
        files: Object.create(null),
      };
      const state = transaction.objectStore(localStores.state).get(stateKey);
      state.onsuccess = () => {
        try {
          value.state = checkedBrowserState(state.result);
        } catch (error) {
          fail(error);
        }
      };
      const files = transaction
        .objectStore(localStores.state)
        .openCursor(filesRange());
      files.onsuccess = () => {
        const cursor = files.result;
        if (cursor) {
          value.files[(cursor.key as string[])[1]] = cursor.value as string;
          cursor.continue();
        }
      };
      result(value);
    },
  );
}

export function saveBrowserAttachment(id: string, data: string) {
  return localTransaction<void>(
    [localStores.state],
    "readwrite",
    "保存附件",
    (transaction) => {
      transaction.objectStore(localStores.state).put(data, fileKey(id));
    },
    data,
  );
}

export function readBrowserAttachment(id: string) {
  return localTransaction<string | undefined>(
    [localStores.state],
    "readonly",
    "读取附件",
    (transaction, result) => {
      const request = transaction
        .objectStore(localStores.state)
        .get(fileKey(id));
      request.onsuccess = () => result(request.result as string | undefined);
    },
  );
}
