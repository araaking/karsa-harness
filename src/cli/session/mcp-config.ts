// Loads `[mcp]` servers from the user config and (only in trusted folders) `<cwd>/.agents/mcp.toml`,
// converts them to `McpServerInput[]`, and connects them for every front-end. A value written as
// `env:NAME` in `env` or `headers` is read from the environment at connect time.
//
// Where stdio servers start: the project folder when it is trusted, else an empty folder in the Karsa
// home (a server run by bun or using dotenv would load the project's bunfig.toml / .env). A server's
// `cwd = "project" | "home"` overrides that.

import { mkdir, readFile } from "node:fs/promises";
import { mcpNeutralDir, parseMcpFile, projectMcpPath, type Config, type McpServerConfig } from "../../config";
import { filterSecretEnv } from "../../core";
import { connectMcpServers, mergeMcpTools, type ExposeOptions, type McpServerInput, type McpServerPool, type McpTools } from "../../mcp";
import { isEnvVarName } from "../../shared/env-name";
import { errnoCode } from "../../shared/errors";
import { errorMessage } from "../deps";
import { createMcpTextCap } from "./mcp-output";
import { shellBaseEnv } from "./session-env";
import type { FolderTrust } from "./session-toolset";

const ENV_REF_PREFIX = "env:";

/**
 * Replaces `env:NAME` values with the variable's value. Only the user's own config may do this:
 * a project file must not pull the user's keys into a server it chose. A value that cannot be
 * resolved is left out, with a warning that names the variable only.
 */
function resolveEnvRefs(
  values: Record<string, string>,
  where: string,
  trusted: boolean,
  env: Readonly<Record<string, string | undefined>>,
  onWarning: (message: string) => void,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(values)) {
    const ref = value.startsWith(ENV_REF_PREFIX) ? value.slice(ENV_REF_PREFIX.length) : "";
    if (!isEnvVarName(ref)) out[key] = value;
    else if (!trusted) onWarning(`${where} "${key}" was left out: a project file may not use ${value}.`);
    else if (env[ref]) out[key] = env[ref];
    else onWarning(`${where} "${key}" was left out: the environment variable ${ref} is not set.`);
  }
  return out;
}

/** Creates the neutral folder (when missing) and returns the default start folder of this session's servers. */
export async function mcpStartDir(opts: { cwd: string; home: string; trusted: boolean }): Promise<string> {
  const neutral = mcpNeutralDir(opts.home);
  await mkdir(neutral, { recursive: true, mode: 0o700 });
  return opts.trusted ? opts.cwd : neutral;
}

function toInput(
  name: string,
  s: McpServerConfig,
  trusted: boolean,
  env: Readonly<Record<string, string | undefined>>,
  onWarning: (message: string) => void,
  dirs: Pick<LoadMcpOptions, "cwd" | "home">,
): McpServerInput | undefined {
  if (s.enabled === false) return undefined;
  const timeoutMs = s.timeoutS !== undefined ? Math.round(s.timeoutS * 1000) : undefined;
  if (s.url !== undefined) {
    return {
      name,
      url: s.url,
      ...(s.headers !== undefined
        ? { headers: resolveEnvRefs(s.headers, `MCP server "${name}": header`, trusted, env, onWarning) }
        : {}),
      transport: s.transport === "sse" ? "sse" : "http",
      trusted,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(s.shared ? { shared: true } : {}),
    };
  }
  if (s.command !== undefined) {
    const cwd = s.cwd === "project" ? dirs.cwd : s.cwd === "home" && dirs.home !== undefined ? mcpNeutralDir(dirs.home) : undefined;
    return {
      name,
      ...(cwd !== undefined ? { cwd } : {}),
      command: s.command,
      args: s.args ?? [],
      env: resolveEnvRefs(s.env ?? {}, `MCP server "${name}": variable`, trusted, env, onWarning),
      trusted,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(s.shared ? { shared: true } : {}),
    };
  }
  return undefined;
}

