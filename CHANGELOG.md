# Changelog

All notable changes to Karsa Harness are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/), and versions follow the milestones in
[docs/PLAN.md](docs/PLAN.md). The package version is `0.5.0-dev` (private, unpublished);
entries are keyed by commit until the first release.

## [Unreleased]

### Changed — a turn that always ends, a calmer desktop app, a smaller engine

- Karsa Desktop: a session no longer stays busy, with what was typed left unsent, after a turn that ends without
  `turn_result` (one another client started with `wait:true`, or a finished background sub-agent); the app asks the
  engine after 2 to 4 s. Default settings and use do not reach this.
- Karsa Desktop, while an answer streams: 14.9 % CPU instead of 18.3 % (median of 4 runs on a Mac, screen locked).
- Karsa Desktop, minimized and working without output: 0.95 % CPU (1 run) instead of 1.7 and 2.3 %. The spinner turns
  once a second while the window is minimized or covered (covered: not tried).
- The engine executable is 75.5 MB instead of 144.3 MB, `Karsa.app` 79.1 MB and its DMG 38.0 MB: built without Bun's own
  command line (`--trim`, Bun 1.5, experimental) and minified, identifiers kept. Memory and start-up are the same.
- A full event buffer is no longer copied for each event, nor full job output for each chunk (effect not measured).
- Typecheck, unit and end-to-end tests and `blood check` pass. Details: `docs/perf/karsa-ultra-light-report.md`.

### Changed — a lighter terminal, a slim event stream, a calmer desktop app

- On a colour terminal `karsa chat` writes a streaming answer at most about 30 times a second. The first piece and more
  than 16K held characters go out at once, and any other write sends what was held first. Pipes and `karsa run` are
  unchanged. For 3,000 pieces at 300 a second (fake clock): 302 writes instead of 2,771, the same bytes.
- The composer writes only the rows that changed: 100 keys in a 7-line prompt send 11,270 bytes instead of 118,970.
- `karsa chat --help`, `-h` and `karsa help chat` no longer load the chat (22.9 ms instead of 116.6, median of 10).
- `GET /api/sessions/:id/events?slim=1` (opt-in) leaves out what the bundled clients do not read; the web page and Karsa
  Desktop use it. For 50 synthetic tool turns: 814 KB instead of 2,963 KB. Without it the stream is as before.
- A resumed session no longer keeps its parsed log, or the messages from before a compaction, in memory.
- **Behaviour change:** only the last 20 finished background jobs are kept; asking for an older one says it was dropped.
  Running jobs are never dropped.
- The sessions of one process share one emergency-stop watcher.
- Karsa Desktop: the spinner turns in 12 steps, one every 100 ms, with a timer only while one is on screen. Before, it
  kept the display link running at the screen's rate. One turn takes 1.2 s instead of 1 s.
- Karsa Desktop: pointer, scroll, spinner and clock turns no longer walk the whole conversation, and less of history,
  replies and tool output is copied or held. The engine is checked every 1 s instead of 0.5 s, and a job looks for a
  stop every 0.5 s instead of 0.2 s.
- `blood check` passes; `blood test --skip-tag window` with 0.0.27 on Linux: 350 of 353, the other three need
  `/bin/zsh`. The app was not built or tried on a Mac. Details: `docs/perf/karsa-ultra-light-report.md`.

### Added — one MCP server for several sessions (audit PERF-07)

- `[mcp.servers.<name>] shared = true`: the sessions of `karsa serve` (and Karsa Desktop) that would start a server the
  same way use one process. Off by default, because a server may keep state per connection (a browser tab, a
  transaction). Tools, permissions, limits and warnings stay per session. With six sessions and a small server written
  for Bun: one process and 21 MB instead of six and 128 MB, and a session opens in 2 ms instead of 33 ms.

### Added — an event stream that broke goes on where it was (audit GUI-06)

- `GET /api/sessions/:id/events?after=` numbers its events (`id:`). A client whose connection broke gives the last number
  it got, in `after` or as `Last-Event-ID`, and gets exactly what it missed; a `stream` event says whether that worked
  (`{"resumed":true}`), or that it has to read the history again. The engine keeps up to 1 MB of events per session, for
  30 s after the last such client left. A client that does not send `after` gets the stream as before.
- The web page uses it: a short network loss no longer loses text, and a longer one is said.
- Karsa Desktop uses it too: a turn stays open while its stream reconnects, and goes on without reading the history
  again. When that takes more than a second the status line says "Sambungan ke mesin terputus. Menyambung lagi…".
  `blood test` on Linux: 339 of 342 pass without the two window tests; the other three need `/bin/zsh`.

### Security — a web page cannot quietly write to memory (audit SEC-07)

- **Behaviour change:** once text from the web, an MCP server or `curl`/`wget`/`gh` is in a session, memory tools that
  save ask before they run and show the whole text; `karsa run` denies them and says why. Until then, and for reading
  memory, nothing changes. A "this session" or "always" answer, `--allow <tool>`, config rules and `auto` mode cover it.
- Children share this with their parent, and a resumed session still knows. With an external engine it holds for the
  calls that reach Karsa's permission question.
- The background review and the flush before a compaction are no longer shown the results of web and MCP calls.

### Fixed & Changed — Windows, checked kernels, licence files (audit CI-01, CI-02, CI-04, SEC-06, TOOL-01, TOOL-02)

- Windows: a program is no longer looked up in the project's folder before `PATH`, where a `git.exe` in a repository
  could have run unasked. From reading Bun's source; not reproduced on Windows.
- Children in a worktree: the check that keeps bash out of the main checkout ignores letter case on Windows and macOS,
  and knows `/c/…`, both slashes and `$USERPROFILE` on Windows.
- Windows: stopping the Claude engine ends its whole process tree, not only the `cmd.exe` around it. An engine command
  configured as the path of a `.cmd` or `.bat` file starts now (it was refused with `EINVAL`); a bare `npx` or `claude`
  already did.
- More logins count as secret files: `.credentials.json`, `gh/hosts.yml`, `.codex/auth.json`, `oauth_creds.json`,
  `containers/auth.json`, `.vault-token`, `.my.cnf`, `_netrc`.
- `sh scripts/build-kernels.sh` builds the three WASM kernels and records their hashes and those of their sources in
  `blood/kernels.sha256`; `--check` compares. A unit test fails when a source changed without a rebuild, and a new CI
  job rebuilds the kernels byte for byte.
- `THIRD_PARTY_NOTICES.md` is new; `Karsa.app` and the DMG carry it with `LICENSE`, `NOTICE` and Blood's own notices.
- `.bun-version` pins Bun for CI and `scripts/build-engine.sh`, which refuses another version (`KARSA_ANY_BUN=1` allows it).
- CI: actions are pinned to commits, text files have LF line ends everywhere, and the tests' stand-in programs work on
  Windows. In the first run on GitHub's Windows machine the failures went from 98 to 27. Five of those are about
  processes left running, which Karsa cannot end there yet (BUG-03); the others were fixed after it.

### Changed — Karsa Desktop: long answers, long changes, slow MCP servers (audit BUG-02, BLOOD-01 to BLOOD-03, GUI-05)

- Opening a session no longer fails after 30 s while its MCP servers are still starting.
- A long change is folded to its first five and last three lines, with "N baris disembunyikan · Tampilkan" between
  them; permission cards still show all of it. A count of lines says when the change itself was cut.
- A code block that is still being written is added to instead of being parsed and laid out again, and items that did
  not change are not laid out again. At 3,000 open lines one piece costs 8 µs instead of 476 µs (measured on Linux
  without a window).
- Fixed: the end of a reply could be lost when an earlier, finished reply had the same text so far.
- "Muat pesan lama" loads the history before what is shown, page by page, without moving what is on screen.
- While the engine waits to ask the provider again, the status line says so, with the seconds left.
- `blood check` and `blood test` with 0.0.27 on Linux: 325 of 330 pass; the other five need `/bin/zsh` or a real
  window, and fail there without these changes too. CI runs them now (CI-03). Not tried on a Mac yet.

### Changed — a checkpoint only reads the files that changed (audit PERF-01)

- Every snapshot (two per prompt, plus `/diff` and `/undo`) filled a new git index, so git read and hashed the whole
  workspace each time. A session now keeps its index in the shadow repo (`karsa-index/<session>.v1.index`) and resets it
  to its last snapshot before each use. What a snapshot stores is the same.
- The kept index is only a cache. A missing or damaged one (its checksum is verified), one from a snapshot that failed,
  and files whose date was set back all make the next snapshot read everything, as before. Files changed in the last
  minute are always compared by content.
- It is removed with the session's checkpoints. Old per-session repos work as before.

### Fixed — `/undo` names the files it could not reach (audit BUG-05)

- When a folder had become a symlink out of the workspace, `/undo force`, `/undo all` and `/rewind files … force` skipped
  its files without a word. They are now listed as conflicts; nothing outside the workspace is touched, as before.

### Security — a saved "always" answer no longer covers running any program (audit SEC-01, SEC-02)

- A saved bash prefix such as `git config`, `git rebase`, `python3`, `/bin/bash` or `/usr/bin/git` let every later
  command with that prefix run without a question, including ones that start another program
  (`git config core.hooksPath …`, `python3 -c …`). Such prefixes are not offered any more, and options that name a
  program (`git fetch --upload-pack`, `tar --checkpoint-action`, `rg --pre`, …) ask despite a saved prefix.
- **Behaviour change:** rules already in `permissions.json` are judged the same way. They stay in the file, but their
  commands ask again, and `karsa run` (schedules too) denies them and says why. `--allow "<prefix>"` and
  `[[permissions.rules]]` are not limited.
- An interpreter is saved with its script: `python3 t.py`, not `python3`.
- The check (`src/permissions/saved-prefix.ts`) runs in front of both the WASM kernel and the TypeScript fallback; the
  kernels are unchanged. It is a list of known shapes, not a sandbox.

### Security — secret files in auto mode, revoked rules, the sandbox and `karsa serve` (audit SEC-03 to SEC-06, SEC-08, SEC-09)

- **Behaviour change:** `read`, `write`, `edit` and `apply_patch` on a secret-looking file ask in `auto` mode and with
  `--allow-all`, as `cat .env` already did, and an "always in this project" answer does not cover them. `karsa run
  --allow-all` therefore denies them; `--allow read` (or `write`, …) and config rules still allow them.
- `permissions.json` is read again for every decision: a rule you delete stops counting in sessions that are already
  running and is not written back, and two sessions of one project keep each other's rules. A corrupt file is copied to
  `permissions.json.corrupt` before it is replaced, and one that cannot be read is not overwritten.
- With a `[bash] shell` other than bash, sh or dash the built-in allows and saved prefixes are limited, because the
  check reads commands as bash: `zsh` and `fish` ask for a command with `(`, other shells ask every time.
- The OS sandbox hides more logins (`~/.netrc`, `~/.npmrc`, `~/.git-credentials`, `~/.config/gh`, `~/.kube`,
  `~/.config/gcloud`, …) and, on Linux, `/run/user/<uid>`. Not tried with a real bubblewrap yet.
- A sandbox launcher is tried once before a session relies on it: a `bwrap` that is installed but not allowed to work
  used to fail every command. `karsa doctor` tries it too.
- **Behaviour change:** `karsa serve` on a non-loopback address refuses a token shorter than 16 characters. It warns
  when `--token` is used (the process list shows it) and that the address is plain HTTP.

### Fixed — stream memory, ACP writes, lock takeover, silent kernel failures (audit PERF-12, BUG-01, BUG-06 to BUG-08)

