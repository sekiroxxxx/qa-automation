import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { TaskRef } from "@qa/automation-contracts";
import type { ConfirmedStart, HostTaskDetail } from "../../../shared/bridge";
import { invalidatePreview, taskObserver } from "./taskRuntime";
import { reportFacts } from "./taskStatus";

export const HistoricalReport = createContext(false);
export const RememberVersion = createContext<
  ((ref: TaskRef, id: string) => void) | undefined
>(undefined);
const inactive = () => () => {};
export function useTasks(visible = true) {
  return useSyncExternalStore(
    visible ? taskObserver.subscribeList : inactive,
    taskObserver.getList,
  );
}

export function useTask(ref: TaskRef, visible = true) {
  const { pluginId, taskId } = ref;
  const historical = useContext(HistoricalReport);
  const subscribe = useCallback(
    (fn: () => void) =>
      visible ? taskObserver.subscribe({ pluginId, taskId }, fn) : inactive(),
    [pluginId, taskId, visible],
  );
  const state = useSyncExternalStore(subscribe, () => taskObserver.get(ref));
  const canAct = visible && !historical && state.canAct;
  const detail = state.detail;
  return {
    ...state,
    historical,
    canAct,
    canStop: visible && !historical && state.canStop,
    detail:
      detail && !canAct && detail.actions?.length
        ? { ...detail, actions: [] }
        : detail,
    refresh: () => taskObserver.refresh(ref),
    invoke: (action?: NonNullable<HostTaskDetail["actions"]>[number]) => {
      if (visible && !historical) void taskObserver.command(ref, action);
    },
  };
}

export function useConfirmedStart(detail?: HostTaskDetail) {
  const [snapshot, setSnapshot] = useState<ConfirmedStart>();
  const origin = detail?.host?.origin;
  const task = detail?.task;
  const enabled =
    !!origin &&
    !!detail &&
    !detail.record &&
    !reportFacts(detail).history &&
    !reportFacts(detail).inconsistent;
  useEffect(() => {
    if (!origin || !enabled || !window.qa.confirmedStart) return;
    let active = true;
    const { pluginId, chainId, requestId, previewId } = origin;
    void window.qa
      .confirmedStart({ pluginId, chainId, requestId, previewId })
      .then((value) => {
        if (
          active &&
          value?.resolution.status === "accepted" &&
          value.resolution.taskId === origin.taskId &&
          value.request.requestId === requestId &&
          value.request.collection.pluginId === pluginId &&
          value.request.chainId === chainId &&
          value.preview.id === previewId &&
          value.preview.requestId === requestId
        )
          setSnapshot(value);
      })
      .catch(() => {
        /* A missing snapshot never falls back to a mutable editor. */
      });
    return () => {
      active = false;
    };
  }, [
    enabled,
    origin?.pluginId,
    origin?.taskId,
    origin?.requestId,
    origin?.previewId,
    detail?.host?.hostId,
  ]);
  if (
    enabled &&
    task &&
    snapshot?.request.requestId === task.requestId &&
    snapshot.preview.id === origin?.previewId &&
    snapshot.request.collection.id === task.collectionId &&
    snapshot.resolution.status === "accepted" &&
    snapshot.resolution.taskId === task.id
  )
    return snapshot;
}

// Non-studio entry points do not have a persistent input revision. The local
// revision only advances when a submitted input changes, not on navigation.
export function usePreviewScope(
  pluginId: string,
  chainId: string,
  draftId: string,
  fingerprint: string,
) {
  const revision = useRef(Date.now());
  const last = useRef(fingerprint);
  useLayoutEffect(() => {
    if (last.current === fingerprint) return;
    last.current = fingerprint;
    revision.current = Math.max(revision.current + 1, Date.now());
    void invalidatePreview(pluginId, {
      chainId,
      draftId,
      inputRev: revision.current,
    }).catch(() => {});
  }, [pluginId, chainId, draftId, fingerprint]);
  return () => ({ chainId, draftId, inputRev: revision.current });
}
