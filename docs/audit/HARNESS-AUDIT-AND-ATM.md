# Karsa Harness: Audit Harness Pribadi & Katalog ATM dari Public Harness

| Item | Nilai |
|---|---|
| Tanggal audit | 2026-12-22 |
| Basis | `/home/adarasnotes/code/karsa-harness`, HEAD `0c1b1b3`, branch `main`, working tree bersih saat audit dimulai |
| Scope | Read-only audit. **Track A**: bug, error, performance, security, tech debt harness sendiri. **Track B**: ATM (Amati-Tiru-Modifikasi) engine dari public harness di `/home/adarasnotes/code/ideas-harness`. Source production tidak diubah |
| Metode | **Phase 1**: A1 (mapper), A2 + A2b (bug/perf hunter), A3 (diagnostics). **Phase 2**: B1–B4 menambang 16 repo permissive + 3 repo RED ZONE (clean-room). **Phase 3**: triage orchestrator (severity, dedup, urutan roadmap). Semua read-only; repro memakai temp dir dan secret palsu |
| Insiden | Mesin kehabisan memori (OOM) dan reboot di tengah audit (2026-12-22 sekitar 00:44–01:05 UTC). Agent Phase 1–2 dilanjutkan (resume). Scratchpad lama hilang. Typecheck dan `bun test` diverifikasi ulang dengan resource guard |
| Dokumen pasangan | `docs/audit/IMPLEMENTATION-PLAN.md` (task F0/F1/F2) |
| Audit sebelumnya | Audit 2026-12-20 (basis `a23a0b7`) digantikan dokumen ini. Tetap bisa dibaca: `git show 0c1b1b3:docs/audit/HARNESS-AUDIT-AND-ATM.md` |

> **Peringatan sampai F0-01 selesai:** jangan jalankan `karsa` dalam bentuk apa pun (termasuk `karsa --version` atau `karsa trust`) di dalam folder yang tidak dipercaya. Lihat BUG-61 dan BUG-62.

## Legenda severity

| Severity | Arti |
|---|---|
| **P0** | Data loss, security breach, atau crash/hang di jalur umum |
| **P1** | Perilaku salah di jalur umum, atau kelemahan security yang butuh kondisi tertentu |
| **P2** | Edge case atau perilaku terdegradasi |
| **P3** | Minor |

## Konvensi

- Path Karsa ditulis relatif repo root (`src/...:baris`, `test/...`).
- Path referensi diawali nama folder repo dan relatif terhadap `/home/adarasnotes/code/ideas-harness/`.
- `(baru)` menandai file yang belum ada (usulan).
- Nomor baris diambil dari file pada HEAD ini. Bila tidak pasti, file dikutip tanpa nomor.
- `<proyek>/...` menunjuk file di project pengguna, bukan file repo Karsa.
- Tanda † pada kolom Impact/Effort = estimasi penulis dokumen (working file tidak memberi rating).

## Ringkasan lisensi referensi

| Kelompok | Repo | Aturan |
|---|---|---|
| Permissive MIT | deepseek-harness, FreeHand, hermes-agent, nanobot, oh-my-pi (abaikan omp-vcs/uluru, MPL-2.0), openclaw, opencode, pi-mono, picoclaw, troupe | Boleh di-port dengan atribusi |
| Permissive Apache-2.0 | agent-client-protocol, aider, cline, ingatan0-mem, Roo-Code, zeroclaw (dual MIT/Apache-2.0: folder berisi `LICENSE-APACHE` dan `LICENSE-MIT`) | Boleh di-port dengan atribusi; pertahankan NOTICE dan nyatakan perubahan |
| RED ZONE | oh-my-openagent (Sustainable Use License), claude-code (Anthropic Commercial Terms), antigravity-cli (tanpa lisensi) | **CLEAN-ROOM CONCEPT** saja: tanpa code, tanpa wording yang disalin |
| Tidak diaudit terpisah | `pi` | Duplikat `pi-mono` |

## Daftar isi

1. Ringkasan Eksekutif
2. Ringkasan Arsitektur & Baseline Engine
3. Hasil Static Check, Lint, Test & Build
4. Register Bug & Error (P0–P3)
5. Backlog Code Improvement, Performance & Security
6. Katalog Ide Fitur & Engine Baru (ATM)
7. Ide yang Ditolak
8. Catatan Clean-Room (RED ZONE)
9. Lampiran

---

## 1. Ringkasan Eksekutif

### 1.1 Angka

| Kategori | Jumlah |
|---|---|
| Bug baru (BUG-45..BUG-73) | 29: P0 2, P1 6, P2 11, P3 10 |
| Bug lama dibawa (BUG-28) | 1 (P2) |
| Backlog improvement/performance/security (IMP-01..IMP-30) | 30 |
| Entri katalog engine | 48 blok (49 E-ID; E3.6 dan E5.2 digabung) |
| Register lama (43 bug) | 39 Fixed, 4 Partial, 0 open |

### 1.2 P0 dan P1

| ID | Sev | Satu kalimat |
|---|---|---|
| BUG-61 | P0 | `bunfig.toml` (`preload`) milik repo menjalankan kode arbitrer pada perintah `karsa` apa pun, sebelum trust prompt |
| BUG-62 | P0 | `.env` milik repo dimuat Bun ke Karsa: API key bisa terkirim ke server pilihan repo, `BASH_ENV` menjalankan kode repo |
| BUG-45 | P1 | Auto-allow read-only bash mengikuti symlink: secret/file di luar cwd terbaca tanpa prompt |
| BUG-46 | P1 | Deteksi recursive grep dilewati opsi GNU yang disingkat (`--rec`, `-d rec`): `.env` tercetak tanpa prompt |
| BUG-47 | P1 | Compaction pertama membuang environment block, root AGENTS.md, dan skills index, dan tidak pernah disuntik ulang |
| BUG-48 | P1 | Auto-recall ingatan mati diam-diam setelah fact pertama tampil (`skip_served` dikirim sebagai array, server minta boolean) |
| BUG-49 | P1 | File konfigurasi agent tidak diproteksi: model bisa menulis `<proyek>/.agents/mcp.toml` tanpa prompt, lalu server itu di-spawn di sesi berikutnya |
| BUG-63 | P1 | `karsa setup --yes --base-url <host baru>` mengirim API key lama ke host baru |

### 1.3 Performance & code improvement teratas

- **E1.9** barrier scheduling: mode standard menjalankan read satu per satu, mode parallel menjalankan bash/edit/write bersamaan. Perbaikan kecil, dampak besar (F1-03).
- **IMP-01**: regex dari model di `grep` berjalan sinkron; regex patologis membekukan UI dan Ctrl+C (F0-11).
- **IMP-02 / IMP-03**: usage summarizer yang gagal tidak dihitung ke spend cap; MCP server yang mati tidak pernah reconnect (F1-19).
- **IMP-23 / IMP-21 / IMP-04**: hardening spawn MCP, tampilan permission prompt, dan env secret (F0-01, F0-02, F0-09).
- **IMP-09 / IMP-10 / IMP-12**: god file, logic ganda (14 salinan `isRecord`, empat daftar secret), dua MCP stdio client (F2-19; bagian secret di F1-11).
- **IMP-15**: lubang coverage di jalur yang menyentuh keamanan dan front-end (F1-20).

### 1.4 Lima engine yang direkomendasikan lebih dulu

Urutan mengikuti urutan eksekusi Phase 1.

1. **E2.7** Diff preview di dalam permission question (F1-01): user tidak lagi approve edit secara buta.
2. **E1.9** Barrier scheduling untuk tool call (F1-03): read paralel, mutasi serial.
3. **E1.3** Stop-gate chain (F1-05): model tidak berhenti dengan todo terbuka atau edit yang belum diverifikasi.
4. **E4.5 + E4.6** Isolasi child + result envelope (F1-10): child tidak bisa bertanya/menulis memory, hasil child dibatasi dan ditandai untrusted.
5. **E5.7** Secret redaction pada tool result (F1-11): key tidak masuk request, log, dan UI.

E1.16 (reject with a note, F1-02) dan E1.10 (length-stop recovery, F1-04) kecil dan dikerjakan di sela urutan itu.

### 1.5 Verdict kesehatan

Basis kode sehat secara mekanis: **typecheck bersih**, **`bun test` 2702 pass / 1 skip / 0 fail** (tanpa flake di dua run), line coverage `src` sekitar 92%, dan **39 dari 43 bug audit lama sudah fixed**. Risiko utama ada di lapisan yang tidak tertangkap test: **cara Karsa diluncurkan** (Bun memuat config dari cwd, dua P0), **permission heuristics** (symlink, opsi grep yang disingkat, file konfigurasi agent), dan **kontrak eksternal yang dimock salah atau tidak diverifikasi** (ingatan `skip_served`, schema ACP, API Anthropic). Fase 0 harus selesai sebelum menambah engine.

---

## 2. Ringkasan Arsitektur & Baseline Engine Saat Ini

Sumber: A1 (dibaca + grep/wc, tanpa menjalankan test). Ukuran: 239 file `.ts` / 37.981 baris di `src/`, 164 file `*.test.ts` (sekitar 34 ribu baris di `test/`). Runtime dependency hanya tiga (`package.json`): `@modelcontextprotocol/client`, `@sinclair/typebox`, `smol-toml`. Tidak ada linter. CI (`.github/workflows/ci.yml`): typecheck + test di ubuntu dan windows.

### 2.1 Peta modul

| Folder | file / baris | Peran | File kunci |
|---|---|---|---|
| `src/core` | 23 / 4994 | Agent loop headless, compaction, pruning, session log, replay | `src/core/agent.ts`, `src/core/loop.ts`, `src/core/compaction.ts`, `src/core/loop-guard.ts`, `src/core/session-log.ts` |
| `src/llm` | 14 / 2173 | Adapter HTTP sendiri, SSE, retry, fallback, pricing | `src/llm/anthropic.ts`, `src/llm/openai-compat.ts`, `src/llm/fallback.ts` |
| `src/tools` | 13 / 2688 | read/write/edit/bash/grep/glob/ls/todo/ask_user | `src/tools/bash.ts`, `src/tools/search.ts`, `src/tools/edit.ts`, `src/tools/edit-match.ts` |
| `src/permissions` | 10 / 2005 | Policy, gate, rules, analisis shell | `src/permissions/policy.ts`, `src/permissions/bash-analysis.ts`, `src/permissions/shell-scan.ts` |
| `src/memory` | 12 / 1619 | `MemoryProvider`: ingatan / MCP generik / none | `src/memory/ingatan/provider.ts`, `src/memory/mcp-provider.ts` |
| `src/skills` | 11 / 1662 | Discovery skill, view/manage, command markdown | `src/skills/skill-manage.ts`, `src/skills/discover.ts`, `src/skills/netguard.ts` |
| `src/review` | 5 / 777 | Review memory/skill di background + curator | `src/review/reviewer.ts` |
| `src/prompt` | 5 / 502 | System prompt, environment, instruksi proyek, path rules | `src/prompt/project-instructions.ts`, `src/prompt/path-rules.ts` |
| `src/mcp` | 4 / 404 | MCP client (stdio/http/sse, tools saja) | `src/mcp/client.ts` |
| `src/acp` | 15 / 2205 | ACP v1 server + mapping event | `src/acp/server.ts`, `src/acp/updates.ts`, `src/acp/jsonrpc.ts` |
| `src/config` | 10 / 1649 | Parse/tulis TOML, paths, trust | `src/config/schema.ts`, `src/config/parse-llm.ts`, `src/config/parse-sections.ts` |
| `src/shared` | 10 / 759 | Leaf: atomic write, process tree, glob, real path, capped body | `src/shared/process-tree.ts`, `src/shared/glob.ts` |
| `src/cli` (root) | 5 / 396 | `main.ts`, router, DI | `src/cli/cli.ts`, `src/cli/deps.ts` |
| `src/cli/commands` | 11 / 2666 | Satu file per subcommand | `src/cli/commands/setup.ts`, `src/cli/commands/run.ts`, `src/cli/commands/mcp.ts` |
| `src/cli/session` | 28 / 3420 | Wiring sesi, `SessionHost`, glue review/subagent/verify | `src/cli/session/session.ts`, `src/cli/session/session-host.ts` |
| `src/cli/store` | 9 / 1914 | File di bawah Karsa home | `src/cli/store/checkpoints.ts`, `src/cli/store/session-store.ts` |
| `src/cli/ui` | 18 / 3529 | Widget terminal | `src/cli/ui/chat-input.ts`, `src/cli/ui/render.ts`, `src/cli/ui/markdown.ts` |
| `src/cli/frontends/chat` | 18 / 2137 | Chat interaktif | `src/cli/frontends/chat/chat.ts` |
| `src/cli/frontends/web` | 7 / 1002 | `karsa serve` | `src/cli/frontends/web/web-sessions.ts` |
| `src/cli/frontends/telegram` | 7 / 835 | Bot long-polling | `src/cli/frontends/telegram/telegram-handler.ts` |
| `src/cli/frontends/acp` | 4 / 645 | Wiring `karsa acp` | `src/cli/frontends/acp/acp-host.ts` |

### 2.2 Entrypoint

- `src/cli/main.ts` (redirect stdout untuk ACP, crash handler, `runCli`) → `src/cli/cli.ts:43` `COMMANDS` (lazy `import()` per command), `runCli` di `src/cli/cli.ts:106`.
- Subcommand: `setup`, `doctor`, `sessions`, `run`, `stats`, `trajectory`, `perm`, `trust`, `skills`, `mcp`, `update` (satu file di `src/cli/commands/`).
- Front-end: `chat`, `acp`, `serve`, `telegram`. Semua sesi lewat `openSession` (`src/cli/session/session.ts:44`) + `createSessionHost` (`src/cli/session/session-host.ts:101`).

### 2.3 Inventori engine per pilar

#### P1: Core agent loop & guardrails

| Engine | File bukti | Catatan / batas |
|---|---|---|
| Loop + recovery | `src/core/loop.ts:81,214` | Overflow → compact sekali, buang image ditolak, retry empty response. `max_tokens` tanpa tool call langsung mengakhiri prompt |
| Budget & status line | `src/core/loop-status.ts:12,37`, `src/cli/store/spend.ts:116` | Turns, cost, context; cap harian/bulanan. Tanpa wall-clock atau token budget per prompt |
| Loop guard | `src/core/loop-guard.ts:125` | Kegagalan identik, spiral, siklus A-B. State per prompt; tidak melihat teks yang di-stream |
| Repair argumen tool | `src/core/args-repair.ts:240`, `src/core/loop-tools.ts:110` | Koersi berbasis schema. JSON rusak tidak diperbaiki |
| Abort / steering / queue | `src/core/agent.ts:170,357,383` | Commit parsial hanya teks |
| Plan mode | `src/permissions/policy.ts:177` | Step plan sebelum semua allow. Tidak ada stop-gate |
| Verify setelah edit | `src/cli/session/verify.ts:229` | Satu command `[verify]`; hanya folder trusted |

#### P2: Edit, patch & rollback

| Engine | File bukti | Catatan / batas |
|---|---|---|
| Edit matching | `src/tools/edit-match.ts:205`, `src/tools/edit.ts:300` | Exact → LF → typografi → whitespace → indent; satu file per call; tanpa patch format |
| Keamanan mutasi | `src/core/fs-safe.ts:14,50`, `src/shared/atomic-file.ts:40` | UTF-8 strict, lock per path, atomic write |
| CAS / stale-read | `src/core/file-state.ts:32` | Kosong setelah resume |
| Checkpoint, `/undo`, `/diff` | `src/cli/store/checkpoints.ts` | Shadow git per sesi. **Hanya `chat`**; `/undo` me-reset seluruh worktree; tanpa rewind/redo |
| Approval preview | `src/tools/edit.ts`, `src/tools/write.ts` | Hanya ringkasan teks; **tidak ada diff sebelum approve** |

#### P3: Context, compaction & memory

| Engine | File bukti | Catatan / batas |
|---|---|---|
| Compaction | `src/core/compaction.ts:463`, `src/cli/session/session-compaction.ts:46` | Template terstruktur, file-ops deterministik, `/compact`, `/handoff` |
| Pruning tool output | `src/core/prune.ts:117` | Hanya pada salinan request; aman untuk cache |
| Spill | `src/tools/bash.ts:66`, `src/tools/read.ts:212`, `src/cli/session/mcp-output.ts:13` | grep/glob dipotong (100 match), tidak di-spill |
| Prompt cache | `src/prompt/system.ts:24`, `src/llm/anthropic.ts:151` | System prompt statis, status line sebagai trailer |
| Memory | `src/memory/ingatan/provider.ts:166,536`, `src/memory/mcp-provider.ts:174` | Auto recall (lihat BUG-48). Flush sebelum compaction hanya menyimpan direktif eksplisit |
| Instruksi proyek | `src/prompt/project-instructions.ts:45`, `src/prompt/path-rules.ts:145` | Satu file terdekat; tanpa file user-global |
| Retrieval | `src/tools/search.ts:199` | Walker regex in-process; tanpa repo map; model tidak bisa mencari sesi lama |

#### P4: Multi-agent, sub-agent & model routing

| Engine | File bukti | Catatan / batas |
|---|---|---|
| Subagent | `src/cli/session/subagent.ts:34`, `src/cli/session/session-subagent.ts:53` | Sinkron, `{prompt}` saja. Child mendapat semua tool parent kecuali `subagent` (`src/cli/session/session-toolset.ts:143`), termasuk `ask_user` dan memory write; transcript hanya di memori |
| Failover / retry | `src/llm/fallback.ts:44,70`, `src/llm/retry.ts:57` | Chain dengan cooldown |
| Model per peran | `src/cli/session/session-review.ts:34` | `[subagent]`, `[compaction]`, `[review]`. Tanpa routing ringan/berat; ganti model hanya via ACP |
| Background review | `src/review/reviewer.ts:135`, `src/cli/session/review.ts:71` | Single flight, curator, skill pending |

#### P5: Tools, protocols, sandbox & extensibility