- A model stream no longer keeps every chunk until it ends (52 MB held for a 52 MB stream before, 0.3 MB now).
- `write` through an ACP client refuses a file the model has not read, or that the user changed in the editor since.
- Two processes that find the same abandoned session lock can no longer both take it.
- A native kernel that fails while running is reported once instead of silently falling back.
- A rename that Windows refuses for a moment is retried for small state files too, so an "always" answer is not lost.
- `karsa serve` pings all streams of a session from one timer.

### Changed — faster search, resume and streaming (audit PERF-03 to PERF-06, PERF-08, GUI-01, GUI-08, PI-05)

- `grep` and `glob` test each entry once per ignore rule, compare plain rules (`dist`, `*.log`) without WASM, and read
  files a few at a time. On 8,000 files: 3.9 s to 0.27 s with 40 ignore rules, 1.9 s to 0.2 s with none; the results
  are the same (compared on 400 random folder trees).
- **Behaviour change:** read-only tool calls of one reply run together by default (`[limits] tool_concurrency = "safe"`);
  any other call still runs alone and in its place. `"serial"` brings the old order back.
- Once a conversation holds more than 16 MB of images (base64), the oldest are left out of the request in steps of
  4 MB, with a note in their place. The log and the history keep them.
- Opening a stored session in the web UI and the Mac app reads its log once instead of three times; session lists look
  at 32 logs at a time and remember what the start of an unchanged log said.
- `karsa serve` merges the text deltas of an answer into about thirty events a second; other events are not delayed.
- The web page no longer jumps to the end of the log while you read further up.
- `GET /api/sessions/:id/history` takes `before` (the `omitted` of the previous answer) to page back through a long
  conversation.
- New event `retry` (`attempt`, `max`, `delayMs`, `status`) before each wait for the provider: the terminal and the web
  page show it, and `karsa run --json` prints it.
- A test caps how many source files each command loads at start.

### Added — Karsa Desktop, a Mac app (owner request)

- `blood/karsa_desktop`: a Mac app (macOS 15+, Apple Silicon) written in Blood 0.0.27, with an Indonesian UI:
  first-run setup, sessions per folder with search, streaming markdown, tool lines and diffs, permission and
  `ask_user` cards, model/effort/permission pickers, quit confirmation and engine restart. It runs the engine as
  `karsa serve` on 127.0.0.1 with a token per launch and the login shell's environment (without `BUN_OPTIONS`
  and `BUN_BE_BUN`).
- `sh scripts/build-desktop.sh` makes `dist/Karsa.app` and a DMG, signed ad hoc and not notarized.
  `sh scripts/build-engine.sh <outfile>` makes the engine as one executable that does not load the `.env` or
  `bunfig.toml` of the folder it starts in. It embeds the WASM kernels and `grep` with a regex works in it.
- `karsa serve` flags, off by default: `--allow-setup` (with `/api/setup*`, loopback only), `--ready-file`,
  `--exit-on-stdin-close`, `--full-diffs`.
- `karsa serve` API: `GET /api/state`, `GET /api/events`, a session's history without starting it, its model list
  and `PATCH` of model, effort and permission mode, prompts with `wait: false` and a `turn_result` event, and the
  `scope` of an "always allow" option. The web page is unchanged.
- Changes outside the app: `karsa doctor` prints a `native kernels` line; the line `karsa setup` prints when it
  keeps `[review]` on its old host now names the model too; on a Mac whose `git` is only Apple's stand-in,
  checkpoints are off with one warning; `karsa serve` answers 403 `folder_forbidden` for a folder macOS does not
  let it read.
- Not verified: another Mac, installing a downloaded DMG, VoiceOver, real input devices throughout, real
  providers. Known limits are listed in the README.

### Fixed — keyboard dead in `karsa chat` after a permission question (owner report, Windows)

- The chat now takes the terminal once: raw mode on and one stdin listener from start to exit. The composer, the
  steering line, the menus (permission, `/model`, `/perm`, `/resume`, commands, folder trust) and the line prompts
  read through it, so nothing pauses stdin or switches raw mode between them. `karsa setup` and other commands are
  unchanged.
- Because raw mode stays on, Ctrl+C while nothing is reading (during a slash command or the exit review) is handled
  by the chat itself, with the same effect as before. Keys typed then are not echoed; they arrive at the next prompt
  (an Enter typed then submits the line).
- `KARSA_DEBUG_INPUT=1` logs the input lifecycle to `<home>/logs/input-debug.log` (times, reader, byte counts; never
  what was typed).
- Verified on Linux (a fake console that goes deaf after a pause, and a real pseudo-terminal). **Not verified on
  Windows**: the freeze could not be reproduced here.

### Added — `/model` favorites, providers and search (owner request)

- Favorites: Ctrl+F in the picker, or `/model fav [id|n]`, `/model unfav <id>`, `/model favs` everywhere. A favorite is
  a model on one provider; they are kept in `<home>/model-favorites.json` (`config.toml` is not touched).
- Sections: Favorites, Recently used, then one per configured provider (`[llm]`, then each distinct
  `[[llm.fallback]]` by `provider` + `base_url` + `api_key_env`), an aggregator's by vendor. Each provider's list is
  asked with its own key at its own URL only.
- Picking a model of another configured provider moves the session's client there and keeps the history. Signed
  thinking, opaque blocks and tool-call extras are only sent to the provider that made them (marked `origin` in the
  log); tool ids are made acceptable to the Anthropic API. Refused while a turn runs. Model roles the config names
  stay on the primary provider.
- New log entry `model/switch` (model, provider id and name). A resumed session continues on it; `--model` wins.
  Older logs replay as before. Behaviour change: a `/model` choice now survives `--resume`.
- Search is fuzzy and ranked (exact, prefix, substring, subsequence) with `@provider` / `@vendor` filters. A loose
  match of something typed like a whole id is only suggested.
- Messages now read `Switched to <model> on <provider>.` (was `Model switched to <model>.`).
- Not run against real providers: all tests use fake providers and local servers. Display names from a provider's
  listing are not read; search matches ids, vendors and provider names.

### Added — model picker, plain `karsa`, launcher refresh (owner request)

- `/model` with no argument chooses from a list: a type-to-filter picker in chat on a terminal (and completions
  after `/model `), a numbered list of at most 30 elsewhere (pipes, web, Telegram, ACP, `karsa run`). `/model <n>`
  picks by number, `/model <text>` picks the only match or lists the matches; `/model <id>` and `--force` are as
  before. External engines are unchanged.
- The list: current, configured, used in the last 30 days, then the provider's `GET …/models` (cached 24h in
  `<home>/cache/provider-models.json`, waited for ~3s, then the models.dev entries of that provider, then only
  configured and recent). The cached models.dev catalog now keeps which provider offers what.
- Model listing (also in `karsa setup`) no longer follows redirects, so a key cannot travel to another host.
- `karsa` with no arguments starts the chat when stdin and stdout are terminals; piped, it prints the help.
- `karsa update` rewrites the launcher afterwards (`install.sh --shim-only`, `install.ps1 -ShimOnly`), and when
  there is nothing new but it was started without the launcher's flags. It only touches a launcher of the same
  checkout. The startup warning prints the exact command for the OS.
- An update that brings in this change is still run by the old code: run `karsa update` once more, or the printed
  command, to get the new launcher.
- Not tested on Windows: `install.ps1 -ShimOnly`, including the blank lines it puts in `karsa.cmd` so that
  rewriting the running shim is harmless.

### Added — external engine "Claude (via Claude CLI)" (owner request)

- `[engine] kind = "claude-cli"` / `--engine` on `chat`, `run`, `serve`, `telegram` and `acp` (off by default): the
  user's own, unmodified `claude -p` does a session's work; Karsa keeps the front ends, the session log and resume,
  file checkpoints, the emergency stop, and lends its memory tools and `[mcp]` servers through its own MCP server,
  which also answers Claude's permission prompts. README: "Claude engines".
- Only in trusted folders; no Karsa secrets or Claude credentials in its environment; shared front ends need
  `use_api_key = true`; a one-time notice, repeated by `doctor`.
- Session logs gain `engine` in the header and `engine/rebind` and `engine/result` entries; `karsa sessions`
  marks external sessions. Such sessions cannot be branched.
- Not yet run against the real `claude`: all tests use a stand-in (live check pending).

### Added — external engine "Claude (ACP)" (owner request)

- `[engine] kind = "acp"` / `--engine acp` (off by default): Karsa drives an ACP agent, by default
  `npx -y @agentclientprotocol/claude-agent-acp@0.119.2` (not a dependency), configured in `[engine.acp]`
  (`name`, `command`, `args`, `use_api_key`, `env_passthrough`; `name` may not be "Claude Code"). No system prompt,
  `_meta`, login request, file system or terminal; Karsa's MCP server is passed when the agent takes HTTP MCP.
  Permissions are allow once or reject: the agent's "always allow" is offered only when it has no one-time
  approval, with a notice that later calls of that kind bypass Karsa.
  Resume, else load, else a new session with a notice; `/model` uses the agent's model option. Same trust,
  shared-use and one-time-notice rules as "Claude (via Claude CLI)".
- Both external engines: assistant text, tool arguments, results and diffs are masked by the session redactor, also
  across split stream chunks; tool diffs now reach the front ends, and the terminal shows diffs of any tool that
  reports them.
- `karsa schedule` always runs on Karsa's own engine and says so when `[engine] kind` asks for another.
- Not yet run against the real adapter: all tests use a stand-in agent (live check pending).

### Fixed & Added — last revision round (F1-13, F1-15, F1-20, F2-01, F2-02, F2-03, F2-14, F2-16)

- **User-global and nested instructions** (F1-15). `<home>/AGENTS.md` is loaded before the project's, in
  untrusted folders too (`[instructions] user`, default `true`). `[instructions] nested` (default `false`)
  attaches a subfolder's `AGENTS.md` once when `read`, `write` or `edit` touches a file below it (trusted
  folders only, again after a compaction).
- Fixed in it: `max_chars` under 2,000 was ignored; a user file linking to a secret file was sent to the
  model; nested mode attached both `AGENTS.md` and `CLAUDE.md` of a folder, with no total limit, and never
  reached sub-agents.
- **`/rewind redo` restores the files too** (F2-03), not only the conversation. It never overwrites a file
  changed since the rewind, and a redone rewind can be rewound or undone again.
- **`/mode` and `/effort`** (F1-13) switch the session mode (`minimal`, `standard`, `parallel`) and the
  reasoning effort (`low` … `max`, `off`) from the next request, in chat, web, Telegram and ACP.
- **`karsa eval <dir> --replay | --live`** (F2-01): runs cases (`*.json`: prompt, fixture, recording,
  `allow`, checks) in temporary copies of their fixtures and reports pass or fail, also as JSONL.
- **`[checkpoints] surfaces`** (F2-02; default `["chat"]`) chooses which front ends take workspace
  checkpoints (`run`, `web`, `telegram`, `acp`); `max_untracked_mb` (2) limits what is stored.
- **Deferred MCP tools** (F2-14; `[mcp] deferred = "auto"`, default `"off"`): from `deferred_threshold`
  (20) MCP tools on, the model gets `tool_search` and `mcp_call` instead of every schema.
- **Telegram photos and documents** (F2-16; `[telegram] accept_media`, default `false`, `max_file_mb` 20)
  are saved under `<home>/telegram-inbox/<chat>/` and named in the prompt.
### Security — secret redaction and emergency stop (F1-11, F2-09)

- **Secret redaction** (`[security] redact = "values" | "values+patterns" | "off"`, default `"values"`): the
  values of the configured key variables never reach the model, the session log or a front end, and `edit`,
  `write` and `apply_patch` refuse a new `[REDACTED…]` placeholder.
