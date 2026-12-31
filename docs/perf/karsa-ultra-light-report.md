# Karsa ultra-light: less work in the terminal, the event stream and the desktop app

2026-12-31. Branch `feat/karsa-ultra-light-perf-blood`, base `main` at `f9a5fde` (pulled with `--ff-only`, already up
to date). Host: Linux x86_64, 8 cores, 16 GB, no swap, Bun 1.5.0. Most findings of the overnight audit were already
fixed on `main`; this branch does what was left.

## What changed

**Terminal**
- On a colour terminal `karsa chat` writes a streaming answer at most about 30 times a second (33 ms). The first piece
  and more than 16K held characters go out at once. Every other write (tool rows, spinner, warnings, steering line,
  permission questions, process exit) sends the held text first. Pipes and `karsa run` are unchanged.
- The composer rewrites only the rows that changed (multi-line input, `/` menu, long line). It redraws everything after
  a resize, a change in line count, a frame taller than the screen, or other printed output.
- `karsa chat --help`, `-h` and `karsa help chat` no longer load the chat.

**Core and `karsa serve`**
- `GET /api/sessions/:id/events?slim=1` is opt-in. It leaves out `turn_end`, `tool_execution_update`, tool messages,
  deltas other than text (thinking too), thinking and provider data in finished messages, and image bytes; of
  `result.details` only `startLine` stays. Both forms share one numbering, so resuming works. Without `slim` nothing
  changes. A form nobody asked for is not serialized. The web page and Karsa Desktop use it (`docs/desktop/PLAN.md`).
- A resumed session no longer keeps its parsed log, or the messages from before a compaction, in memory.
- **Behaviour change:** only the last 20 finished background jobs are kept (each up to 256 KB of output by default).
  Asking for an older one says it was dropped. Running jobs are never dropped.
- Sessions of one process share one emergency-stop watcher: one timer and one file read per 500 ms, not one per session.

**Karsa Desktop (Blood GUI, 0.0.27)**
- The spinner turns in 12 steps, one every 100 ms, and its timer exists only while a spinner is on screen. Before, a
  continuous drift kept the display link running at the screen's rate. One turn now takes 1.2 s instead of 1 s.
- Pointer, scroll, spinner and clock turns no longer walk the whole conversation (`conv_due`). A test lays out anyway on
  skipped turns and checks that nothing changed.
- History and events are moved to the window, not copied. A reply is held once less, tool output is dropped once its
  result line is made, an SSE line buffer over 1 MiB is released, long replies of wide characters are not copied for
  each piece, and the sidebar no longer copies a folder name for each session.
- The engine is checked every 1 s instead of 0.5 s, and a job looks for a stop every 0.5 s instead of 0.2 s.
- Session streams ask for `slim=1`.

The spinner goes in its own commit, `feat(desktop): turn the spinner in steps`. To drop it, `git revert` that commit.

## Measured

Same machine, a copy of `f9a5fde` against the branch. The times of the event stream are for making and writing all of its
events in one process, with no network and no client.

| What | Base | Branch |
| --- | --- | --- |
| `karsa chat --help`, median of 10 | 116.6 ms, 45.9 MB | 22.9 ms, 24.2 MB |
| `karsa --version` | 21.7 ms, 23.1 MB | 22.3 ms, 23.2 MB (no change) |
| `run --help` | 105.7 ms | 102.4 ms (no change, not addressed) |
| `serve --help` | 111.0 ms | 105.3 ms (no change, not addressed) |
| Terminal writes, 3,000-piece answer at 300 pieces/s (fake clock) | 2,771 | 302 |
| Bytes of that answer (same hash) | 17,086 | 17,086 |
| Bytes written for 100 keys in a 7-line prompt | 118,970 | 11,270 |
| One session stream, 50 synthetic tool turns, without `slim` | 5,800 events, 2,963 KB, 23.8 ms | 2,963 KB (unchanged) |
| The same stream with `slim=1` | not available | 1,400 events, 814 KB, 9.6 ms |

