// The texts, command-line options and built-in command names of `karsa chat`.

export const CHAT_HELP = `Usage: karsa chat [options]

Starts an interactive session in the current folder. Permission questions are asked here.

Options:
      --allow <x>       Allow a tool by name, or a bash command by prefix, without asking (repeatable)
      --allow-all       Allow every tool call except those marked irreversible, without asking
                        (hard-denied commands are still refused)
      --permission <m>  Permission mode: strict, ask (default), auto-edit, or auto
      --model <id>      Use this model instead of the one in the config
      --engine <e>      Who does the work: karsa (default), claude-cli or acp (see README "Claude engines")
      --mode <m>        minimal (read-only tools only), standard, parallel (concurrent tools), or a [modes.<name>]
      --show-thinking   Show the model's thinking while it works (see also [ui] show_thinking)
      --resume <id>     Continue an earlier session (a session id, or "last"): looked up in
                        this folder first, then in every project; a path works too. It keeps
                        writing to the same log and runs in that session's own folder
      --list            List this folder's sessions and leave (see also: karsa sessions)
      --branch <id>     Start a new session from a copy of an earlier session's log, then chat
                        in the branch; the original is untouched
      --at <seq>        With --branch: copy entries up to this seq instead of the whole log
  -h, --help            Show this help

In the chat:
  /help                 List the commands
  /sessions             List this folder's sessions
  /new                  Start a fresh session in this folder
  /resume [id|last]     Pick an earlier session interactively, or switch to one by id/path
  /compact [what to keep]  Compact the earlier conversation into a summary, freeing the window
  /handoff [focus]      Continue in a new session that starts with a brief of this one
  /skills [subcmd]      List, add (<path|url>), view, or remove user skills
  /mcp [subcmd]         List, add, enable, disable, or remove MCP servers
  /checkpoints          List workspace checkpoints (taken automatically at each prompt)
  /diff [all]           Show what changed since the last prompt (all: since the first checkpoint)
  /undo [--preview] [force|all]
                        Take back what the agent changed in the last prompt; repeat it to go
                        further back (gitignored and secret files are not restored)
  /rewind [n] [chat|files|both]
                        Go back to the start of prompt n (/rewind redo returns)
  /model [id|n|text]    Pick a model of any configured provider (type to search on a terminal,
                        Ctrl+F stars it), or switch by id, number or text; @anthropic opus
                        narrows by provider or vendor
  /model fav|unfav <id>, favs
                        Star a model, unstar it, list the favorites
  /mode, /effort        Show or switch the session mode, the reasoning effort
  /plan [on|off]        Toggle read-only plan mode (mutating tools are blocked)
  /perm [mode]          Set permission mode: strict | ask | auto-edit | auto
  /queue <text>         Queue a follow-up prompt (or /dequeue to cancel queued follow-ups)
  /paste [caption]      Attach an image from your clipboard (also Ctrl+V at the prompt)
  image:<path>          Send an image file (png, jpg, gif, webp), anywhere in the line, or just
                        paste/drag its path: /path/to/shot.png what changed here?
  /exit, /quit          Leave
  Ctrl+C                Stops the running turn or command; at the prompt it leaves

While you chat, Karsa may review the conversation in the background and save what is worth
keeping (memory, skills). See [review] in the config; it can be turned off.
`;

export const CHAT_COMMANDS_HELP = `Commands:
  /help                 Show this list
  /sessions             List this folder's sessions
  /new                  Start a fresh session (clears current context)
  /resume [id|last]     Pick an earlier session (arrow keys on a TTY) or switch by id/path
  /compact [keep]       Compact the earlier conversation into a summary, freeing context
  /handoff [focus]      Start a new session from a brief of this one
  /skills [subcmd]      Manage skills: list | add <path|url> [--force] | view <name> | remove <name>
  /mcp [subcmd]         Manage MCP: list | add <name> <url|cmd...> | enable/disable/remove <name>
  /checkpoints          List workspace checkpoints (automatic at each prompt)
  /diff [all]           Show what changed since the last prompt (all: since the first one)
  /undo [force|all]     Take back the agent's changes of the last prompt (repeat to go further
                        back; --preview only shows; gitignored and secret files are not restored)
  /rewind [n]           Go back to the start of prompt n: conversation and files (/rewind redo)
  /model [id|n|text]    Pick a model of any provider, or switch by id, number or text (@provider)
  /model fav|unfav <id> Star or unstar a model (/model favs lists them, Ctrl+F in the picker)
  /mode /effort         Show or switch the session mode, the reasoning effort
  /plan                 Toggle read-only plan mode (/plan on|off|status)
  /perm [mode]          Set permission mode: strict | ask | auto-edit | auto
  /queue <msg>          Queue a follow-up prompt (/dequeue clears queued follow-ups)
  /paste [caption]      Send an image from your clipboard (also Ctrl+V on TTY; or paste a path)
  /exit                 Leave the chat (also /quit, or Ctrl+C at the prompt)
Alt+Enter or Ctrl+J starts a new line; a pasted block stays one message.
Ctrl+C while the model is working stops that turn; during a command it does not leave the chat.
While a turn runs, /plan, /perm, /help, /queue and /dequeue work; other commands wait for it to end.
Anything else you type is sent to the model (while running in a terminal, lines you type steer the turn).`;

export const CHAT_OPTIONS = {
  allow: { type: "string", multiple: true },
  "allow-all": { type: "boolean" },
  permission: { type: "string" },
  model: { type: "string" },
  engine: { type: "string" },
  mode: { type: "string" },
  "show-thinking": { type: "boolean" },
  resume: { type: "string" },
  branch: { type: "string" },
  at: { type: "string" },
  list: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

/** The chat's built-in slash commands (lower case). */
export const CHAT_COMMAND_NAMES: ReadonlySet<string> = new Set([
  "exit",
  "quit",
  "help",
  "compact",
  "handoff",
  "diff",
  "undo",
  "checkpoints",
  "sessions",
  "new",
  "resume",
  "skills",
  "mcp",
  "plan",
  "perm",
  "queue",
  "dequeue",
  "paste",
]);
