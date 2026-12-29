import { lazy, Suspense, useEffect, useRef, useState } from "react";
import type { State } from "../shared/model";
import type { SavedCollection } from "../domain/automation/collections";
import { WorkbenchShell } from "./features/suites/WorkbenchShell";
import { initializeDraftStore } from "./draftStore";
import { Feedback } from "./components/Feedback";
import { PersistenceError } from "./localDatabase";
import { taskObserver, taskStarts } from "./features/automation/taskRuntime";
import { reconcilePreparations } from "./features/automation/buildReferences";

// Only enabled modules enter the application graph. A route change must never
// tear down observers, recovery of a pending start, or preparation ownership.
const ActiveModule = lazy(() => import("./features/creator/CreatorApp"));

export function App() {
  const [state, setState] = useState<State>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [saving, setSaving] = useState(false);
  const lock = useRef(false);
  const bootstrap = useRef<ReturnType<typeof window.qa.bootstrap> | null>(null);
  const fail = (e: unknown) =>
    setError(
      e instanceof PersistenceError
        ? e.message + " " + e.detail
        : e instanceof Error
          ? e.message
          : String(e),
    );
  useEffect(() => {
    let live = true;
    Promise.all([
      (bootstrap.current ??= window.qa.bootstrap()),
      initializeDraftStore(),
    ]).then(
      ([data]) => {
        if (live) setState(data.state);
      },
      (e) => {
        if (live) fail(e);
      },
    );
    return () => {
      live = false;
    };
  }, [retry]);
  const ready = !!state;
  useEffect(() => {
    if (!ready) return;
    const stop = taskObserver.mount();
    const recover = taskStarts.mount(reconcilePreparations);
    return () => {
      recover();
      stop();
    };
  }, [ready]);
  async function save(automationCollections: SavedCollection[]) {
    if (!state || lock.current) return false;
    lock.current = true;
    setSaving(true);
    setError("");
    try {
      setState(
        await window.qa.saveState(
          { ...state, automationCollections },
          state.revision,
        ),
      );
      return true;
    } catch (e) {
      fail(e);
      return false;
    } finally {
      lock.current = false;
      setSaving(false);
    }
  }
  const waiting = <p role="status">正在读取工作区…</p>;
  if (!state)
    return error ? (
      <section className="empty-state" role="alert">
        <h2>工作区读取失败</h2>
        <p>{error}</p>
        <button
          onClick={() => {
            bootstrap.current = null;
            setError("");
            setRetry((n) => n + 1);
          }}
        >
          重新读取
        </button>
      </section>
    ) : (
      waiting
    );
  return (
    <Feedback.Provider value={{ text: error, error: !!error }}>
      <WorkbenchShell library={{ saved: state.automationCollections, save }}>
        <fieldset
          className="creator-application"
          disabled={saving}
          aria-busy={saving}
          onClick={(e) => {
            (e.target as HTMLElement)
              .closest("button")
              ?.closest("details.more-menu")
              ?.removeAttribute("open");
          }}
        >
          {error && (
            <div role="alert" className="feedback error">
              {error}
              <button onClick={() => setError("")}>关闭提示</button>
            </div>
          )}
          <Suspense fallback={waiting}>
            <ActiveModule saved={state.automationCollections} save={save} />
          </Suspense>
        </fieldset>
      </WorkbenchShell>
    </Feedback.Provider>
  );
}
