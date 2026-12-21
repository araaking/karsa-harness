// Loads `[mcp]` servers from the user config and (only in trusted folders) `<cwd>/.agents/mcp.toml`,
// converts them to `McpServerInput[]`, and connects them for every front-end.

import { readFile } from "node:fs/promises";
import { parseMcpFile, projectMcpPath, type Config, type McpServerConfig } from "../config";
import { filterSecretEnv } from "../core";
import { connectMcpServers, type McpServerInput, type McpTools } from "../mcp";
import { errorMessage } from "./deps";
import { shellBaseEnv } from "./session-env";
import type { FolderTrust } from "./session-toolset";

function toInput(name: string, s: McpServerConfig, trusted: boolean): McpServerInput | undefined {
  if (s.enabled === false) return undefined;
  const timeoutMs = s.timeoutS !== undefined ? Math.round(s.timeoutS * 1000) : undefined;
  if (s.url !== undefined) {
    return {
      name,
      url: s.url,
      transport: s.transport === "sse" ? "sse" : "http",
      trusted,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    };
  }
  if (s.command !== undefined) {
    return {
      name,
      command: s.command,
      args: s.args ?? [],
      env: s.env ?? {},
      trusted,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    };
  }
  return undefined;
}

export interface LoadMcpOptions {
  config: Pick<Config, "mcp">;
  cwd: string;
  trust: Pick<FolderTrust, "trusted" | "root" | "quotedRoot">;
  onWarning: (message: string) => void;
}

/**
 * User config servers are trusted (annotations honoured). Project servers from `.agents/mcp.toml`
 * are loaded only in trusted folders (and keep `trusted: false` so their `readOnlyHint` is not
 * blindly elevated into minimal mode).
 */
export async function loadConfiguredMcpServers(opts: LoadMcpOptions): Promise<McpServerInput[]> {
  const out: McpServerInput[] = [];
  const taken = new Set<string>();
  if (opts.config.mcp?.enabled !== false) {
    for (const [name, s] of Object.entries(opts.config.mcp?.servers ?? {})) {
      const input = toInput(name, s, true);
      if (!input) continue;
      out.push(input);
      taken.add(name);
    }
  }
  const projectFile = projectMcpPath(opts.cwd);
  let raw: string | undefined;
  try {
    raw = await readFile(projectFile, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      opts.onWarning(`could not read ${projectFile}: ${errorMessage(e)}`);
    }
  }
  if (raw !== undefined) {
    if (!opts.trust.trusted) {
      opts.onWarning(
        `Project MCP servers in ${projectFile} are ignored because ${opts.trust.root} is not trusted. ` +
          `Run \`karsa trust ${opts.trust.quotedRoot}\` to trust it, or set KARSA_TRUST_PROJECT=1 for this run.`,
      );
    } else {
      try {
        const parsed = parseMcpFile(raw);
        if (parsed.enabled) {
          for (const [name, s] of Object.entries(parsed.servers)) {
            if (taken.has(name)) {
              opts.onWarning(`Project MCP server "${name}" in ${projectFile} is ignored because a user server with that name exists.`);
              continue;
            }
            const input = toInput(name, s, false);
            if (input) out.push(input);
          }
        }
      } catch (e) {
        opts.onWarning(`Project MCP config ${projectFile} is invalid: ${errorMessage(e)}`);
      }
    }
  }
  return out;
}

export async function connectConfiguredMcpServers(
  opts: LoadMcpOptions & { env: Readonly<Record<string, string | undefined>>; hiddenEnv: readonly string[] },
): Promise<McpTools> {
  const servers = await loadConfiguredMcpServers(opts);
  if (servers.length === 0) return { tools: [], stop: async () => {} };
  const safeEnv = filterSecretEnv(shellBaseEnv(opts.env, opts.hiddenEnv));
  return connectMcpServers(servers, { cwd: opts.cwd, env: safeEnv, onWarning: opts.onWarning });
}