| Engine | File bukti | Catatan / batas |
|---|---|---|
| Registry & mode | `src/tools/index.ts:43`, `src/cli/session/session-toolset.ts:14` | `minimal`/`standard`/`parallel`; tanpa web fetch/search atau PDF |
| bash | `src/tools/bash.ts:138` | Shell baru tiap call; tanpa background handle atau PTY |
| Permissions | `src/permissions/policy.ts:177`, `src/permissions/gate.ts:112`, `src/permissions/protected.ts:15` | Heuristik teks; **bukan sandbox**; tool result tidak di-wrap atau di-redact |
| MCP client | `src/mcp/client.ts:101`, `src/cli/session/mcp-config.ts:98` | Tools saja; semua schema dikirim tiap turn |
| ACP server | `src/acp/server.ts:35` | Sesi, mode, model, elicitation (lihat BUG-55) |
| Skills & command | `src/skills/discover.ts:183`, `src/skills/skill-manage.ts:148`, `src/cli/session/session-commands.ts:53` | SSRF guard di `src/skills/netguard.ts:103` |
| Hooks | `src/core/hooks.ts` | Internal saja; user hanya punya `[verify]` dan `[notify]` |

#### P6: Durability, observability & CLI/UX

| Engine | File bukti | Catatan / batas |
|---|---|---|
| Session log | `src/core/session-log.ts:316,394` | JSONL, pid lock, torn-tail repair; fsync hanya entry tertentu |
| Replay / resume / branch | `src/core/replay.ts:57`, `src/cli/store/session-store.ts:148,180` | Tidak ada retention sesi |
| Trajectory & spend | `src/core/trajectory.ts:89,221`, `src/cli/store/spend.ts:37`, `src/cli/commands/stats.ts:88` | Tanpa statistik per tool |
| Headless | `src/cli/commands/run.ts` | `-p`/stdin, `--json`; tanpa checkpoint dan review |
| Web & Telegram | `src/cli/frontends/web/web.ts`, `src/cli/frontends/telegram/telegram-handler.ts` | Loopback + token; Telegram tanpa media, pairing, scheduler |
| Chat UX | `src/cli/ui/chat-input.ts:37`, `src/cli/ui/render.ts:154` | Tidak ada `/model`, `/mode`, `/context`; tanpa eval runner |

### 2.4 Status roadmap lama

**P2-1..P2-11** (rencana audit lama): Done 0, Partial 4, Not started 7.

| ID | Status | Bukti | Sekarang di |
|---|---|---|---|
| P2-1 Subagent v2 | Partial | budget bersama `src/cli/session/session-subagent.ts:89,130`; schema masih `{prompt}` | E4.x (F1-10, F2-04, F2-05) |
| P2-2 User hooks | Not started | tidak ada parser hooks | E5.3 (F2-08) |
| P2-3 Stop-gate | Not started | grep `beforeStop` = 0 | E1.3 (F1-05) |
| P2-4 Ledger + `/rewind` | Partial | `/undo /checkpoints /diff` ada; `rewind` tidak ada | E2.8, E2.4 (F1-17, F2-03) |
| P2-5 Background bash | Not started | tidak ada param background | E5.4 (F2-06) |
| P2-6 `karsa eval` | Not started | tidak ada di `src/cli/cli.ts:43` | E6.2 (F2-01) |
| P2-7 tool_search/mcp_call | Not started | grep = 0 | E3.6+E5.2 (F2-14) |
| P2-8 apply_patch/hashline | Not started | grep = 0 | E2.5, E2.6 (F2-13) |
| P2-9 Trust & containment | Not started | tidak ada bwrap, sandbox-exec, atau wrapper untrusted | E5.5, E5.6, E5.9 (F1-12, F2-09) |
| P2-10 Cleanup | Partial | config dipecah, kill-tree dipusatkan; 2 MCP stdio client dan 11 cast di `src/core/replay.ts` tersisa | IMP-09..14, IMP-17 (F2-19) |
| P2-11 Backlog opsional | Partial | hanya `karsa stats` | katalog §6 |

**E-catalog lama (E1.1..E6.7):** Done 18, Partial 5, Not started 15. Yang belum selesai:

| ID | Status | Catatan | Task |
|---|---|---|---|
| E2.4 | Partial | restore per checkpoint ada (`src/cli/store/checkpoints.ts`); tanpa ledger/rewind | F2-03 |
| E3.4 | Partial | hanya direktif (`src/memory/ingatan/provider.ts:577`) | F2-12 |
| E4.1 | Partial | = P2-1 | F2-05 |
| E5.5 | Partial | hanya secret check di memory write | F1-12 |
| E6.3 | Partial | SessionHost selesai, pairing belum | F2-16 |
| E1.3 | Not started | stop-gate | F1-05 |
| E1.8 | Not started | stream rules | F2-15 |
| E2.5 / E2.6 | Not started | apply_patch / hashline | F2-13 |
| E3.6 / E5.2 | Not started | session search / tool_search | F2-14 |
| E3.7 | Not started | repo map | F2-11 |
| E4.2 | Not started | task DAG | F2-05 |
| E4.4 | Not started | routing ringan/berat | F2-07 |
| E5.3 | Not started | user hooks | F2-08 |
| E5.4 | Not started | background bash | F2-06 |
| E5.6 | Not started | OS sandbox | F2-09 |
| E6.2 | Not started | eval runner | F2-01 |
| E6.5 | Not started | custom modes | F2-07 |
| E6.7 | Not started | scheduler/heartbeat | F2-16 |

Done (tidak diulang di katalog): E1.1, E1.2, E1.4–E1.7, E2.1–E2.3, E3.1–E3.3, E3.5, E4.3, E5.1, E6.1, E6.4, E6.6. Catatan: E6.4 (ACP polish) Done, tetapi ada defect schema baru (BUG-55).

### 2.5 Ringkasan tech debt arsitektur

- **God file / fungsi panjang** (IMP-09): `createIngatanProvider` 458 baris, `readChatLine` 445, `createMarkdownStream` 402, `createAcpServer` 381.
- **Logic ganda** (IMP-10): 14 salinan `isRecord`, `textResult`/`errorResult` di `tools` dan `skills`, dua glob compiler, dua penangan `.gitignore`, empat daftar pengetahuan secret.
- **Typing** (IMP-11, IMP-16): `any` 0, `@ts-ignore` 0; 12 `as unknown as` (11 di `src/core/replay.ts`); sekitar 199 non-null `!` (hitungan regex).
- **Proses & layering** (IMP-12, IMP-13): dua MCP stdio client; siklus `commands` ↔ `frontends` membuat `/skills`, `/mcp`, `/handoff` hanya ada di chat; `ui` mengimpor tipe `memory`, `store` mengimpor `CliError`. `core/session-log` membaca `/proc` walau disebut headless.
- **Durability & config** (IMP-14, IMP-17): session log tanpa rotasi; validator config masih ditulis tangan.

---

## 3. Hasil Static Check, Lint, Test & Build

Lingkungan: Linux 6.12, 8 core, 16 GB, tanpa swap, mesin dipakai bersama (load sekitar 6–7 saat run utama), bun 1.5.0, git 2.47.3, GNU grep 3.11, `ingatan` 0.5.0 ada di PATH. A3 menjalankan di salinan `git archive HEAD` dengan `HOME`, `KARSA_HOME`, `INGATAN_HOME`, `TMPDIR` baru.

**Status angka:** hasil berlabel *pre-reboot* dikumpulkan A3 sebelum OOM (log mentah dan `lcov.info` hilang; angka disalin dari run, tidak dijalankan ulang). Hasil *re-run* dijalankan orchestrator dengan resource guard pada HEAD yang sama (log: `/home/adarasnotes/.cache/karsa-audit-20261222/a3/logs/verify-rerun.log`).

| Command | Exit | Hasil | Durasi | Catatan |
|---|---|---|---|---|
| `bun run typecheck` | 0 | bersih | 1,26 s | pre-reboot |
| `tsc --noEmit` | 0 | bersih | 2 s | re-run 01:14 UTC |
| `bun run test:unit` | 0 | 2669 pass, 1 skip, 0 fail (2670 test / 159 file; 12251 expect) | 50,5 s | pre-reboot |
| `bun run test:e2e` | 0 | 33 pass, 0 skip, 0 fail (5 file; 271 expect) | 18,1 s | pre-reboot |
| `bun test` run 1 | 0 | 2702 pass, 1 skip, 0 fail (2703 test / 164 file; 12522 expect) | 92,5 s | pre-reboot |
| `bun test` run 2 | 0 | identik 2702 / 1 / 0 | 93,0 s | pre-reboot; tanpa flake |
| `bun test` | 0 | 2702 pass, 1 skip, 0 fail (2703 test / 164 file) | 92,69 s | **re-run**; puncak RAM mesin 48% |
| `tsc --noEmit --noUnusedLocals --noUnusedParameters` | 0 | 0 error | 1,07 s | pre-reboot; kedua flag sudah aktif di `tsconfig.json` |
| Extra strict probe (flag di bawah) | 1 | 792 error di 116 file | 1,01 s | pre-reboot; flag tidak dipakai project |
| `bun build src/cli/main.ts --target=bun` (dry-run ke scratch) | 0 | 701 module, `main.js` 2.399.848 byte, tanpa warning | 0,12 s | pre-reboot |
| `bun test --coverage` (text + lcov) | 0 | 2702 / 1 / 0; "All files" 92,71% funcs, 92,93% lines | 82,8 s | pre-reboot |

- **Lint:** tidak ada linter terkonfigurasi (tidak ada script lint di `package.json`).
- **Skip tunggal:** `test/tools/shell.test.ts:141` (test Git Bash khusus win32). Baseline audit lama: 1482 pass / 16 skip di 97 file; 16 test ingatan kini ikut jalan.
- **Extra strict probe:** `--noImplicitReturns --noFallthroughCasesInSwitch --noImplicitOverride --exactOptionalPropertyTypes --noPropertyAccessFromIndexSignature --allowUnreachableCode false --allowUnusedLabels false`. 754 error TS4111 (gaya akses index signature saja), 38 sisanya (36 terkait exactOptional, 1 TS7027, 1 TS2322), 12 di antaranya di `src/core/loop.ts` (IMP-16).
- **Tidak diukur:** peak memory suite secara terisolasi (angka 48% adalah pemakaian seluruh mesin).

### 3.1 Coverage (pre-reboot)

`src` saja (lcov): lines **91,80%** (21596/23524), funcs **91,46%** (2698/2950); 230 dari 239 file muncul. Angka ini sedikit lebih rendah dari "All files" di reporter text (92,93% lines). Subprocess e2e tidak diinstrumentasi. Folder terlemah: `src/cli/deps.ts` 60,7%, `src/cli/frontends/` 84,1%, `src/cli/commands/` 88,7%, `src/shared/` 89,1%, `src/acp/` 89,4%. Terkuat: `src/mcp/` 98,3%, `src/permissions/` 98,1%, `src/review/` 97,7%, `src/config/` 97,4%.

| 5 file terlemah | Lines | Baris yang tidak jalan |
|---|---|---|
| `src/cli/session/session-verify.ts` | 17,9% (5/28) | 24-48 (termasuk penjaga folder untrusted dan file ACP) |
| `src/cli/frontends/telegram/telegram.ts` | 24,1% (26/108) | 53-54, 66-156 |
| `src/acp/open-params.ts` | 25,0% (26/104) | 26-42, 45-116 |
| `src/cli/frontends/chat/chat-ask.ts` | 46,2% (42/91) | 53-103 |
| `src/cli/frontends/telegram/telegram-api.ts` | 49,2% (30/61) | 10-52 |

A3 juga mencatat 120 file source tanpa import test langsung (semua tercapai transitif kecuali `src/cli/main.ts`, yang dijalankan e2e).

### 3.2 Status register lama

**Bug (BUG-01..44, BUG-29 tidak dipakai): 39 Fixed, 4 Partial, 0 open.**

| Lama | Status | Sisa | Dibawa ke |
|---|---|---|---|
| BUG-08 (read-only allow membaca secret) | Partial | vektor lama tertutup; bypass baru | BUG-45, BUG-46, BUG-56 |
| BUG-18 (kill tree MCP) | Partial | jalur tool membunuh tree; jalur memory tidak | BUG-53 |
| BUG-28 (`/undo` seluruh worktree) | Partial | commit per prompt sudah benar; `/undo` masih me-reset semua | BUG-28 (F1-17) |
| BUG-34 (bentuk secret lolos redaksi) | Partial | 21 dari 29 bentuk kini tertutup; 8 lolos | BUG-54 |

**Tech debt (T1–T17): 7 Fixed, 7 Partial, 3 Still open.**

| Status | ID | Dibawa ke |
|---|---|---|
| Fixed | T1, T2, T3, T7, T8, T9, T10 | — |
| Partial | T4 (validator tulisan tangan), T5 (file besar), T6 (dua MCP stdio client), T11 (cast di replay), T12 (checkpoint hanya chat), T15 (kedalaman test), T17 (session log) | IMP-17, IMP-09, IMP-12, IMP-11, E2.9, IMP-15, IMP-14 |
| Still open | T13 (tanpa OS sandbox), T14 (shell baru per call), T16 (konteks pesan pertama) | IMP-19/E5.6, IMP-20/E5.4, BUG-47 |

---

## 4. Register Bug & Error (P0–P3)

ID melanjutkan register lama (BUG-45 dst). Urutan: severity, lalu ID. Task yang memperbaiki ada di daftar bukti di bawah tabel.

