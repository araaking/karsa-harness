# Karsa

Karsa is a small, general-purpose AI agent harness that runs in your terminal. The model is the brain. Karsa gives it hands (read, write and edit files, run shell commands), brakes (it asks before it does anything risky) and a notebook (memory that lasts across sessions).

Karsa will not make a model smarter. What it offers is a small codebase you can read in an afternoon, a free choice of model, a clear permission system, and a memory layer you can switch on, off or replace.

## Status

**Version 0.1. Experimental.**

What works, and is covered by automated tests:

- `karsa chat` (interactive) and `karsa run -p "..."` (one prompt, no questions asked, optional JSON event stream).
- Four tools: `read`, `write`, `edit`, `bash`.
- Two model paths: any OpenAI-compatible Chat Completions server, and Anthropic.
- Permission rules with a hard deny list, saved "always" answers and unattended mode.
- Optional long-term memory through the [`ingatan`](#memory) provider, or no memory at all.
- A JSONL log for every session.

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
karsa setup                 # asks for memory provider, model provider, model id, and the NAME of the key variable
export MY_API_KEY=...       # or: $env:MY_API_KEY = "..." in PowerShell. Use the name you gave to setup.
karsa doctor                # checks Bun, config, key variable, shell and memory
karsa chat                  # interactive session in the current folder
karsa run -p "list the TODO comments in src"    # one prompt, no questions
```

`karsa setup` never stores your key. It stores the **name** of the environment variable that holds it.

Useful flags: `--allow <tool-or-command-prefix>` (repeatable), `--allow-all`, `--model <id>`, and for `run` also `--json`. Run `karsa <command> --help` for the full list.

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
| `[bash] shell` | auto-detected (Git Bash on Windows) | Path of the shell |
| `[bash] timeout_s` | `120` | Default time limit of one command |
| `[bash] max_timeout_s` | `600` | Highest limit the model may ask for |
| `[bash] env_passthrough` | `[]` | Variable names that are kept in the shell's environment even though they look secret |
| `[memory] provider` | `"ingatan"` | `"ingatan"` or `"none"` |
| `[memory.ingatan] command` | `"ingatan"` | Executable of the memory program |
| `[memory.ingatan] env` | none | Extra environment variables for the memory program (a table of strings) |
| `[[permissions.rules]]` | none | `action`, `resource` (`*` wildcards) and `effect` (`allow`, `deny` or `ask`); see below |
| `[pricing."<model-id>"]` | built-in table for known models | `input`, `output` (USD per million tokens, required), `cache_read`, `cache_write` (optional) |

The shell the model uses never sees your API key: environment variables whose names contain `KEY`, `SECRET` or `TOKEN` are removed, and the variable named by `api_key_env` is removed whatever it is called.

## Permissions

> **This is a convenience guard, NOT a sandbox.**
> Karsa reads the text of a command to decide whether to ask you. It cannot see what a program really does. A command that looks harmless can still do harm, an approved command runs with all your rights, and the checks can be fooled. Do not run Karsa on a machine or in a folder where a mistake would be a disaster, and do not rely on it to contain an untrusted model. Use a container or a virtual machine for that.

Every tool call goes through the same decision order. The first rule that matches wins:

1. **Hard deny.** A short list of catastrophic commands is always refused, even with `--allow-all`: recursive forced `rm` of `/`, `~` or a drive root, `mkfs`, `dd if=`, `format <drive>:`, `diskpart`, `shutdown`/`reboot`, a fork bomb, writing to a disk device, and the Windows equivalents (`rd /s`, `del /s`, `Remove-Item -Recurse` on a drive root or home). The check also looks inside `bash -c "..."` and similar wrappers.
2. **Deny rules** from `[[permissions.rules]]`.
3. **Allow rules** from the config, and the `--allow` and `--allow-all` flags. Later rules in the config override earlier ones.
4. **Saved "always" answers** for this project.
5. **Built-in allows:** reading files inside the project folder, a small read-only list of shell commands (`ls`, `pwd`, `cat`, `head`, `tail`, `wc`, `grep`, `rg`, `which`, `git status`, `git diff`, `git log`, `git show`) when none of their arguments is an absolute path, starts with `~`, contains `..` or expands a variable, and memory tools that cannot destroy data.
6. **Otherwise: ask.**

Files that look like secrets (`.env`, `.env.*`, `*.pem`, `*.key`, SSH private keys, `.npmrc`, `credentials*`, and similar) never ride on the built-in allows: reading them always asks. (`.env.example` and its siblings are fine.) Recursive or glob reads such as `grep -r x .` can still reach such files, so this is a guard, not a guarantee.

Other rules:

- A shell command with an operator (`;`, `|`, `&`, `>`, `<`, `$(`, a backtick or a newline) never matches an allow-by-prefix rule, so it always asks.
- **"Always" answers.** In `karsa chat`, you can answer *allow once*, *always* or *reject*. For `bash`, "always" saves the command prefix (two words for tools like `git`, `npm`, `bun`; for example `git status`). For `write` and `edit`, it saves "this tool inside this project folder". "Always" is not offered for commands with shell operators or for tools marked irreversible. Saved answers live in `permissions.json` (see below).
- **`--allow <tool-or-prefix>`** allows a tool by name (`--allow write`) or a shell command by prefix (`--allow "npm test"`). Repeat it as needed.
- **`--allow-all`** allows everything except hard-denied commands and irreversible tools (such as `ingatan_forget`), which need an explicit `--allow <tool>`.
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

Valid providers in v0.1 are `ingatan` and `none`. With `none` there is no memory prompt, no memory tools and no memory process. If the memory provider cannot start, the session carries on without memory and warns you.

Things to know about `ingatan`:

- Karsa identifies itself to the memory system as the agent `karsa` (it sets `INGATAN_AGENT=karsa` for every process it starts, and never sets `INGATAN_BUSINESS`).
- `karsa setup` may write a **`.ingatan.toml`** file in your project folder (only when the folder has no memory identity yet, and only after warning you). Other tools that use `ingatan` in that folder, and that do not fix their own agent name, will pick up the business and agent from that file. It belongs in your `.gitignore`.
- **Conversation recording** needs an `ingatan` build that has the `episode capture` command. Karsa checks for the command and, if it is missing, skips recording and prints one warning per run. Memory tools and the session brief work without it.

## Files on disk

Karsa keeps its files in `~/.karsa`. Set the environment variable `KARSA_HOME` to use another folder.

| Path | Content |
|---|---|
| `config.toml` | Your configuration |
| `sessions/<project>/<timestamp>_<id>/session.jsonl` | The session log: one JSON event per line, with a header that carries `"version": 1` |
| `sessions/<project>/<timestamp>_<id>/outputs/` | Full output of shell commands that was too long to show to the model |
| `projects/<project>/permissions.json` | The "always" answers saved for one project |

Karsa writes nothing into your project folder, except the `.ingatan.toml` described above.

**Session logs are plain text and contain file contents and command output.** Anything the model read or a command printed is in there. Treat the folder like a place where secrets can end up. Your API key is not written to the log by Karsa, but a command that prints a secret will be.

## Limitations

- **No context compaction.** A session stops with a clear message when the context is nearly full (about 85% of the window, if the window is known). Start a new session to continue.
- **No session resume.** Old sessions are logged, not reloaded.
- No sub-agents, no web UI, no TUI, no images, no MCP client for arbitrary servers, no skills.
- Thinking text from models is not displayed. For Anthropic, thinking blocks are kept and sent back unchanged, as the API requires.
- The Anthropic path uses a small hand-written HTTP client, not the official SDK.
- **Not yet run against a real provider by the authors of this version.** The adapters are tested against recorded wire formats and a local fake server. The manual script `scripts/smoke-llm.ts` exists so that you can check your own provider and key (see Development).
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
- `tools`, `permissions`, `memory` and `prompt` may import `core` and `config`, never each other and never `cli`.
- Only `cli` imports `cli`, wires everything together and touches the terminal.
- `core` and `llm` never use `console`, `process.stdout`, `process.env`, ANSI codes or `.karsa` paths. The word `ingatan` may appear only in `src/memory/ingatan/` and `src/memory/index.ts`.

`AGENTS.md` repeats these rules for coding agents.

Manual smoke test against a real provider (not part of `bun test`; it needs your key in the variable you name):

```
bun run scripts/smoke-llm.ts --provider anthropic|openai-compat --model <id> --key-env <ENV_NAME> [--base-url <url>]
```

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
