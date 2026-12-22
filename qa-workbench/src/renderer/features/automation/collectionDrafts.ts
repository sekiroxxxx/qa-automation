import type { Collection } from "@qa/automation-contracts";
import { z } from "zod";
import { draftKeys, readDraft } from "../../components/useDraft";
import type { SavedCollection } from "../../../domain/automation/collections";
import { editorDraftSchema } from "../../../domain/automation/buildDraft";
export { editorDraftSchema };
export type EditorDraft = z.infer<typeof editorDraftSchema>;
export type CollectionRef = Pick<Collection, "id" | "pluginId" | "chainId">;

export function collectionDraftKey(ref: CollectionRef) {
  const chainKey = "automation:" + ref.pluginId + ":" + ref.chainId;
  const key = chainKey + ":" + ref.id;
  // Earlier versions kept one active draft per chain. Reopen it under its own identity.
  if (
    !readDraft(key) &&
    (readDraft(chainKey) as EditorDraft | null)?.collection?.id === ref.id
  )
    return chainKey;
  return key;
}

export function collectionDrafts() {
  return draftKeys("automation:").flatMap((key) => {
    const parsed = editorDraftSchema.safeParse(readDraft(key));
    return parsed.success && collectionDraftKey(parsed.data.collection) === key
      ? [parsed.data]
      : [];
  });
}

export function savedDraft(
  value: SavedCollection,
  dynamic: boolean,
): EditorDraft {
  return {
    collection: value.collection,
    target: value.target,
    ...(dynamic && { definitions: value.definitions }),
    ...(value.targetDrafts && {
      caseTargets: value.caseTargets,
      targetDrafts: value.targetDrafts,
    }),
  };
}
