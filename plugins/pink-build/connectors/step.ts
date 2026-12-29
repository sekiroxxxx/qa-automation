import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { PinkInstallationError } from "./pink-installation.js";
import type {
  CaseDefinition, StartResolution, SuiteContinuation, SuiteHandoff, TaskRequest,
} from "@qa/automation-contracts";

// The caller supplies data, never code. Both PinK adapters dispatch installed definitions.
export function verifyPinnedCases(request: TaskRequest, installed: CaseDefinition[]) {
  const { collection, definitions } = request;
  const members = collection.groups?.flatMap((g) => g.members) ?? collection.cases;
  if (request.targetDefinitions) throw Error("PinK 不接受多目标定义");
  if (!request.suite && !definitions?.length && !members.some((m) => m.caseRevision !== undefined)) return;
  const selected = new Set(members.map((m) => m.caseId));
  if (!definitions || definitions.length !== selected.size)
    throw Error("请提供本次选择对应的固定用例定义");
  for (const member of members) {
    const current = installed.find((c) => c.id === member.caseId);
    const pinned = definitions.find((c) => c.id === member.caseId);
    // JSON transport omits undefined optional fields.
    if (!current || !pinned || member.caseRevision !== current.revision ||
        !isDeepStrictEqual(JSON.parse(JSON.stringify(pinned)), JSON.parse(JSON.stringify(current))))
      throw Error("用例修订或定义与安装目录不符，请核对后显式更新：" + member.caseId);
  }
}

export function verifyFollow(followStepId?: string, source?: SuiteContinuation) {
  if (followStepId === undefined && source === undefined) return;
  if (!followStepId || source?.fromStepId !== followStepId || !source.fromTaskId || !source.instance)
    throw Error("接续来源与已确认步骤不一致，禁止另启实例");
}

// Only before a session was handed to the caller. startSession rethrows the
// exact cancellation after disconnect succeeds; cleanup failures replace it.
export function beforeSession(error: unknown, attempt?: AbortSignal): SuiteHandoff {
  const refused = error instanceof PinkInstallationError;
  const clean = !attempt || refused || (attempt.aborted && error === attempt.reason);
  return {
    pending: !clean,
    released: clean,
    restoration: clean ? "unchanged" : "unknown",
    reason: refused ? error.message : !attempt ? "尚未请求接入，无业务输入" :
      clean ? "接入已取消，未取得会话，无待释放使用权" : "接入收尾未确认",
  };
}

// This lives in the local plugin data area. An imported run directory is not a receipt.
export function startReceipts(dataDirectory: string, pluginId: string, chainId: string) {
  const root = join(dataDirectory, "starts");
  function file(id: string) {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw Error("预览编号无效");
    return join(root, id + ".json");
  }
  const persist = async (record: StartResolution) => {
    await mkdir(root, { recursive: true });
    await writeFile(file(record.previewId), JSON.stringify(record), { flag: "wx", mode: 0o600 });
  };
  return {
    accept(requestId: string, previewId: string, taskId: string) {
      return persist({ requestId, previewId, taskId, pluginId, chainId, status: "accepted" });
    },
    // Only after consuming the preview and before starting any product work.
    decline(requestId: string, previewId: string, reason: string) {
      return persist({ requestId, previewId, pluginId, chainId, reason, sealed: true, status: "not-accepted" });
    },
    async resolve(requestId: string, previewId: string): Promise<StartResolution> {
      const ref = { pluginId, chainId, requestId, previewId };
      try {
        const { status, taskId, sealed, reason, ...saved } = JSON.parse(await readFile(file(previewId), "utf8"));
        if (isDeepStrictEqual(saved, ref) && status === "not-accepted" && sealed === true &&
            typeof reason === "string" && reason.trim() && !taskId)
          return { ...ref, status, sealed, reason };
        if (isDeepStrictEqual(saved, ref) && status === "accepted" &&
            typeof taskId === "string" && /^[0-9a-f-]{36}$/.test(taskId))
          return { ...ref, status: "accepted", taskId };
      } catch { /* Absence or partial persistence cannot prove non-admission. */ }
      return { ...ref, status: "unknown", reason: "未找到匹配的本机受理记录，请核对原任务，勿重发" };
    },
  };
}
