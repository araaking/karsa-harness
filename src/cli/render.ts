// Turns the AgentEvent stream into text for a terminal. Pure apart from the streams it is given.

import { contextTokens, type AgentEvent, type StopReason, type ToolResult } from "../core";
import type { Usage } from "../llm";
import type { OutStream } from "./deps";

export interface RenderOptions {
  /** Where assistant text is streamed. Leave out to not stream it (the caller prints the final text). */
  text?: OutStream;
  /** Tool lines, the status line and notices. */
  info: OutStream;
  /** Colour only when the output is a TTY (the caller decides; pass `false` for pipes). */
  color: boolean;
  /** One-line summary of a tool call, for example "Run: git status". */
  describe: (toolName: string, args: unknown) => string | undefined;
  /** Cost of one model call; `undefined` means unknown. */
  costOf: (usage: Usage) => number | undefined;
  contextWindow?: number;
  maxTurns: number;
  maxCostUsd?: number;
  /** Shown at the end of the status line, for example "<provider>: acme / karsa". */
  memoryLabel?: string;
  /** Stream the model's thinking (dimmed, on the info stream) as it arrives. Default false. */
  showThinking?: boolean;
  now: () => number;
}

export interface Renderer {
  listener: (event: AgentEvent) => void;
  /** Starts a new line if assistant text is still open on the current one. */
  breakLine(): void;
}

const fmt = (n: number): string => n.toLocaleString("en-US");

/**
 * Why a bash call failed, in a few words: the exit code, a timeout or an interruption. Uses the tool's
 * `details`, else the `[exit RC, Ns]` status line it appends. `undefined` when the result has neither
 * (a call that never ran, e.g. bad arguments), so the caller shows the first output line instead.
 */
