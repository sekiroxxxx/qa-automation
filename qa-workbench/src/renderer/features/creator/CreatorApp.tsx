import { buildDraftSchema } from "../../../domain/automation/buildDraft";
import { isStableCase } from "../../../domain/automation/stableCases";
import { readDraft } from "../../components/useDraft";
import { collectionDraftKey } from "../automation/collectionDrafts";
import { creatorRetryPrefix } from "../../../domain/automation/buildReplay";
import { useRef, useState } from "react";
import type { TaskRef } from "@qa/automation-contracts";
import type { SavedCollection } from "../../../domain/automation/collections";
import { AutomationWorkspace } from "../automation/Workspace";
import { HistoricalReport, RememberVersion } from "../automation/useTasks";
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

export default function CreatorApp({
  saved,
  save,
}: {
  saved: SavedCollection[];
  save: (rows: SavedCollection[]) => Promise<boolean>;
}) {
  function entry(automation?: AutomationLocation): Entry {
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
  function restore(page: Page): Route {
    if (page.kind === "automation-entry") return entry(page.automation);
    if (page.kind === "automation-run" && page.pluginId === "creator-build")
      return {
        ...page,
        back: entry(
          page.back.kind === "automation-entry"
            ? page.back.automation
            : undefined,
        ),
      };
    return entry();
  }
  const [positions] = useState(lastPositions);
  const [route, setRoute] = useState(() => restore(positions.automatic));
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
        <HistoricalReport.Provider value={route.kind === "automation-report"}>
          <AutomationWorkspace
            creatorOnly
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
                  entry({
                    ...location,
                    studioPage: next.studioPage,
                    historyId: undefined,
                  }),
                );
              } else navigate(entry(next));
            }}
            reference={
              route.kind === "automation-entry"
                ? undefined
                : { pluginId: route.pluginId, taskId: route.id }
            }
            initialVersionId={
              route.kind === "automation-run" ? route.versionItemId : undefined
            }
            back={() => navigate(restore(origin))}
            backLabel={history ? "返回运行记录" : "返回工作区"}
            showHistory={() =>
              navigate(
                entry({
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
        </HistoricalReport.Provider>
      </RememberVersion.Provider>
    </main>
  );
}
