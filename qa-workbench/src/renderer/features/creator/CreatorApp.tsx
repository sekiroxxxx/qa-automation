import { buildDraftSchema } from "../../../domain/automation/buildDraft";
import { isStableCase } from "../../../domain/automation/stableCases";
import { readDraft } from "../../components/useDraft";
import { collectionDraftKey } from "../automation/collectionDrafts";
import { creatorRetryPrefix } from "../../../domain/automation/buildReplay";
import { useRef, useState } from "react";
import type { TaskRef } from "@qa/automation-contracts";
import type { SavedCollection } from "../../../domain/automation/collections";
import { CreatorBuildWorkspace } from "./CreatorBuildWorkspace";
import { RememberVersion } from "../automation/useTasks";
import { StartRecovery } from "../automation/StartRecovery";
import {
  lastPositions,
  storePositions,
  rememberChain,
} from "../workspace/navigationMemory";
import type { AutomationLocation, Page } from "../navigation";
import { isCreatorBuild } from "../automation/buildStudioModel";

type Entry = Extract<Page, { kind: "automation-entry" }>;
type Route =
  Entry | Extract<Page, { kind: "automation-run" | "automation-report" }>;
// The old personal collection editor and the stable editor shared a route.
// Resolve the identity before mounting either the editor or a task's back link.
function editorExists(id: string, saved: SavedCollection[]) {
  const base = saved.find(
    (item) =>
      isCreatorBuild(item.collection.pluginId, item.collection.chainId) &&
      item.collection.id === id,
  );
  if (base) return isStableCase(base);
  const key = collectionDraftKey({
    pluginId: "creator-build",
    chainId: "build",
    id,
  });
  const draft = buildDraftSchema.safeParse(readDraft(key)).data;
  return (
    !!draft?.stableEditing &&
    draft.collection.id === id &&
    isCreatorBuild(draft.collection.pluginId, draft.collection.chainId)
  );
}

function creatorEntry(
  saved: SavedCollection[],
  automation?: AutomationLocation,
): Entry {
  if (
    !automation ||
    (automation.view !== "round" && automation.view !== "editor") ||
    !isCreatorBuild(automation.pluginId, automation.chainId)
  )
    return { kind: "automation-entry" };
  if (
    automation.view === "editor" &&
    !editorExists(automation.collectionId, saved)
  ) {
    return {
      kind: "automation-entry",
      automation: {
        view: "round",
        pluginId: automation.pluginId,
        chainId: automation.chainId,
        collectionId: crypto.randomUUID(),
        studioPage: "work",
      },
    };
  }
  return { kind: "automation-entry", automation };
}

export function restoreCreatorRoute(
  page: Page,
  saved: SavedCollection[],
): Route {
  if (page.kind === "automation-entry")
    return creatorEntry(saved, page.automation);
  if (page.kind === "automation-run" && page.pluginId === "creator-build")
    return {
      ...page,
      back: creatorEntry(
        saved,
        page.back.kind === "automation-entry"
          ? page.back.automation
          : undefined,
      ),
    };
  return creatorEntry(saved);
}

export default function CreatorApp({
  saved,
  save,
}: {
  saved: SavedCollection[];
  save: (rows: SavedCollection[]) => Promise<boolean>;
}) {
  const [positions] = useState(lastPositions);
  const [route, setRoute] = useState(() =>
    restoreCreatorRoute(positions.automatic, saved),
  );
  const current = useRef(route);
  const versions = useRef(new Map<string, string>());
  function navigate(next: Route) {
    current.current = next;
    if (next.kind !== "automation-report") {
      positions.automatic = next;
      if (next.kind === "automation-entry" && next.automation)
        rememberChain(next.automation);
      storePositions(positions);
    }
    setRoute(next);
  }
  const origin = route.kind === "automation-entry" ? route : route.back;
  const location =
    origin.kind === "automation-entry" ? origin.automation : undefined;
  const history =
    location && "studioPage" in location && location.studioPage === "history";
  function open(ref: TaskRef, versionItemId?: string, live = false) {
    if (ref.pluginId !== "creator-build" || current.current !== route) return;
    const task = { pluginId: ref.pluginId, id: ref.taskId, back: origin };
    navigate(
      !live && history
        ? { ...task, kind: "automation-report" }
        : {
            ...task,
            kind: "automation-run",
            versionItemId: versionItemId ?? versions.current.get(ref.taskId),
          },
    );
  }
  return (
    <main className="main">
      <StartRecovery
        pluginId="creator-build"
        open={(ref) => open(ref, undefined, true)}
      />
      <RememberVersion.Provider
        value={(ref, id) => {
          if (
            route.kind !== "automation-run" ||
            route.id !== ref.taskId ||
            route.pluginId !== ref.pluginId ||
            current.current !== route
          )
            return;
          versions.current.set(ref.taskId, id);
          positions.automatic = { ...route, versionItemId: id };
          storePositions(positions);
        }}
      >
        <CreatorBuildWorkspace
          historical={route.kind === "automation-report"}
          saved={saved}
          save={save}
          location={location}
          navigate={(next) => {
            if (current.current !== route) return;
            // Opening a tab from a running task returns to the same draft, including a
            // retry draft. A new replay always supplies its own collection identity.
            if (
              route.kind !== "automation-entry" &&
              next.view === "round" &&
              next.studioPage &&
              location?.view === "round" &&
              next.collectionId !== location.collectionId &&
              !next.collectionId.startsWith(creatorRetryPrefix)
            ) {
              navigate(
                creatorEntry(saved, {
                  ...location,
                  studioPage: next.studioPage,
                  historyId: undefined,
                }),
              );
            } else navigate(creatorEntry(saved, next));
          }}
          reference={
            route.kind === "automation-entry"
              ? undefined
              : { pluginId: route.pluginId, taskId: route.id }
          }
          initialVersionId={
            route.kind === "automation-run" ? route.versionItemId : undefined
          }
          back={() => navigate(restoreCreatorRoute(origin, saved))}
          backLabel={history ? "返回运行记录" : "返回工作区"}
          showHistory={() =>
            navigate(
              creatorEntry(saved, {
                ...location,
                view: "round",
                pluginId: "creator-build",
                chainId: "build",
                collectionId:
                  (location &&
                    "collectionId" in location &&
                    location.collectionId) ||
                  crypto.randomUUID(),
                studioPage: "history",
              }),
            )
          }
          openTask={open}
        />
      </RememberVersion.Provider>
    </main>
  );
}
