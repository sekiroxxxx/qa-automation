// Shared by the installed desktop and suite CLI. An omitted selection checks all plugins.
import { createHash } from "node:crypto";
import { lstat, readFile, realpath, readdir } from "node:fs/promises";
import { resolve, join, relative } from "node:path";
import { treeDigest } from "./runtime-digest.mjs";

const root = resolve(import.meta.dirname, "../..");
const json = async path => JSON.parse(await readFile(path, "utf8"));
const digest = async path => createHash("sha256").update(await readFile(path)).digest("hex");
const ids = ["creator-build", "pink-build", "pink-editor"];

async function local(path) {
  if ((await lstat(path)).isSymbolicLink())
    throw Error("配套文件或目录不能引用外部链接：" + path);
  return path;
}

export async function verifyRuntime({ runtimeRoot = root, nodePath = process.execPath, pluginIds } = {}) {
  if (relative(await realpath(runtimeRoot), await realpath(root)))
    throw Error("运行根目录与集合命令不匹配：" + runtimeRoot);
  return verifyRuntimeFiles(root, nodePath, pluginIds);
}

// Package inspection uses the source verifier and reads files only, without
// executing the candidate's Node, CLI or any of its plugins.
export async function verifyRuntimeFiles(root, nodePath, pluginIds) {
  const app = await local(join(root, "app"));
  const info = await json(await local(join(app, "build-info.json")));
  if (!info.buildId || !info.applicationSha256 || !Array.isArray(info.bundledPlugins))
    throw Error("运行目录缺少有效的 app/build-info.json 装配清单");
  if (info.platform !== process.platform || info.arch !== process.arch)
    throw Error("运行目录平台或架构不匹配：" + info.platform + "/" + info.arch);

  const binary = process.platform === "win32" ? "node.exe" : "node";
  const node = await local(join(await local(join(root, "runtime")), binary));
  const executable = await realpath(node);
  const prefix = info.deliveryKind === "integrated" ? "resources/runtime/" : "runtime/";
  if (info.bundledNode?.executable !== prefix + binary ||
      (nodePath !== undefined && relative(await realpath(nodePath), executable)) ||
      info.bundledNode.sha256 !== await digest(node))
    throw Error("请使用此目录配套的 Node 运行时：" + node);
  // Assembly runs this check with the bundled binary, binding its actual version
  // to the digest above. A different host pins that manifest and never launches
  // a replacement binary to discover its version.
  const { version } = info.bundledNode;
  if (typeof version !== "string" || !/^v\d+\.\d+\.\d+$/.test(version) ||
      (!relative(await realpath(process.execPath), executable) && process.version !== version))
    throw Error("配套的 Node 版本与装配清单不匹配");
  for (const name of ["package.json", "scripts", "dist", "dist-electron", "node_modules"]) {
    const path = join(app, name);
    const actual = name === "package.json" ? await digest(await local(path)) : await treeDigest(path);
    if (actual !== info.applicationSha256[name]) throw Error("工作台装配内容不匹配：app/" + name);
  }

  const plugins = await local(join(root, "plugins"));
  if (pluginIds === undefined) {
    const exact = names => JSON.stringify(names.sort()) === JSON.stringify(ids);
    if (!exact(info.bundledPlugins.map(p => p.id)) || !exact(await readdir(plugins)))
      throw Error("执行器目录缺失或混装，应只包含 " + ids.join("、"));
  }
  const selected = new Set(pluginIds ?? ids);
  if (selected.has("pink-editor")) selected.add("pink-build");
  for (const id of selected) {
    const matches = info.bundledPlugins.filter(p => p.id === id);
    if (!ids.includes(id) || matches.length !== 1)
      throw Error("装配清单无法唯一确认执行器：" + id);
    const item = matches[0];
    const dir = await local(join(plugins, id));
    const descriptor = await json(join(dir, "qa-plugin.json"));
    const pkg = await json(join(dir, "package.json"));
    if (descriptor.id !== id || descriptor.entry !== item.entry || pkg.version !== item.version)
      throw Error(id + " 的标识、入口或版本与装配清单不匹配");
    if (id === "pink-editor") {
      if (!descriptor.sharedSha256 ||
          descriptor.requires?.["pink-build"] !== info.bundledPlugins.find(p => p.id === "pink-build")?.version)
        throw Error("PinK 编辑器与构建插件不配套");
      for (const file of pkg.files) await local(join(dir, file));
    }
    if (await treeDigest(dir) !== item.filesSha256)
      throw Error(id + " 的文件或依赖与装配清单不匹配，请恢复配套目录");
  }
  return { root, buildId: info.buildId, node, version, plugins: [...selected] };
}

if (import.meta.main) console.log(JSON.stringify(await verifyRuntime()));
