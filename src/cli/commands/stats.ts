// `karsa stats`: tokens and cost of past prompts, read from the spend ledger only.

import { homedir } from "node:os";
import { parseArgs } from "node:util";
import { resolveHome } from "../../config/paths";
import { stripTerminalControls } from "../../shared/terminal-text";
import { CliError, type CliDeps } from "../deps";
import { knownCost, readSpend, type SpendEntry } from "../store/spend";

export const STATS_HELP = `Usage: karsa stats [--days <n>]

Tokens and cost of past prompts: totals, then per day, per model and per surface.
"in" counts every input token, "cache" is the share of them read from the cache.
Background reviews are counted in tokens and cost, not as prompts.

Options:
      --days <n>   How many days back, today included (default 30)
  -h, --help       Show this help

Exit code: 0, or 2 for wrong usage.
`;

const DEFAULT_DAYS = 30;
const MAX_DAYS = 36_500;
const NAME_WIDTH = 24;

interface Sum {
  prompts: number;
  reviews: number;
  input: number;
  output: number;
  cacheRead: number;
  cost: number;
  unknown: number;
}

function sum(entries: readonly SpendEntry[]): Sum {
  const s: Sum = { prompts: 0, reviews: 0, input: 0, output: 0, cacheRead: 0, cost: 0, unknown: 0 };
  for (const e of entries) {
    if (e.kind === "review") s.reviews++;
    else s.prompts++;
    s.input += e.usage.input + e.usage.cacheRead + e.usage.cacheWrite;
    s.output += e.usage.output;
    s.cacheRead += e.usage.cacheRead;
    s.cost += knownCost(e);
    if (e.cost === null) s.unknown++;
  }
  return s;
}

function count(n: number): string {
  if (n < 10_000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

function row(name: string, cells: readonly string[]): string {
  const [prompts = "", input = "", output = "", cache = "", cost = "", unknown = ""] = cells;
  const label = name.length > NAME_WIDTH ? `${name.slice(0, NAME_WIDTH - 1)}…` : name;
  return `${label.padEnd(NAME_WIDTH)} ${prompts.padStart(7)} ${input.padStart(8)} ${output.padStart(8)} ${cache.padStart(5)} ${cost.padStart(12)} ${unknown.padStart(8)}`.trimEnd();
}

function cells(s: Sum): string[] {
  const cache = s.input === 0 ? "-" : `${Math.round((s.cacheRead / s.input) * 100)}%`;
  // A cost nobody knows is never shown as $0.
  const cost = s.unknown > 0 && s.cost === 0 ? "unknown" : `$${s.cost.toFixed(4)}`;
  return [String(s.prompts), count(s.input), count(s.output), cache, cost, s.unknown > 0 ? String(s.unknown) : "-"];
}

function table(title: string, entries: readonly SpendEntry[], keyOf: (e: SpendEntry) => string): string[] {
  const groups = new Map<string, SpendEntry[]>();
  for (const e of entries) {
    const key = stripTerminalControls(keyOf(e));
    const group = groups.get(key);
    if (group) group.push(e);
    else groups.set(key, [e]);
  }
  const rows = [...groups.keys()].sort().map((k) => row(k, cells(sum(groups.get(k)!))));
  return ["", row(title, ["prompts", "in", "out", "cache", "cost", "no price"]), ...rows];
}

function localDay(ms: number): string {
  const d = new Date(ms);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

export async function statsCommand(args: string[], deps: CliDeps): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { days: { type: "string" }, help: { type: "boolean", short: "h" } },
    allowPositionals: false,
    strict: true,
  });
  if (values.help) {
    deps.stdout.write(STATS_HELP);
    return 0;
  }
  const raw = values.days ?? String(DEFAULT_DAYS);
  const days = Number(raw);
  if (!/^\d+$/.test(raw) || days < 1 || days > MAX_DAYS) {
    throw new CliError(`--days must be a whole number from 1 to ${MAX_DAYS} (got "${raw}").`, 2);
  }
  const now = new Date(deps.now());
  const since = new Date(now.getFullYear(), now.getMonth(), now.getDate() - days + 1).getTime();
  const entries = await readSpend(resolveHome(deps.env, deps.homedir ?? homedir()), since);
  const period = days === 1 ? "today" : `the last ${days} days`;
  if (entries.length === 0) {
    deps.stdout.write(`No prompts recorded ${days === 1 ? period : `in ${period}`}.\n`);
    return 0;
  }
  const total = sum(entries);
  const lines = [
    `Karsa spend, ${period} (since ${localDay(since)})`,
    ...table("", entries, () => "total"),
    ...table("day", entries, (e) => localDay(e.t)),
    ...table("model", entries, (e) => e.model),
    ...table("surface", entries, (e) => e.surface),
  ];
  if (total.reviews > 0) {
    const reviews = sum(entries.filter((e) => e.kind === "review"));
    lines.push("", `Background reviews: ${total.reviews}, $${reviews.cost.toFixed(4)} (included above).`);
  }
  if (total.unknown > 0) {
    lines.push("", `${total.unknown} without a known price: not (fully) in the cost. Add [pricing."<model>"].`);
  }
  deps.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}
