// Runtime session lifecycle for the ingatan memory provider.

import { redactSecrets, type Message } from "../../core";
import type { ContextProvider, TurnSnapshot } from "../../core/hooks";
import type { Tool, ToolResult } from "../../core/types";
import { errorMessage } from "../../shared/errors";
import { isRecord } from "../../shared/is-record";
import type { MemorySession, StartContext } from "../types";
import { fetchBrief } from "./brief";
import type { CliRunner } from "./cli-runner";
import { captureEpisode } from "./episode";
import type { McpConnection, McpConnectOptions } from "./mcp";
import {
  buildGuidance,
  DISCONNECT_RE,
  EPISODE_UNSUPPORTED_WARNING,
  extractDirective,
  hasNewFacts,
  hasProperty,
  PENDING_WAIT_MS,
  recallArgs,
  summarizeArgs,
  TOOL_PREFIX,
  trimToBudget,
  untilAborted,
} from "./provider-helpers";
import { episodeSupported } from "./provider-setup";

export interface IngatanSessionContext {
  command: string;
  env: Record<string, string>;
  autoRecall: boolean;
  recallBudgetTokens: number;
  directiveCapture: boolean;
  recallTimeoutMs: number;
  runner: CliRunner;
  connect: (options: McpConnectOptions) => Promise<McpConnection>;
  mcpOptions: (cwd: string, baseEnv?: StartContext["env"]) => McpConnectOptions;
  onWarning?: (message: string) => void;
}

