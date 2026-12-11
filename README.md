# Karsa

Karsa is a small, general-purpose AI agent harness that runs in your terminal. The model is the brain. Karsa gives it hands (read, write and edit files, run shell commands), brakes (it asks before it does anything risky) and a notebook (memory that lasts across sessions).

Karsa will not make a model smarter. What it offers is a small codebase you can read in an afternoon, a free choice of model, a clear permission system, and a memory layer you can switch on, off or replace.

## Status

**Version 0.4. Experimental.** (See [CHANGELOG.md](CHANGELOG.md) for what changed, release by release.)

What works, and is covered by automated tests:

- `karsa chat` (interactive) and `karsa run -p "..."` (one prompt, no questions asked, optional JSON event stream).
- Four tools: `read`, `write`, `edit`, `bash` — plus, by default, a `subagent` tool that delegates one bounded task to a fresh agent.
- Two model paths: any OpenAI-compatible Chat Completions server, and Anthropic.
- Permission rules with a hard deny list, a static shell scan, saved "always" answers, session grants and unattended mode.
- Optional long-term memory through the [`ingatan`](#memory) provider, a generic `mcp` provider for any MCP memory server, or no memory at all.
- A JSONL log for every session, with [context compaction](#context-compaction) instead of stopping when the window fills up.
- New in 0.4: everything that was still open — [modes and sub-agents](#modes-and-sub-agents), the [`karsa sessions`](#resuming-a-session) command with branching, a [web UI](#web-ui-karsa-serve), a [Telegram bot](#telegram-bot-karsa-telegram), images in prompts and tool results, optional thinking display, a fuller ACP implementation (client fs/terminal delegation, modes/models/config options, delete), MCP servers over HTTP/SSE, and a generic MCP memory provider.
- New in 0.3: [`karsa acp`](#use-karsa-from-an-acp-client), Karsa as an Agent Client Protocol agent for editors and UIs (Zed, troupe), including MCP servers handed over by the client.
- New in 0.2: [skills](#skills) (reusable instructions the model loads on demand), a [background review](#background-review-self-improvement) that saves what is worth keeping, [`karsa chat --resume`](#resuming-a-session) and [`karsa trajectory export`](#exporting-a-session-as-a-trajectory).

What has been checked, and where: the whole thing is tested on **Windows 11 with Git Bash**. The end-to-end tests run the real CLI against a local fake of the OpenAI streaming API, not against a real provider. Other platforms (Linux, macOS) have not been tested at all. The code avoids Windows-only APIs, but that is a hope, not a result.

## Prerequisites

- [Bun](https://bun.sh) (developed with 1.4.5).
- On Windows: [Git for Windows](https://git-scm.com/download/win). Karsa runs shell commands through Git Bash.
- One API key in an environment variable (or none, for a local server that needs no key).
- Only for the default memory provider: [`uv`](https://docs.astral.sh/uv/) and the `ingatan` program (`uv tool install ingatan`). You do not need them if you run with memory off.

## Install from source

```
git clone <this repository>
cd karsa-harnes
bun install
```

Run it in one of two ways:

```
bun run src/cli/main.ts <command>     # from the repository folder
bun link                              # makes a `karsa` command available (uses the "bin" entry of package.json)
karsa <command>
```

The examples below use `karsa`.

## Quick start

```
karsa setup                 # asks for the memory provider and a provider preset, then picks the model from the provider's list
export MY_API_KEY=...       # or: $env:MY_API_KEY = "..." in PowerShell. Use the name you gave to setup.
karsa doctor                # checks Bun, config, key variable, shell and memory
karsa chat                  # interactive session in the current folder
karsa run -p "list the TODO comments in src"    # one prompt, no questions
```

`karsa setup` never stores your key. It stores the **name** of the environment variable that holds it.

Interactively, setup starts with provider presets (Anthropic, OpenRouter, OpenAI, DeepSeek, local Ollama/LM Studio, or custom). A preset fills in the base URL and the conventional key variable name; setup then fetches the provider's model list (`GET …/models`) and you pick a model by number. Typing a model id is only the fallback, for the custom preset or when the list cannot be fetched.

Useful flags: `--allow <tool-or-command-prefix>` (repeatable), `--allow-all`, `--model <id>`, for `chat` also `--resume <id|last>`, and for `run` also `--json`. Run `karsa <command> --help` for the full list.

Non-interactive setup, for scripts:

```
karsa setup --yes --memory none --provider openai-compat --model <id> --base-url <url> --key-env MY_API_KEY
```

## Two ways to reach a model

The config file is `config.toml` in the Karsa home folder (see [Files on disk](#files-on-disk)).

**OpenAI-compatible** (OpenAI, OpenRouter, DeepSeek, Ollama, and others that copy the Chat Completions wire format). `base_url` is required and must include the version path:

```toml
[llm]
provider = "openai-compat"
model = "<model-id>"
base_url = "https://openrouter.ai/api/v1"
api_key_env = "OPENROUTER_API_KEY"
```

**A local server with no key.** Leave the variable name empty. Karsa then sends no `authorization` header:

```toml
[llm]
provider = "openai-compat"
model = "<model-id>"
base_url = "http://localhost:11434/v1"
api_key_env = ""
```

**Anthropic.** `base_url` is optional, `api_key_env` is required:

```toml
[llm]
provider = "anthropic"
model = "<model-id>"
api_key_env = "ANTHROPIC_API_KEY"
```

If Karsa does not know the context window of your model, the guard that stops a session before the context fills up is off, and Karsa warns you. Set `context_window` to turn it on. Cost is shown as "unknown" for models without a known price; add a `[pricing."<model-id>"]` table to fix that.

## Configuration reference

Every key of `config.toml`. Unknown keys are an error, so a typo is caught early.

| Key | Default | Meaning |
|---|---|---|
| `[llm] provider` | required | `"openai-compat"` or `"anthropic"` |
| `[llm] model` | required | Model id |
| `[llm] base_url` | required for `openai-compat`; none for `anthropic` | API base URL (`http://` or `https://`) |
| `[llm] api_key_env` | `""` (required for `anthropic`) | NAME of the environment variable that holds the key. Empty means no key is sent |
| `[llm] context_window` | built-in table for known Anthropic models, else unknown | Tokens; enables the stop at about 85% of the window |
| `[llm] max_tokens` | unset (Anthropic uses 64000; OpenAI-compatible sends no limit) | Output limit per model call |
| `[llm] max_tokens_param` | `"max_tokens"` | Name of the output-limit field: `"max_tokens"` or `"max_completion_tokens"` (OpenAI's newer models) |
| `[llm] effort` | unset (nothing is sent) | Anthropic only: `low`, `medium`, `high`, `xhigh` or `max` |
| `[llm] auto_cache` | `true` | Anthropic only: top-level automatic prompt caching |
| `[llm] eager_input_streaming` | `true` | Anthropic only: stream large tool inputs as they are generated |
| `[llm] anthropic_version` | `"2026-10-21"` | Value of the `anthropic-version` header |
| `[llm] connect_timeout_s` | `180` | Seconds to wait for the server to start answering (response headers), per attempt. A timeout is retried like a network error. `0` turns the limit off |
| `[llm] idle_timeout_s` | `300` | Longest silence, in seconds, allowed between two pieces of a streamed answer. When exceeded the request is stopped with an error (not retried). `0` turns the limit off |
| `[limits] max_turns` | `50` | Model calls allowed for one prompt |
| `[limits] max_cost_usd` | unset | Stop when the known cost reaches this (greater than 0) |
| `[limits] parallel_tools` | `false` | Run one turn's approved tool calls concurrently (permission questions stay sequential). The `parallel` mode turns this on |
| `[bash] shell` | auto-detected (Git Bash on Windows) | Path of the shell |
| `[bash] timeout_s` | `120` | Default time limit of one command |
| `[bash] max_timeout_s` | `600` | Highest limit the model may ask for |
| `[bash] env_passthrough` | `[]` | Variable names that are kept in the shell's environment even though they look secret |
| `[memory] provider` | `"ingatan"` | `"ingatan"`, `"mcp"` (any MCP memory server, see [Memory](#memory)), or `"none"` |
| `[memory.ingatan] command` | `"ingatan"` | Executable of the memory program |
| `[memory.ingatan] env` | none | Extra environment variables for the memory program (a table of strings) |
| `[memory.mcp] command` / `args` / `env` | command required for the `mcp` provider | The generic provider's server command line and extra environment |
| `[memory.mcp] context_tool` | unset | Optional tool called once per session for the `<memory-context>` block |
| `[memory.mcp] tool_prefix` | `"memory"` | Prefix of the exposed memory tools (`<prefix>__<tool>`) |
| `[[permissions.rules]]` | none | `action`, `resource` (`*` wildcards) and `effect` (`allow`, `deny` or `ask`); see below |
| `[pricing."<model-id>"]` | built-in table for known models | `input`, `output` (USD per million tokens, required), `cache_read`, `cache_write` (optional) |
| `[skills] enabled` | `true` | The `<skills>` index, the `skill_view` and `skill_manage` tools and the one prompt line about skills. `false` removes all three |
| `[review] enabled` | `true` | The [background review](#background-review-self-improvement). `false` turns it off completely |
| `[review] memory_interval` | `10` | Review memory after this many prompts that ended normally. `0` turns memory review off |
| `[review] skill_interval` | `10` | Review skills after this many tool-calling model calls (in prompts that ended normally). `0` turns skill review off |
| `[review] max_iterations` | `8` | Model calls one review may make |
| `[review] on_exit` | `true` | One last review when `karsa chat` ends |
| `[review] exit_timeout_s` | `60` | Seconds `karsa chat` waits for that review (or for one already running) before it gives up. `0` skips the review at exit |
| `[review] model` (and `provider`, `base_url`, `api_key_env`, `context_window`) | unset (main model) | Run reviews on their own model/provider instead of the chat model |
| `[review] curator_interval` | `5` | Every Nth skill review becomes a curator run that consolidates the skill library. `0` turns the curator off |
| `[compaction] enabled` / `threshold_fraction` / `keep_recent` | `true` / `0.85` / `20` | [Context compaction](#context-compaction): replace the older history with a summary at this fraction of the window, keeping this many newest messages verbatim |
| `[mode] default` | `"standard"` | Session mode when no `--mode` flag is given: `minimal`, `standard` or `parallel` |
| `[ui] show_thinking` | `false` | Stream the model's thinking to the terminal (and as ACP thought chunks) |
| `[subagent] enabled` / `model` / `max_turns` | `true` / main model / `10` | The `subagent` delegation tool |
| `[telegram] token_env` / `allowed_chat_ids` / `allowed_user_ids` / `cwd` | `"TELEGRAM_BOT_TOKEN"` / `[]` / `[]` / current folder | [Telegram bot](#telegram-bot-karsa-telegram) settings |

The shell the model uses never sees your API key: environment variables whose names contain `KEY`, `SECRET` or `TOKEN` are removed, and the variable named by `api_key_env` is removed whatever it is called.

## Permissions

> **This is a convenience guard, NOT a sandbox.**
> Karsa reads the text of a command to decide whether to ask you. It cannot see what a program really does. A command that looks harmless can still do harm, an approved command runs with all your rights, and the checks can be fooled. Do not run Karsa on a machine or in a folder where a mistake would be a disaster, and do not rely on it to contain an untrusted model. Use a container or a virtual machine for that.

Every tool call goes through the same decision order. The first rule that matches wins:

1. **Hard deny.** A short list of catastrophic commands is always refused, even with `--allow-all`: recursive forced `rm` of `/`, `~` or a drive root, `mkfs`, `dd if=`, `format <drive>:`, `diskpart`, `shutdown`/`reboot`, a fork bomb, writing to a disk device, and the Windows equivalents (`rd /s`, `del /s`, `Remove-Item -Recurse` on a drive root or home). The check also looks inside `bash -c "..."` and similar wrappers. Right after it, a static **shell scan** blocks the download-and-run shapes outright — output piped into an interpreter (`curl … | sh`) and redirections onto secret-looking files — even over a config allow rule or `--allow-all`. Other suspicious shapes (command substitution, `find -exec`, `xargs`, `sudo`, redirections or deletions outside the folder, and similar) still ask, but are never offered "always" or a session grant, and the question is marked `[shell scan: …]`.
2. **Deny rules** from `[[permissions.rules]]`.
3. **Allow rules** from the config, and the `--allow` and `--allow-all` flags. Later rules in the config override earlier ones.
4. **Saved "always" answers** for this project.
5. **Session grants:** "allow this tool for the rest of this session" (see below). They never override 1 or 2, and they come after 3 and 4.
6. **Built-in allows:** reading files inside the project folder (and, in `karsa acp`, inside ACP `additionalDirectories`), a small read-only list of shell commands (`ls`, `pwd`, `cat`, `head`, `tail`, `wc`, `grep`, `rg`, `which`, `git status`, `git diff`, `git log`, `git show`) when none of their arguments is an absolute path, starts with `~`, contains `..` or expands a variable, `skill_view`, `skills_list`, and memory tools that cannot destroy data. (`skill_manage`, which changes your skills, asks like `write` does — and a *delete* asks every time: no "always", no session grant and no `--allow-all` covers it, though an explicit `--allow skill_manage` or a config rule still can.)
7. **Otherwise: ask.**

Files that look like secrets (`.env`, `.env.*`, `*.pem`, `*.key`, SSH private keys, `.npmrc`, `credentials*`, and similar) never ride on the built-in allows: reading them always asks, and a session grant does not cover a call that touches one (`read`, `write`, `edit`, or a shell command that names one). (`.env.example` and its siblings are fine.) Recursive or glob reads such as `grep -r x .` can still reach such files, so this is a guard, not a guarantee.

Other rules:

- A shell command with an operator (`;`, `|`, `&`, `>`, `<`, `$(`, a backtick or a newline) never matches an allow-by-prefix rule, so it always asks.
- **Answers in `karsa chat`.** Each question offers numbered choices and letters: `y` allow once, `a` always, `s` this session, `n` reject. The prompt lists exactly the letters that are offered for that call. *Always*: for `bash`, "always" saves the command prefix (two words for tools like `git`, `npm`, `bun`; for example `git status`). For `write` and `edit`, it saves "this tool inside this project folder". "Always" is not offered for commands with shell operators or for tools marked irreversible. Saved answers live in `permissions.json` (see below).
- **Session grants.** *Allow all bash commands for this session* (or *Allow write for this session*, and so on) allows that one tool, including shell commands with operators, until you leave the session. It is kept in memory only, is never written to `permissions.json`, and a new session starts without it. It is offered for every question except tools marked irreversible (never), and it does not apply to calls that touch secret-looking files, to hard-denied commands or to your deny rules. In `karsa acp` the same option is offered (one ACP session is one Karsa session).
- **`--allow <tool-or-prefix>`** allows a tool by name (`--allow write`) or a shell command by prefix (`--allow "npm test"`). Repeat it as needed.
- **`--allow-all`** allows everything except hard-denied commands and irreversible tools (such as `ingatan_forget`), which need an explicit `--allow <tool>`. It is the existing way to skip all questions for a whole session: `karsa chat --allow-all`.
- **`karsa run` is unattended.** It cannot ask, so anything that would ask is denied, and the model is told. Use `--allow` to let it do more.

## Memory

The default memory provider is **ingatan**, a separate program that Karsa talks to over MCP. It gives the model `ingatan_recall` and `ingatan_remember` (and a few more) and puts a short brief of what is known at the start of each session.

Turning memory off, or switching:

```
karsa setup --memory none        # write a config with memory off
karsa setup --memory ingatan     # set it up again
```

or set it in `config.toml`:

```toml
[memory]
provider = "none"
```

Valid providers are `ingatan`, `mcp` (any MCP memory server, see below) and `none`. With `none` there is no memory prompt, no memory tools and no memory process. If the memory provider cannot start, the session carries on without memory and warns you.

**Generic MCP memory (`provider = "mcp"`).** Karsa can use any MCP stdio server you already have as its memory:

```toml
[memory]
provider = "mcp"

[memory.mcp]
command = "my-memory-server"
args = ["serve"]
# env = { SOME_TOKEN = "..." }      # optional
# context_tool = "brief"            # optional: called once per session for the context block
# tool_prefix = "memory"            # optional (default "memory")
```

The server's tools become `memory__<tool>` (the prefix is configurable), with `readOnlyHint`/`destructiveHint` honoured like everywhere else. There is no episode capture: the model saves through the tools when it chooses to. `karsa setup --memory mcp` offers to type the command once and tests the connection; you still write it into `[memory.mcp]` yourself, so later runs find it.

Things to know about `ingatan`:

- Karsa identifies itself to the memory system as the agent `karsa` (it sets `INGATAN_AGENT=karsa` for every process it starts, and never sets `INGATAN_BUSINESS`).
- `karsa setup` may write a **`.ingatan.toml`** file in your project folder (only when the folder has no memory identity yet, and only after warning you). Other tools that use `ingatan` in that folder, and that do not fix their own agent name, will pick up the business and agent from that file. It belongs in your `.gitignore`.
- `karsa setup` runs `ingatan doctor` and stops only when a check Karsa depends on fails (`python`, `fts5`, `config`, `database ...`, `data folder`). A failing check about something else, such as `capture` (the hook capture of other tools like Claude Code), is shown as a warning with its detail and setup carries on; `karsa doctor` reports it as `warn` too. The real gate is the memory server test (`recall` and `remember` must be offered).
- **Conversation recording** needs an `ingatan` build that has the `episode capture` command. Karsa checks for the command and, if it is missing, skips recording and prints one warning per run. Memory tools and the session brief work without it.

## Skills

A skill is a folder with a `SKILL.md`: instructions for a kind of task ("how we write release notes", "how to deploy this site"). The model sees only a list of names and one-line descriptions, and loads the full text with the `skill_view` tool when a skill fits the task. That keeps the prompt small however many skills you have.

Where skills live (highest priority first; the same name in both: the project one wins):

1. `<project>/.agents/skills/<name>/SKILL.md`: skills that belong to a project. Karsa only reads them.
2. `~/.karsa/skills/<name>/SKILL.md` (`$KARSA_HOME/skills`): your own skills.

The format:

```
---
name: release-notes
description: How this team writes release notes
---
Step 1: collect the merged pull requests since the last tag.
...
```

- `name` and `description` are required, each on one line (values may be quoted). Other keys are ignored.
- `name` is lowercase letters, digits and hyphens (at most 64) and must equal the folder name. `description` is at most 1024 characters.
- Other files in the skill folder (for example `references/api.md`) are loaded on demand with `skill_view(name, file_path)`.
- A skill that breaks these rules is skipped with a warning; it never stops Karsa.
- The list in the prompt is capped at about 8,000 characters (with a note of how many skills were left out).
- Optional conditions in the frontmatter: `platforms: [windows, linux]` (aliases `win32`/`darwin`/`macos` count) and `tools: [bash, read]` hide the skill in sessions where they do not hold — the model does not see such a skill at all, and a gated-out project skill does not shadow your own skill of the same name.

Three tools:

- **`skill_view`** reads a skill or one of its files. It is allowed without asking, and it cannot read outside the skill folder (`..`, absolute paths and links that leave the folder are refused).
- **`skills_list`** lists the skills that apply here (name and description), for when the prompt block is missing or skills changed mid-session. Also allowed without asking.
- **`skill_manage`** creates a skill, patches one (exact single match, like `edit`), writes a supporting file such as `references/notes.md`, deletes one, or imports one from a URL. It asks like `write` does — a delete asks every time (see [Permissions](#permissions)). It writes **only** under `~/.karsa/skills`, never into your project, and it cannot touch project skills. It cannot write `SKILL.md` through `write_file` (so the frontmatter always stays valid). `import_url` fetches one `SKILL.md` file over http/https (at most 512 KB, redirects followed) and creates it under the name in its frontmatter; importing is not a registry — there is no browsing or searching yet.

**Trust.** A skill is an instruction the model will follow in later sessions; read a skill before you rely on it, and treat one the model wrote (see [Background review](#background-review-self-improvement)) like code you did not write. Project skills in `.agents/skills` come with the repository, like `AGENTS.md`: only work in repositories you trust.

`[skills] enabled = false` removes the index, the tools and the line about skills in the system prompt.

## Background review (self-improvement)

While you chat, Karsa can look back over the conversation and save what is worth keeping: facts in memory, and skills. It is a separate, short model conversation that runs in the background and never takes part in yours.

- **When.** A counter of your prompts (for memory) and one of the model's tool-calling steps (for skills) decide it, 10 each by default. Only prompts that ended normally count. When a counter reaches its interval at the end of a prompt, a review of that kind starts. A review also runs once when `karsa chat` ends (after at least one finished prompt since the last review); Karsa then waits up to 60 seconds for it and tells you on stderr. Press Ctrl+C to skip it.
- **What it can do.** It sees roughly the last 24 messages in full (long tool results are cut to 2,000 characters) plus older turns as a short summary (capped, so a long session stays small). Its tools are `read` (inside the project folder), the skill tools and the memory tools that cannot destroy data. It has no `write`, `edit` or `bash`, and anything that would ask you a question is refused (except `skill_manage`, which it may use). Memory review only happens when a memory provider is active; skill review only when skills are on. Every Nth skill review (default 5, `[review] curator_interval`) is instead a **curator** run: it looks over the whole skill library and consolidates it — merging duplicates, patching what went stale, deleting what is redundant (your own skills only). You can also give reviews their own model with `[review] model`.
- **At most one at a time.** A new prompt from you cancels a review that is still running; it is tried again later.
- **What you see.** After a review that saved something, one line on stderr, such as `[review: ingatan_remember x2, skill_manage create foo | $0.0031]`. A review that finds nothing is silent. In `chat` the line never lands in the middle of an answer.
- **Where it is logged.** Each review has its own log, `sessions/<project>/<timestamp>_<id>/reviews/<n>.jsonl`, and the session log gets one `review/run` entry per review.
- **It costs money.** Every review is extra model calls (up to `review.max_iterations`, with a short history), at the same model and price as your chat. That is why the intervals are long. It is on by default.
- **`karsa run` never starts a review.** It is meant to be short and scripted.
- **Turning it off.** `[review] enabled = false` turns it off. `memory_interval = 0` or `skill_interval = 0` turns off one kind; `on_exit = false` keeps only the periodic reviews.

```toml
[review]
enabled = false
```

What a review saves is whatever the model decided was reusable. **Safety note:** a skill is an instruction the model will follow in later sessions, and anything the model read during the conversation (a file, command output, a web page fetched with `bash`) can steer what a review writes. Treat a new skill like code you did not write: after a `[review: skill_manage ...]` notice, look at `~/.karsa/skills` and delete what you do not want. Skim the memory itself now and then, too.

## Resuming a session

```
karsa chat --resume last         # the newest session (this folder first, then every project)
karsa chat --resume <session-id> # the id is in the session folder name: <timestamp>_<id>
karsa sessions                   # list sessions of every project, newest first
karsa sessions --resume <id>     # continue one in the chat
karsa sessions --branch <id>     # start a new session from a copy of its log, then chat in it
karsa sessions --branch <id> --at <seq>   # copy only up to that log entry
```

Karsa rebuilds the conversation from the session log and carries on in the same log with the same id. An id is looked up in the current folder first, then in every project; a session resumed from another folder runs in its own folder. `karsa chat --list` and `/sessions` inside the chat list the current folder's sessions. A **branch** is a new session folder whose log starts as a copy of the original's prefix (its header records `parentId` and `branchFromSeq`); the original is untouched. A log that was cut off in the middle of a tool call (a crash) is repaired: the call is answered with an "interrupted" result. A last line that was only half written is dropped. Cost and context use carry on from where they were. The memory brief and the project instructions are not added a second time; they are already at the start of the restored conversation. Inside the chat, `/compact` compacts the history on demand (see [Context compaction](#context-compaction)).

## Exporting a session as a trajectory

```
karsa trajectory export last                       # one JSON line, ShareGPT style, on stdout
karsa trajectory export <session-id> --out t.jsonl
karsa trajectory export path/to/session.jsonl --format messages
```

`sharegpt` (the default) writes one JSON line: `{"conversations": [{"from": "system"|"human"|"gpt"|"tool", "value": ...}], "model", "session_id", "completed", "timestamp"}`. Tool calls appear in `gpt` turns as `<tool_call>{"name":...,"arguments":...}</tool_call>` and their results in `tool` turns as `<tool_response>...</tool_response>`. Model thinking blocks are left out; the session context (environment, instructions, memory brief, skills list) stays in the first `human` turn because that is what the model saw. `messages` writes one JSON document with the replayed messages. The log is only read, never changed. **Secrets are masked by default** (API keys, tokens, passwords, PEM blocks and similar shapes become `[REDACTED]`; pass `--no-redact` to copy everything as logged). The export still contains file contents and command output, so read it before you share it.

## Use Karsa from an ACP client

`karsa acp` runs Karsa as an [Agent Client Protocol](https://agentclientprotocol.com) (ACP v1) agent: JSON-RPC 2.0 on stdin and stdout, one message per line. An editor or UI that speaks ACP (Zed, troupe) starts it as a subprocess and talks to it; you do not type into it yourself.

**Zed** (`settings.json`):

```json
{
  "agent_servers": {
    "Karsa": {
      "command": "bun",
      "args": ["run", "<path to this repository>/src/cli/main.ts", "acp"]
    }
  }
}
```

After `bun link` (or any install that puts `karsa` on your PATH) the command is just `{"command": "karsa", "args": ["acp"]}`.

**troupe**: add a custom agent in "Custom ACP Agents" with the same command and arguments.

Karsa reads `~/.karsa/config.toml` once at start. Run `karsa setup` first (the model, its key variable and the memory provider are chosen there). If the config or the API key variable is missing, the agent still starts and answers `initialize`, but every `session/new` fails with a message that says what is wrong; the same text is written to stderr.

What is supported:

- `initialize`, `authenticate` (a no-op: no auth methods are advertised), `session/new`, `session/prompt`, `session/cancel`, `session/update` and `session/request_permission`.
- `session/load` (the whole history is replayed to the client, then the conversation goes on in the same log), `session/resume` (no replay), `session/list` (sessions of one folder, or of every project when the client sends no folder; newest first, 50 per page), `session/close` and `session/delete` (closes the session and removes its log folder).
- `session/set_mode`, `session/set_model` and `session/set_config_option`: modes (`minimal`/`standard`/`parallel`), models (the config model plus your `[pricing]` models) and a `thinking` on/off option, with `current_mode_update`/`current_model_update` notifications. New/load/resume responses carry `modes`, `models` and `configOptions`.
- Text, `resource_link`, embedded text resources and **images** in prompts. Audio and binary resources are refused.
- Streamed text, tool calls (`pending`, then `in_progress` once permission is given, then `completed` or `failed`), `plan_update`s from sub-agent work, a `usage_update` with the context size and the cost when both are known, and a `compaction_update` when the history is compacted. Thinking is sent as `agent_thought_chunk` only when the `thinking` config option (or `[ui] show_thinking`) is on.
- `additionalDirectories` in `session/new`/`load`/`resume`: reads inside those folders need no permission question (they are also named in the session's `<environment>` block). An unstable `systemPrompt` field, when sent, replaces the static system prompt (the memory guidance is still appended).
- Permission questions go to the client with Karsa's own options (allow once, always allow, allow the tool for this session, reject; the session option has the kind `allow_always` and the id `allow_session`, with its scope in the name). "Always" answers are saved per project in `permissions.json`, just like in `karsa chat`. An answer Karsa does not recognise, a cancelled question or an error counts as "no".
- The background review and memory work as in `karsa chat`: `session/close` (and the end of input) runs one last review in the background, bounded by `review.exit_timeout_s`. Review notices and warnings go to stderr, never to stdout.
- Closing stdin ends the agent (exit code 0) after it has cancelled running prompts and closed every session.

**The client's files and terminal.** When the client advertises `fs.readTextFile`/`writeTextFile`, the `read`/`write` tools run over ACP (`fs/read_text_file`, `fs/write_text_file`) instead of on Karsa's disk — useful when the editor owns the workspace. When it advertises `terminal: true`, `bash` runs in the client's terminal (`terminal/create`, `wait_for_exit`, `output`, `kill`, `release`) with the configured bash timeouts. Without those capabilities, the local tools are used as always.

**MCP servers from the client.** ACP clients can hand an agent MCP servers in `session/new` (and `load`/`resume`). Karsa connects to `stdio`, streamable-HTTP and SSE servers: stdio ones are started without a shell (on Windows a `.cmd`/`.bat` launcher such as `npx` runs through `cmd.exe`, as the MCP client library does it), with your environment minus the model API key variable plus the `env` entries of that server, in the session's folder; remote ones get the headers the client supplied. Their tools show up as `mcp__<server>__<tool>`. They are **not allowed by default**: each one asks first, like any tool Karsa does not know, and "always allow" remembers the tool name for the project. A tool the server marks `destructiveHint: true` is treated as irreversible (it always asks, and "always" is not offered). A server that fails to start is skipped with a warning on stderr. Background reviews never get these tools.

Limitations of the ACP front-end:

- Only the methods above. Incoming `fs/*`/`terminal/*` *requests to the agent* are not a thing (those are client methods the agent calls).
- Tested with scripted clients and a fake model, not (yet) by hand with Zed or troupe, and not against a real provider.
- The session `cwd` must be an absolute path. A session is found by its id inside the folder it was created in.

## Modes and sub-agents

Every session runs in one of three **modes** (`karsa chat/run --mode`, `[mode] default`, or ACP `session/set_mode`):

- **`standard`** (default): all tools, executed in order.
- **`parallel`**: all tools, but the approved calls of one model turn run concurrently (permission questions are still asked one by one, in order). `[limits] parallel_tools = true` gives you the same thing without the mode.
- **`minimal`**: only read-only tools are offered (`read`, `skill_view`, `skills_list`, read-only memory/MCP tools) — good for look-around sessions where the model cannot change anything.

The **`subagent`** tool delegates one self-contained task to a fresh agent with its own conversation: same tools and gate (a sub-agent never gets the `subagent` tool itself, so it is one level deep), a bounded number of model calls (`[subagent] max_turns`, default 10, optionally on `[subagent] model`), and no session log of its own. Its final answer comes back as the tool result. In ACP its progress shows up as `plan_update`s. Turn it off with `[subagent] enabled = false`.

## Context compaction

When the last model call has used about 85% of the context window (if the size is known), Karsa no longer stops: it replaces the older part of the conversation with a short summary and carries on, keeping the newest messages (default 20) verbatim. The summary is built locally from the history (no extra model call, so it costs nothing and replays exactly), which makes it cruder than a model-written summary — detail can be lost. Tune it with `[compaction]` (`enabled`, `threshold_fraction`, `keep_recent`), or compact on demand with `/compact` in the chat. Set `enabled = false` to get the old behaviour back (stop at the limit). If even the kept tail plus the summary does not fit, Karsa still stops with the old clear message.

## Web UI (`karsa serve`)

```
karsa serve                      # http://127.0.0.1:8787
karsa serve --port 9000 --token mysecret
```

A small single-page UI: session list (every project), chat with streamed events over Server-Sent Events, and permission questions answered with buttons. It binds loopback by default; `--token` (or the `KARSA_WEB_TOKEN` env var) requires the `x-karsa-token` header for API calls — and is **required** for any non-loopback `--host` (the server refuses to start otherwise). Loopback binds also reject non-loopback `Host`/`Origin` headers, so a web page you visit cannot drive the UI through your browser. The `?token=` query form works only for the page itself and the event stream, never for API calls.

## Telegram bot (`karsa telegram`)

```
[telegram]
token_env = "TELEGRAM_BOT_TOKEN"
allowed_chat_ids = [123456789]
allowed_user_ids = [123456789]   # group chats also require the sender to be listed here
```

Long polling (no webhook, no public server). Allowed chats get a full chat session each: prompts, permission questions as messages (reply with a number or `y`/`a`/`s`/`n`), and `/new`, `/sessions`, `/resume <id>`, `/compact`, `/cancel`, `/help`. Chats that are not allowed get one reply telling them their chat id (so you can copy it into the config) and nothing else; in a whitelisted **group**, only senders listed in `allowed_user_ids` may talk (every member otherwise shares the group chat id). The bot token is read from the environment variable named by `token_env`, never from the config file.

## Files on disk

Karsa keeps its files in `~/.karsa`. Set the environment variable `KARSA_HOME` to use another folder.

| Path | Content |
|---|---|
| `config.toml` | Your configuration |
| `skills/<name>/SKILL.md` | Your skills (see [Skills](#skills)); `skill_manage` writes here |
| `sessions/<project>/<timestamp>_<id>/session.jsonl` | The session log: one JSON event per line, with a header that carries `"version": 1` (and the system prompt) |
| `sessions/<project>/<timestamp>_<id>/outputs/` | Full output of shell commands that was too long to show to the model |
| `sessions/<project>/<timestamp>_<id>/reviews/<n>.jsonl` | The log of each background review |
| `projects/<project>/permissions.json` | The "always" answers saved for one project |

Karsa writes nothing into your project folder, except the `.ingatan.toml` described above. (Project skills in `.agents/skills` are yours; Karsa only reads them.)

**Session logs are plain text and contain file contents and command output.** Anything the model read or a command printed is in there. Treat the folder like a place where secrets can end up. Your API key is not written to the log by Karsa, but a command that prints a secret will be.

## Limitations

- **Compaction is crude** (see [above](#context-compaction)): the summary is built locally, so fine detail from early in a long session can be lost. Sessions whose kept tail alone fills the window still stop with a clear message.
- **Steering is core-only for now.** `Agent.steer()`/`followUp()` exist and are tested, but neither `karsa chat` nor ACP exposes a way to send a steering message while a turn runs (the chat reads a line only between prompts).
- **The background review is unproven against a real model.** It is tested with scripted models only. How good the skills and memories it writes are depends entirely on your model; check what it saved. It costs extra model calls, and a review you did not wait for is cancelled when you type the next prompt.
- Skills: importing from a URL fetches a single `SKILL.md`; there is no registry to browse. The prompt lists at most about 8,000 characters of skills.
- No TUI. Images work in prompts (ACP, chat `image:<path>`), MCP tool results and both adapters, but the `read` tool itself still only reads text. MCP servers can be given to `karsa acp` sessions (stdio, HTTP, SSE); `chat`/`run` still cannot be handed arbitrary MCP servers (the generic `mcp` *memory* provider is the exception).
- Thinking is displayed only when you ask for it (`[ui] show_thinking`, `--show-thinking`, or the ACP `thinking` option). For Anthropic, signed thinking blocks are kept and sent back unchanged, as the API requires; unsigned ones are dropped on the way out.
- The Anthropic path uses a small hand-written HTTP client, not the official SDK.
- **Not yet run against a real provider by the authors of this version** (one OpenAI-compatible provider was exercised by hand once; see `docs/PLAN.md`). The adapters are tested against recorded wire formats and a local fake server. The manual script `scripts/smoke-llm.ts` exists so that you can check your own provider and key (see Development).
- Windows 11 with Git Bash is the only tested platform.

## Development

```
bun install
bun test                # the whole test suite, including the end-to-end tests
bun run typecheck       # tsc --noEmit
```

Every test uses temporary folders (`KARSA_HOME` and `INGATAN_HOME` are always pointed at a fresh temp folder); tests never touch your real `~/.karsa` or `~/.ingatan`. The end-to-end tests in `test/e2e/` start the real CLI as a subprocess against a scripted local fake of the OpenAI streaming endpoint. The ones that use the real `ingatan` program are skipped with a message when it is not on your PATH.

Architecture rules, enforced by `test/architecture.test.ts`:

- `core` imports only `core` and `llm/types`; `llm` and `config` import nothing else from the project.
- `tools`, `permissions`, `memory`, `prompt` and `skills` may import `core` and `config`, never each other and never `cli`.
- `review` imports only `core` (and `llm/types`); the review agent factory, tools and gate are injected by `cli`.
- `acp` (the ACP protocol layer) imports only `core` and itself, and may not use `process`, `console`, `readline`, ANSI codes or `ingatan`; `mcp` (the generic MCP client) imports `core` and `config`, like the other tier-mates. Only `cli` imports `acp` and `mcp`.
- Only `cli` imports `cli`, wires everything together and touches the terminal.
- `core` and `llm` never use `console`, `process.stdout`, `process.env`, ANSI codes or `.karsa` paths. The word `ingatan` may appear only in `src/memory/ingatan/` and `src/memory/index.ts` (so never in `skills` or `review`).

`AGENTS.md` repeats these rules for coding agents.

Manual smoke test against a real provider (not part of `bun test`; it needs your key in the variable you name):

```
bun run scripts/smoke-llm.ts --provider anthropic|openai-compat --model <id> --key-env <ENV_NAME> [--base-url <url>]
```

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
