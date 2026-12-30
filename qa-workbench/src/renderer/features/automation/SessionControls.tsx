import { ActionMenu } from "../../components/ActionMenu";
import { useEffect, useRef, useState } from "react";
import { sessionRefSchema, type SessionRef } from "@qa/automation-contracts";
import type { ControlContext } from "../../../shared/bridge";
import { message } from "./presentation";

export type SessionOwner = ControlContext & {
  sessionRef: SessionRef;
  kind?: "session" | "instance";
};
const labels = {
  reconnectSession: "重新接入",
  unbindSession: "解除本次绑定",
  handoffSession: "交给 QA",
  closeSession: "关闭此窗口",
  retainSession: "保留此窗口",
} as const;
type Operation = keyof typeof labels;
type Reply = Record<string, unknown>;
const pending = new Map<
  string,
  { id: string; action: Operation; owner: SessionOwner; targetItemId: string }
>();

export function pendingSessionOwner(
  hostId: string,
  requestId: string,
  targetItemId: string,
) {
  return [...pending.values()].find(
    (entry) =>
      entry.owner.hostId === hostId &&
      entry.owner.requestId === requestId &&
      entry.targetItemId === targetItemId,
  )?.owner;
}

// A task may be archived yet have a separate retained reference. Even then
// the archive never authorizes the command: query the current host first.
export function SessionControls({
  owner,
  targetItemId,
  onEnded,
  details,
}: {
  owner: SessionOwner;
  targetItemId: string;
  onEnded?: (status: string) => void;
  details?: () => void;
}) {
  const {
    hostId,
    requestId,
    sessionRef: { sessionId, referenceId },
  } = owner;
  const key = JSON.stringify([
    hostId,
    requestId,
    sessionId,
    referenceId,
    targetItemId,
  ]);
  return (
    <LiveSession
      key={key}
      ownerKey={key}
      owner={owner}
      targetItemId={targetItemId}
      onEnded={onEnded}
      details={details}
    />
  );
}