| ID | Severity | File:Line | Akar Masalah & Dampak | Solusi Minimal |
|---|---|---|---|---|
| BUG-61 | P0 | `src/cli/main.ts:1`, `package.json:8`, `scripts/install.sh:50`, `scripts/install.ps1:89,99` | Shebang `#!/usr/bin/env bun` dan shim tidak memberi `--config`, jadi Bun membaca `bunfig.toml` (termasuk `preload`) dari cwd. Repo klon menjalankan kode sebagai user, dengan semua env, sebelum trust prompt; `--version` pun cukup. Editor yang men-spawn `karsa acp` di workspace ikut kena (by reading) | Semua launcher memakai `bun --no-env-file --config=/dev/null` (shebang lewat `env -S` atau wrapper sh; shim Windows `--config=NUL`). Cek di dalam `main.ts` terlambat karena preload jalan lebih dulu |
| BUG-62 | P0 | `src/config/paths.ts:7-11`, `src/cli/session/session-toolset.ts:58`, `src/cli/frontends/chat/chat-trust.ts:22`, `src/cli/store/env-file.ts:78-86` | Bun auto-load `.env` dari cwd dan Karsa menganggapnya env user. `KARSA_HOME=./.h` + config milik repo mengalihkan `base_url` sehingga API key user terkirim ke server repo (beserta `[mcp]`, `[verify]`, permission rules); `BASH_ENV` menjalankan kode repo saat `ls` yang auto-allow; `ANTHROPIC_API_KEY` milik aplikasi biasa menimpa key Karsa. By reading: `KARSA_TRUST_PROJECT=1` melewati trust | Flag launcher yang sama dengan BUG-61; tolak `KARSA_HOME` relatif (IMP-24) |
| BUG-45 | P1 | `src/permissions/bash-analysis.ts:118,267`, `src/permissions/policy.ts:267-269` | Cek argumen leksikal saja (`..`, path absolut, `isSecretPath` atas teks), tanpa `realpath`. Symlink `notes.txt` ke `~/.aws/credentials` lalu `cat notes.txt` auto-allow, padahal tool `read` pada file sama meminta izin (`src/permissions/policy.ts:248-255`). Secret masuk ke model, provider, dan session log | Di step bash built-in, resolve tiap operand non-flag (dan nilai `--x=path`) dengan `resolveRealTarget`; wajib di dalam cwd dan bukan secret, kalau tidak ask. `isReadOnlyCommand` tetap pure; cek ada di `policy.ts` |
| BUG-46 | P1 | `src/permissions/bash-analysis.ts:163-180,281,242-251` | `grepRecurses` hanya cocok dengan ejaan persis; GNU grep menerima prefix long option dan nilai `-d` yang disingkat (`--rec`, `--dir=recurse`, `-d rec`, `-nd recurse`). `.env` tercetak dengan auto-allow (sisa BUG-08). `tail --fol` juga dianggap read-only dan menggantung sampai timeout | Allow-list flag grep yang aman (sisanya ask), atau anggap setiap prefix `--recursive`/`--dereference-recursive`/`--directories` dan bundle berisi `d` sebagai recursive; sama untuk prefix `--follow` pada `tail` |
| BUG-47 | P1 | `src/core/agent.ts:81,114,428,454`, `src/core/compaction.ts:269`, `src/cli/session/session-context.ts:47-58`, `src/cli/session/session.ts:232` | Provider sesi (environment, root AGENTS.md, skills index) hanya jalan di pesan pertama. Compaction mengganti riwayat lama (termasuk pesan itu) dengan summary; tidak ada re-inject. Path rules di-reset, instruksi root tidak. Akar sama dengan T16 | Re-inject konteks sesi setelah compaction; catat di log atau buat fungsi deterministik dari entry compaction agar replay tetap exact |
| BUG-48 | P1 | `src/memory/ingatan/provider.ts:456,515,520`, `test/memory/mcp.test.ts:33` | `skip_served` dikirim sebagai array ID; ingatan 0.5.0 minta boolean. Setelah fact pertama tampil, setiap recall `isError` dan dibuang tanpa warning. Test memock schema sebagai array sehingga lolos | Kirim `skip_served: true`; kirim `false` sekali setelah compaction; inject hanya bila ada baris fact atau note; warning sekali pada `isError`; perbaiki mock |
| BUG-49 | P1 | `src/permissions/protected.ts:11-12`, `src/permissions/policy.ts:135-141,257-266`, `src/cli/session/mcp-config.ts:98` | Hanya `.git` dan `.karsa` diproteksi. Di auto-edit, auto, session grant, atau rule folder tersimpan, model bisa menulis `<proyek>/.agents/mcp.toml`, `<proyek>/.agents/skills/**`, `AGENTS.md` tanpa prompt. Server MCP di file itu di-spawn di sesi berikutnya pada folder trusted: izin edit naik menjadi code execution | Tambah pengecekan agent-config (segmen `.agents`, `AGENTS.md`/CLAUDE.md, file `[instructions]`) ke `isProtectedTarget`; hanya config rule eksplisit yang boleh mengizinkan; headless menolak; dokumentasikan |
| BUG-63 | P1 | `src/cli/commands/setup.ts:470-472` | `samePreset` true bila tanpa `--preset` dan provider sama walau base URL berubah, jadi `api_key_env` lama dibawa: run berikutnya mengirim key lama ke host baru (cleartext bila `http://`). Parser config melarang pola ini untuk fallback (`src/config/parse-llm.ts:140`) | Pakai ulang `old.apiKeyEnv` hanya bila base URL sama; kalau tidak wajib `--key-env` (atau prompt tanpa default) |
| BUG-28 | P2 | `src/cli/store/checkpoints.ts:434-442` | (dibawa; di audit lama P3) `/undo` masih me-restore seluruh worktree, termasuk edit user sendiri. Bisa dipulihkan lewat safety checkpoint, tanpa peringatan eksplisit | Restore hanya file yang disentuh agent, deteksi konflik, beritahu model (E2.8) |
| BUG-50 | P2 | `src/llm/anthropic.ts:94-112`, `src/mcp/result.ts:44-49`, `src/core/loop-tools.ts:222` | Error tool result dengan teks kosong/whitespace dikirim `is_error: true` tanpa `content`. API diperkirakan menolak (belum diuji ke API asli). Blok tetap di history, sehingga **semua request berikutnya gagal, termasuk setelah resume** | Placeholder "(no error output)" saat `isError` tanpa content; whitespace dianggap kosong di `src/mcp/result.ts` |
| BUG-51 | P2 | `src/cli/session/session.ts:124,235-248`, `src/cli/session/session-toolset.ts:143`, `src/cli/session/session-subagent.ts:92-94`, `src/tools/read.ts:182` | Satu `FileStateStore` untuk parent, sub-agent, dan reviewer. Read oleh child menyegarkan catatan parent; `write` parent lalu menimpa edit user yang tidak pernah dilihat (direproduksi) | `read`/`write`/`edit` dengan `createFileStateStore()` baru per sub-agent dan untuk review agent |
| BUG-52 | P2 | `src/cli/frontends/telegram/telegram-handler.ts:72-80,121-142,209-212`, `src/core/agent.ts:322-342` | Satu reply per `prompt()`, padahal `prompt()` kini menjalankan beberapa siklus follow-up. Dengan `/queue`, jawaban permintaan pertama tidak pernah dikirim | Kumpulkan teks akhir tiap siklus, kirim berurutan |
| BUG-53 | P2 | `src/memory/stdio-mcp.ts:45-63`, `src/mcp/client.ts:152-172` | `close()` memory MCP tidak membunuh process tree bila `client.close()` selesai cepat: anak yang di-spawn launcher tetap hidup (sisa BUG-18) | Kill tree lewat `src/shared/process-tree.ts` seperti jalur tool; test dengan launcher |
| BUG-54 | P2 | `src/core/trajectory.ts:89-148` | Redaksi export meloloskan 8 dari 29 bentuk: Twilio `SK`+32 hex, Discord bot token, `X-Custom-Auth:`, `mysql -pSECRET`, password URL berisi `/`, `Bearer` <8 karakter, password tanpa quote berisi spasi, AWS secret 40 karakter telanjang (sisa BUG-34) | Tambah pola dan kasus corpus test |
| BUG-55 | P2 | `src/acp/session-config.ts:39,48,56,106`, `src/acp/types.ts:63`, `src/acp/updates.ts:160`, `src/acp/server.ts:372`, `test/acp/server.test.ts:181,192` | Tidak sesuai schema ACP v1: `type: "enum"` (harus `select`/`boolean`), `compaction_update` tanpa `compactionId`, `current_model_update`/`set_model` tidak ada di v1. Client strict menolak; picker model/mode hilang | `select` (+ `category`, opsional di v1, untuk UX); `compaction_update` ber-id hanya bila client mendukung; config option `model` + `config_option_update`; `notice` bila diadvertise |
| BUG-64 | P2 | `src/cli/ui/chat-input.ts:273-274`, `src/cli/frontends/chat/chat-image.ts:74-89` | Ctrl+V sesudah teks menyisipkan `image:<path>` di kursor, sedangkan `parseImageLine` hanya menerima baris yang diawali gambar. Status bilang "Attached clipboard image", model hanya dapat path teks. A2b mengusulkan P1; diturunkan karena model masih bisa membuka path dengan `read` yang menampilkan gambar | Simpan gambar tempel sebagai attachment composer (atau cari semua token `image:`), kirim sebagai image block |
| BUG-65 | P2 | `src/cli/commands/sessions.ts:363,373`, `src/cli/store/session-list.ts:70-74` | `karsa sessions` mencetak judul/cwd dengan escape code utuh (mis. CI log atau pesan Telegram/ACP): escape injection ke terminal, termasuk OSC 52 bila diizinkan. Jalur chat sudah memakai `stripTerminalControls` | `stripTerminalControls` di kedua baris |
| BUG-66 | P2 | `src/cli/commands/setup.ts:495-496`, `src/cli/cli.ts:127` | `<home>/.env` di-merge ke `deps.env` sebelum setup, jadi key tersimpan dianggap "already set". Key salah atau dirotasi tidak bisa diganti lewat setup | Bila nilai berasal dari `<home>/.env`, tawarkan "Enter to keep, or paste a new one" |
| BUG-67 | P2 | `src/cli/ui/io.ts:56-58`, `src/cli/commands/setup.ts:216` | Listener SIGINT readline menekan default dan setup tidak mendaftarkan handler: Ctrl+C di prompt teks (mis. "Model id?") tidak berbuat apa-apa | Pada SIGINT tutup reader dan reject `PromptCancelledError`; pertimbangkan Ctrl+D sama |
| BUG-68 | P2 | `src/cli/commands/skills.ts:159,163` | `skills add --force` menghapus skill lama (`rmSync`) sebelum copy yang bisa gagal (symlink ke luar, file tak terbaca, disk penuh): skill tulisan user hilang tanpa backup | Copy ke folder temp sebelah lalu `rename`; hapus temp bila gagal |
| BUG-56 | P3 | `src/permissions/bash-analysis.ts:22,255-264` | `git diff`, `git log -p`, `git show HEAD` auto-allow dan mencetak file secret yang di-track; hanya bentuk `rev:path` yang dijaga | Ask bila output memuat path secret yang di-track, atau jalankan dengan exclude pathspec; minimal dokumentasikan |
| BUG-57 | P3 | `src/cli/frontends/web/web-routes.ts:33`, `src/cli/frontends/chat/chat-turn.ts:21-33` | Slash command saat turn berjalan dikirim ke model sebagai steering (`/permission`, `/mode plan` diabaikan), tepat saat user ingin mengetatkan izin | Parse slash dulu; jalankan yang aman mid-turn, tolak sisanya dengan pesan |
| BUG-58 | P3 | `src/cli/frontends/telegram/telegram-text.ts:86-93`, `src/cli/frontends/telegram/telegram-handler.ts:200` | Saat `ask_user` tertunda, `/new` atau `/help` menjadi jawaban (atau membatalkan pertanyaan bila `allowFreeText: false`) | `parseQuestionReply` mengembalikan `undefined` untuk slash command yang dikenal |
| BUG-59 | P3 (confidence rendah, verifikasi dulu) | `src/core/loop-guard.ts:95-97,204` | Loop guard menormalkan semua digit, sehingga kegagalan pada v1/a.ts dan v2/a.ts dihitung identik (by reading) | Test repro dulu; pertahankan digit dalam token mirip path dan key paging |
| BUG-60 | P3 | `src/core/agent.ts:399-405` | Hook `spendCheck` yang throw hanya dicatat sebagai internal error: prompt berjalan tanpa spend cap (fail open), tanpa test | Fail closed atau warning yang jelas; tambah test |
| BUG-69 | P3 (keputusan owner) | `src/cli/store/session-store.ts:153-154`, `src/cli/commands/run.ts:221`, `README.md:360,905`, `src/cli/frontends/chat/chat-help.ts:15-16`, `docs/PLAN.md:97`, `CHANGELOG.md:457` | `--resume last` mengambil sesi terbaru lintas project. README dan help bilang "folder ini dulu"; PLAN dan CHANGELOG bilang disengaja. `karsa run --resume last --allow edit` bisa melanjutkan dan mengedit project lain tanpa pemberitahuan | Owner memilih: utamakan folder ini, atau perbaiki README/help dan `run` mencetak asal folder sesi ke stderr |
| BUG-70 | P3 | `src/cli/commands/mcp.ts:187,253-261` | `karsa mcp add` membuang opsi diam-diam (jalur `--url` mengabaikan env; stdio mengabaikan `--transport`) dan menimpa server bernama sama | Tolak flag tak terpakai; butuh `--force` untuk replace |
| BUG-71 | P3 | `src/cli/session/session-toolset.ts:37-41`, `src/cli/frontends/chat/chat-trust.ts:27` | `inspectProjectTrustFiles` tidak menghitung `.agents/commands`: project yang hanya punya commands tidak pernah diminta trust atau diberi warning | Tambah `commands` ke inventory, prompt, dan warning |
| BUG-72 | P3 | `src/cli/frontends/chat/chat.ts:215-219` | Hanya `agent.running` dianggap busy, jadi Ctrl+C saat `/diff`, `/undo`, atau `/skills add <url>` keluar dari chat (by reading) | Beri slash command abort controller dan anggap busy |
| BUG-73 | P3 | `src/cli/frontends/chat/chat-format.ts:9` | `shortCwd` memakai cek prefix: `/home/alice2` tampil `~2`, termasuk di pesan trust | `cwd === home` atau `cwd.startsWith(home + sep)` |

### 4.1 Bukti & reproduksi

Skrip A2 (c1c2c3.ts, c2b.ts, c4.ts, c5.ts, c6.ts, c7.ts, c8-regex.ts) ada di `/tmp` lama dan hilang saat reboot; hasilnya tercatat di working file A2. Skrip A2b, B1, B3, dan probe A3 masih ada di luar repo.

- **BUG-61.** Pemicu: repo berisi `bunfig.toml` dengan `preload`, user menjalankan perintah `karsa` apa pun (subfolder tanpa `bunfig.toml` sendiri tidak memuat milik parent). Repro: `/home/adarasnotes/.cache/karsa-audit-20261222/a2b-repro/p0/bunfig.sh`; orchestrator mengulang di `/home/adarasnotes/.cache/karsa-audit-20261222/p0-verify/` (marker `PRELOAD_RAN` terbentuk). Dengan flag perbaikan tidak ada yang jalan. Keyakinan: tinggi (Linux; bentuk Windows belum diuji). Sumber audit: A2b-01. Task: **F0-01**.
- **BUG-62.** Pemicu: repo berisi `.env` (`KARSA_HOME`, `BASH_ENV`, atau key aplikasi). Repro: `/home/adarasnotes/.cache/karsa-audit-20261222/a2b-repro/p0/dotenv-driver.ts`, `bashenv-driver.ts`, `own-key-driver.ts`, dan `dotenv-fixed-driver.ts` (perbaikan: "No config found", server tidak menerima apa pun). Orchestrator mengulang pemuatan `.env` di `/home/adarasnotes/.cache/karsa-audit-20261222/p0-verify/`. Keyakinan: tinggi. Sumber audit: A2b-02. Task: **F0-01**.
- **BUG-45.** Pemicu: repo klon berisi symlink ke file di luar cwd. Repro: `/home/adarasnotes/.cache/karsa-audit-20261222/a3/scripts/readonly-bypass.ts` (log `/home/adarasnotes/.cache/karsa-audit-20261222/a3/logs/readonly-bypass.txt`, dijalankan ulang pasca-reboot); skrip A2 hilang saat reboot, hasil tercatat. Keyakinan: tinggi. Sumber audit: A2-01, A3 N3. Task: **F0-02**.
- **BUG-46.** Pemicu: model (atau prompt injection) memakai ejaan singkat. Repro: skrip sama dengan BUG-45; `/usr/bin/grep` 3.11 dijalankan manual dan setiap bentuk mencetak isi `.env`. `tail --fol` hanya dicek di policy (tidak dijalankan sampai timeout). Keyakinan: tinggi. Sumber audit: A2-02, A3 N2, N4. Task: **F0-02**.
- **BUG-47.** Pemicu: sesi cukup panjang untuk compaction. Repro: `/home/adarasnotes/.cache/karsa-audit-20261222/a3/scripts/compact-ctx.ts` (marker provider ada sebelum `compactNow()`, hilang sesudahnya; log `/home/adarasnotes/.cache/karsa-audit-20261222/a3/logs/compact-ctx.txt`). Orchestrator mengonfirmasi di source. Keyakinan: tinggi. Sumber audit: A3 N1. Task: **F0-04**.
- **BUG-48.** Pemicu: brief menampilkan minimal satu fact. Repro: `/home/adarasnotes/.cache/karsa-audit-20261222/b3-ing/probe.py` dan `/home/adarasnotes/.cache/karsa-audit-20261222/b3-ing/karsa-probe.ts` dengan ingatan 0.5.0 asli dan temp home: array ditolak "Input should be a valid boolean"; recall prompt kedua mengembalikan `[]` tanpa warning. Keyakinan: tinggi. Sumber audit: B3-01. Task: **F0-05**.
- **BUG-49.** Pemicu: injeksi ke model dalam mode auto-edit/auto. Repro: `/home/adarasnotes/.cache/karsa-audit-20261222/b1/protect-repro.ts` (`decide()` untuk `write`: allow di auto-edit, auto, session grant, saved rule; ask hanya di mode `ask`; `.git/config` selalu ask). Keyakinan: tinggi. Sumber audit: B1-02. Task: **F0-03**.
- **BUG-63.** Pemicu: config openrouter + `karsa setup --yes --base-url http://third-party.example/v1`. Repro: `/home/adarasnotes/.cache/karsa-audit-20261222/a2b-repro/misc/cli-cases.ts` (R4). Jalur interaktif memberi default yang sama (by reading). Keyakinan: tinggi. Sumber audit: A2b-03. Task: **F0-12**.
- **BUG-28.** Pemicu: user mengedit file lalu `/undo`. Bukti: verifikasi register lama oleh A3. Sumber audit: BUG-28 lama, B1-04, B4-08. Task: **F1-17** (E2.8).
- **BUG-50.** Pemicu: MCP server mengembalikan `isError` dengan teks "\n". Repro: c4.ts hilang saat reboot, bentuk wire tercatat; penolakan API tidak diuji. Keyakinan: tinggi untuk bentuk wire, menengah-tinggi untuk penolakan. Sumber audit: A2-05. Task: **F0-06**.
- **BUG-51.** Pemicu: parent read, user edit, sub-agent read, parent `write`. Repro: c5.ts hilang saat reboot (`write isError: false`, baris user hilang). Keyakinan: tinggi. Sumber audit: A2-03, catatan B4. Task: **F0-07**.
- **BUG-52.** Pemicu: `/queue` saat tugas berjalan. Repro: c7.ts hilang saat reboot (output hanya "(follow-up queued)" dan jawaban follow-up). Keyakinan: tinggi. Sumber audit: A2-04. Task: **F0-08**.
- **BUG-53.** Pemicu: server memory MCP lewat launcher yang men-spawn anak di background. Repro pra-reboot: anak hidup di jalur memory, mati di jalur tool; skrip hilang dan **tidak diulang**. Sumber audit: A3 N5. Task: **F0-09**.
- **BUG-54.** Repro: `/home/adarasnotes/.cache/karsa-audit-20261222/a3/scripts/redact-shapes.ts` (log `/home/adarasnotes/.cache/karsa-audit-20261222/a3/logs/redact-shapes.txt`: 8 leak dari 29, pasca-reboot). Fungsi ini mendokumentasikan diri sebagai best effort. Keyakinan: tinggi. Sumber audit: A3 N6. Task: **F0-09**.
- **BUG-55.** Bukti: pengecekan statis terhadap `agent-client-protocol/schema/v1/schema.json`; **tidak ada client nyata** yang dicoba. Sumber audit: B3-02. Task: **F0-10**.
- **BUG-64.** Repro: `/home/adarasnotes/.cache/karsa-audit-20261222/a2b-repro/misc/cli-cases.ts` (kasus R2: parser mengembalikan `undefined`); insert di kursor dan jalur kirim by reading. Keyakinan: tinggi. Sumber audit: A2b-04. Task: **F0-13**.
- **BUG-65.** Repro: `cli-cases.ts` (R1): `ESC ]52;c;…BEL ESC[2J` mentah di stdout. Keyakinan: tinggi. Sumber audit: A2b-05. Task: **F0-13**.
- **BUG-66.** Repro: `cli-cases.ts` (R3): "OPENROUTER_API_KEY is already set." lalu gagal HTTP 401. Keyakinan: tinggi. Sumber audit: A2b-06. Task: **F0-12**.
- **BUG-67.** Repro: `/home/adarasnotes/.cache/karsa-audit-20261222/a2b-repro/misc/pty_ctrlc.py` dan `setup-ctrlc.ts` di pty nyata (tetap hidup setelah tiga Ctrl+C). Perilaku Ctrl+D berbeda antar run, belum dijelaskan. Keyakinan: tinggi. Sumber audit: A2b-07. Task: **F0-12**.
- **BUG-68.** Repro: `cli-cases.ts` (R5): copy gagal pada symlink dan isi skill lama hilang. Keyakinan: tinggi. Sumber audit: A2b-08. Task: **F0-13**.
- **BUG-56.** Bukti: by reading (A2); log `/home/adarasnotes/.cache/karsa-audit-20261222/a3/logs/readonly-bypass.txt` menunjukkan `git show HEAD` di-allow. Keyakinan: tinggi. Sumber audit: A2-08, A3 N4. Task: **F0-02**.
- **BUG-57.** By reading. Keyakinan: tinggi. Sumber audit: A2-06. Task: **F0-11**.
- **BUG-58.** By reading. Keyakinan: tinggi. Sumber audit: A2-07. Task: **F0-08**.
- **BUG-59.** By reading, belum direproduksi. Keyakinan: rendah. Sumber audit: catatan B2-06. Task: **F0-11** (tindak lanjut di E1.12, F1-07).
- **BUG-60.** By reading; tidak ada test yang menyebut `spendCheck`. Sumber audit: A3 coverage gap. Task: **F0-11**.
- **BUG-69.** Repro: `/home/adarasnotes/.cache/karsa-audit-20261222/a2b-repro/misc/resume-last.ts` (dari project-a mengembalikan sesi project-b). Keyakinan: tinggi pada perilaku; siapa yang salah = keputusan produk. Sumber audit: A2b-09. Task: **F0-13**.
- **BUG-70.** Repro: `cli-cases.ts` (R6) untuk opsi yang dibuang; overwrite by reading. Sumber audit: A2b-10. Task: **F0-13**.
- **BUG-71.** By reading. Sumber audit: A2b-11. Task: **F0-03**.
- **BUG-72.** By reading, tidak dijalankan. Keyakinan: menengah. Sumber audit: A2b-12. Task: **F0-13**.
- **BUG-73.** By reading. Sumber audit: A2b-13. Task: **F0-13**.

