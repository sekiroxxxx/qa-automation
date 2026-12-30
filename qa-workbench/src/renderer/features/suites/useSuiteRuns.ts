import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import {
  suiteStartRejection,
  type SuiteHistory,
  type SuitePlan,
  type SuiteReport,
} from "../../../shared/suite";
import {
  readStoredDraft,
  writeStoredDraft,
  awaitDraftWrite,
} from "../../draftStore";
import { matchingPlan, problem, repeatBlock } from "./model";

// Only store a lookup key. A restored window can never resubmit a confirmation.
const key = "pink-suite.pending.v1";
const refSchema = z.object({
  runId: z.uuid(),
  digest: z.string(),
  title: z.string(),
});
type Lookup = z.infer<typeof refSchema>;
type Watch = { runId: string; digest?: string; hostId?: string };
class DetailMismatch extends Error {}
async function remember(ref: Lookup | null) {
  const error = writeStoredDraft(key, ref);
  if (error) throw Error(error);
  await awaitDraftWrite(key);
}
async function detail(id: string, expected?: Pick<Watch, "digest" | "hostId">) {
  if (!window.qa.suiteDetail) throw Error("请使用带有整轮任务接口的桌面宿主。");
  const report = await window.qa.suiteDetail(id);
  // A failed read leaves the last verified identity intact. Any contradictory
  // or malformed reply must revoke it, including after the lookup was cleared.
  try {
    const { input, confirmation } = report.plan;
    if (
      report.runId === id &&
      input.requestId === id &&
      (!expected?.digest || confirmation.digest === expected.digest) &&
      (!expected?.hostId || confirmation.hostId === expected.hostId) &&
      (!report.canStop || report.hostId === confirmation.hostId) &&
      matchingPlan(report.plan, input) &&
      report.steps.length === report.plan.steps.length &&
      report.steps.every((s, i) => s.stepId === input.suite.steps[i]?.stepId)
    )
      return report;
  } catch {
    throw new DetailMismatch("无法核实轮次详情，请核对原请求。");
  }
  throw new DetailMismatch("轮次身份或步骤与确认计划不一致，请核对原请求。");
}
export function useSuiteRuns() {
  const [{ rows, issues }, setHistory] = useState<SuiteHistory>({
    rows: [],
    issues: [],
  });
  const [{ listError, listRecovery }, setListStatus] = useState({
    listError: "",
    listRecovery: 0,
  });
  const [loading, setLoading] = useState(true);
  const [current, setCurrent] = useState<string>();
  const [last, setLast] = useState<SuiteReport>();
  const [pending, setPending] = useState(
    () => refSchema.safeParse(readStoredDraft(key)).data,
  );
  const [refusal, setRefusal] = useState<{ id: string; reason: string }>();
  const [cleanupWarning, setCleanupWarning] = useState<{
    id: string;
    reason: string;
  }>();
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((n) => n + 1), []);
  const lock = useRef(false);
  const active = useRef<Watch | undefined>(pending);
  // A failed final write can leave an older unfinished row on disk. Once the
  // host has verified that run's terminal error, do not auto-watch it again.
  const terminalErrors = useRef(new Set<string>());
  const generation = useRef(0);
  const list = useCallback(async () => {
    const n = ++generation.current;
    try {
      let next: SuiteHistory;
      if (window.qa.listSuiteHistory) next = await window.qa.listSuiteHistory();
      else if (window.qa.listSuiteRuns)
        next = { rows: await window.qa.listSuiteRuns(), issues: [] };
      else throw Error("当前宿主未提供 PinK 运行记录。");
      if (n !== generation.current) return;
      setHistory(next);
      // Keep the cached view through a directory failure. Only its first
      // successful recovery requires a fresh detail and new repeat choices.
      setListStatus((prev) =>
        prev.listError ? { listError: "", listRecovery: n } : prev,
      );
      if (!active.current && !lock.current) {
        // A previous process may have left an unfinished row. Only a live
        // detail from this host can offer a stop command.
        const row = next.rows.find(
          (r) => !r.finishedAt && !terminalErrors.current.has(r.runId),
        );
        if (row) {
          active.current = { runId: row.runId };
          setCurrent(row.runId);
        }
      }
    } catch (e) {
      if (n === generation.current) {
        const listError = problem(e) || "无法读取运行记录。";
        setListStatus((prev) => ({ ...prev, listError }));
      }
    } finally {
      if (n === generation.current) setLoading(false);
    }
  }, []);
  useEffect(() => {
    void list();
    return () => {
      ++generation.current;
    };
  }, [list]);

  const watching = pending?.runId ?? current;
  useEffect(() => {
    if (!watching || busy) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    async function read(id: string) {
      const watchingOriginal = () => live && active.current?.runId === id;
      if (!watchingOriginal()) return;
      try {
        const r = await detail(id, active.current);
        if (!watchingOriginal()) return;
        const { digest, hostId } = r.plan.confirmation;
        active.current = { runId: id, digest, hostId };
        setLast(r);
        setNotice("");
        if (pending) {
          setCurrent(id);
          try {
            await remember(null);
          } catch (error) {
            if (!watchingOriginal()) return;
            if (!r.finishedAt) throw error;
            // The original lookup may survive a reload. A verified final
            // report still settles this run. A new start must save its own ID.
            setCleanupWarning({
              id,
              reason:
                "已核实终报，本机启动引用未清除。重开工作台会再次核对原记录。",
            });
          }
          if (!watchingOriginal()) return;
          setPending(undefined);
          void list();
        }
        if (r.finishedAt || r.outcome !== "running") {
          if (r.finishedAt && r.error) terminalErrors.current.add(id);
          active.current = undefined;
          setCurrent(undefined);
          if (r.finishedAt) void list();
          return;
        }
        timer = setTimeout(() => void read(id), 850);
      } catch (e) {
        if (!watchingOriginal()) return;
        if (e instanceof DetailMismatch) setLast(undefined);
        setNotice("原请求待核对，未重新发起。" + problem(e));
        timer = setTimeout(() => void read(id), 3500);
      }
    }
    void read(watching);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [watching, tick, busy, pending, list]);

  async function start(plan: SuitePlan) {
    if (
      !window.qa.startSuite ||
      lock.current ||
      active.current ||
      !plan.canStart
    )
      throw Error("当前无法启动，请先核对进行中的轮次与执行环境。");
    const { requestId: runId, digest } = plan.confirmation;
    const ref = { runId, digest, title: plan.input.suite.title };
    lock.current = true;
    setBusy(true);
    try {
      await remember(ref);
      setCleanupWarning(undefined);
      setPending(ref);
      setLast(undefined);
      active.current = { runId, digest, hostId: plan.confirmation.hostId };
      setNotice("");
      setStopError("");
      // Observation and stop must work even if the start reply never arrives.
      // The receipt only wakes the observer. Only a matching report settles it.
      void Promise.resolve()
        .then(() => window.qa.startSuite!(plan.confirmation))
        .then((result) => {
          if (active.current?.runId !== runId) return;
          if (result.runId !== runId) throw Error("启动响应编号不一致");
          refresh();
        })
        .catch(async (e) => {
          if (active.current?.runId !== runId) return;
          const reason = suiteStartRejection(e);
          if (reason === undefined) {
            refresh();
            return;
          }
          // Retire the observer synchronously. Neither an in-flight lookup
          // nor a local cleanup failure can undo a definite host refusal.
          active.current = undefined;
          setNotice("");
          setLast(undefined);
          setPending(undefined);
          setCurrent(undefined);
          setRefusal({ id: runId, reason });
          void list();
          try {
            await remember(null);
          } catch (error) {
            setRefusal((r) =>
              r?.id === runId
                ? { id: runId, reason: reason + "。" + problem(error) }
                : r,
            );
          }
        });
      return runId;
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  const report = last?.runId === watching ? last : undefined;
  const [stopError, setStopError] = useState("");
  const canStop =
    report?.canStop === true &&
    report.outcome === "running" &&
    !report.finishedAt &&
    !report.stopRequested &&
    !stopping;
  async function stop() {
    if (
      !canStop ||
      !window.qa.stopSuite ||
      active.current?.runId !== report.runId ||
      active.current.hostId !== report.hostId
    )
      return;
    setStopping(true);
    setStopError("");
    try {
      await window.qa.stopSuite(report.runId, report.hostId);
    } catch (e) {
      setStopError("停止回执待核对。" + problem(e));
    } finally {
      setStopping(false);
      refresh();
    }
  }
  return {
    rows,
    issues,
    list,
    listError,
    listRecovery,
    refusal,
    cleanupWarning,
    loading,
    start,
    busy,
    watching,
    pending,
    report,
    last,
    notice,
    refresh,
    stop,
    stopping,
    stopError,
    canStop,
  };
}
export type Runs = ReturnType<typeof useSuiteRuns>;

export function useReport(id: string, runs: Runs, listed: boolean) {
  const [result, setResult] = useState<SuiteReport>();
  const [error, setError] = useState("");
  const [tick, setTick] = useState(0);
  const tracked = id === runs.watching;
  const refused = id === runs.refusal?.id ? runs.refusal.reason : undefined;
  const expected =
    id === runs.last?.runId ? runs.last.plan.confirmation : undefined;
  // Recheck an unlisted direct lookup on each successful refresh. Only the
  // host can distinguish a missing file from an in-memory write diagnostic.
  const unlistedSnapshot = listed ? undefined : runs.rows;
  const localWarning =
    id === runs.cleanupWarning?.id ? runs.cleanupWarning.reason : undefined;
  useEffect(() => {
    if (tracked || refused) return;
    let live = true;
    setError("");
    setResult(undefined);
    void detail(id, expected).then(
      (r) => {
        if (live) setResult(r);
      },
      (e) => {
        if (live) setError(problem(e));
      },
    );
    return () => {
      live = false;
    };
  }, [id, tick, tracked, refused, expected, unlistedSnapshot]);
  const report = tracked
    ? runs.report
    : result?.runId === id
      ? result
      : undefined;
  const archiveProblem = runs.listError
    ? "请先刷新运行记录，重新核对原报告。"
    : !listed
      ? "本轮未列入可读记录，请刷新记录核对。"
      : undefined;
  const repeatBlockedReason =
    report && !tracked ? (repeatBlock(report) ?? archiveProblem) : undefined;
  return {
    report,
    error: refused ?? (tracked ? runs.notice : error || localWarning),
    refused,
    refresh: tracked ? runs.refresh : () => setTick((n) => n + 1),
    repeatBlockedReason,
    canRepeat: listed && !!report && !tracked && !error && !repeatBlockedReason,
  };
}
