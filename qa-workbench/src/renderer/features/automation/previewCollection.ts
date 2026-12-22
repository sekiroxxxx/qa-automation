import { previewTask, type PreviewScope } from "./taskRuntime";
import {
  collectionMembers,
  type CaseDefinition,
  type Collection,
  type PluginDescriptor,
} from "@qa/automation-contracts";

import {
  targetDefinitionsForPreview,
  type TargetCaseDraft,
} from "../../../domain/automation/targetDrafts";

export function requestCollectionPreview(
  chain: PluginDescriptor["chains"][number],
  collection: Collection,
  target: Record<string, unknown>,
  definitions: CaseDefinition[],
  targetDrafts?: TargetCaseDraft[],
  scope?: PreviewScope,
) {
  const members = collectionMembers(collection);
  return previewTask(
    collection.pluginId,
    {
      requestId: crypto.randomUUID(),
      chainId: chain.id,
      title: collection.title,
      target,
      collection,
      ...(chain.caseTargets && Object.hasOwn(target, chain.caseTargets.itemsKey)
        ? {
            targetDefinitions: targetDefinitionsForPreview(
              { target, collection, targetDrafts },
              chain.caseTargets,
            ),
          }
        : chain.supportsPrepareCases && {
            definitions: definitions.filter((definition) =>
              members.some(
                (member) =>
                  member.caseId === definition.id &&
                  member.caseRevision === definition.revision,
              ),
            ),
          }),
    },
    scope,
  );
}
