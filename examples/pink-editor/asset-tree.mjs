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
    if (target?.type !== "iframe" || typeof target.url !== "string") return false;
    const params = URL.parse(target.url)?.searchParams;
    return (
      params?.get("extensionId")?.toLowerCase() === "sud.pink-assets" &&
      params.get("id") &&
      names.includes(params.get("id"))
    );
  });
  if (matches.length !== 1) throw Error(`需要一个可见的 PinK 资源面板，找到 ${matches.length} 个`);
  const name = new URL(matches[0].url).searchParams.get("id");
  const ws = new WebSocket(matches[0].webSocketDebuggerUrl);
  const listeners = new AbortController();
  const { signal } = listeners;
  let id = 0;
  let pending;
  function disconnect() {
    listeners.abort();
    pending?.reject(Error("资源面板连接已断开"));
  }
  ws.addEventListener("close", disconnect, { signal });
  ws.addEventListener("error", disconnect, { signal });
  ws.addEventListener("open", () => pending?.resolve(), { once: true, signal });
  // A notification and the reply can arrive in the same dispatch batch.
  ws.addEventListener(
    "message",
    ({ data }) => {
      if (!pending?.id) return;
      try {
        const message = JSON.parse(data);
        if (message.id === pending.id) pending.resolve(message);
      } catch (error) {
        pending.reject(error);
      }
    },
    { signal },
  );

  async function waitForReply(command) {
    if (pending) throw Error("资源面板仍有请求待响应");
    const reply = { id: command?.id, ...Promise.withResolvers() };
    pending = reply;
    const timer = setTimeout(() => reply.reject(Error("等待资源面板响应超时")), 5000);
    try {
      if (command) ws.send(JSON.stringify(command));
      return await reply.promise;
    } finally {
      clearTimeout(timer);
      pending = undefined;
    }
  }

  async function close() {
    disconnect();
    if (ws.readyState === WebSocket.CLOSED) return;
    const closed = once(ws, "close", { signal: AbortSignal.timeout(3000) });
    ws.close();
    await closed;
  }
  try {
    await waitForReply();
  } catch (error) {
    await close();
    throw error;
  }

  // Issue one command at a time. Recovery always reads the live selection first.
  async function evaluate(url, from) {
    await verify(true);
    if (!(await visibleNames()).includes(name)) throw Error("资源面板已切换或隐藏");
    if (signal.aborted || ws.readyState !== WebSocket.OPEN) throw Error("资源面板连接已断开");
    const expression = `(${inspect})(...${JSON.stringify(from ? [url, from] : [url])})`;
    const message = await waitForReply({
      id: ++id,
      method: "Runtime.evaluate",
      params: { expression, returnByValue: true },
    });
    if (message.error) throw Error(message.error.message);
    const { result, exceptionDetails } = message.result;
    if (exceptionDetails) throw Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  }
  return {
    read: (url) => evaluate(url),
    click: (from, url) => evaluate(url, from),
    close,
  };
}