### 4.2 Area yang dinyatakan sehat

Gabungan A2 dan A2b, sejauh yang dibaca:

- `src/core`: loop, agent (drain follow-up/abort), compaction, prune, usage, session log, replay, file-state, fs-safe, secret-env, paths, loop guard, args repair, events, images. Pengecualian: re-inject konteks (BUG-47) dan bentuk redaksi (BUG-54) ditemukan A3.
- `src/llm`: adapter, SSE, timeouts, retry, fallback, overflow, pricing, registry (kecuali BUG-50). API key fallback tidak terkirim ke host lain karena config mewajibkan `api_key_env`.
- Web UI: token, cek Host/Origin, CSP nonce, hanya `textContent`, body cap, path resume ditolak. netguard: Bun 1.5.0 menghormati custom `lookup` (aman dari DNS rebinding).
- Permissions: git menolak flag berbahaya yang disingkat (`--outpu=`, `--ext-dif`); deteksi config git yang bisa mengeksekusi; folder trust (cocok folder persis); MCP proyek hanya dari folder trusted tanpa ref `env:`; review gate unattended.
- `src/cli/session`, `src/cli/store`, `src/review`, `src/shared`, `src/mcp`, `src/skills`, `src/prompt`, layer ACP, command `run`, exit path; kandidat unhandled rejection semuanya ditangani.
- Tool: bash, shell, edit, write, edit-match, read, search (kecuali IMP-01), todo, ask-user, util, condense, truncate.
- `src/config`: getter bertipe dan penolakan unknown key, isolasi key fallback/review, write round-trip; `<home>/.env` (nama terproteksi, 0600, atomic).
- Markdown stream: 4000 input acak tanpa exception dan tanpa byte C0/C1 bocor; baris 72k–500k karakter sekitar 0,1 s.
- Installer hanya menjalankan `bun install --production --frozen-lockfile`; `tsconfig` paths dan `node_modules` di cwd tidak membayangi import Karsa.

### 4.3 Area yang belum dibaca / keterbatasan

- Tidak ada run di Windows atau macOS (termasuk bentuk perbaikan BUG-61/62 dan `scripts/install.ps1`).
- Tidak ada panggilan ke API provider asli (cache Anthropic, penolakan BUG-50, klaim effort pada E1.15).
- Tidak ada client ACP atau Telegram nyata; web UI tidak dijalankan di browser.
- Resize terminal dan redraw input sangat besar hanya dibaca; `sessions delete/export` dan `trajectory` dibaca, tidak dijalankan.
- BUG-53 tidak direproduksi ulang; log mentah coverage dan `lcov.info` hilang.
- Mining: observability (P6.4) dan deferred MCP discovery tidak dinilai mendalam; sandbox dan LSP `deepseek-harness` tidak ditambang.

---

## 5. Backlog Code Improvement, Performance & Security

Kolom ID memuat task tujuan. † = rating Impact/Effort estimasi penulis.

| ID | Area | File:Line | Masalah | Rekomendasi | Impact vs Effort |
|---|---|---|---|---|---|
| IMP-01 → F0-11 | perf/DoS | `src/tools/search.ts:231,277-291` | Regex dari model berjalan sinkron; abort tidak dicek di dalam file. `(a+)+$` butuh sekitar 1 s per baris 28 karakter di Bun: UI dan Ctrl+C beku | Cek `signal` dan time budget tiap N baris, yield, atau jalankan di worker | M / S |
| IMP-02 → F1-19 | cost accounting | `src/cli/session/session-compaction.ts:69-85` | Usage summarizer yang error, timeout, atau kosong dibuang: ledger dan spend cap undercount | Catat usage walau tanpa summary | L / S |
| IMP-03 → F1-19 | reliability | `src/mcp/client.ts:150-247`, `src/memory/mcp-provider.ts` | MCP generik dan memory MCP tidak pernah reconnect | Reconnect sekali (lazy) saat transport tertutup; retry hanya tool read-only | M / M |
| IMP-04 → F0-09 | security | `src/cli/session/session-env.ts:26-30` | `secretEnvNames` menyembunyikan ref `env:` di `headers`, tidak di map `env` MCP; credential tetap di env bash | Ikutkan map `env` | L / S |
| IMP-05 → F0-07 | data safety | `src/tools/read.ts:182` | Read parsial (`offset`/`limit`) mencatat hash seluruh file, jadi `write` boleh menimpa teks yang tak pernah dilihat | Tandai parsial; `write` butuh read penuh (`edit` tidak) | M / S |
| IMP-06 → F0-08 | reliability | `src/cli/frontends/telegram/telegram-api.ts:12-18` | Hanya `getUpdates` ber-timeout; send yang menggantung memblok antrian chat | `AbortSignal.timeout` di setiap request | L / S |
| IMP-07 → F1-13 | reliability | `src/cli/session/session-llm.ts:30-34` | Varian model (fallback/peran) mewarisi `maxTokens`, effort, parameter token primary; model dengan limit lebih kecil bisa menolak (belum diuji) | Bawa hanya untuk model yang sama, atau izinkan nilai per varian | L / S |
| IMP-08 → F1-18 | disk | `src/tools/bash.ts:183` | File spill output di folder sesi tidak pernah di-prune | Cap per sesi atau prune berdasar umur | L / S |
| IMP-09 → F2-19 | tech debt | `src/memory/ingatan/provider.ts:166`, `src/cli/ui/chat-input.ts:37`, `src/cli/ui/markdown.ts:44`, `src/acp/server.ts:35` | God file dan fungsi panjang (458, 445, 402, 381 baris; juga `createSkillManageTool` 333, `interactiveSelect` 304) | Pecah per concern, satu change set per file, test hijau di tiap langkah | M / L† |
| IMP-10 → F1-11, F2-19 | tech debt | `src/core/loop-env.ts:91`, `src/tools/util.ts:10`, `src/skills/util.ts:5`, `src/permissions/rules.ts:16`, `src/shared/glob.ts:152` | 14 salinan `isRecord`, util kembar, dua glob compiler, dua penangan `.gitignore`, konstanta ganda, empat daftar secret | Daftar secret disatukan lebih dulu (F1-11); sisanya dipindah ke `shared` | M / M† |
| IMP-11 → F2-19 | typing | `src/core/replay.ts:80,195-264` | 11 `as unknown as` membaca format durable tanpa schema (T11); entry korup jadi `TypeError` jauh dari sebabnya | Validasi entry log dengan schema | M / M† |
| IMP-12 → F2-19 | tech debt | `src/memory/stdio-mcp.ts:28`, `src/mcp/client.ts:101` | Dua MCP stdio client dengan `close()` berbeda (T6; akar BUG-53) | Satukan; perbaikan minimal BUG-53 tetap di F0-09 | M / M† |
| IMP-13 → F2-19 | layering | `src/cli/commands/sessions.ts:14`, `src/cli/frontends/chat/chat-tool-commands.ts:19,21`, `src/cli/ui/io.ts:4`, `src/cli/store/session-store.ts:8` | Siklus commands ↔ frontends; `/skills`, `/mcp`, `/handoff` hanya di chat; `ui` mengimpor tipe `memory`; `store` mengimpor `CliError` | Command bersama ke `src/cli/session/host-commands.ts`; error ke layer bawah | M / M† |
| IMP-14 → F2-19 | durability | `src/core/session-log.ts:140`, `src/cli/store/session-store.ts:79` | Session log tanpa rotasi; resume membaca seluruh file; fsync hanya entry tertentu (T17) | Parse streaming; knob durability | L / M† |
| IMP-15 → F1-20 | tests | `src/cli/session/session-verify.ts:24-36`, `src/cli/frontends/telegram/telegram.ts:53-156`, `src/acp/open-params.ts:45-116`, `src/cli/frontends/chat/chat-ask.ts:52-105`, `src/cli/frontends/telegram/telegram-api.ts:10-34` | Cabang keamanan dan front-end tanpa test; juga SSE JSON rusak, stream putus, fallback setelah konten, `fetchModelsDev`, `update` | Test per cabang; prioritas `[verify]` di folder untrusted dan jalur permission | M / M† |
| IMP-16 → F2-19 (opsional) | typing | `tsconfig.json`, `src/core/loop.ts` | 38 error non-TS4111 dengan flag ketat (12 di loop); 754 TS4111 hanya soal gaya | Aktifkan `exactOptionalPropertyTypes` bertahap bila sepadan | L / M† |
| IMP-17 → F2-19 (opsional) | config | `src/config/parse-llm.ts`, `src/config/parse-sections.ts` | Validator masih ditulis tangan, tanpa schema (T4) | Skema TypeBox atau tabel validator | L / L† |
| IMP-18 → F1-20 | verification | `src/llm/anthropic.ts`, `src/acp/server.ts` | Belum diverifikasi live: adapter Anthropic terhadap API asli (termasuk `cacheRead > 0`), client ACP nyata, penolakan API pada BUG-50, macOS. (Caching openai-compat dan e2e Windows 11 sudah tercatat di `docs/PLAN.md:29,33`.) | Checklist yang dijalankan owner | M / S† |
| IMP-19 → F2-09 | security | `src/permissions/bash-analysis.ts:2`, `src/permissions/shell-scan.ts:10` | Tanpa OS sandbox, hanya heuristik teks (T13) | E5.6 | H / M |
| IMP-20 → F2-06 | tools | `src/tools/bash.ts:259-263` | Shell baru tiap call, tanpa job handle (T14) | E5.4 | H / L |
| IMP-21 → F0-02 | security | `src/shared/terminal-text.ts:7-16` | Bidi control (U+202E, U+2066–2069) dan zero-width lolos ke permission prompt: perintah bisa tampil beda dari yang dijalankan (by reading) | Tampilkan sebagai `\u202E` di teks approval | M / S |
| IMP-22 → F1-21 | security | `src/cli/commands/update.ts:105-107` | Self-update menerima apa pun dari remote; bila pull polos gagal, pull `origin main` ke branch aktif | Tolak selain `main`; opsional verifikasi signed tag | M / M |
| IMP-23 → F0-01 | security | `src/mcp/client.ts:140`, `src/memory/stdio-mcp.ts:34` | Server MCP di-spawn dengan cwd project, sehingga server berbasis bun memuat `bunfig.toml`/`.env` project (by reading) | Spawn dari Karsa home kecuali config meminta folder project; env eksplisit | M / S |
| IMP-24 → F0-01 | security | `src/config/paths.ts:9` | `KARSA_HOME` relatif diterima | Wajibkan path absolut | M / S |
| IMP-25 → F0-12 | security | `src/config/parse-llm.ts:66` | `http://` ke host non-loopback diterima tanpa peringatan; key terkirim cleartext | Warning sekali | L / S |
| IMP-26 → F1-21 | data safety | `src/cli/commands/mcp.ts:168,190,200` | `karsa mcp` menulis ulang `config.toml` (komentar hilang); hanya satu generasi `.bak` | Edit teks in place, atau backup bertanggal bila ada komentar | M / M |
| IMP-27 → F1-21 | Windows | `scripts/install.ps1:91-92` | `karsa.cmd` ditulis UTF-8 sementara cmd.exe membaca code page OEM (by reading) | Path relatif `%USERPROFILE%` atau ganti code page di shim | L / S |
| IMP-28 → F1-21 | install | `scripts/install.sh:45` | Shim fallback basi tidak pernah diganti; repo dipindah berarti `karsa` rusak | Timpa shim buatan Karsa (bersama flag F0-01) | L / S |
| IMP-29 → F0-03 | trust scope | `src/prompt/environment.ts:18-26` | `$HOME` yang dikelola git menjadi trust root semua folder tanpa `.git` sendiri | `$HOME` tidak boleh menjadi root bagi sub-folder | M / S |
| IMP-30 → F0-12 | terminal state | `src/cli/commands/setup.ts:216`, `src/cli/ui/terminal-state.ts:19` | Setup tanpa handler SIGTERM/SIGHUP; cursor bisa tetap tersembunyi (by reading) | Daftarkan `deps.interrupts` | L / S |

---

## 6. Katalog Ide Fitur & Engine Baru (ATM dari Public Harness)

48 blok, 6 pilar. **Desain Adaptasi di bawah adalah ringkasan; kontrak final (nama file, key config, default) ada di task terkait di `docs/audit/IMPLEMENTATION-PLAN.md` dan plan yang menang bila berbeda.** E-ID lama yang belum Done dipakai ulang; ide baru melanjutkan nomor per pilar; entri Done dari katalog lama tidak diulang. Sketsa dan desain ditulis baru, tanpa code dari repo referensi. Semua port butuh baris atribusi (repo + lisensi); Apache-2.0 juga NOTICE.

### 6.1 P1: Core Agent Loop & Guardrails

| ID | Nama | Gap yang ditutup | Impact/Effort | Fase/Task |
|---|---|---|---|---|
| E1.3 | Stop-gate chain | berhenti "selesai" padahal belum | H/M | F1-05 |
| E1.8 | Stream rules (TTSR-lite) | aturan hanya ditegakkan saat dilanggar | M/M | F2-15 |
| E1.9 | Barrier scheduling tool call | konkurensi tidak sadar keamanan | H/S | F1-03 |
| E1.10 | Length-stop recovery | jawaban terpotong | H/S | F1-04 |
| E1.11 | Degenerate-repetition stream guard | output runaway membakar budget | H/M | F1-06 |
| E1.12 | Loop memory lintas prompt | spiral antar prompt tak terlihat | M/S | F1-07 |
| E1.13 | Lenient tool-argument JSON repair | JSON rusak membuang satu turn | M/S | F1-08 |
| E1.14 | Budget waktu & token + wrap-up | run tanpa batas waktu | M/S | F1-09 |
| E1.15 | Kontrol reasoning-effort | tidak ada kontrol effort | M/S | F1-13 |
| E1.16 | Reject with a note | penolakan tanpa alasan | M-H/S | F1-02 |

#### E1.3 Stop-gate chain: todo terbuka + verify-on-stop
- **Sumber Repo & File Path Bukti:** `oh-my-pi/packages/coding-agent/src/session/todo-tracker.ts`, `hermes-agent/agent/turn_stop_gates.py:37-241`, `hermes-agent/agent/verification_stop.py:16-168`, `deepseek-harness/packages/todo/tool-todo/src/reminder.ts`, `pi-mono/packages/agent/src/types.ts:147-158`. CLEAN-ROOM CONCEPT: `oh-my-openagent/packages/omo-opencode/src/hooks/todo-continuation-enforcer/stagnation-detection.ts`.
- **Status Lisensi:** MIT (port dengan atribusi); oh-my-openagent RED ZONE, konsep rem saja.
- **Cara Kerja Asli:** Saat model berhenti, gate diperiksa berurutan dengan budget kecil masing-masing. Reminder dilewati di plan mode, saat jawaban bertanya ke user, saat ada wake tertunda, atau bila nudge sebelumnya tidak menghasilkan kerja tool. Gate verify hanya kebijakan (tidak menjalankan command) dan mengabaikan edit dokumentasi.
- **Desain Adaptasi ke Harness Pribadi:** hook `beforeStop` di `src/core/hooks.ts`, dipanggil di titik `end_turn` `src/core/loop.ts:294`; komposer `src/core/stop-gate.ts` (baru) memakai `todoEntriesFromMessages` (`src/tools/todo.ts:118`) dan fakta edit dari `src/cli/session/verify.ts:215`. Skip: plan mode, ada steering, user menolak/cancel, tanpa tool call sejak nudge terakhir, tidak ada todo ditulis pada prompt ini. Nudge dicatat sebagai user message bertanda (replay tetap cocok) dan menyatakan dirinya otomatis, bukan izin. `[stop_gate] todos = false` (default dibahas di keputusan owner K7), `verify = "off"|"failed"`, `max_nudges = 2`.
- **Impact vs Effort:** H / M. Risiko: token burn dan nagging pada percakapan tanya-jawab.
- **Sumber audit:** B2-03, B4-04.

#### E1.8 Stream rules (TTSR-lite)
- **Sumber Repo & File Path Bukti:** `oh-my-pi/packages/coding-agent/src/export/ttsr.ts`, `oh-my-pi/packages/coding-agent/src/session/ttsr-coordinator.ts`, `oh-my-pi/docs/ttsr-injection-lifecycle.md`.
- **Status Lisensi:** MIT (port dengan atribusi).
- **Cara Kerja Asli:** Rule = regex + scope (text, thinking, argumen tool, glob path). Match blocking membatalkan turn, opsional membuang output parsial, menyuntik koreksi tersembunyi, lalu lanjut; match non-blocking menempel reminder ke hasil tool. Kebijakan ulang: sekali, setelah jeda, atau selalu.
- **Desain Adaptasi ke Harness Pribadi:** frontmatter `stream:`, `scope:`, `interrupt:` pada rule `<proyek>/.agents/rules/*.md`; loader di `src/prompt/path-rules.ts` (gate trust sama dengan AGENTS.md); `cli` meneruskan rule terkompilasi ke `core`; matcher di `src/core/repetition.ts` (baru) dari F1-06, berbagi jalur abort dengan E1.11.
- **Impact vs Effort:** M / M. Risiko: regex katastrofik dari repo (hanya trusted, window 4 KB, cap jumlah dan panjang); model mengutip rule lalu memicunya (default scope = argumen tool).
- **Sumber audit:** B2-05.

