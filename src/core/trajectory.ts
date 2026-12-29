// Trajectory views over a replayed session. Pure: a ReplayResult in, plain data out.

import type { Content, Message } from "../llm/types";
import { callComputeWasm, decodeUtf8, encodeUtf8, hasLoneSurrogate } from "../shared/compute-wasm";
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

// ---------------------------------------------------------------------------------------------
// Secret redaction. Every pattern here is linear-time on adversarial input: no lazy unbounded
// prefixes, every quantifier that can fail after scanning is bounded, and token-shaped patterns
// start only at a run boundary (a lookbehind) so a long run cannot be rescanned from every offset.
// ---------------------------------------------------------------------------------------------

/** Words that make a key/variable name look like it carries a secret. */
const SECRET_WORD =
  /(?:api[_-]?key|access[_-]?key|account[_-]?key|shared[_-]?access[_-]?(?:key|signature)|token|secrets?|passwords?|passwd|passphrase|credentials?|private[_-]?key)/gi;
/** Whole-name shapes: `*_pass`, `*_pwd`, `Authorization`, `Cookie` / `Set-Cookie`, `X-…-Auth`. */
const SECRET_SEGMENT =
  /(?:^|[_-])pwd(?:$|[_-])|[_-]pass$|(?:^|[_-])authorization$|(?:^|[_-])cookies?$|^x-(?:[a-z0-9]+-)*auth$/i;

/**
 * Does this key/name look like it carries a secret? (Shared by the text rules and redactDeep.)
 * A keyword followed by a lowercase letter is a different word (`tokenizer`, `secretary`,
 * `max_tokens`), so it does not count.
 */
function looksSecretName(name: string): boolean {
  if (name.length > 128 || name === "PWD") return false;
  for (const m of name.matchAll(SECRET_WORD)) {
    const next = name[(m.index ?? 0) + m[0].length];
    if (next === undefined || !/[a-z]/.test(next)) return true;
  }
  return SECRET_SEGMENT.test(name);
}

/** `ENV_STYLE_KEY=value`: an all-caps name that contains KEY/SECRET/TOKEN/PASSWORD. */
function looksSecretEnvName(name: string): boolean {
  return /^[A-Z0-9_-]+$/.test(name) && /(?:KEY|SECRET|PASSWORD|PASSPHRASE|TOKEN(?!S(?:$|[_-])))/.test(name);
}

// `name [:=] ` where the name may be quoted (JSON `"password": …`, also JSON-escaped `\"password\":`).
const ASSIGN_HEAD = /(?<![\w.-])\\?["']?([\w.-]{1,128})\\?["']?[ \t]{0,8}([:=])[ \t]{0,8}/g;
// The value after it: quoted (spaces allowed), unterminated quote (to end of line), or bare.
const ASSIGN_VALUE = /\\?"[^"\r\n]{0,8192}"|\\?'[^'\r\n]{0,8192}'|\\?["'][^\r\n]{0,8192}|(?![=>])[^\s,;"'\]]{1,8192}/y;

