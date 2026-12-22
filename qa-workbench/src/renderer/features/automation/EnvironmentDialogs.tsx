import {
  recordToolReadback,
  toolApplicationKey,
  removeBuildVersion,
} from "../../../domain/automation/buildTargets";
import { setTargetMaterial } from "../../../domain/automation/automaticBuild";
import { awaitDraftWrite } from "../../draftStore";
import { Dialog, PathInput } from "../../components/Dialog";
import { targetFingerprint } from "../../../domain/automation/targetDrafts";
import { readDraft } from "../../components/useDraft";
import { buildDraftSchema, freshMaterialTarget } from "./buildStudioModel";
import {
  BuildEnvironment,
  DashboardVersionPicker,
  withEnvironment,
} from "./BuildEnvironment";
import { AutomaticAgcDialog, BuildMaterials } from "./BuildMaterials";
import { AutomaticProjectEditor } from "./AutomaticBuildStudio";
import { setAgcMaterial } from "./automaticBuildDraft";
import { BuildProjectCreation } from "./BuildProjectCreation";
import { freshVersionTarget } from "./BuildVersionEditor";
import { versionTitle, versionValue } from "./BuildVersionTargets";

import { TargetFields } from "./BuildStudioPanels";
import { type StudioParts } from "./useBuildStudio";
export function EnvironmentDialogs({
  modal,
  dashboard,
  plugin,
  envPath,
  setModal,
  addVersions,
  caseTargets,
  target,
  dashboardVersion,
  creatorSettings,
  data,
  changeTarget,
  version,
  singleDirect,
  versionRows,
  resetPreview,
  draft,
  selectVersion,
  creator,
  changeEnvironment,
  chain,
  installation,
  creationRecovery,
  ownerId,
  projectCreations,
  useCreatedProject,
  storage,
  interactive,
  multiProject,
  setMultiProject,
  properties,
  automaticAgc,
  toolKey,
  creatorBuild,
  itemChain,
  bucket,
  activeUse,
  roundDraft,
  slot,
  setPreview,
  initial,
  setNotice,
}: StudioParts["environmentDialogs"]) {
  return (
    <>
      {" "}
      {modal === "buildVersions" && dashboard && (
        <DashboardVersionPicker
          plugin={plugin}
          path={envPath}
          mode="versionItems"
          close={() => setModal(null)}
          apply={(targets) =>
            addVersions(targets.map((item) => freshVersionTarget(item, false)))
          }
        />
      )}
      {modal === "newBuildVersion" && caseTargets && (
        <BuildEnvironment
          target={freshVersionTarget(target, false)}
          remember={false}
          initialMode="direct"
          directOnly
          confirmLabel="加入本轮构建"
          close={() => setModal(null)}
          apply={(item) => addVersions([freshVersionTarget(item, false)])}
        />
      )}
      {modal === "automaticProject" && dashboardVersion && (
        <AutomaticProjectEditor
          row={dashboardVersion}
          defaultTemplate={creatorSettings.defaultTemplate}
          close={() => setModal(null)}
          save={(row) => {
            const next = { ...data.target };
            delete next.projectPath;
            delete next.template;
            changeTarget({
              ...next,
              ...(row.projectPath && { projectPath: row.projectPath }),
              ...(row.template && { template: row.template }),
            });
            setModal(null);
          }}
        />
      )}
      {modal === "removeBuildVersion" &&
        (version || singleDirect) &&
        caseTargets && (
          <Dialog
            title="移出本轮版本"
            onClose={() => setModal(null)}
            footer={
              <>
                <button onClick={() => setModal(null)}>取消</button>
                <button
                  onClick={() => {
                    const remaining = versionRows.filter(
                      (row) => row.id !== version?.id,
                    );
                    resetPreview();
                    draft.setDraft((previous) =>
                      version
                        ? removeBuildVersion(previous, caseTargets, version.id)
                        : {
                            ...previous,
                            singleItem: undefined,
                            definitions: undefined,
                            target: {},
                            excluded: [],
                            origins: {},
                            choices: undefined,
                            collection: {
                              ...previous.collection,
                              groups: undefined,
                              cases: [],
                            },
                          },
                    );
                    selectVersion(remaining[0]?.id ?? "");
                    setModal(null);
                  }}
                >
                  确认移出
                </button>
              </>
            }
          >
            <p>移出 {versionTitle(target)} 及其本轮组合。</p>
          </Dialog>
        )}
      {modal === "buildVersion" && dashboard && (
        <DashboardVersionPicker
          plugin={plugin}
          path={envPath}
          mode="build"
          target={target}
          close={() => setModal(null)}
          apply={(v) => changeTarget(withEnvironment(target, v))}
        />
      )}
      {(modal === "environment" ||
        modal === "environmentDirect" ||
        modal === "environmentDashboard") &&
        (creator ? (
          <BuildEnvironment
            target={target}
            initialMode={
              modal === "environmentDirect"
                ? "direct"
                : modal === "environmentDashboard"
                  ? "dashboard"
                  : undefined
            }
            close={() => setModal(null)}
            apply={changeEnvironment}
          />
        ) : (
          <TargetFields
            title="PinK 启动环境"
            keys={["executable", "version"]}
            chain={chain}
            target={target}
            close={() => setModal(null)}
            apply={changeTarget}
          />
        ))}
      {modal === "createProject" && (installation || creationRecovery) && (
        <BuildProjectCreation
          installation={installation}
          roundId={ownerId}
          targetItemId={version?.id}
          originalProjectPath={versionValue(data.target.projectPath)}
          defaultTemplate={
            target.template === "gi" || target.template === "hello-world"
              ? target.template
              : creatorSettings.defaultTemplate
          }
          defaultParentDirectory={creatorSettings.projectRoot}
          recovery={creationRecovery}
          record={projectCreations.record}
          useProject={useCreatedProject}
          waitForDraft={() => awaitDraftWrite(storage)}
          close={() => setModal(null)}
        />
      )}
      {modal === "project" && (version || interactive) && (
        <Dialog
          title="选择工程"
          onClose={() => setModal(null)}
          footer={
            <>
              <button onClick={() => setModal(null)}>取消</button>
              <button
                className="primary"
                onClick={() => {
                  changeTarget({ ...target, projectPath: multiProject.trim() });
                  setModal(null);
                }}
              >
                用于此版本
              </button>
            </>
          }
        >
          <PathInput
            label="工程目录"
            value={multiProject}
            onChange={setMultiProject}
          />
        </Dialog>
      )}
      {modal === "project" && !version && !interactive && (
        <TargetFields
          title="本轮目标"
          keys={Object.keys(properties).filter(
            (k) =>
              ![
                "launchMode",
                "creatorPath",
                "dashboardPath",
                "executable",
                "version",
                "platformIds",
                "platforms",
                "agcServiceConfigPath",
                "replaceAgcServiceConfig",
                "creationReceiptId",
                "materialsPath",
              ].includes(k),
          )}
          chain={chain}
          target={target}
          close={() => setModal(null)}
          apply={(v) =>
            changeTarget(
              v.projectPath !== target.projectPath ? freshMaterialTarget(v) : v,
            )
          }
        />
      )}
      {(modal === "roundAgc" || modal === "versionAgc") &&
        automaticAgc &&
        dashboardVersion && (
          <AutomaticAgcDialog
            settings={creatorSettings}
            row={modal === "versionAgc" ? dashboardVersion : undefined}
            close={() => setModal(null)}
            save={(material) => {
              const itemId =
                modal === "versionAgc"
                  ? dashboardVersion.versionItemId
                  : undefined;
              resetPreview();
              draft.setDraft((previous) =>
                setAgcMaterial(previous, itemId, material),
              );
              setModal(null);
            }}
          />
        )}
      {modal === "materials" && (
        <BuildMaterials
          key={toolKey}
          pluginId={plugin.id}
          chain={creatorBuild && !automaticAgc ? itemChain : chain}
          target={target}
          toolsOnly={automaticAgc}
          observation={bucket?.attempt?.actualTarget?.androidTools}
          preparation={activeUse?.managementOnly ? undefined : activeUse}
          lastApplied={
            roundDraft.toolReadbacks?.[slot]?.target ===
            targetFingerprint(target, plugin.id)
              ? roundDraft.toolReadbacks[slot].report
              : undefined
          }
          change={(next) => {
            if (!creatorBuild || !properties.agcServiceConfigPath) {
              changeTarget(next);
              return;
            }
            resetPreview();
            draft.setDraft((previous) =>
              setTargetMaterial(previous, version?.id, {
                agcServiceConfigPath: versionValue(next.agcServiceConfigPath),
                replaceAgcServiceConfig: next.replaceAgcServiceConfig === true,
              }),
            );
          }}
          close={() => setModal(null)}
          applying={() => setPreview(undefined)}
          applied={(report, submitted) => {
            if (creatorBuild) {
              const latest = buildDraftSchema.safeParse(
                readDraft(storage) ?? initial,
              ).data;
              if (
                !latest ||
                !toolKey ||
                toolApplicationKey(latest, slot) !== toolKey
              )
                return;
            }
            draft.setDraft((previous) => ({
              ...recordToolReadback(previous, slot, target, submitted, report),
              singleItem: previous.singleItem && {
                ...previous.singleItem,
                toolsChanged: true,
              },
              targetDrafts: previous.targetDrafts?.map((b) => ({
                ...b,
                toolsChanged: true,
              })),
            }));
            setNotice(report.message + "。重新获取用例可更新候选值。");
          }}
        />
      )}
    </>
  );
}