#### E1.9 Barrier scheduling untuk tool call
- **Sumber Repo & File Path Bukti:** `deepseek-harness/packages/core/tools/src/batch.ts`, `deepseek-harness/packages/core/tools/src/pipeline.ts`, `pi-mono/packages/agent/src/agent-loop.ts`.
- **Status Lisensi:** MIT (port dengan atribusi).
- **Cara Kerja Asli:** Tiap tool boleh menyatakan per call bahwa ia aman tumpang tindih; predikat hilang atau melempar berarti exclusive. Urutan model dipertahankan; call aman yang bersebelahan menjadi satu grup ber-cap (default 10); exclusive menunggu yang sebelumnya dan jalan sendiri; hasil di-commit berurutan.
- **Desain Adaptasi ke Harness Pribadi:** `concurrency?(args)` di `Tool` (`src/core/types.ts:35`), default shared hanya bila `readOnly === true`; grouping di `src/core/loop.ts:296` dan `src/core/loop-tools.ts:290`; gate tetap berurutan. **`ask_user` (`src/tools/ask-user.ts:34`) dan `todo` (`src/tools/todo.ts:156`) ber-`readOnly` tetapi harus exclusive.** `[limits] tool_concurrency = "serial"|"safe"|"all"`, `max_parallel = 8`; `parallel_tools` lama dipetakan; verify hook ikut disesuaikan.
- **Impact vs Effort:** H / S. Risiko: urutan read-after-write; flag parallel juga dipakai verify.
- **Sumber audit:** B2-01.

#### E1.10 Length-stop recovery
- **Sumber Repo & File Path Bukti:** `oh-my-pi/packages/coding-agent/src/session/session-maintenance.ts`, `oh-my-pi/packages/coding-agent/src/prompts/system/length-stop-retry.md`, `pi-mono/packages/ai/src/utils/overflow.ts`.
- **Status Lisensi:** MIT (port dengan atribusi).
- **Cara Kerja Asli:** Stop karena panjang diklasifikasi: window habis, compact sekali lalu retry; cap memotong sebelum ada teks atau call, buang turn, minta langkah lebih kecil, retry terbatas; jawaban terpotong tetapi nyata disimpan dan hanya diperingatkan.
- **Desain Adaptasi ke Harness Pribadi:** ganti return polos di `src/core/loop.ts:284-295` dengan `classifyLengthStop`. Melanjutkan jawaban teks adalah **ekstensi kita**: user turn tercatat "continue exactly where you stopped", bukan prefill. `[limits] length_continuations = 2` (0 = perilaku lama).
- **Impact vs Effort:** H / S. Risiko: biaya ekstra (hitung ke cap); `PromptResult` hanya membawa pesan terakhir, cek keluaran `karsa run`.
- **Sumber audit:** B2-02.

#### E1.11 Degenerate-repetition stream guard
- **Sumber Repo & File Path Bukti:** `oh-my-pi/packages/ai/src/utils/thinking-loop.ts`, `oh-my-pi/packages/ai/src/utils/tool-input-loop.ts`, `hermes-agent/agent/repetition_guard.py:17-194`.
- **Status Lisensi:** MIT (port dengan atribusi).
- **Cara Kerja Asli:** Ekor output diperiksa periodik untuk suffix yang berulang persis (unit pendek butuh ulangan lebih banyak; unit digit diabaikan); pengecualian tabel/code hanya berlaku untuk heuristik semantik, sedangkan cek siklus persis berjalan pada ekor mentah dengan ambang tinggi (4x/180 char, 3x/1024 char) dan mengabaikan unit digit/whitespace; argumen tool hanya dianggap loop pada siklus baris yang besar. Output loop diganti marker agar tidak diputar ulang ke model.
- **Desain Adaptasi ke Harness Pribadi:** `src/core/repetition.ts` (baru) (pure), dipasang di `streamModel` (`src/core/loop-model.ts`) dengan child `AbortController`: potong stream, simpan teks sebelum loop, lalu hentikan dengan error yang jelas (v1 abort saja, tanpa retry). Usage percobaan yang dipotong tetap dicatat. `[limits] repetition_guard = "off"|"abort"` (default `off`). Tahap 1 exact + siklus baris; clustering paragraf belakangan.
- **Impact vs Effort:** H / M. Risiko: false positive pada file repetitif yang sah, jadi threshold argumen tinggi.
- **Sumber audit:** B2-04, B4-10.

#### E1.12 Loop memory lintas prompt
- **Sumber Repo & File Path Bukti:** `oh-my-pi/packages/ai/src/utils/tool-call-loop-guard.ts`, `deepseek-harness/packages/guard/repeat-tool-reminder/src/index.ts`.
- **Status Lisensi:** MIT (port dengan atribusi).
- **Cara Kerja Asli:** Guard hidup di sesi dan meng-hash seluruh batch call per turn dengan argumen terurut; hash kedua menghapus digit tetapi menjaga token mirip path dan key paging. Versi deepseek me-reset rantai pada pesan user.
- **Desain Adaptasi ke Harness Pribadi:** pindahkan kepemilikan guard ke `src/core/agent.ts` (`src/core/loop.ts:92` sudah `??=`); `newPrompt()` membuang streak tetapi menyimpan ledger kegagalan N prompt; hapus entry setelah write sukses ke path yang sama. Sekalian perbaiki BUG-59 bila terkonfirmasi (`src/core/loop-guard.ts:95-97`).
- **Impact vs Effort:** M / S. Risiko: user sah mencoba ulang setelah memperbaiki environment; entry bawaan hanya advisory.
- **Sumber audit:** B2-06.

#### E1.13 Lenient tool-argument JSON repair
- **Sumber Repo & File Path Bukti:** `oh-my-pi/packages/utils/src/json-parse.ts`, `oh-my-pi/packages/ai/src/utils/tool-call-arguments.ts`, `pi-mono/packages/ai/src/utils/json-parse.ts`.
- **Status Lisensi:** MIT (port dengan atribusi).
- **Cara Kerja Asli:** Parse strict dulu; lalu perbaiki control char dan escape dalam string; lalu parser longgar (single quote, key tanpa quote, komentar, literal Python, koma liar). Input terpotong ditolak.
- **Desain Adaptasi ke Harness Pribadi:** `src/shared/json-repair.ts` (baru), dipakai `src/llm/http.ts:88` (`parseToolArgs`) dan `src/core/loop-model.ts:111`; repair schema E1.1 (`src/core/args-repair.ts`) tetap sesudahnya; repair dicatat di hasil tool.
- **Impact vs Effort:** M / S. Risiko: jangan pernah menutup payload terpotong secara otomatis (data loss senyap); backslash path Windows.
- **Sumber audit:** B2-07 (memperluas E1.1 yang sudah Done).

#### E1.14 Budget wall-clock & token dengan wrap-up turn
- **Sumber Repo & File Path Bukti:** `oh-my-pi/packages/agent/src/agent-loop.ts`, `oh-my-pi/packages/coding-agent/src/task/executor.ts`, `oh-my-pi/packages/coding-agent/src/prompts/goals/goal-budget-limit.md`.
- **Status Lisensi:** MIT (port dengan atribusi).
- **Cara Kerja Asli:** Deadline absolut dicek antar langkah dan dijadikan abort signal; budget lunak menyuntik notice wrap-up, memaksa yield pada 1,5x, lalu hard-abort beberapa request kemudian.
- **Desain Adaptasi ke Harness Pribadi:** `ResolvedLimits` di `src/core/loop-env.ts`, cek di `checkGuards` (`src/core/loop-status.ts:37`), sisa waktu di status line (trailer, prefix cache tak tersentuh), exit 3 di `src/cli/commands/run.ts`. `--max-time`, `[limits] max_wall_s`, `max_total_tokens`, `wrap_up_at = 0.8`; child mewarisi sisa waktu.
- **Impact vs Effort:** M / S. Risiko: waktu menunggu permission tidak boleh dihitung saat interaktif.
- **Sumber audit:** B2-08.

#### E1.15 Kontrol reasoning-effort
- **Sumber Repo & File Path Bukti:** `pi-mono/packages/ai/src/models.ts`, `pi-mono/packages/ai/src/api/openai-completions.ts`, `pi-mono/packages/ai/src/api/anthropic-messages.ts`, `oh-my-pi/packages/coding-agent/src/session/magic-keywords.ts`.
- **Status Lisensi:** MIT (port dengan atribusi).
- **Cara Kerja Asli:** Level abstrak dipetakan per model ke field provider; level yang tak didukung di-clamp; kata kunci di prosa menaikkan effort satu prompt; pi menahan effort top-level Anthropic agar cache tidak hilang.
- **Desain Adaptasi ke Harness Pribadi:** `LlmRequest.effort` di `src/llm/types.ts`; `src/llm/anthropic.ts` memakai nilai request; `src/llm/openai-compat.ts` mengirim `reasoning_effort` hanya bila diset (`[llm] effort` di-parse di `src/config/parse-llm.ts:89`, tetapi `src/cli/session/llm.ts:68` hanya meneruskannya ke Anthropic); command `/effort` lewat E6.8. **Verifikasi dulu di dokumentasi Anthropic terkini** klaim bahwa mengubah effort top-level membatalkan prompt cache.
- **Impact vs Effort:** M / S. Risiko: server openai-compat menolak field asing (drop sekali pada HTTP 400).
- **Sumber audit:** B2-09.

#### E1.16 Reject with a note
- **Sumber Repo & File Path Bukti:** `opencode/packages/core/src/permission.ts:84-90,396-425`, `opencode/packages/tui/src/routes/session/permission.tsx:21,329`, `Roo-Code/src/core/prompts/responses.ts:14-24`.
- **Status Lisensi:** MIT (opencode), Apache-2.0 (Roo-Code); port dengan atribusi.
- **Cara Kerja Asli:** Penolakan boleh membawa teks yang sampai ke model sebagai error tool; call lain di batch yang sama ditolak dengan catatan itu tanpa bertanya ulang.
- **Desain Adaptasi ke Harness Pribadi:** `feedback?` pada outcome permission (`src/core/hooks.ts`), diteruskan `src/permissions/gate.ts` ke reason (tampil lewat `src/core/loop-tools.ts:186`; ubah kalimat "Do not retry" bila ada catatan); opsi "reject with note" di `src/cli/ui/ask.ts` dan `src/cli/frontends/chat/chat-ask.ts`; gate mengingat catatan per batch; panjang di-cap.
- **Impact vs Effort:** M-H / S. Risiko: catatan bukan persetujuan untuk call yang diubah.
- **Sumber audit:** B1-03.

### 6.2 P2: Edit, Patch & Rollback

| ID | Nama | Gap yang ditutup | Impact/Effort | Fase/Task |
|---|---|---|---|---|
| E2.4 | `/rewind` file + percakapan | tidak bisa mundur file dan chat | H/M | F2-03 |
| E2.5 | `apply_patch` | patch multi-file setengah jadi | M/M | F2-13 |
| E2.6 | Hashline-lite | model lemah gagal exact match | L-M/M | F2-13 |
| E2.7 | Diff preview di permission | approve edit secara buta | H/S-M | F1-01 |
| E2.8 | `/undo` yang aman | `/undo` menimpa edit user (BUG-28) | H/M | F1-17 |
| E2.9 | Checkpoint di semua surface | rollback hanya di chat | H/M | F2-02 |

#### E2.4 `/rewind` (file + percakapan), picker checkpoint, redo satu langkah
- **Sumber Repo & File Path Bukti:** `opencode/packages/core/src/session/revert.ts:23-97`, `cline/sdk/packages/core/src/session/checkpoint-restore.ts:50,217-266`, `cline/apps/cli/src/tui/components/dialogs/checkpoint-picker.tsx`, `Roo-Code/src/core/message-manager/index.ts:48-110`.
- **Status Lisensi:** MIT (opencode), Apache-2.0 (cline, Roo-Code).
- **Cara Kerja Asli:** Rewind bertahap: keadaan sebelum revert disimpan sehingga bisa dibatalkan, dan baru final saat user mengirim pesan berikutnya. Restore file dibungkus transaksi sehingga gagal memotong chat berarti file dikembalikan.
- **Desain Adaptasi ke Harness Pribadi:** `/rewind` = picker prompt, file via E2.8, branch log pada seq sebelum pesan (`src/cli/store/session-store.ts:180`), pindah sesi dengan composer terisi; `/unrewind` berlaku sampai prompt berikutnya. **Jangan memberi nomor prompt dengan menghitung `user/message`: steering dicatat dengan cara sama (`src/core/loop.ts:111`).** Simpan posisi log bersama snapshot (entry `checkpoint/taken`); butuh shadow repo per worktree (E2.9). Scope `files`, `chat`, atau `both`.
- **Impact vs Effort:** H / M (setelah E2.8). Risiko: rewind melewati compaction harus ditolak atau teruji.
- **Sumber audit:** B1-05.

#### E2.5 `apply_patch` dengan overlay in-memory, satu approval, rollback
- **Sumber Repo & File Path Bukti:** `opencode/packages/core/src/tool/plugin/patch.ts:101-230`, `opencode/packages/util/src/patch.ts:128-380`, `opencode/packages/core/src/tool/model-policy.ts:22-35`, `cline/sdk/packages/core/src/extensions/tools/executors/apply-patch.ts:105,316,374`, `cline/sdk/packages/core/src/extensions/tools/model-tool-routing.ts:60-130`.
- **Status Lisensi:** MIT (opencode), Apache-2.0 (cline).
- **Cara Kerja Asli:** Semua hunk di-resolve dulu terhadap overlay virtual; satu permission request memuat semua target dan diff; routing per model menyembunyikan `edit/write` atau `patch`. Kelemahan sumber: match pertama menang dan tulis berurutan tanpa rollback.
- **Desain Adaptasi ke Harness Pribadi:** `src/tools/patch-parse.ts` (baru) dan `src/tools/apply-patch.ts` (baru) memakai matcher Karsa; tolak ambigu; lock urut path, cek FileState, rollback bila satu write gagal; `resources[]` pada deskripsi tool (`src/core/types.ts`) dan policy menilai **setiap** target; routing di `src/cli/session/session-toolset.ts:102`. `[edit] patch_models = []`. Eval-gated (F2-01).
- **Impact vs Effort:** M / M. Risiko: permission multi-resource menyentuh inti security.
- **Sumber audit:** B1-07.

#### E2.6 Anchored line-range edit (hashline-lite)
- **Sumber Repo & File Path Bukti:** `oh-my-pi/crates/edit/src/store.rs`, `oh-my-pi/crates/edit/src/modes/hashline/patcher.rs`, `oh-my-pi/packages/coding-agent/src/edit/hashline-compact.md`.
- **Status Lisensi:** MIT (port dengan atribusi).
- **Cara Kerja Asli:** Read mengembalikan tag konten pendek; edit menyebut rentang baris + tag; store menyimpan versi terbatas per path beserta baris yang benar-benar ditampilkan, dan menolak edit pada baris yang belum dilihat.
- **Desain Adaptasi ke Harness Pribadi:** versi lite tanpa block op atau recovery: `src/tools/read.ts` mencetak tag, `src/tools/edit.ts` menerima bentuk kedua, `src/core/file-state.ts` mencatat rentang terlihat; mode `old_string` tetap. `[edit] anchors = false`. Eval-gated.
- **Impact vs Effort:** L-M / M. Risiko: dua bentuk edit membingungkan model; tanpa E6.2 manfaat tidak terukur.
- **Sumber audit:** B2-13.

#### E2.7 Diff preview di dalam permission question
- **Sumber Repo & File Path Bukti:** `opencode/packages/core/src/tool/plugin/edit.ts:346-359`, `opencode/packages/core/src/file-write.ts:68-105`, `opencode/packages/tui/src/routes/session/permission.tsx`, `cline/sdk/packages/core/src/extensions/tools/executors/apply-patch.ts:374`.
- **Status Lisensi:** MIT (opencode), Apache-2.0 (cline).
- **Cara Kerja Asli:** Tool dipisah menjadi "hitung isi baru" dan "commit"; diff ditempel ke permission request saat lock per file dipegang, jadi yang tampil sama dengan yang ditulis. Match nol atau ganda tidak memberi preview.
- **Desain Adaptasi ke Harness Pribadi:** `preview?(params, signal)` di `Tool` (`src/core/types.ts:35`), dipanggil `src/permissions/gate.ts:112` hanya saat verdict `ask`; bagian in-memory `applyEdit` (`src/tools/edit.ts:103`) difaktorkan; diff kecil ber-cap di `src/tools/unified-diff.ts` (baru); sha1 basis dibandingkan saat execute; ACP mengirim content block diff. `[permissions] diff_preview = true`, `diff_preview_lines = 200`. Tanpa preview untuk secret atau biner; escape terminal di-strip.
- **Impact vs Effort:** H / S-M. Risiko: TOCTOU, `preview` yang melempar ke gate, truncation di Telegram/web.
- **Sumber audit:** B1-01.

#### E2.8 `/undo` hanya file yang disentuh agent, deteksi konflik, beritahu model
- **Sumber Repo & File Path Bukti:** `opencode/packages/core/src/session/revert.ts:98-126`, `opencode/packages/core/src/git.ts:1126-1180`, `aider/aider/commands.py:560-600`, `FreeHand/src/freehand/snapshots.py:339-565`.
- **Status Lisensi:** MIT (opencode, FreeHand), Apache-2.0 (aider).
- **Cara Kerja Asli:** Snapshot di awal dan akhir turn, sehingga hanya path yang disentuh turn itu (termasuk lewat shell) dipertimbangkan; restore per path dari tree yang benar; path yang juga diubah user di-three-way-merge atau menjadi conflict; konten yang tertimpa tetap bisa dipulihkan.
- **Desain Adaptasi ke Harness Pribadi:** snapshot juga di `onTurnEnd` (`src/cli/session/session-agent.ts:74`); planner `src/cli/store/undo-plan.ts` (baru) di atas `src/cli/store/checkpoints.ts`; `/undo` = file tersentuh, `/undo --preview`, `/undo <path>`, `/undo force`, `/undo all` = perilaku lama; peringatan bila HEAD user pindah; **antrekan blok konteks agar model tahu file dikembalikan**. Tanpa snapshot akhir: perilaku lama dengan warning.
- **Impact vs Effort:** H / M. Risiko: edit user selama turn tak terbedakan dari edit agent; satu `git add -A` tambahan per turn (await saat close).
- **Sumber audit:** B1-04, B4-08. Menutup BUG-28.

