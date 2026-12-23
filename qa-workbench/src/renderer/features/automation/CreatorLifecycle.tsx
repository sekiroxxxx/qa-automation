import { useEffect, useRef, useState } from "react";
import type { LifecycleObservation } from "@qa/automation-contracts";
import { message } from "./presentation";

const stages: Record<string, string> = {
  preparing: "登记请求",
  connection: "核对安装及工程",
  starting: "等待编辑器启动",
  connected: "已连接编辑器",
  BUILDER_EXTENSION_NOT_READY: "等待 Builder 扩展就绪，请检查 Creator 是否有待处理的提示",
  CREATOR_PROJECT_NOT_READY: "等待工程就绪，请检查 Creator 的导入进度及待处理的提示",
  BUILDER_SURFACE_NOT_READY: "等待 Builder 窗口",
  BUILDER_PRODUCT_MODEL_NOT_READY: "等待 Builder 数据就绪",
  "builder-window": "定位原 Builder 窗口",
  dashboard: "Dashboard 启动请求",
  register: "Dashboard 安装登记",
  "builder-opening": "Builder 开窗",
  "project-create": "Dashboard 建项",
  "android-tools": "Android 工具设置",
  observation: "核对 Builder",
  "configuration-check": "检查配置",
  configuration: "配置写入",
  "submission-intent": "提交前核验",
  submission: "原生任务及联动任务",
  idle: "核对队列",
  handoff: "窗口交接",
  close: "回收窗口",
  unknown: "现场待确认",
};
const dispatch = {
  "not-opened": "未发出 Builder 开窗，未提交构建",
  "open-issued": "已请求开窗，未提交构建",
  "not-submitted": "未提交构建",
  submitted: "已提交构建",
  unknown: "派发结果待核实",
};

// Mount per host, draft binding and request. Only a fresh response can
// supply actions. Polls read cached facts, never reopen a page or resend.
export function CreatorLifecycle({
  hostId,
  preparationId,
  projectPath,
  taskId,
  waiting,
}: {
  hostId: string;
  preparationId?: string;
  projectPath?: string;
  taskId?: string;
  waiting: boolean;
}) {
  const [rows, setRows] = useState<LifecycleObservation[]>([]);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const revision = useRef(0);
  const pending = useRef(false);
  async function load(actionId = "queryLifecycle", operationId?: string) {
    if (pending.current) return;
    const ticket = ++revision.current;
    pending.current = true;
    if (operationId) setBusy(true);
    try {
      const result = await window.qa.setupAction(
        "creator-build",
        {
          chainId: "build",
          actionId,
          input: operationId ? { operationId } : {},
        },
        operationId ? { hostId, requestId: operationId } : undefined,
      );
      if (ticket !== revision.current) return;
      if (result.hostId !== hostId || !result.lifecycle)
        throw new Error("宿主已变化，请重新读取现场");
      const current = result.lifecycle.filter((row) =>
        taskId
          ? row.taskId === taskId
          : row.reason
            ? row.scope === "shared" || (preparationId && row.requestId === preparationId) || (projectPath && row.projectPath === projectPath)
            : waiting && row.requestId === preparationId,
      );
      setRows(current);
      if (actionId === "recheckLifecycle")
        setNotice(
          result.lifecycle.some((row) => row.operationId === operationId)
            ? "原现场仍需核对。"
            : "原限制已解除。需要继续时，请重新获取用例或预览。",
        );
      else if (actionId === "stopPreparation")
        setNotice("已请求停止，等待现场收尾。");
      else setNotice("");
    } catch (error) {
      if (ticket !== revision.current) return;
      setRows([]);
      setNotice(message(error));
    } finally {
      if (ticket === revision.current) {
        pending.current = false;
        setBusy(false);
      }
    }
  }
  useEffect(() => {
    void load();
    const timer = waiting ? setInterval(() => void load(), 1500) : undefined;
    return () => {
      clearInterval(timer);
      revision.current++;
      pending.current = false;
    };
  }, [hostId, preparationId, projectPath, taskId, waiting]);
  if (!rows.length && !notice) return null;
  return (
    <section className="notice" aria-label="Creator 现场">
      {rows.map((row) => (
        <div key={row.operationId}>
          <strong>
            {[
              row.historical && "历史待核对",
              row.version && "Creator " + row.version,
              stages[row.probe ?? row.stage] ?? row.stage,
              row.elapsedMs !== undefined &&
                Math.floor(row.elapsedMs / 1000) + " 秒",
            ]
              .filter(Boolean)
              .join(" · ")}
          </strong>
          {row.projectPath && <div>{row.projectPath}</div>}
          {row.reason && (
            <>
              <div>{row.reason}</div>
              {row.recovery && <div>{row.recovery}</div>}
              <details>
                <summary>查看现场详情</summary>
                {row.dispatch && <div>{dispatch[row.dispatch]}</div>}
                {row.scope && (
                  <div>{row.scope === "project" ? "仅原现场受限" : "共享风险未排除，相关操作暂停"}</div>
                )}
                {row.detail && <div>{row.detail}</div>}
                <small>请求号 {row.requestId ?? row.operationId}</small>
              </details>
            </>
          )}
          {row.actions.includes("recheck") && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void load("recheckLifecycle", row.operationId)}
            >
              只读重新核验
            </button>
          )}
          {row.actions.includes("stop") && row.requestId === preparationId && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void load("stopPreparation", row.operationId)}
            >
              停止取例
            </button>
          )}
        </div>
      ))}
      {notice && <span role="status">{notice} </span>}
      {!waiting && (rows.length > 0 || notice) && (
        <button type="button" disabled={busy} onClick={() => void load()}>
          刷新现场
        </button>
      )}
    </section>
  );
}
