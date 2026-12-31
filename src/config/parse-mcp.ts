// Parses `[mcp]`, from `config.toml` or a project `.agents/mcp.toml`.

import { parse } from "smol-toml";
import { isEnvVarName } from "../shared/env-name";
import { MCP_CWDS, MCP_TRANSPORTS, type McpServerConfig, type McpConfig } from "./schema";
import {
  ConfigError,
  type Table,
  isTable,
  fail,
  section,
  rejectUnknown,
  optString,
  optBool,
  MAX_TIMEOUT_S,
  optNumber,
  optEnum,
  optStrings,
  stringTable,
} from "./toml";

function parseMcpServer(t: Table, sec: string): McpServerConfig {
  rejectUnknown(t, sec, ["command", "args", "env", "url", "transport", "enabled", "timeout_s", "headers", "cwd", "shared"]);
  const command = optString(t, sec, "command");
  const url = optString(t, sec, "url");
  const transport = optEnum(t, sec, "transport", MCP_TRANSPORTS);
  const enabled = optBool(t, sec, "enabled");
  const timeoutS = optNumber(t, sec, "timeout_s", { min: 0, max: MAX_TIMEOUT_S });
  if (timeoutS !== undefined && timeoutS <= 0) fail(`${sec}.timeout_s`, "must be greater than 0.");
  if (command !== undefined && command.trim() === "") fail(`${sec}.command`, "must not be empty.");
  if (url !== undefined && url.trim() === "") fail(`${sec}.url`, "must not be empty.");
  if (command !== undefined && url !== undefined) fail(sec, "must specify either command or url, not both.");
  if (command === undefined && url === undefined) fail(sec, "must specify either command (stdio) or url (http/sse).");
  if (command !== undefined && transport !== undefined && transport !== "stdio") {
    fail(`${sec}.transport`, 'must be "stdio" when command is set.');
  }
  if (url !== undefined) {
    let parsed: URL | undefined;
    try {
      parsed = new URL(url);
    } catch {
      parsed = undefined;
    }
    if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
      fail(`${sec}.url`, "must be an http:// or https:// URL.");
    }
    if (transport === "stdio") fail(`${sec}.transport`, 'must be "http" or "sse" when url is set.');
  }
  const shared = optBool(t, sec, "shared");
  const args = optStrings(t, sec, "args");
  const env = stringTable(t, sec, "env");
  const headers = stringTable(t, sec, "headers");
  if (headers !== undefined && url === undefined) fail(`${sec}.headers`, "only applies to a url (http/sse) server.");
  const cwd = optEnum(t, sec, "cwd", MCP_CWDS);
  if (cwd !== undefined && command === undefined) fail(`${sec}.cwd`, "only applies to a command (stdio) server.");
  for (const [name, value] of Object.entries(headers ?? {})) {
    // Never echo the value: it may be a pasted token.
    if (value.startsWith("env:") && !isEnvVarName(value.slice(4))) {
      fail(`${sec}.headers.${name}`, 'must name an environment variable after "env:".');
    }
  }
  return {
    ...(command !== undefined ? { command } : {}),
    ...(args !== undefined ? { args } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(transport !== undefined ? { transport } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
    ...(timeoutS !== undefined ? { timeoutS } : {}),
    ...(headers !== undefined ? { headers } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(shared !== undefined ? { shared } : {}),
  };
}

export function parseMcp(root: Table): McpConfig | undefined {
  if (root.mcp === undefined) return undefined;
  const t = section(root, "mcp");
  rejectUnknown(t, "mcp", ["enabled", "servers", "deferred", "deferred_threshold"]);
  const enabled = optBool(t, "mcp", "enabled") ?? true;
  const deferred = optEnum(t, "mcp", "deferred", ["off", "auto"] as const);
  const deferredThreshold = optNumber(t, "mcp", "deferred_threshold", { integer: true, min: 1 });
  const servers: Record<string, McpServerConfig> = {};
  if (t.servers !== undefined) {
    if (!isTable(t.servers)) fail("mcp.servers", "must be a table of [mcp.servers.<name>] tables.");
    for (const [name, v] of Object.entries(t.servers)) {
      if (!isTable(v)) fail(`mcp.servers.${name}`, "must be a table.");
      servers[name] = parseMcpServer(v, `mcp.servers.${name}`);
    }
  }
  return {
    enabled,
    servers,
    ...(deferred !== undefined ? { deferred } : {}),
    ...(deferredThreshold !== undefined ? { deferredThreshold } : {}),
  };
}

/** Parses a standalone `.agents/mcp.toml` file (same `[mcp]` / `[mcp.servers.<name>]` shape). */
export function parseMcpFile(text: string): McpConfig {
  let root: Table;
  try {
    root = parse(text) as Table;
  } catch (e) {
    throw new ConfigError(`MCP config is not valid TOML: ${e instanceof Error ? (e.message.split("\n")[0] ?? "") : String(e)}`);
  }
  rejectUnknown(root, "(top level)", ["mcp"]);
  return parseMcp(root) ?? { enabled: true, servers: {} };
}
