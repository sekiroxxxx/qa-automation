import { errorMessage, waitFor, WaitTimeoutError } from "./common.js";

export function ambiguousPanel(error: unknown) {
  return /^(?:Error: )?可见 Builder 面板不唯一(?:\r?\n\s+at\b|$)/.test(errorMessage(error));
}

// Retry only reads. CDP may include the Error prefix and the renderer stack.
export async function waitForPanel<T>(
  description: string,
  read: () => Promise<T | undefined>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<T> {
  let ambiguity: unknown;
  const poll = async () => {
    ambiguity = undefined;
    try {
      return await read();
    } catch (error) {
      if (!ambiguousPanel(error)) throw error;
      ambiguity = error;
      return undefined;
    }
  };
  return waitFor(description, poll, timeoutMs, signal).catch((error: unknown) => {
    // A still ambiguous page is not a failed card assertion.
    if (ambiguity && error instanceof WaitTimeoutError && !signal.aborted) throw ambiguity;
    throw error;
  });
}

// Serialized with the CDP callbacks. Current PinK keeps inactive panels mounted.
// Scope only the DOM reads to the visible Builder root. Window events and
// document identity must still come from the original iframe.
export function builderDocument(doc: Document): Document {
  // Task observation reads defaultView even during transitions, while the
  // outgoing and incoming panels may both be mounted. Only selecting a UI
  // target needs a unique visible root.
  let scope: ShadowRoot | Document | undefined;
  function currentRoot() {
    if (scope) return scope;
    const roots = [...doc.querySelectorAll("div")]
      .map((host) => host.shadowRoot)
      .filter((root): root is ShadowRoot =>
        Boolean(root?.querySelector(".builder-panel-root")?.getClientRects().length),
      );
    if (roots.length > 1) throw new Error("可见 Builder 面板不唯一");
    scope = roots[0] ?? doc;
    return scope;
  }
  return new Proxy(doc, {
    get(target, key) {
      if (
        key === "querySelector" || key === "querySelectorAll" ||
        key === "getElementById" || key === "elementFromPoint"
      ) {
        const root = currentRoot();
        return root[key].bind(root);
      }
      if (key === "activeElement") return currentRoot().activeElement;
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** A small standard CDP client for the Builder iframe target, not a PinK protocol. */
export class Cdp {
  private nextId = 0;
  private readonly pending = new Map<number, Pending>();

  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data)) as {
        id?: number;
        result?: unknown;
        error?: { message: string };
      };
      if (!message.id) return;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message));
      else pending.resolve(message.result);
    });
    socket.addEventListener("close", () => this.rejectPending("Builder 调试连接已断开"));
    socket.addEventListener("error", () => this.rejectPending("Builder 调试连接发生错误"));
  }

  static async connect(url: string): Promise<Cdp> {
    const socket = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.close();
        reject(new Error("连接 Builder 调试目标超时"));
      }, 10_000);
      socket.addEventListener(
        "open",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      socket.addEventListener(
        "error",
        () => {
          clearTimeout(timer);
          reject(new Error("无法连接 Builder 调试目标"));
        },
        { once: true },
      );
    });
    return new Cdp(socket);
  }

  private rejectPending(message: string): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(message));
    }
    this.pending.clear();
  }

  private send(method: string, params: unknown): Promise<unknown> {
    if (this.socket.readyState !== WebSocket.OPEN) throw new Error("Builder 调试连接不可用");
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 请求超时：${method}`));
      }, 10_000);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  /** Only self-contained, tool-owned DOM functions are passed here. */
  async evaluate<Args extends unknown[], Result>(
    fn: (...args: Args) => Result,
    ...args: Args
  ): Promise<Awaited<Result>> {
    return this.evaluateExpression<Awaited<Result>>(
      `((builderDocument) => (${fn.toString()})(...${JSON.stringify(args)}))(${builderDocument.toString()})`,
    );
  }

  async dom<Args extends unknown[], Result>(
    fn: (document: Document, ...args: Args) => Result,
    ...args: Args
  ): Promise<Awaited<Result>> {
    return this.evaluateExpression<Awaited<Result>>(`(() => {
      const frame = document.querySelector('#active-frame');
      const content = frame?.contentDocument;
      if (!content) throw new Error('Builder 内容 Frame 尚未就绪或已重建');
      const builderDocument = ${builderDocument.toString()};
      return (${fn.toString()})(builderDocument(content), ...${JSON.stringify(args)});
    })()`);
  }

  /** Standard read-only CDP node identity, surviving repeated reads but not modal replacement. */
  async configurationNode(): Promise<number> {
    return this.nodeIdentity(
      `(() => {
        const doc = (${builderDocument.toString()})(document.querySelector('#active-frame').contentDocument);
        return doc.querySelector('.builder-application-page .builder-application-form')
          ?? doc.querySelector('button[aria-label="Close"]')?.parentElement?.parentElement;
      })()`,
      "配置页节点",
    );
  }

  /** Identifies the actual embedded Document, rather than assuming the Webview target is stable. */
  async contentDocumentNode(): Promise<number> {
    return this.nodeIdentity(
      `document.querySelector('#active-frame')?.contentDocument`,
      "Builder 内容文档",
    );
  }

  private async nodeIdentity(expression: string, label: string): Promise<number> {
    const evaluated = (await this.send("Runtime.evaluate", {
      expression,
      returnByValue: false,
    })) as { result?: { objectId?: string }; exceptionDetails?: unknown };
    const objectId = evaluated.result?.objectId;
    if (!objectId || evaluated.exceptionDetails) throw new Error(`${label}不可用`);
    try {
      const described = (await this.send("DOM.describeNode", { objectId })) as {
        node?: { backendNodeId?: number };
      };
      const node = described.node?.backendNodeId;
      if (!Number.isInteger(node)) throw new Error(`${label}身份不可用`);
      return node!;
    } finally {
      await this.send("Runtime.releaseObject", { objectId });
    }
  }

  private async evaluateExpression<Result>(expression: string): Promise<Result> {
    const response = (await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })) as {
      result: { value?: Result; subtype?: string; description?: string };
      exceptionDetails?: { text: string; exception?: { description: string } };
    };
    if (response.exceptionDetails) {
      throw new Error(
        response.exceptionDetails.exception?.description ?? response.exceptionDetails.text,
      );
    }
    if (response.result.subtype === "error") throw new Error(response.result.description);
    return response.result.value as Result;
  }

  close(): void {
    this.rejectPending("Builder 观察连接已释放");
    try {
      this.socket.close();
    } catch (error) {
      console.error(errorMessage(error));
    }
  }
}
