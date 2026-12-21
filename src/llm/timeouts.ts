// Time limits for one model request, shared by both adapters.
//  - connect: how long one attempt may wait for the response headers. A timeout counts as a network
//    error, but is retried once only: a black-holed endpoint must not cost five full waits.
//  - idle: the longest gap allowed between two chunks of the response body. When it is exceeded the
//    request is aborted and the adapter reports one error. It is never retried.
// `0` switches a limit off. Timers are injectable, so tests do not wait in real time.

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const defaultTimers: Timers = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (h) => globalThis.clearTimeout(h as ReturnType<typeof setTimeout>),
};

export const DEFAULT_CONNECT_TIMEOUT_MS = 180_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 300_000;

export interface TimeoutOptions {
  /** Time allowed until the response headers arrive, per attempt. Default 180000; 0 disables. */
  connectTimeoutMs?: number;
  /** Longest gap allowed between two chunks of the body. Default 300000; 0 disables. */
  idleTimeoutMs?: number;
  /** Test seam. */
  timers?: Timers;
}

export function formatDuration(ms: number): string {
  return ms >= 1000 ? `${Number((ms / 1000).toFixed(2))} s` : `${ms} ms`;
}

export class ConnectTimeoutError extends Error {}

/** Per-request bookkeeping: one fetch controller per attempt, and the idle watch on the body. */
export class RequestGuard {
  private readonly connectMs: number;
  private readonly idleMs: number;
  private readonly timers: Timers;
  private current: AbortController | undefined;
  private idleTimer: unknown;
  private idleFired = false;
  private readonly cleanups: Array<() => void> = [];

  constructor(
    private readonly user: AbortSignal,
    options: TimeoutOptions,
  ) {
    this.connectMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.idleMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.timers = options.timers ?? defaultTimers;
  }

  /** Signal of the current attempt: aborts when the user aborts or the idle limit is hit. */
  get signal(): AbortSignal {
    return (this.current ?? new AbortController()).signal;
  }

  /** True once the idle limit aborted the request. */
  get idleTimedOut(): boolean {
    return this.idleFired;
  }

  idleMessage(): string {
    return `No data arrived from the server for ${formatDuration(this.idleMs)}, so the request was stopped (llm.idle_timeout_s in the config).`;
  }

  /** One attempt. Rejects with a plain error when the headers take longer than the connect limit. */
  async send(doFetch: (signal: AbortSignal) => Promise<Response>): Promise<Response> {
    const ac = new AbortController();
    this.current = ac;
    const forward = (): void => ac.abort(this.user.reason);
    if (this.user.aborted) forward();
    else {
      this.user.addEventListener("abort", forward, { once: true });
      this.cleanups.push(() => this.user.removeEventListener("abort", forward));
    }
    const fetching = doFetch(ac.signal);
    if (this.connectMs <= 0) return fetching;
    fetching.catch(() => {});
    let timer: unknown;
    const timeout = new Promise<never>((_, reject) => {
      timer = this.timers.setTimeout(() => {
        reject(new ConnectTimeoutError(`No response from the server within ${formatDuration(this.connectMs)} (llm.connect_timeout_s in the config)`));
        ac.abort();
      }, this.connectMs);
    });
    try {
      return await Promise.race([fetching, timeout]);
    } finally {
      this.timers.clearTimeout(timer);
    }
  }

  /** Wraps the response body so that every chunk restarts the idle clock. */
  watchBody(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
    if (this.idleMs <= 0) return body;
    const arm = (): void => {
      this.timers.clearTimeout(this.idleTimer);
      this.idleTimer = this.timers.setTimeout(() => {
        this.idleFired = true;
        this.current?.abort();
      }, this.idleMs);
    };
    arm();
    return body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform: (chunk, controller) => {
          arm();
          controller.enqueue(chunk);
        },
        flush: () => this.timers.clearTimeout(this.idleTimer),
      }),
    );
  }

  /** Stops the idle clock and detaches from the user's signal. Safe to call more than once. */
  dispose(): void {
    this.timers.clearTimeout(this.idleTimer);
    for (const c of this.cleanups.splice(0)) c();
  }
}
