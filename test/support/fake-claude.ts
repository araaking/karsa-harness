// A stand-in for the `claude` CLI, for tests only. It answers `--version` and `auth status`, speaks the
// stream-json protocol of `claude -p`, calls the permission prompt tool and the bridged tools of the
// MCP server it is given (on 127.0.0.1 only), and plays a scripted turn per user message. It never
// talks to any model. Flags that would change how Claude Code runs are refused, so a test fails when
// Karsa passes one.
//
// Environment (all optional):
//   FAKE_CLAUDE_LOG     JSON lines: every invocation, every message received, every tool answer
//   FAKE_CLAUDE_STATE   JSON: the sessions it "has", its turn counter and running cost
//   FAKE_CLAUDE_SCRIPT  JSON: an array of turns, each an array of steps
//   FAKE_CLAUDE_LOGIN    authMethod of `auth status` (default claude.ai; "none" exits 1)

import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const env = process.env;

const FORBIDDEN = [
  "--tools",
  "--strict-mcp-config",
  "--setting-sources",
  "--bare",
  "--system-prompt",
  "--system-prompt-file",
  "--append-system-prompt",
  "--append-system-prompt-file",
  "--dangerously-skip-permissions",
  "--permission-mode",
];

function note(entry: Record<string, unknown>): void {
  if (env.FAKE_CLAUDE_LOG) appendFileSync(env.FAKE_CLAUDE_LOG, `${JSON.stringify(entry)}\n`);
}

note({ kind: "invoke", argv: args, env: { ...env }, pid: process.pid, cwd: process.cwd() });

for (const flag of FORBIDDEN) {
  if (args.some((a) => a === flag || a.startsWith(`${flag}=`))) {
    process.stderr.write(`fake claude: forbidden flag ${flag}\n`);
    process.exit(64);
  }
}

if (args[0] === "--version") {
  process.stdout.write("2.1.999 (fake)\n");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "status") {
  const method = env.FAKE_CLAUDE_LOGIN ?? "claude.ai";
  process.stdout.write(`${JSON.stringify({ loggedIn: method !== "none", authMethod: method, email: "owner@example.invalid" })}\n`);
  process.exit(method === "none" ? 1 : 0);
}

function flagValue(name: string): string | undefined {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
}

interface State {
  sessions: string[];
  turn: number;
  cost: Record<string, number>;
}
const readState = (): State =>
  env.FAKE_CLAUDE_STATE && existsSync(env.FAKE_CLAUDE_STATE)
    ? (JSON.parse(readFileSync(env.FAKE_CLAUDE_STATE, "utf8")) as State)
    : { sessions: [], turn: 0, cost: {} };
const writeState = (s: State): void => {
  if (env.FAKE_CLAUDE_STATE) writeFileSync(env.FAKE_CLAUDE_STATE, JSON.stringify(s));
};

const resumeId = flagValue("--resume");
const newId = flagValue("--session-id");
if (resumeId !== undefined && !readState().sessions.includes(resumeId)) {
  process.stderr.write(`No conversation found with session ID: ${resumeId}\n`);
  process.exit(1);
}
if (newId !== undefined && readState().sessions.includes(newId)) {
  process.stderr.write(`Error: Session ID ${newId} is already in use.\n`);
  process.exit(1);
}
const sessionId = resumeId ?? newId ?? "no-session";
const model = flagValue("--model") ?? "claude-fake-1";

let uuidCounter = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++uuidCounter).padStart(12, "0")}`;

function emit(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ ...message, uuid: uuid(), session_id: sessionId })}\n`);
}

// ---- the MCP server Karsa gave us ----

let mcp: { url: string; headers: Record<string, string> } | undefined;
const configPath = flagValue("--mcp-config");
if (configPath !== undefined) {
  const config = JSON.parse(readFileSync(configPath, "utf8")) as { mcpServers: Record<string, { url: string; headers: Record<string, string> }> };
  note({ kind: "mcp-config", config, mode: statSync(configPath).mode & 0o777 });
  mcp = config.mcpServers.karsa;
}

let rpcId = 0;
async function rpc(method: string, params?: unknown): Promise<any> {
  if (!mcp) throw new Error("no MCP server");
  const res = await fetch(mcp.url, {
    method: "POST",
    headers: { ...mcp.headers, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, ...(params !== undefined ? { params } : {}) }),
  });
  if (res.status !== 200) throw new Error(`MCP ${method}: HTTP ${res.status}`);
  const body = (await res.json()) as { result?: unknown; error?: { message: string } };
  if (body.error) throw new Error(`MCP ${method}: ${body.error.message}`);
  return body.result;
}

let listed = false;
async function connectMcp(): Promise<void> {
  if (listed || !mcp) return;
  listed = true;
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-claude", version: "0" } });
  const tools = await rpc("tools/list");
  note({ kind: "tools", tools: tools.tools });
}

