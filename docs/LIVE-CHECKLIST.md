# Live Verification Checklist (F1-20 / IMP-18)

Items that cannot be verified with fake servers/models in automated unit/e2e tests. Fill in **Result** (`PASS` / `FAIL` / `SKIP`) and date after testing with real endpoints/hardware.

| # | Area | Steps | Expected Result | Result | Notes |
|---|---|---|---|---|---|
| 1 | Anthropic prompt cache | Run 2+ turns in `karsa chat` against real Anthropic API | `cacheRead > 0` on turn 2+; no cache-miss warning on unchanged prefix | | |
| 2 | Anthropic blank `is_error` (BUG-50) | Trigger an MCP tool returning `{ isError: true, content: [{ type: "text", text: "\n" }] }` | Provider accepts request (`(no error output)` sent); session stays resumable | | |
| 3 | Anthropic images inside `is_error` | Trigger an MCP tool returning an image inside an `isError: true` result | Confirm whether API accepts or refuses it | | |
| 4 | OpenAI-compat blank messages | Send blank tool result / empty assistant turn to real OpenAI-compat server | Placeholder accepted without HTTP 400 | | |
| 5 | OpenAI-compat `reasoning_effort` (F1-13) | Set `/effort high` against real OpenAI-compat server (and one that rejects it) | Accepted when supported; dropped once cleanly on HTTP 400 otherwise | | |
| 6 | Real ACP client (Zed / troupe) (BUG-55) | Launch `karsa acp` inside Zed/troupe | Mode/model/thinking pickers appear (`select` + `category`); `config_option_update` updates live; `compaction_update` carries `compactionId` | | |
| 7 | Windows launcher (F0-01 / F1-21) | Run `scripts/install.ps1` with non-ASCII path; run `karsa --version` in repo with malicious `bunfig.toml` + `.env` | `karsa.cmd` runs cleanly with `chcp 65001`; no preload or `.env` loads | | |
| 8 | macOS launcher & Seatbelt (F0-01 / F2-09) | Run `scripts/install.sh` and `karsa` with `[sandbox] mode = "auto"` on macOS | `env -S` or shim isolates bunfig/`.env`; `sandbox-exec` profile works | | |
| 9 | Linux bubblewrap sandbox (F2-09) | Install `bubblewrap`, set `[sandbox] mode = "require"`, run `bash` tool | Writes outside cwd and reads of `~/.ssh`/`~/.aws`/home fail; cwd works | | |
| 10 | Real Telegram bot (F0-08 / F2-16) | Test `/queue`, `/help` during `ask_user`, `/estop`, pairing code, photo/document download | All replies arrive in order; token never leaks in logs/errors | | |
| 11 | Real `ingatan` 0.5.0 / 0.2.0 (F0-05) | Multi-prompt recall + compaction flush against real binary (temp `INGATAN_HOME`) | `skip_served` boolean accepted; recall returns new facts after flush | | |
| 12 | Real terminal clipboard paste (BUG-64) | Ctrl+V screenshot in `karsa chat` after text | Both text and image block arrive at the model | | |
| 13 | Real `rg` backend (F1-16) | Set `[search] backend = "auto"` with ripgrep installed | Matches returned, secrets excluded, symlinks not followed | | |
| 14 | Real `karsa eval --live` (F2-01) | Run 1-case eval with `--max-cost 0.10` | Temp fixture isolated; cost cap respected; JSONL valid | | |
| 15 | Real `karsa schedule tick` (F2-16) | Trigger via cron/systemd timer with `[schedule] enabled = true` | Respects lockfile, daily cap, estop, and runs unattended | | |
| 16 | Follow-up: `git config` prefix (F0-03) | Review whether saved `git config` prefix should be disallowed | Owner decision recorded | | |