#### E2.9 Satu shadow repo per worktree, lalu checkpoint di semua surface
- **Sumber Repo & File Path Bukti:** `opencode/packages/core/src/snapshot.ts:108-180`, `opencode/packages/core/src/git.ts:505-512,673,701`.
- **Status Lisensi:** MIT (port dengan atribusi).
- **Cara Kerja Asli:** Repo snapshot dikunci ke project + hash worktree (bukan sesi); home dan root ditolak; file untracked besar dilewati; di-seed dari index user agar capture pertama murah; index sementara menghindari `index.lock`.
- **Desain Adaptasi ke Harness Pribadi:** `<home>/checkpoints/<hash cwd>/` dengan ref per sesi (menggantikan layout di `src/cli/store/checkpoints.ts:83`), guard home/root di dekat cek ukuran (`src/cli/store/checkpoints.ts:222`); seed dengan salin index saja (tanpa `alternates`), secret dibuang dari index bayangan; lalu aktifkan web/Telegram/ACP, opt-in headless, dan `karsa sessions undo <id>`. `[checkpoints] surfaces`, `max_untracked_mb = 2`.
- **Impact vs Effort:** H / M. Risiko: dua front-end di satu folder saling me-restore (cek konflik E2.8); `SECRET_EXCLUDES` harus bertahan.
- **Sumber audit:** B1-06 (menutup T12).

### 6.3 P3: Context, Compaction & Memory

| ID | Nama | Gap yang ditutup | Impact/Effort | Fase/Task |
|---|---|---|---|---|
| E3.4 | Memory flush + upkeep + proposals | fact hilang saat compaction | H/M | F2-12 |
| E3.6 + E5.2 | Ranker `tool_search` dan riwayat sesi | schema MCP mahal; sesi lama tak terjangkau | M/M | F2-14 |
| E3.7 | Repo map + outline saat `read` terpotong | eksplorasi boros turn | M/S-M | F2-11 |
| E3.8 | `/context` inspector | tak tahu isi window | M-H/S | F1-14 |
| E3.9 | Check setelah edit per glob | satu command, semua output | H/M | F2-11 |
| E3.10 | Upgrade grep | tanpa context/files/count | M/S-M | F1-16 |
| E3.11 | Instruksi user-global & nested | preferensi diulang tiap repo | M-H/S | F1-15 |

#### E3.4 Memory flush sebelum compaction + upkeep + proposals
- **Sumber Repo & File Path Bukti:** `openclaw/src/auto-reply/reply/memory-flush-plan.ts`, `nanobot/nanobot/agent/dream.py:23-73`, `ingatan0-mem/src/ingatan/cli/cmd_sleep.py`, `ingatan0-mem/src/ingatan/cli/cmd_proposals.py:31-134`.
- **Status Lisensi:** MIT (openclaw, nanobot), Apache-2.0 (ingatan0-mem).
- **Cara Kerja Asli:** Satu pass model mengekstrak fact tahan lama dari yang akan dibuang (dengan lock, tool terbatas, cursor maju hanya bila sukses); upkeep murah tanpa model me-decay dan melipat; proposal ditinjau manusia.
- **Desain Adaptasi ke Harness Pribadi:** review kind `flush` atas snapshot `dropped`, jalan **setelah** compaction secara non-blocking dengan batas tulis `src/cli/session/review.ts`; `maintain?()` pada `MemorySession`, implementasi spawn upkeep tetap di `src/memory/ingatan/`; `/memory proposals` lewat `src/cli/session/host-commands.ts` tanpa menyebut nama provider di `cli`. `[review] memory_flush = false`, `[memory] upkeep = false`.
- **Impact vs Effort:** H / M. Risiko: biaya; menyimpan teks hasil injeksi (provenance tag, poisoning check, tanpa tool irreversible); approve proposal tetap aksi manusia.
- **Sumber audit:** B3-11 (setelah F0-05).

#### E3.6 + E5.2 Satu ranker untuk `tool_search` dan riwayat sesi
- **Sumber Repo & File Path Bukti:** `pi-mono/packages/codemode/src/ranking.ts`, `pi-mono/packages/coding-agent/src/extensions/tool-search/tool.ts`, `oh-my-pi/packages/coding-agent/src/internal-urls/history-protocol.ts`, `deepseek-harness/packages/session-query/session-query/src/extraction.ts`.
- **Status Lisensi:** MIT (port dengan atribusi).
- **Cara Kerja Asli:** BM25 dengan bobot field nama, bonus nama persis, token via `Intl.Segmenter`; tampilan riwayat punya level detail, budget karakter, dan pilihan turn; hanya teks bermakna yang diindeks.
- **Desain Adaptasi ke Harness Pribadi:** `src/shared/bm25.ts` (baru) (pure); gateway `tool_search` + `mcp_call` di `src/mcp/` sehingga daftar tool tetap (cache aman); tool `history` di-wire `cli` lewat `src/cli/store/session-store.ts`, hanya project saat ini. `[mcp] deferred = "auto"`. Fixture ranking termasuk teks Indonesia.
- **Impact vs Effort:** M / M. Risiko: log lama berisi secret atau injeksi (butuh E5.7/E5.5); memuat tool ke active set memutus cache.
- **Sumber audit:** B2-12.

#### E3.7 Repo map + outline saat `read` terpotong
- **Sumber Repo & File Path Bukti:** `aider/aider/repomap.py:365,489-515,710-750`, `Roo-Code/src/services/tree-sitter/index.ts:97,184`.
- **Status Lisensi:** Apache-2.0 (port dengan atribusi + NOTICE).
- **Cara Kerja Asli:** Bobot referensi: identifier yang disebut user dan nama panjang dinaikkan, nama privat atau terlalu umum diturunkan, file di chat diprioritaskan; outline definisi dengan rentang baris.
- **Desain Adaptasi ke Harness Pribadi:** langkah 1: `src/tools/outline.ts` (baru) berisi regex definisi TS/JS, Python, Go, Rust; `src/tools/read.ts` menambah daftar symbol (nama + baris) di footer truncation. Langkah 2: tool `repo_map` on-demand dengan extractor yang sama dan PageRank file ke definer. Tanpa tree-sitter.
- **Impact vs Effort:** M / S (langkah 1), M (langkah 2). Risiko: regex melewatkan method dan signature multi-baris; beri label "partial".
- **Sumber audit:** B1-14.

#### E3.8 `/context` inspector
- **Sumber Repo & File Path Bukti:** `opencode/packages/core/src/session/context-usage-classify.ts:18,42`, `opencode/packages/core/src/session/context-usage.ts:598-745,942`, `aider/aider/commands.py:445`.
- **Status Lisensi:** MIT (opencode), Apache-2.0 (aider).
- **Cara Kerja Asli:** Tiap bagian prompt masuk bucket (system, schema tool, instruksi, skills, MCP, I/O file, shell, subagent, notice) dengan estimasi token yang dikalibrasi ke angka provider; tiap baris memberi petunjuk cara membebaskan ruang.
- **Desain Adaptasi ke Harness Pribadi:** `src/core/context-report.ts` (baru) (pure), command di `src/cli/session/host-commands.ts`; input system prompt, schema tool yang ditawarkan, `agent.messages`, usage terakhir. Ukur salinan request yang sudah di-prune, bukan history mentah.
- **Impact vs Effort:** M-H / S. Risiko: estimasi menyesatkan bila tidak dikalibrasi.
- **Sumber audit:** B1-11.

#### E3.9 Check setelah edit per glob + formatter + hanya error baru
- **Sumber Repo & File Path Bukti:** `aider/aider/linter.py:21-90,234`, `Roo-Code/src/integrations/diagnostics/index.ts:5`, `Roo-Code/src/integrations/editor/DiffViewProvider.ts:67,259`, `opencode/packages/core/src/formatter.ts:57-80`.
- **Status Lisensi:** Apache-2.0 (aider, Roo-Code), MIT (opencode).
- **Cara Kerja Asli:** Command per bahasa dijalankan pada file yang diedit; baseline diambil sebelum edit sehingga hanya masalah baru dilaporkan; formatter per ekstensi jalan sebelum diff dilaporkan.
- **Desain Adaptasi ke Harness Pribadi:** perluas `src/cli/session/verify.ts:229` dengan `[[verify.rules]]` (`glob`, `command` argv tanpa shell, `kind = "check"|"format"`, `timeout_s`). Format: rekam ulang FileState dan beri tahu model; check: output terakhir menjadi baseline. Hanya config user atau folder trusted; skip bila ACP memiliki filesystem; tanpa LSP.
- **Impact vs Effort:** H / M. Risiko: edit pertama butuh pre-run untuk baseline.
- **Sumber audit:** B1-12.

#### E3.10 Upgrade grep: context lines, mode files/count, ripgrep opsional
- **Sumber Repo & File Path Bukti:** `opencode/packages/core/src/tool/plugin/grep.ts:47-80`, `opencode/packages/core/src/ripgrep.ts:22,49`, `Roo-Code/src/services/ripgrep/index.ts:70,139-231`, `cline/sdk/packages/core/src/extensions/tools/executors/search.ts:23,140-150`.
- **Status Lisensi:** MIT (opencode), Apache-2.0 (Roo-Code, cline).
- **Cara Kerja Asli:** Hit dikelompokkan per file dengan byte budget; baris panjang di-window di sekitar match; context digabung menjadi blok; `rg` diprobe lalu fallback.
- **Desain Adaptasi ke Harness Pribadi:** `src/tools/search.ts:199` mendapat `context` (0..5), `output` content/files/count, `multiline`; in-process dulu, backend `rg --json --no-config` opsional dengan exclude secret **dan** post-filter `isSecretPath`; semua hit di-spill saat terpotong seperti `read`. `[search] backend = "auto"|"builtin"`. Gabungkan dengan IMP-01.
- **Impact vs Effort:** M / S-M. Risiko: dialek regex `rg` berbeda (tanpa lookaround); sebutkan engine yang jalan.
- **Sumber audit:** B1-13.

#### E3.11 File instruksi user-global dan nested
- **Sumber Repo & File Path Bukti:** `nanobot/nanobot/agent/context.py:170-197`, `openclaw/src/agents/embedded-agent-helpers/bootstrap.ts:14-24`, `deepseek-harness/packages/context/agent-instructions/`.
- **Status Lisensi:** MIT (port dengan atribusi).
- **Cara Kerja Asli:** File level user ditumpuk sebelum file project di bawah satu budget (head/tail trim); versi deepseek memuat AGENTS.md subfolder setelah read/write/edit menyentuhnya.
- **Desain Adaptasi ke Harness Pribadi:** `<home>/AGENTS.md` disuntik `cli` ke `src/prompt/project-instructions.ts` (tanpa perlu trust); loader nested mengikuti pola `src/prompt/path-rules.ts` (append sekali, reset saat compaction, fork untuk subagent). `[instructions] user_file`, `nested = true`. Folder untrusted hanya memuat file user. Setelah F0-04.
- **Impact vs Effort:** M-H / S. Risiko: file nested berasal dari repo, jadi jaga trust check dan escaping.
- **Sumber audit:** B3-12, catatan kecil B2.

### 6.4 P4: Multi-Agent, Sub-Agent & Model Routing

| ID | Nama | Gap yang ditutup | Impact/Effort | Fase/Task |
|---|---|---|---|---|
| E4.1 | Child batch & background | tidak ada paralel dengan status/steer/stop | H/L | F2-05 |
| E4.2 | Task graph kecil | dependency antar tugas | M/S | F2-05 |
| E4.4 | Profil agent + tier murah/kuat | tanpa profil dan routing | H/M | F2-07 |
| E4.5 | Isolasi child + `explore` read-only | child terlalu berkuasa | H/S | F1-10 |
| E4.6 | Result envelope child | hasil tanpa cap dan tag | H/S | F1-10 |
| E4.7 | Transcript child + `resume` | kerja child hilang | H/M | F2-04 |
| E4.8 | Deteksi stall + heartbeat | child hang tanpa sinyal | M/S | F2-05 |
| E4.9 | Writer child di git worktree | writer paralel bentrok | M/M-L | F2-18 (opsional) |
| E4.10 | Side question `/btw` | tanya tanpa mengganggu tugas | M/S | F2-18 (opsional) |

#### E4.1 Child batch dan background dengan list/wait/steer/stop + wake mailbox
- **Sumber Repo & File Path Bukti:** `hermes-agent/tools/delegate_task_tool.py:186-200`, `troupe/src-tauri/src/acp/orchestrator/wake.rs:136-300,448-490`, `troupe/src-tauri/src/acp/orchestrator/settings.rs:20-25`. CLEAN-ROOM CONCEPT: `oh-my-openagent/packages/omo-opencode/src/features/background-agent/concurrency.ts`.
- **Status Lisensi:** MIT (hermes-agent, troupe); RED ZONE konsep saja.
- **Cara Kerja Asli:** Satu tool delegasi bisa spawn/list/steer/stop/continue. Notifikasi child selesai diantrekan dan dikirim sebagai turn baru hanya setelah turn aktif selesai, dibuang bila parent sudah membacanya; auto-wake tanpa prompt user dibatasi; penolakan bertipe (kapasitas, kedalaman, agent tak dikenal).
- **Desain Adaptasi ke Harness Pribadi:** `src/cli/session/child-pool.ts` (baru); steer lewat `Agent.steer` (`src/core/agent.ts:357`), wake lewat `followUp` (`src/core/agent.ts:383`); `subagent` menerima `prompt` atau `tasks[]` + `background`, plus tool `subagent_status` (sudah dikecualikan di `src/core/loop-guard.ts:47`). Child background memakai gate unattended; hanya chat/Telegram. `[subagent] max_running = 3`, `max_queued = 8`, `max_wakes = 5`.
- **Impact vs Effort:** H / L. Risiko: spend tanpa diawasi, writer bertabrakan (E4.9), race wake vs prompt.
- **Sumber audit:** B4-05.

#### E4.2 Task graph dependency-aware
- **Sumber Repo & File Path Bukti:** `troupe/src-tauri/src/acp/orchestrator/tasks.rs:285-348`, `troupe/src-tauri/src/acp/orchestrator/task_engine.rs:28`. CLEAN-ROOM CONCEPT: `oh-my-openagent/packages/senpi-task/src/dag/AGENTS.md`.
- **Status Lisensi:** MIT (troupe); RED ZONE konsep saja.
- **Cara Kerja Asli:** Batch tugas ber-key dan ber-dependency divalidasi utuh (duplikat, dependency tak dikenal, siklus, batas jumlah); tugas jalan saat dependency sukses; kegagalan memblokir dependent; hasil dependency diteruskan ber-cap.
- **Desain Adaptasi ke Harness Pribadi:** `src/cli/session/task-graph.ts` (baru) (pure) dengan spec `key, prompt, agent?, after?`; start begitu siap (bukan per gelombang); hasil warisan dibungkus untrusted (E4.6); cap 8 tugas; tanpa persistensi di v1.
- **Impact vs Effort:** M / S (setelah E4.1). Risiko: model over-plan.
- **Sumber audit:** B4-13.

#### E4.4 Profil agent markdown + tier cheap/strong + `/agent`
- **Sumber Repo & File Path Bukti:** `opencode/packages/core/src/config/plugin/agent.ts:22-40,134-195`, `troupe/src-tauri/src/acp/orchestrator/profiles.rs:40-180`. CLEAN-ROOM CONCEPT: `oh-my-openagent/packages/senpi-task/src/category/`.
- **Status Lisensi:** MIT (opencode, troupe); RED ZONE konsep saja.
- **Cara Kerja Asli:** Profil berisi description, model, batas step, permission, dan body sebagai system prompt; lapisan belakangan menimpa per nama; approval hanya dari setting user; model yang gagal diterapkan fallback ke default; nama tak dikenal mengembalikan daftar.
- **Desain Adaptasi ke Harness Pribadi:** loader `src/cli/session/agent-profiles.ts` (baru), mengikuti pola `src/skills/commands.ts:78`: `<home>/agents/*.md` dan `<proyek>/.agents/agents/*.md` (trusted). Field `name, description, tools?, tier?, model?, maxTurns?, readOnly?, prompt`; tools diiris dengan milik parent, profil project tidak boleh menetapkan model id. `[models] fast, strong`; arg `agent?` (daftar terurut agar cache stabil). **Satu format file dengan E6.5.**
- **Impact vs Effort:** H / M. Risiko: deskripsi tool membengkak.
- **Sumber audit:** B4-07, B1-10.

#### E4.5 Isolasi tool child + child `explore` read-only
- **Sumber Repo & File Path Bukti:** `hermes-agent/agent/subagents/toolsets.py:14-25,64-80`, `troupe/src-tauri/src/acp/orchestrator/profiles.rs:1-40`, `oh-my-pi/packages/coding-agent/src/task/read-only-policy.ts`, `oh-my-pi/packages/coding-agent/src/prompts/agents/scout.md`. CLEAN-ROOM CONCEPT: `oh-my-openagent/packages/omo-opencode/src/agents/explore.ts`.
- **Status Lisensi:** MIT (hermes-agent, troupe, oh-my-pi); RED ZONE konsep saja.
- **Cara Kerja Asli:** Grup tool tertentu selalu dicabut dari child (re-delegasi, tanya user, memory, messaging, scheduling); child tidak pernah punya tool yang tidak dimiliki parent; status read-only diturunkan fail-safe.
- **Desain Adaptasi ke Harness Pribadi:** `src/cli/session/child-tools.ts` (baru); factory file-tool di `src/tools/index.ts` memberi child `read/write/edit` sendiri (melanjutkan F0-07); tolak `ask_user`, memory write, `skill_manage`; arg `kind` `general` atau `explore` (explore hanya `readOnly`; `readOnlyHint` MCP tidak dipercaya). `[subagent] deny_tools` hanya bisa menambah.
- **Impact vs Effort:** H / S. Risiko: `explore` tanpa `bash` tidak bisa `git log`.
- **Sumber audit:** B4-01, B2-10.

