// One shared secret-redaction registry (F1-11): masks exact registered secret values (plus
// URL-encoded and JSON-escaped forms) and optionally well-known patterns from `redactSecrets`.
// Headless: values are injected by the caller (`cli`), never read from the environment here.

import { isSecretEnvName } from "./secret-env";
import { redactSecrets } from "./trajectory";

export interface SecretRedactor {
  register(name: string, value: string): void;
  redact(text: string): string;
  /** Redacts registered exact values only (safe for file reads so `edit` still matches). */
  redactValuesOnly(text: string): string;
  /** Whether the text contains a newly introduced `[REDACTED:` marker not present in `original`. */
  hasNewPlaceholder(original: string, next: string): boolean;
  /**
   * For streamed text, already redacted: how many characters at its end may be the start of a secret that
   * is not complete yet (with patterns on, the whole unfinished line). Show the rest.
   */
  heldBack(text: string): number;
  readonly count: number;
}

const MIN_SECRET_LENGTH = 8;
/** A longer line is shown although a pattern might still match it. */
const MAX_HELD_LINE = 8192;

/** How many placeholders (`[REDACTED]`, `[REDACTED:NAME]`) `text` holds. A file write must not add one. */
export function countRedactedPlaceholders(text: string): number {
  return text.match(/\[REDACTED(?::[A-Za-z0-9_.-]+)?\]/g)?.length ?? 0;
}

function escapeVariants(value: string): string[] {
  const out = new Set<string>([value]);
  try {
    const urlEncoded = encodeURIComponent(value);
    if (urlEncoded !== value) out.add(urlEncoded);
  } catch {
    // ignore invalid surrogate sequences
  }
  const jsonEscaped = JSON.stringify(value).slice(1, -1);
  if (jsonEscaped !== value) out.add(jsonEscaped);
  return [...out];
}

export function createSecretRedactor(opts: { patterns?: boolean } = {}): SecretRedactor {
  const entries = new Map<string, string[]>(); // name -> variants

  const register = (name: string, value: string): void => {
    if (!name || typeof value !== "string" || value.length < MIN_SECRET_LENGTH) return;
    entries.set(name, escapeVariants(value));
  };

  const redactValuesOnly = (text: string): string => {
    if (entries.size === 0 || text === "") return text;
    let out = text;
    // Replace longest variants first so a shorter prefix never shadows a full key.
    const pairs: { name: string; variant: string }[] = [];
    for (const [name, variants] of entries) {
      for (const variant of variants) pairs.push({ name, variant });
    }
    pairs.sort((a, b) => b.variant.length - a.variant.length);
    for (const { name, variant } of pairs) {
      if (out.includes(variant)) {
        out = out.split(variant).join(`[REDACTED:${name}]`);
      }
    }
    return out;
  };

  const redact = (text: string): string => {
    let out = redactValuesOnly(text);
    if (opts.patterns) out = redactSecrets(out);
    return out;
  };

  const hasNewPlaceholder = (original: string, next: string): boolean =>
    countRedactedPlaceholders(next) > countRedactedPlaceholders(original);

  const heldBack = (text: string): number => {
    const line = opts.patterns ? text.length - text.lastIndexOf("\n") - 1 : 0;
    let held = line > MAX_HELD_LINE ? 0 : line;
    for (const variants of entries.values()) {
      for (const variant of variants) {
        for (let n = Math.min(variant.length - 1, text.length); n > held; n--) {
          if (text.endsWith(variant.slice(0, n))) held = n;
        }
      }
    }
    return held;
  };

  return {
    register,
    redact,
    redactValuesOnly,
    hasNewPlaceholder,
    heldBack,
    get count() {
      return entries.size;
    },
  };
}

export { isSecretEnvName, redactSecrets };