export async function startIngatanSession(
  p: IngatanSessionContext,
  ctx: StartContext,
): Promise<MemorySession> {
  const warn = (m: string) => (ctx.onWarning ?? p.onWarning)?.(m);
  let conn = await p.connect(p.mcpOptions(ctx.cwd, ctx.env));
  let reconnecting: Promise<McpConnection> | undefined;
  let reconnectWarned = false;
  const reconnect = (): Promise<McpConnection> => {
    reconnecting ??= (async () => {
      const prev = conn;
      await prev.close().catch(() => {});
      const next = await p.connect(p.mcpOptions(ctx.cwd, ctx.env));
      conn = next;
      reconnectWarned = false;
      return next;
    })().finally(() => {
      reconnecting = undefined;
    });
    return reconnecting;
  };
  const callWithReconnect = async (
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) => {
    try {
      return await conn.callTool(name, args, signal);
    } catch (e) {
      if (signal?.aborted || !DISCONNECT_RE.test(errorMessage(e))) throw e;
      if (!reconnectWarned) {
        reconnectWarned = true;
        warn(`Memory: connection lost (${errorMessage(e)}); reconnecting once.`);
      }
      const fresh = await reconnect();
      return await fresh.callTool(name, args, signal);
    }
  };

  let brief: Awaited<ReturnType<typeof fetchBrief>>;
  try {
    brief = await fetchBrief((name, args) => callWithReconnect(name, args));
  } catch (e) {
    await conn.close();
    throw e;
  }

  const recallTool = conn.tools.find((t) => t.name === "recall");
  const rememberTool = conn.tools.find((t) => t.name === "remember");
  const recallSupportsSkipServed = recallTool !== undefined && hasProperty(recallTool.inputSchema, "skip_served");
  const rememberedDirectives = new Set<string>();
  let briefServed = false;
  let slowRecallWarned = false;
  let recallErrorWarned = false;
  // The server counts a fact as shown once it has answered with it, whether the model got it or not.
  let reshow = false;

  const tools: Tool[] = conn.tools
    .filter((t) => t.name !== "brief")
    .map((t) => {
      const tool: Tool = {
        name: `${TOOL_PREFIX}${t.name}`,
        description: t.description,
        parameters: t.inputSchema,
        describe: (params) => ({ action: t.name, resource: "", summary: `${t.name} ${summarizeArgs(params)}` }),
        async execute(_id, params, signal): Promise<ToolResult> {
          const args = isRecord(params) ? params : {};
          try {
            const res = await callWithReconnect(t.name, args, signal);
            const texts = res.texts.length > 0 ? res.texts : ["(no output)"];
            return {
              content: texts.map((text) => ({ type: "text" as const, text })),
              ...(res.isError ? { isError: true } : {}),
            };
          } catch (e) {
            return { content: [{ type: "text", text: `Memory call failed: ${errorMessage(e)}` }], isError: true };
          }
        },
      };
      if (t.annotations?.destructiveHint === true) tool.irreversible = true;
      else if (t.annotations?.destructiveHint === undefined && t.name === "forget") tool.irreversible = true;
      if (t.annotations?.readOnlyHint === true) tool.readOnly = true;
      else if (t.annotations?.readOnlyHint === undefined && (t.name === "recall" || t.name === "history")) tool.readOnly = true;
      return tool;
    });

  const pending = new Set<Promise<void>>();
  const track = (job: Promise<void>) => {
    pending.add(job);
    void job.finally(() => pending.delete(job));
  };

  /** Saves a typed directive. Never throws; a text that holds a secret is not sent at all. */
  async function saveDirective(text: string, signal?: AbortSignal): Promise<void> {
    rememberedDirectives.add(text);
    if (redactSecrets(text) !== text) {
      warn("Memory: that was not saved because it looks like it holds a secret.");
      return;
    }
    try {
      const res = await callWithReconnect("remember", { text }, signal);
      if (res.isError) throw new Error(res.texts.join("\n"));
    } catch (e) {
      warn(`Memory: directive remember failed: ${errorMessage(e)}`);
    }
  }

  /** Recalled facts for a prompt, or nothing when they do not arrive in time or the prompt is cancelled. */
  async function recall(query: string, signal?: AbortSignal): Promise<string | undefined> {
    const args = recallSupportsSkipServed ? recallArgs(query, { reshow }) : { query };
    const budget = AbortSignal.timeout(p.recallTimeoutMs);
    const stop = signal ? AbortSignal.any([signal, budget]) : budget;
    try {
      const res = await untilAborted(callWithReconnect("recall", args, stop), stop);
      if (res.isError) {
        if (!recallErrorWarned) {
          recallErrorWarned = true;
          warn(`Memory: auto-recall failed: ${res.texts.join(" ").replace(/\s+/g, " ").slice(0, 200)}`);
        }
        return undefined;
      }
      reshow = false;
      const joined = res.texts.join("\n").trim();
      if (!hasNewFacts(joined)) return undefined;
      const shown = trimToBudget(joined, p.recallBudgetTokens);
      if (shown !== joined) reshow = true;
      return `<ingatan-recall>\n${shown}\n</ingatan-recall>`;
    } catch (e) {
      if (signal?.aborted) return undefined;
      if (!budget.aborted) {
        warn(`Memory: auto-recall failed: ${errorMessage(e)}`);
        return undefined;
      }
      reshow = true;
      if (!slowRecallWarned) {
        slowRecallWarned = true;
        warn(`Memory: recall took longer than ${p.recallTimeoutMs / 1000} s; going on without recalled facts.`);
      }
      return undefined;
    }
  }

  const contextProvider: ContextProvider = {
    scope: "prompt",
    async blocks(query?: string, signal?: AbortSignal): Promise<string[]> {
      if (signal?.aborted) return [];
      const out: string[] = [];
      const serveBrief = !briefServed && brief.block !== undefined;
      if (serveBrief) out.push(brief.block!);
      briefServed = true;
      const q = query?.trim() ?? "";
      if (q === "") return out;
      if (p.directiveCapture && rememberTool) {
        const directive = extractDirective(q);
        if (directive !== undefined && !rememberedDirectives.has(directive)) track(saveDirective(directive));
      }
      if (p.autoRecall && recallTool) {
        const block = await recall(q, signal);
        if (block !== undefined) out.push(block);
      }
      // A cancelled prompt drops these blocks: the brief is still owed and recalled facts were not seen.
      if (signal?.aborted) {
        reshow = true;
        if (serveBrief) briefServed = false;
      }
      return out;
    },
  };

  // Probed at the first capture, so a session that never records pays nothing.
  let supported: Promise<boolean> | undefined;
  const captureSupported = () =>
    (supported ??= episodeSupported(p, ctx.cwd, ctx.env)
      .catch(() => false)
      .then((ok) => {
        if (!ok) warn(EPISODE_UNSUPPORTED_WARNING);
        return ok;
      }));
  // One `episode capture` at a time, in turn order: a prompt right after another must not start a
  // second Python process or let episodes land swapped.
  let captureChain: Promise<void> = Promise.resolve();
  const session: MemorySession = {
    label: brief.label,
    guidance: buildGuidance(conn.tools.map((t) => t.name)),
    contextProvider,
    tools,
    async flush(dropped: Message[], signal: AbortSignal) {
      reshow = true; // the compaction may drop facts the server counts as shown
      if (!rememberTool || !p.directiveCapture) return;
      const candidates: string[] = [];
      for (const m of dropped) {
        if (m.role !== "user") continue;
        // The typed text is the last part; the parts before it are injected context blocks.
        const typed = m.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).at(-1);
        const directive = extractDirective(typed ?? "");
        if (directive !== undefined && !rememberedDirectives.has(directive)) candidates.push(directive);
      }
      for (const item of candidates.slice(0, 10)) {
        if (signal.aborted) return;
        await saveDirective(item, signal);
      }
    },
    async proposals() {
      const res = await p
        .runner(p.command, ["proposals", "list"], { cwd: ctx.cwd, env: p.env, ...(ctx.env ? { baseEnv: ctx.env } : {}), timeoutMs: 10_000 })
        .catch(() => undefined);
      if (!res || res.code !== 0) return "No proposals command available (or no pending proposals).";
      return res.stdout.trim() || "No pending memory proposals.";
    },
    async maintain() {
      const res = await p
        .runner(p.command, ["sleep", "--dry-run"], { cwd: ctx.cwd, env: p.env, ...(ctx.env ? { baseEnv: ctx.env } : {}), timeoutMs: 15_000 })
        .catch(() => undefined);
      if (!res || res.code !== 0) return "Memory upkeep is unavailable for this memory CLI version.";
      return res.stdout.trim() || "Memory upkeep check completed (no destructive changes made).";
    },
    async onTurnEnd(snapshot: TurnSnapshot) {
      if (snapshot.stopReason !== "end_turn" || snapshot.userText.trim() === "") return;
      const job = captureChain.then(async () => {
        if (!(await captureSupported())) return;
        const r = await captureEpisode(
          { runner: p.runner, command: p.command, cwd: ctx.cwd, env: p.env, ...(ctx.env ? { baseEnv: ctx.env } : {}) },
          { userText: snapshot.userText, assistantText: snapshot.assistantText, sessionId: snapshot.sessionId },
        );
        if (!r.ok) warn(`Memory: episode capture failed: ${r.error}`);
      });
      captureChain = job.catch(() => {});
      track(job);
    },
    async stop() {
      if (pending.size > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          Promise.allSettled([...pending]),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, PENDING_WAIT_MS);
          }),
        ]);
        if (timer) clearTimeout(timer);
      }
      await conn.close();
    },
  };
  return session;
}
