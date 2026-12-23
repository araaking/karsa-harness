# Live Verification Checklist (F1-20 / IMP-18)

What fake servers and fake models in the unit and e2e tests cannot prove. **The owner runs these (decision K14): Linux is required, Windows and macOS before a release.** Use real endpoints and hardware, with a temporary `KARSA_HOME` where a step changes settings. Follow the steps below and write the outcome in [Results](#results) at the end.

## Steps

| # | Area | Steps | Expected Result |
|---|---|---|---|
| 1 | Anthropic prompt cache | Run 2+ turns in `karsa chat` against real Anthropic API | `cacheRead > 0` on turn 2+; no cache-miss warning on unchanged prefix |
| 2 | Anthropic blank `is_error` (BUG-50) | Trigger an MCP tool returning `{ isError: true, content: [{ type: "text", text: "\n" }] }` | Provider accepts request (`(no error output)` sent); session stays resumable |
| 3 | Anthropic images inside `is_error` | Trigger an MCP tool returning an image inside an `isError: true` result | Confirm whether API accepts or refuses it |
| 4 | OpenAI-compat blank messages | Send blank tool result / empty assistant turn to real OpenAI-compat server | Placeholder accepted without HTTP 400 |
| 5 | OpenAI-compat `reasoning_effort` (F1-13) | Set `/effort high` against real OpenAI-compat server (and one that rejects it) | Accepted when supported; otherwise dropped on the first HTTP 400, with one warning, and not sent again that session |
| 6 | Real ACP client (Zed / troupe) (BUG-55) | Launch `karsa acp` inside Zed/troupe | Mode/model/thinking pickers appear (`select` + `category`); `config_option_update` updates live; `compaction_update` carries `compactionId` |
| 7 | Windows launcher (F0-01 / F1-21) | Run `scripts/install.ps1` with non-ASCII path; run `chcp`, then `karsa --version` in a repo with malicious `bunfig.toml` + `.env`, then `chcp` again; repeat on a non-English Windows | `karsa.cmd` runs cleanly; no preload or `.env` loads; the code page is the same before and after (a localized `chcp` output without `:` keeps UTF-8); the exit code is karsa's |
| 8 | macOS launcher & Seatbelt (F0-01 / F2-09) | Run `scripts/install.sh` and `karsa` with `[sandbox] mode = "auto"` on macOS | `env -S` or shim isolates bunfig/`.env`; `sandbox-exec` profile works |
| 9 | Linux bubblewrap sandbox (F2-09) | Install `bubblewrap`, set `[sandbox] mode = "require"`, run `bash` tool | Writes outside cwd and reads of `~/.ssh`/`~/.aws`/home fail; cwd works |
| 10 | Real Telegram bot (F0-08 / F2-16) | Test `/queue`, `/help` during `ask_user`, `/estop`, photo/document download; with `pairing = true`, message from a new chat several times, then `karsa telegram pair approve` / `revoke` | All replies arrive in order; one pairing code per 10 minutes; revoke takes effect at once; token never leaks in logs/errors |
| 11 | Real `ingatan` 0.5.0 / 0.2.0 (F0-05) | Multi-prompt recall + compaction flush against real binary (temp `INGATAN_HOME`) | `skip_served` boolean accepted; recall returns new facts after flush |
| 12 | Real terminal clipboard paste (BUG-64) | Ctrl+V screenshot in `karsa chat` after text | Both text and image block arrive at the model |
| 13 | Real `rg` backend (F1-16) | Set `[search] backend = "auto"` with ripgrep installed | Matches returned, secrets excluded, symlinks not followed |
| 14 | Real `karsa eval --live` (F2-01) | Run a 1-case eval with `--max-cost 0.10`; also with a model that has no price | Temp fixture and HOME isolated; the run stops at the cap; the unpriced model is refused before any call; JSONL valid |
| 15 | Real `karsa schedule tick` (F2-16) | Trigger every 5 minutes via cron/systemd timer with `[schedule] enabled = true`, `heartbeat_every = "30m"`, `active_hours = "8-22"` | The heartbeat runs every 30 minutes (not every tick), never outside the hours (local time); lockfile, daily cap and estop hold; runs unattended |
| 16 | Follow-up: `git config` prefix (F0-03) | Review whether saved `git config` prefix should be disallowed | Owner decision recorded |
| 17 | Safe `/undo` with a real editor (F1-17) | Let the agent edit two files, edit one of them in your editor, then `/undo --preview` and `/undo`; kill `karsa` during a turn, resume, `/undo` | Your edit is reported as a conflict and stays; after the kill, safe `/undo` refuses and names `/undo all` |
| 18 | `/rewind` on a long chat (F2-03) | After a compaction and several turns, `/rewind 2`, `/rewind redo`, `/rewind 1 chat`, then resume | Conversation and files go back and return; the resumed session shows the same history and cost |
| 19 | `/undo` outside the chat (F2-02) | `[checkpoints] surfaces = ["web", "telegram", "acp"]`; run one edit on each front end, then `/undo` | The agent's edit is reverted on each; the shadow repo under `<home>/checkpoints/` stops growing after old sessions are pruned |
| 20 | Real `/model` switch (F1-13) | Configure a fallback model with its own `max_tokens`; `/model <it>`, send a prompt, `/model` back; `/model typo` | Each model gets its own limits; the typo is refused |
| 21 | `karsa update` off `main` (F1-21) | `git checkout -b x` in the install folder, `karsa update` | It stops with the `git checkout main` instruction and pulls nothing |
| 22 | Real MCP reconnect (F1-19) | Add a real stdio MCP server, use one of its tools, kill its process, then call a read-only tool and a tool that changes something; kill it again while a call runs; repeat until past 5 restarts; also with `karsa run --json` | The server is restarted at the next call; a cut-off read-only call is repeated, another one is reported as not repeated; after 5 restarts no more; no server process is left after exit; stdout holds only JSON lines |
| 23 | F2-13 eval report (AC5, live model) | Pick at least 5 edit tasks, each a small fixture with a pass command. Run each with `karsa run --json --allow-all` in a fresh copy, three times with the defaults and three times with `[edit] anchors = true` and `patch_models = ["*"]`. (`karsa eval` cannot do this: it uses the built-in tools without either option.) | A report with pass rate, model calls and cost per setting is written to `docs/`; the owner records whether either option becomes a default (both stay off unless it shows a gain) |

## Results

Write `PASS`, `FAIL` or `SKIP` (with the reason). `n/a` = the step does not exist on that platform. Steps that test a provider or a service and not the operating system need only one platform: run them on Linux and leave the others empty unless they were run there too.

### Platform runs

| Platform | Required | OS version | Karsa commit | Date | Tester | Overall |
|---|---|---|---|---|---|---|
| Linux | yes | | | | | |
| Windows | before release | | | | | |
| macOS | before release | | | | | |

### Per step

| # | Area | Linux | Windows | macOS | Notes (version, model, what failed) |
|---|---|---|---|---|---|
| 1 | Anthropic prompt cache | | | | |
| 2 | Anthropic blank `is_error` (BUG-50) | | | | |
| 3 | Anthropic images inside `is_error` | | | | |
| 4 | OpenAI-compat blank messages | | | | |
| 5 | OpenAI-compat `reasoning_effort` (F1-13) | | | | |
| 6 | Real ACP client (Zed / troupe) (BUG-55) | | | | |
| 7 | Windows launcher (F0-01 / F1-21) | n/a | | n/a | |
| 8 | macOS launcher & Seatbelt (F0-01 / F2-09) | n/a | n/a | | |
| 9 | Linux bubblewrap sandbox (F2-09) | | n/a | n/a | |
| 10 | Real Telegram bot (F0-08 / F2-16) | | | | |
| 11 | Real `ingatan` 0.5.0 / 0.2.0 (F0-05) | | | | |
| 12 | Real terminal clipboard paste (BUG-64) | | | | |
| 13 | Real `rg` backend (F1-16) | | | | |
| 14 | Real `karsa eval --live` (F2-01) | | | | |
| 15 | Real `karsa schedule tick` (F2-16) | | | | |
| 16 | Follow-up: `git config` prefix (F0-03) | | | | |
| 17 | Safe `/undo` with a real editor (F1-17) | | | | |
| 18 | `/rewind` on a long chat (F2-03) | | | | |
| 19 | `/undo` outside the chat (F2-02) | | | | |
| 20 | Real `/model` switch (F1-13) | | | | |
| 21 | `karsa update` off `main` (F1-21) | | | | |
| 22 | Real MCP reconnect (F1-19) | | | | |
| 23 | F2-13 eval report (AC5, live model) | | | | |
