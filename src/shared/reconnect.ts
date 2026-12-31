// One lazy, bounded reconnect for the MCP connections: the `[mcp]` client and both memory providers.
// Headless: what a connection is, and how to open one, comes from the caller.

/** Error codes that say the transport is gone (the MCP SDK's and the system's), not that a request failed. */
const LOST_CODES: ReadonlySet<string> = new Set(["CONNECTION_CLOSED", "NOT_CONNECTED", "EPIPE", "ECONNRESET"]);

/** True for a failure of the transport itself. A server's error REPLY never counts, whatever its text says. */
export function isConnectionLost(err: unknown): boolean {
  const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
  return typeof code === "string" && LOST_CODES.has(code);
}

export const MAX_RECONNECTS = 5;
export const RECONNECT_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 10_000;

export interface LinkConnection {
  close(): Promise<unknown>;
  /** The transport is known to be gone. */
  lost?(): boolean;
}

export interface LinkOptions {
  /** Names the server in errors, for example `MCP server "x"`. */
  label: string;
  /** Restarts allowed in one session. */
  maxReconnects?: number;
  /** Wait before the second restart; it doubles each time. The first one starts at once. */
  backoffMs?: number;
  /** Told why, before a restart. */
  onLost?(cause: unknown): void;
}

/** The connection died while a call that must not run twice was on it. The new connection is up. */
export class NotRepeatedError extends Error {
  constructor(label: string) {
    super(`${label} restarted after losing its connection; the call was not repeated.`);
    this.name = "NotRepeatedError";
  }
}

export interface Link<T> {
  readonly current: T;
  /** Closed, or lost with no restart left. */
  spent(): boolean;
  /**
   * Runs `fn` on a live connection. One found dead before the call is replaced first (nothing was
   * sent, so the call runs once). One that dies during the call is replaced too, and `fn` runs again
   * only with `retry`; without it the call ends in `NotRepeatedError`.
   */
  call<R>(fn: (connection: T) => Promise<R>, options?: { retry?: boolean; signal?: AbortSignal }): Promise<R>;
  /** Closes the connection, and whatever a restart still in flight opens. Never throws. */
  close(): Promise<void>;
}

/** `work`, or the abort of `signal`, whichever comes first. `work` itself goes on. */
function abortable<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason ?? new Error("aborted"));
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function createLink<T extends LinkConnection>(first: T, open: () => Promise<T>, options: LinkOptions): Link<T> {
  const max = options.maxReconnects ?? MAX_RECONNECTS;
  const backoff = options.backoffMs ?? RECONNECT_BACKOFF_MS;
  let current = first;
  let used = 0;
  let pending: Promise<T> | undefined;
  let stopped = false;
  let closing: Promise<void> | undefined;
  let wake: (() => void) | undefined;

  const closedError = (): Error => new Error(`${options.label} is closed.`);

  const restart = async (dead: T, waitMs: number): Promise<T> => {
    await dead.close().catch(() => {});
    if (waitMs > 0 && !stopped) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, waitMs);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
    if (stopped) throw closedError();
    const next = await open();
    if (stopped) {
      // Closed while it was starting: what was started here is closed here.
      await next.close().catch(() => {});
      throw closedError();
    }
    current = next;
    return next;
  };

  const replace = (dead: T): Promise<T> => {
    if (stopped) return Promise.reject(closedError());
    if (current !== dead) return Promise.resolve(current); // another call already replaced it
    if (pending) return pending;
    if (used >= max) {
      return Promise.reject(
        new Error(`${options.label} lost its connection again after ${max} restarts in this session; it is not restarted any more.`),
      );
    }
    const waitMs = used === 0 ? 0 : Math.min(backoff * 2 ** (used - 1), MAX_BACKOFF_MS);
    used++;
    pending = restart(dead, waitMs).finally(() => {
      pending = undefined;
    });
    return pending;
  };

  return {
    get current() {
      return current;
    },
    spent: () => stopped || (used >= max && pending === undefined && current.lost?.() === true),
    async call(fn, { retry = false, signal } = {}) {
      if (stopped) throw closedError();
      let connection = current;
      if (connection.lost?.()) {
        options.onLost?.(new Error("the connection closed"));
        connection = await abortable(replace(connection), signal);
      }
      try {
        return await fn(connection);
      } catch (err) {
        if (stopped || signal?.aborted || !(connection.lost?.() === true || isConnectionLost(err))) throw err;
        options.onLost?.(err);
        const next = await abortable(replace(connection), signal);
        if (!retry) throw new NotRepeatedError(options.label);
        return fn(next);
      }
    },
    close() {
      stopped = true;
      wake?.();
      closing ??= (async () => {
        await pending?.catch(() => {});
        await current.close().catch(() => {});
      })();
      return closing;
    },
  };
}
