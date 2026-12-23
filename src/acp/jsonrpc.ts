// JSON-RPC 2.0 over newline-delimited text (the ACP stdio transport). Pure: the input lines and the
// output sink are injected, so this file never touches a stream or the host process (no env, no terminal).
//
// Every incoming request runs as its own task: a long `session/prompt` never blocks `session/cancel`
// or the answer to a request we sent ourselves. Writes are serialised, one whole line at a time.

import { errorMessage } from "../shared/errors";
import { isRecord } from "../shared/is-record";

export const ErrorCode = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
  /** ACP: the request was cancelled. */
  RequestCancelled: -32800,
  /** ACP: authentication is required first. */
  AuthRequired: -32000,
  /** ACP: a referenced resource (for example a session) does not exist. */
  ResourceNotFound: -32002,
} as const;

export type RequestId = string | number;

/** An error that becomes a JSON-RPC error response (when thrown by a handler) or rejects a request we sent. */
export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "RpcError";
  }
}

export const invalidParams = (message: string): RpcError => new RpcError(ErrorCode.InvalidParams, message);
export const invalidRequest = (message: string): RpcError => new RpcError(ErrorCode.InvalidRequest, message);
export const sessionNotFound = (sessionId: string): RpcError =>
  new RpcError(ErrorCode.ResourceNotFound, `Session not found: ${sessionId}`, { sessionId });

export interface RequestContext {
  id: RequestId;
  /** Aborts when the peer sends `$/cancel_request` for this request, or when the input ends. */
  signal: AbortSignal;
  /** Runs `task` once a successful response was written (for what the peer can only use after it). */
  afterResponse(task: () => unknown): void;
}

export interface ConnectionOptions {
  /** Incoming lines, without the line terminator. The connection ends when this ends. */
  lines: AsyncIterable<string>;
  /** Writes one line (the sink adds the line terminator). May be async. */
  write(line: string): void | Promise<void>;
  onRequest(method: string, params: unknown, ctx: RequestContext): Promise<unknown>;
  onNotification(method: string, params: unknown): void | Promise<void>;
  /** Problems that are not the peer's business (a failed write, a stray response). Goes to stderr. */
  onDiagnostic?(message: string): void;
}

export interface RequestOptions {
  signal?: AbortSignal;
  /**
   * Runs as soon as the response (or the connection's end) settles the request, synchronously, before
   * any later line is handled: for state that must change at exactly that point of the stream.
   */
  onResponse?(result: unknown, error?: unknown): void;
}

export interface Connection {
  /** Reads lines until the input ends. In-flight handlers may still be running when this resolves. */
  run(): Promise<void>;
  /** Sends a request to the peer. Rejects with an `RpcError` for an error response or an abort, and when the connection closes. */
  request(method: string, params: unknown, opts?: RequestOptions): Promise<unknown>;
  notify(method: string, params: unknown): Promise<void>;
  /** Resolves when every in-flight incoming request has been answered (and its response written). */
  idle(): Promise<void>;
  readonly closed: boolean;
}

const LINE_SEPARATOR = String.fromCharCode(0x2028);
const PARAGRAPH_SEPARATOR = String.fromCharCode(0x2029);

function isId(v: unknown): v is RequestId {
  return typeof v === "string" || (typeof v === "number" && Number.isFinite(v));
}

interface Pending {
  resolve(value: unknown): void;
  reject(err: unknown): void;
}