async function askPermission(tool: string, input: unknown, toolUseId: string): Promise<{ behavior: string; message?: string }> {
  const promptTool = flagValue("--permission-prompt-tool");
  if (promptTool === undefined || !mcp) return { behavior: "deny", message: "no permission prompt tool" };
  await connectMcp();
  const name = promptTool.replace(/^mcp__karsa__/, "");
  const result = await rpc("tools/call", { name, arguments: { tool_name: tool, input, tool_use_id: toolUseId } });
  note({ kind: "permission", tool, result });
  return JSON.parse(result.content[0].text);
}

// ---- playing a turn ----

interface Step {
  text?: string;
  thinking?: string;
  tool?: string;
  input?: Record<string, unknown>;
  result?: string;
  isError?: boolean;
  ask?: boolean;
  karsa?: string;
  selfCall?: Record<string, unknown>;
  subagent?: { tool: string; input: Record<string, unknown> };
  compact?: boolean;
  retry?: boolean;
  sleep?: number;
  hang?: boolean;
  child?: boolean;
  resultError?: string;
  subtype?: string;
  noCost?: boolean;
}

const DEFAULT_TURN: Step[] = [{ text: "Hello from the fake." }];
let messageCounter = 0;
let toolCounter = 0;
let open: { id: string; index: number } | undefined;

function stream(event: Record<string, unknown>): void {
  emit({ type: "stream_event", event, parent_tool_use_id: null });
}

function openMessage(): { id: string; index: number } {
  if (open) return open;
  const id = `msg_${process.pid}_${++messageCounter}`;
  stream({ type: "message_start", message: { id, type: "message", role: "assistant", model, content: [], usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 7, cache_creation_input_tokens: 0 } } });
  open = { id, index: 0 };
  return open;
}

function closeMessage(stopReason: string): void {
  if (!open) return;
  stream({ type: "message_delta", delta: { stop_reason: stopReason }, usage: { output_tokens: 20 } });
  stream({ type: "message_stop" });
  open = undefined;
}

function assistantBlock(id: string, block: Record<string, unknown>): void {
  emit({ type: "assistant", parent_tool_use_id: null, message: { id, type: "message", role: "assistant", model, content: [block], stop_reason: null, usage: { input_tokens: 100, output_tokens: 1 } } });
}

function textBlock(kind: "text" | "thinking", text: string): void {
  const m = openMessage();
  const index = m.index++;
  stream({ type: "content_block_start", index, content_block: kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" } });
  const half = Math.ceil(text.length / 2);
  for (const part of [text.slice(0, half), text.slice(half)]) {
    stream({ type: "content_block_delta", index, delta: kind === "text" ? { type: "text_delta", text: part } : { type: "thinking_delta", thinking: part } });
  }
  stream({ type: "content_block_stop", index });
  assistantBlock(m.id, kind === "text" ? { type: "text", text } : { type: "thinking", thinking: text, signature: "sig" });
}

function toolUse(name: string, input: unknown): string {
  const m = openMessage();
  const index = m.index++;
  const id = `toolu_${process.pid}_${++toolCounter}`;
  const json = JSON.stringify(input);
  stream({ type: "content_block_start", index, content_block: { type: "tool_use", id, name, input: {} } });
  stream({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: json.slice(0, 5) } });
  stream({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: json.slice(5) } });
  stream({ type: "content_block_stop", index });
  assistantBlock(m.id, { type: "tool_use", id, name, input });
  return id;
}

function toolResult(id: string, content: unknown, isError: boolean, parent: string | null = null): void {
  emit({ type: "user", parent_tool_use_id: parent, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] } });
}

let initSent = false;
let interrupted: (() => void) | undefined;

process.on("SIGINT", () => {
  note({ kind: "sigint" });
  interrupted?.();
});

