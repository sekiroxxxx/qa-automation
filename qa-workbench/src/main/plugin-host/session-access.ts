import { z } from "zod";
import {
  parsePreparationLookup,
  parseReleaseSessionResult,
  preparationRefSchema,
  releaseSessionRefSchema,
  sessionRefSchema,
  identifierSchema as id,
  type SessionRef,
  type SetupActionRequest,
  type SetupActionResult,
  type AutomationTask,
} from "@qa/automation-contracts";
import { controlContextSchema } from "../../shared/automationHost.js";
import { digest } from "./start-ledger.js";

const sessionActions = new Set([
  "queryPreparation",
  "resolvePreparation",
  "releaseSessionRef",
  "querySession",
  "reconnectSession",
  "unbindSession",
  "retainSession",
  "handoffSession",
  "closeSession",
  "queryOperation",
  "queryAndroidTools",
]);
const targetRef = z.object({ sessionId: id, referenceId: id });
type Owner = {
  pluginId: string;
  chainId: string;
  requestId: string;
  targetItemId: string;
  taskId?: string;
  draftId?: string;
  bindingRev?: number;
};
type Reference = Owner & SessionRef & {
  kind: "session" | "instance";
  ended?: true;
  closePending?: true;
};
type Operation = {
  requestId: string;
  chainId: string;
  digest: string;
  actionId?: string;
  ref?: Reference;
};
const instanceActions = new Set([
  "querySession",
  "reconnectSession",
  "unbindSession",
  "closeSession",
]);
const key = (plugin: string, value: string) => plugin + ":" + value;
const single = (reply: SetupActionResult) => {
  if (reply.items?.length !== 1) throw new Error("现场操作缺少唯一回报");
  return reply.items[0].values;
};

