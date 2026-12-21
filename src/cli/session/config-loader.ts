// Loading the config and the pieces derived from it without a session, so `doctor`, `mcp` and the
// front-ends can use them without pulling in the whole session graph.

import { homedir } from "node:os";
import { configPath, loadConfig, MODES, PERMISSION_MODES, resolveHome, type Config, type PermissionMode, type SessionModeName } from "../../config";
import { createMemoryProvider, memoryConfigOptions, type MemoryProvider } from "../../memory";
import { CliError, errorMessage, type CliDeps } from "../deps";
import type { LoadedConfig } from "./session-types";

/** Loads `config.toml` from the Karsa home. A missing or invalid file becomes a `CliError`. */
export async function loadCliConfig(deps: CliDeps): Promise<LoadedConfig> {
  const home = resolveHome(deps.env, deps.homedir ?? homedir());
  const path = configPath(home);
  try {
    const config = await loadConfig(path, memoryConfigOptions);
    return { config, home, path };
  } catch (e) {
    throw new CliError(errorMessage(e));
  }
}

export function makeMemoryProvider(deps: CliDeps, config: Config): MemoryProvider {
  const name = config.memory.provider;
  const settings = config.memory.settings[name] ?? {};
  try {
    return (deps.createMemoryProvider ?? createMemoryProvider)(name, settings);
  } catch (e) {
    throw new CliError(errorMessage(e));
  }
}

/** Validates a `--mode` flag value; `undefined` stays undefined (config default applies). */
export function parseSessionMode(value: string | undefined): SessionModeName | undefined {
  if (value === undefined) return undefined;
  if (!(MODES as readonly string[]).includes(value)) {
    throw new CliError(`--mode must be one of: ${MODES.join(", ")} (got "${value}").`, 2);
  }
  return value as SessionModeName;
}

/** Validates a `--permission` flag value; `undefined` stays undefined (config default applies). */
export function parsePermissionMode(raw: string | undefined): PermissionMode | undefined {
  if (raw === undefined) return undefined;
  const val = raw.trim().toLowerCase();
  if ((PERMISSION_MODES as readonly string[]).includes(val)) return val as PermissionMode;
  throw new CliError(`--permission must be one of: ${PERMISSION_MODES.join(", ")} (got "${raw}").`, 2);
}
