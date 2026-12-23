// The spend ledger (`<home>/spend/<YYYY-MM>.jsonl`, one line per finished prompt, no prompt text and
// no paths) and the daily / monthly cost caps checked against it. Months and days are local time.

import { appendFile, mkdir, readFile, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { spendDir, spendLogPath } from "../../config";
import type { Agent } from "../../core";
import type { Usage } from "../../llm";
import { errnoCode, errorMessage } from "../../shared/errors";

export type SpendSurface = "chat" | "run" | "web" | "telegram" | "acp";

export interface SpendEntry {
  /** Time the prompt finished, in ms. */
  t: number;
  surface: SpendSurface;
  session: string;
  model: string;
  /** The configured provider a prompt ran on, where a session has several. */
  provider?: string;
  usage: Usage;
  /** `null` when the price of any call is unknown. */
  cost: number | null;
  /** With `cost: null`: the part that could be priced. */
  partial?: number;
  kind: "prompt" | "review";
}

export interface SpendCaps {
  day?: number | undefined;
  month?: number | undefined;
}

/** The money of one entry that can be counted. */
export function knownCost(entry: SpendEntry): number {
  return entry.cost ?? entry.partial ?? 0;
}

export async function appendSpend(home: string, entry: SpendEntry): Promise<void> {
  await mkdir(spendDir(home), { recursive: true, mode: 0o700 });
  // The leading newline keeps a line cut off by a crash from swallowing this one.
  await appendFile(spendLogPath(home, entry.t), `\n${JSON.stringify(entry)}\n`, { mode: 0o600 });
}

function parseEntry(line: string): SpendEntry | undefined {
  let v: Partial<SpendEntry>;
  try {
    v = JSON.parse(line) as Partial<SpendEntry>;
  } catch {
    return undefined;
  }
  const u = v?.usage;
  const numbers = u ? [v.t, u.input, u.output, u.cacheRead, u.cacheWrite] : [undefined];
  if (!numbers.every((n) => Number.isFinite(n))) return undefined;
  if (typeof v.model !== "string" || typeof v.surface !== "string") return undefined;
  if (v.cost !== null && !Number.isFinite(v.cost)) return undefined;
  return v as SpendEntry;
}

/** The entries from `sinceMs` on; only the month files that can hold them are read. */
export async function readSpend(home: string, sinceMs: number): Promise<SpendEntry[]> {
  const first = basename(spendLogPath(home, sinceMs));
  let names: string[];
  try {
    names = await readdir(spendDir(home));
  } catch (e) {
    if (errnoCode(e) === "ENOENT") return [];
    throw e;
  }
  const out: SpendEntry[] = [];
  for (const name of names.filter((n) => n.endsWith(".jsonl") && n >= first).sort()) {
    const text = await readFile(join(spendDir(home), name), "utf8");
    for (const line of text.split("\n")) {
      const entry = line === "" ? undefined : parseEntry(line);
      if (entry && entry.t >= sinceMs) out.push(entry);
    }
  }
  return out;
}

function money(n: number): string {
  return `$${n.toFixed(4).replace(/0{1,2}$/, "")}`;
}

/** Says why no more may be spent, given what was spent since the ledger was read; `undefined` while under the caps. */
export type CapCheck = (spentSince: number) => string | undefined;

export interface SpendMeter {
  /** Reads the ledger and returns the check for a prompt that starts now; `undefined` without a cap. */
  load(model: string): Promise<CapCheck | undefined>;
  /**
   * Records what this agent spends from here on, one line each time a prompt ends. `pending` is the
   * cost not yet in the ledger; `flush` writes it (for spend outside a prompt, like `/compact`).
   */
  follow(agent: Agent, kind: SpendEntry["kind"]): { pending(): number; flush(): Promise<void> };
  /** Writes a model call made outside any agent. */
  record(call: SpentCall, kind: SpendEntry["kind"]): Promise<void>;
}

/** `cost` is `undefined` when the price is unknown; `partial` is then the part that could be priced. */
export interface SpentCall {
  model: string;
  provider?: string;
  usage: Usage;
  cost: number | undefined;
  partial?: number;
}

export interface SpendMeterOptions {
  home: string;
  surface: SpendSurface;
  sessionId: string;
  caps: SpendCaps;
  now: () => number;
  priced: (model: string) => boolean;
  /** Which configured provider the followed agent is on, where there are several. */
  provider?: () => string | undefined;
  onWarning: (message: string) => void;
}

export function createSpendMeter(opts: SpendMeterOptions): SpendMeter {
  const { home, caps, onWarning } = opts;
  const unpriced = new Set<string>();
  let writeFailed = false;

  const record: SpendMeter["record"] = async ({ model, provider, usage, cost, partial }, kind) => {
    try {
      await appendSpend(home, {
        t: opts.now(),
        surface: opts.surface,
        session: opts.sessionId,
        model,
        ...(provider !== undefined ? { provider } : {}),
        usage,
        cost: cost ?? null,
        ...(partial !== undefined && partial > 0 ? { partial } : {}),
        kind,
      });
    } catch (e) {
      if (!writeFailed) onWarning(`the spend ledger cannot be written: ${errorMessage(e)}`);
      writeFailed = true;
    }
  };

  return {
    record,
    async load(model) {
      if (caps.day === undefined && caps.month === undefined) return undefined;
      if (!opts.priced(model) && !unpriced.has(model)) {
        unpriced.add(model);
        onWarning(
          `The price of model "${model}" is unknown, so the spend cap cannot count it. Add [pricing."${model}"] to the config.`,
        );
      }
      const now = new Date(opts.now());
      const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
      const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
      let entries: SpendEntry[];
      try {
        entries = await readSpend(home, monthStart);
      } catch (e) {
        const message = `Refused: the spend ledger cannot be read (${errorMessage(e)}), so the spend cap cannot be checked.`;
        return () => message;
      }
      let day = 0;
      let month = 0;
      for (const entry of entries) {
        month += knownCost(entry);
        if (entry.t >= dayStart) day += knownCost(entry);
      }
      const windows = [
        { cap: caps.day, used: day, label: "Daily", key: "limits.max_cost_usd_per_day", until: "tomorrow" },
        { cap: caps.month, used: month, label: "Monthly", key: "limits.max_cost_usd_per_month", until: "next month" },
      ];
      return (spentSince) => {
        for (const w of windows) {
          if (w.cap === undefined || w.used + spentSince < w.cap) continue;
          return `${w.label} spend cap reached: ${money(w.used + spentSince)} used of ${money(w.cap)} (${w.key} in the config). Raise it or wait until ${w.until}.`;
        }
        return undefined;
      };
    },
    follow(agent, kind) {
      const totals = () => ({ usage: agent.usage, known: agent.knownCost, unknown: agent.unpricedCalls });
      let base = totals();
      const flush = async (): Promise<void> => {
        const from = base;
        const to = totals();
        base = to;
        const usage: Usage = {
          input: to.usage.input - from.usage.input,
          output: to.usage.output - from.usage.output,
          cacheRead: to.usage.cacheRead - from.usage.cacheRead,
          cacheWrite: to.usage.cacheWrite - from.usage.cacheWrite,
        };
        const cost = to.known - from.known;
        const unknown = to.unknown > from.unknown;
        if (!unknown && cost === 0 && Object.values(usage).every((n) => n === 0)) return;
        const provider = opts.provider?.();
        await record(
          {
            model: agent.model,
            ...(provider !== undefined ? { provider } : {}),
            usage,
            cost: unknown ? undefined : cost,
            ...(unknown ? { partial: cost } : {}),
          },
          kind,
        );
      };
      agent.subscribe((event) => (event.type === "agent_end" ? flush() : undefined));
      return { pending: () => agent.knownCost - base.known, flush };
    },
  };
}
