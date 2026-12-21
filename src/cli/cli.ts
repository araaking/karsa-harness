// `runCli`: argument routing. Returns the exit code; never calls `process.exit`.

import { homedir } from "node:os";
import pkg from "../../package.json";
import { resolveHome } from "../config";
import { acpCommand, ACP_HELP } from "./acp";
import { chatCommand, CHAT_HELP } from "./chat";
import { CliError, errorMessage, type CliDeps } from "./deps";
import { doctorCommand, DOCTOR_HELP } from "./doctor";
import { mergeHomeEnv } from "./env-file";
import { runCommand, RUN_HELP } from "./run";
import { sessionsCommand, SESSIONS_HELP } from "./sessions";
import { serveCommand, SERVE_HELP } from "./web";
import { telegramCommand, TELEGRAM_HELP } from "./telegram";
import { setupCommand, SETUP_HELP } from "./setup";
import { trajectoryCommand, TRAJECTORY_HELP } from "./trajectory";
import { trustCommand, TRUST_HELP } from "./trust";
import { skillsCommand, SKILLS_HELP } from "./skills";
import { mcpCommand, MCP_HELP } from "./mcp";
import { updateCommand, UPDATE_HELP } from "./update";

export const VERSION: string = pkg.version;

export const MAIN_HELP = `karsa ${VERSION}: a small, general-purpose AI agent for your terminal.

Usage: karsa <command> [options]

Commands:
  setup       Choose the memory provider and model, and write the config
  doctor      Check that everything is in place
  chat        Chat with the agent in this folder (karsa chat --resume last continues the last one)
  sessions    List earlier sessions, resume one, or branch one (karsa sessions --resume last)
  run         Run one prompt without asking questions (karsa run -p "...")
  trajectory  Export a session as training data (karsa trajectory export <session>)
  acp         Run as an Agent Client Protocol agent for an editor or UI (Zed, troupe)
  serve       Start the web UI (karsa serve --port 8787)
  telegram    Run the Telegram bot (needs [telegram] in the config)
  trust       Trust this folder's AGENTS.md and project skills (karsa trust [--revoke] [folder])
  skills      List, add, remove skills, or undo curator snapshots (karsa skills list|add|remove)
  mcp         Manage MCP servers in config.toml (karsa mcp list|add|remove|enable|disable)
  update      Pull the latest Karsa updates and sync dependencies (karsa update [--check])

Options:
  -h, --help       Show help (also: karsa <command> --help)
  -v, --version    Show the version

Karsa asks before it changes files or runs commands. It is a convenience, not a sandbox.
Files live in ~/.karsa (set KARSA_HOME to use another folder).
`;

type Command = (args: string[], deps: CliDeps) => Promise<number>;

const COMMANDS: Record<string, { run: Command; help: string }> = {
  setup: { run: setupCommand, help: SETUP_HELP },
  doctor: { run: doctorCommand, help: DOCTOR_HELP },
  chat: { run: chatCommand, help: CHAT_HELP },
  sessions: { run: sessionsCommand, help: SESSIONS_HELP },
  run: { run: runCommand, help: RUN_HELP },
  trajectory: { run: trajectoryCommand, help: TRAJECTORY_HELP },
  acp: { run: acpCommand, help: ACP_HELP },
  serve: { run: serveCommand, help: SERVE_HELP },
  telegram: { run: telegramCommand, help: TELEGRAM_HELP },
  trust: { run: trustCommand, help: TRUST_HELP },
  skills: { run: skillsCommand, help: SKILLS_HELP },
  mcp: { run: mcpCommand, help: MCP_HELP },
  update: { run: updateCommand, help: UPDATE_HELP },
};

export async function runCli(argv: string[], deps: CliDeps): Promise<number> {
  const [first, ...rest] = argv;
  if (first === undefined || first === "--help" || first === "-h" || first === "help") {
    if (first === "help" && rest[0] !== undefined && Object.hasOwn(COMMANDS, rest[0])) {
      deps.stdout.write(COMMANDS[rest[0]]!.help);
      return 0;
    }
    deps.stdout.write(MAIN_HELP);
    return 0;
  }
  if (first === "--version" || first === "-v" || first === "version") {
    deps.stdout.write(`karsa ${VERSION}\n`);
    return 0;
  }
  if (!Object.hasOwn(COMMANDS, first)) {
    deps.stderr.write(`error: unknown command "${first}". Run \`karsa --help\` for the list.\n`);
    return 2;
  }
  try {
    const home = resolveHome(deps.env, deps.homedir ?? homedir());
    const env = await mergeHomeEnv(home, deps.env);
    return await COMMANDS[first]!.run(rest, env === deps.env ? deps : { ...deps, env });
  } catch (e) {
    if (e instanceof CliError) {
      deps.stderr.write(`error: ${e.message}\n`);
      return e.exitCode;
    }
    // node:util parseArgs reports bad flags with a code starting with ERR_PARSE_ARGS.
    const code = (e as { code?: unknown } | null)?.code;
    if (typeof code === "string" && code.startsWith("ERR_PARSE_ARGS")) {
      deps.stderr.write(`error: ${errorMessage(e)}\nRun \`karsa ${first} --help\` for usage.\n`);
      return 2;
    }
    deps.stderr.write(`error: ${errorMessage(e)}\n`);
    return 1;
  }
}
