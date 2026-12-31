import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

const asset = "assets/selfcheck.scene";
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const parse = (bytes) => JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, ""));

export async function sceneFiles(project) {
  const file = join(project, asset);
  const [scene, meta] = await Promise.all([readFile(file), readFile(file + ".meta")]);
  return { scene, meta, hashes: { scene: hash(scene), meta: hash(meta) } };
}

// These two small fixture files must still match at the synchronous dispatch boundary.
export function currentHashes(project) {
  const file = join(project, asset);
  return { scene: hash(readFileSync(file)), meta: hash(readFileSync(file + ".meta")) };
}

export async function readInstallation(executable) {
  const { readPinkProduct, resolvePinkInstallation } =
    await import("../../../pink-build/dist/connectors/pink-installation.js");
  return readPinkProduct(await resolvePinkInstallation(executable));
}

export async function planSelection({ target, parameters = {}, suite }) {
  const { executable, projectPath, port = 9222 } = target;
  if (!isAbsolute(projectPath) || !isAbsolute(executable) ||
      !Number.isInteger(port) || port < 1024 || port > 65535)
    throw Error("需要安装与工程的绝对路径及有效调试端口");
  let installation;
  if (suite || target.version !== undefined) {
    if (target.version !== undefined && (typeof target.version !== "string" || !target.version.trim()))
      throw Error("预期 PinK 版本不能为空");
    installation = await readInstallation(executable);
    if (target.version !== undefined && installation.version !== target.version.trim())
      throw Error(`PinK 预期版本为 ${target.version}，安装版本为 ${installation.version}，请重新预览`);
  }
  const files = await sceneFiles(projectPath);
  const data = parse(files.scene), meta = parse(files.meta);
  const rootIndex = data?.[0]?.scene?.__id__;
  const root = data?.[rootIndex];
  if (meta?.importer !== "scene" || typeof meta.uuid !== "string" || !meta.uuid.trim() ||
      !Array.isArray(data) || data[0]?.__type__ !== "cc.SceneAsset" ||
      root?.__type__ !== "cc.Scene" || root._id !== meta.uuid || !Array.isArray(root._children))
    throw Error("selfcheck.scene 与元数据的场景身份不符");

  const children = root._children.map((ref) => data[ref?.__id__]);
  const nodes = ["Main Light", "Main Camera"].map((name) => {
    const matches = children.filter((n) => n?.__type__ === "cc.Node" && n._name === name);
    const [node] = matches;
    if (matches.length !== 1 || node._parent?.__id__ !== rootIndex ||
        typeof node._id !== "string" || !node._id.trim() || node._id === meta.uuid ||
        children.filter((n) => n?._id === node._id).length !== 1 ||
        !Number.isFinite(node._lpos?.y) || !Number.isFinite(node._lpos?.z))
      throw Error("无法确定唯一的场景节点及本地位置 " + name);
    return { id: node._id, name: node._name, y: node._lpos.y, z: node._lpos.z };
  });

  const [light, camera] = nodes;
  const { middleExpectedY } = parameters;
  if (Object.keys(parameters).some((key) => key !== "middleExpectedY") ||
      (middleExpectedY !== undefined && (!Number.isFinite(middleExpectedY) || middleExpectedY === camera.y)))
    throw Error("仅允许用不同于文件预期的有限数值 middleExpectedY 指定反例");
  const steps = [light, camera, light].map((node, i) => ({
    nodeId: node.id, name: node.name, y: i === 1 ? middleExpectedY ?? node.y : node.y,
  }));
  const check = (id, title, expected) => ({ id, title, expected, required: true });
  return {
    targetKey: hash(JSON.stringify([executable, projectPath, port])),
    ...(installation && { installation }),
    scene: { url: "db://" + asset, uuid: meta.uuid },
    hashes: files.hashes,
    nodes,
    steps,
    checks: [
      ...steps.flatMap(({ name, y }, i) => [
        check(`step-${i + 1}.name`, `第 ${i + 1} 步 · 检查器名称`, name),
        check(`step-${i + 1}.position-y`, `第 ${i + 1} 步 · 本地位置 Y`, y),
      ]),
      check("restore-selection", "恢复原选区", true),
      check("files-unchanged", "场景与元数据未改写", true),
      check("release", "释放本轮连接和使用权", true),
    ],
  };
}