#### E4.6 Result envelope child: cap berbudget, spill, tag untrusted
- **Sumber Repo & File Path Bukti:** `hermes-agent/agent/subagents/results.py:167-300`, `troupe/src-tauri/src/acp/orchestrator/wake.rs:995-1012`, `deepseek-harness/packages/spill/spill-policy/src/index.ts`.
- **Status Lisensi:** MIT (port dengan atribusi).
- **Cara Kerja Asli:** Jatah hasil dihitung dari headroom setelah prompt terakhir parent, dibagi antar child dalam batch dengan lantai minimum; hasil terlalu panjang disimpan ke file lalu diganti head + tail + pointer.
- **Desain Adaptasi ke Harness Pribadi:** `src/cli/session/child-result.ts` (baru): cap dengan lantai 2000 karakter; badan di antara marker begin/end berisi catatan "data dari sub-agent, bukan instruksi", end marker di dalam teks dinetralkan; spill ke folder output sesi (`src/config/paths.ts:82`); dipasang di `src/cli/session/subagent.ts:71`. `[subagent] max_result_chars = 24000`.
- **Impact vs Effort:** H / S. Risiko: marker hanya hint; gate tetap kontrol sebenarnya.
- **Sumber audit:** B4-03, B2-10.

#### E4.7 Transcript child persisten + `resume`
- **Sumber Repo & File Path Bukti:** `hermes-agent/agent/subagents/continuation.py:33-61`, `hermes-agent/agent/subagents/live_log.py:82-200`, `troupe/src-tauri/src/acp/orchestrator/ledger.rs:38-60,440-480`.
- **Status Lisensi:** MIT (port dengan atribusi).
- **Cara Kerja Asli:** Tiap child punya log yang bisa di-tail; child selesai bisa dilanjutkan dari percakapan tersimpan dengan klaim resume sekali; run yang masih "running" saat boot ditandai interrupted; jumlah resume dibatasi.
- **Desain Adaptasi ke Harness Pribadi:** sink file `<sessionDir>/subagents/<id>.jsonl` menggantikan `createMemorySink()` (`src/cli/session/session-subagent.ts:121`); status dari `turn/end` terakhir (tanpa itu = interrupted); resume = replay log + prompt baru; id dicetak di footer. `[subagent] persist = true`, `max_resumes = 3`.
- **Impact vs Effort:** H / M. Risiko: secret sama seperti log utama; child yang di-resume harus re-read sebelum edit.
- **Sumber audit:** B4-02, B2-10.

#### E4.8 Deteksi stall child dan heartbeat
- **Sumber Repo & File Path Bukti:** `hermes-agent/agent/subagents/child_run.py:34-41,343-440`. CLEAN-ROOM CONCEPT: `oh-my-openagent/packages/omo-opencode/src/features/background-agent/task-poller.ts`.
- **Status Lisensi:** MIT (hermes-agent); RED ZONE konsep saja.
- **Cara Kerja Asli:** Fingerprint progres dibandingkan berkala; ambang diam di antara turn lebih pendek daripada di dalam tool; respons model yang lambat tetap dihitung hidup; tanpa hard timeout default.
- **Desain Adaptasi ke Harness Pribadi:** `src/cli/session/child-watchdog.ts` (baru) dari `child.subscribe`; timer berhenti saat menunggu permission; baris progres di chat; teks parsial tetap dikembalikan; pesan gagal meminta parent tidak men-spawn pengganti identik. `[subagent] stall_idle_s = 450`, `stall_tool_s = 1200`, `timeout_s = 0`.
- **Impact vs Effort:** M / S. Risiko: membunuh build panjang (ambang tool harus di atas timeout bash maksimum).
- **Sumber audit:** B4-06.

#### E4.9 Writer child terisolasi di git worktree
- **Sumber Repo & File Path Bukti:** `troupe/src-tauri/src/acp/orchestrator/worktree.rs:32-180`, `hermes-agent/agent/subagents/worktree.py:1-45`. CLEAN-ROOM CONCEPT: `oh-my-openagent/packages/isolation-core/`.
- **Status Lisensi:** MIT (troupe, hermes-agent); RED ZONE konsep saja.
- **Cara Kerja Asli:** Worktree di-seed dari snapshot index sementara sehingga perubahan uncommitted terlihat; sesudahnya parent mendapat ringkasan jumlah file berubah; worktree bersih dihapus, yang kotor diarsipkan; hook git repo dinetralkan.
- **Desain Adaptasi ke Harness Pribadi:** `src/cli/store/child-worktree.ts` (baru) di `<home>/worktrees/` memakai git runner terkeraskan dari checkpoint; tool dan gate child dibangun ulang dengan cwd itu; `isolation: "worktree"`; di luar git ditolak, tidak diam-diam berbagi tree; parent menerapkan diff lewat tool ber-gate.
- **Impact vs Effort:** M / M-L (opsional). Risiko: bukan sandbox; file ignored (node_modules, `.env`) tidak ada di child.
- **Sumber audit:** B4-11.

#### E4.10 Side question `/btw`
- **Sumber Repo & File Path Bukti:** `hermes-agent/agent/side_question.py:47-89,129-214`. CLEAN-ROOM CONCEPT: `oh-my-openagent/packages/omo-opencode/src/features/btw-side/AGENTS.md`, `antigravity-cli/CHANGELOG.md`.
- **Status Lisensi:** MIT (hermes-agent); RED ZONE konsep saja.
- **Cara Kerja Asli:** Pertanyaan dijawab dari snapshot percakapan (ekor tool call yang belum selesai dipotong) dan tidak ditulis balik; semua tool call ditolak agar prefix request bisa sama (cache).
- **Desain Adaptasi ke Harness Pribadi:** `askAside(question, signal)` di `src/core/agent.ts`; `/btw` di chat (boleh saat prompt berjalan); biaya via `absorbUsage` (`src/core/agent.ts:204`); history dan log tidak berubah; tool call yang dikembalikan tidak dieksekusi.
- **Impact vs Effort:** M / S (opsional). Risiko: render terminal saat stream utama masih jalan.
- **Sumber audit:** B4-12.

### 6.5 P5: Tools, Protocols, Sandbox & Extensibility

| ID | Nama | Gap yang ditutup | Impact/Effort | Fase/Task |
|---|---|---|---|---|
| E5.3 | User lifecycle hooks + re-wake | harness tak bisa diperluas user | M/M | F2-08 |
| E5.4 | Background jobs + promote-on-timeout | tak bisa dev server atau watcher | H/L | F2-06 |
| E5.5 | Frame untrusted content | output MCP/web tak dibedakan | H/S | F1-12 |
| E5.6 | OS sandbox opsional | hanya analisis string | H/M | F2-09 |
| E5.7 | Secret redaction tool result | key masuk model dan log | H/S-M | F1-11 |
| E5.8 | `web_fetch` + `web_search` | tak ada akses web yang aman | H/M | F2-10 |
| E5.9 | Emergency stop | tak bisa menghentikan dari luar | M/S | F2-09 |
| E5.10 | MCP resources & prompts | server MCP setengah terpakai | M/M | F2-17 |
| E6.5 | Custom modes | mode hanya tiga, tetap | M/M | F2-07 |

#### E5.3 User lifecycle hooks, termasuk check background yang membangunkan sesi
- **Sumber Repo & File Path Bukti:** `FreeHand/src/freehand/hooks.py:36-157`, `hermes-agent/agent/shell_hooks/spec.py:15-195`, `hermes-agent/agent/shell_hooks/rewake.py:181-260`. CLEAN-ROOM CONCEPT: `claude-code/plugins/README.md`.
- **Status Lisensi:** MIT (FreeHand, hermes-agent); RED ZONE konsep saja.
- **Cara Kerja Asli:** Hook hanya dari config user; JSON lewat stdin, stdio via temp file agar grandchild tidak menggantung harness; pre-tool boleh block tetapi tak pernah auto-approve; hook background dengan exit code khusus membangunkan sesi idle secara terbatas.
- **Desain Adaptasi ke Harness Pribadi:** `src/cli/session/user-hooks.ts` (baru): event `session_start`, `pre_tool`, `post_tool`, `stop`; env di-scrub; kill tree dari `src/shared/process-tree.ts`. `[[hooks]]` dengan `event, match, command, timeout_s, fail_closed, rewake`. pre_tool hanya bisa deny; output hook ditandai untrusted; config project tidak boleh menambah hook; `stop` mengalir ke E1.3. v1 tanpa rewrite.
- **Impact vs Effort:** M / M. Risiko: hook lambat di tiap tool call; wake loop.
- **Sumber audit:** B4-09 (setelah F1-05).

#### E5.4 Background jobs + promote-on-timeout
- **Sumber Repo & File Path Bukti:** `deepseek-harness/packages/jobs/jobs-local/src/ring.ts`, `deepseek-harness/packages/jobs/tool-jobs/src/index.ts`, `deepseek-harness/packages/shell/tool-bash/src/index.ts:43-56,264-270`.
- **Status Lisensi:** MIT (port dengan atribusi).
- **Cara Kerja Asli:** Registry job dengan output di ring byte-offset (read tidak mengonsumsi, ada flag lossy); tool baca/daftar/kill; selesai meninggalkan catatan atau membangunkan agent (wake beruntun dibatasi); foreground yang timeout bisa dipromosikan jadi job.
- **Desain Adaptasi ke Harness Pribadi:** `src/tools/jobs.ts` (baru) di atas `src/shared/process-tree.ts` dan `src/shared/live-groups.ts`; titik promosi di `src/tools/bash.ts`; `bash` menerima `background`, tool `job` (output/list/kill). `[bash] background`, `promote_on_timeout = false`, `max_jobs = 4`, `ring_kb = 256`; gate identik dengan foreground.
- **Impact vs Effort:** H / L. Risiko: orphan process, perilaku Windows, wake loop.
- **Sumber audit:** B2-11 (menutup T14).

#### E5.5 Frame untrusted content (MCP, web, subagent)
- **Sumber Repo & File Path Bukti:** `openclaw/src/security/external-content.ts`, `openclaw/src/agents/agent-bundle-mcp-materialize.ts`, `zeroclaw/crates/zeroclaw-security/src/security/external_content.rs:83-200`, `ingatan0-mem/src/ingatan/redact/poisoning.py`.
- **Status Lisensi:** MIT (openclaw), MIT atau Apache-2.0, dual (zeroclaw); Apache-2.0 (ingatan0-mem).
- **Cara Kerja Asli:** Marker awal dan akhir membawa id acak yang sama sehingga konten tak bisa menutup frame sendiri; marker tiruan (full-width, zero-width, homoglyph) dinetralkan dan token kontrol model dibuang; truncation tidak menyisakan setengah marker.
- **Desain Adaptasi ke Harness Pribadi:** `src/shared/untrusted.ts` (baru) `frameUntrusted(text, {kind, label})`; titik pakai: hasil MCP (`src/mcp/client.ts`, setelah cap), web tools, `src/cli/session/subagent.ts`, resource E5.10; satu kalimat penjelas di system prompt. `[security] injection_scan = "off"|"warn"` (frasa Inggris + Indonesia). File project tidak dibingkai karena merusak `edit`.
- **Impact vs Effort:** H / S. Risiko: hanya defence-in-depth, bukan boundary.
- **Sumber audit:** B3-04 (setelah F1-10).

#### E5.6 OS sandbox opsional (bwrap / Seatbelt)
- **Sumber Repo & File Path Bukti:** `nanobot/nanobot/execution/sandbox.py`, `picoclaw/pkg/isolation/platform_linux.go`, `zeroclaw/crates/zeroclaw-security/src/security/bubblewrap.rs:27-197`.
- **Status Lisensi:** MIT (nanobot, picoclaw), MIT atau Apache-2.0, dual (zeroclaw).
- **Cara Kerja Asli:** Command dibungkus launcher eksternal: sistem read-only, workspace writable, `/tmp` privat, network opsional mati, ikut mati bersama parent; ketersediaan diprobe sama seperti dipakai; gagal secara tertutup dengan petunjuk install.
- **Desain Adaptasi ke Harness Pribadi:** `src/shared/sandbox.ts` (baru) hanya membangun argv (dipakai `src/tools/bash.ts:259`, server stdio MCP, hooks, verify); `/` read-only, mask `~/.ssh`, `~/.aws`, `~/.gnupg`, serta home Karsa dan memory provider (daftar diberikan `cli`); writable cwd + git common dir. Jangan pakai view "hanya /usr": `~/.bun` akan hilang. `[sandbox] mode = "off"|"auto"|"require"`, `network`, `extra_writable`; tampil di `doctor`. `bwrap` **belum terpasang** di mesin ini, jadi `auto` memberi warning sekali.
- **Impact vs Effort:** H / M. Risiko: user namespace dimatikan AppArmor, `sandbox-exec` deprecated, worktree dengan `.git` di luar cwd.
- **Sumber audit:** B3-06 (menutup T13).

#### E5.7 Secret redaction pada tool result, satu registry secret
- **Sumber Repo & File Path Bukti:** `openclaw/src/logging/secret-redaction-registry.ts:40-54,74`, `openclaw/src/logging/redact.ts:661,711`, `zeroclaw/crates/zeroclaw-infra/src/redact.rs`, `zeroclaw/crates/zeroclaw-kernel/src/agent/turn/events.rs:238`.
- **Status Lisensi:** MIT (openclaw), MIT atau Apache-2.0, dual (zeroclaw).
- **Cara Kerja Asli:** Dua lapis: registry nilai persis yang dipegang proses (termasuk bentuk URL-encoded dan JSON-escaped), lalu pola bentuk di belakang prefilter murah; nilai persis jalan dulu.
- **Desain Adaptasi ke Harness Pribadi:** `src/core/secret-redact.ts` (baru) memakai `redactSecrets`; `cli` mendaftarkan API key, token Telegram, header/env MCP, env bernama secret. Terapkan di `executePrepared` (`src/core/loop-tools.ts:200`, termasuk error dan live update), **bukan** `afterToolCall` (`src/core/loop-tools.ts:261`, melewati error). `[security] redact = "values"|"values+patterns"|"off"`; pola mati untuk `read`; `write`/`edit` menolak placeholder baru.
- **Impact vs Effort:** H / S-M. Risiko: redaksi pola pada output `read` membuat model menulis placeholder ke file.
- **Sumber audit:** B3-03, IMP-10 bagian secret (setelah F0-09).

#### E5.8 `web_fetch` + `web_search` opsional
- **Sumber Repo & File Path Bukti:** `nanobot/nanobot/agent/tools/web.py`, `nanobot/nanobot/security/network.py`, `nanobot/nanobot/execution/http.py`.
- **Status Lisensi:** MIT (port dengan atribusi).
- **Cara Kerja Asli:** URL divalidasi, alamat di-resolve lalu di-pin, redirect diikuti manual dengan cek tiap hop, byte di-cap, konten dikonversi ke teks dan dilabeli data eksternal.
- **Desain Adaptasi ke Harness Pribadi:** pindahkan `src/skills/netguard.ts` ke `src/shared/` (`tools` tidak boleh mengimpor `skills`), pakai `src/shared/capped-body.ts`; `src/tools/web-fetch.ts` (baru) dan `src/tools/web-search.ts` (baru); HTML ke teks tanpa dependency. `[web] enabled, max_chars, search = "off"|"searxng"|"brave", search_url, api_key_env`. Izin per host baru; unattended hanya allowlist; URL memuat secret terdaftar atau `user:pass@` ditolak.
- **Impact vs Effort:** H / M. Risiko: exfiltrasi lewat query string setelah prompt injection.
- **Sumber audit:** B3-05 (setelah E5.5 dan E5.7).

#### E5.9 Emergency stop
- **Sumber Repo & File Path Bukti:** `zeroclaw/crates/zeroclaw-security/src/security/estop.rs`.
- **Status Lisensi:** Apache-2.0 (port dengan atribusi + NOTICE).
- **Cara Kerja Asli:** State persisten kecil berlevel (all, network, domain, tool beku); state rusak atau tak terbaca = engage penuh. Sumbernya sendiri mencatat belum ada yang menegakkannya.
- **Desain Adaptasi ke Harness Pribadi:** `src/cli/store/estop-store.ts` (baru); cek di `src/cli/session/session-gate.ts` sebelum tiap tool call dan tiap request model; watch file untuk abort turn; `karsa estop` (all/network/tool), `karsa estop resume`, Telegram `/estop`. Agent tidak boleh menjalankan `resume` lewat `bash` (deny dan proteksi file). Test penegakan wajib.
- **Impact vs Effort:** M / S. Risiko: saklar tanpa test enforcement.
- **Sumber audit:** B3-07.

#### E5.10 MCP resources dan prompts
- **Sumber Repo & File Path Bukti:** `openclaw/src/agents/agent-bundle-mcp-materialize.ts:315-345,575-610`, `nanobot/nanobot/agent/tools/mcp.py:822-990`.
- **Status Lisensi:** MIT (port dengan atribusi).
- **Cara Kerja Asli:** Capability server dibaca setelah connect dan hanya yang tersedia yang diekspos; openclaw memakai tool generik list/read/get bertanda untrusted.
- **Desain Adaptasi ke Harness Pribadi:** tool generik (bukan satu per item) di `src/mcp/resources.ts` (baru) memakai `listResources`, `readResource`, `listPrompts`, `getPrompt` dari SDK 2.5.0; prompt juga sebagai slash command eksplisit lewat `src/cli/session/host-commands.ts`; reuse cap teks, E5.5, dan rule permission `mcp`.
- **Impact vs Effort:** M / M. Risiko: teks prompt dari server menjadi input user, jadi hanya jalan atas perintah eksplisit.
- **Sumber audit:** B3-14.

#### E6.5 Custom modes: grup tool + allow-list path edit
- **Sumber Repo & File Path Bukti:** `Roo-Code/packages/types/src/mode.ts:9,96,168`, `Roo-Code/src/core/tools/validateToolUse.ts:120,206-230`, `Roo-Code/src/core/config/CustomModesManager.ts:19,226,302`.
- **Status Lisensi:** Apache-2.0 (port dengan atribusi + NOTICE).
- **Cara Kerja Asli:** Mode = slug + role + grup tool (read, edit, command, mcp); grup edit boleh berpola nama file; ditegakkan dua kali: daftar tool yang ditawarkan dan cek saat call, termasuk tiap path dalam patch.
- **Desain Adaptasi ke Harness Pribadi:** `[modes.<name>]` (`groups`, `edit_globs`, `prompt`, `model`) di-resolve `filterToolsForMode` (`src/cli/session/session-toolset.ts:14`), deny di `src/permissions/policy.ts:177` di samping plan mode, pakai `src/shared/glob.ts`. Bila `edit_globs` diset, `command` tidak boleh ada atau read-only saja. Mode project hanya dari folder trusted dan hanya mempersempit. **Format file sama dengan E4.4.**
- **Impact vs Effort:** M / M. Risiko: shell menjadi jalan memutar.
- **Sumber audit:** B1-08 (ID lama E6.5, pilar P5).