- **Text added after a tool result was not redacted**: `[verify]` and `post_tool` output, nested `AGENTS.md`,
  a `pre_tool` denial, the stop gate's message and bash's live updates. All are masked now, before they are
  logged or sent. A new placeholder also went through with a lowercase variable name, or into a new file made
  by `apply_patch`.
- **`karsa estop --network` fails closed** (behaviour change): it denies MCP tool calls (the memory server's
  tools included) and `skill_manage import_url`, and where no OS sandbox can cut bash off from the network,
  bash is refused (it used to run with a warning). An ACP client's terminal is refused too.
- A tool frozen while a permission question was open still ran through `mcp_call`. A network stop killed
  background jobs that were already cut off from the network.
- The OS sandbox hides the memory home too. A worktree child started from a repository sub-folder can write
  in its whole worktree.
- The diff an `edit` or `write` sends to an ACP client (and the terminal's diff view) was not redacted; it
  now goes through the session's redactor.
- A network stop covers `[verify]` commands and user hooks too: cut off from the network where a sandbox
  launcher is installed, otherwise not started (one notice; a call guarded by a `pre_tool` hook is denied).

### Added — web tools, off by default (F2-10, K13)

- **`[web] enabled = true` offers `web_fetch`** (a public `http(s)` page as text); `search = "searxng"` or
  `"brave"` adds `web_search`. Defaults: `enabled = false`, `search = "off"` (owner decision K13). A
  SearXNG you configured may be on loopback or the LAN; URLs chosen by the model may not.
- **HTML pages are converted in linear time** (200 KB of `<` took 13 s), and one fetch now has a total
  deadline (60 s, search 30 s), not only an idle timeout.
- **A redirect to another host is no longer followed**, so it cannot reach a host nobody was asked about.
- **“Allow for this session” and “Always allow” on a web call covered every host.** Both are now tied to the
  host (`web_search`: the provider). A saved whole-tool allow for `web_fetch` or `web_search` no longer
  applies, so it is asked again.
- **The search key (`web.api_key_env`) no longer reaches `bash`** and other child processes.
### Added — diff preview, reject with a note, `apply_patch` and anchored edits (F1-01, F1-02, F2-13)

- **Permission questions for `edit`, `write` and `apply_patch` carry a diff** (`[permissions] diff_preview`,
  default on; `diff_preview_lines`, default 200). Every hunk is shown within one budget, omissions are
  counted, secrets are masked by the session's redactor, and large or binary old files still show the new
  content.
- **Reject with a note** (terminal, Telegram, web). The note goes to the model and answers the other calls of
  the same reply only.
- **`apply_patch` and anchored edits**, both off by default (`[edit] patch_models = []`, `anchors = false`)
  until an eval shows they help. Every target of a patch is judged and listed; a delete is never approved by
  `auto-edit`, a saved answer, a session grant or an `edit` rule; an anchored edit replaces exactly the tagged
  lines.

### Fixed — permissions (Phase 1/2 review: findings 1, 2, 18, 23, 30)

- After one reject with a note, every later question of the session was denied.
- The diff preview showed one cut hunk, which could hide added lines; anchored edits and files over 256 KB
  had none.
- `apply_patch` judged and listed only its first file, so a `.git/config` or delete further down slipped
  through.
- With deferred MCP tools, "always allow" on one tool allowed every tool through `mcp_call`, destructive ones
  included. `mcp_call` is now judged as its target (old `mcp_call` answers no longer match).
- A custom mode without the `mcp` group still allowed `mcp_resource_read`.
### Added — background jobs, user hooks, OS sandbox and emergency stop (F2-06, F2-08, F2-09)

- **Background bash jobs** (`[bash] background`, `promote_on_timeout`, `max_jobs`, `ring_kb`; all off or
  unchanged by default). Jobs run under the same sandbox wrapper as foreground bash and are refused under
  `[sandbox] mode = "require"` without one. They are on the forced-exit kill list; stopping one, or closing
  the session, ends its whole process tree, `cmd &` leftovers included. A promoted command keeps its
  full-output file. The `background` parameter is offered only when `background = true`. The `job` tool and
  `subagent_status` no longer ask for permission (they act on what the session itself started).
- **User hooks** (`[[hooks]]`, user config only). Exit `0` passes, `2` denies, any other result is a hook
  failure that blocks only with `fail_closed = true` (default `false`); a timeout kills the whole process
  group. The payload is complete on stdin; the environment copy is marked when it is cut.
- **OS sandbox** (`[sandbox] mode`, default `"off"`, owner decision K5: `auto` warns once, `require`
  refuses bash). Paths that do not exist are left out of the bwrap arguments; the sandbox now has its own
  PID namespace. `karsa doctor` reports the state. Real isolation has not been run yet (no bubblewrap on
  the development machine).
- **Emergency stop** (`karsa estop`). Running sessions kill their background commands; a full stop also
  keeps verify commands and hooks from starting. `--network` cuts bash off from the network where a sandbox
  launcher is installed and refuses bash where none is. The model cannot lift a stop: such commands are denied
  whatever the rules say, and `resume` needs a terminal outside any shell Karsa started.
### Added — sub-agents, agent profiles and custom modes (F1-10, F2-04, F2-05, F2-07)

- **Sub-agent isolation (F1-10).** A child never gets `subagent`, `ask_user`, `skill_manage` or a
  memory-writing tool; `[subagent] deny_tools` denies more. `kind: "explore"` gives read-only tools only.
  A result over `[subagent] max_result_chars` (default 24000, owner decision K8; `0` = none) is cut head and
  tail, with the full text in the session's `outputs/`.
- **Child transcripts and `resume` (F2-04).** `[subagent] persist` (default `true`, as the plan says) keeps
  `subagents/<id>.jsonl` (0600) and offers `resume`, at most `max_resumes` (3) times.
- **Batch and background children (F2-05), both off by default:** `[subagent] batch = true` offers `tasks`
  (up to 8, with `after`); `background = true` offers `background` and `subagent_status`. Limits:
  `max_running`, `max_queued`, `max_wakes`, `stall_idle_s`, `stall_tool_s`, `timeout_s`.
- **Agent profiles and custom modes (F2-07):** Markdown profiles, listed by `/agent`; `[models] fast` /
  `strong`; `[modes.<name>]` with `groups`, `edit_globs`, `model`, `prompt`, `max_turns`, selected with
  `/mode`, `--mode`, `[mode] default`, the web and ACP pickers. `karsa perm test --mode` knows them.

### Fixed — sub-agent defaults, custom modes and profile parsing (final review)

- **An agent profile failed open:** an indented `  groups: read` or a misspelled `edit globs:` was dropped
  and the child got more than intended. Profile frontmatter is now read strictly; such a profile is unusable.
- **Custom modes could not be selected** and their `model`, `prompt` and `max_turns` were ignored.
- **The `subagent` schema offered `tasks`, `background` and `agent` although nothing turned them on.** A
  parameter is now in the schema only when its feature is (`agent`: at least one usable profile). Behaviour
  change: `tasks` needs `[subagent] batch = true`.

### Security — sub-agents, agent profiles and the worktree child (revision of F1-10, F2-04, F2-05, F2-07, F2-18)

- A sub-agent now has the session's secret redactor: its requests, its `subagents/*.jsonl` transcript, the spill file of a long result and a worktree diff are masked like the parent's. It also gets the parent's wall-clock and token limits, repetition guard, project stream rules and `post_tool` hooks, and a stop reason is now said in its result.
- A sub-agent can no longer start background jobs (it has no `job` tool); its bash has no `background` and no promote-on-timeout.
- Agent profiles fail closed: `edit_globs` limits bash to read-only commands (and MCP to read-only tools), an empty `groups` or `edit_globs` list allows nothing, an unknown group or key makes the profile unusable, a profile intersects with the session's `[modes]` restriction instead of replacing it, and a project profile cannot raise `max_turns`. `[modes.<name>] edit_globs` follows the same rules.
- `isolation: "worktree"` is deferred (owner decision K15): off unless `[subagent] worktree = true`, and not in the tool schema otherwise. When on, file tools, bash (and `[sandbox]`), gate, hooks and read-before-edit records work in the worktree; writes outside it are refused; the diff includes new files' contents and commits; the worktree is removed only after the diff was taken.
- The stall watchdog does not count time spent on a permission question, and notices short thresholds. Cancelling the parent stops background children too, and a cancel before a child's first model call no longer lets it run.
- `/btw` can be cancelled (Ctrl+C, or the front end's stop), obeys the cost caps, is written to the spend ledger at once, and works after tool use.
- `/btw` is now off by default (F2-18 deferred, owner decision K15): it is registered only with `[subagent] btw = true`.
- `karsa trajectory export` includes sub-agent transcripts.
### Added — core loop, guards, search and context (F1-03..F1-09, F1-12, F1-14, F1-16, F2-11, F2-14, F2-15)

Everything here is off unless a config key turns it on; `grep` modes and `/context` are simply new.

- `[limits] tool_concurrency = "safe" | "all"` and `max_parallel` (default `"serial"`, 8): read-only calls
  run together, any other call is a barrier; `ask_user` and `todo` never overlap. Log and history keep the
  call order.
- `[limits] length_continuations` (default 0, K6): continue an answer cut off by the output limit.
- `[stop_gate] todos` / `verify = "failed"` / `max_nudges` (off by default, K7): ask for one more turn when
  todos are open or the last verify run failed.
- `[limits] repetition_guard = "abort"`, `max_wall_s`, `max_total_tokens`, `wrap_up_at`, and
  `karsa run --max-time`. A budget stop exits 3. **The token budget counts every token of every call,
  prompt-cache reads and writes included.** Time spent waiting for you (permission questions, `ask_user`)
  does not count against `max_wall_s`.
- The loop guard now remembers across prompts (counters halved); the first call of a new prompt is never
  stopped. Minor JSON defects in tool arguments (trailing comma, raw newline, code fence) are repaired;
  cut-off input is still an error.
- MCP, web, sub-agent and history results are framed as untrusted data; `[security] injection_scan = "warn"`
  (default off) adds a warning on injection-like text.
- `/context` shows what fills the window (memory blocks are their own row). `[debug] trace = true` or
  `KARSA_TRACE=1` writes a request trace (0600, no auth headers or bodies, kept 7 days); a sudden
  prompt-cache miss is reported once.
- `grep` gained `context` (0–5), `output` (`content`, `files`, `count`) and `multiline`, shows long lines
  around the match, and can use ripgrep with `[search] backend = "auto"` (default `"builtin"`).
- `[[verify.rules]]`: per-glob `check` and `format` commands (trusted folders only); only new diagnostics
  are reported. A `read` cut off by the size limits lists the symbols further down (TS/JS, Python, Go, Rust).
- `[sessions] history_tool = true` (default off) offers a read-only `history` search over this project's
  earlier sessions.
- Stream rules: `stream:` / `scope:` / `interrupt:` in `.agents/rules/*.md` (trusted folders only).

### Fixed — review of the Phase 1 and 2 work: core loop, guards and search

- A re-read of a pruned result was refused by the loop guard ("use the earlier one") instead of returned.
- With `parallel_tools`, tools ran before their `tool/call` log entry and start event, and end events came
  only after the whole batch. A crash lost every result of the batch.
- A multiline or long-line `grep` regex ran on the main thread, ignoring Ctrl+C (up to a frozen session).
  A match past 32 KB into a line was not found.
- `[search] backend = "auto"` searched secret files (context lines), the Karsa home, and with
  `include="**"` also `.git` and `node_modules`. ripgrep now matches only the files the built-in walk picks.
- The `history` tool was always offered and auto-allowed, also in `--mode minimal`. It is now opt-in.
- The random id of the untrusted frame made the loop guard miss repeats; tag defusing was quadratic
  (200 KB of `<system ` took 1.9 s) and a forged closing tag passed through.
- An interrupting stream rule fired again on every model call until `max_turns`; a reminder on a final
  answer was dropped (it now arrives with your next message).
- A diagnostic on a shifted line, or with a new timing, was reported as new. `[stop_gate] verify = "failed"`
  was read but did nothing.
- Repetition detection missed tool arguments (JSON `\n`) and took different long rows for a loop. Pathological
  stream-rule patterns are now refused. `/context` counted memory blocks as your messages. Every ranged
  `read` got an outline.
- A permission wait was excluded from `max_wall_s` but an `ask_user` wait was not; the token budget ignored
  cached tokens.
### Fixed — MCP restarts, resources and prompts, memory upkeep (Phase 1/2 revision: F1-19, F2-12, F2-17, F2-19)

- **Stopping Karsa while a lost MCP or memory server was restarting left the new server running.** Closing now
  waits for the restart and closes what it started. Restarts are lazy, capped at 5 per server per session,
  with backoff; a call cut off under way is repeated only when read-only. One helper serves the `[mcp]` client
  and both memory providers.
- **A server's error reply that merely said "connection closed" restarted a healthy server.** Only the
  transport's own state and error codes count now.
- **The MCP SDK logged to the console**, whose debug level writes to stdout (`karsa run --json`, chat). Its
  log now goes nowhere (debug) or to Karsa's warnings.
- **Resources and prompts kept the dead connection after a restart.** They use the live one. Resource errors
  are framed like results. The resources and prompts of servers handed over by an ACP client are no longer
  dropped when a configured server has them too, and those servers get `[security] injection_scan` and
  `[mcp] deferred` like the others.
- **`/<server>:<prompt>` could not be typed** (the colon made it plain text for the model), only previewed,
  and took one `{input}` argument. It now takes the prompt's declared arguments and sends the shown text
  with `--send`. Names, descriptions and text are cleaned of terminal control sequences.
- **`/memory maintain` ran `ingatan sleep --dry-run`, which does not exist.** It shows the read-only
  `ingatan consolidate` preview. The `[memory] upkeep` key, which nothing read, was removed: there is no
  automatic upkeep.
- The pre-compaction memory flush (`[review] memory_flush`, off by default) now is `Reviewer.flush`, with one
  numbering for review logs.
- New: `[sessions] durability = "turn" | "entry" | "close"` (default `"turn"`, as before). Resume reads the
  session log in pieces instead of as one string.
- Cleanup: one glob compiler and one `.gitignore` reader in `shared`; `commands` no longer import a front
  end; `store` and `ui` take only types from the CLI's shared files.
### Fixed & Added — review of Phase 1/2: undo, rewind, checkpoints, models, eval, schedule (F1-13, F1-17, F1-18, F1-20, F1-21, F2-01, F2-02, F2-03, F2-16)

- **`/undo` could revert your edits or delete your files** (BUG-28). It now refuses when a turn has no end
  snapshot (Karsa killed or crashed) and points at `/undo all`; a close no longer drops a queued snapshot; edits
  made while the end snapshot runs are conflicts; a file that existed before the turn without being stored (over
  `max_untracked_mb`, gitignored, a nested repository) is never removed and is listed instead; `--preview`, also
  `/undo all --preview`, lists exactly what would change. `/undo force` after a partial undo goes to the same prompt.
- **`/rewind files` several turns back restored nothing.** It now takes back the agent's changes of every turn
  from that point, keeping your edits made between turns. `/rewind redo` is written to the session log and a new
  prompt disarms it; rewinding to the first prompt sends the session context again; a resumed session keeps the
  cost of the rewound calls; `/checkpoints` uses the numbers of `/rewind`.
- **`/model` accepted any id and kept the old limits.** An unknown id is refused (`--force` overrides); each
  model gets only its own `max_tokens` and effort, also for fallback models; ACP's picker lists every configured
  model. A server that refuses `reasoning_effort` now gets one warning.
- Web, Telegram and ACP sessions that take checkpoints have `/undo`, `/checkpoints`, `/diff` and `/rewind`.
- The shared shadow repo is `git gc`'d after old session refs go, so their space is freed. A lock left by a
  killed git no longer stops checkpoints.
- `[sessions] retention_days` is applied (0, the default, is off: K10); `max_spill_mb` (256) applies while a
  session runs; spill pruning never follows a symlinked `outputs/`.
- `karsa eval` ran replayed tools with no gate, the real HOME and environment, and `--live` never hit its cost
  cap. Tools now pass the unattended gate inside a temporary HOME and a filtered environment; a case can list
  `allow`; `--live` needs a priced model, stops at the cap and counts against the daily/monthly caps.
- `karsa schedule tick` ran `HEARTBEAT.md` on every tick. New `[schedule] heartbeat_every` (default `30m`) and
  `active_hours`, also per job. A task starting with `-` no longer fails to run. Pairing replies are limited to
  one per 10 minutes per chat; reading the pairing file no longer writes it; a revoke cannot be undone by a
  write from another process (pairing stays off by default: K11).
- `karsa update` also refuses when the branch cannot be read (K12: `main` only). `karsa mcp` says where the copy
  of a commented `config.toml` went. The Windows `karsa.cmd` restores the console code page (not run on Windows:
  see docs/LIVE-CHECKLIST.md).

### Fixed — Telegram replies, commands and timeouts (F0-08: BUG-52, BUG-58, IMP-06)

- **`/queue` lost the answer to the running prompt.** Only the last reply of a run was sent. Every prompt and
  queued follow-up now gets its own, in order, as soon as it is done, including one queued during `/compact`.
  A `/queue` sent with nothing running (or while the session is still opening) is now run as the next prompt,
  as in chat, instead of being answered with "Unknown command".
- **A command sent while `ask_user` was waiting became the answer**, or cancelled a question with options
  only. A known command is no longer an answer: `/help` and `/sessions` reply at once, `/queue` queues,
  `/cancel` cancels, and the others say they run after the turn. Other text starting with `/` (a path) still
  answers.
- **A Bot API request that never got a reply held up its chat.** Each request now gives up after 30 s
  (the long poll after 45 s), and request errors no longer risk quoting the URL, which holds the bot token.
  A slow status line no longer builds up a backlog of requests.
### Fixed — small correctness (F0-11: BUG-57, BUG-59, BUG-60, IMP-01)

- **A slash command typed while the model worked was sent to it as text** (terminal chat and web UI), so
  `/plan on` or `/perm ask` did nothing just when you wanted to tighten things. `/plan`, `/perm`, `/help`,
  `/queue` and `/dequeue` now run mid-turn (the web UI has `/plan` only); other commands are answered with
  a message. Only plain text steers the turn. A line that starts with an existing path is still text.
- **The loop guard took `v1/a.ts` and `v2/a.ts` for the same failing call.** Digits are kept in `path` and
  paging arguments and in words that name a file; ids and timestamps are still ignored.
- **A spending cap that could not be checked let the prompt run without one.** It now refuses the prompt,
  or ends it before the next model call, and says why.
- **A runaway regular expression in `grep` froze the UI and Ctrl+C.** Regex matching now runs in its own
  process, stopped by an abort or after 10 seconds of matching, with the partial result and a note.
### Security — process and secret hygiene (F0-09: BUG-53, BUG-54, IMP-04)

- **Stdio servers could leave processes running after Karsa stopped.** A launcher with something running
  in the background left it alive: for the memory server on every close, and for it and the MCP servers of
  `[mcp]` or an ACP client after a failed handshake. Closing now ends the whole process tree in all cases.
- **Trajectory export masks eight more secret shapes:** Twilio `SK…` keys, Discord bot tokens,
  `X-…-Auth` headers, `mysql -pSECRET`, URL passwords containing `/`, short `Bearer` tokens with a digit,
  unquoted `password:` phrases that start a line, and bare AWS secret access keys; also URL passwords with
  no user (`redis://:password@host`). It is still best effort:
  a bare 40-character base64 value may be masked although it is no key, and a few real keys may pass.
- **A variable mapped into an MCP server with `env = { X = "env:NAME" }` reached the model's shell and the
  other MCP servers.** `NAME` is now hidden there, as with `headers`, and its value is masked in ACP errors.
  `bash.env_passthrough` cannot bring it back. System variables (`PATH`, `HOME`, …) are not hidden.
### Fixed — ACP v1 conformance (F0-10: BUG-55)

- **Strict ACP clients could drop the mode and model pickers.** Config options went out as `type: "enum"`,
  which v1 does not have. They are now `select`, with a `category` (`mode`, `model`, `thought_level`).
- Every change of mode, model or thinking is followed by `config_option_update` with the full list.
  `current_model_update`, which v1 does not have, is no longer sent. `session/set_model` and the `models`
  field stay for older clients.
- A model outside the configured list (`--model`) was shown as the current value of a picker that did not
  offer it. It is now one of the options and can be picked again after switching away.
- `compaction_update` now carries a `compactionId` and goes only to a client that advertised
  `session.compaction`.
- A client that advertised `session.notices` also gets a session's warnings (a skipped MCP server, an
  untrusted folder) as `notice` updates. stderr still gets them.
- `elicitation/create` now says `mode: "form"` and is used only when the client advertised
  `elicitation.form`. A client that advertised `elicitation: {}` is now asked with
  `session/request_permission`.
### Fixed — setup and key handling (F0-12: BUG-63, BUG-66, BUG-67, IMP-25, IMP-30)

- **`karsa setup` could send an API key to a new host.** A new `--base-url` kept the old `api_key_env`, and
  `anthropic` with another base URL took `ANTHROPIC_API_KEY`. A key variable is now reused only for the same
  endpoint (a preset's own URL still takes its variable). **Scripts that use `--yes --base-url` may now need
  `--key-env`**; interactive setup asks without a default.
- The same could happen to `[review]` and `[[llm.fallback]]` entries with a key variable of their own and no
  `base_url`: they followed the new one. Setup now writes the old base URL (for `[review]` also the old model)
  into them and prints one line each. A session warns about such a section in a hand-edited config.
- A key that setup had saved in `<home>/.env` counted as "already set", so a wrong or rotated key could not
  be replaced. Setup now offers to paste a new one (Enter keeps it). Older duplicate lines of that variable
  are removed, so the new value is the one read.
- Ctrl+C did nothing at the text prompts. Ctrl+C, Ctrl+D, SIGTERM and SIGHUP now cancel setup (exit 130)
  without writing `config.toml`, and restore the cursor.
- An `http://` base URL to a host other than this machine now gets a warning, at setup and when a session
  starts. It is not blocked.
### Fixed — small CLI and chat bugs (F0-13: BUG-64, BUG-65, BUG-68, BUG-69, BUG-70, BUG-72, BUG-73)

- **An image pasted after some text never reached the model.** Ctrl+V put `image:<path>` at the cursor, but
  only a line that started with it was sent as an image, so the model got a temp path as words. Every
  `image:<path>` in a line is now sent as an image, in order with the text. A later one that names no file
  stays text, and the chat says so.
- Since pasted text can name a file this way, what may be attached is guarded: the chat names each file
  before sending it, and never attaches one that is not really an image, a secret-looking file, one in
  `.git` or Karsa's data folder (clipboard pastes excepted) or one a `read` rule denies, links included.
  The message is then not sent.
- **`karsa sessions` printed escape codes from session titles and folders** (list and `--search`). They are
  now removed, as in the chat.
- **`karsa skills add --force` deleted the old skill before a copy that could fail.** It now copies beside it
  and swaps; on failure the old skill is untouched. A source inside the skill being replaced is refused.
- **`--resume last` took the newest session of any project**, so `karsa run` could go on editing another
  project without a word. It now takes this folder's newest session, and only when there is none the newest
  anywhere, saying `resuming the session from <folder>` (owner decision K1). A session folder without a log
  (an image pasted and never sent) is passed over instead of failing with "Cannot read the session log";
  `trajectory export last` too.
- **`karsa mcp add` dropped options and replaced servers silently.** `--env` with `--url` and `--transport`
  without it are refused, and an existing name needs `--force`. In chat, `/mcp add` refuses an existing name
  and any option.
- **Ctrl+C during `/diff`, `/undo` or `/skills add <url>` left the chat.** A running command now counts as
  busy: read-only ones and URL imports are cancelled, `/undo` finishes.
- A folder next to your home folder whose name starts the same (`/home/alice2`) was shown as `~2`.

### Fixed — stale-file checks per agent and partial reads (F0-07: BUG-51, IMP-05)

- **A sub-agent's or review's read could let the main agent overwrite your edit.** All agents of a session
  shared one record of what had been read. Read a file, edit it yourself, let a sub-agent or the background
  review read it, and the main agent's next `write` replaced your change without complaint. Each agent now
  has its own record, in ACP client-file-system sessions too. An agent can no longer change a file only
  another agent has read, and of two sub-agents writing one file, the second is told to read it again.
- **`write` could replace text the model had never seen.** Reading a few lines with `offset`/`limit`
  counted as reading the whole file. `write` now refuses a file read only in part (or with a cut line);
  reading the rest allows it, and `edit` works as before.

### Fixed — blank tool results (F0-06: BUG-50)

- **A tool that failed with a blank message could stop a session for good on Anthropic.** The request carried
  `is_error: true` with no content, which the Messages API is expected to refuse (not yet tried against the
  real API), and the result stayed in the history. It now sends `(no error output)`. Only the request
  changes: the session log keeps what the tool said, so affected sessions work again when resumed.
- OpenAI-compatible providers: an empty tool result, assistant reply or message now goes out with a short
  placeholder. A failed result with no text no longer looks like a success with no output.
- An MCP result that is only whitespace now counts as no content.

### Fixed — memory auto-recall (F0-05: BUG-48)

- **Auto-recall went silent once a fact had been shown.** Karsa sent `skip_served` as a list of fact ids;
  `ingatan` takes a boolean, answered with an error, and Karsa dropped that without a word. With a fact in
  the session brief this was every prompt. It now sends `skip_served: true`: the server keeps the list.
- A recall adds a block only when the reply holds a fact or a document excerpt, not just ids already shown.
- Facts the model may not have are asked for in full again, once: after a compaction, a cancelled prompt, a
  recall that ran out of time, or a block cut to `recall_budget_tokens`.
- An error reply to auto-recall is now reported, once per session.
- The `ingatan` brief is still sent only once; after a compaction its facts come back through recall when a
  prompt matches them.

### Fixed — project context after a compaction (F0-04: BUG-47)

- **The first compaction dropped the environment block, the project's `AGENTS.md` and the skills index for
  the rest of the session.** Every compaction (automatic, after a context overflow, and `/compact`) now
  reads the session context again and puts it in front of the summary, once. Instructions, date and skills
  are the current ones, and the summarizer is no longer fed a cut copy of them.
- A `/handoff` session starts from the brief alone and never got that context either; it now gets it with
  its first prompt.
- The `compaction/run` log entry has a new optional `context` field, so a resumed or replayed session
  rebuilds the same request. Older logs replay as before; a session compacted by an older version gets
  its context back at its next compaction.
- `[memory.mcp] context_tool` is now called again at each compaction. The `ingatan` brief is still sent
  only once.
- If the context cannot fit the window even after compacting, the session goes on without it and says so.
- The preview of a resumed chat showed the text of `AGENTS.md` instead of what you typed.

### Security — agent instructions and config, folder trust (F0-03: BUG-49, BUG-71, IMP-29)

**Behaviour that changes:** writing agent instructions or config always asks (and `karsa run` denies it),
bash writes into `.git` or Karsa's data folder always ask, a bash command over 131,072 characters is
refused, and a `$HOME` kept in git no longer covers the folders under it.

- **Edit permission could become code execution** (BUG-49): under `auto-edit`, `auto`, a session grant or
  a saved folder rule the model could write `.agents/mcp.toml` (spawned at the next start in a trusted
  folder), skills, rules, commands or `AGENTS.md` without a question. Writes into any `.agents/` folder,
  `AGENTS.md`, `CLAUDE.md`, the `[instructions] files` and the files they `@import` now offer only *Allow
  once*; no session grant, saved rule, `auto`, `--allow-all` or `--allow` flag covers them, and unattended
  runs deny them. A `[[permissions.rules]]` allow entry opens them (decision K2). Bash commands that name
  them (also through a link or glob) and may change files are asked the same way. This is best effort,
  not a sandbox: a script or `git checkout` can still change these files.
- **Bash could write into `.git` or Karsa's data folder without a question** (same escalation as BUG-49):
  `echo x >> .git/config`, `cp f .git/hooks/pre-commit` or a write into `~/.karsa` ran under `auto`,
  `--allow-all`, a session grant or a saved prefix. They now ask every time and unattended runs deny
  them, like the file tools; a config rule or an `--allow` flag still opens them. Reading (`cat
  .git/HEAD`, `git status`) is unchanged.
- **A bash command longer than 131,072 characters is refused** without being analysed (a 1 MB heredoc
  took several seconds to check); Linux cannot start one that long anyway. Use the `write` tool for long
  text. The body of a heredoc that only goes into a file is no longer read as a list of write targets.
- A project with only `.agents/commands` now gets the trust prompt and the warning (BUG-71).
- **A `$HOME` kept in git was the trust root of every folder without its own `.git`** (IMP-29): such a
  folder is now trusted, and reads its `AGENTS.md`, on its own. **Action needed** if you relied on
  trusting `$HOME`: run `karsa trust` in those folders.

### Security — launcher and environment isolation (F0-01: BUG-61, BUG-62, IMP-23, IMP-24)

**Action needed:** if you installed `karsa` with `scripts/install.ps1`, or `~/.bun/bin/karsa` is a shim
script, run the installer again. `karsa update` does not rewrite shims (`karsa` now warns when it is
started without the flags). Verified on Linux only; Windows and macOS are untested.

- **A repository could run code on any `karsa` command** (BUG-61): Bun loaded the `preload` of the
  working folder's `bunfig.toml` before any Karsa code. Every launcher now starts Bun with
  `--no-env-file --config=…`: the shebang (`env -S`), the `install.sh` shim, and the `install.ps1`
  shims (with the empty `scripts/empty-bunfig.toml`). `install.sh` rewrites older Karsa shims and
  writes a shim where `env` has no `-S`; `install.ps1` removes Bun's own `karsa.exe` / `karsa.bunx`
  launcher (decision K16: `package.json` is unchanged).
- **A repository's `.env` was taken as your environment** (BUG-62): it could redirect the config
  (and your API key) through `KARSA_HOME`, or run code through `BASH_ENV`. It is no longer read.
  **Breaking:** an API key kept in a project `.env` is not picked up any more; export it or put it in
  `<home>/.env`.
- A relative `KARSA_HOME` is refused (IMP-24).
- **MCP servers do not start in an untrusted folder** (IMP-23, decision K3): stdio servers from the
  config, from an ACP client, and the generic memory server start in `<home>/mcp-cwd`, an empty
  folder, unless the folder is trusted or the server says `cwd = "project"` (new key, also
  `[memory.mcp] cwd`). It is a subfolder rather than the Karsa home itself, so that a server never
  loads `<home>/.env` with your keys. The `ingatan` provider still starts in the project.

### Security — read-only bash allow and permission prompts (F0-02: BUG-45, BUG-46, BUG-56, IMP-21)

**Behaviour that changes:** more bash commands ask, and `karsa run` denies what asks. `--allow "<prefix>"` and
a `[[permissions.rules]]` entry cover a command as before. A saved "always" answer, a session grant, `auto`
mode and `--allow-all` no longer cover the two cases marked (all) below.

- **A symlink was followed without asking** (BUG-45): `cat notes.txt` was auto-allowed when `notes.txt`
  pointed at a secret file or out of the folder. File arguments are now resolved and must stay inside the
  working folder (or an additional one) and not be secret. `rg` with a folder as operand asks.
- **Recursive `grep` slipped through** (BUG-46) as `--rec`, `--dir=recurse`, `-d rec`, `-\r` or behind a
  quoted `\"`, and `tail --fol`, `tail +f` were taken as finite. The built-in list is now an allow-list:
  an option that is not on it, spelled in full, asks. So does a command whose words the shell would read
  differently (a stray backslash, an unusual space character).
- **A symlink to a secret also passed those lasting allows** (all): the words of every bash command are
  followed on disk (through globs, `cd`, `env -C` and `..` after a link), and one that reaches a secret file
  asks. The question offers only once or reject when an operand leads to a secret or out of the project, and
  names where each link goes. **Limitation:** a path built by a variable or `$(…)`, a list of names read from
  a file, and a command that walks a folder (`grep -R`, `tar -h`) are not followed.
- **`git diff`, `git log -p`, `git show` printed tracked secrets** (BUG-56, decision K4, all): in a repository
  that tracks a secret-looking file, or whose files cannot be listed, git output with file contents asks.
  The lasting allows include any spelling (`git diff | head`, `git -C sub diff`, `git blame`, `git add -p`).
  `git status`, `git log --oneline` and `--stat` forms of `diff` and `log` stay allowed. **Limitation:** a
  secret that is only in git history is not detected.
- **Permission prompts could be disguised** (IMP-21): bidi controls and zero-width characters are now
  spelled out as `\u{XXXX}` in the question.

### Fixed, Changed & Added — Whole-harness audit (2026-12-21)

**Behaviour that changed (read this when you upgrade)**

- Skill changes made by a background review are no longer used at once. They wait in
  `<home>/skills-pending/` for `karsa skills pending | accept <name> | reject <name>`;
  `[review] auto_accept_skills = true` restores the old behaviour.
- `[review] base_url` that differs from the main one now requires its own `api_key_env` (`""` sends no
  key), so the main provider's key can never go to another host.
- Unknown keys and wrong types in `[memory.ingatan]` and `[memory.mcp]` are errors, like everywhere
  else in the config (`memoryConfigOptions` in `src/memory/index.ts`).
- `karsa serve` always needs a token. Without `--token` or `KARSA_WEB_TOKEN` a random one is made and
  printed in the URL.
- A session that is open in another process is refused at open, not at the first write.
- Permission and trust prompts in the terminal need Enter; a digit only moves the cursor.
- `auto` mode and `--allow-all` ask (and deny unattended) for a bash command that names a secret file.
- Checkpoints older than 14 days, or beyond the newest 20 sessions, are deleted at session start.
- `karsa run` exits with 3 when it stops at a limit and with 130 when it is interrupted (both were 1),
  and `--json` ends with a `{"type":"result",…}` line after `agent_end`.
- Markdown commands named `compact`, `diff` or `handoff` are skipped: those names are built in now.

**Security**

- Git commands in an untrusted folder ask when the repository's config can run programs (hooks,
  `core.fsmonitor`, filters, aliases); command wrappers are unwrapped before the rules are applied
  (`src/permissions/`). Saved "always" prefixes and session grants never cover secret files.
- MCP: secrets of the environment are hidden from servers an ACP client hands over; `env:NAME` values
  are read only from the user's own config; images and schemas are validated and size-capped; the
  process tree of a launcher (`npx`, `uvx`) is killed on close.
- Web UI: strict loopback `Host`/`Origin` check, JSON content type required, CSP and security headers,
  constant-time token comparison.
- Terminal control sequences are removed from model text, tool output, MCP names and skill names
  before they are printed, also when a sequence is split over two stream chunks.
- `import_url` refuses more IPv6 ranges and gives up after 60 s in total.
- Memory instructions ("remember: …") are taken only from the first line of a short prompt, and text
  that looks like a secret is not saved. Memories written by a review carry `[src:review]`.
- Checkpoint repositories are owner-only, never store secret files, and never run the hooks or
  filters of nested repositories.

**Bugs**

- `/undo`: going back twice and then prompting again restored the wrong state; files that were ignored
  when they were made are no longer deleted by an undo of the `.gitignore` that ignored them; file
  bytes are kept exactly (`src/cli/store/checkpoint*.ts`). Closing a session waits up to 2 s for a
  snapshot that is still being written.
- Compaction kept neither the first request nor an earlier summary; an automatic compaction could run
  again on every call. It now aims below 60% of the window and waits for 10% growth.
- Failed, cancelled and empty model calls are counted in the cost; sub-agents share one budget with
  the parent instead of each getting the rest of it.
- A message too large for the window is refused with a clear error before it is sent. Ctrl+C works
  while memory or context is still loading.
- Fallback cooldown errors name the reason; DeepSeek `reasoning_content` is replayed.
- Chat: a multi-line paste stays one message, wide characters and emoji are edited and wrapped by
  their real width, end of input cancels a prompt, SIGTERM/SIGHUP restore the terminal, close the
  session and exit 143/129, and a crash restores the terminal and exits 1.
- `/queue` while nothing runs is a normal turn. `/compact <what to keep>` steers the summary.
- Telegram: one question at a time per chat, a late reply never answers an older question, 429 is
  retried, and a slow turn shows "typing" and a status line.
- ACP: `session/load` waits for a pending close, cancel works during slash expansion, input lines are
  limited to 64 MB, permission questions show the whole command.
- `karsa update` repeats an install that failed before; update and installers use
  `bun install --production --frozen-lockfile`. `karsa mcp` keeps `config.toml.bak`.
- `[verify]` runs once, after the last edit of a batch. Only one permission question or `ask_user`
  is open at a time.
- An oversized `AGENTS.md` keeps whole sections and lists the ones left out instead of being cut in
  the middle.

**Performance**

- Start-up loads only what the command needs, which halves it: `karsa --version` 77 → 32 ms,
  `karsa chat --help` 234 → 117 ms, and memory at start 59 → 40 MB (medians, from source, one Linux
  machine). The MCP SDK loads when a server connects.
  Closure tests in `test/architecture.test.ts` keep it that way.
- Old tool output is pruned in steps of at least 16k tokens that line up with Anthropic cache
  breakpoints, and old long tool arguments are shortened: 876k instead of 1,793k input units in a
  simulated long session with a 200k window.
- `bash` output is condensed before it goes to the model (equal lines, progress bars, numbered
  noise; `[bash] condense`); the full text stays on disk and the last 40 lines of a
  failed command are never folded.
- The web UI streams deltas: 0.1 MB instead of 40.7 MB for a 20 KB answer. Slow browsers get
  backpressure, idle sessions close after 15 minutes, at most 8 are live.
- The session log is fsynced at prompts, turn ends, compactions and close instead of every entry.
- `read` streams files over 1 MB in 64 KB chunks. The `models.dev` registry, the clipboard and memory
  recall (3 s) no longer hold up a prompt; a background review starts after 25 s of quiet.

**Added**

- `karsa run` as a contract for scripts and CI: prompt from stdin (`-p -`), `--resume`, `--max-cost`,
  `--max-turns`, a result line with usage, cost and denied calls, and documented exit codes.
- Spending caps over all sessions (`[limits] max_cost_usd_per_day`, `max_cost_usd_per_month`) and the
  ledger behind them (`<home>/spend/`), reviews and sub-agents included. `karsa stats [--days n]` reads it.
- `/diff [all]` and a line after each turn that changed files; `/handoff [focus]` continues in a new
  session from a brief. `/compact` now also works in the web UI, Telegram and ACP.
- `[notify]`: terminal bell and/or a command when a long prompt ends or a question waits.
- `karsa chat` shows its header and composer at once and connects memory and MCP behind it. A block
  pasted while the model works is one message, and unsent text returns in the next composer.
- Path-scoped project rules: `.agents/rules/*.md` with `paths:` globs, added once to the result of the
  first `read`/`write`/`edit` of a matching file (`src/prompt/path-rules.ts`).
- `CLAUDE.md` as a fallback for `AGENTS.md`, `@file.md` imports, `[instructions] files / max_chars`.
- `karsa perm test [--mode m] [--permission m] [--allow x] "<command>"`: the permission decision and
  its reason, without running anything (exit 0 allow, 3 ask, 4 deny).
- `ask_user` in the web UI; `[mcp.servers.<name>] headers`; `karsa mcp add --env KEY`.
- Chat: Alt+Enter / Ctrl+J for a new line, word keys, `e` to scroll a long command in a question.

**Structure**

- New leaf layer `src/shared/` for code that existed two to five times (atomic writes, process-tree
  kill, terminal text, HTTP bodies, error text). `src/cli/chat.ts`, `session.ts`, `web.ts`,
  `telegram.ts` and `src/config/load.ts` are split into small modules; import rules cover `import()`
  and new folders.
- `src/cli/` is split into `commands/`, `frontends/{chat,acp,web,telegram}/`, `session/`, `store/` and
  `ui/`, and the architecture test keeps their direction. `acp-store.ts` is now `store/session-list.ts`,
  `registry.ts` is `store/models-cache.ts`. Paths in older entries below are the old ones.
- One slash pipeline for every front end (`host.dispatchLine()`, `session/host-commands.ts`).
- The typecheck covers `scripts/` and rejects unused locals and parameters.
- `package.json`: version `0.5.0-dev`, `private`, `engines.bun >= 1.4.5`, scripts `test:unit` and
  `test:e2e`. No new dependencies. Added a CI workflow (`.github/workflows/ci.yml`).

### Changed & Added — Terminal UI redesign (2026-12-21)

- Added shared zero-dependency TUI layout primitives (`src/cli/tui.ts`): live terminal width without
  a 120-column cap, resize subscription, ANSI-safe measurement/truncation/wrapping, horizontal
  input windowing, edge-to-edge hairline rules, split left/right rows, full-width blue selection
  highlight rows, left-bar callouts, and the 4-row half-block pixel **K** header mark.
- Redesigned `karsa chat` header, composer, and slash dropdown (`src/cli/chat.ts`,
  `src/cli/chat-input.ts`): replaced the narrow rounded banner box with the side-by-side logo and
  metadata block, switched the composer rules to full terminal width with resize redraws, added a
  right-aligned live meta row (`session`, then `ctx % · $cost · session`) above the top rule, split
  the footer between colored permission mode badges (left) and model/`cwd` (right), aligned the
  live `/` dropdown in two columns with full-width active highlight and page counter, and aligned
  `/help` output into two columns on pretty TTYs.
- Added an interactive full-width **Folder access** trust prompt on raw-TTY `karsa chat` startup
  when an untrusted folder contains `AGENTS.md`, `.agents/skills`, or `.agents/mcp.toml`
  (`inspectProjectTrustFiles` in `src/cli/session-toolset.ts`): `Trust and continue`,
  `Continue without trusting` (shows a single calm `│ Untrusted folder` callout instead of stderr
  warning spam), or `Exit` (`Esc`). Non-TTY runs keep the existing warning behavior.
- Unified interactive pickers (`src/cli/prompt-ui.ts`) with full-width hairline framing,
  highlight bars, `Esc` cancellation, and resize redraws across permission prompts, `ask_user`,
  `/resume`, `/perm`, `/`, and `karsa setup` (whose banner also uses the new logo header).
- Added a subtle vertical gutter (`│`) to pretty diff blocks and an `onUsageUpdate` callback in
  `src/cli/render.ts` for live composer context/cost display, while leaving non-TTY output plain.
- Added unit and raw-TTY tests for TUI primitives, full-width composer/resize, and all three
  `Folder access` choices in `test/cli/tui.test.ts`.

### Added & Fixed — Installer & setup UX (2026-12-21)

- Added cross-platform installer scripts (`scripts/install.ps1` for Windows PowerShell/CMD/Git Bash
  and `scripts/install.sh` for Linux/macOS) that install dependencies, embed the resolved `bun`
  binary path into a `karsa` wrapper shim, replace broken Bun-generated Windows
  `karsa.exe`+`karsa.bunx` launchers (`error: bun is not installed in %PATH%`), add
  `%USERPROFILE%\.bun\bin` to User `PATH` on Windows, and run `karsa setup` by default
  (`-NoSetup` / `--no-setup` to skip; `-Setup` / `--setup` kept for compatibility).
- Added the `vercel` preset (`https://ai-gateway.vercel.sh/v1`, `AI_GATEWAY_API_KEY`) to
  `karsa setup` for Vercel AI Gateway including Token Pass (`18c8d29`).
- Fixed `karsa setup` so switching between `openai-compat` presets uses the new preset's
  `api_key_env` instead of carrying over the previous preset's env var name, and printed
  copy-pasteable `setx`/`$env:` (Windows) or `export` (POSIX) commands when the API key env var is
  unset.
- Added interactive arrow-key prompts, digit jump (short lists), live type-to-filter search
  (long lists), banner/step headers, and clean `Ctrl+C` handling to `karsa setup` (`22b89c0`).
- Added `<KARSA_HOME>/.env` secret storage (`src/cli/env-file.ts`, atomic writes with mode `0600`
  on POSIX, blocked system/trust env names, shell env precedence) and masked (`•`) API key entry
  during interactive `karsa setup`: pasted keys are immediately used to list live models and are
  saved only once Step 3 is confirmed, while `config.toml` continues to store only variable names.
- Fixed the `cd karsa-harnes` typo and documented the new installer scripts, `~/.karsa/.env`, and
  Vercel AI Gateway configuration in `README.md` (ID and EN).

### Added & Fixed — Phase 1 completion (2026-12-21)

- Wired the remaining cross-lane config keys (`[limits] loop_guard`, `[compaction] prune`,
  `[compaction] model`, `[compaction] fallback`, `[subagent] fallback`, `[review] fallback`),
  priced compaction calls with the model that actually answered, preserved `keepRecent < 4` in
  `compaction/run` replay, passed `tool/result` `outputPath` into `pruneForRequest` stubs (live
  and resumed), and avoided a duplicate read in `write`.
- **Memory engine (P1-7):** prompt-scoped `ContextProvider`, `beforeCompaction` flush hook (20 s
  cap), auto-recall with token budget and `skip_served` ledger (when supported by server schema),
  explicit directive capture, annotation-driven `readOnly`/`irreversible` flags, and single
  reconnect retry on disconnect.
- **MCP config (P1-8):** `[mcp]` / `[mcp.servers.<name>]` in user config and trust-gated
  `<cwd>/.agents/mcp.toml` across all front-ends, per-server `timeout_s`, and `karsa doctor`
  command checks.
- **Commands (P1-9):** protected built-in command registry plus markdown slash commands in
  `<home>/commands/*.md` and trusted `<cwd>/.agents/commands/*.md` (`$ARGUMENTS`, `${@}`,
  `$1..$9`, no `!bash`) across chat, web (`GET /api/sessions/:id/commands`), Telegram, and ACP
  (`available_commands_update`).
- **`ask_user` and plan mode (P1-10):** `ask_user` tool wired across chat, web (SSE +
  `POST /api/sessions/:id/ask_user`), Telegram, and ACP (`elicitation/create` with
  `request_permission` fallback); `/plan [on|off|status]` enforces read-only gating ahead of
  allow rules and `--allow-all`.
- **Live steering UX (P1-11):** `Agent.pendingFollowUps` / `clearFollowUps()`, `/queue` and
  `/dequeue` commands, concurrent terminal steering in TTY `chat` (paused during prompts),
  web `POST /prompt` steering (`202 { mode: "steer" }`) while busy, and Telegram steering while
  running.
- **ACP polish (P1-13):** `sessionCapabilities.title`, `session/set_title` with sidecar
  `title.txt`, auto-title + `session_info_update`, `available_commands_update`, and `terminal`
  content items on delegated terminal tool results.

### Fixed — Phase 0 hardening (2026-12-20)

From the harness audit in `docs/audit/` (bug IDs refer to its register). No new dependencies,
no new config keys except `karsa setup --force`.

**Files and edits**
- `edit` refuses a file that is not valid UTF-8 instead of rewriting it with U+FFFD in place of
  its bytes; `skill_manage patch` has the same guard (BUG-01).
- `edit`, `write` and `skill_manage` (create, patch, write_file) write atomically (temp file in
  the same folder, fsync, rename; the file mode is kept on POSIX, symlinks are written through,
  Windows retries a busy rename), so a crash never leaves a truncated file (BUG-21).
- Parallel `edit`/`write` calls on the same file no longer overwrite each other: the
  read-modify-write runs under a per-path lock (BUG-26). Each replaced region keeps its own line
  endings in mixed-EOL files (BUG-22).

**Bash and processes**
- A runaway producer (`yes`, `docker logs -f`) no longer fills memory or disk: the full-output
  file honours backpressure and stops at 64 MiB with an `[output truncated on disk]` marker
  (BUG-04).
- A call ends when the shell exits (plus a short drain), so `cmd &` returns at once; background
  process groups are tracked and killed when their session stops (a closed ACP, web or Telegram
  session leaves nothing running) and when Karsa exits, and a background child can keep writing to
  its pipe without dying of a broken pipe (BUG-03).
- `SIGTERM` and `SIGHUP` take the same stop path as Ctrl+C; `chat` leaves on them. If the process
  has not ended 10 s later (or the signal repeats), background bash groups are killed and Karsa
  exits with 143/129 (BUG-07).
- One shared, wider secret filter for child environments (bash, verify, MCP servers, memory
  servers, ingatan): names containing KEY, SECRET, TOKEN, PASSWORD, PASSWD, CREDENTIAL, COOKIE,
  DATABASE_URL, PRIVATE, or the word AUTH. The ingatan child no longer inherits Karsa's API keys.
- The ingatan CLI runner caps its output at 4 MiB per stream and kills the process tree on
  timeout (BUG-44). MCP servers are stopped with SIGTERM then SIGKILL (BUG-18); `tools/list`
  pagination has regression tests (BUG-17).
- `bash.shell` accepts a bare name looked up on PATH; the `/bin/sh` fallback warns, also in
  `karsa doctor` (BUG-41).

**Permissions**
- Writes into any `.git` folder (and Karsa's data folder) always ask: no session grant, no
  "always in this folder" rule, not even `--allow-all` covers them; an explicit config `allow`
  rule or `--allow write` still does. Once a session has written into `.git/` or run
  `git config`, the built-in and saved git allows are off for that session, because repo config
  such as `core.fsmonitor` or `diff.external` runs programs on `git status`/`git diff` (BUG-25).
- The built-in read-only list no longer covers commands that can read secrets: `grep -r`, `rg`
  without explicit files, `rg --hidden/-u/--no-ignore`, unquoted globs, `git show rev:.env`, and
  `tail -f`/`watch`; these ask now (BUG-08).
- The shell scan blocks download-and-run shapes (`sh -c "$(curl …)"`, `bash <(curl …)`,
  `eval "$(curl …)"`, `curl … > f && sh f`) and pipes into more interpreters (`busybox`, `lua`,
  `awk system()`, `source`, `$SHELL`, `xargs sh`) (BUG-09).
- `skill_manage import_url` is confirmed one call at a time like a delete: no session grant,
  saved rule or `--allow-all` covers it.
- MCP tools without `destructiveHint` are treated as irreversible unless they claim
  `readOnlyHint`, and `readOnlyHint` from servers an ACP client hands over is not trusted. Generic
  `[memory.mcp]` servers should annotate their tools (`destructiveHint: false`), or their tools
  ask every time.
- The permissions file is written with mode 0600.

**Prompt cache and context limits**
- Anthropic prompt cache is read again: the per-turn status line travels as
  `LlmRequest.trailer` and is rendered after an explicit `cache_control` breakpoint on the last
  real block, so request N's cached prefix is the exact prefix of request N+1 (BUG-02).
- Compaction near the window retries with a shorter kept tail (20 → 10 → 6 → 4) and then cuts
  oversized tool results in that tail, instead of stopping with `context_limit` for good; the cut
  is logged so replay stays exact (BUG-10).
- A provider "context length exceeded" error is tagged `context_overflow`: the loop compacts
  once and retries once, and a second failure stops with a clear message (BUG-27).
- Servers that send no usage get a chars/4 estimate for the context guard (shown as
  "estimated"); cost stays unknown, never $0 (BUG-12). Summarizer usage no longer overwrites the
  last-call usage (BUG-15); a follow-up sent during `/compact` no longer hangs (BUG-16).

**Images, sessions and chat**
- Images are checked before they enter the history: type from magic bytes (png, jpeg, gif,
  webp), 5 MB when Anthropic is the primary or a fallback provider and 20 MB otherwise, in chat and
  ACP. If the provider still rejects an image (a text-only model, odd dimensions), the images in
  the history are replaced by a note (logged as `history/strip-images`, so resume sees the same)
  and the call is retried once, instead of every later prompt failing (BUG-32).
- A session log with a corrupt line in the middle still resumes and lists: the line is skipped
  with a warning and nothing is deleted (BUG-14). Branched sessions are owner-only on POSIX.
- Chat only intercepts known slash commands: `/tmp/x is broken` goes to the model, `/undo 2`
  gets a "takes no arguments" hint, an unknown `/word` gets a hint (BUG-42).

**Secrets and privacy**
- The default ShareGPT trajectory export no longer leaks JSON-shaped secrets: tool output and
  arguments are redacted before serialisation, in both formats (BUG-30). Redaction is
  linear-time (BUG-33) and covers more shapes: Google `ya29.`, GitLab `glpat-`, Stripe live and
  webhook keys, npm, SendGrid, Slack/Discord webhooks, Telegram bot tokens, `Authorization:`,
  `Cookie:`, `curl -u`, `*_PASS=`, Azure `AccountKey=`, URL `?key=`/`access_token=` (BUG-34).
  Fewer false positives (`max_tokens`, `tokenizer`, `PWD=` are left alone).
- Episodes sent to long-term memory are redacted first.
- POSIX file modes: new session logs 0600 in 0700 folders, `trajectory export --out` files,
  `config.toml` (now written via temp file + rename) and `trust.json` are 0600.

**Checkpoints and `/undo`**
- A size guard (20,000 files / 512 MB) turns checkpoints off for the session with one warning
  instead of stalling the first prompt in a huge folder; the snapshot runs alongside the first
  model call and the gate waits for it before any mutating tool (BUG-11).
- Secret-looking files (`.env*`, keys, credential files) are excluded from the shadow repo, and a
  stale `index.lock` is removed (BUG-11). Labels continue after `--resume`.
- A repeated `/undo` walks one checkpoint further back instead of toggling (BUG-35), and reports
  gitignored/secret paths it cannot restore (BUG-43).

**Web, Telegram, subagents and review**
- Web: clicking a stored session resumes it (BUG-06); a malformed `%` returns 400 (BUG-13); a
  permission question with no browser connected is denied after 5 minutes (BUG-24); the
  `?token=` form is compared in constant time; web and Telegram resume accept session ids only.
- Telegram `getUpdates` aborts after 45 s so a half-open connection cannot stall the bot (BUG-20).
- A subagent that stops for any reason other than `end_turn` returns an error result with
  `stopped: <reason>` (BUG-19).
- Review runs cannot cause an unhandled rejection (BUG-23); the review digest also caps
  tool-call arguments and replaces images (BUG-39).
- `karsa sessions --search` says how many sessions it skipped and why (BUG-40).

**Setup and config**
- `karsa setup` keeps the rest of the config and only changes the answered `[llm]`/`[memory]`
  keys; LLM extras and `[[llm.fallback]]` survive while the provider stays the same. The old file
  is saved as `config.toml.bak`, and an invalid config is not overwritten without `--force`
  (BUG-31).
- Every `*_timeout_s` is limited to 86400 s; larger values used to overflow `setTimeout` and fire
  after ~1 ms (BUG-37).

**Skills**
- `skill_manage` permission prompts show what is approved (URL, content preview, old/new text);
  `import_url` refuses loopback, private, link-local (cloud metadata) and multicast addresses on
  every redirect hop, re-checked on the connection itself so DNS rebinding cannot slip past the
  check, and the unattended review cannot use it (BUG-05).
- Skill frontmatter understands YAML block scalars (`description: >`, `|`, `>-`, `|-`), so the
  skills index no longer shows `>` (BUG-36).

### Added — Batch B & Hardening (2026-12-14)

- **Multi-edit & fuzzy indent fallback (`edit`)**: `edits[]` applies multiple non-overlapping
  unique replacements atomically against the original file content; when exact/LF matching misses,
  a unique line-trimming indent fallback (`fuzzy: "indent"`) re-indents replacements to match the
  file's indentation while preserving BOM and mixed line endings.
- **Structured LLM compaction**: `core` summarizes older turns with a prune-first structured prompt
  via injected `compactWith`, preserving files read/modified independently and falling back
  deterministically when disabled (`[compaction] llm = false`), empty, or failing; compaction
  usage and cost restore cleanly on replay.
- **`models.dev` registry cache & `[[llm.fallback]]` chains**: caches compact `models-dev.json`
  metadata between built-in tables and explicit `[pricing]`/`context_window`; fallback chains
  retry transient/pre-content errors with 60s cooldowns after repeated failures while stamping the
  actual served model for accurate billing.
- **Reflect-loop verification (`[verify]`)**: runs a configured check command after `write`/`edit`
  in trusted folders (disabled when untrusted or when ACP client-fs is delegated) and attaches
  bounded diagnostics so the model sees compiler/test failures immediately.
- **Shadow-git checkpoints & `/undo`**: snapshots workspace state per prompt in `chat`
  (`KARSA_NO_CHECKPOINTS=1` disables) for transactional `/undo` rollback to before the last prompt.
- **Session full-text search (`karsa sessions --search`)**: streams stored session logs safely
  without choking on corrupt lines or huge blobs and strips ANSI sequences from snippets.
- **Provenance rules, skill snapshots & `ingatan` consolidate**: review prompts require
  `[src:user|tool|web|subagent]` provenance and bar untrusted-only promotion; curator runs snapshot
  `<home>/skills` for `karsa skills snapshots` / `karsa skills undo [name]`; `ingatan` guidance
  and `doctor` surface `consolidate` when available.

### Fixed — Security & correctness audit

- Fixed folder trust canonicalization (`trust.json` atomic writes, symlink resolution, root paths),
  default fail-closed `createProjectInstructionsProvider`, symlink escape rejection for project
  skills & `permissions` `isInsideCwd`, and secret-file skipping in `grep` + parent `.gitignore`
  inheritance + linear-time NFA `matchGlob` (ReDoS-safe).
- Fixed fallback/review key & `base_url` inheritance across providers, ACP redaction of fallback and
  review API keys, ACP `plan` capability `false` handling & per-`planId` sticky-plan merging,
  `minifyToolParameters` preserving parameters literally named `"description"`, and torn multi-byte
  UTF-8 tail truncation + lock contention in `createFileSink`.

### Added — Batch A (P0 from the references audit, 2026-12-14)

Token diet (same batch, follow-up): outbound tool parameters are minified in `core` (nested
`description` keys stripped — measured ~1,135 → ~745 tokens/call for the 8 built-in tools);
`grep` output capped at 100 matches / 16 KiB, `glob` at 200, `ls` at 200 lines, and the repo
walk at 10,000 files; the todo history marker is compact tuples (legacy format still parses);
`karsa doctor` reports the estimated tool-schema tokens per call. No new dependencies.

- **Search tools**: `grep` (literal/regex, case option, `include` glob), `glob`, and `ls` run
  in-process — no ripgrep/fd dependency — skipping `.git`, `node_modules`, ignored paths
  (simple `.gitignore` subset), binary and oversized files, with byte-capped output.
- **`todo` tool**: a session checklist replaced wholesale per call; its entries ride in the
  result `details` and a marker line in the text reseeds the store on resume. In ACP it becomes
  the session plan.
- **ACP diff content**: `edit`/`write` results carry `details.diff` (capped), emitted as the
  typed `{type:"diff"}` tool-call content item.
- **ACP plan spec fix**: plans now go out as the sticky `plan` update (full replace, empty
  clears) or, only when the client advertised the `plan` capability, as identified
  `plan_update`/`plan_removed` — never an unadvertised `plan_update` again.
- **Loop guard**: consecutively identical tool calls get an advisory reminder in the result
  from the 3rd repeat (stronger from the 8th); bookkeeping tools (`todo`) neither count nor
  break a chain. Execution is never blocked.
- **Per-turn status line**: from the second model call, the outgoing request's last message
  carries turn/context/cost/elapsed facts for the model. Ephemeral — history, log, and replay
  never see it.
- **Folder trust**: project `AGENTS.md` and `.agents/skills` load only from trusted folders
  (`karsa trust [folder] [--revoke]`, stored in `<home>/trust.json`, or `KARSA_TRUST_PROJECT=1`
  per run). Untrusted folders get one warning and no project instructions/skills.
- **Log durability**: the file sink fsyncs every entry, truncates a torn last line (or keeps a
  complete newline-less one) on open, serializes appends in-process, and refuses a second
  writer process via a pid lock file (`<log>.lock`, broken when the owner is dead).

### Fixed — post-review fixes for v0.4 (commit `786f886`, 2026-12-11)

Security:

- **Web UI (`karsa serve`)**: binding a non-loopback `--host` without `--token` is now refused
  at startup; loopback binds reject non-loopback `Host`/`Origin` headers (DNS-rebinding/CSRF);
  `?token=` is accepted only for the page itself and the SSE stream, never for API calls;
  tokens are compared in constant time. Per-session `mode` can be chosen when creating a
  session, the create response key is `mode` (was `modes`), malformed JSON is a 400,
  DELETE aborts a running prompt, and server shutdown closes sessions in parallel without
  stalling on exit reviews. Thinking deltas are no longer broadcast unless opted in.
- **Generic MCP memory provider**: secret-shaped environment variables (API keys, tokens,
  passwords, …) are no longer inherited by the configured server process.
- **Telegram bot**: group chats additionally require the sender (`message.from.id`) in the new
  `[telegram] allowed_user_ids` list; authorization now runs before the `/cancel` and
  permission-answer shortcuts. Long replies are split on code-point boundaries (no severed
  surrogate pairs), and polling honors Telegram's `retry_after` with exponential backoff.

Shell scan and permissions:

- Closed bypasses of the scan's `block` findings: wrapper options with separate arguments
  (`timeout 5 sh`, `nice -n 10 sh`, `sudo -u root sh`), `|&`, subshells/brace groups,
  backslash-escaped interpreter names, versioned interpreters (`python3.11`), pipes inside
  `$(…)` (including quoted ones), `>|` redirects, quote-concatenated redirect targets, and
  `tee`/`cp`/`mv`/`dd of=` onto secret files.
- Fixed false positives: quoted `"> .env"` text, arithmetic `$((…))`, `/dev/null` redirects,
  and filenames containing `..` as a substring. Repaired dead `warn` rules (bare `env`,
  sudo behind assignments/wrappers, attached `--output=`/`-oFILE` forms, `chmod
  --recursive`, pipes from any segment).
- Saved "always" prefixes no longer wave through scan-warned command shapes.
- Review gate: `skills_list` is allowed by default (the curator can enumerate the library),
  and `skill_manage delete` is denied in every review kind except `curate`.

Correctness:

- MCP tool-result **images now reach the model** in both adapters (Anthropic `tool_result`
  image blocks, OpenAI-compat parts); previously they were silently dropped.
- Trajectory redaction covers JSON-shaped secrets (`"password": "…"`, tool args such as
  `{password: …}`) in both export formats, plus `basic` credentials in any case, `?token=…`,
  prefixed names (`my_password`), quoted ENV values, truncated PEM bodies, AWS `ASIA…` keys,
  user-only URL credentials, and 64+ hex blobs. The `messages` format now also drops
  thinking blocks, like ShareGPT.
- Aborted follow-ups no longer run phantom prompt cycles; an already-approved parallel tool
  call is never invoked after an abort; parallel log order matches live history order, so
  replay is exact again. Compaction checks that the result plausibly fits the window before
  bypassing the context guard, and repeated compactions preserve the previous summary.
- The skill curator can now be reached from `combined` reviews (with the default equal
  intervals it previously never ran).
- Sub-agents share the session's remaining `max_cost_usd` budget, their spend is absorbed into
  the parent agent's totals, and they use the parent's current model after a live `set_model`.
- An explicitly chosen `standard` mode disables `parallel_tools` from config; conditional
  skills are re-evaluated when the mode switches; `skill_manage` honors `platforms:`/`tools:`
  conditions; conditional lists accept quoted items and YAML block lists, and fail closed.
- `skill_manage import_url` enforces its size cap while streaming (bytes, not buffered
  characters) and rejects non-http(s) redirect targets.
- `chat --resume last` resolves to the newest session across all projects; a corrupt local
  log now reports its error instead of silently resuming another project's session; branching
  never rewrites the parent log and fails on folder collisions instead of overwriting.
- ACP: `session/delete` is serialized against in-flight close/load; a session's `deleteStored`
  removes its own folder; fs/terminal delegation honors abort signals with a correct
  kill→grace→output→release lifecycle; `modes`/`models` are advertised only when switchable;
  the `thinking` config option is applied to the host before the translator flips.
- Remote MCP: `headers` is optional, and SDK-managed request headers are no longer overwritten
  by static ones. Sub-agent results always show the cost (`cost unknown` when unpriced).
  Chat image paths resolve against the resumed session's folder and are capped at 20 MB.

### Changed

- PLAN.md/README.md: documented the v0.4 supersession of the v0.3 "never send unadvertised
  updates" rule for the standard v1 `agent_thought_chunk` (opt-in only), `plan_update`, and
  `compaction_update` kinds; recorded the new `[telegram] allowed_user_ids` setting and the
  web UI's token requirement for non-loopback binds.

## [v0.4] — 2026-12-11 (commit `7efb69f`)

Everything still open from earlier scopes, plus the v0.3.1 fixes that were only in the
working tree. Details and status: [docs/PLAN.md](docs/PLAN.md) ("v0.4: rincian").

### Added

- **Context compaction** (`[compaction]`, `/compact`): older history is replaced by a
  deterministic summary at 85% of the context window instead of stopping; replayable from
  the `compaction/run` log entry.
- **Trajectory redaction** (`--no-redact` to opt out): API keys, tokens, passwords, PEM
  blocks and similar shapes are masked in exports; the session log is untouched.
- **Review**: separate `[review]` model/provider/base URL/key env/window, and a **curator**
  run every Nth skill review (`curator_interval`) that consolidates skills, including delete.
- **Generic MCP memory provider** (`provider = "mcp"`): any stdio MCP server becomes the
  session memory (`memory__<tool>`, annotations honored, optional `context_tool`).
- **Sessions**: `karsa sessions` (list all projects), `chat --list/--branch [--at <seq>]`,
  `/sessions` and `/compact` in chat, cross-folder resume, branching as a new session file
  with `parentId`/`branchFromSeq` headers.
- **Skills complete**: `platforms:`/`tools:` frontmatter conditions, `skills_list`,
  `skill_manage delete` (user root only; never offered always/session/`--allow-all`),
  `skill_manage import_url` (one SKILL.md over http/https).
- **Thinking and images**: reasoning streams as events; Anthropic signed blocks are replayed,
  unsigned dropped on send; OpenAI-compat reasoning is stored but never resent. Display only
  via `[ui] show_thinking` / `--show-thinking` / ACP `thinking` option. Images via ACP prompt
  blocks, MCP tool results, and `image:<path>` in chat.
- **Parallel tools and steering** (opt-in): gate questions stay sequential, approved calls run
  concurrently; `Agent.steer()` / `Agent.followUp()` core APIs.
- **Shell scanner** (`src/permissions/shell-scan.ts`): `block` findings (pipe-to-interpreter,
  redirect-to-secret) deny ahead of config/flag/saved/session allows; `warn` findings withhold
  always/session options and tag the question.
- **Modes and sub-agents**: `minimal` (read-only tools), `standard`, `parallel`; `--mode`
  flag and `[mode]` config; the `subagent` tool delegates one bounded task to a child agent.
- **Complete ACP**: `authenticate` no-op; `set_mode`/`set_model`/`set_config_option` with
  `modes`/`models`/`configOptions` in new/load/resume responses; `session/delete`;
  `additionalDirectories`; `systemPrompt`; client fs/terminal delegation; `plan_update` from
  sub-agents; `compaction_update`; `agent_thought_chunk` when thinking is on.
- **MCP remote**: streamable HTTP and SSE servers connect with static headers forwarded.
- **Web UI** (`karsa serve`): session list, chat over SSE, two-way permission bridge,
  optional token, loopback bind by default.
- **Telegram bot** (`karsa telegram`): long polling, `[telegram]` chat allowlist, permissions
  answered from chat, `/new` `/sessions` `/resume` `/compact` `/cancel` `/help`, 4096-char
  message splitting, token only from the env var named in config.

### Fixed (v0.3.1, included in this commit)

- Session grants ("allow this tool for the rest of this session", `allow_session` option)
  with the terminal prompt letters `y`/`a`/`s`/`n` matching exactly what is offered.
- `karsa setup --memory ingatan` no longer fails on non-critical `ingatan doctor` checks
  (`capture`, embeddings, …): only `python`, `fts5`, `config`, `database *`, and
  `data folder` failures block setup; others are warnings with their detail.
- Bash failures render as `error (6.2s): exit 128` instead of the first output line.

## [v0.3] — 2026-12-09 (commit `ca03005`)

ACP adapter (`karsa acp`), generic stdio MCP client for client-supplied servers, plus the
v0.2 work below. See PLAN "v0.3: rincian" for decisions and unverified items (no real ACP
client or MCP server was tested).

## [v0.2] — 2026-12-09 (commit `ca03005`)

Session replay/resume (`chat --resume`), skills with progressive disclosure (`skill_view`,
`skill_manage`), background review with nudges (memory/skill, review-on-exit, per-review
logs), and `karsa trajectory export` (ShareGPT and messages formats).

## [v0.1] — initial commit (`e4404c3`)

Headless core loop with session JSONL logs, OpenAI-compatible and Anthropic adapters,
`read`/`write`/`edit`/`bash` tools, permission gate with saved rules and hard denies,
swappable `MemoryProvider` (`ingatan` built-in, `none`), and the `setup` / `doctor` /
`chat` / `run` CLI. See PLAN "Status pelaksanaan" for milestone details.
