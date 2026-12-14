// `karsa doctor`: one line per check, `[pass|warn|FAIL|skip] name: detail`. Exit 1 when any check FAILs.

import { parseArgs } from "node:util";
import { homedir } from "node:os";
import { join } from "node:path";
import { configPath, loadConfig, resolveHome, type Config } from "../config";
import { estimateToolSpecsTokens } from "../core";
import { defaultMemoryProviderName, type Check } from "../memory";
import { createTools, resolveShell } from "../tools";
import { errorMessage, type CliDeps } from "./deps";
import { loadModelRegistry, registryCacheExists } from "./registry";
import { makeMemoryProvider } from "./session";

export const DOCTOR_HELP = `Usage: karsa doctor

Checks that Karsa can run: the Bun version, the config, the API key variable, the shell,
the built-in tool schema token estimate, any cached/fetched models.dev registry, and whatever
the active memory provider checks. Prints one line per check:

  [pass|warn|FAIL|skip] name: detail

Exit code: 1 when any check FAILs; warnings do not fail.
`;

const LABEL = { pass: "pass", warn: "warn", fail: "FAIL", skip: "skip" } as const;

export function formatCheck(c: Check): string {
  // A multi-line detail (a check's continuation lines) is indented under its line.
  const [first = "", ...rest] = c.detail.split("\n");
  return [`[${LABEL[c.status]}] ${c.name}: ${first}`, ...rest.map((l) => `       ${l}`)].join("\n");
}

export async function doctorCommand(args: string[], deps: CliDeps): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { help: { type: "boolean", short: "h" } },
    allowPositionals: false,
    strict: true,
  });
  if (values.help) {
    deps.stdout.write(DOCTOR_HELP);
    return 0;
  }

  const checks: Check[] = [];
  const add = (name: string, status: Check["status"], detail: string) => void checks.push({ name, status, detail });

  const version = deps.runtimeVersion;
  if (version) add("bun", "pass", `Bun ${version}`);
  else add("bun", "warn", "not running under Bun; Karsa is built and tested for Bun");

  const home = resolveHome(deps.env, deps.homedir ?? homedir());
  const path = configPath(home);
  let config: Config | undefined;
  try {
    config = await loadConfig(path, { defaultMemoryProvider: defaultMemoryProviderName });
    add("config", "pass", `${path} is valid`);
  } catch (e) {
    add("config", "fail", errorMessage(e));
  }

  if (config) {
    const name = config.llm.apiKeyEnv;
    if (name === "") add("api key", "skip", "llm.api_key_env is empty; no key is sent (local server)");
    else if ((deps.env[name] ?? "") !== "") add("api key", "pass", `${name} is set`);
    else add("api key", "fail", `${name} is not set`);
  } else {
    add("api key", "skip", "needs a valid config");
  }

  try {
    const shell = resolveShell({
      ...(config?.bash.shell ? { shellPath: config.bash.shell } : {}),
      env: deps.env,
      ...(deps.platform ? { platform: deps.platform } : {}),
    });
    add("shell", "pass", shell);
  } catch (e) {
    add("shell", "fail", errorMessage(e));
  }

  try {
    const builtins = createTools({ cwd: deps.cwd, outputsDir: join(home, "sessions") });
    add(
      "tools",
      "pass",
      `${builtins.length} built-in tools, ~${estimateToolSpecsTokens(builtins)} tokens of tool schemas per model call (skill/subagent/memory/MCP tools extra)`,
    );
  } catch (e) {
    add("tools", "warn", `could not estimate tool schema size: ${errorMessage(e)}`);
  }

  if (deps.fetchModelsDev !== undefined || registryCacheExists(home)) {
    const reg = await loadModelRegistry(home, deps.fetchModelsDev, deps.now);
    add(
      "model registry",
      reg.size > 0 ? "pass" : "warn",
      reg.size > 0
        ? `${reg.size} models from models.dev (config and built-in tables still apply)`
        : "no cached models.dev catalog; built-in pricing/context tables only",
    );
  }

  if (!config) {
    add("memory", "skip", "needs a valid config");
  } else if (config.memory.provider === "none") {
    add("memory", "skip", "provider is none; no memory checks");
  } else {
    try {
      const provider = makeMemoryProvider(deps, config);
      const results = await provider.doctor();
      if (results.length === 0) add("memory", "skip", `provider ${provider.name} has no checks`);
      for (const r of results) add(`memory/${r.name}`, r.status, r.detail);
    } catch (e) {
      add("memory", "fail", errorMessage(e));
    }
  }

  for (const c of checks) deps.stdout.write(`${formatCheck(c)}\n`);
  const failed = checks.filter((c) => c.status === "fail").length;
  deps.stdout.write(`\n${failed === 0 ? "No check failed." : `${failed} check${failed === 1 ? "" : "s"} FAILED.`}\n`);
  return failed === 0 ? 0 : 1;
}
