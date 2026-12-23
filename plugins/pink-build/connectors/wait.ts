import { setTimeout as sleep } from "node:timers/promises";

export class WaitTimeoutError extends Error {}

export async function waitFor<T>(
  description: string,
  read: () => Promise<T | undefined>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    const value = await read();
    if (value !== undefined) return value;
    await sleep(300, undefined, { signal });
  }
  throw new WaitTimeoutError(`等待超时：${description}`);
}
