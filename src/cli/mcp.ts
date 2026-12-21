// `karsa mcp`: list, add, remove, enable, or disable MCP servers in `<KARSA_HOME>/config.toml`.
// Project MCP servers live in `<cwd>/.agents/mcp.toml` (loaded only when the folder is trusted).

import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import {
  isEnvVarName,
  MAX_TIMEOUT_S,
  parseMcpFile,
  projectMcpPath,
  writeConfig,
  type Config,
  type McpServerConfig,
  type McpTransport,
} from "../config";
import { CliError, errorMessage, type CliDeps } from "./deps";
import { loadCliConfig } from "./session";
import { resolveFolderTrust } from "./session-toolset";

export const MCP_HELP = `Usage: karsa mcp [subcommand] [options]

Manages MCP servers configured in ~/.karsa/config.toml (and inspects trusted project
.agents/mcp.toml servers). New or changed servers connect on the next session.

Subcommands:
  list                                    List configured MCP servers (default)
  add <name> -- <command> [args...]       Add a stdio MCP server
  add <name> --url <url>                  Add a remote http/sse MCP server
  remove <name>                           Remove a user MCP server
  enable <name>                           Enable a user MCP server
  disable <name>                          Disable a user MCP server

Options for add:
      --url <http(s)://...>               Remote server URL (instead of -- <command>)
      --transport <http|sse>              Remote transport (default: http)
      --env <KEY=VALUE>                   Environment variable for stdio server (repeatable)
      --timeout <seconds>                 Request timeout in seconds (> 0, <= ${MAX_TIMEOUT_S})
  -h, --help                              Show this help
`;

const SERVER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const BANNED_SERVER_NAMES = new Set(["__proto__", "constructor", "prototype"]);

export function validateMcpServerName(name: string): void {
  if (!SERVER_NAME_RE.test(name) || BANNED_SERVER_NAMES.has(name)) {
    throw new CliError(
      `Invalid MCP server name "${name}". Use letters, digits, "_" or "-", starting with a letter or digit (max 64 chars).`,
      2,
    );
  }
}

export function validateMcpUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new CliError(`Invalid URL "${raw}". Expected an http:// or https:// URL.`, 2);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new CliError(`Invalid URL "${raw}". Only http:// and https:// URLs are supported.`, 2);
  }
  return raw;
}

export function parseEnvEntries(entries: readonly string[] | undefined): Record<string, string> | undefined {
  if (!entries || entries.length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const item of entries) {
    const eq = item.indexOf("=");
    if (eq <= 0) throw new CliError(`Invalid --env entry "${item}". Expected KEY=VALUE.`, 2);
    const key = item.slice(0, eq);
    const val = item.slice(eq + 1);
    if (!isEnvVarName(key)) throw new CliError(`Invalid environment variable name "${key}".`, 2);
    out[key] = val;
  }
  return out;
}

export function describeMcpServer(s: McpServerConfig): string {
  if (s.url !== undefined) return `${s.transport ?? "http"} ${s.url}`;
  const args = s.args && s.args.length > 0 ? ` ${s.args.join(" ")}` : "";
  return `stdio ${s.command ?? ""}${args}`;
}

export interface ListedMcpEntry {
  name: string;
  scope: "user" | "project";
  enabled: boolean;
  config: McpServerConfig;
}

export async function collectMcpEntries(opts: {
  config: Pick<Config, "mcp">;
  cwd: string;
  trusted: boolean;
}): Promise<{ entries: ListedMcpEntry[]; projectWarning?: string; userDisabled: boolean }> {
  const entries: ListedMcpEntry[] = [];
  const taken = new Set<string>();
  const userDisabled = opts.config.mcp?.enabled === false;
  for (const [name, config] of Object.entries(opts.config.mcp?.servers ?? {})) {
    entries.push({ name, scope: "user", enabled: !userDisabled && config.enabled !== false, config });
    taken.add(name);
  }
  const projectFile = projectMcpPath(opts.cwd);
  let projectWarning: string | undefined;
  let raw: string | undefined;
  try {
    raw = await readFile(projectFile, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      projectWarning = `could not read ${projectFile}: ${errorMessage(e)}`;
    }
  }
  if (raw !== undefined) {
    if (!opts.trusted) {
      projectWarning = `Project MCP servers in ${projectFile} are not loaded because this folder is not trusted.`;
    } else {
      try {
        const parsed = parseMcpFile(raw);
        for (const [name, config] of Object.entries(parsed.servers)) {
          if (taken.has(name)) continue;
          entries.push({ name, scope: "project", enabled: parsed.enabled && config.enabled !== false, config });
        }
      } catch (e) {
        projectWarning = `Invalid ${projectFile}: ${errorMessage(e)}`;
      }
    }
  }
  return { entries, userDisabled, ...(projectWarning !== undefined ? { projectWarning } : {}) };
}

