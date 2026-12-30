// `karsa doctor`: one line per check, `[pass|warn|FAIL|skip] name: detail`. Exit 1 when any check FAILs.

import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { homedir } from "node:os";
import { delimiter, extname, isAbsolute, join } from "node:path";
import { configPath, loadConfig, resolveHome, type Config } from "../../config";
import { estimateToolSpecsTokens } from "../../core";
import { memoryConfigOptions, type Check } from "../../memory";
import { isPermsWasmActive } from "../../permissions/perms-wasm";
import { isComputeWasmActive } from "../../shared/compute-wasm";
import { detectSandbox, probeSandbox, sandboxInstallHint } from "../../shared/sandbox";
import { isSearchWasmAvailable } from "../../shared/search-wasm";
import { createTools, isShFallback, resolveShell, SH_FALLBACK_WARNING } from "../../tools";
import { errorMessage, type CliDeps } from "../deps";
import { loadModelRegistry, pendingRegistryRefresh, registryCacheExists } from "../store/models-cache";
import { makeMemoryProvider } from "../session/config-loader";
import { serverFolders } from "../session/session-toolset";
import { engineChecks } from "../session/engine-doctor";

export const DOCTOR_HELP = `Usage: karsa doctor

Checks that Karsa can run: the Bun version, the config, the API key variable, the shell,
the built-in tool schema token estimate, the native (WASM) kernels, any cached/fetched models.dev
registry, and whatever the active memory provider checks. Prints one line per check:

  [pass|warn|FAIL|skip] name: detail

Exit code: 1 when any check FAILs; warnings do not fail.
`;

const LABEL = { pass: "pass", warn: "warn", fail: "FAIL", skip: "skip" } as const;

export function formatCheck(c: Check): string {
  // A multi-line detail (a check's continuation lines) is indented under its line.
  const [first = "", ...rest] = c.detail.split("\n");
  return [`[${LABEL[c.status]}] ${c.name}: ${first}`, ...rest.map((l) => `       ${l}`)].join("\n");
}

const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";

/** Whether `command` can be started. On Windows a bare name is also tried with each `PATHEXT` ending. */
export function commandAvailable(
  command: string,
  env: Readonly<Record<string, string | undefined>>,
  platform: string = process.platform,
): boolean {
  const win = platform === "win32";
  let endings = [""];
  if (win) {
    const pathExt = (env.PATHEXT || DEFAULT_PATHEXT).split(";").filter((e) => e !== "");
    const own = extname(command).toLowerCase();
    const all = pathExt.flatMap((e) => [e, e.toLowerCase()]);
    endings = pathExt.some((e) => e.toLowerCase() === own) ? [""] : all;
  }
  const found = (base: string) => endings.some((e) => existsSync(base + e));
  if (isAbsolute(command) || command.includes("/") || command.includes("\\")) return existsSync(command) || found(command);
  const pathVal = env.PATH ?? env.Path ?? "";
  const separator = win ? ";" : delimiter;
  return pathVal.split(separator).some((dir) => dir !== "" && found(join(dir, command)));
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
    config = await loadConfig(path, memoryConfigOptions);
    add("config", "pass", `${path} is valid`);
  } catch (e) {
    add("config", "fail", errorMessage(e));
  }

  if (config) {
    const name = config.llm.apiKeyEnv;
    if (name === "") add("api key", "skip", "llm.api_key_env is empty; no key is sent (local server)");
    else if ((deps.env[name] ?? "") !== "") add("api key", "pass", `${name} is set`);
    else if ((config.engine?.kind ?? "karsa") !== "karsa") add("api key", "skip", `${name} is not set (only Karsa's own engine needs it)`);
    else add("api key", "fail", `${name} is not set`);
  } else {
    add("api key", "skip", "needs a valid config");
  }

  if (config) checks.push(...(await engineChecks(config, deps)));

  try {
    const shell = resolveShell({
      ...(config?.bash.shell ? { shellPath: config.bash.shell } : {}),
      env: deps.env,
      ...(deps.platform ? { platform: deps.platform } : {}),
    });
    if (isShFallback(shell)) add("shell", "warn", `${shell}: ${SH_FALLBACK_WARNING}`);
    else add("shell", "pass", shell);
  } catch (e) {
    add("shell", "fail", errorMessage(e));
  }

  const sandboxMode = config?.sandbox?.mode ?? "off";
  if (sandboxMode !== "off") {
    const platform = (deps.platform ?? process.platform) as NodeJS.Platform;
    const launcher = detectSandbox(platform, deps.env.PATH ?? "");
    const set = `[sandbox] mode = "${sandboxMode}"`;
    const broken = launcher && probeSandbox(launcher, deps.env.PATH ?? "");
    if (launcher && broken === undefined) add("sandbox", "pass", `${launcher} works (${set})`);
    else if (launcher) {
      const then = sandboxMode === "require" ? "bash is refused" : "bash runs unsandboxed";
      add("sandbox", sandboxMode === "require" ? "fail" : "warn", `${set}, but ${launcher} does not work here (${broken}): ${then}`);
    }
    else if (sandboxMode === "require") add("sandbox", "fail", `${set} but there is none: bash is refused. ${sandboxInstallHint(platform)}`);
    else add("sandbox", "warn", `${set} but there is none: bash runs unsandboxed. ${sandboxInstallHint(platform)}`);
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

  const kernels = { search: isSearchWasmAvailable(), compute: isComputeWasmActive(), permissions: isPermsWasmActive() };
  add(
    "native kernels",
    Object.values(kernels).every(Boolean) ? "pass" : "warn",
    Object.entries(kernels)
      .map(([name, wasm]) => `${name}=${wasm ? "wasm" : "ts"}`)
      .join(" "),
  );

  if (deps.fetchModelsDev !== undefined || registryCacheExists(home)) {
    let reg = await loadModelRegistry(home, deps.fetchModelsDev, deps.now);
    if (reg.size === 0) {
      await pendingRegistryRefresh(home);
      reg = await loadModelRegistry(home, undefined, deps.now);
    }
    add(
      "model registry",
      reg.size > 0 ? "pass" : "warn",
      reg.size > 0
        ? `${reg.size} models from models.dev (config and built-in tables still apply)`
        : "no cached models.dev catalog; built-in pricing/context tables only",
    );
  }

  if (config?.mcp) {
    if (!config.mcp.enabled) {
      add("mcp", "skip", "disabled ([mcp] enabled = false)");
    } else {
      const entries = Object.entries(config.mcp.servers);
      if (entries.length === 0) add("mcp", "skip", "no servers configured");
      for (const [name, s] of entries) {
        if (s.enabled === false) {
          add(`mcp/${name}`, "skip", "disabled");
        } else if (s.url !== undefined) {
          add(`mcp/${name}`, "pass", `${s.transport ?? "http"} ${s.url}`);
        } else if (s.command !== undefined) {
          const found = commandAvailable(s.command, deps.env, deps.platform);
          add(`mcp/${name}`, found ? "pass" : "warn", found ? `command ${s.command}` : `command "${s.command}" not found on PATH`);
        }
      }
    }
  }

  if (!config) {
    add("memory", "skip", "needs a valid config");
  } else if (config.memory.provider === "none") {
    add("memory", "skip", "provider is none; no memory checks");
  } else {
    try {
      const provider = makeMemoryProvider(deps, config);
      const results = await provider.doctor({ cwd: deps.cwd, folders: serverFolders(deps, home) });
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