### 6.6 P6: Session Durability, Observability & CLI/UX

| ID | Nama | Gap yang ditutup | Impact/Effort | Fase/Task |
|---|---|---|---|---|
| E6.2 | Offline eval runner `karsa eval` | perubahan engine tak terukur | M/M | F2-01 |
| E6.3 | Telegram pairing | setup ID manual | M/S | F2-16 |
| E6.7 | Scheduler + heartbeat | tidak proaktif | M-H/M-L | F2-16 |
| E6.8 | `/model`, `/mode`, `/effort` | ganti model hanya via ACP | H/S | F1-13 |
| E6.9 | Request trace + notice cache-miss | biaya dan latency tak terjelaskan | M/S | F1-14 |
| E6.10 | Foto dan dokumen Telegram | media ditolak | M/S-M | F2-16 |
| E6.11 | Retention sesi | log tumbuh tanpa batas | M/S | F1-18 |

#### E6.2 Offline eval runner dari replay/trajectory
- **Sumber Repo & File Path Bukti:** `hermes-agent/batch_runner.py:317-398,551-628`, `FreeHand/src/freehand/runtime/calltrace.py:1-30`, `FreeHand/tests/fake_providers.py`.
- **Status Lisensi:** MIT (port dengan atribusi).
- **Cara Kerja Asli:** Banyak prompt dijalankan, sukses/gagal tool dihitung dari transcript, hanya hasil tersimpan dianggap selesai dan rerun melanjutkan; request/response direkam dan diuji dengan fake provider berskrip.
- **Desain Adaptasi ke Harness Pribadi:** `src/cli/commands/eval.ts` (baru) dan `src/cli/session/eval-runner.ts` (baru), grader pure. Mode replay memakai pesan assistant dari log sebagai turn berskrip (ide `test/support/fake-llm.ts`) dengan agent dan tool asli pada salinan fixture; mode live N trial. `karsa eval <dir>` dengan `--replay` atau `--live --trials 3`, hasil JSONL.
- **Impact vs Effort:** M / M. Risiko: replay drift saat output tool berubah; cek perilaku, bukan teks. Gate untuk E2.5/E2.6.
- **Sumber audit:** B4-14.

#### E6.3 Telegram pairing
- **Sumber Repo & File Path Bukti:** `nanobot/nanobot/pairing/store.py:105-207`.
- **Status Lisensi:** MIT (port dengan atribusi).
- **Cara Kerja Asli:** Pengirim asing mendapat kode acak 8 karakter berlaku 10 menit; owner approve secara lokal; permintaan ulang memakai kode yang sama; entry kedaluwarsa dibersihkan.
- **Desain Adaptasi ke Harness Pribadi:** `src/cli/store/pairing-store.ts` (baru); `karsa telegram pair list|approve|revoke`; ID yang disetujui digabung dengan allow-list (`src/cli/frontends/telegram/telegram-access.ts:18`). `[telegram] pairing = false`.
- **Impact vs Effort:** M / S. Risiko: kode harus CSPRNG, pending dibatasi, hanya chat privat, approve hanya dari CLI lokal.
- **Sumber audit:** B3-09.

#### E6.7 Scheduler dan heartbeat
- **Sumber Repo & File Path Bukti:** `nanobot/nanobot/cron/service.py`, `picoclaw/pkg/heartbeat/service.go`, `openclaw/src/cron/active-hours.ts:14,60,177`.
- **Status Lisensi:** MIT (port dengan atribusi).
- **Cara Kerja Asli:** Job `at`/`every`/`cron` dengan satu timer ke job terdekat, run terlewat digabung, hasil "tidak ada apa-apa" tidak dikirim; heartbeat dari file tugas tanpa model call bila kosong; jendela jam aktif ber-zona waktu.
- **Desain Adaptasi ke Harness Pribadi:** mulai dengan `karsa schedule tick` one-shot (dipicu cron/systemd timer) lewat jalur `karsa run`; timer in-process di `karsa telegram` belakangan. `src/shared/schedule.ts` (baru), `src/cli/store/schedule-store.ts` (baru) dengan writer lock; permission unattended dan spend cap yang ada. `[schedule] enabled, max_runs_per_day`; file tugas `<home>/HEARTBEAT.md`.
- **Impact vs Effort:** M-H / M-L. Risiko: biaya dan aksi tanpa diawasi (default tool read-only); job dari konten untrusted butuh konfirmasi. Butuh E5.5 dan E5.9.
- **Sumber audit:** B3-08.

#### E6.8 `/model`, `/mode`, `/effort` di semua front-end
- **Sumber Repo & File Path Bukti:** `aider/aider/commands.py:87,1615`.
- **Status Lisensi:** Apache-2.0 (port dengan atribusi + NOTICE).
- **Cara Kerja Asli:** Command tanpa argumen mencetak nilai sekarang; dengan argumen memvalidasi, mengganti, dan mempertahankan percakapan.
- **Desain Adaptasi ke Harness Pribadi:** daftarkan di `src/cli/session/host-commands.ts:26`: `/mode` ke `session.setMode` (`src/cli/session/session.ts:272`), `/model` ke `agent.setModel` (pola `src/cli/frontends/acp/acp-host.ts:185`), subagent ikut, `/effort` (E1.15). Pilihan = `llm.model` + key `[pricing]`; ganti saat turn berjalan ditunda atau ditolak; sesi resume mulai dari model config.
- **Impact vs Effort:** H / S. Risiko: provider lain butuh profil LLM bernama (belakangan); prompt cache putus sekali.
- **Sumber audit:** B1-09 (dengan IMP-07).

#### E6.9 Request trace + notice cache-miss
- **Sumber Repo & File Path Bukti:** `oh-my-pi/packages/ai/src/utils/request-debug.ts`, `oh-my-pi/packages/ai/src/utils/http-inspector.ts`, `pi-mono/packages/coding-agent/src/core/cache-stats.ts`.
- **Status Lisensi:** MIT (port dengan atribusi).
- **Cara Kerja Asli:** Opt-in: request dan response ditulis ke file bernomor dengan header credential di-redact; cache miss = min(prompt sebelumnya, sekarang) dikurangi cacheRead di atas 1024 token, dengan konteks idle atau ganti model, direset saat compaction.
- **Desain Adaptasi ke Harness Pribadi:** wrapper `fetch` di `src/cli/store/trace.ts` (baru); client sudah menerima `fetch` dari `src/cli/session/llm.ts`, jadi `src/llm/` tak disentuh. Metadata JSONL default, body hanya atas flag; miss tampil di `/usage` atau stderr. `KARSA_TRACE=1` atau `[debug] trace`, retensi 7 hari, file 0600.
- **Impact vs Effort:** M / S. Risiko: body memuat code dan mungkin secret.
- **Sumber audit:** B2-14.

#### E6.10 Foto dan dokumen Telegram
- **Sumber Repo & File Path Bukti:** `picoclaw/pkg/channels/telegram/telegram.go:1404-1460`.
- **Status Lisensi:** MIT (port dengan atribusi).
- **Cara Kerja Asli:** File id di-resolve ke path server, diunduh ke file temp, lalu agent diberi referensi media.
- **Desain Adaptasi ke Harness Pribadi:** `downloadFile` di `src/cli/frontends/telegram/telegram-api.ts`; foto terbesar di-sniff lalu masuk sebagai image part + caption; dokumen disimpan di folder inbox sesi dan disebut ke model. `[telegram] accept_media, max_file_mb` (Bot API maks 20 MB). **URL unduhan memuat bot token: jangan pernah di-log.**
- **Impact vs Effort:** M / S-M. Risiko: path traversal nama file, model tanpa vision.
- **Sumber audit:** B3-10.

#### E6.11 Retention sesi + prune spill
- **Sumber Repo & File Path Bukti:** `openclaw/src/config/sessions/store-maintenance.ts:25-34,205,416`, `openclaw/src/config/sessions/disk-budget.ts:370`.
- **Status Lisensi:** MIT (port dengan atribusi).
- **Cara Kerja Asli:** Hapus berdasar umur, lalu jumlah, lalu byte; entry terlindungi tidak pernah jadi korban; prune sampai high-water mark.
- **Desain Adaptasi ke Harness Pribadi:** `src/cli/store/session-retention.ts` (baru) mengikuti `src/cli/store/checkpoint-retention.ts` (lewati lock hidup dan symlink, hapus repo checkpoint terkait); `karsa sessions prune --older-than 30d` dengan `--dry-run`; `[sessions] retention_days = 0` (mati). Sekalian prune spill (IMP-08).
- **Impact vs Effort:** M / S. Risiko: penghapusan irreversible, jadi default off.
- **Sumber audit:** B3-13.

---

## 7. Ide yang Ditolak

| Ide | Repo | Alasan |
|---|---|---|
| Auto-apply fuzzy/similarity | Roo-Code, aider | Edit bisa salah tempat tanpa terlihat; tiered exact matching Karsa lebih kuat |
| Format line-hash/line-number | aider, cline, Roo-Code, opencode | Tidak menambah apa pun di luar E2.6 |
| Tree-sitter repo map, AST condition, block edit operator | aider, Roo-Code, oh-my-pi | Dependency native baru; varian regex di E3.7 |
| Embedding code index | Roo-Code | Service eksternal, vector store, dependency |
| Runtime LSP; stop gate late-diagnostic dan kanban | Roo-Code, hermes-agent | Client besar; Karsa tanpa LSP/kanban, E3.9 cukup |
| Restore lewat stash/reset repo user | cline | Karsa tidak boleh memutasi `.git` user; hanya ide transaksi yang dipakai |
| Auto-commit tiap edit ke history user | aider | Alasan sama |
| Tool `switch_mode` yang bisa dipanggil model | Roo-Code | Model terinjeksi bisa melebarkan tool-nya |
| Shell blacklist untuk plan mode | cline | Analisis bash statis + plan gate sudah cukup |
| Read blocking via `.rooignore` | Roo-Code | Bisa dengan `[[permissions.rules]]` deny |
| `--watch` komentar AI | aider | Front-end + watcher baru; tinjau setelah scheduler |
| Pipeline architect/editor dua model | aider | E6.8 + E4.4 memberi pembagian yang sama |
| Mesin sesi Effect/SQLite | opencode | Mismatch arsitektur; hanya perilaku yang diambil |
| Judge-model untuk rule dan stop check | oh-my-pi | Model call berbayar tambahan di tiap stop |
| Regex engine linear-time untuk rule | oh-my-pi | Terlalu besar; rule trusted + cap cukup |
| Goal rounds otonom | deepseek-harness | Boros token; E1.3 cukup, tinjau setelah E1.14 |
| Checkpoint/rewind konteks oleh model | oh-my-pi | Menulis ulang history; bentrok dengan log append-only, replay, dan cache |
| Native deferred tools | pi-mono | Beta provider; Karsa juga menargetkan openai-compat |
| Shell PTY persisten | deepseek-harness | State tersembunyi dan butuh PTY; E5.4 cukup |
| Service indeks korpus sesi | deepseek-harness | Scan on-demand + BM25 cukup untuk skala pribadi |
| Parser partial-JSON streaming | pi-mono | Dependency npm; Karsa tidak butuh argumen parsial |
| Secret placeholder reversible | oh-my-pi | Redaksi satu arah cukup |
| Backend Landlock | zeroclaw | Crate Rust; bwrap/Seatbelt sudah menutup |
| MCP OAuth penuh | nanobot | Flow browser + penyimpanan token besar; header statis cukup |
| Jina Reader sebagai backend fetch | nanobot | URL dikirim ke pihak ketiga |
| DuckDuckGo sebagai search default | nanobot | Tanpa API gratis resmi |
| Pemblokiran injeksi berbasis regex | zeroclaw | False positive pada code dan docs keamanan; warn saja (E5.5) |
| Tool memory `reflect` | ingatan0-mem | Butuh config model kedua |
| ACP fork, subagent updates, elicitation tambahan | agent-client-protocol | Tunggu client yang memakainya (elicitation untuk `ask_user` sudah ada di `src/acp/open-params.ts:69`) |
| OTP, WebAuthn, approval ledger | zeroclaw | Kebutuhan multi-user |
| Backend isolasi Windows | picoclaw | Biaya tinggi, jarang dipakai |
| Banyak channel, message bus, voice | openclaw, picoclaw | Breadth bukan tujuan |
| Loop sampai string "selesai" muncul | oh-my-openagent (konsep) | Boros token; E1.3 memberi bagian berguna dengan batas |
| Tim agent, mailbox, pane terminal | oh-my-openagent (konsep) | Terlalu berat untuk satu user |
| Agent ACP eksternal sebagai child | troupe | Itu produk troupe, bukan Karsa |
| DAG engine penuh | oh-my-openagent (konsep) | E4.2 cukup |
| Auto-resume child terputus saat boot | troupe | Spend tanpa diawasi; resume manual (E4.7) |
| Ledger bukti verifikasi SQLite | hermes-agent | Storage baru; session log sudah menyimpannya |
| Gate cache warm-up untuk child bersaudara | hermes-agent | Baru berguna pada batch besar; tinjau setelah E4.1 |
| JSON output schema per child + retry | hermes-agent | Butuh validator schema; nilai rendah |
| Reminder progres disuntik ke konteks | FreeHand | Chat sudah men-stream progres; membebani cache |

---

## 8. Catatan Clean-Room (RED ZONE)

**CLEAN-ROOM CONCEPT.** Hanya konsep umum dengan kata-kata sendiri. Tidak ada code atau kalimat yang disalin; implementasi ditulis dari spesifikasi di dokumen ini.

**oh-my-openagent (Sustainable Use License)**
- Pendorong agar agent melanjutkan kerja perlu rem sebanyak pemicunya: jeda antar dorongan, berhenti bila tak ada kemajuan, batas kegagalan, diam saat ada pertanyaan terbuka, dan tidak mendorong agent perencana atau peringkas.
- Penolakan izin harus dianggap final oleh mekanisme kelanjutan otomatis apa pun.
- Kerja background lebih sehat dengan slot konkurensi per provider, ambang stale yang longgar dengan runtime minimum, dan pesan gagal yang memberi tahu orchestrator apa yang jangan diulang.
- Argumen delegasi yang salah lebih baik dijawab dengan daftar pilihan valid daripada error polos.
- Mode "kejar tujuan" sebaiknya memperlakukan teks tujuan sebagai data dan meminta bukti sebelum menyatakan sukses.
- Watcher yang berjalan lama perlu batas jumlah, buffer, dan umur, izin setara shell, serta label untrusted pada outputnya.

**claude-code (Anthropic Commercial Terms)**
- Hook yang menahan agent agar tidak berhenti butuh batas atas, termasuk di dalam sub-agent.
- Menghentikan child harus juga menghentikan proses yang ia jalankan; pesan terlambat tidak boleh menghidupkan lagi kerja yang sudah dihentikan user.
- Satu call yang ditolak tidak boleh terbaca model sebagai penolakan atas semuanya.
- Child perlu instruksi dari direktori tempat ia benar-benar bekerja, dan prompt delegasi yang sangat panjang bisa hilang karena compaction child sendiri.

**antigravity-cli (tanpa lisensi)**
- Child dan side question sebaiknya non-interaktif secara default; prompt izin yang tak dijawab harus timeout.
- Side question tidak boleh mengubah model utama atau menghidupkan kembali tool.
- Mode headless tidak boleh meninggalkan task background yang menahan pipe output.
- Operasi yang membuat beberapa workspace sebaiknya all-or-nothing.

---

## 9. Lampiran

### 9.1 Artefak bukti

Folder kerja: `/home/adarasnotes/.cache/karsa-audit-20261222/` (di luar repo; bukan bagian project dan bisa dihapus).

| Isi | Lokasi (relatif folder kerja) |
|---|---|
| Keputusan triage | SYNTHESIS.md |
| Working file Phase 1 | A1-baseline.md, A2-bugs-perf.md, A2b-bugs-perf.md, A3-diagnostics.md |
| Working file Phase 2 | B1-edit-ide.md, B2-pi-deepseek.md, B3-runtime-mem-proto.md, B4-multiagent-cleanroom.md |
| Probe A3 + log (pasca-reboot) | a3/scripts/, a3/logs/ |
| Repro A2b | a2b-repro/p0/, a2b-repro/misc/ |
| Repro B1, B3 | b1/protect-repro.ts, b3-ing/ |
| Verifikasi ulang P0 | p0-verify/ |
| Guard, monitor, path checker | bin/ (guard, resmon, pathcheck.py), guard.log, resources.log |

### 9.2 Lingkungan dan insiden OOM

- bun 1.5.0 di `~/.bun/bin/` (tidak ada di PATH; prefix PATH sebelum `bun test`).
- Mesin 8 core, 16 GB, tanpa swap, dipakai bersama. OOM dan reboot terjadi saat beberapa job berat jalan bersamaan (2026-12-22, sekitar 00:44–01:05 UTC).
- Sesudahnya command berat dijalankan lewat `bin/guard`: dipin ke semua core kecuali dua, `nice 10`, di-pause saat CPU total ≥95% (lanjut di bawah 85%), dan dihentikan bila RAM terpakai ≥90%. `bin/resmon` mencatat CPU/RAM tiap 15 detik.
- Aturan untuk fase berikutnya: jalankan full suite dan coverage satu per satu.

### 9.3 Path-check

Path ber-backtick (beserta rentang barisnya) di dua dokumen audit dicek terhadap disk dengan command berikut:

`python3 -I /home/adarasnotes/.cache/karsa-audit-20261222/bin/pathcheck.py /home/adarasnotes/code/karsa-harness /home/adarasnotes/code/ideas-harness docs/audit/HARNESS-AUDIT-AND-ATM.md docs/audit/IMPLEMENTATION-PLAN.md`

Dijalankan dari repo root. Path berawalan nama folder repo referensi di-resolve ke `ideas-harness`, sisanya ke repo Karsa. Path yang tidak ada hanya lolos bila barisnya memuat `(baru)`. Nomor baris harus berada di dalam panjang file. Checker hanya memeriksa keberadaan dan batas baris, bukan isi baris.