export function formatMcpEntries(
  info: { entries: ListedMcpEntry[]; projectWarning?: string; userDisabled: boolean },
  loadedTools?: readonly string[],
): string {
  const lines: string[] = [];
  if (info.userDisabled) lines.push("Note: [mcp] enabled = false in config.toml (user servers are paused).");
  if (info.entries.length === 0) {
    lines.push("No MCP servers configured.");
    lines.push("Add one with: karsa mcp add <name> -- <command> [args...]  or  karsa mcp add <name> --url <url>");
  } else {
    for (const e of info.entries) {
      const state = e.enabled ? "enabled" : "disabled";
      lines.push(`  ${e.name}  [${e.scope}, ${state}]  ${describeMcpServer(e.config)}`);
    }
  }
  if (loadedTools !== undefined) {
    lines.push(
      loadedTools.length > 0
        ? `Active MCP tools (${loadedTools.length}): ${loadedTools.join(", ")}`
        : "Active MCP tools: none in this session.",
    );
  }
  if (info.projectWarning) lines.push(`warning: ${info.projectWarning}`);
  return lines.join("\n");
}

export async function upsertMcpServer(path: string, config: Config, name: string, server: McpServerConfig): Promise<Config> {
  validateMcpServerName(name);
  const existing = config.mcp ?? { enabled: true, servers: {} };
  const next: Config = {
    ...config,
    mcp: {
      enabled: existing.enabled,
      servers: { ...existing.servers, [name]: server },
    },
  };
  await writeConfig(path, next);
  return next;
}

export async function removeMcpServer(path: string, config: Config, name: string): Promise<{ next: Config; removed: boolean }> {
  const existing = config.mcp;
  if (!existing || !Object.hasOwn(existing.servers, name)) return { next: config, removed: false };
  const servers = { ...existing.servers };
  delete servers[name];
  const next: Config = { ...config, mcp: { enabled: existing.enabled, servers } };
  await writeConfig(path, next);
  return { next, removed: true };
}

export async function setMcpServerEnabled(
  path: string,
  config: Config,
  name: string,
  enabled: boolean,
): Promise<{ next: Config; found: boolean }> {
  const existing = config.mcp;
  if (!existing || !Object.hasOwn(existing.servers, name)) return { next: config, found: false };
  const current = existing.servers[name]!;
  const next: Config = {
    ...config,
    mcp: {
      enabled: existing.enabled,
      servers: { ...existing.servers, [name]: { ...current, enabled } },
    },
  };
  await writeConfig(path, next);
  return { next, found: true };
}

function parseTimeout(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || n > MAX_TIMEOUT_S) {
    throw new CliError(`--timeout must be a number between 0 and ${MAX_TIMEOUT_S} (got "${raw}").`, 2);
  }
  return n;
}

export function buildMcpAddSpec(opts: {
  name: string;
  url?: string;
  transport?: string;
  commandArgs?: readonly string[];
  env?: readonly string[];
  timeoutS?: number;
}): McpServerConfig {
  validateMcpServerName(opts.name);
  const hasUrl = opts.url !== undefined;
  const cmdArgs = opts.commandArgs ?? [];
  if (hasUrl && cmdArgs.length > 0) {
    throw new CliError("Provide either --url <url> or -- <command> [args...], not both.", 2);
  }
  if (!hasUrl && cmdArgs.length === 0) {
    throw new CliError("Provide either --url <url> or -- <command> [args...].", 2);
  }
  if (hasUrl) {
    const url = validateMcpUrl(opts.url!);
    let transport: McpTransport = "http";
    if (opts.transport !== undefined) {
      if (opts.transport !== "http" && opts.transport !== "sse") {
        throw new CliError(`--transport with --url must be "http" or "sse" (got "${opts.transport}").`, 2);
      }
      transport = opts.transport;
    }
    return { url, transport, enabled: true, ...(opts.timeoutS !== undefined ? { timeoutS: opts.timeoutS } : {}) };
  }
  const [command, ...args] = cmdArgs;
  if (!command || command.trim() === "") throw new CliError("Command must not be empty.", 2);
  const env = parseEnvEntries(opts.env);
  return {
    command,
    ...(args.length > 0 ? { args } : {}),
    ...(env ? { env } : {}),
    enabled: true,
    ...(opts.timeoutS !== undefined ? { timeoutS: opts.timeoutS } : {}),
  };
}

