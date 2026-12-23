import { AutomaticBuildPreview } from "./AutomaticBuildStudio";
import { CreatorPlan } from "./CreatorPlan";
import { ExecutionPreview } from "./ExecutionPreview";
import { singleSlot } from "../../../domain/automation/stableCases";
import { sourceLabel } from "../../../domain/automation/versionChoices";
import { type StudioParts } from "./useBuildStudio";
export function StudioPreview({
  preview,
  automaticRows,
  leavePlan,
  planPosition,
  changePlanPosition,
  creatorSettings,
  selectVersion,
  editor,
  creatorWorkflow,
  defs,
  openAdjust,
  setFieldSearch,
  setMemberFocus,
  setFieldFocus,
  version,
  roundDraft,
  origins,
  returnGroup,
  reviewId,
  applied,
  selectedTotal,
  scoped,
  actionHost,
  setPreview,
  units,
  selectUnit,
  review,
  start,
  automaticAvailable,
}: StudioParts["studioPreview"]) {
  return (
    <>
      {" "}
      {preview?.automatic && automaticRows ? (
        <>
          <p className="hint">
            接入后按实际发现的平台确定每组核验项，再提交构建。沿用工程配置时不推断字段预期，报告列出产物证据和未覆盖项。
          </p>
          <AutomaticBuildPreview
            preview={preview.plan}
            back={leavePlan}
            position={{
              expanded: planPosition.expanded,
              select: changePlanPosition,
            }}
            versionItems={automaticRows}
            settings={creatorSettings}
            selected={planPosition.current}
            canStart={preview.plan.canStart && !!preview.plan.automaticPlan}
            adjust={(id) => {
              selectVersion(id);
              requestAnimationFrame(() =>
                editor.current
                  ?.querySelector<HTMLButtonElement>("[data-version-project]")
                  ?.focus(),
              );
            }}
          />
        </>
      ) : preview && creatorWorkflow ? (
        <CreatorPlan
          omitted={preview.omitted}
          localValidation={preview.localValidation}
          plan={preview.plan}
          collection={preview.collection}
          target={preview.target}
          versioned={preview.versioned}
          definitions={preview.definitions ?? defs}
          selected={planPosition.current}
          position={{
            expanded: planPosition.expanded,
            select: changePlanPosition,
          }}
          adjust={(g, field, instance) => {
            openAdjust(g.groupId, g.targetItemId, true);
            if (field) {
              setFieldSearch(field === "useCurrentConfiguration" ? "" : field);
              setMemberFocus(
                instance
                  ? (preview.originalMembers?.get(instance) ?? instance)
                  : "",
              );
              setFieldFocus(field);
            }
          }}
          back={leavePlan}
          origins={version ? roundDraft.origins : origins}
          source={(id) => sourceLabel(preview.sources?.[id || singleSlot])}
          editVersion={(id) => openAdjust(undefined, id || undefined, true)}
          updated={
            returnGroup ? { id: returnGroup.id, groupId: reviewId } : undefined
          }
        />
      ) : preview ? (
        <ExecutionPreview
          plan={preview.plan}
          collection={preview.collection}
          definitions={preview.definitions ?? defs}
          totalGroups={
            applied
              ? selectedTotal
              : ((preview.versioned
                  ? roundDraft.collection.groups
                  : scoped.groups
                )?.length ?? 0)
          }
          byTarget={false}
          versioned={preview.versioned}
          origins={version ? (roundDraft.origins ?? origins) : origins}
          actionHost={actionHost}
          adjust={(gid, mid, targetId) => {
            setPreview(undefined);
            if (targetId && targetId !== version?.id) {
              selectVersion(targetId);
              return;
            }
            const u = units.find(
              (g) =>
                g.id === gid || g.members.some((m) => m.instanceId === mid),
            );
            if (u) selectUnit(u);
          }}
          previewReady={review}
          start={start}
          startLabel={automaticAvailable ? "开始构建" : undefined}
        />
      ) : null}
    </>
  );
}
