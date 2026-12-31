// `runCli`: argument routing. Returns the exit code; never calls `process.exit`.

import { homedir } from "node:os";
import pkg from "../../package.json";
import { resolveHome } from "../config/paths";
import { CliError, errorMessage, type CliDeps } from "./deps";
import { mergeHomeEnv } from "./store/env-file";

export const VERSION: string = pkg.version;

export const MAIN_HELP = `karsa ${VERSION}: a small, general-purpose AI agent for your terminal.

Usage: karsa <command> [options]
       \`karsa\` alone, on a terminal, starts the chat (same as \`karsa chat\`).

Commands:
  setup       Choose the memory provider and model, and write the config
  doctor      Check that everything is in place
  chat        Chat with the agent in this folder (karsa chat --resume last continues the last one)
  sessions    List earlier sessions, resume one, or branch one (karsa sessions --resume last)
  run         Run one prompt without asking questions (karsa run -p "...")
  stats       Tokens and cost of past prompts, per day, model and surface (karsa stats)
  trajectory  Export a session as training data (karsa trajectory export <session>)
  acp         Run as an Agent Client Protocol agent for an editor or UI (Zed, troupe)
  serve       Start the web UI (karsa serve --port 8787)
  telegram    Run the Telegram bot (needs [telegram] in the config)
  perm        Say what the permission rules decide for a command (karsa perm test "...")
  trust       Trust this folder's AGENTS.md and project skills (karsa trust [--revoke] [folder])
  skills      List, add, remove skills, or undo curator snapshots (karsa skills list|add|remove)
  mcp         Manage MCP servers in config.toml (karsa mcp list|add|remove|enable|disable)
  eval        Run offline replay or live evaluation cases (karsa eval <dir> --replay|--live)
  estop       Engage or inspect the emergency stop switch (karsa estop [status|resume])
  schedule    Run due scheduled jobs or inspect schedule status (karsa schedule tick|status)
  update      Pull the latest Karsa updates and sync dependencies (karsa update [--check])

Options:
  -h, --help       Show help (also: karsa <command> --help)
  -v, --version    Show the version

Karsa asks before it changes files or runs commands. It is a convenience, not a sandbox.
Files live in ~/.karsa (set KARSA_HOME to use another folder).
`;

type Command = (args: string[], deps: CliDeps) => Promise<number>;
type CommandEntry = { run: Command; help: string };

const COMMANDS: Record<string, () => Promise<CommandEntry>> = {
  setup: async () => {
    const m = await import("./commands/setup");
    return { run: m.setupCommand, help: m.SETUP_HELP };
  },
  doctor: async () => {
    const m = await import("./commands/doctor");
    return { run: m.doctorCommand, help: m.DOCTOR_HELP };
  },
  chat: async () => {
    const m = await import("./frontends/chat/chat");
    return { run: m.chatCommand, help: m.CHAT_HELP };
  },
  sessions: async () => {
    const m = await import("./commands/sessions");
    const startChat: Command = async (args, deps) => (await import("./frontends/chat/chat")).chatCommand(args, deps);
    return { run: (args, deps) => m.sessionsCommand(args, deps, startChat), help: m.SESSIONS_HELP };
  },
  run: async () => {
    const m = await import("./commands/run");
    return { run: m.runCommand, help: m.RUN_HELP };
  },
  stats: async () => {
    const m = await import("./commands/stats");
    return { run: m.statsCommand, help: m.STATS_HELP };
  },
  trajectory: async () => {
    const m = await import("./commands/trajectory");
    return { run: m.trajectoryCommand, help: m.TRAJECTORY_HELP };
  },
  acp: async () => {
    const m = await import("./frontends/acp/acp");
    return { run: m.acpCommand, help: m.ACP_HELP };
  },
  serve: async () => {
    const m = await import("./frontends/web/web");
    return { run: m.serveCommand, help: m.SERVE_HELP };
  },
  telegram: async () => {
    const m = await import("./frontends/telegram/telegram");
    return { run: m.telegramCommand, help: m.TELEGRAM_HELP };
  },
  perm: async () => {
    const m = await import("./commands/perm");
    return { run: m.permCommand, help: m.PERM_HELP };
  },
  trust: async () => {
    const m = await import("./commands/trust");
    return { run: m.trustCommand, help: m.TRUST_HELP };
  },
  skills: async () => {
    const m = await import("./commands/skills");
    return { run: m.skillsCommand, help: m.SKILLS_HELP };
  },
  mcp: async () => {
    const m = await import("./commands/mcp");
    return { run: m.mcpCommand, help: m.MCP_HELP };
  },
  eval: async () => {
    const m = await import("./commands/eval");
    return { run: m.evalCommand, help: m.EVAL_HELP };
  },
  estop: async () => {
    const m = await import("./commands/estop");
    return { run: m.estopCommand, help: m.ESTOP_HELP };
  },
  schedule: async () => {
    const m = await import("./commands/schedule");
    return { run: m.scheduleCommand, help: m.SCHEDULE_HELP };
  },
  update: async () => {
    const m = await import("./commands/update");
    return { run: m.updateCommand, help: m.UPDATE_HELP };
  },
};

/** Help kept in a file of its own, so that asking for it does not load the command. */
const LIGHT_HELP: Record<string, () => Promise<string>> = {
  chat: async () => (await import("./frontends/chat/chat-help")).CHAT_HELP,
};

/** Stands in for the command on `--help`, where it would only print this. */
const helpEntry = (help: string): CommandEntry => ({
  help,
  run: async (_args, deps) => {
    deps.stdout.write(help);
    return 0;
  },
});

export async function runCli(argv: string[], deps: CliDeps): Promise<number> {
  // `karsa` alone on a terminal starts the chat; with either end piped it prints the help.
  const bare = argv.length === 0 && deps.stdin.isTTY === true && deps.stdout.isTTY === true;
  const [first, ...rest] = bare ? ["chat"] : argv;
  if (first === undefined || first === "--help" || first === "-h" || first === "help") {
    if (first === "help" && rest[0] !== undefined && Object.hasOwn(COMMANDS, rest[0])) {
      const light = LIGHT_HELP[rest[0]];
      deps.stdout.write(light ? await light() : (await COMMANDS[rest[0]]!()).help);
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
    // Only on its own: with anything beside it, the command's parser has the say.
    const light = rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h") ? LIGHT_HELP[first] : undefined;
    const load = light ? async () => helpEntry(await light()) : COMMANDS[first]!;
    const [env, entry] = await Promise.all([mergeHomeEnv(home, deps.env), load()]);
    return await entry.run(rest, env === deps.env ? deps : { ...deps, env, shellEnv: deps.env });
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
