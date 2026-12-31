// What a session starts at once: the memory subprocess, the MCP server handshakes and the model
// registry load overlap. Whatever did start is recorded, so a session that fails to open can stop it.

import { mcpNeutralDir } from "../../config";
import type { McpTools } from "../../mcp";
import { startMemory, type MemoryProvider, type MemorySession } from "../../memory";
import { imageByteLimitForConfig } from "./llm";
import { connectConfiguredMcpServers } from "./mcp-config";
import { resolveModelInfo, type ModelInfo } from "./session-models";
import type { FolderTrust } from "./session-toolset";
import type { SessionOptions } from "./session-types";

export interface StartedServices {
  memory?: MemorySession;
  configuredMcp?: McpTools;
  extraMcp?: McpTools;
}

export async function stopMcpServers(started: StartedServices): Promise<void> {
  await Promise.all([started.configuredMcp?.stop().catch(() => {}), started.extraMcp?.stop().catch(() => {})]);
}

export interface StartupInputs {
  opts: SessionOptions;
  provider: MemoryProvider;
  cwd: string;
  sessionId: string;
  model: string;
  trust: FolderTrust;
  hiddenEnv: string[];
  outputsDir: string;
  takenNames: string[];
  /** Filled in also when one of the others fails. */
  started: StartedServices;
}

export interface SessionServices {
  memorySession: MemorySession;
  mcpSession: McpTools;
  extraMcp: McpTools | undefined;
  modelInfo: ModelInfo;
}

export async function startSessionServices(i: StartupInputs): Promise<SessionServices> {
  const { opts, cwd, trust, outputsDir, takenNames, started } = i;
  const { deps, onWarning } = opts;
  const { config, home } = opts.loaded;
  const [memRes, mcpRes, modelRes, extraRes] = await Promise.allSettled([
    startMemory(
      i.provider,
      { cwd, sessionId: i.sessionId, onWarning, env: deps.env, folders: { trusted: trust.trusted, neutralDir: mcpNeutralDir(home) } },
      onWarning,
    ),
    connectConfiguredMcpServers({
      config, cwd, home, trust, env: deps.env, hiddenEnv: i.hiddenEnv, onWarning,
      outputsDir, maxImageBytes: imageByteLimitForConfig(config), takenNames, pool: opts.mcpPool,
    }),
    resolveModelInfo({ config, home, deps, model: i.model, onWarning }),
    opts.connectExtraMcp?.({ outputsDir, takenNames }),
  ]);
  if (memRes.status === "fulfilled") started.memory = memRes.value;
  if (mcpRes.status === "fulfilled") started.configuredMcp = mcpRes.value;
  if (extraRes.status === "fulfilled") started.extraMcp = extraRes.value;
  if (memRes.status === "rejected") throw memRes.reason;
  if (mcpRes.status === "rejected") throw mcpRes.reason;
  if (modelRes.status === "rejected") throw modelRes.reason;
  if (extraRes.status === "rejected") throw extraRes.reason;
  return { memorySession: memRes.value, mcpSession: mcpRes.value, extraMcp: started.extraMcp, modelInfo: modelRes.value };
}