The terminal renderer itself does **not** use less CPU: 9.7 ms before and 11.3 ms after for the 3,000 pieces. The gain
is fewer writes for the terminal, tmux or SSH to handle.

## Not measured

- Memory saved by the resume and background-job changes.
- Wakeups.
- Anything of the desktop app on a Mac: frame rate, CPU, RSS, how the stepped spinner looks.
- Blood against Rust. No claim either way.

## Checks

Run one at a time, with no sub-agent running.

| Check | Result |
| --- | --- |
| Typecheck | pass (the repo has no TypeScript linter) |
| Unit tests | 4,750 pass, 4 skip, 0 fail |
| End-to-end tests | 53 pass, 7 skip, 0 fail |
| Engine build | OK, 165,931,536 bytes, `--version` runs |
| `blood check` (0.0.27) | pass |
| `blood lint` | exit 1 with 59 findings, the same 59 on base, none new |
| `blood test --skip-tag window` | 350 of 353; three login-shell tests in `engine_tests.blood` need `/bin/zsh` |
| Desktop build on Linux | compiles, does not link: `karsa_composer_*` is only in `macos/composer.m` (AppKit) |

The `zsh` failures were known and are in the changelog already. The app, its bundle and the window tests need a Mac.
Some runs waited for a lock held by another session (`BLOCKED_LOCK_BUSY`); all of them ran in the end. One error turned
up and took one fix: `chat-features.test.ts` waited for an unchanged row to be written again and now checks a virtual
screen; `kernel-status.test.ts` had failed only because of it. With `NO_COLOR` set, 8 chat tests fail, on base too, so
run the suites without it.

## Blood toolchain and limits

`blood` is not on `PATH` on this server. Its install is 0.0.26 (for the WASM kernels, which are untouched). The app pins
0.0.27, so the official linux-x86_64 release was downloaded to a temporary folder, checked against the sha256 in
`.github/workflows/ci.yml`, and not installed system-wide.

Found in `ui` 0.0.27:
- No partial present: every frame sends the whole display list.
- A wake from a socket always draws once before the app can take its messages, so each batch of deltas costs two
  `view()` calls and one present.
- `VList` cannot drop rows, so it is rebuilt each frame.
- Reduced motion is not exposed on macOS.
- Linux has a window back end, but this app's write box is AppKit only. Without a Mac, use `karsa chat`, `run` or
  `serve`.

## Not done, on purpose

| Idea | Why not |
| --- | --- |
| Pacing deltas in the desktop app | the engine already paces at 33 ms; more would only add delay |
| Caching the git secret scan | a security decision |
| Fewer fsyncs of the session log | durability |
| Splitting help text for the other commands | rare action, about 80 ms |
| Persisting `VList` in the desktop app | it cannot drop rows, and rebuilding it looks cheap (read from the code, not measured) |
| Lazy layout of a long history | estimated heights would make the view jump |

## Design and process notes

- No layout or colour changed, so no FigCraft file was edited. The stepped spinner was already in the approved design
  ("spinner bertahap 8–10 Hz", `docs/audit/karsa-overall-overnight/09-figcraft-karsa-delta.md`, a file that is not committed).
  The live file was not opened in this run.
- One worker ran start-up timings while mapping the code, although its brief forbade it (temporary `HOME`, no change to
  the repo). Its numbers are not used here.

## Next steps (owner)

On a Mac, build the app and look at the spinner and at CPU use while a session works; then push and open the PR.

```sh
sh scripts/build-desktop.sh
git push -u origin feat/karsa-ultra-light-perf-blood
gh pr create --base main --head feat/karsa-ultra-light-perf-blood --title "perf: lighter terminal, slim event stream, calmer desktop app" --body-file docs/perf/karsa-ultra-light-report.md
```
