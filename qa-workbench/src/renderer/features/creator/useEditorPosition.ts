import { z } from "zod";
import type { CaseDefinition } from "@qa/automation-contracts";
import { useViewState } from "../../components/useDraft";
import {
  singleSlot,
  type StableBinding,
} from "../../../domain/automation/stableCases";
import { creatorPlatformCategory } from "../automation/BuildPlatformTree";

const railViewSchema = z.object({
  versionsFolded: z.boolean().optional(),
  platformsByVersion: z
    .record(
      z.string(),
      z.object({
        categories: z.record(z.string(), z.boolean()).optional(),
        platforms: z.array(z.string()).optional(),
      }),
    )
    .optional(),
});

// A saved revision and the configuration being edited on the same version
// have independent positions. Preserve existing storage keys when promoting
// a single target to a multi-version round.
export function useEditorPosition(
  storage: string,
  pluginId: string,
  chainId: string,
  collectionId: string,
  round: boolean,
  version: { id: string } | undefined,
  applied?: StableBinding,
) {
  const slot = version?.id ?? singleSlot;
  const singleView = useViewState("build-platform:" + storage, "", z.string());
  const singleFocus = useViewState(
    "execution-group:" +
      pluginId +
      ":" +
      chainId +
      ":" +
      (round ? "round" : collectionId),
    "",
    z.string(),
  );
  const selection = useViewState(
    "build-version-position:" + storage,
    {},
    z.record(
      z.string(),
      z.object({
        platform: z.string().optional(),
        group: z.string().optional(),
      }),
    ),
  );
  function positionKey(id: string, binding?: StableBinding) {
    return binding ? JSON.stringify([id, binding.snapshot.collection.id]) : id;
  }
  function versionPosition(
    key: "platform" | "group",
    fallback: typeof singleView,
  ) {
    if (!version && !applied) return fallback;
    const id = positionKey(slot, applied);
    return {
      draft: selection.draft[id]?.[key] ?? "",
      setDraft: (value: string) =>
        selection.setDraft((previous) => ({
          ...previous,
          [id]: { ...previous[id], [key]: value },
        })),
    };
  }
  const view = versionPosition("platform", singleView);
  const focus = versionPosition("group", singleFocus);
  const rail = useViewState("build-rail:" + storage, {}, railViewSchema);
  const railScope =
    (version ? "version:" + version.id : "single-version") +
    (applied ? ":" + applied.snapshot.collection.id : "");
  const platformFold = rail.draft.platformsByVersion?.[railScope] ?? {};
  function setPlatformFold(
    update: (value: typeof platformFold) => typeof platformFold,
  ) {
    rail.setDraft((previous) => ({
      ...previous,
      platformsByVersion: {
        ...previous.platformsByVersion,
        [railScope]: update(previous.platformsByVersion?.[railScope] ?? {}),
      },
    }));
  }

  function promote(firstId: string, binding?: StableBinding) {
    selection.setDraft((old) => ({
      ...old,
      [firstId]: { platform: singleView.draft, group: singleFocus.draft },
      ...(binding && {
        [positionKey(firstId, binding)]:
          old[positionKey(singleSlot, binding)] ?? {},
      }),
    }));
  }
  function reveal(
    groupId: string,
    platformId: string | undefined,
    dfn: CaseDefinition | undefined,
    versionId?: string,
    bound?: StableBinding,
  ) {
    if (versionId || bound)
      selection.setDraft((prev) => ({
        ...prev,
        [positionKey(versionId ?? singleSlot, bound)]: {
          group: groupId,
          platform: platformId,
        },
      }));
    else {
      singleFocus.setDraft(groupId);
      singleView.setDraft(platformId ?? "");
    }
    if (platformId) {
      const railKey =
        (versionId ? "version:" + versionId : "single-version") +
        (bound ? ":" + bound.snapshot.collection.id : "");
      rail.setDraft((prev) => {
        const last = prev.platformsByVersion?.[railKey];
        return {
          ...prev,
          platformsByVersion: {
            ...prev.platformsByVersion,
            [railKey]: {
              categories: {
                ...last?.categories,
                ...(dfn ? { [creatorPlatformCategory(dfn)]: false } : {}),
              },
              platforms: last?.platforms?.filter((id) => id !== platformId),
            },
          },
        };
      });
    }
  }
  return {
    view,
    focus,
    rail,
    railScope,
    platformFold,
    setPlatformFold,
    promote,
    reveal,
  };
}