export function createConnection(options: ConnectionOptions): Connection {
  const pending = new Map<RequestId, Pending>();
  const inflight = new Map<RequestId, AbortController>();
  const tasks = new Set<Promise<void>>();
  let nextId = 1;
  let closed = false;
  let writing: Promise<void> = Promise.resolve();

  const diag = (message: string): void => {
    try {
      options.onDiagnostic?.(message);
    } catch {
      // a reporting problem must never break the protocol
    }
  };

  /** One whole line per write, in the order `send` was called. Never throws. */
  function send(message: unknown): Promise<void> {
    let line: string;
    try {
      // JSON.stringify without indentation never emits a raw newline. U+2028 and U+2029 are legal inside
      // a JSON string but split lines in some readers, so they are written as escapes.
      line = JSON.stringify(message).split(LINE_SEPARATOR).join("\\u2028").split(PARAGRAPH_SEPARATOR).join("\\u2029");
    } catch (err) {
      diag(`could not serialise a message: ${errorMessage(err)}`);
      const id = isRecord(message) && isId(message.id) ? message.id : null;
      line = JSON.stringify({
        jsonrpc: "2.0",
        id,
        error: { code: ErrorCode.InternalError, message: "The response could not be serialised." },
      });
    }
    const out = line;
    const done = writing.then(() => options.write(out)).catch((err) => diag(`write failed: ${errorMessage(err)}`));
    writing = done;
    return done;
  }

  const errorResponse = (id: RequestId | null, code: number, message: string, data?: unknown): Promise<void> =>
    send({ jsonrpc: "2.0", id, error: { code, message, ...(data !== undefined ? { data } : {}) } });

  function track(task: Promise<void>): void {
    tasks.add(task);
    void task.finally(() => tasks.delete(task));
  }

  function handleRequest(id: RequestId, method: string, params: unknown): void {
    if (inflight.has(id)) {
      track(errorResponse(id, ErrorCode.InvalidRequest, `Request id ${String(id)} is already in use.`));
      return;
    }
    const controller = new AbortController();
    inflight.set(id, controller);
    const later: (() => unknown)[] = [];
    const afterResponse = (task: () => unknown): void => void later.push(task);
    // The handler is called synchronously, so whatever it does before its first await happens before
    // the next line is read (a `session/cancel` right after a `session/prompt` finds the prompt running).
    const run = (async () => {
      let answered = false;
      try {
        const result = await options.onRequest(method, params, { id, signal: controller.signal, afterResponse });
        await send({ jsonrpc: "2.0", id, result: result === undefined ? {} : result });
        answered = true;
      } catch (err) {
        if (err instanceof RpcError) await errorResponse(id, err.code, err.message, err.data);
        else await errorResponse(id, ErrorCode.InternalError, errorMessage(err));
      } finally {
        inflight.delete(id);
      }
      if (!answered) return;
      for (const task of later) {
        try {
          await task();
        } catch (err) {
          diag(`work after the response to ${method} failed: ${errorMessage(err)}`);
        }
      }
    })();
    track(run);
  }

  function handleNotification(method: string, params: unknown): void {
    if (method === "$/cancel_request") {
      const target = isRecord(params) ? params.requestId : undefined;
      if (isId(target)) inflight.get(target)?.abort();
      return;
    }
    try {
      const out = options.onNotification(method, params);
      if (out && typeof (out as Promise<void>).catch === "function") {
        void (out as Promise<void>).catch((err) => diag(`notification ${method} failed: ${errorMessage(err)}`));
      }
    } catch (err) {
      diag(`notification ${method} failed: ${errorMessage(err)}`);
    }
  }

  function handleResponse(msg: Record<string, unknown>): void {
    const id = msg.id;
    if (!isId(id)) {
      diag("received a response without a usable id");
      return;
    }
    const entry = pending.get(id);
    if (!entry) {
      diag(`received a response to an unknown request ${String(id)}`);
      return;
    }
    pending.delete(id);
    if (isRecord(msg.error)) {
      const e = msg.error;
      entry.reject(
        new RpcError(
          typeof e.code === "number" ? e.code : ErrorCode.InternalError,
          typeof e.message === "string" ? e.message : "The peer returned an error.",
          e.data,
        ),
      );
    } else {
      entry.resolve(msg.result);
    }
  }

  function handleLine(line: string): void {
    if (line.trim() === "") return;
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      track(errorResponse(null, ErrorCode.ParseError, "Parse error: the message is not valid JSON."));
      return;
    }
    if (Array.isArray(msg)) {
      track(errorResponse(null, ErrorCode.InvalidRequest, "Invalid request: batches are not supported."));
      return;
    }
    if (!isRecord(msg) || msg.jsonrpc !== "2.0") {
      track(
        errorResponse(
          isRecord(msg) && isId(msg.id) ? msg.id : null,
          ErrorCode.InvalidRequest,
          'Invalid request: the message must be a JSON object with "jsonrpc": "2.0".',
        ),
      );
      return;
    }
    if (typeof msg.method === "string") {
      if (!("id" in msg)) {
        handleNotification(msg.method, msg.params);
        return;
      }
      if (!isId(msg.id)) {
        track(errorResponse(null, ErrorCode.InvalidRequest, "Invalid request: id must be a string or a number."));
        return;
      }
      handleRequest(msg.id, msg.method, msg.params);
      return;
    }
    if ("id" in msg && ("result" in msg || "error" in msg)) {
      handleResponse(msg);
      return;
    }
    track(
      errorResponse(
        isId(msg.id) ? msg.id : null,
        ErrorCode.InvalidRequest,
        "Invalid request: the message has no method and is not a response.",
      ),
    );
  }

  function close(): void {
    if (closed) return;
    closed = true;
    for (const entry of pending.values()) entry.reject(new RpcError(ErrorCode.RequestCancelled, "The connection closed."));
    pending.clear();
    for (const controller of inflight.values()) controller.abort();
  }

  return {
    async run() {
      try {
        for await (const line of options.lines) handleLine(line);
      } catch (err) {
        diag(`reading input failed: ${errorMessage(err)}`);
      } finally {
        close();
      }
    },
    request(method, params, opts) {
      if (closed) return Promise.reject(new RpcError(ErrorCode.RequestCancelled, "The connection is closed."));
      const id = nextId++;
      const signal = opts?.signal;
      return new Promise<unknown>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new RpcError(ErrorCode.RequestCancelled, "The request was cancelled."));
          return;
        }
        let onAbort: (() => void) | undefined;
        const settle = (fn: () => void): void => {
          if (signal && onAbort) signal.removeEventListener("abort", onAbort);
          fn();
        };
        const answered = (result: unknown, error?: unknown): void => {
          try {
            opts?.onResponse?.(result, error);
          } catch (err) {
            diag(`handling the response to ${method} failed: ${errorMessage(err)}`);
          }
        };
        pending.set(id, {
          resolve: (v) => settle(() => (answered(v), resolve(v))),
          reject: (e) => settle(() => (answered(undefined, e), reject(e))),
        });
        if (signal) {
          onAbort = () => {
            if (!pending.delete(id)) return;
            void send({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: id } });
            reject(new RpcError(ErrorCode.RequestCancelled, "The request was cancelled."));
          };
          signal.addEventListener("abort", onAbort, { once: true });
        }
        void send({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) });
      });
    },
    notify(method, params) {
      // Still written after the input ended: the output stream is open until the process exits.
      return send({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) });
    },
    async idle() {
      while (tasks.size > 0) await Promise.allSettled([...tasks]);
      await writing;
    },
    get closed() {
      return closed;
    },
  };
}