async function playTurn(): Promise<void> {
  const state = readState();
  const script = env.FAKE_CLAUDE_SCRIPT && existsSync(env.FAKE_CLAUDE_SCRIPT) ? (JSON.parse(readFileSync(env.FAKE_CLAUDE_SCRIPT, "utf8")) as Step[][]) : [];
  const steps = script[state.turn] ?? DEFAULT_TURN;
  state.turn++;
  if (!state.sessions.includes(sessionId)) state.sessions.push(sessionId);
  writeState(state);
  if (!initSent) {
    initSent = true;
    emit({ type: "system", subtype: "init", model, cwd: process.cwd(), tools: ["Bash", "Read"], mcp_servers: [{ name: "karsa", status: "connected" }], slash_commands: ["compact", "context", "model"], permissionMode: "default", claude_code_version: "2.1.999" });
  }
  let turns = 0;
  for (const step of steps) {
    if (step.sleep !== undefined) await new Promise((r) => setTimeout(r, step.sleep));
    if (step.retry) emit({ type: "system", subtype: "api_retry", attempt: 1, max_retries: 3, retry_delay_ms: 500, error_status: 529, error: "overloaded" });
    if (step.compact) emit({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 1234 } });
    if (step.child) {
      const child = spawn("sleep", ["60"], { stdio: "ignore" });
      note({ kind: "child", pid: child.pid });
    }
    if (step.thinking !== undefined) textBlock("thinking", step.thinking);
    if (step.text !== undefined) textBlock("text", step.text);
    if (step.tool !== undefined) {
      const id = toolUse(step.tool, step.input ?? {});
      closeMessage("tool_use");
      turns++;
      let result = step.result ?? "done";
      let isError = step.isError === true;
      if (step.ask !== false) {
        const answer = await askPermission(step.tool, step.input ?? {}, id);
        if (answer.behavior !== "allow") {
          result = answer.message ?? "denied";
          isError = true;
        }
      }
      if (!isError) note({ kind: "ran", tool: step.tool, input: step.input });
      toolResult(id, result, isError);
    }
    if (step.karsa !== undefined) {
      const name = `mcp__karsa__${step.karsa}`;
      const id = toolUse(name, step.input ?? {});
      closeMessage("tool_use");
      turns++;
      await connectMcp();
      const answer = step.ask === false ? { behavior: "allow" } : await askPermission(name, step.input ?? {}, id);
      if (answer.behavior !== "allow") {
        toolResult(id, answer.message ?? "denied", true);
      } else {
        const result = await rpc("tools/call", { name: step.karsa, arguments: step.input ?? {} });
        note({ kind: "karsa-result", result });
        toolResult(id, result.content, result.isError === true);
      }
    }
    if (step.selfCall !== undefined) {
      // As if the model called the permission tool itself and the user's settings allowed it.
      const id = toolUse("mcp__karsa__permission_prompt", step.selfCall);
      closeMessage("tool_use");
      await connectMcp();
      const result = await rpc("tools/call", { name: "permission_prompt", arguments: step.selfCall });
      note({ kind: "self-result", result });
      toolResult(id, result.content, false);
    }
    if (step.subagent !== undefined) {
      const task = toolUse("Task", { description: "look around", prompt: "look" });
      closeMessage("tool_use");
      const subId = `toolu_sub_${++toolCounter}`;
      emit({ type: "assistant", parent_tool_use_id: task, message: { id: "msg_sub", role: "assistant", model, content: [{ type: "tool_use", id: subId, name: step.subagent.tool, input: step.subagent.input }], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
      const answer = await askPermission(step.subagent.tool, step.subagent.input, subId);
      toolResult(subId, answer.behavior === "allow" ? "sub result" : (answer.message ?? "denied"), answer.behavior !== "allow", task);
      toolResult(task, "the sub-agent finished", false);
    }
    if (step.hang) {
      closeMessage("end_turn");
      await new Promise<void>((resolve) => {
        interrupted = resolve;
      });
      emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["interrupted"], num_turns: turns, duration_ms: 5, stop_reason: null, total_cost_usd: 0, usage: {}, modelUsage: {}, permission_denials: [] });
      return;
    }
  }
  closeMessage("end_turn");
  const s = readState();
  s.cost[sessionId] = (s.cost[sessionId] ?? 0) + 0.01;
  writeState(s);
  const failed = steps.find((x) => x.resultError !== undefined);
  const subtype = steps.find((x) => x.subtype !== undefined)?.subtype ?? "success";
  const noCost = steps.some((x) => x.noCost);
  emit({
    type: "result",
    subtype,
    is_error: failed !== undefined || subtype !== "success",
    ...(failed ? { result: failed.resultError, errors: [failed.resultError] } : { result: "ok", errors: [] }),
    num_turns: turns + 1,
    duration_ms: 12,
    stop_reason: "end_turn",
    ...(noCost ? {} : { total_cost_usd: s.cost[sessionId] }),
    usage: { input_tokens: 100, output_tokens: 20 },
    modelUsage: { [model]: { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 7, cacheCreationInputTokens: 0, contextWindow: 200000, maxOutputTokens: 32000, costUSD: 0.01, webSearchRequests: 0 } },
    permission_denials: [],
  });
}

let buffer = "";
let chain: Promise<void> = Promise.resolve();
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString();
  let at = buffer.indexOf("\n");
  while (at >= 0) {
    const line = buffer.slice(0, at);
    buffer = buffer.slice(at + 1);
    at = buffer.indexOf("\n");
    if (line.trim() === "") continue;
    const message = JSON.parse(line);
    note({ kind: "input", message });
    chain = chain.then(playTurn).catch((e) => {
      process.stderr.write(`fake claude: ${String(e)}\n`);
      process.exit(2);
    });
  }
});
process.stdin.on("end", () => void chain.then(() => process.exit(0)));
