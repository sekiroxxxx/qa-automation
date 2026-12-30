import { planSelection, runSelection } from "./selection-sync/index.mjs";
import {
  evidencePath as duplicateNameEvidence, planDuplicateNameSelection, runDuplicateNameSelection,
} from "./duplicate-name-selection/index.mjs";
import { asset as duplicateNameAsset } from "./duplicate-name-selection/fixture.mjs";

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

const duplicateNameSelection = {
  id: "editor.duplicate-name-selection",
  revision: "1",
  title: "同名节点切换与位置归属",
  summary: "打开 assets/duplicate-name-selection.scene，展开层级，单选第一个 QA Pair（灯光）。",
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: {
      expectPreviousY: { type: "boolean", title: "反例采用上一节点的 Y 预期" },
    },
  },
  defaults: {},
  steps: [
    { title: "切到第二个 QA Pair", action: "按场景节点 ID 单击可见层级行",
      expected: "层级、检查器归属同一目标，名称和本地 XYZ 符合预览" },
    { title: "还原现场", action: "核对现场后选回初始节点",
      expected: "恢复初始选区，场景原件不变并释放连接" },
  ],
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
  [duplicateNameSelection.id, {
    definition: duplicateNameSelection,
    plan: planDuplicateNameSelection,
    run: runDuplicateNameSelection,
    materials: (plan) => [
      ...(plan.installation ? [{ id: "product.json", sha256: plan.installation.sha256 }] : []),
      { id: duplicateNameAsset, sha256: plan.hashes.scene },
      { id: duplicateNameAsset + ".meta", sha256: plan.hashes.meta },
    ],
    evidence: { id: "duplicate-name-selection", path: duplicateNameEvidence },
  }],
]);
