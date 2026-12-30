import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { readPinkProduct, resolvePinkInstallation } from "../../../pink-build/dist/connectors/pink-installation.js";

export const asset = "assets/duplicate-name-selection.scene";
export const axes = ["x", "y", "z"];
const nodeIds = ["c0y6F5f+pAvI805TdmxIjx", "c9DMICJLFO5IeO07EPon7U"];
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const parse = (bytes) => JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, ""));

export async function sceneFiles(project) {
  const path = join(project, asset);
  const [scene, meta] = await Promise.all([readFile(path), readFile(path + ".meta")]);
  return { scene, meta, hashes: { scene: hash(scene), meta: hash(meta) } };
}

// Detect edits or replacements while locating the row, without another async
// file read after checking the window. The actual expectations still use SHA-256.
export function sceneStamp(project) {
  return [asset, asset + ".meta"].map((name) => {
    const { dev, ino, size, mtimeNs, ctimeNs } = statSync(join(project, name), { bigint: true });
    return [dev, ino, size, mtimeNs, ctimeNs];
  });
}

export async function installationAt(executable, expected) {
  return readPinkProduct(await resolvePinkInstallation(executable), expected);
}

export async function planDuplicateNameSelection({ target, parameters = {}, suite }) {
  const { executable, projectPath, version, port = 9222 } = target;
  if (!isAbsolute(executable) || !isAbsolute(projectPath) ||
      !Number.isInteger(port) || port < 1024 || port > 65535)
    throw Error("需要 PinK 与工程的绝对路径及有效调试端口");
  if (Object.keys(parameters).some((key) => key !== "expectPreviousY") ||
      (parameters.expectPreviousY !== undefined && typeof parameters.expectPreviousY !== "boolean"))
    throw Error("expectPreviousY 只接受布尔值");
  if (version !== undefined && (typeof version !== "string" || !version.trim()))
    throw Error("预期 PinK 版本不能为空");
  const installation = suite || version !== undefined ? await installationAt(executable) : undefined;
  if (version !== undefined && installation.version !== version.trim())
    throw Error("PinK 安装版本与预期不符，实际为 " + installation.version);

  const files = await sceneFiles(projectPath);
  const scene = parse(files.scene);
  const { importer, uuid } = parse(files.meta);
  const rootIndex = scene?.[0]?.scene?.__id__;
  const root = scene?.[rootIndex];
  if (!Array.isArray(scene) || scene[0]?.__type__ !== "cc.SceneAsset" ||
      importer !== "scene" || typeof uuid !== "string" || !uuid.trim() ||
      root?.__type__ !== "cc.Scene" || root._id !== uuid || !Array.isArray(root._children))
    throw Error("场景文件与 .meta 的场景身份不符");

  const children = root._children.map(({ __id__ }) => scene[__id__]);
  const nodes = nodeIds.map((id) => {
    const matches = scene.filter((node) => node?.__type__ === "cc.Node" && node._id === id);
    const [node] = matches;
    if (matches.length !== 1 || children.filter((child) => child === node).length !== 1 || id === uuid ||
        node._parent?.__id__ !== rootIndex || node._active !== true ||
        typeof node._name !== "string" || !node._name.trim() ||
        !axes.every((axis) => Number.isFinite(node._lpos?.[axis])))
      throw Error("无法确定材料中唯一启用的目标节点及其本地位置 " + id);
    return { id, name: node._name, position: Object.fromEntries(axes.map((axis) => [axis, node._lpos[axis]])) };
  });
  const [initial, destination] = nodes;
  if (initial.name !== destination.name || initial.position.y === destination.position.y ||
      new Set(Object.values(destination.position)).size !== axes.length)
    throw Error("材料须包含两个同名节点、不同的 Y，且目标节点三轴必须可区分");
  const check = (id, title, expected) => ({ id, title, expected, required: true });
  return {
    targetKey: hash(JSON.stringify([executable, projectPath, port])),
    ...(installation && { installation }),
    scene: { url: "db://" + asset, uuid },
    hashes: files.hashes,
    initial,
    destination,
    expectPreviousY: parameters.expectPreviousY === true,
    checks: [
      check("switch.hierarchy-id", "切换后的层级单选 ID", destination.id),
      check("switch.inspector-id", "切换后的检查器节点 ID", destination.id),
      check("switch.name", "检查器显示名称", destination.name),
      ...axes.map((axis) => check("switch.position-" + axis, "本地位置 " + axis.toUpperCase(),
        axis === "y" && parameters.expectPreviousY ? initial.position.y : destination.position[axis])),
      check("restore", "恢复初始节点及检查器归属", true),
      check("files", "场景和元数据不变", true),
      check("release", "释放本轮连接及使用权", true),
    ],
  };
}
