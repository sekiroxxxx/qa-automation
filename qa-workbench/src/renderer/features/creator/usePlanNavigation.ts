import { useState, useEffect, useRef, type RefObject } from "react";
import type {
  TaskPreview,
  Collection,
  CaseDefinition,
} from "@qa/automation-contracts";
import type { BuildTarget } from "../automation/buildStudioModel";
import type { VersionPreview } from "../automation/BuildVersionTargets";
import type { subsetForPreview } from "../../../domain/automation/buildPlan";
import type { recordedSources } from "../../../domain/automation/versionChoices";
type Preview = {
  plan: TaskPreview;
  collection: Collection;
  target: BuildTarget;
  versioned?: VersionPreview;
  automatic?: true;
  definitions?: CaseDefinition[];
  originalGroups?: Map<string, string>;
  fingerprint?: string;
  inputRev?: number;
  originalMembers?: Map<string, string>;
  localValidation?: boolean;
  subset?: ReturnType<typeof subsetForPreview>;
  omitted?: string[];
  sources?: ReturnType<typeof recordedSources>;
};
export function usePlanNavigation(
  editor: RefObject<HTMLElement | null>,
  restoreComparison: (value: boolean) => void,
  resetEditorTab: () => void,
) {
  const [preview, setPreview] = useState<Preview>();
  // Plan navigation must never mutate a version's editor bookmark.
  const [planPosition, setPlanPosition] = useState<{
    current?: string;
    expanded: string[];
  }>({ expanded: [] });
  const beforePlan = useRef({ scroll: 0, comparing: false });
  const [returnGroup, setReturnGroup] = useState<{
    id?: string;
    groupId?: string;
  }>();

  function beginPlan(
    versioned: VersionPreview | undefined,
    requestedId: string | undefined,
    subset: boolean,
    comparing: boolean,
  ) {
    const ids = versioned?.request.targetDefinitions?.map(
      (t) => t.targetItemId,
    );
    const current =
      ids && !ids.includes(requestedId ?? "") ? ids[0] : requestedId;
    if (!subset)
      beforePlan.current = {
        scroll: editor.current?.scrollTop ?? 0,
        comparing,
      };
    setPlanPosition({ current, expanded: ids ?? [current ?? ""] });
    if (editor.current) editor.current.scrollTop = 0;
  }
  function changePlanPosition(id: string, expanded: string[]) {
    setPlanPosition({ current: id, expanded });
  }
  function leavePlan() {
    restoreComparison(beforePlan.current.comparing);
    requestAnimationFrame(() => {
      if (editor.current) editor.current.scrollTop = beforePlan.current.scroll;
    });
    setPreview(undefined);
    setReturnGroup(undefined);
    resetEditorTab();
  }
  return {
    changePlanPosition,
    leavePlan,
    planPosition,
    preview,
    setPreview,
    returnGroup,
    setReturnGroup,
    beginPlan,
  };
}

export function useReviewFocus(
  editor: RefObject<HTMLElement | null>,
  preview: Preview | undefined,
  returnGroup: { id?: string; groupId?: string } | undefined,
  adjusting: boolean,
  creatorWorkflow: boolean,
) {
  const reviewId =
    preview?.originalGroups && returnGroup?.groupId
      ? [...preview.originalGroups].find(
          ([actual, original]) =>
            original === returnGroup.groupId &&
            preview.collection.groups?.some(
              (g) => g.groupId === actual && g.targetItemId === returnGroup.id,
            ),
        )?.[0]
      : returnGroup?.groupId;
  useEffect(() => {
    if (!creatorWorkflow || !returnGroup?.groupId || adjusting) return;
    const gid = returnGroup.groupId;
    const match = reviewId;
    const frame = requestAnimationFrame(() => {
      const el = editor.current?.querySelector<HTMLElement>(
        '[data-review-group="' + CSS.escape(match ?? gid) + '"]',
      );
      const node =
        el ??
        (preview && returnGroup.id
          ? editor.current?.querySelector<HTMLElement>(
              '[data-preview-target="' + CSS.escape(returnGroup.id) + '"]',
            )
          : null);
      if (node) {
        node.scrollIntoView({ block: "nearest" });
        node.focus({ preventScroll: true });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [preview, returnGroup, reviewId, adjusting, creatorWorkflow]);

  return reviewId;
}
