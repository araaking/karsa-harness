// Trajectory views over a replayed session. Pure: a ReplayResult in, plain data out.

import type { Content, Message } from "../llm/types";
import type { ReplayResult } from "./replay";

export interface ShareGptTurn {
  from: "system" | "human" | "gpt" | "tool";
  value: string;
}

/** One ShareGPT record (the `trajectory_samples.jsonl` shape of hermes-agent). */
export interface ShareGptEntry {
  conversations: ShareGptTurn[];
  model: string;
  session_id: string;
  /** The last prompt of the session ended normally (`end_turn`). */
  completed: boolean;
  /** ISO time of the log header, so exporting twice gives the same bytes. */
  timestamp: string;
}

export const REDACTED = "[REDACTED]";

/**
 * Masks secrets in exported text: PEM blocks, bearer/basic credentials in URLs, well-known API
 * key shapes (sk-…, AKIA…, ghp_…, xoxb-…, AIza…, hf_…), JWTs, `key = value` assignments whose
 * name looks secret, and long hex blobs. Deliberately conservative about ordinary prose: a
 * truncated value is replaced, the surrounding text is kept. This is a sharing safeguard, not
 * a guarantee — review an export before publishing it.
 */
/** Does this key/name look like it carries a secret? (Shared by the text patterns and redactDeep.) */
function looksSecretName(name: string): boolean {
  return /(?:api[_-]?key|access[_-]?token|auth[_-]?token|session[_-]?token|token|secret|password|passwd|pwd|credential|private[_-]?key)/i.test(
    name,
  );
}

export function redactSecrets(text: string): string {
  let out = text;
  // PEM blocks; a truncated PEM (BEGIN without END — exactly what cut-off tool output looks like)
  // masks everything from BEGIN to the end of the text as well.
  out = out.replace(/-----BEGIN [^-]+-----[\s\S]*?(?:-----END [^-]+-----|$)/g, REDACTED);
  // scheme://user:password@host and scheme://token@host
  out = out.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+(?::[^/\s@]+)?@/gi, `$1${REDACTED}@`);
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, `Bearer ${REDACTED}`);
  out = out.replace(/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, `Basic ${REDACTED}`);
  out = out.replace(/\b(?:sk|rk|pk)-(?:proj-)?[A-Za-z0-9_-]{8,}/g, REDACTED);
  out = out.replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTED);
  out = out.replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, REDACTED);
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, REDACTED);
  out = out.replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, REDACTED);
  out = out.replace(/\bAIza[A-Za-z0-9_-]{20,}\b/g, REDACTED);
  out = out.replace(/\bhf_[A-Za-z0-9]{20,}\b/g, REDACTED);
  // JWT: three base64url segments, header starting with eyJ
  out = out.replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, REDACTED);
  // Long opaque blobs (64+ hex chars: hashes are 40, keys-as-hex are longer).
  out = out.replace(/\b[0-9a-fA-F]{64,}\b/g, REDACTED);
  // name [=:] value where the name looks secret. The name may be QUOTED (JSON: `"password": "…"`)
  // and may carry a prefix (`my_password`, `aws_secret_access_key`: `_` is a word char, so no `\b`
  // anchor before the secret-looking part). The value may be quoted or bare.
  out = out.replace(
    /((?:["']?[\w-]*?(?:api[_-]?key|access[_-]?token|auth[_-]?token|session[_-]?token|token|secret|password|passwd|pwd|credential|private[_-]?key)[\w-]*["']?)\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;"'\]]+)/gi,
    `$1${REDACTED}`,
  );
  // ENV_STYLE_KEY=value (spaces around `=` allowed, value may be quoted)
  out = out.replace(
    /\b([A-Za-z][\w-]*(?:KEY|SECRET|TOKEN|PASSWORD)[\w-]*\s*=\s*)("[^"]*"|'[^']*'|[^\s"']+)/g,
    `$1${REDACTED}`,
  );
  return out;
}

