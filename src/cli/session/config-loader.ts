// Loading the config and the pieces derived from it without a session, so `doctor`, `mcp` and the
// front-ends can use them without pulling in the whole session graph.

import { homedir } from "node:os";
import { configPath, findMode, loadConfig, modeNames, PERMISSION_MODES, resolveHome, type Config, type PermissionMode, type SessionModeName } from "../../config";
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
    const error = new CliError(errorMessage(e));
    // For a caller that treats a missing file differently (`karsa serve --allow-setup`).
    error.cause = e;
    throw error;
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
export function parseSessionMode(value: string | undefined, modes: Config["modes"]): SessionModeName | undefined {
  if (value === undefined) return undefined;
  const mode = findMode(modes, value);
  if (mode === undefined) {
    throw new CliError(`--mode must be one of: ${modeNames(modes).join(", ")} (got "${value}").`, 2);
  }
  return mode;
}

/** Validates a `--permission` flag value; `undefined` stays undefined (config default applies). */
export function parsePermissionMode(raw: string | undefined): PermissionMode | undefined {
  if (raw === undefined) return undefined;
  const val = raw.trim().toLowerCase();
  if ((PERMISSION_MODES as readonly string[]).includes(val)) return val as PermissionMode;
  throw new CliError(`--permission must be one of: ${PERMISSION_MODES.join(", ")} (got "${raw}").`, 2);
}
