// `karsa doctor` for an external engine: is its program there, is the user logged in (the method only),
// and the one-time notice again.

import type { Config } from "../../config";
import type { Check } from "../../memory";
import type { CliDeps } from "../deps";
import { ENGINE_LABELS, engineNotice } from "./engine-select";
import { secretEnvNames, shellBaseEnv } from "./session-env";

export async function engineChecks(config: Config, deps: Pick<CliDeps, "env" | "cwd">): Promise<Check[]> {
  const kind = config.engine?.kind ?? "karsa";
  if (kind === "karsa" || !config.engine) return [];
  const label = ENGINE_LABELS[kind];
  if (kind === "acp") return [{ name: "engine", status: "fail", detail: `${label} is not available yet in this version` }];
  const { command, envPassthrough, useApiKey } = config.engine.claudeCli;
  const { claudeAuthStatus, claudeVersion } = await import("../engine/claude-cli");
  const { engineChildEnv } = await import("../engine/engine-env");
  const env = engineChildEnv({ base: shellBaseEnv(deps.env, secretEnvNames(config)), raw: deps.env, passthrough: envPassthrough, useApiKey });
  const auth = await claudeAuthStatus(command, env, deps.cwd);
  let check: Check;
  if (auth.kind === "missing") check = { name: "engine", status: "fail", detail: `${label}: \`${command}\` was not found` };
  else if (auth.kind === "none") check = { name: "engine", status: "fail", detail: `${label}: not logged in; run \`claude auth login\`` };
  else if (auth.kind === "error") check = { name: "engine", status: "warn", detail: `${label}: ${auth.message}` };
  else {
    const version = (await claudeVersion(command, env, deps.cwd)) ?? "version unknown";
    check = { name: "engine", status: "pass", detail: `${label}: ${command} ${version}, logged in (${auth.method})` };
  }
  return [check, { name: "engine notice", status: "warn", detail: engineNotice(kind) }];
}
