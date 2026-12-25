import { randomUUID } from "node:crypto";
import type { SubagentRunInfo } from "./subagents";

/** Wait without holding up the parent after Stop, even if a child is still unwinding. */
export function waitForSubagent<T>(completion: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return completion;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    void completion.then((result) => {
      signal.removeEventListener("abort", abort);
      resolve(result);
    }, (error) => {
      signal.removeEventListener("abort", abort);
      reject(error);
    });
  });
}

export type WaitWithTimeoutResult<T> =
  | { timedOut: false; value: T }
  | { timedOut: true };

/** Wait for a subagent promise with an optional timeout and AbortSignal; timeout resolves cleanly without aborting the child. */
export function waitWithTimeout<T>(
  completion: Promise<T>,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<WaitWithTimeoutResult<T>> {
  const { signal, timeoutMs } = options;
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      cleanup();
      reject(signal!.reason);
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        cleanup();
        resolve({ timedOut: true });
      }, Math.min(timeoutMs, 2_147_483_647));
      timer.unref?.();
    }
    void completion.then((value) => {
      if (settled) return;
      cleanup();
      resolve({ timedOut: false, value });
    }, (error) => {
      if (settled) return;
      cleanup();
      reject(error);
    });
  });
}

function resultKey(sessionId: string, parentToolCallId: string): string {
  return `${sessionId}:${parentToolCallId}`;
}

/** The children and unread results of one accepted parent run. */
export class SubagentTask {
  readonly id = randomUUID();
  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  private readonly unread = new Map<string, Promise<SubagentRunInfo>>();
  private launches = 0;
  sawFinalAssistant = false;
  waitingForUser = false;

  constructor(readonly preference: "required" | "proactive" | "optional") {}

  get launchCount(): number { return this.launches; }
  get hasUnreadResults(): boolean { return this.unread.size > 0; }

  track(run: SubagentRunInfo, completion: Promise<SubagentRunInfo>): void {
    this.launches += 1;
    this.unread.set(resultKey(run.sessionId, run.parentToolCallId), completion);
  }

  markDelivered(sessionId: string, parentToolCallId: string): void {
    this.unread.delete(resultKey(sessionId, parentToolCallId));
  }

  async waitForResults(signal: AbortSignal): Promise<SubagentRunInfo[]> {
    const results = await waitForSubagent(
      Promise.all(this.unread.values()),
      AbortSignal.any([signal, this.signal]),
    );
    return results.filter((run) => this.unread.has(resultKey(run.sessionId, run.parentToolCallId)));
  }

  cancel(): void {
    this.controller.abort(new DOMException("Parent task ended", "AbortError"));
  }
}
