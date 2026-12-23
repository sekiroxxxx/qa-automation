import { useState } from "react";
import { ExecutorRecovery } from "./ExecutorRecovery";
import { BuildStudio } from "../automation/BuildStudio";
import { isCreatorBuild } from "../automation/buildStudioModel";
import { HistoricalReport } from "../automation/useTasks";
import {
  useBuildWorkspace,
  type WorkspaceProps,
} from "../automation/useWorkspace";

export function CreatorBuildWorkspace(
  props: WorkspaceProps & { historical: boolean },
) {
  const [revision, setRevision] = useState(0);
  return (
    <Workspace
      key={revision}
      {...props}
      onRecovered={() => setRevision((value) => value + 1)}
    />
  );
}

function Workspace(
  props: WorkspaceProps & { historical: boolean; onRecovered: () => void },
) {
  const {
    taskView,
    creatorChain,
    loaded,
    error,
    catalogErrors,
    errors,
    tasks,
    plugins,
    studioProps,
    studioKey,
  } = useBuildWorkspace(props, true);
  if (taskView)
    return (
      <HistoricalReport.Provider value={props.historical || !creatorChain}>
        {taskView}
      </HistoricalReport.Provider>
    );
  if (!loaded) return <p role="status">正在读取 Creator 执行器…</p>;
  const notices = [...new Set([...catalogErrors, ...errors])];
  if (!creatorChain)
    return (
      <ExecutorRecovery
        onRecovered={props.onRecovered}
        errors={[
          ...(plugins.length
            ? [
                "当前 Creator 执行器不支持按版本获取用例，请选择兼容的执行器目录。",
              ]
            : []),
          error,
          ...notices,
        ].filter(Boolean)}
        saved={props.saved}
        tasks={tasks.filter((t) => isCreatorBuild(t.pluginId, t.chainId))}
        openTask={props.openTask}
      />
    );
  return (
    <section className="automation-workspace" data-page="automation-entry">
      <div className="automation-workbody">
        {error && (
          <p role="alert" className="error-text">
            {error}
          </p>
        )}
        {notices.map((e) => (
          <p role="status" className="notice" key={e}>
            {e}
          </p>
        ))}
        {studioProps?.chain === creatorChain ? (
          <BuildStudio key={studioKey} {...studioProps} />
        ) : (
          <p role="status">正在打开工作区…</p>
        )}
      </div>
    </section>
  );
}
