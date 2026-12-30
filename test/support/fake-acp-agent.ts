// A scripted ACP agent for tests. It runs in the test process (`runFakeAcpAgent`, over in-memory
// lines) or as a subprocess: `bun test/support/fake-acp-agent.ts <script.json>`, or with the script
// as inline JSON in FAKE_ACP_SCRIPT. It never touches the network or any real agent.

import { appendFileSync, readFileSync } from "node:fs";
import { createConnection, ErrorCode, RpcError, type Connection } from "../../src/acp";

export interface FakeCapabilities {
  load?: boolean;
  resume?: boolean;
  close?: boolean;
  authStatus?: boolean;
  mcpHttp?: boolean;
  mcpSse?: boolean;
  image?: boolean;
}

export interface FakeOption {
  optionId: string;
  name: string;
  kind: string;
}

export interface FakePermission {
  toolCall: Record<string, unknown>;
  options?: FakeOption[];
  /** Steps played after an `allow_*` answer. */
  allowed?: FakeStep[];
  /** Steps played after a `reject_*` answer. */
  rejected?: FakeStep[];
}

export type FakeStep =
  /** A `session/update` of the current session. */
  | { update: Record<string, unknown> }
  | { permission: FakePermission }
  /** A request to the client (for example `fs/read_text_file`); the answer is kept in `answers`. */
  | { request: { method: string; params?: Record<string, unknown> } }
  /** A raw stdout line that is not protocol. */
  | { raw: string }
  /** The prompt fails with this JSON-RPC error. */
  | { error: { code: number; message: string } }
  /** The prompt's stop reason (default `end_turn`). */
  | { stop: string }
  /** Waits for `session/cancel`. */
  | { waitForCancel: true }
  /** Never answers the prompt, whatever the client sends (an agent that ignores `session/cancel`). */
  | { hang: true }
  /** The agent dies. */
  | { exit: number };

export interface FakeAcpScript {
  protocolVersion?: number;
  capabilities?: FakeCapabilities;
  /** `state` of `auth/status` (offered with `capabilities.authStatus`). */
  authState?: string;
  /** Methods that answer -32000 (authentication required). */
  authRequired?: string[];
  /** Lines that are not JSON, written before the `initialize` response (like `npx` noise). */
  noise?: string[];
  /** The id `session/new` returns. */
  sessionId?: string;
  /** The ids `session/resume` and `session/load` accept (default: any); others are -32002. */
  knownSessions?: string[];
  configOptions?: Record<string, unknown>[];
  /** Updates `session/load` replays before its response. */
  replay?: Record<string, unknown>[];
  /** Updates sent right after the response of `session/new`, `load` or `resume`. */
  afterOpen?: Record<string, unknown>[];
  /** The n-th prompt plays `prompts[n]`; the last list repeats. */
  prompts?: FakeStep[][];
  /** Every line received from the client is appended to this file. */
  record?: string;
}

export interface FakeAnswer {
  method: string;
  result?: any;
  error?: { code: number; message: string };
}

export interface FakeAgentIo {
  lines: AsyncIterable<string>;
  write(line: string): void;
  exit?(code: number): void;
}

export interface FakeAgent {
  /** Every message received from the client, in order. */
  readonly received: any[];
  /** The client's answers to the agent's requests, in order. */
  readonly answers: FakeAnswer[];
  readonly connection: Connection;
  readonly done: Promise<void>;
}

export const DEFAULT_OPTIONS: FakeOption[] = [
  { optionId: "allow", name: "Allow once", kind: "allow_once" },
  { optionId: "always", name: "Always allow this command", kind: "allow_always" },
  { optionId: "reject", name: "Reject", kind: "reject_once" },
  { optionId: "never", name: "Always reject this command", kind: "reject_always" },
];

export const textChunk = (text: string, messageId?: string): Record<string, unknown> => ({
  sessionUpdate: "agent_message_chunk",
  ...(messageId !== undefined ? { messageId } : {}),
  content: { type: "text", text },
});