export interface LoadMcpOptions {
  config: Pick<Config, "mcp"> & Partial<Pick<Config, "security">>;
  cwd: string;
  /** The Karsa home. Needed to connect (`cwd = "home"`, untrusted folders); listing names works without. */
  home?: string;
  trust: Pick<FolderTrust, "trusted" | "root" | "quotedRoot">;
  onWarning: (message: string) => void;
  /** Where `env:NAME` values are read from. Without it they are reported as not set. */
  env?: Readonly<Record<string, string | undefined>>;
}

/** The project's MCP file: its text, or why it could not be read. Neither when there is no file. */
export async function readProjectMcpFile(path: string): Promise<{ text?: string; problem?: string }> {
  try {
    return { text: await readFile(path, "utf8") };
  } catch (e) {
    return errnoCode(e) === "ENOENT" ? {} : { problem: `could not read ${path}: ${errorMessage(e)}` };
  }
}

/**
 * User config servers are trusted (annotations honoured). Project servers from `.agents/mcp.toml`
 * are loaded only in trusted folders (and keep `trusted: false` so their `readOnlyHint` is not
 * blindly elevated into minimal mode).
 */
export async function loadConfiguredMcpServers(opts: LoadMcpOptions): Promise<McpServerInput[]> {
  const out: McpServerInput[] = [];
  const taken = new Set<string>();
  const env = opts.env ?? {};
  if (opts.config.mcp?.enabled !== false) {
    for (const [name, s] of Object.entries(opts.config.mcp?.servers ?? {})) {
      const input = toInput(name, s, true, env, opts.onWarning, opts);
      if (!input) continue;
      out.push(input);
      taken.add(name);
    }
  }
  const projectFile = projectMcpPath(opts.cwd);
  const { text: raw, problem } = await readProjectMcpFile(projectFile);
  if (problem !== undefined) opts.onWarning(problem);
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
            const input = toInput(name, s, false, env, opts.onWarning, opts);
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

/** How tool output of any MCP server is shown to the model: configured and client servers alike. */
export function mcpExposeOptions(config: LoadMcpOptions["config"], outputsDir: string | undefined): ExposeOptions {
  return {
    capText: createMcpTextCap(() => outputsDir),
    injectionScan: config.security?.injectionScan === "warn",
    ...(config.mcp?.deferred !== undefined ? { deferred: config.mcp.deferred } : {}),
    ...(config.mcp?.deferredThreshold !== undefined ? { deferredThreshold: config.mcp.deferredThreshold } : {}),
  };
}

/** The configured servers and the ones a client handed over, as the one set the session offers. */
export function mergeSessionMcp(
  sets: readonly (McpTools | undefined)[],
  opts: { config: LoadMcpOptions["config"]; outputsDir: string; takenNames: readonly string[]; onWarning: (message: string) => void },
): McpTools {
  return mergeMcpTools(
    sets.filter((s): s is McpTools => s !== undefined),
    { ...mcpExposeOptions(opts.config, opts.outputsDir), takenNames: opts.takenNames, onWarning: opts.onWarning },
  );
}

export async function connectConfiguredMcpServers(
  opts: LoadMcpOptions & {
    home: string;
    env: Readonly<Record<string, string | undefined>>;
    hiddenEnv: readonly string[];
    /** Where the full text of a cut result is saved. */
    outputsDir?: string;
    maxImageBytes?: number;
    /** Tool names the session already has. */
    takenNames?: Iterable<string>;
    /** Where servers with `shared = true` are kept between the sessions of this process. */
    pool?: McpServerPool | undefined;
  },
): Promise<McpTools> {
  const servers = await loadConfiguredMcpServers(opts);
  if (servers.length === 0) return { tools: [], stop: async () => {} };
  const safeEnv = filterSecretEnv(shellBaseEnv(opts.env, opts.hiddenEnv));
  return connectMcpServers(servers, {
    cwd: await mcpStartDir({ cwd: opts.cwd, home: opts.home, trusted: opts.trust.trusted }),
    env: safeEnv,
    onWarning: opts.onWarning,
    ...mcpExposeOptions(opts.config, opts.outputsDir),
    ...(opts.maxImageBytes !== undefined ? { maxImageBytes: opts.maxImageBytes } : {}),
    ...(opts.takenNames !== undefined ? { takenNames: opts.takenNames } : {}),
    ...(opts.pool !== undefined ? { pool: opts.pool } : {}),
  });
}
