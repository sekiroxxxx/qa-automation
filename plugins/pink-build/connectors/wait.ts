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
    try {
      await sleep(300, undefined, { signal });
    } catch (error) {
      // Normalize only the timer's own cancellation, never a connection or
      // cleanup exception that happens to wrap the same reason.
      if (signal.aborted && error instanceof Error &&
          error.name === "AbortError" && error.cause === signal.reason)
        throw signal.reason;
      throw error;
    }
  }
  throw new WaitTimeoutError(`等待超时：${description}`);
}