function redactDeep(value: unknown): unknown {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      // A secret-looking KEY redacts its whole string value — this is the JSON tool-args shape
      // (`{password: "hunter2"}`) where the bare value alone carries no recognizable pattern.
      out[k] = typeof v === "string" && v !== "" && looksSecretName(k) ? REDACTED : redactDeep(v);
    }
    return out;
  }
  return value;
}

export interface TrajectoryOptions {
  /** Mask secrets in the export. Default true; the CLI exposes `--no-redact` to opt out. */
  redact?: boolean;
}

function textOf(content: readonly Content[], separator: string): string {
  return content
    .filter((c): c is Extract<Content, { type: "text" }> => c.type === "text")
    .map((c) => c.text)
    .join(separator);
}

function isoOf(ms: number): string {
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString();
}

function toolResponse(message: Extract<Message, { role: "tool" }>, names: Map<string, string>): string {
  const body: Record<string, unknown> = {
    tool_call_id: message.toolCallId,
    name: names.get(message.toolCallId) ?? "",
    content: textOf(message.content, "\n"),
  };
  if (message.isError) body.is_error = true;
  return `<tool_response>${JSON.stringify(body)}</tool_response>`;
}

/**
 * ShareGPT view: `system` (when the log recorded it), `human` (context blocks and text, as the
 * model saw them), `gpt` (text plus `<tool_call>` blocks) and `tool` (consecutive results merged,
 * one `<tool_response>` each). Opaque provider blocks such as thinking are dropped.
 */
export function toShareGpt(replay: ReplayResult, opts: TrajectoryOptions = {}): ShareGptEntry {
  const conversations: ShareGptTurn[] = [];
  const names = new Map<string, string>();
  if (typeof replay.header.system === "string" && replay.header.system !== "") {
    conversations.push({ from: "system", value: replay.header.system });
  }

  let toolBatch: string[] = [];
  const flushTools = (): void => {
    if (toolBatch.length > 0) conversations.push({ from: "tool", value: toolBatch.join("\n") });
    toolBatch = [];
  };

  for (const m of replay.messages) {
    if (m.role === "tool") {
      toolBatch.push(toolResponse(m, names));
      continue;
    }
    flushTools();
    if (m.role === "user") {
      conversations.push({ from: "human", value: textOf(m.content, "\n\n") });
      continue;
    }
    const parts: string[] = [];
    const text = textOf(m.content, "");
    if (text !== "") parts.push(text);
    for (const c of m.content) {
      if (c.type !== "tool_call") continue;
      names.set(c.id, c.name);
      parts.push(`<tool_call>${JSON.stringify({ name: c.name, arguments: c.args })}</tool_call>`);
    }
    conversations.push({ from: "gpt", value: parts.join("\n") });
  }
  flushTools();

  const redact = opts.redact ?? true;
  return {
    conversations: redact
      ? conversations.map((t) => ({ from: t.from, value: redactSecrets(t.value) }))
      : conversations,
    model: replay.header.model,
    session_id: replay.header.id,
    completed: replay.lastReason === "end_turn",
    timestamp: isoOf(replay.header.createdAt),
  };
}

/** The replayed `Message[]` with the session's identity, as one JSON-ready document. */
export function toMessagesDocument(
  replay: ReplayResult,
  opts: TrajectoryOptions = {},
): {
  session_id: string;
  model: string;
  system?: string;
  messages: Message[];
} {
  const redact = opts.redact ?? true;
  // Thinking blocks are dropped in BOTH export formats (they are the model's private reasoning,
  // and for Anthropic they carry provider signatures that mean nothing outside the session).
  const withoutThinking = replay.messages.map((m) =>
    m.role === "assistant" ? { ...m, content: m.content.filter((c) => c.type !== "thinking") } : m,
  );
  return {
    session_id: replay.header.id,
    model: replay.header.model,
    ...(typeof replay.header.system === "string"
      ? { system: redact ? redactSecrets(replay.header.system) : replay.header.system }
      : {}),
    messages: redact ? (redactDeep(withoutThinking) as Message[]) : withoutThinking,
  };
}