// Volatile authority only. Neither a task imported from disk nor a previous
// host's session reference may populate these maps.
export class SessionAccess {
  private preparations = new Map<string, Owner & { reference?: Reference }>();
  private latest = new Map<string, string>();
  private references = new Map<string, Reference>();
  private operations = new Map<string, Operation>();
  constructor(readonly hostId: string) {}
  prepare(owner: Owner) {
    const k = key(owner.pluginId, owner.requestId);
    if (this.preparations.has(k))
      throw new Error("取例请求已登记，请按原号核对");
    this.preparations.set(k, owner);
    this.latest.set(this.bindingKey(owner), owner.requestId);
  }
  private bindingKey(owner: Owner) {
    return JSON.stringify([
      owner.pluginId,
      owner.chainId,
      owner.draftId,
      owner.targetItemId,
    ]);
  }
  private current(owner: Owner) {
    return (
      !!owner.taskId ||
      this.latest.get(this.bindingKey(owner)) === owner.requestId
    );
  }
  invalidateBindings(
    pluginId: string,
    chainId: string,
    draftId: string,
    targets: readonly { targetItemId: string; bindingRev: number }[],
    complete: boolean,
  ) {
    const revisions = new Map(
      targets.map((target) => [target.targetItemId, target.bindingRev]),
    );
    for (const owner of this.preparations.values()) {
      if (
        owner.pluginId !== pluginId ||
        owner.chainId !== chainId ||
        owner.draftId !== draftId ||
        !this.current(owner)
      )
        continue;
      const revision = revisions.get(owner.targetItemId);
      if (
        (revision !== undefined && revision !== owner.bindingRev) ||
        (complete && revision === undefined)
      )
        this.latest.delete(this.bindingKey(owner));
    }
  }
  private remember(owner: Owner, ref: SessionRef, kind: Reference["kind"] = "session") {
    const k = key(owner.pluginId, ref.referenceId);
    const prior = this.references.get(k);
    if (
      prior &&
      (prior.sessionId !== ref.sessionId ||
        prior.requestId !== owner.requestId ||
        prior.chainId !== owner.chainId ||
        prior.targetItemId !== owner.targetItemId ||
        prior.taskId !== owner.taskId ||
        prior.kind !== kind)
    )
      throw new Error("现场引用与已登记的使用关系冲突");
    if (prior) return prior;
    const stored: Reference = { ...owner, ...ref, kind };
    this.references.set(k, stored);
    return stored;
  }
  complete(owner: Owner, ref: SessionRef, kind: Reference["kind"]) {
    const request = this.preparations.get(key(owner.pluginId, owner.requestId));
    if (!request) throw new Error("未持有该取例请求");
    const previous = request.reference;
    if (previous && (previous.kind !== kind || previous.sessionId !== ref.sessionId ||
      previous.referenceId !== ref.referenceId))
      throw new Error("现场查询不能替换取例结果的引用或权限");
    request.reference = this.remember(owner, ref, kind);
  }
  observe(
    task: AutomationTask,
    confirmedIds?: readonly string[],
    admitted?: AutomationTask["targetUses"],
  ) {
    const descriptor = task.caseTargets ?? task.targetQueue;
    const singleTarget = !descriptor;
    const rows = descriptor
      ? task.actualTarget?.[descriptor.itemsKey]
      : [task.actualTarget];
    if (!Array.isArray(rows)) return;
    const observations = [];
    for (const row of rows) {
      if (!row?.sessionRef) continue;
      // A single v1 request carries definitions, not a version queue. Only
      // the frozen binding and the original admission can identify its item.
      if (
        singleTarget &&
        (confirmedIds?.length !== 1 ||
          admitted?.length !== 1 ||
          task.targetUses?.length !== 1)
      )
        throw new Error("单目标现场缺少唯一的版本项或使用凭据");
      const targetItemId = id.parse(
        descriptor
          ? row[descriptor.itemIdKey]
          : task.targetUses?.[0].targetItemId,
      );
      const use = task.targetUses?.find((u) => u.targetItemId === targetItemId);
      const ref = sessionRefSchema.parse(row.sessionRef);
      if (
        !use ||
        !confirmedIds?.includes(targetItemId) ||
        !admitted?.some(
          (a) =>
            a.targetItemId === targetItemId &&
            a.referenceId === use.referenceId &&
            a.state !== "released",
        ) ||
        (use.state === "connected" && use.sessionId !== ref.sessionId) ||
        (singleTarget &&
          [
            row.versionItemId,
            row.targetItemId,
            task.requestedTarget.versionItemId,
          ].some((v) => v !== undefined && v !== targetItemId))
      )
        throw new Error("现场引用与确认目标或原使用凭据不一致");
      observations.push({ targetItemId, ref });
    }
    for (const { targetItemId, ref } of observations) {
      this.remember(
        {
          pluginId: task.pluginId,
          chainId: task.chainId,
          taskId: task.id,
          requestId: task.requestId,
          targetItemId,
        },
        ref,
      );
    }
  }
  track(
    pluginId: string,
    chainId: string,
    requestId: string,
    operationId: string,
    input: unknown,
    actionId?: string,
    ref?: Reference,
  ) {
    const k = key(pluginId, operationId);
    const fingerprint = digest(input);
    const prior = this.operations.get(k);
    if (
      operationId === requestId ||
      (prior &&
        (prior.digest !== fingerprint ||
          prior.requestId !== requestId ||
          prior.chainId !== chainId))
    )
      throw new Error("现场操作号与原操作冲突");
    this.operations.set(k, {
      requestId,
      chainId,
      digest: fingerprint,
      actionId,
      ref,
    });
  }
  private acceptDisposition(
    operation: Operation,
    operationId: string,
    result: Record<string, unknown>,
  ) {
    const { ref, actionId } = operation;
    if (
      ref &&
      actionId === "closeSession" &&
      result.status === "unknown" &&
      result.requestId === operationId
    )
      ref.closePending = true;
    if (
      !ref ||
      !actionId ||
      result.status === "unknown" ||
      result.status === "pending" ||
      result.status === "blocked"
    )
      return;
    const expected = (
      {
        reconnectSession: "connected",
        unbindSession: "unbound",
        handoffSession: "handed-off",
        closeSession: "closed",
        retainSession: "retained",
      } as Record<string, string>
    )[actionId];
    if (expected && result.status !== expected)
      throw new Error("现场处置回报与原操作不一致");
    if (actionId === "reconnectSession" || actionId === "unbindSession") {
      const fresh = sessionRefSchema.parse(result.sessionRef);
      if (
        result.requestId !== operationId ||
        result.targetItemId !== ref.targetItemId ||
        fresh.referenceId !== ref.referenceId ||
        fresh.sessionId !== ref.sessionId
      )
        throw new Error("现场处置回报归属不一致");
    }
    const fresh = sessionRefSchema.safeParse(result.sessionRef);
    if (
      ["unbound", "closed", "handed-off"].includes(String(result.status)) &&
      fresh.success &&
      fresh.data.sessionId === ref.sessionId &&
      fresh.data.referenceId === ref.referenceId &&
      result.targetItemId === ref.targetItemId &&
      result.requestId === operationId
    )
      ref.ended = true;
  }
  async invoke(
    pluginId: string,
    request: SetupActionRequest,
    control: unknown,
    call: (request: SetupActionRequest) => Promise<SetupActionResult>,
    canQuery: boolean,
  ) {
    const { actionId, chainId, input } = request;
    if (!sessionActions.has(actionId)) return call(request);
    const checked = controlContextSchema.safeParse(control);
    if (!checked.success)
      throw new Error("缺少本次现场的控制凭据，请重新核对原取例或任务");
    const { hostId, requestId } = checked.data;
    if (hostId !== this.hostId) throw new Error("现场操作来自已失效的宿主");
    const owner = this.preparations.get(key(pluginId, requestId));
    if (actionId === "resolvePreparation" || actionId === "queryPreparation") {
      const expected = preparationRefSchema.strict().parse(input);
      if (
        !owner ||
        owner.chainId !== chainId ||
        owner.targetItemId !== expected.targetItemId ||
        requestId !== expected.requestId
      )
        throw new Error("未持有该取例请求");
      const result = await call(request);
      const reply = parsePreparationLookup(expected, single(result));
      if (reply.status === "found") {
        this.complete(owner, reply.sessionRef, "session");
      } else if (reply.status === "instance") {
        this.complete(owner, reply.instanceRef, "instance");
      } else if (reply.status === "unbound") {
        // Only a verified disposition from this host can settle a release.
        throw new Error("未核实原解绑操作");
      }
      if (owner.reference?.ended)
        return {
          // Preserve the read-only receipt, never the ended reference.
          message:
            result.message !== result.items![0].title &&
            (reply.status !== "unknown" || result.message !== reply.reason)
              ? "原现场绑定已解除。" + result.message
              : "原现场绑定已解除。",
          items: [
            { title: "原现场", values: { ...expected, status: "unbound" } },
          ],
        };
      return result;
    }
    if (actionId === "queryOperation") {
      const operationId = id.parse(input.operationId);
      const prior = this.operations.get(key(pluginId, operationId));
      if (!prior || prior.requestId !== requestId || prior.chainId !== chainId)
        throw new Error("未持有该操作");
      const reply = await call({ ...request, input: { operationId } });
      const value = single(reply);
      if (value.status !== "unknown" && value.requestId !== operationId)
        throw new Error("操作回报不匹配");
      this.acceptDisposition(prior, operationId, value);
      return reply;
    }
    const ref = targetRef.parse(input);
    const stored = this.references.get(key(pluginId, ref.referenceId));
    if (
      !stored ||
      stored.chainId !== chainId ||
      stored.requestId !== requestId ||
      stored.sessionId !== ref.sessionId
    )
      throw new Error("未持有对应现场或请求引用");
    if (stored.kind === "instance" && !instanceActions.has(actionId))
      throw new Error("该实例仅开放自身现场管理");
    if (
      stored.closePending &&
      !["querySession", "unbindSession", "releaseSessionRef"].includes(actionId)
    )
      throw new Error("原关闭结果待核对，不能重复处置该窗口");
    if (actionId === "queryAndroidTools") {
      if (
        stored.ended ||
        !this.current(stored)
      )
        throw new Error("原有取例引用已失效");
      return call({ ...request, input: ref });
    }
    if (actionId === "releaseSessionRef") {
      const release = releaseSessionRefSchema.parse(input);
      if (
        !owner ||
        stored.taskId ||
        release.preparationRequestId !== requestId ||
        release.targetItemId !== stored.targetItemId
      )
        throw new Error("解除引用与原取例请求不一致");
      this.track(pluginId, chainId, requestId, release.requestId, request);
      if (stored.ended)
        return {
          message: "原引用已解除",
          items: [
            { title: "原引用", values: { ...release, status: "released" } },
          ],
        };
      const reply = await call(request);
      parseReleaseSessionResult(release, single(reply));
      return reply;
    }
    if (stored.ended || !this.current(stored))
      throw new Error("原现场已解除或版本请求已变更");
    if (!canQuery && actionId !== "unbindSession")
      throw new Error("执行器没有实时现场查询能力");
    const bound = {
      ...ref,
      ownerRequestId: requestId,
      targetItemId: stored.targetItemId,
      ...(stored.taskId
        ? { taskId: stored.taskId }
        : { preparationRequestId: requestId }),
    };
    // Unbinding only relinquishes this already authenticated reference. It
    // must remain possible when probing the original process is unavailable.
    if (actionId !== "unbindSession") {
      const query = await call({
        chainId,
        actionId: "querySession",
        input: bound,
      });
      const facts = single(query);
      if (facts.status === "available") {
        const fresh = sessionRefSchema.parse(facts.sessionRef);
        if (
          fresh.sessionId !== ref.sessionId ||
          fresh.referenceId !== ref.referenceId ||
          facts.targetItemId !== stored.targetItemId ||
          facts.control !== "executor"
        )
          throw new Error("实时现场回报与原使用关系不一致");
        if (
          stored.kind === "instance" &&
          !["connected", "disconnected"].includes(String(facts.state))
        )
          throw new Error("现场缺少有效的接入状态");
      }
      if (
        stored.ended ||
        !this.current(stored)
      )
        throw new Error("核验期间原现场已解除或版本请求已变更");
      if (actionId === "querySession") {
        if (
          facts.status === "available" &&
          (stored.kind === "instance" || stored.closePending)
        )
          return {
            ...query,
            items: [
              {
                ...query.items![0],
                values: {
                  ...facts,
                  ...(stored.closePending && {
                    reason:
                      facts.reason || "原关闭结果待核对，仅可解除本次绑定",
                  }),
                  actions: Array.isArray(facts.actions)
                    ? facts.actions.filter((action) =>
                        stored.closePending
                          ? action === "unbindSession"
                          : instanceActions.has(action),
                      )
                    : [],
                },
              },
            ],
          };
        return query;
      }
      if (stored.closePending)
        throw new Error("原关闭结果待核对，不能重复处置该窗口");
      if (
        facts.status !== "available" ||
        !Array.isArray(facts.actions) ||
        !facts.actions.includes(actionId)
      )
        throw new Error("当前现场未开放该操作");
    }
    const operationId = id.parse(input.requestId);
    this.track(
      pluginId,
      chainId,
      requestId,
      operationId,
      request,
      actionId,
      stored,
    );
    const reply = await call({
      chainId,
      actionId,
      input: { ...bound, requestId: operationId },
    });
    const result = single(reply);
    if (
      result.requestId !== operationId ||
      (result.referenceId !== undefined &&
        result.referenceId !== ref.referenceId) ||
      (result.sessionId !== undefined && result.sessionId !== ref.sessionId)
    )
      throw new Error("现场处置回报归属不一致");
    this.acceptDisposition(
      this.operations.get(key(pluginId, operationId))!,
      operationId,
      result,
    );
    return reply;
  }
}