export function runFakeAcpAgent(script: FakeAcpScript, io: FakeAgentIo): FakeAgent {
  const received: any[] = [];
  const answers: FakeAnswer[] = [];
  const caps = script.capabilities ?? {};
  let cancelled = false;
  let cancelWaiters: (() => void)[] = [];
  let prompts = 0;

  async function* lines(): AsyncGenerator<string> {
    for await (const line of io.lines) {
      if (script.record !== undefined) appendFileSync(script.record, `${line}\n`);
      try {
        received.push(JSON.parse(line));
      } catch {
        received.push({ unparsable: line });
      }
      yield line;
    }
  }

  const update = (sessionId: string, value: Record<string, unknown>): Promise<void> =>
    conn.notify("session/update", { sessionId, update: value });

  async function play(sessionId: string, steps: FakeStep[]): Promise<string | undefined> {
    for (const step of steps) {
      if (cancelled) return undefined;
      if ("update" in step) await update(sessionId, step.update);
      else if ("raw" in step) io.write(step.raw);
      else if ("stop" in step) return step.stop;
      else if ("error" in step) throw new RpcError(step.error.code, step.error.message);
      else if ("exit" in step) {
        io.exit?.(step.exit);
        await new Promise<never>(() => {});
      } else if ("waitForCancel" in step) await new Promise<void>((resolve) => cancelWaiters.push(resolve));
      else if ("hang" in step) await new Promise<never>(() => {});
      else if ("request" in step) await ask(step.request.method, { sessionId, ...step.request.params });
      else {
        const { permission } = step;
        const options = permission.options ?? DEFAULT_OPTIONS;
        const result = await ask("session/request_permission", { sessionId, toolCall: permission.toolCall, options });
        const outcome = result?.outcome;
        if (outcome?.outcome !== "selected") continue;
        const kind = options.find((o) => o.optionId === outcome.optionId)?.kind ?? "";
        const stop = await play(sessionId, (kind.startsWith("allow") ? permission.allowed : permission.rejected) ?? []);
        if (stop !== undefined) return stop;
      }
    }
    return undefined;
  }

  async function ask(method: string, params: unknown): Promise<any> {
    try {
      const result = await conn.request(method, params);
      answers.push({ method, result });
      return result;
    } catch (err) {
      const e = err as RpcError;
      answers.push({ method, error: { code: e.code, message: e.message } });
      return undefined;
    }
  }

  const session = (params: any): string => {
    const id = params?.sessionId;
    if (typeof id !== "string") throw new RpcError(ErrorCode.InvalidParams, "sessionId is required");
    if (script.knownSessions !== undefined && !script.knownSessions.includes(id)) {
      throw new RpcError(ErrorCode.ResourceNotFound, `Session not found: ${id}`);
    }
    return id;
  };

  const opened = (sessionId: string, after: (task: () => unknown) => void): Record<string, unknown> => {
    after(async () => {
      for (const value of script.afterOpen ?? []) await update(sessionId, value);
    });
    return script.configOptions !== undefined ? { configOptions: script.configOptions } : {};
  };

  const missing = (method: string): RpcError => new RpcError(ErrorCode.MethodNotFound, `Method not found: ${method}`);

  const conn = createConnection({
    lines: lines(),
    write: (line) => io.write(line),
    onNotification(method) {
      if (method !== "session/cancel") return;
      cancelled = true;
      for (const resolve of cancelWaiters.splice(0)) resolve();
    },
    async onRequest(method, params: any, ctx) {
      if (script.authRequired?.includes(method)) throw new RpcError(ErrorCode.AuthRequired, "Authentication required");
      switch (method) {
        case "initialize":
          for (const line of script.noise ?? []) io.write(line);
          return {
            protocolVersion: script.protocolVersion ?? 1,
            agentCapabilities: {
              loadSession: caps.load === true,
              promptCapabilities: { image: caps.image === true },
              mcpCapabilities: { http: caps.mcpHttp === true, sse: caps.mcpSse === true },
              sessionCapabilities: { ...(caps.resume ? { resume: {} } : {}), ...(caps.close ? { close: {} } : {}) },
              auth: caps.authStatus ? { status: {} } : {},
            },
            agentInfo: { name: "fake-acp-agent", version: "1.0.0" },
            authMethods: [{ id: "fake-login", name: "Fake login" }],
          };
        case "auth/status":
          if (!caps.authStatus) throw missing(method);
          return { state: script.authState ?? "authenticated", accounts: [{ label: "Fake account", active: true }] };
        case "session/new":
          return { sessionId: script.sessionId ?? "fake-session-1", ...opened(script.sessionId ?? "fake-session-1", ctx.afterResponse) };
        case "session/resume":
          if (!caps.resume) throw missing(method);
          return opened(session(params), ctx.afterResponse);
        case "session/load": {
          if (!caps.load) throw missing(method);
          const id = session(params);
          for (const value of script.replay ?? []) await update(id, value);
          return opened(id, ctx.afterResponse);
        }
        case "session/set_config_option": {
          const option = script.configOptions?.find((o) => o.id === params.configId);
          if (!option) throw new RpcError(ErrorCode.InvalidParams, `Unknown config option ${params.configId}`);
          option.currentValue = params.value;
          return { configOptions: script.configOptions };
        }
        case "session/close":
          if (!caps.close) throw missing(method);
          return {};
        case "session/prompt": {
          const id = params.sessionId as string;
          cancelled = false;
          const lists = script.prompts ?? [];
          const steps = lists[Math.min(prompts++, lists.length - 1)] ?? [{ update: textChunk("ok") }];
          const stop = await play(id, steps);
          return { stopReason: cancelled ? "cancelled" : (stop ?? "end_turn") };
        }
        default:
          throw missing(method);
      }
    },
  });

  return { received, answers, connection: conn, done: conn.run() };
}

/** Plays `script` on stdin and stdout until the input ends. */
export async function serveFakeAcpAgent(script: FakeAcpScript): Promise<void> {
  async function* stdinLines(): AsyncGenerator<string> {
    let buffer = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) {
      buffer += chunk;
      let end = buffer.indexOf("\n");
      for (; end >= 0; end = buffer.indexOf("\n")) {
        yield buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
      }
    }
  }
  const agent = runFakeAcpAgent(script, {
    lines: stdinLines(),
    write: (line) => void process.stdout.write(`${line}\n`),
    exit: (code) => void process.stdout.write("", () => process.exit(code)),
  });
  await agent.done;
}

if (import.meta.main) {
  const file = process.argv[2];
  await serveFakeAcpAgent(JSON.parse(file !== undefined ? readFileSync(file, "utf8") : (process.env.FAKE_ACP_SCRIPT ?? "{}")) as FakeAcpScript);
}
