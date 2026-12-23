// `karsa trajectory export`: a view of a session log as training/archive data. Never writes the log.

import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { resolveHome, subagentsDir } from "../../config";
import { replaySession, toMessagesDocument, toShareGpt, type ReplayResult } from "../../core";
import { CliError, errorMessage, type CliDeps } from "../deps";
import { readStoredSession, resolveSessionRef } from "../store/session-store";

export const TRAJECTORY_HELP = `Usage: karsa trajectory export <session> [options]

Writes one session as a trajectory: a view over its log. The log itself is never changed.
Its sub-agent transcripts come with it: one more sharegpt line each, or "subagents" in messages.

<session> is a session id or "last" (looked up in this folder's sessions), or the path of a
session.jsonl (or of a session folder).

Options:
      --format <f>    sharegpt (default): one JSON line with from/value turns, tool calls as
                      <tool_call> and results as <tool_response>
                      messages: one JSON document with the replayed messages
      --out <file>    Write to this file instead of stdout
      --no-redact     Do not mask secrets (API keys, tokens, passwords) in the export
  -h, --help          Show this help

Secrets are masked by default; tool output and file contents are otherwise copied as they are
in the log, so still read the result before you share it.
`;

const FORMATS = ["sharegpt", "messages"] as const;

/** The stored transcripts of a session's sub-agents, in name order. */
async function readChildren(dir: string, warn: (message: string) => void): Promise<{ id: string; replay: ReplayResult }[]> {
  const folder = subagentsDir(dir);
  let names: string[];
  try {
    names = (await readdir(folder)).filter((n) => n.endsWith(".jsonl")).sort();
  } catch {
    return []; // the session had none
  }
  const out: { id: string; replay: ReplayResult }[] = [];
  for (const name of names) {
    const parsed = replaySession(await readFile(join(folder, name), "utf8"), { tolerant: true });
    if (parsed.ok) out.push({ id: name.slice(0, -".jsonl".length), replay: parsed.replay });
    else warn(`sub-agent transcript ${name} was left out: ${parsed.error}`);
  }
  return out;
}

export async function trajectoryCommand(args: string[], deps: CliDeps): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === undefined || sub === "-h" || sub === "--help" || sub === "help") {
    if (sub === undefined) throw new CliError("karsa trajectory needs a subcommand: export. See `karsa trajectory --help`.", 2);
    deps.stdout.write(TRAJECTORY_HELP);
    return 0;
  }
  if (sub !== "export") {
    throw new CliError(`unknown subcommand "${sub}" for karsa trajectory. Use: export.`, 2);
  }
  const { values, positionals } = parseArgs({
    args: rest,
    options: {
      format: { type: "string" },
      out: { type: "string" },
      "no-redact": { type: "boolean" },
      redact: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
    strict: true,
  });
  if (values.help) {
    deps.stdout.write(TRAJECTORY_HELP);
    return 0;
  }
  const ref = positionals[0];
  if (ref === undefined || positionals.length > 1) {
    throw new CliError("karsa trajectory export needs exactly one session: an id, \"last\", or a path. See `karsa trajectory --help`.", 2);
  }
  const format = values.format ?? "sharegpt";
  if (!(FORMATS as readonly string[]).includes(format)) {
    throw new CliError(`unknown format "${format}". Use one of: ${FORMATS.join(", ")}.`, 2);
  }

  const home = resolveHome(deps.env, deps.homedir ?? homedir());
  const { dir, logPath } = await resolveSessionRef(home, deps.cwd, ref);
  const stored = await readStoredSession(dir, logPath);
  if (stored.tornTail) deps.stderr.write("warning: the last line of the log was cut off and was left out.\n");

  const trajOpts = { redact: values["no-redact"] === true ? false : true };
  const children = await readChildren(dir, (m) => deps.stderr.write(`warning: ${m}\n`));
  const subagents = children.map((c) => ({ ...toMessagesDocument(c.replay, trajOpts), id: c.id }));
  const text =
    format === "messages"
      ? `${JSON.stringify({ ...toMessagesDocument(stored.replay, trajOpts), ...(subagents.length > 0 ? { subagents } : {}) }, null, 2)}\n`
      : [stored.replay, ...children.map((c) => c.replay)].map((r) => `${JSON.stringify(toShareGpt(r, trajOpts))}\n`).join("");

  if (values.out === undefined) {
    deps.stdout.write(text);
    return 0;
  }
  const target = isAbsolute(values.out) ? values.out : resolve(deps.cwd, values.out);
  try {
    await mkdir(dirname(target), { recursive: true });
    // An export can still hold sensitive text, so it is owner-only (POSIX). `mode` applies to a
    // new file only, hence the chmod for one that already existed with looser permissions.
    await writeFile(target, text, { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") await chmod(target, 0o600);
  } catch (e) {
    throw new CliError(`Cannot write ${target}: ${errorMessage(e)}`);
  }
  deps.stderr.write(`Wrote ${target}\n`);
  return 0;
}
