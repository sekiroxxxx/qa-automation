import { awaitDraftWrite } from "../../draftStore";
import { collectionMembers } from "@qa/automation-contracts";
import { savedCollectionSchema } from "../../../domain/automation/collections";
import { Dialog } from "../../components/Dialog";
import { replaceStoredDraft } from "../../components/useDraft";
import { chooseFile } from "../../browserBridge";
import {
  asGroups,
  defaultCreatorSettings,
  freshMaterialTarget,
  sameCreatorTarget,
} from "./buildStudioModel";
import {
  environmentValues,
  rememberedEnvironment,
  withEnvironment,
} from "./BuildEnvironment";
import { clearAgcApprovals } from "./automaticBuildDraft";
import { memberValues } from "./CollectionSnapshot";
import { type StudioParts, type Modal } from "./useBuildStudio";
export function CollectionDialogs({
  modal,
  setModal,
  relevant,
  load,
  hasRoundContent,
  chain,
  target,
  plugin,
  perform,
  error,
  busy,
  name,
  stale,
  storeCollection,
  add,
  change,
  data,
  c,
  defs,
  active,
  adjusting,
  newPlatform,
  setNewPlatform,
  platforms,
  setName,
  missing,
  isolatedRetry,
  storage,
  supportsRefs,
  checkReferences,
  returnToRound,
  convertLegacy,
  resetPreview,
  draft,
  creatorSettings,
  creator,
  caseTargets,
  setScene,
  setEditQueue,
  creatorBuild,
  initial,
  collectionId,
  setPrep,
}: StudioParts["collectionDialogs"]) {
  return (
    <>
      {" "}
      {modal === "load" && (
        <Dialog title="载入用例集合" onClose={() => setModal(null)}>
          {relevant.map((s) => (
            <div className="section-heading" key={s.collection.id}>
              <strong>{s.collection.title}</strong>
              <div className="toolbar">
                <button onClick={() => load(s, hasRoundContent)}>
                  {hasRoundContent ? "追加到本轮" : "载入本轮"}
                </button>
                {hasRoundContent && (
                  <button onClick={() => load(s, false)}>替换本轮</button>
                )}
              </div>
            </div>
          ))}
          {chain.presets.map((p) => (
            <button
              key={p.id}
              onClick={() =>
                load(
                  {
                    collection: p,
                    target,
                    definitions: chain.cases,
                    pluginName: plugin.name,
                  },
                  hasRoundContent,
                )
              }
            >
              取用预设 · {p.title}
            </button>
          ))}
          {!relevant.length && !chain.presets.length && (
            <p>当前链路没有已保存集合，可直接选取本轮用例。</p>
          )}
          <button
            onClick={() =>
              void perform("other", async () => {
                const file = await chooseFile();
                if (file) {
                  const v = savedCollectionSchema.parse(
                    JSON.parse(await file.text()),
                  );
                  load(v, hasRoundContent);
                }
              })
            }
          >
            导入集合文件
          </button>
          {error && <p role="alert">{error}</p>}
        </Dialog>
      )}
      {(["rename", "newGroup", "save"] as Modal[]).includes(modal) && (
        <Dialog
          title={
            modal === "save"
              ? "保存个人集合"
              : modal === "rename"
                ? "修改组名"
                : "新建执行组"
          }
          onClose={() => {
            if (!busy) setModal(null);
          }}
          footer={
            <>
              <button disabled={busy} onClick={() => setModal(null)}>
                取消
              </button>
              <button
                className="primary"
                disabled={busy || !name.trim() || (modal === "save" && stale)}
                onClick={() => {
                  if (modal === "save") void perform("other", storeCollection);
                  else if (modal === "newGroup") add(false);
                  else {
                    change({
                      ...data,
                      collection: {
                        ...c,
                        cases: [],
                        groups: asGroups(c, defs).map((g) =>
                          g.groupId === active?.id
                            ? { ...g, title: name.trim() }
                            : g,
                        ),
                      },
                    });
                    setModal(null);
                  }
                }}
              >
                确认
              </button>
            </>
          }
        >
          {adjusting && modal === "newGroup" && (
            <label className="field">
              平台
              <select
                value={newPlatform}
                onChange={(e) => setNewPlatform(e.target.value)}
              >
                {platforms.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.title}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="field">
            名称
            <input value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          {error && <p role="alert">{error}</p>}
        </Dialog>
      )}
      {modal === "revision" && (
        <Dialog title="核对当前修订" onClose={() => setModal(null)}>
          <p>
            {c.revision} → {chain.revision}
          </p>
          {collectionMembers(c).map((m) => (
            <p key={m.instanceId}>
              {defs.find((d) => d.id === m.caseId)?.title ?? m.caseId} ·{" "}
              {memberValues(
                defs.find((d) => d.id === m.caseId),
                m.parameters,
              )}
            </p>
          ))}
          <button
            disabled={missing}
            onClick={() => {
              change({
                ...data,
                collection: { ...c, revision: chain.revision },
              });
              setModal(null);
            }}
          >
            确认采用当前修订
          </button>
        </Dialog>
      )}
      {modal === "discardReplay" && isolatedRetry && (
        <Dialog title="放弃复跑修改？" onClose={() => setModal(null)}>
          <p>再次从原报告进入时将按原计划重新生成。主稿和未结请求仍会保留。</p>
          <button onClick={() => setModal(null)}>取消</button>
          <button
            onClick={() =>
              void perform("other", async () => {
                const problem = replaceStoredDraft(storage, null);
                if (problem) throw new Error(problem);
                await awaitDraftWrite(storage);
                if (supportsRefs) checkReferences();
                setModal(null);
                returnToRound?.();
              })
            }
          >
            确认放弃
          </button>
        </Dialog>
      )}
      {modal === "convertLegacy" && convertLegacy && (
        <Dialog title="切换原草稿的测试范围？" onClose={() => setModal(null)}>
          <p>
            保留版本顺序、工程、已有组合和稳定用例草稿。每版改用配置用例，须选择实际工程并重新预览。整轮默认材料不再生效，替换许可需要重新确认。
          </p>
          <p>切换后无法从工作区新建全部平台测试。历史记录仍可按原范围复跑。</p>
          <button onClick={() => setModal(null)}>取消</button>
          <button
            className="primary"
            onClick={() => {
              resetPreview();
              draft.setDraft((previous) =>
                clearAgcApprovals({
                  ...previous,
                  creatorSettings: {
                    ...creatorSettings,
                    previewScope: "selected-groups" as const,
                  },
                }),
              );
              setModal(null);
            }}
          >
            确认切换
          </button>
        </Dialog>
      )}
      {modal === "newRound" && (
        <Dialog title="开始新一轮测试？" onClose={() => setModal(null)}>
          <p>
            {isolatedRetry
              ? "放弃当前复跑稿的修改，沿用当前工程。完整队列不受影响。"
              : "清空本轮的选择和临时取值，沿用当前工程。"}
            {creator
              ? "有默认启动环境时，新一轮会采用该环境。"
              : "启动环境一并沿用。"}
          </p>
          <button onClick={() => setModal(null)}>取消</button>
          <button
            onClick={() => {
              const defaults = creator ? rememberedEnvironment() : undefined;
              const baseTarget = { ...target };
              if (caseTargets) delete baseTarget[caseTargets.itemIdKey];
              delete baseTarget.retainAfterBuild;
              const nextTarget = defaults
                ? withEnvironment(baseTarget, environmentValues(defaults))
                : baseTarget;
              if (!sameCreatorTarget(baseTarget, nextTarget))
                delete nextTarget.creationReceiptId;
              delete nextTarget.template;
              setScene(false);
              setEditQueue(false);
              resetPreview();
              draft.setDraft({
                ...(creatorBuild && {
                  draftId: crypto.randomUUID(),
                  creatorSettings: {
                    ...defaultCreatorSettings,
                    previewScope: "selected-groups" as const,
                  },
                }),
                ...(isolatedRetry && {
                  creatorSettings: {
                    ...defaultCreatorSettings,
                    previewScope: "selected-groups" as const,
                    retry: true,
                  },
                }),
                target: freshMaterialTarget(nextTarget),
                collection: {
                  ...initial.collection,
                  id: isolatedRetry ? collectionId : crypto.randomUUID(),
                  cases: [],
                  groups: undefined,
                },
              });
              setPrep(undefined);
              setModal(null);
            }}
          >
            开始新一轮
          </button>
        </Dialog>
      )}
    </>
  );
}
