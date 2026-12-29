import type { CaseDefinition } from "@qa/automation-contracts";

// Case-specific presentation only. Expectations and runnable cases come
// from the installed catalog.
function SelectionPreparation() {
  return (
    <details className="ps-note" open>
      <summary>场景与节点准备</summary>
      <p>
        打开 assets/selfcheck.scene，展开层级，单选 Main
        Camera，保持属性检查器可见。
      </p>
    </details>
  );
}

export const editorGuidance = new Map([
  [
    "editor.selection-sync",
    {
      Preparation: SelectionPreparation,
      reviewOnly: ["middleExpectedY"],
    },
  ],
]);

export function reviewOnlyParameter(def: CaseDefinition, key: string) {
  // Older catalogs only mark negative controls in the parameter title.
  // These labels restrict editing, never choose a case or execution policy.
  return (
    editorGuidance.get(def.id)?.reviewOnly.includes(key) ||
    /反例|调试专用/.test(def.parameters.properties?.[key]?.title ?? "")
  );
}
