import { Dialog } from "../../components/Dialog";
import { asGroups } from "./buildStudioModel";
import { SaveStableDialog } from "./StableCases";
import { type StudioParts } from "./useBuildStudio";
export function GroupDialogs({
  capture,
  plugin,
  saved,
  save,
  stableEditor,
  setCapture,
  draft,
  returnToRound,
  setNotice,
  switchTo,
  setSwitchTo,
  useStable,
  clearFields,
  setClearFields,
  active,
  followProject,
  deleteGroup,
  setDeleteGroup,
  change,
  data,
  c,
  defs,
}: StudioParts["groupDialogs"]) {
  return (
    <>
      {" "}
      {capture && (
        <SaveStableDialog
          source={capture}
          pluginName={plugin.name}
          saved={saved}
          save={save}
          editing={stableEditor}
          close={() => setCapture(undefined)}
          done={(v) => {
            setCapture(undefined);
            if (stableEditor) {
              draft.clearDraft();
              returnToRound?.("library");
            } else
              setNotice(
                "已保存「" +
                  v.collection.title +
                  "」· 修订 " +
                  v.stable.revision +
                  "，本轮选择保持不变。",
              );
          }}
        />
      )}
      {switchTo && (
        <Dialog title="更换稳定用例" onClose={() => setSwitchTo(undefined)}>
          <p>
            当前版本有临时调整。改用「{switchTo.collection.title}
            」会替换这些临时调整，其他版本、工程和配置草稿保持不变。
          </p>
          <button onClick={() => setSwitchTo(undefined)}>取消</button>
          <button onClick={() => useStable(switchTo, true)}>更换并应用</button>
        </Dialog>
      )}
      {clearFields && (
        <Dialog title="沿用目标工程配置" onClose={() => setClearFields(false)}>
          <p>
            将清空「{active?.title}
            」在当前草稿中的指定字段，执行时使用工程的配置。已保存的用例保持不变。
          </p>
          <button onClick={() => setClearFields(false)}>取消</button>
          <button onClick={() => followProject(true, true)}>
            清空并沿用工程配置
          </button>
        </Dialog>
      )}
      {deleteGroup && (
        <Dialog title="删除组合" onClose={() => setDeleteGroup(undefined)}>
          <p>
            移除当前{stableEditor ? "草稿" : "版本"}的「{deleteGroup.title}」？
          </p>
          <button onClick={() => setDeleteGroup(undefined)}>取消</button>
          <button
            onClick={() => {
              change({
                ...data,
                collection: {
                  ...c,
                  cases: [],
                  groups: asGroups(c, defs).filter(
                    (g) => g.groupId !== deleteGroup.id,
                  ),
                },
                excluded: data.excluded?.filter((id) => id !== deleteGroup.id),
              });
              setDeleteGroup(undefined);
            }}
          >
            确认删除
          </button>
        </Dialog>
      )}
    </>
  );
}
