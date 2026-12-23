import { useEffect, useMemo, useState } from "react";
import type { PluginCatalog } from "../../../shared/bridge";
import { message } from "./presentation";
import { useTasks } from "./useTasks";

// A view consumes the window's existing task observer. Archived tasks must
// remain readable even when their plugin no longer appears in the catalog.
export function useTaskWorkspace(visible = true, pluginId?: string) {
  const [catalog, setCatalog] = useState<PluginCatalog>();
  const { tasks, errors, loading: tasksLoading } = useTasks(visible);
  useEffect(() => {
    let live = true;
    void window.qa.plugins().then(
      (value) => {
        if (live) setCatalog(value);
      },
      (error) => {
        if (live) setCatalog({ plugins: [], errors: [message(error)] });
      },
    );
    return () => {
      live = false;
    };
  }, []);

  const plugins = useMemo(() => {
    const entries = catalog?.plugins ?? [];
    return pluginId ? entries.filter((p) => p.id === pluginId) : entries;
  }, [catalog, pluginId]);
  const visibleTasks = useMemo(
    () => (pluginId ? tasks.filter((t) => t.pluginId === pluginId) : tasks),
    [tasks, pluginId],
  );
  return {
    loaded: !!catalog,
    hostId: catalog?.hostId,
    catalogErrors: catalog?.errors ?? [],
    plugins,
    tasks: visibleTasks,
    tasksLoading,
    errors,
  };
}
