// What differs between the external engines when a session opens: the program, the child's environment,
// how Karsa's MCP server is handed over, and the driver.

import { rm } from "node:fs/promises";
import { basename, join } from "node:path";
import pkg from "../../../package.json";
import { DEFAULT_ENGINE, type Config } from "../../config";
import { writePrivateFile } from "../../shared/atomic-file";
import { errorMessage } from "../../shared/errors";
import { createAcpDriver } from "../engine/acp-agent";
import { BRIDGE_SERVER_NAME, PERMISSION_TOOL_FULL, type Bridge } from "../engine/bridge-server";
import { createClaudeCliDriver } from "../engine/claude-cli";
import { engineChildEnv } from "../engine/engine-env";
import type { EngineDriver, EnginePermissionHandler } from "../engine/engine-types";
import { engineLabel, type ExternalEngineKind } from "./engine-select";
import { secretEnvNames, shellBaseEnv } from "./session-env";
import type { SessionOptions } from "./session-types";

/** A permission question may wait for the user; Claude must not give up on Karsa's server meanwhile. */
const MCP_TIMEOUT_MS = 86_400_000;
/** Lines of an agent's non-protocol output shown per session. */
const MAX_NOISE_LINES = 20;

function noiseReporter(label: string, warn: (message: string) => void): (line: string) => void {
  let shown = 0;
  return (line) => {
    if (shown > MAX_NOISE_LINES) return;
    warn(++shown > MAX_NOISE_LINES ? `${label}: further output of the agent is not shown.` : `${label} printed: ${line}`);
  };
}

export interface EngineSettings {
  command: string;
  /** The model to ask for, if the user named one. */
  model: string | undefined;
  /** The engine's conversation id as the log has it; `resume` when the engine is expected to know it. */
  externalId: string;
  resume: boolean;
}

export function engineSettings(opts: SessionOptions, config: Config, kind: ExternalEngineKind, newId: () => string): EngineSettings {
  const engine = config.engine ?? DEFAULT_ENGINE;
  const entries = opts.resume?.entries ?? [];
  const rebind = entries.findLast((e) => e.type === "engine/rebind")?.data as { externalId?: unknown } | undefined;
  const logged = typeof rebind?.externalId === "string" ? rebind.externalId : undefined;
  if (kind === "acp") {
    // The agent assigns the id: the log has one once a session was opened there.
    return { command: engine.acp.command, model: opts.model, externalId: logged ?? "", resume: logged !== undefined };
  }
  return {
    command: engine.claudeCli.command,
    model: opts.model ?? engine.claudeCli.model,
    externalId: logged ?? opts.resume?.replay.header.engine?.externalId ?? newId(),
    // Only a conversation Claude answered in is known to exist there.
    resume: opts.resume !== undefined && entries.some((e) => e.type === "assistant/message"),
  };
}

export interface ExternalDriverInputs {
  opts: SessionOptions;
  config: Config;
  kind: ExternalEngineKind;
  settings: EngineSettings;
  cwd: string;
  /** The session folder. */
  dir: string;
  bridge: Bridge;
  permission: EnginePermissionHandler;
  redact(text: string): string;
}

/** The driver, and what to remove once it is closed. */
export async function createExternalDriver(i: ExternalDriverInputs): Promise<{ driver: EngineDriver; agent: string; remove(): Promise<void> }> {
  const { opts, config, settings, cwd, bridge } = i;
  const { deps, onWarning } = opts;
  const engine = config.engine ?? DEFAULT_ENGINE;
  const own = i.kind === "acp" ? engine.acp : engine.claudeCli;
  const env = engineChildEnv({
    base: shellBaseEnv(deps.env, secretEnvNames(config)),
    raw: deps.env,
    passthrough: own.envPassthrough,
    useApiKey: own.useApiKey,
  });
  const context = { cwd, env, externalId: settings.externalId, resume: settings.resume, redact: i.redact };
  const requireApiAuth = opts.shared !== undefined ? `This session is shared (${opts.shared}).` : undefined;
  const agent = basename(settings.command);

  if (i.kind === "acp") {
    const driver = createAcpDriver({
      ...context,
      command: settings.command,
      args: engine.acp.args,
      label: engineLabel(config, "acp"),
      version: pkg.version,
      mcpServers: [{ kind: "http", name: BRIDGE_SERVER_NAME, url: bridge.url, headers: bridge.headers }],
      permission: i.permission,
      model: settings.model,
      requireApiAuth,
      // Through the front end's warnings: never a protocol stream, and never across a terminal UI's row.
      onNoise: noiseReporter(engineLabel(config, "acp"), onWarning),
      ...(opts.onPlan ? { onPlan: (entries) => void Promise.resolve(opts.onPlan!(entries, "agent-plan")).catch((e) => onWarning(`plan update failed: ${errorMessage(e)}`)) } : {}),
    });
    return { driver, agent, remove: async () => {} };
  }

  const mcpConfigPath = join(i.dir, "engine-mcp.json");
  await writePrivateFile(
    mcpConfigPath,
    `${JSON.stringify({ mcpServers: { [BRIDGE_SERVER_NAME]: { type: "http", url: bridge.url, headers: bridge.headers, timeout: MCP_TIMEOUT_MS } } })}\n`,
  );
  const driver = createClaudeCliDriver({
    ...context,
    command: settings.command,
    model: settings.model,
    maxTurns: opts.maxTurns,
    mcpConfigPath,
    permissionTool: PERMISSION_TOOL_FULL,
    requireApiAuth,
  });
  return { driver, agent, remove: () => rm(mcpConfigPath, { force: true }).catch(() => {}) };
}
