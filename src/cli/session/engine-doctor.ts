// `karsa doctor` for an external engine: is its program there, is the user logged in (the method only),
// and the one-time notice again.

import type { Config } from "../../config";
import type { Check } from "../../memory";
import type { CliDeps } from "../deps";
import { engineLabel, engineNotice } from "./engine-select";
import { secretEnvNames, shellBaseEnv } from "./session-env";

export async function engineChecks(config: Config, deps: Pick<CliDeps, "env" | "cwd">): Promise<Check[]> {
  const kind = config.engine?.kind ?? "karsa";
  if (kind === "karsa" || !config.engine) return [];
  const label = engineLabel(config, kind);
  // Doctor does not start an ACP agent (`npx` would download it): its login is checked at the first prompt.
  if (kind === "acp") {
    const { command } = config.engine.acp;
    const found = Bun.which(command, { PATH: deps.env.PATH ?? "", cwd: deps.cwd });
    return [
      found
        ? { name: "engine", status: "pass", detail: `${label}: ${command} found; the login is checked when the agent starts` }
        : { name: "engine", status: "fail", detail: `${label}: \`${command}\` was not found` },
      { name: "engine notice", status: "warn", detail: engineNotice(kind) },
    ];
  }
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