// A passphrase written without quotes (`password: correct horse battery`). Only for password-like names,
// only after a `:` that starts its line (YAML, a header, a report), so that `PASSWORD=x command` and code
// in the middle of a line keep their rest. Two to eight plain words up to the end of line or a comment.
const PASSWORD_NAME = /(?:password|passwd|passphrase|pwd|[_-]pass)$/i;
const AT_LINE_START = /(?<=(?:^|\n)[ \t]{0,32}(?:-[ \t]{1,8})?)/y;
const PHRASE_VALUE =
  /[^\s"'`,;()[\]{}<>=|&#]{1,128}(?:[ \t]{1,8}(?!\/\/)[^\s"'`,;()[\]{}<>=|&#]{1,128}){1,7}(?=[ \t]{0,16}(?:\r?\n|\r?$)|[ \t]{1,16}(?:#|\/\/))/y;

/** The value at `start`, when it is an unquoted phrase of a password that starts its line. */
function phraseAt(text: string, head: RegExpExecArray): RegExpExecArray | null {
  if (head[2] !== ":" || !PASSWORD_NAME.test(head[1] ?? "")) return null;
  AT_LINE_START.lastIndex = head.index;
  if (!AT_LINE_START.test(text)) return null;
  PHRASE_VALUE.lastIndex = head.index + head[0].length;
  return PHRASE_VALUE.exec(text);
}

/** Masks the value of every `name = value` / `"name": "value"` whose name looks secret. */
function redactAssignments(text: string): string {
  ASSIGN_HEAD.lastIndex = 0;
  let out = "";
  let last = 0;
  for (let m = ASSIGN_HEAD.exec(text); m !== null; m = ASSIGN_HEAD.exec(text)) {
    const name = m[1] ?? "";
    if (!looksSecretName(name) && !(m[2] === "=" && looksSecretEnvName(name))) continue;
    const valueStart = m.index + m[0].length;
    if (text.startsWith(REDACTED, valueStart)) continue; // already masked (idempotence)
    ASSIGN_VALUE.lastIndex = valueStart;
    const v = phraseAt(text, m) ?? ASSIGN_VALUE.exec(text);
    if (v === null) continue;
    out += text.slice(last, valueStart) + REDACTED;
    last = valueStart + v[0].length;
    ASSIGN_HEAD.lastIndex = last;
  }
  return out + text.slice(last);
}

// A `mysql` / `mariadb` client with its arguments, up to the next command (quoted arguments whole), and in
// them the password glued to `-p` (`-p` followed by a space prompts instead).
const MYSQL_COMMAND =
  /\b(?:mysql|mariadb)(?:-?(?:dump|admin|import|check))?[ \t](?:"[^"\r\n]{0,256}"|'[^'\r\n]{0,256}'|[^\r\n"'|;&]){0,300}/g;
const GLUED_PASSWORD = /([ \t]-p)(?:"[^"\r\n]{0,256}"|'[^'\r\n]{0,256}'|[^\s"'`]{1,256})/g;

/**
 * Has a bare 40-character run the look of a random AWS secret access key? Hashes (hex), paths and
 * identifiers (made of words) do not. It misses a few real keys rather than mask ordinary text.
 */
function looksAwsSecret(run: string): boolean {
  if (run.startsWith("/") || /^[0-9a-fA-F]+$/.test(run)) return false;
  if (!/[a-z]/.test(run) || !/[A-Z]/.test(run) || !/[0-9]/.test(run)) return false;
  if (/[a-z]{8}/.test(run) || (run.match(/[a-z]{5,}/g)?.length ?? 0) > 1) return false;
  // Random text changes between lower case, upper case, digits and symbols all the time.
  return run.replace(/[a-z]+/g, "a").replace(/[A-Z]+/g, "A").replace(/[0-9]+/g, "0").length >= 15;
}

/**
 * Masks secrets in exported text: PEM blocks, credentials in URLs and URL queries, well-known
 * vendor key shapes (sk-…, AKIA…, ghp_…, glpat-…, sk_live_…, npm_…, SG.…, ya29.…, xoxb-…, AIza…,
 * hf_…, Twilio SK…, Slack webhooks, Telegram and Discord bot tokens), bare AWS secret access keys, JWTs,
 * Authorization / Cookie / X-…-Auth headers, `curl -u`, `mysql -p…`, `key = value` assignments whose name
 * looks secret (quoted or not), and long hex blobs.
 * Deliberately conservative about ordinary prose: a truncated value is replaced, the surrounding
 * text is kept. This is a sharing safeguard, not a guarantee — review an export before publishing.
 * Linear-time: safe to run on any tool output.
 */
function redactSecretsTs(text: string): string {
  let out = text;
  // PEM blocks; a truncated PEM (BEGIN without END — exactly what cut-off tool output looks like)
  // masks everything from BEGIN to the end of the text as well.
  out = out.replace(/-----BEGIN [^-\r\n]{1,60}-----[\s\S]*?(?:-----END [^-\r\n]{1,60}-----|$)/g, REDACTED);
  // scheme://user:password@host, scheme://token@host and scheme://:password@host
  out = out.replace(
    /(?<![A-Za-z0-9+.-])([a-z][a-z0-9+.-]{0,30}:\/\/)(?:[^/\s:@]{1,256}(?::[^/\s@]{1,256})?|:[^/\s@]{1,256})@/gi,
    `$1${REDACTED}@`,
  );
  // A password with an unencoded `/`. `host:8080/@scope`, `[::1]:5173/@vite` and `${port}` are not that.
  out = out.replace(
    /(?<![A-Za-z0-9+.-])([a-z][a-z0-9+.-]{0,30}:\/\/)[^/\s:@?#[\]"'<>]{0,256}:(?!\/\/|\d{1,5}[/?#]|\$?\{)[^\s@?#"'<>]{1,256}@/gi,
    `$1${REDACTED}@`,
  );
  // Webhook URLs carry the secret in the path.
  out = out.replace(/\bhooks\.slack\.com\/(services|workflows|triggers)\/[A-Za-z0-9/_-]{8,512}/g, `hooks.slack.com/$1/${REDACTED}`);
  out = out.replace(/\bdiscord(?:app)?\.com\/api\/webhooks\/\d{5,25}\/[A-Za-z0-9_-]{20,512}/g, `discord.com/api/webhooks/${REDACTED}`);
  // Headers: the whole value, scheme included.
  out = out.replace(
    /\b((?:proxy-)?authorization["']?[ \t]{0,8}[:=][ \t]{0,8}["']?)[^\r\n"']+/gi,
    `$1${REDACTED}`,
  );
  out = out.replace(/\b((?:set-)?cookie[ \t]{0,8}:[ \t]{0,8})[^\r\n]+/gi, `$1${REDACTED}`);
  // Custom credential headers, whole value. An already masked one is left, so JSON keeps its brace.
  out = out.replace(
    /\b(x-(?:[a-z0-9]{1,32}-){0,6}auth["']?[ \t]{0,8}:(?![ \t"']{0,10}\[REDACTED\])[ \t]{0,8}["']?)[^\r\n"'`][^\r\n"']*/gi,
    `$1${REDACTED}`,
  );
  out = out.replace(MYSQL_COMMAND, (command) => command.replace(GLUED_PASSWORD, `$1${REDACTED}`));
  // curl -u user:pass / --user user:pass
  out = out.replace(
    /(\bcurl\b[^\n]{0,300}?\s(?:-u|--user)(?:[ \t]+|=))("[^"\n]*"|'[^'\n]*'|\S+)/g,
    (all, head: string, cred: string) => (cred.includes(":") ? `${head}${REDACTED}` : all),
  );
  // A token under 8 characters needs a digit: "Bearer auth" and "Bearer of bad news" are prose.
  out = out.replace(/\bBearer[ \t]{1,20}([A-Za-z0-9._~+/=-]{4,2048})/gi, (all, cred: string) =>
    cred.length >= 8 || /[0-9]/.test(cred) ? `Bearer ${REDACTED}` : all,
  );
  // `Basic <base64>`: prose like "Basic information" has no digit, symbol or inner capital.
  out = out.replace(/\bBasic[ \t]{1,20}([A-Za-z0-9+/=]{8,2048})/gi, (all, cred: string) =>
    /[0-9+/=]|.[A-Z]/.test(cred) ? `Basic ${REDACTED}` : all,
  );
  // URL query parameters that carry credentials: ?key=…, &access_token=…, &sig=…
  out = out.replace(
    /([?&](?:x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature|sig|signature|key|apikey|[\w-]{0,40}(?:token|secret|password|passwd|api[_-]?key))=)(?!\[REDACTED\])[^&\s#"'<>)\]]{1,2048}/gi,
    `$1${REDACTED}`,
  );
  // Vendor key shapes.
  out = out.replace(/\b(?:sk|rk|pk)-(?:proj-)?[A-Za-z0-9_-]{8,1024}/g, REDACTED);
  out = out.replace(/(?<![A-Za-z0-9])(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,1024}/g, REDACTED);
  out = out.replace(/(?<![A-Za-z0-9])whsec_[A-Za-z0-9]{16,1024}/g, REDACTED);
  out = out.replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTED);
  out = out.replace(/\bgh[pousr]_[A-Za-z0-9]{20,1024}\b/g, REDACTED);
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{20,1024}\b/g, REDACTED);
  out = out.replace(/(?<![A-Za-z0-9])glpat-[A-Za-z0-9_-]{20,1024}/g, REDACTED);
  out = out.replace(/(?<![A-Za-z0-9])npm_[A-Za-z0-9]{30,1024}/g, REDACTED);
  out = out.replace(/(?<![A-Za-z0-9])SG\.[A-Za-z0-9_-]{16,256}\.[A-Za-z0-9_-]{16,256}/g, REDACTED);
  out = out.replace(/(?<![A-Za-z0-9])ya29\.[A-Za-z0-9_-]{20,1024}/g, REDACTED);
  out = out.replace(/\bxox[baprs]-[A-Za-z0-9-]{10,1024}\b/g, REDACTED);
  out = out.replace(/\bAIza[A-Za-z0-9_-]{20,1024}\b/g, REDACTED);
  out = out.replace(/\bhf_[A-Za-z0-9]{20,1024}\b/g, REDACTED);
  // Twilio API key
  out = out.replace(/(?<![A-Za-z0-9])SK[0-9a-fA-F]{32}(?![A-Za-z0-9])/g, REDACTED);
  // Discord bot token: <base64 user id>.<6 chars>.<signature, which holds a digit>
  out = out.replace(
    /(?<![A-Za-z0-9_-])[MNO][A-Za-z0-9_-]{22,27}\.[A-Za-z0-9_-]{6}\.([A-Za-z0-9_-]{27,64})(?![A-Za-z0-9_-])/g,
    (all, signature: string) => (/[0-9]/.test(signature) ? REDACTED : all),
  );
  // Telegram bot token: <8-10 digits>:<~35 chars>
  out = out.replace(/(?<!\d)\d{8,10}:[A-Za-z0-9_-]{30,50}(?![A-Za-z0-9_-])/g, REDACTED);
  // JWT: three base64url segments, header starting with eyJ (the signature may be empty: alg none)
  out = out.replace(
    /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{1,4096}\.[A-Za-z0-9_-]{1,4096}\.[A-Za-z0-9_-]{0,4096}/g,
    REDACTED,
  );
  // AWS secret access key without a label: 40 base64 characters standing alone.
  out = out.replace(/(?<![A-Za-z0-9/+_.-])[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+=_-]|\.[A-Za-z0-9])/g, (run) =>
    looksAwsSecret(run) ? REDACTED : run,
  );
  // Long opaque blobs (64+ hex chars: hashes are 40, keys-as-hex are longer).
  out = out.replace(/(?<![A-Za-z0-9])[0-9a-fA-F]{64,}(?![A-Za-z0-9])/g, REDACTED);
  // name [=:] value where the name looks secret (quoted or bare, with any prefix: `my_password`).
  return redactAssignments(out);
}

export function redactSecrets(text: string): string {
  if (text === "") return "";
  if (hasLoneSurrogate(text)) return redactSecretsTs(text);
  const input = encodeUtf8(text);
  const res = callComputeWasm("karsa_redact_secrets", input, Math.max(4096, input.length * 2 + 256), decodeUtf8);
  return res ?? redactSecretsTs(text);
}

const MAX_DEPTH = 100;

function redactValue(value: unknown, forced: boolean, depth: number): unknown {
  if (depth > MAX_DEPTH) return REDACTED;
  if (typeof value === "string") return forced ? (value === "" ? value : REDACTED) : redactSecrets(value);
  if (typeof value === "number") return forced ? REDACTED : value;
  if (Array.isArray(value)) return value.map((v) => redactValue(v, forced, depth + 1));
  if (typeof value === "object" && value !== null) {
    if (ArrayBuffer.isView(value)) return value;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      // A secret-looking KEY masks everything under it — the JSON tool-args shape
      // (`{password: "hunter2"}`) where the bare value alone carries no recognizable pattern.
      // Base64 picture data is not text: a text rule that matches inside it would corrupt the image.
      const image = k === "data" && (value as { type?: unknown }).type === "image";
      out[k] = image ? v : redactValue(v, forced || looksSecretName(k), depth + 1);
    }
    return out;
  }
  return value;
}

/**
 * Masks secrets in a structured value (tool-call args, message objects) BEFORE it is serialised:
 * every string goes through {@link redactSecrets}, and the value under a secret-named key
 * (`password`, `token`, `api_key`, `authorization`, `cookie`, …) is masked whole. Returns a copy.
 */
export function redactDeep<T>(value: T): T {
  return redactValue(value, false, 0) as T;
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

function toolResponse(
  message: Extract<Message, { role: "tool" }>,
  names: Map<string, string>,
  mask: (text: string) => string,
): string {
  // Mask the text BEFORE it goes into the JSON envelope: once serialised, quotes and newlines are
  // escaped (`\"password\": \"x\"`) and the assignment patterns no longer see the raw shape.
  const body: Record<string, unknown> = {
    tool_call_id: message.toolCallId,
    name: names.get(message.toolCallId) ?? "",
    content: mask(textOf(message.content, "\n")),
  };
  if (message.isError) body.is_error = true;
  return `<tool_response>${JSON.stringify(body)}</tool_response>`;
}

/**
 * ShareGPT view: `system` (when the log recorded it), `human` (context blocks and text, as the
 * model saw them), `gpt` (text plus `<tool_call>` blocks) and `tool` (consecutive results merged,
 * one `<tool_response>` each). Opaque provider blocks such as thinking are dropped. Secrets are
 * masked per piece (text, tool-call args as a structure, tool output) before anything is
 * serialised, never over the finished JSON.
 */
export function toShareGpt(replay: ReplayResult, opts: TrajectoryOptions = {}): ShareGptEntry {
  const redact = opts.redact ?? true;
  const mask = (text: string): string => (redact ? redactSecrets(text) : text);
  const maskArgs = (args: unknown): unknown => (redact ? redactDeep(args) : args);
  const conversations: ShareGptTurn[] = [];
  const names = new Map<string, string>();
  if (typeof replay.header.system === "string" && replay.header.system !== "") {
    conversations.push({ from: "system", value: mask(replay.header.system) });
  }

  let toolBatch: string[] = [];
  const flushTools = (): void => {
    if (toolBatch.length > 0) conversations.push({ from: "tool", value: toolBatch.join("\n") });
    toolBatch = [];
  };

  for (const m of replay.messages) {
    if (m.role === "tool") {
      toolBatch.push(toolResponse(m, names, mask));
      continue;
    }
    flushTools();
    if (m.role === "user") {
      conversations.push({ from: "human", value: mask(textOf(m.content, "\n\n")) });
      continue;
    }
    const parts: string[] = [];
    const text = textOf(m.content, "");
    if (text !== "") parts.push(mask(text));
    for (const c of m.content) {
      if (c.type !== "tool_call") continue;
      names.set(c.id, c.name);
      parts.push(`<tool_call>${JSON.stringify({ name: c.name, arguments: maskArgs(c.args) })}</tool_call>`);
    }
    conversations.push({ from: "gpt", value: parts.join("\n") });
  }
  flushTools();

  return {
    conversations,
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