function LiveSession({
  owner,
  ownerKey,
  targetItemId,
  onEnded,
  details,
}: {
  owner: SessionOwner;
  ownerKey: string;
  targetItemId: string;
  onEnded?: (status: string) => void;
  details?: () => void;
}) {
  const {
    hostId,
    requestId,
    sessionRef: { sessionId, referenceId },
  } = owner;
  const [declared, setDeclared] = useState<string[]>([]);
  const [unavailable, setUnavailable] = useState("");
  const [actions, setActions] = useState<Operation[]>([]);
  const [connectionState, setConnectionState] = useState("待核对");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [ended, setEnded] = useState(false);
  const lock = useRef(false);
  const expiry = useRef<ReturnType<typeof setTimeout>>(undefined);
  const validUntil = useRef(0);
  const mount = useRef(false);
  function observe(state: "已接入" | "已断开" | "待核对") {
    setConnectionState(state);
    validUntil.current = Date.now() + 10000;
    expiry.current = setTimeout(() => {
      validUntil.current = 0;
      setActions([]);
      if (state !== "待核对") {
        setConnectionState("上次" + state);
        setNote("上次" + state + "，操作前请刷新。");
      }
    }, 10000);
  }
  useEffect(() => {
    let active = true;
    mount.current = true;
    void window.qa
      .plugins()
      .then((catalog) => {
        if (!active) return;
        if (catalog.hostId !== hostId) {
          setUnavailable("当前宿主与原请求不一致。");
          return;
        }
        const chain = catalog.plugins
          .find((p) => p.id === "creator-build")
          ?.chains.find((c) => c.id === "build");
        const names = chain?.setupActions?.map((a) => a.id) ?? [];
        if (chain?.supportsSessionRefs && names.includes("querySession"))
          setDeclared(names);
        else setUnavailable("当前执行器未提供窗口查询能力。");
      })
      .catch((error) => {
        if (active) setUnavailable("读取执行器目录失败 · " + message(error));
      });
    return () => {
      active = false;
      mount.current = false;
      clearTimeout(expiry.current);
    };
  }, [hostId]);
  const invoke = async (actionId: string, input: Reply) => {
    const result = await window.qa.setupAction(
      "creator-build",
      { chainId: "build", actionId, input },
      { hostId, requestId },
    );
    if (result.items?.length !== 1) throw new Error("现场回报不完整。");
    return result.items[0].values;
  };
  function apply(result: Reply, expected?: Operation) {
    if (!expected && result.historical === true)
      throw new Error("仅有历史回报，当前窗口状态待核对。");
    if (expected === "closeSession" && result.status === "unknown") {
      const op = pending.get(ownerKey);
      if (op && result.requestId === op.id) {
        pending.delete(ownerKey);
        throw new Error(
          ["尚未确认退出，可查询现场或解除本次绑定。", result.reason]
            .filter(Boolean)
            .join(" "),
        );
      }
    }
    if (result.status === "unknown" || result.status === "pending")
      throw new Error(String(result.reason || "等待处置回报。"));
    if (expected) {
      const op = pending.get(ownerKey);
      if (!op || result.requestId !== op.id)
        throw new Error("操作编号不一致。");
      if (result.status === "blocked") {
        pending.delete(ownerKey);
        throw new Error(String(result.reason || "现场暂时不允许这项操作。"));
      }
    }
    const reference = sessionRefSchema.safeParse(result.sessionRef);
    if (
      !reference.success ||
      reference.data.referenceId !== referenceId ||
      reference.data.sessionId !== sessionId ||
      result.targetItemId !== targetItemId
    )
      throw new Error(String(result.reason || "现场身份已变化，请重新核对。"));
    if (
      !expected &&
      result.status === "closed" &&
      result.processState === "closed"
    ) {
      if (mount.current) {
        setEnded(true);
        setNote("原窗口已退出");
      }
      onEnded?.("closed");
      return;
    }
    if (expected) {
      const status = {
        reconnectSession: "connected",
        unbindSession: "unbound",
        handoffSession: "handed-off",
        closeSession: "closed",
        retainSession: "retained",
      }[expected];
      if (result.status !== status) throw new Error("最终现场处置仍待核对。");
      pending.delete(ownerKey);
      if (["unbound", "closed", "handed-off"].includes(status)) {
        if (mount.current) setEnded(true);
        onEnded?.(status);
      }
      if (
        mount.current &&
        expected === "reconnectSession" &&
        result.state === "connected" &&
        result.processState === "running"
      ) {
        observe("已接入");
      }
      if (mount.current)
        setNote(
          {
            reconnectSession: "已接入 Creator",
            unbindSession: "本次绑定已解除",
            handoffSession: "已交给 QA",
            closeSession: "窗口已关闭",
            retainSession: "已确认保留窗口",
          }[expected],
        );
    } else if (
      result.status === "available" &&
      result.control === "executor" &&
      Array.isArray(result.actions)
    ) {
      if (!mount.current) return;
      const available = result.actions;
      const visibleActions = (Object.keys(labels) as Operation[]).filter(
        (action) =>
          declared.includes(action) &&
          available.includes(action) &&
          (owner.kind !== "instance" ||
            ["reconnectSession", "unbindSession", "closeSession"].includes(
              action,
            )),
      );
      setActions(visibleActions);
      observe(
        result.processState === "unknown" ||
          (visibleActions.length === 1 && visibleActions[0] === "unbindSession")
          ? "待核对"
          : result.state === "connected"
            ? "已接入"
            : result.state === "disconnected"
              ? "已断开"
              : "待核对",
      );
      const connection =
        result.processState === "unknown"
          ? "进程待核对"
          : result.state === "connected"
            ? "已接入 Creator"
            : result.state === "disconnected"
              ? "未接入 Creator"
              : "接入状态待核对";
      setNote(
        [
          connection,
          typeof result.reason === "string" ? result.reason : undefined,
          visibleActions.length === 1 && visibleActions[0] === "unbindSession"
            ? "当前仅可解除本次绑定"
            : undefined,
          !visibleActions.length ? "当前未开放管理操作" : undefined,
          typeof result.observedAt === "string" &&
          Number.isFinite(Date.parse(result.observedAt))
            ? "查询于 " + new Date(result.observedAt).toLocaleTimeString()
            : undefined,
        ]
          .filter(Boolean)
          .join(" · "),
      );
    } else throw new Error(String(result.reason || "当前没有可操作的现场。"));
  }
  async function perform(action?: Operation) {
    if (lock.current || !mount.current) return;
    // Timers may be delayed in a background window. An expired click can
    // refresh the observation, but must never replay the requested operation.
    if (action && Date.now() >= validUntil.current) action = undefined;
    const prior = pending.get(ownerKey);
    validUntil.current = 0;
    lock.current = true;
    clearTimeout(expiry.current);
    setBusy(true);
    setConnectionState("待核对");
    setNote("");
    setActions([]);
    try {
      if (prior) {
        if (!declared.includes("queryOperation"))
          throw new Error("原操作待核对，未重新发起。");
        apply(
          await invoke("queryOperation", { operationId: prior.id }),
          prior.action,
        );
      } else if (action) {
        if (!actions.includes(action)) return;
        const id = crypto.randomUUID();
        pending.set(ownerKey, { id, action, owner, targetItemId });
        apply(
          await invoke(action, { sessionId, referenceId, requestId: id }),
          action,
        );
      } else apply(await invoke("querySession", { sessionId, referenceId }));
    } catch (e) {
      if (mount.current)
        setNote(
          pending.has(ownerKey)
            ? "处置待核对 · " + message(e)
            : action || prior
              ? message(e)
              : "未取得实时操作 · " + message(e) + " 请核对原 Creator 窗口。",
        );
    } finally {
      lock.current = false;
      if (mount.current) setBusy(false);
    }
  }
  useEffect(() => {
    if (declared.includes("querySession")) void perform();
  }, [declared]);
  const controls = (
    <div className="toolbar" aria-label="Creator 现场管理">
      {!declared.length && (
        <small role="status">
          {unavailable
            ? unavailable + " 请核对原 Creator 窗口。"
            : "正在核对窗口管理能力…"}
        </small>
      )}
      {!ended && declared.length > 0 && (
        <button type="button" disabled={busy} onClick={() => void perform()}>
          {pending.has(ownerKey) ? "核对原操作" : "查询现场"}
        </button>
      )}
      {actions.map((action) => (
        <button
          key={action}
          disabled={busy}
          onClick={() => void perform(action)}
        >
          {labels[action]}
        </button>
      ))}
      {actions.includes("closeSession") && (
        <small>关闭前会重新核对窗口和使用权。</small>
      )}
      {note && <small role="status">{note}</small>}
    </div>
  );

  return details ? (
    <ActionMenu
      label={busy ? "核对中" : connectionState}
      onOpen={() => {
        if (
          !ended &&
          declared.includes("querySession") &&
          Date.now() >= validUntil.current &&
          !pending.has(ownerKey)
        )
          void perform();
      }}
      tone={connectionState === "已接入" ? "connected" : undefined}
    >
      {controls}
      <button onClick={details}>查看接入详情</button>
    </ActionMenu>
  ) : (
    controls
  );
}
