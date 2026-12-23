// Reads and validates `config.toml`. The config stores the NAME of the environment variable that
// holds the API key, never the key itself.

import { readFile } from "node:fs/promises";
import { parse } from "smol-toml";
import type { Config, ParseOptions } from "./schema";
import { ConfigError, ConfigNotFoundError, type Table, rejectUnknown } from "./toml";
import { parseLlm, parseReview, parseCompaction, parseSubagent } from "./parse-llm";
import {
  parseLimits,
  parseBash,
  parseInstructions,
  parseNotify,
  parseMemory,
  parsePermissions,
  parsePricing,
  parseSkills,
  parseMode,
  parseModes,
  parseModels,
  parseUi,
  parseTelegram,
  parseVerify,
  parseStopGate,
  parseSecurity,
  parseDebug,
  parseSearch,
  parseSessions,
  parseCheckpoints,
  parseSandbox,
  parseWeb,
  parseEdit,
  parseHooks,
  parseSchedule,
  parseEngine,
} from "./parse-sections";
import { parseMcp } from "./parse-mcp";

/** Parses and validates config text; applies defaults. Throws `ConfigError` naming the offending key. */
export function parseConfig(text: string, options: ParseOptions): Config {
  let root: Table;
  try {
    root = parse(text) as Table;
  } catch (e) {
    throw new ConfigError(`Config is not valid TOML: ${e instanceof Error ? (e.message.split("\n")[0] ?? "") : String(e)}`);
  }
  rejectUnknown(root, "(top level)", [
    "llm",
    "limits",
    "bash",
    "memory",
    "permissions",
    "pricing",
    "skills",
    "review",
    "compaction",
    "mode",
    "modes",
    "models",
    "ui",
    "subagent",
    "telegram",
    "verify",
    "mcp",
    "instructions",
    "notify",
    "stop_gate",
    "security",
    "debug",
    "search",
    "sessions",
    "checkpoints",
    "sandbox",
    "web",
    "edit",
    "hooks",
    "schedule",
    "engine",
  ]);
  const notify = parseNotify(root);
  const compaction = parseCompaction(root);
  const modes = parseModes(root);
  const mode = parseMode(root, Object.keys(modes ?? {}));
  const models = parseModels(root);
  const ui = parseUi(root);
  const subagent = parseSubagent(root);
  const telegram = parseTelegram(root);
  const verify = parseVerify(root);
  const mcp = parseMcp(root);
  const stopGate = parseStopGate(root);
  const security = parseSecurity(root);
  const debug = parseDebug(root);
  const search = parseSearch(root);
  const sessions = parseSessions(root);
  const checkpoints = parseCheckpoints(root);
  const sandbox = parseSandbox(root);
  const web = parseWeb(root);
  const edit = parseEdit(root);
  const hooks = parseHooks(root);
  const schedule = parseSchedule(root);
  const engine = parseEngine(root);
  const llm = parseLlm(root);
  return {
    llm,
    limits: parseLimits(root),
    bash: parseBash(root),
    instructions: parseInstructions(root),
    memory: parseMemory(root, options),
    permissions: parsePermissions(root),
    pricing: parsePricing(root),
    skills: parseSkills(root),
    review: parseReview(root, llm),
    ...(compaction ? { compaction } : {}),
    ...(mode ? { mode } : {}),
    ...(modes ? { modes } : {}),
    ...(models ? { models } : {}),
    ...(ui ? { ui } : {}),
    ...(subagent ? { subagent } : {}),
    ...(telegram ? { telegram } : {}),
    ...(verify ? { verify } : {}),
    ...(mcp ? { mcp } : {}),
    ...(notify ? { notify } : {}),
    ...(stopGate ? { stopGate } : {}),
    ...(security ? { security } : {}),
    ...(debug ? { debug } : {}),
    ...(search ? { search } : {}),
    ...(sessions ? { sessions } : {}),
    ...(checkpoints ? { checkpoints } : {}),
    ...(sandbox ? { sandbox } : {}),
    ...(web ? { web } : {}),
    ...(edit ? { edit } : {}),
    ...(hooks ? { hooks } : {}),
    ...(schedule ? { schedule } : {}),
    ...(engine ? { engine } : {}),
  };
}

/** Reads and validates the file. A missing file throws `ConfigNotFoundError`. */
export async function loadConfig(path: string, options: ParseOptions): Promise<Config> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new ConfigNotFoundError(path);
    throw new ConfigError(`Cannot read ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
  try {
    return parseConfig(text, options);
  } catch (e) {
    if (e instanceof ConfigError) throw new ConfigError(`${path}: ${e.message}`, e.key);
    throw e;
  }
}