export async function mcpCommand(args: string[], deps: CliDeps): Promise<number> {
  if (args.length === 1 && (args[0] === "-h" || args[0] === "--help")) {
    deps.stdout.write(MCP_HELP);
    return 0;
  }
  const sub = args[0] ?? "list";
  const rest = args.slice(1);
  const out = (s: string) => void deps.stdout.write(`${s}\n`);
  const loaded = await loadCliConfig(deps);

  if (sub === "list") {
    const { values } = parseArgs({ args: rest, options: { help: { type: "boolean", short: "h" } }, allowPositionals: false, strict: true });
    if (values.help) {
      deps.stdout.write(MCP_HELP);
      return 0;
    }
    const trust = resolveFolderTrust({ cwd: deps.cwd, home: loaded.home, deps, onWarning: () => {} });
    const info = await collectMcpEntries({ config: loaded.config, cwd: deps.cwd, trusted: trust.trusted });
    out(formatMcpEntries(info));
    return 0;
  }

  if (sub === "add") {
    // Split on literal "--" so flags belonging to the MCP server command pass through untouched.
    const sep = rest.indexOf("--");
    const head = sep >= 0 ? rest.slice(0, sep) : rest;
    const cmdArgs = sep >= 0 ? rest.slice(sep + 1) : [];
    const { values, positionals } = parseArgs({
      args: head,
      options: {
        url: { type: "string" },
        transport: { type: "string" },
        env: { type: "string", multiple: true },
        timeout: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: true,
      strict: true,
    });
    if (values.help) {
      deps.stdout.write(MCP_HELP);
      return 0;
    }
    const name = positionals[0];
    if (!name || positionals.length !== 1) {
      throw new CliError("Usage: karsa mcp add <name> (-- <command> [args...] | --url <url>)", 2);
    }
    const server = buildMcpAddSpec({
      name,
      ...(values.url !== undefined ? { url: values.url } : {}),
      ...(values.transport !== undefined ? { transport: values.transport } : {}),
      commandArgs: cmdArgs,
      ...(values.env !== undefined ? { env: values.env } : {}),
      ...(values.timeout !== undefined ? { timeoutS: parseTimeout(values.timeout) } : {}),
    });
    await upsertMcpServer(loaded.path, loaded.config, name, server);
    out(`Added MCP server "${name}" (${describeMcpServer(server)}) to ${loaded.path}.`);
    out("It will connect on the next session (or after /resume).");
    return 0;
  }

  if (sub === "remove") {
    const { positionals } = parseArgs({ args: rest, options: {}, allowPositionals: true, strict: true });
    const name = positionals[0];
    if (!name || positionals.length !== 1) throw new CliError("Usage: karsa mcp remove <name>", 2);
    const res = await removeMcpServer(loaded.path, loaded.config, name);
    if (!res.removed) throw new CliError(`MCP server "${name}" not found in ${loaded.path}.`, 1);
    out(`Removed MCP server "${name}" from ${loaded.path}.`);
    return 0;
  }

  if (sub === "enable" || sub === "disable") {
    const { positionals } = parseArgs({ args: rest, options: {}, allowPositionals: true, strict: true });
    const name = positionals[0];
    if (!name || positionals.length !== 1) throw new CliError(`Usage: karsa mcp ${sub} <name>`, 2);
    const enabled = sub === "enable";
    const res = await setMcpServerEnabled(loaded.path, loaded.config, name, enabled);
    if (!res.found) throw new CliError(`MCP server "${name}" not found in ${loaded.path}.`, 1);
    out(`${enabled ? "Enabled" : "Disabled"} MCP server "${name}" in ${loaded.path}.`);
    return 0;
  }

  throw new CliError(`Unknown mcp subcommand "${sub}". Run \`karsa mcp --help\` for usage.`, 2);
}
