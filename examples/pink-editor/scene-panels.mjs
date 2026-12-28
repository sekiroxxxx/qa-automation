import { once } from "node:events";

// This runs in the workbench. Each editor group can have its own selected tab.
function workbench() {
  const visible = (n) => n.getClientRects().length && getComputedStyle(n).visibility === "visible";
  const groups = [...document.querySelectorAll(".editor-group-container.active")].filter(visible);
  if (groups.length !== 1) throw Error("无法确认唯一活动编辑组");
  const tabs = [...groups[0].querySelectorAll('.tab[aria-selected="true"]')].filter(visible);
  if (tabs.length !== 1) throw Error("无法确认当前编辑器标签");
  const frames = [...document.querySelectorAll("iframe")].filter(visible).map((frame) => {
    const { x, y, width, height } = frame.getBoundingClientRect();
    const stack = document.elementsFromPoint(x + width / 2, y + height / 2);
    return {
      name: frame.name,
      x, y, width, height,
      inEditor: stack[0] === frame && stack.includes(groups[0]),
    };
  });
  return {
    tab: tabs[0].innerText.trim(),
    preview: [...document.querySelectorAll("webview.cocos-preview")].some(visible),
    frames,
  };
}

// Read only the public surface markers and controls in the current Webview document.
function panel(kind, target) {
  const frame = document.querySelector("#active-frame");
  const doc = frame?.contentDocument;
  if (!doc || document.querySelector("#pending-frame")) throw Error("面板正在加载或替换");
  const visible = (n) => n.getClientRects().length && doc.defaultView.getComputedStyle(n).visibility === "visible";
  const all = (root, selector) => [...root.querySelectorAll(selector)].filter(visible);
  const inView = (n) => {
    const box = n.getBoundingClientRect();
    return box.width > 0 && box.height > 0 &&
      n.contains(doc.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  };
  if (all(doc, 'dialog[open], [aria-modal="true"]').length) throw Error("面板有待处理的弹窗");
  const { pinkSurface, pinkInstance, pinkEngineReady } = doc.documentElement.dataset;
  if (pinkSurface !== kind) throw Error("面板类型不符");
  if (kind === "scene") return { url: pinkInstance, ready: pinkEngineReady === "true" };
  if (kind === "hierarchy") {
    const rows = all(doc, "[data-pink-node-uuid]");
    const ids = rows.map((row) => row.dataset.pinkNodeUuid);
    const selected = rows.filter((r) => r.getAttribute("aria-selected") === "true");
    const selectedLabel = selected[0]?.querySelector('[data-slot="label"]');
    if (!selectedLabel || !inView(selectedLabel)) throw Error("当前选中行未显示，请展开层级并单选节点");
    const state = {
      ids,
      selected: selected.map((r) => r.dataset.pinkNodeUuid),
      label: selectedLabel.innerText.trim(),
    };
    if (target === undefined) return state;
    const row = rows.find((r) => r.dataset.pinkNodeUuid === target);
    const label = row?.querySelector('[data-slot="label"]');
    if (!label || ids.filter((id) => id === target).length !== 1 ||
        row.matches('[aria-disabled="true"], [data-pink-node-outside-interaction-scope="true"]') ||
        doc.querySelector('[data-renaming="true"], [data-dragging="true"]'))
      throw Error("目标层级行不唯一、正在编辑或不可操作");
    const box = label.getBoundingClientRect();
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    if (!inView(label)) throw Error("层级名称不可见或被遮挡");
    const offset = frame.getBoundingClientRect();
    return { ...state, point: { x: offset.x + x, y: offset.y + y } };
  }
  const owners = all(doc, "[data-pink-inspector-selection]");
  if (owners.length > 1) throw Error("检查器归属不唯一");
  if (!owners.length) return null;
  const owner = owners[0];
  return {
    key: owner.dataset.pinkInspectorSelection,
    names: all(owner, '[data-pink-property-path="name"] input').filter(inView).map((n) => n.value),
    axes: all(owner, '[data-pink-property-path="position"] input[data-pink-property-axis]')
      .filter(inView).map((n) => [n.dataset.pinkPropertyAxis, n.value]),
  };
}

// As in asset-tree.mjs, Playwright excludes out-of-process Webviews. Use the
// target corresponding to this window's visible iframe, one read per socket.
async function readPanel(endpoint, target, kind, node) {
  const url = new URL(target.webSocketDebuggerUrl);
  if (url.protocol !== "ws:" || url.host !== new URL(endpoint).host)
    throw Error("面板不属于本次调试端口");
  const ws = new WebSocket(url);
  const signal = AbortSignal.timeout(3500);
  try {
    await once(ws, "open", { signal });
    const expression = `(${panel})(...${JSON.stringify(node === undefined ? [kind] : [kind, node])})`;
    ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true } }));
    for (;;) {
      const [event] = await once(ws, "message", { signal });
      const reply = JSON.parse(event.data);
      if (reply.id !== 1) continue;
      const detail = reply.result?.exceptionDetails;
      if (reply.error || detail) throw Error(detail?.exception?.description ?? reply.error?.message ?? "读取面板失败");
      return reply.result.result.value;
    }
  } finally {
    ws.close();
  }
}

export function matchPanels(view, list) {
  if (view.preview) throw Error("编辑器正在预览");
  function find(extension) {
    const matches = list.flatMap((item) => {
      if (item.type !== "iframe") return [];
      const params = URL.parse(item.url)?.searchParams;
      if (params?.get("extensionId")?.toLowerCase() !== extension) return [];
      return view.frames.filter((f) => f.name && f.name === params.get("id") &&
        (extension || f.inEditor)).map((frame) => ({ frame, item }));
    });
    if (matches.length !== 1) throw Error("无法确认活动场景或唯一可见面板 " + extension);
    return matches[0];
  }
  return { scene: find(""), tree: find("sud.pink-hierarchy"), inspector: find("sud.pink-inspector") };
}

export function scenePanels({ page, verify, endpoint }) {
  async function sample(target) {
    await verify(true);
    const view = await page.evaluate(workbench);
    const response = await fetch(endpoint + "/json/list", { signal: AbortSignal.timeout(3500) });
    if (!response.ok) throw Error("无法读取工作台面板列表");
    const list = await response.json();
    const { scene, tree, inspector } = matchPanels(view, list);
    const [surface, hierarchy, properties] = await Promise.all([
      readPanel(endpoint, scene.item, "scene"),
      readPanel(endpoint, tree.item, "hierarchy", target),
      readPanel(endpoint, inspector.item, "inspector"),
    ]);
    await verify(true);
    if (JSON.stringify(view) !== JSON.stringify(await page.evaluate(workbench)))
      throw Error("读取时编辑器或面板已切换");
    const result = { tab: view.tab, frame: scene.frame.name, surface, hierarchy, properties };
    if (target === undefined) return result;
    const x = tree.frame.x + hierarchy.point.x, y = tree.frame.y + hierarchy.point.y;
    const hit = await page.evaluate(({ x, y, tree }) => {
      const frame = document.elementFromPoint(x, y);
      const box = frame?.getBoundingClientRect();
      return frame?.tagName === "IFRAME" && frame.name === tree.name &&
        ["x", "y", "width", "height"].every((key) => box[key] === tree[key]);
    }, { x, y, tree: tree.frame });
    if (!hit) throw Error("层级面板已移动或被遮挡");
    return { ...result, point: { x, y } };
  }
  return { sample };
}
