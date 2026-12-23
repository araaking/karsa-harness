// `karsa acp`: Karsa as an Agent Client Protocol agent over stdio (JSON-RPC 2.0, one message per line).
//
// stdout carries ONLY protocol messages. Every warning, diagnostic and review notice goes to stderr.
// The protocol itself lives in src/acp; this file gives it real Karsa sessions: memory, skills,
// background review, MCP servers from the client, and the permission gate.

import { homedir } from "node:os";
import { parseArgs } from "node:util";
import pkg from "../../../../package.json";
import { createAcpServer, ErrorCode } from "../../../acp";
import { resolveHome } from "../../../config";
import { createHost } from "./acp-host";
import { createLineSource } from "./acp-lines";
import { loadCliConfig } from "../../session/config-loader";
import { engineKindFor, parseEngineFlag } from "../../session/engine-select";
import { errorMessage, type CliDeps } from "../../deps";
import { imageByteLimitForConfig } from "../../session/llm";
import { resolveApiKey, secretEnvNames, type LoadedConfig } from "../../session/session";

export const ACP_HELP = `Usage: karsa acp [options]

Runs Karsa as an Agent Client Protocol (ACP) agent: JSON-RPC 2.0 on stdin and stdout, one message
per line. Start it from an ACP client (Zed, troupe) instead of typing into it.

Options:
      --model <id>   Use this model instead of the one in the config
      --engine <e>   Who does the work of new sessions: karsa (default), claude-cli or acp
  -h, --help         Show this help

Permission questions are sent to the client. stdout carries only protocol messages; warnings and
review notices go to stderr. The agent exits (code 0) when the client closes stdin.
`;

const ACP_OPTIONS = {
  model: { type: "string" },
  engine: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

export async function acpCommand(args: string[], deps: CliDeps): Promise<number> {
  const { values } = parseArgs({ args, options: ACP_OPTIONS, allowPositionals: false, strict: true });
  if (values.help) {
    deps.stdout.write(ACP_HELP);
    return 0;
  }
  const engine = parseEngineFlag(values.engine);
  const stderr = (text: string): void => void deps.stderr.write(text);
  const warn = (m: string): void => stderr(`warning: ${m}\n`);

  // Loaded once. A problem is told on stderr and answered per session, never printed on stdout.
  let loaded: LoadedConfig | undefined;
  let startupError: string | undefined;
  try {
    loaded = await loadCliConfig(deps);
    // An external engine logs in by itself; a session that runs Karsa's own agent checks the key then.
    if (engineKindFor({ flag: engine, config: loaded.config }) === "karsa") resolveApiKey(loaded.config, deps.env);
  } catch (e) {
    startupError = errorMessage(e);
    stderr(`error: ${startupError}\n`);
  }
  const home = loaded?.home ?? resolveHome(deps.env, deps.homedir ?? homedir());
  const secretValues = loaded
    ? secretEnvNames(loaded.config)
        .map((name) => deps.env[name])
        .filter((v): v is string => v !== undefined && v !== "")
    : [];
  const redact = (text: string): string => {
    let out = text;
    for (const secret of secretValues) out = out.split(secret).join("***");
    return out;
  };

  const skipExitReview = new AbortController();
  const input = createLineSource(deps.stdin, {
    onOversize: (max) => {
      const message = `A message longer than ${max / (1024 * 1024)} MB was refused.`;
      stderr(`acp: ${message}\n`);
      // The id is inside the dropped line, so the answer cannot name the request.
      deps.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: ErrorCode.InvalidRequest, message } })}\n`);
    },
  });
  let interrupted = false;
  const offInterrupt = deps.interrupts?.(() => {
    if (!input.ended) {
      interrupted = true;
      input.stop();
    } else {
      skipExitReview.abort();
    }
  });

  const host = createHost({
    deps,
    home,
    loaded,
    startupError,
    model: values.model,
    engine,
    warn,
    stderr,
    skip: skipExitReview.signal,
  });

  const server = createAcpServer({
    lines: input.lines,
    write: (line) => void deps.stdout.write(`${line}\n`),
    host,
    agentInfo: { name: "karsa", title: "Karsa", version: pkg.version },
    redact,
    onDiagnostic: (m) => stderr(`acp: ${m}\n`),
    ...(loaded ? { maxImageBytes: imageByteLimitForConfig(loaded.config) } : {}),
  });
  try {
    await server.run();
  } finally {
    offInterrupt?.();
  }
  return interrupted ? 130 : 0;
}
