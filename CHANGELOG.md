# Changelog

All notable changes to Karsa Harness are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/), and versions follow the milestones in
[docs/PLAN.md](docs/PLAN.md). The npm package version is still `0.0.0` (unpublished);
entries are keyed by commit until the first release.

## [Unreleased]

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
