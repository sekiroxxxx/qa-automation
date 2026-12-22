import {
  use,
  useRef,
  useState,
  useContext,
  useSyncExternalStore,
  type SetStateAction,
} from "react";
import { z } from "zod";
import { createPortal } from "react-dom";
import { DialogDraftSlot } from "./Dialog";
import {
  draftFailure,
  draftPending,
  draftsReady,
  draftRevision,
  readStoredDraft,
  storedDraftKeys,
  subscribeDrafts,
  unreadableDraft,
  writeStoredDraft,
} from "../draftStore";

function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object")
    return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (
    Array.isArray(left) &&
    Array.isArray(right) &&
    left.length !== right.length
  )
    return false;
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const keys = Object.keys(a).filter((key) => a[key] !== undefined);
  return (
    keys.length ===
      Object.keys(b).filter((key) => b[key] !== undefined).length &&
    keys.every((key) => Object.hasOwn(b, key) && sameValue(a[key], b[key]))
  );
}
export function useDraftRevision() {
  return useSyncExternalStore(subscribeDrafts, draftRevision);
}
export function draftKeys(prefix: string) {
  return storedDraftKeys(prefix);
}
export function readDraft(key: string): unknown {
  return readStoredDraft(key);
}
export function replaceStoredDraft(key: string, value: unknown) {
  return writeStoredDraft(key, value);
}

// Submitted records, content drafts and view positions have separate lifecycles.
export function useDraft<T>(
  key: string,
  initial: T,
  schema: z.ZodType<T>,
  content: (value: T) => unknown = (value) => value,
  options: { critical?: boolean; followStoredValue?: boolean } = {},
) {
  useDraftRevision();
  use(draftsReady);
  const critical = options.critical !== false;
  const baseline = useRef(initial);
  const same = (value: T) =>
    sameValue(content(value), content(baseline.current));
  function loadEntry(candidate: unknown) {
    try {
      if (candidate === null || candidate === undefined)
        return { value: baseline.current, present: false, error: "" };
      const parsed = schema.safeParse(candidate);
      if (parsed.success)
        return {
          value: parsed.data,
          present: true,
          error: "",
        };
      return {
        value: baseline.current,
        present: false,
        error: "旧草稿格式不可读取，未作为正式记录。可主动丢弃后重新填写。",
      };
    } catch {
      return {
        value: baseline.current,
        present: false,
        error: "本机草稿存储暂不可用，当前窗口内仍会保留输入。",
      };
    }
  }
  const [localEntry, setEntry] = useState(() => loadEntry(readDraft(key)));
  const storedEntry = useRef<{ raw: unknown; entry: typeof localEntry }>(
    undefined,
  );
  function latestEntry() {
    const raw = readDraft(key);
    if (!storedEntry.current || storedEntry.current.raw !== raw)
      storedEntry.current = { raw, entry: loadEntry(raw) };
    return storedEntry.current.entry;
  }
  const entry = options.followStoredValue ? latestEntry() : localEntry;
  const current = useRef(entry.value);
  function latestValue() {
    return options.followStoredValue ? latestEntry().value : current.current;
  }
  function publish(next: typeof entry) {
    current.current = next.value;
    if (options.followStoredValue)
      storedEntry.current = { raw: readDraft(key), entry: next };
    setEntry(next);
  }
  function removeStored(discardUnreadable = false) {
    return writeStoredDraft(key, null, critical, discardUnreadable);
  }
  const setDraft = (next: SetStateAction<T>) => {
    if (unreadableDraft(key)) return;
    const value =
      typeof next === "function"
        ? (next as (previous: T) => T)(latestValue())
        : next;
    if (same(value)) {
      const error = removeStored();
      publish({ value, present: false, error });
      return;
    }
    const error = writeStoredDraft(key, value, critical);
    publish({ value, present: true, error });
  };
  const clearDraft = (reset = true, expected = entry.value) => {
    if (!reset) baseline.current = expected;
    const latest = latestValue();
    if (!sameValue(content(latest), content(expected))) {
      publish({ value: latest, present: true, error: "" });
      return;
    }
    const error = removeStored(reset);
    publish({
      value: reset ? baseline.current : latest,
      present: false,
      error,
    });
  };
  const failure = draftFailure(key);
  return {
    draft: entry.value,
    setDraft,
    clearDraft,
    hasDraft: entry.present,
    saving: draftPending(key),
    hasChanges: !same(entry.value),
    storageError: critical ? failure?.message || entry.error : "",
    storageDetail: critical ? failure?.detail : undefined,
  };
}

export function useViewState<T>(key: string, initial: T, schema: z.ZodType<T>) {
  return useDraft("view:" + key, initial, schema, (value) => value, {
    critical: false,
  });
}

export function DraftNotice({
  hasDraft,
  hasChanges = hasDraft,
  storageError,
  storageDetail,
  discard,
  savedHint,
  discardLabel = "放弃本次修改",
}: {
  hasDraft: boolean;
  hasChanges?: boolean;
  storageError: string;
  storageDetail?: string;
  discard?: () => void;
  savedHint?: string;
  discardLabel?: string;
}) {
  const slot = useContext(DialogDraftSlot);
  const dirty = hasDraft && hasChanges;
  if (!storageError && !dirty) return null;
  const notice = (
    <div className="draft-notice" role={storageError ? "alert" : "status"}>
      <span>
        {storageError || "有未保存修改"}
        {savedHint && `，${savedHint}`}
      </span>
      {storageDetail && (
        <details>
          <summary>错误详情</summary>
          <small>{storageDetail}</small>
        </details>
      )}
      {discard && (dirty || storageError) && (
        <details className="more-menu">
          <summary aria-label="未保存修改的更多操作">更多</summary>
          <div>
            <button type="button" onClick={discard}>
              {discardLabel}
            </button>
          </div>
        </details>
      )}
    </div>
  );
  return slot ? createPortal(notice, slot) : notice;
}