function bashFailure(result: ToolResult): string | undefined {
  const text = textOfResult(result.content);
  const details = typeof result.details === "object" && result.details !== null ? (result.details as Record<string, unknown>) : {};
  const killed = /\[killed after (\d+)s timeout\]\s*$/.exec(text);
  if (details.timedOut === true || killed) return killed ? `timed out after ${killed[1]}s` : "timed out";
  if (/\[interrupted\]\s*$/.test(text)) return "interrupted";
  if (typeof details.exitCode === "number") return `exit ${details.exitCode}`;
  const m = /\[exit (\d+|\?), [\d.]+s\]\s*$/.exec(text);
  if (m) return m[1] === "?" ? "exited without a status" : `exit ${m[1]}`;
  return undefined;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

function textOfResult(content: readonly { type: string; text?: string }[]): string {
  return content.map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("\n");
}

function firstLine(text: string, max = 160): string {
  const line = text.split(/\r?\n/).find((l) => l.trim() !== "") ?? "";
  const t = line.trim();
  return t.length > max ? `${t.slice(0, max - 3)}...` : t;
}

/** One plain sentence for every stop reason except a normal end; `undefined` for `end_turn`. */
export function explainStop(
  reason: StopReason,
  info: { detail?: string; error?: string; maxTurns: number; maxCostUsd?: number },
): string | undefined {
  switch (reason) {
    case "end_turn":
      return undefined;
    case "max_turn_requests":
      return info.detail === "max_cost"
        ? `Stopped: the cost limit${info.maxCostUsd !== undefined ? ` of $${info.maxCostUsd}` : ""} was reached (limits.max_cost_usd in the config). Raise it or start a new session.`
        : `Stopped: reached the step limit of ${info.maxTurns} model calls for one prompt (limits.max_turns in the config). Send another message to let it continue.`;
    case "max_tokens":
      return info.detail === "context_limit"
        ? "Stopped: the context window is nearly full. Start a new session to continue."
        : "Stopped: the model hit its output limit before it finished. Try a narrower request.";
    case "refusal":
      return `The model refused to answer${info.detail ? `: ${info.detail}` : "."}`;
    case "cancelled":
      return "Cancelled before the model finished.";
    case "error":
      return `The request failed: ${info.error ?? "unknown error"}`;
  }
}

export function createRenderer(opts: RenderOptions): Renderer {
  const dim = (s: string) => (opts.color ? `\x1b[2m${s}\x1b[0m` : s);
  const red = (s: string) => (opts.color ? `\x1b[31m${s}\x1b[0m` : s);
  let textOpen = false;
  let thinkingOpen = false;
  let startedAt = opts.now();
  let calls = 0;
  let usage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let cost: number | undefined = 0;
  let lastContext: number | undefined;

  const line = (s: string) => void opts.info.write(`${s}\n`);
  const breakLine = () => {
    if (thinkingOpen) {
      opts.info.write("\n");
      thinkingOpen = false;
    }
    if (textOpen) {
      (opts.text ?? opts.info).write("\n");
      textOpen = false;
    }
  };

  function status(): string {
    const parts: string[] = [`${calls} model call${calls === 1 ? "" : "s"}`];
    const used = lastContext;
    if (opts.contextWindow !== undefined && used !== undefined) {
      parts.push(`context ${fmt(used)} / ${fmt(opts.contextWindow)} (${Math.round((used / opts.contextWindow) * 100)}%)`);
    } else if (used !== undefined) {
      parts.push(`context ${fmt(used)} / unknown`);
    } else {
      parts.push("context unknown");
    }
    parts.push(`tokens in ${fmt(usage.input)} / out ${fmt(usage.output)}, cached ${fmt(usage.cacheRead)}`);
    parts.push(cost === undefined ? "cost unknown" : `cost $${cost.toFixed(4)}`);
    parts.push(formatDuration(opts.now() - startedAt));
    if (opts.memoryLabel) parts.push(opts.memoryLabel);
    return `[${parts.join(" | ")}]`;
  }

  const listener = (event: AgentEvent): void => {
    switch (event.type) {
      case "agent_start":
        startedAt = opts.now();
        calls = 0;
        usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
        cost = 0;
        lastContext = undefined;
        break;
      case "turn_start":
        calls++;
        break;
      case "message_update":
        if (event.delta.type === "text_delta" && opts.text) {
          opts.text.write(event.delta.text);
          textOpen = !event.delta.text.endsWith("\n");
        } else if (event.delta.type === "thinking_delta" && opts.showThinking && event.delta.text !== "") {
          opts.info.write(dim(event.delta.text));
          thinkingOpen = !event.delta.text.endsWith("\n");
        }
        break;
      case "message_end": {
        if (thinkingOpen) {
          opts.info.write("\n");
          thinkingOpen = false;
        }
        const m = event.message;
        if (m.role === "assistant" && m.usage) {
          usage = {
            input: usage.input + m.usage.input,
            output: usage.output + m.usage.output,
            cacheRead: usage.cacheRead + m.usage.cacheRead,
            cacheWrite: usage.cacheWrite + m.usage.cacheWrite,
          };
          lastContext = contextTokens(m.usage);
          const c = opts.costOf(m.usage);
          cost = cost === undefined || c === undefined ? undefined : cost + c;
        }
        break;
      }
      case "compaction": {
        breakLine();
        line(dim(`Compacted the earlier conversation (dropped ${event.droppedMessages} messages).`));
        break;
      }
      case "images_removed": {
        breakLine();
        line(dim(`The provider rejected an image; ${event.removed} image(s) in this conversation were replaced by a note and the request was retried.`));
        break;
      }
      case "tool_execution_start": {
        breakLine();
        const summary = opts.describe(event.toolName, event.args);
        line(dim(`> ${event.toolName}${summary ? `: ${summary}` : ""}`));
        break;
      }
      case "tool_execution_end": {
        const duration = event.durationMs !== undefined ? ` (${formatDuration(event.durationMs)})` : "";
        if (!event.isError) {
          line(dim(`  ok${duration}`));
          break;
        }
        const text = (event.toolName === "bash" ? bashFailure(event.result) : undefined) ?? firstLine(textOfResult(event.result.content));
        const denied = /^Permission denied:\s*/.exec(text);
        if (denied) {
          const reason = text.slice(denied[0].length).split(/\.\s+Do not retry/)[0] ?? "";
          line(red(`  denied: ${reason.trim()}`));
        } else {
          line(red(`  error${duration}: ${text || "failed"}`));
        }
        break;
      }
      case "agent_end": {
        breakLine();
        const sentence = explainStop(event.stopReason, {
          ...(event.detail !== undefined ? { detail: event.detail } : {}),
          ...(event.error !== undefined ? { error: event.error } : {}),
          maxTurns: opts.maxTurns,
          ...(opts.maxCostUsd !== undefined ? { maxCostUsd: opts.maxCostUsd } : {}),
        });
        if (sentence) line(red(sentence));
        line(dim(status()));
        break;
      }
      default:
        break;
    }
  };

  return { listener, breakLine };
}
