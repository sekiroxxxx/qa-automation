import { z } from "zod";
import { validateState, type State } from "../shared/model";
import type { BrowserEnvelope } from "./browserStore";

const maxFile = 8 * 1024 * 1024;
const maxBackup = 32 * 1024 * 1024;
const envelope = z.object({
  state: z.unknown(),
  files: z.record(z.string(), z.string()),
});
const backup = envelope.extend({
  kind: z.literal("qa-personal-backup"),
  schemaVersion: z.union([z.literal(1), z.literal(2)]),
});

function checkSize(value: unknown) {
  if (
    new TextEncoder().encode(JSON.stringify(value, null, 2) + "\n").length >
    maxBackup
  )
    throw new Error("备份超过 32 MiB 限制，请减少附件后再试。");
}

// Compare the JSON representation prior to and after validation. A future
// reader must never silently strip unrecognised revision or source metadata.
function stableContent(rows: unknown[]) {
  return JSON.stringify(
    rows.filter(
      (row) => row && typeof row === "object" && Object.hasOwn(row, "stable"),
    ),
    (_key, v) =>
      v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, v[k]]),
          )
        : v,
  );
}
export function checkedBrowserState(raw: unknown): State {
  const state = validateState(raw);
  if (
    stableContent((raw as State).automationCollections) !==
    stableContent(state.automationCollections)
  )
    throw new Error("稳定用例的修订或来源无法完整保留，未替换原数据。");
  return state;
}

function validateFile(data: string) {
  // Padding is not part of the decoded length. Exactly 8 MiB often has '='.
  if (data.length > Math.ceil(maxFile / 3) * 4)
    throw new Error("单个附件超过 8 MiB 限制。");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data))
    throw new Error("备份附件编码无效。");
  let bytes: number;
  try {
    bytes = atob(data).length;
  } catch {
    throw new Error("备份附件编码无效。");
  }
  if (bytes > maxFile) throw new Error("单个附件超过 8 MiB 限制。");
}

function convert(value: unknown, restore: boolean): BrowserEnvelope {
  const raw = envelope.parse(value);
  const state = checkedBrowserState(raw.state);
  const files: Record<string, string> = Object.create(null);
  for (const run of state.runs)
    for (const issue of run.issues)
      for (const a of issue.attachments) {
        const present = Object.hasOwn(raw.files, a.id);
        if (present) {
          const data = raw.files[a.id];
          validateFile(data);
          files[a.id] = data;
        } else if (!restore && a.path) {
          throw new Error("备份缺少附件内容：" + a.name);
        }
        a.path = restore && present ? "browser:" + a.id : "";
      }
  return { state, files };
}

export function browserBackup(env: unknown) {
  const { state, files } = convert(env, false);
  // v1 readers cannot represent stable collections. Continue accepting their
  // earlier v1 exports, but never downgrade a newly created stable backup.
  const content = {
    kind: "qa-personal-backup",
    schemaVersion: state.automationCollections.some((c) => c.stable) ? 2 : 1,
    state,
    files,
  };
  checkSize(content);
  return content;
}

export function parseBrowserBackup(raw: unknown): BrowserEnvelope {
  const input = backup.parse(raw);
  checkSize(input);
  return convert(input, true);
}
