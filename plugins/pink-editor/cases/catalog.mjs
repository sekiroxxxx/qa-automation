import { planSelection, runSelection } from "./selection-sync/index.mjs";

const definition = {
  id: "editor.selection-sync",
  revision: "1",
  title: "层级选区与属性同步",
  summary: "逐步核对检查器归属、节点名称和本地位置 Y，恢复初始选区。",
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: {
      middleExpectedY: { type: "number", title: "反例第二步 Y 预期" },
    },
  },
  defaults: {},
  steps: ["Main Light", "Main Camera", "Main Light"].map((node) => ({
    title: node,
    action: "单击层级节点",
    expected: "单选和检查器归属一致，名称和本地 Y 符合预览",
  })),
};

// Keep the installed definition, preparation and real operation paired.
export const catalog = new Map([
  [definition.id, {
    definition,
    plan: planSelection,
    run: runSelection,
    materials: (plan) => [
      ...(plan.installation ? [{ id: "product.json", sha256: plan.installation.sha256 }] : []),
      { id: "assets/selfcheck.scene", sha256: plan.hashes.scene },
      { id: "assets/selfcheck.scene.meta", sha256: plan.hashes.meta },
    ],
    evidence: { id: "selection", path: "selection/result.json" },
  }],
]);
