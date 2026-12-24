import { once } from "node:events";

export const root = "db://assets";

// Runs inside the Assets Webview. Only the URL is used to locate a row.
// Neither the expected label nor the expected UUID is sent to the renderer.
function inspect(url, from) {
  const doc = document.querySelector("#active-frame")?.contentDocument;
  if (!doc || document.querySelector("#pending-frame")) throw Error("资源面板正在加载");
  const rows = [...doc.querySelectorAll('[role="treeitem"][data-pink-asset-url]')];
  const selected = rows
    .filter((row) => row.getAttribute("aria-selected") === "true")
    .map((row) => row.dataset.pinkAssetUrl);
  const matches = rows.filter((row) => row.dataset.pinkAssetUrl === url);
  if (matches.length !== 1) throw Error(`请让资源树中的 ${url} 唯一可见，当前匹配 ${matches.length} 行`);
  const row = matches[0];
  const label = row.querySelector('[data-slot="label"]');
  const box = label?.getBoundingClientRect();
  if (
    !box?.width ||
    !box.height ||
    !label.contains(doc.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
  )
    throw Error(`资源名称不可见或被遮挡 ${url}`);
  if (
    doc.querySelector('[data-renaming="true"], [data-dragging="true"]') ||
    row.getAttribute("aria-disabled") === "true"
  )
    throw Error("资源树正在编辑或不可操作");
  if (from !== undefined) {
    if (selected.length !== 1 || selected[0] !== from) throw Error("输入前资源选择发生变化");
    row.click();
    return;
  }
  return {
    selected,
    focused: row.dataset.focused === "true",
    label: label.innerText.trim(),
    uuid: row.dataset.pinkAssetUuid,
  };
}

// The workbench Page excludes out-of-process iframes. Match the public session's
// visible host by name before using its own local Chromium target.
export async function openTree({ page, endpoint, verify }) {
  await verify(true);
  const response = await fetch(`${endpoint}/json/list`, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw Error("无法读取 Webview 列表");
  const visibleNames = () =>
    page.locator("iframe:visible").evaluateAll((frames) => frames.map((frame) => frame.name));
  const names = await visibleNames();
  const matches = (await response.json()).filter((target) => {
    if (target.type !== "iframe") return false;
    const params = new URL(target.url).searchParams;
    return (
      params.get("extensionId")?.toLowerCase() === "sud.pink-assets" &&
      params.get("id") &&
      names.includes(params.get("id"))
    );
  });
  if (matches.length !== 1) throw Error(`需要一个可见的 PinK 资源面板，找到 ${matches.length} 个`);
  const name = new URL(matches[0].url).searchParams.get("id");
  const ws = new WebSocket(matches[0].webSocketDebuggerUrl);
  async function close() {
    if (ws.readyState === WebSocket.CLOSED) return;
    const closed = once(ws, "close", { signal: AbortSignal.timeout(3000) });
    ws.close();
    await closed;
  }
  try {
    await once(ws, "open", { signal: AbortSignal.timeout(5000) });
  } catch (error) {
    await close();
    throw error;
  }

  // Issue one command at a time. Recovery always reads the live selection first.
  let id = 0;
  async function evaluate(url, from) {
    await verify(true);
    if (!(await visibleNames()).includes(name)) throw Error("资源面板已切换或隐藏");
    if (ws.readyState !== WebSocket.OPEN) throw Error("资源面板连接已断开");
    const expression = `(${inspect})(...${JSON.stringify(from ? [url, from] : [url])})`;
    const signal = AbortSignal.timeout(5000);
    ws.send(
      JSON.stringify({ id: ++id, method: "Runtime.evaluate", params: { expression, returnByValue: true } }),
    );
    while (true) {
      const [event] = await once(ws, "message", { signal });
      const message = JSON.parse(event.data);
      if (message.id !== id) continue;
      if (message.error) throw Error(message.error.message);
      const { result, exceptionDetails } = message.result;
      if (exceptionDetails) throw Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    }
  }
  return {
    read: (url) => evaluate(url),
    click: (from, url) => evaluate(url, from),
    close,
  };
}
