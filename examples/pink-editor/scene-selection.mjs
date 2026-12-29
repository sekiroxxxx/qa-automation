import { setTimeout as delay } from "node:timers/promises";
import { scenePanels } from "./scene-panels.mjs";

// Keep the observed values independent of the caller's assertions. A temporarily
// empty Inspector or a previous node in this runtime may catch up on a later read.
function observation(sample, scene, initial) {
  const { tab, frame, surface, hierarchy, properties } = sample;
  if (!surface.ready || surface.url !== scene.url || tab !== scene.url.split("/").at(-1) ||
      hierarchy.ids[0] !== scene.uuid || (initial && initial.frame !== frame))
    throw Error("活动编辑组、场景或层级根节点已变化");
  const [nodeId] = hierarchy.selected;
  if (hierarchy.selected.length !== 1 || !nodeId || nodeId === scene.uuid ||
      hierarchy.ids.filter((id) => id === nodeId).length !== 1)
    throw Error("请在展开的层级中单选一个可见节点");
  if (!properties) return;
  const [url, runtimeId, generation, nodes] = JSON.parse(properties.key);
  if (url !== scene.url || typeof runtimeId !== "string" || !runtimeId ||
      runtimeId.startsWith("preview:") || !Number.isInteger(generation) ||
      !Array.isArray(nodes) || nodes.length !== 1 ||
      (initial && (runtimeId !== initial.runtimeId || generation !== initial.generation)))
    throw Error("检查器场景、运行期或选区归属不符");
  if (nodes[0] !== nodeId || properties.names.length !== 1) return;
  const position = {};
  for (const axis of ["x", "y", "z"]) {
    const values = properties.axes.filter(([key]) => key === axis);
    if (values.length !== 1) return;
    const text = values[0][1].trim();
    if (!text || !Number.isFinite(Number(text))) return;
    position[axis] = Number(text);
  }
  return {
    url, sceneId: scene.uuid, frame, runtimeId, generation,
    nodeId, label: hierarchy.label,
    inspector: { nodeId: nodes[0], name: properties.names[0], position },
  };
}

/** Bind once to an existing single selection. This helper never launches or releases PinK. */
export async function openSceneSelection(session, scene, panels = scenePanels(session)) {
  if (!scene?.url?.startsWith("db://assets/") || !scene.uuid) throw Error("需要场景 URL 和 UUID");
  async function stable(initial) {
    const until = Date.now() + 5000;
    let last, sample, reads = 0;
    do {
      sample = await panels.sample();
      reads++;
      const value = observation(sample, scene, initial);
      if (value && JSON.stringify(value) === last) return value;
      last = value && JSON.stringify(value);
      await delay(120);
    } while (Date.now() < until || (last && reads < 2));
    throw Object.assign(Error("未取得稳定的层级单选与检查器读数"), { sample });
  }
  const initial = await stable();
  return {
    initial: structuredClone(initial),
    read: () => stable(initial),
    async pointFor(fromId, nodeId) {
      if (typeof nodeId !== "string" || !nodeId || nodeId === scene.uuid)
        throw Error("需要目标节点 ID");
      const sample = await panels.sample(nodeId);
      const current = observation(sample, scene, initial);
      if (!current || current.nodeId !== fromId) throw Error("定位前原选区与检查器归属不符");
      return sample.point;
    },
  };
}
