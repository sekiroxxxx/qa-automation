import { Dialog } from "../../components/Dialog";
import { sameCreatorTarget } from "./buildStudioModel";
import { versionTitle } from "./BuildVersionTargets";
import { TargetQueuePanel } from "./TargetQueuePanel";
import { DashboardSessionPanel } from "./CreatorSessionPanel";
import { type StudioParts } from "./useBuildStudio";

export function StudioInspector({
  showInspector,
  showingScene,
  dashboard,
  envPath,
  target,
  version,
  sessionOwner,
  activeUse,
  activeTask,
  startedQueue,
  visible,
  roundDraft,
  bindingNotice,
  bucket,
  endPreparationBinding,
  ownerId,
  prep,
  tasks,
  openTask,
  dashboardQueue,
  connect,
  editQueue,
  plugin,
  plugins,
  switchChain,
  setScene,
  switchPage,
  setStartedQueue,
  setEditQueue,
}: StudioParts["studioInspector"]) {
  if (!showInspector) return null;
  if (showingScene) {
    const close = () => {
      setScene(false);
      setEditQueue(false);
    };
    return (
      <Dialog
        title={versionTitle(target) + " · 接入详情"}
        wide={editQueue}
        onClose={close}
        footer={<button onClick={close}>返回本轮</button>}
      >
        {!sessionOwner && !activeUse && !activeTask && !startedQueue && (
          <p className="notice">
            当前没有已核实的接入实例。可返回工作区选择工程并获取用例。
          </p>
        )}
        <p>
          解除绑定会释放本工作台的引用。关闭会请求退出
          Creator，仍有任务使用或归属未确认时须先核对。
        </p>
        <DashboardSessionPanel
          visible={visible}
          target={target}
          collectionId={roundDraft.collection.id}
          preparationRef={sessionOwner}
          preparationNotice={
            bindingNotice &&
            bindingNotice.requestId === bucket?.attempt?.requestId
              ? bindingNotice.note
              : undefined
          }
          onPreparationEnded={endPreparationBinding}
          draftId={ownerId}
          bindingRev={
            roundDraft.bindingRevisions?.[
              version?.id ?? bucket?.targetItemId ?? ""
            ] ?? 0
          }
          targetItemId={version?.id ?? bucket?.targetItemId}
          recent={
            startedQueue?.path === envPath ? startedQueue.task : undefined
          }
          preparation={
            prep && sameCreatorTarget(prep.target, target)
              ? prep.result.actualTarget
              : undefined
          }
          tasks={tasks}
          openTask={(t, versionItemId) =>
            openTask({ pluginId: t.pluginId, taskId: t.id }, versionItemId)
          }
        />
        {dashboard &&
          (!dashboardQueue || !activeTask) &&
          connect?.targetQueue &&
          (editQueue ? (
            <TargetQueuePanel
              plugin={plugin}
              plugins={plugins}
              chain={connect}
              queue={connect.targetQueue}
              sceneTarget={target}
              switchChain={switchChain}
              exit={close}
              history={() => {
                close();
                switchPage("history");
              }}
              openTask={openTask}
              onStarted={(task) => {
                setStartedQueue({ task, path: envPath });
                setEditQueue(false);
              }}
            />
          ) : (
            <button onClick={() => setEditQueue(true)}>编排接入队列</button>
          ))}
        {dashboard && startedQueue?.path === envPath && (
          <button
            className="text-button"
            onClick={() =>
              openTask({
                pluginId: startedQueue.task.pluginId,
                taskId: startedQueue.task.id,
              })
            }
          >
            查看刚启动的接入任务
          </button>
        )}
      </Dialog>
    );
  }
  return null;
}
