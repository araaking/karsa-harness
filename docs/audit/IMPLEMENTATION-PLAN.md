# Karsa Harness — Implementation Plan (roadmap siap eksekusi)

- **Tanggal:** 2026-12-22. **Basis:** HEAD `0c1b1b3`, branch `main`.
- **Dokumen pasangan:** `docs/audit/HARNESS-AUDIT-AND-ATM.md` (bukti, mekanisme bug, katalog engine, atribusi lisensi). Rujukan di sini memakai ID, bukan nomor section.
- **ID:** `BUG-xx` (register bug, BUG-45..BUG-73, plus BUG-28 lama), `IMP-xx` (backlog), `E1.x..E6.x` (engine) didefinisikan di dokumen audit. Task `F0-xx` / `F1-xx` / `F2-xx` didefinisikan di dokumen ini. Label `P0-x`/`P1-x`/`P2-x` dari plan lama sudah histori; di dokumen ini P0..P3 hanya berarti severity.
- **Status:** **belum ada task yang dieksekusi.** Plan 2026-12-20/21 (Phase 0/1-nya sudah diimplementasi) digantikan file ini dan tetap bisa dibaca lewat `git show 0c1b1b3:docs/audit/IMPLEMENTATION-PLAN.md`.

---

## 1. Cara Memakai Dokumen Ini

### 1.1 Prasyarat

- bun 1.5.0 ada di `~/.bun/bin` dan **tidak** di PATH: jalankan `export PATH="$HOME/.bun/bin:$PATH"` sebelum perintah apa pun. `package.json` meminta bun >=1.4.5.
- `node_modules` sudah terpasang (`@modelcontextprotocol/client` 2.5.0, `@sinclair/typebox`, `smol-toml`).
- Baseline pada `0c1b1b3`: `bun run typecheck` bersih; `bun test` **2702 pass / 1 skip / 0 fail**, 164 file, ±93 detik. Satu-satunya skip: `test/tools/shell.test.ts:141` (hanya win32).
- **Sebelum task pertama**, jalankan ulang baseline itu dan catat bedanya. Jangan mulai di atas suite yang sudah merah tanpa tahu sebabnya.
- Perintah: `bun test`, `bun run test:unit`, `bun run test:e2e`, `bun run typecheck`, `bun run dev`.

### 1.2 Aturan kerja

1. Sebelum mengedit apa pun, buat branch khusus, mis. `feat/harness-audit-upgrades`.
2. **Satu task = satu change set.** F2-19 berisi enam change set terpisah.
3. **TDD:** tulis test yang gagal dulu (buktikan gagalnya karena alasan yang benar), lalu fix, lalu rapikan.
4. **Definition of Done:** semua Acceptance Criteria terpenuhi; `bun run typecheck` bersih; full suite hijau; `test/architecture.test.ts` hijau; perubahan yang terlihat user masuk `README.md` (bagian ID **dan** EN), `CHANGELOG.md` `[Unreleased]`, dan status di `docs/PLAN.md`; `git status` hanya berisi file yang memang dimaksud.
5. **Tidak ada dependency baru** dan `package.json` tidak diedit.
6. **Tidak ada commit kecuali owner meminta.** Kalau diminta, satu commit per task.
7. **Replay harus tetap exact:** apa pun yang mengubah history dicatat sebagai entry baru, atau merupakan fungsi deterministik murni atas salinan request keluar.
8. Kalau fakta di plan tidak cocok dengan kode (baris bergeser setelah task lain), percayai kode, catat bedanya, lanjutkan.

### 1.3 Aturan global (dari `AGENTS.md`)

- Layering: `core` hanya impor `core`, `shared`, `llm/types`; `llm` dan `config` hanya `shared`; `tools`/`permissions`/`memory`/`prompt`/`skills`/`mcp` sederajat (hanya `core`, `config`, diri sendiri); `review` hanya `core`; `acp` hanya `acp` dan `core`; hanya `cli` yang merangkai dan menyentuh terminal. Folder baru di `src/` butuh aturan di `test/support/arch-scanner.ts` **lebih dulu**.
- Dilarang di `src/core/` dan `src/llm/`, **termasuk di komentar** (scanner membaca source mentah): `console.`, `process.stdout`, `process.stdin`, `process.env`, `readline`, ANSI escape, `ingatan` (huruf apa pun), path `.karsa`. String `ingatan` hanya boleh di `src/memory/ingatan/` dan `src/memory/index.ts`.
- Test tidak pernah menyentuh `~/.karsa` atau `~/.ingatan` asli: selalu `KARSA_HOME` / `INGATAN_HOME` temp.
- `karsa acp`: stdout hanya JSON-RPC; diagnostik ke stderr.

### 1.4 Konvensi teknis

- **Config:** setiap key baru opsional dan diparse di `src/config/` dengan `rejectUnknown`. Default = perilaku lama, **kecuali** yang task-nya menyebut eksplisit (hardening, tampilan, atau batas pengaman).
- **Session log:** tipe entry baru ditambahkan ke `src/core/session-log.ts` (`EntryType`/`EntryDataMap`), dibaca di `src/core/replay.ts`, dan diabaikan dengan aman oleh `src/acp/replay.ts`.
- **Efek ke model** hanya lewat tool result atau user message yang tercatat di log (atau `trailer` yang memang ephemeral).
- **Helper test:** `test/support/fake-llm.ts` (`FakeLlmClient`, `textReply`, `toolCallTurn`, `maxTokensTurn`, `throwingTurn`, `waitUntilAborted`), `test/support/agent-helpers.ts` (`makeAgent`, `textTool`, `toolWith`, `entriesOfType`), `test/cli/helpers.ts` (`makeSandbox`, `makeHarness`, `writeTestConfig`, `openStdin`, `waitFor`), `test/permissions/helpers.ts` (`makeGate`, `bash`, `fileCall`, `verdictOf`), `test/tools/helpers.ts` (`makeTmp`), e2e `test/e2e/support.ts` + `test/e2e/fake-openai.ts`.

### 1.5 Aturan resource

Mesin dev: 16 GB RAM, 8 core, **tanpa swap**, dipakai bersama. Sekali waktu **satu** pekerjaan berat (full suite, coverage, build); jangan paralel dan jangan sambil menjalankan agent lain yang berat. Owner minta pemakaian resource maksimal ±95%. Selama audit, mesin OOM lalu reboot ketika beberapa pekerjaan berat berjalan bersamaan.

---

## 2. Peta Dependency

Garis penuh = dependency wajib. Garis putus = urutan yang disarankan (file yang sama atau desain yang menumpang). `G0`/`G1`/`G2` = gate di §6.

```mermaid
graph TD
  subgraph P0[Phase 0]
    F001[F0-01 launcher env]
    F002[F0-02 bash allow]
    F003[F0-03 agent config]
    F004[F0-04 context after compaction]
    F005[F0-05 skip_served]
    F006[F0-06 empty error result]
    F007[F0-07 FileState per agent]
    F008[F0-08 telegram]
    F009[F0-09 process and secrets]
    F010[F0-10 ACP v1]
    F011[F0-11 small correctness]
    F012[F0-12 setup and keys]
    F013[F0-13 CLI chat fixes]
  end
  subgraph P1[Phase 1]
    F101[F1-01 diff preview]
    F102[F1-02 reject note]
    F103[F1-03 barrier scheduling]
    F104[F1-04 length recovery]
    F105[F1-05 stop-gate]
    F106[F1-06 stream guard]
    F107[F1-07 loop memory]
    F108[F1-08 JSON repair]
    F109[F1-09 budgets]
    F110[F1-10 child isolation]
    F111[F1-11 redaction]
    F112[F1-12 untrusted frame]
    F113[F1-13 model mode effort]
    F114[F1-14 context and trace]
    F115[F1-15 instructions]
    F116[F1-16 grep]
    F117[F1-17 undo]
    F118[F1-18 retention]
    F119[F1-19 usage and reconnect]
    F120[F1-20 tests and live checklist]
    F121[F1-21 update install config]
  end
  subgraph P2[Phase 2]
    F201[F2-01 eval runner]
    F202[F2-02 checkpoints everywhere]
    F203[F2-03 rewind]
    F204[F2-04 child transcripts]
    F205[F2-05 child pool]
    F206[F2-06 background jobs]
    F207[F2-07 profiles and modes]
    F208[F2-08 hooks]
    F209[F2-09 sandbox estop]
    F210[F2-10 web tools]
    F211[F2-11 checks and repo map]
    F212[F2-12 memory flush]
    F213[F2-13 patch engines]
    F214[F2-14 search ranker]
    F215[F2-15 stream rules]
    F216[F2-16 telegram scheduler]
    F217[F2-17 MCP resources]
    F218[F2-18 writer child and btw]
    F219[F2-19 cleanup]
  end

  F101 -.-> F102
  F104 -.-> F105
  F011 --> F107
  F007 --> F110
  F009 --> F111
  F110 --> F112
  F004 --> F115
  F011 --> F116
  F006 --> F120
  F010 --> F120
  F001 --> F121

  F117 -.-> F202
  F202 --> F203
  F117 --> F203
  F110 -.-> F204
  F204 --> F205
  F206 --> F205
  F110 -.-> F207
  F113 -.-> F207
  F105 --> F208
  F111 --> F210
  F112 --> F210
  F005 --> F212
  F201 --> F213
  F106 --> F215
  F209 --> F216
  F112 --> F216
  F112 -.-> F217
  F205 -.-> F218

  P0 --> G0{{Gate G0}}
  G0 --> P1
  P1 --> G1{{Gate G1}}
  G1 --> P2
  P2 --> G2{{Gate G2}}
```

| Task | Bergantung pada | Bisa paralel dengan |
|---|---|---|
| F0-01 | — (kerjakan **pertama**) | semua F0 kecuali F0-09 (`src/memory/stdio-mcp.ts`) |
| F0-02 | — | semua F0 kecuali F0-03 (`src/permissions/policy.ts`) |
| F0-03 | — | semua F0 kecuali F0-02, F0-07 (`src/cli/session/session-toolset.ts`) |
| F0-04 | — | semua F0 kecuali F0-07 (`src/cli/session/session.ts`), F0-11 (`src/core/agent.ts`) |
| F0-05 | — | semua F0 |
| F0-06 | — | semua F0 |
| F0-07 | — | semua F0 kecuali F0-03, F0-04 |
| F0-08 | — | semua F0 |
| F0-09 | — | semua F0 kecuali F0-01 |
| F0-10 | — | semua F0 |
| F0-11 | — | semua F0 kecuali F0-04, F0-13 |
| F0-12 | — | semua F0 |
| F0-13 | — (BUG-69 menunggu keputusan owner) | semua F0 kecuali F0-11 (`src/cli/frontends/chat/`) |
| F1-01 | G0 | F1-03, F1-06, F1-08, F1-10 |
| F1-02 | F1-01 (disarankan) | F1-04, F1-06, F1-08 |
| F1-03 | G0 | F1-01, F1-06, F1-08 |
| F1-04 | G0 | F1-01, F1-06, F1-08, F1-10 |
| F1-05 | F1-04 (disarankan) | F1-08, F1-13, F1-16 |
| F1-06 | G0 | F1-01, F1-04, F1-08 |
| F1-07 | F0-11 | F1-08, F1-10, F1-13 |
| F1-08 | G0 | hampir semua F1 (hanya `src/llm/`) |
| F1-09 | G0 | F1-10, F1-16, F1-18 |
| F1-10 | F0-07 | F1-01, F1-09, F1-16 |
| F1-11 | F0-09 | F1-13, F1-15, F1-16 |
| F1-12 | F1-10 | F1-13, F1-15, F1-16 |
| F1-13 | G0 | F1-05, F1-11, F1-16 |
| F1-14 | G0 | F1-15, F1-16, F1-18 |
| F1-15 | F0-04 | F1-11, F1-14, F1-16 |
| F1-16 | F0-11 | semua F1 lain |
| F1-17 | G0 | F1-13, F1-15, F1-16 |
| F1-18 | G0 | F1-09, F1-13, F1-16 |
| F1-19 | G0 | F1-13, F1-15, F1-16 |
| F1-20 | F0-06, F0-10 (checklist live) | semua F1; kerjakan menjelang akhir |
| F1-21 | F0-01 | semua F1 |
| F2-01 | G1 (kerjakan **pertama** di Phase 2) | F2-02, F2-06, F2-09 |
| F2-02 | F1-17 (disarankan) | F2-01, F2-04, F2-09 |
| F2-03 | F2-02, F1-17 | F2-04, F2-06, F2-11 |
| F2-04 | F1-10 (disarankan) | F2-02, F2-06, F2-09 |
| F2-05 | F2-04, F2-06 | F2-09, F2-11, F2-14 |
| F2-06 | G1 | F2-02, F2-04, F2-11 |
| F2-07 | F1-10, F1-13 (disarankan) | F2-02, F2-09, F2-11 |
| F2-08 | F1-05 | F2-09, F2-11, F2-14 |
| F2-09 | G1 | F2-02, F2-04, F2-07 |
| F2-10 | F1-11, F1-12 | F2-02, F2-07, F2-14 |
| F2-11 | G1 | F2-04, F2-06, F2-10 |
| F2-12 | F0-05 | F2-06, F2-09, F2-14 |
| F2-13 | F2-01 | F2-09, F2-12, F2-14 |
| F2-14 | G1 | F2-02, F2-09, F2-12 |
| F2-15 | F1-06 | F2-02, F2-09, F2-11 |
| F2-16 | F2-09, F1-12 (bagian E6.7) | F2-11, F2-13, F2-14 |
| F2-17 | F1-12 (disarankan) | F2-11, F2-13, F2-14 |
| F2-18 | F2-05 (disarankan) | F2-13, F2-14, F2-17 |
| F2-19 | — (kerjakan terakhir) | enam change set independen, satu per satu |

---

## 3. Phase 0 — Critical Bug Fixes & Stability Hardening

Setiap task: regression test dulu, satu change set. **F0-01 paling dulu** (P0).

### F0-01 — Isolasi launcher dan environment (P0)

- **ID sumber:** BUG-61 (P0), BUG-62 (P0), IMP-23, IMP-24.
- **Tujuan:** Bun tidak pernah membaca `bunfig.toml` atau `.env` milik folder kerja saat Karsa start; server MCP tidak dijalankan di dalam project yang tidak dipercaya; `KARSA_HOME` wajib absolut.
- **Target files:**
  - (existing) `src/cli/main.ts:1` — shebang `#!/usr/bin/env bun`; mode file sudah `100755`.
  - (existing) `scripts/install.sh:42-53` — `bun link`, lalu shim cadangan (`:45` kondisi, `:50` isi shim).
  - (existing) `scripts/install.ps1:58-100` — mempertahankan `karsa.exe`/`karsa.bunx` buatan bun bila `--help` jalan (`:58-77`), shim `karsa.cmd` (`:79-93`), shim sh untuk Git Bash (`:95-100`).
  - (existing) `src/config/paths.ts:7-11` — `resolveHome` menerima path relatif.
  - (existing) `src/mcp/client.ts:133-143`, `src/memory/stdio-mcp.ts:31-37`, `src/memory/mcp-provider.ts:100-106` — spawn dengan `cwd` = project.
  - (existing) `src/cli/session/mcp-config.ts:140-162`, `src/config/parse-mcp.ts:23`, pemanggil `src/cli/session/session.ts:90` dan `src/cli/frontends/acp/acp-host.ts:118`.
  - (existing) `README.md:164` (Instalasi) dan `README.md:709` (Installation).
  - `test/cli/launcher.test.ts` (baru); `test/config/config.test.ts`, `test/mcp/mcp.test.ts` (+ `test/mcp/fake-server.ts`).
- **Kontrak:**
  0. **Langsung, sebelum fix:** peringatan di README ID+EN: "jangan jalankan `karsa` di folder yang tidak kamu percaya — bun memuat `bunfig.toml` dan `.env` folder itu". Hapus setelah fix terbukti; pertahankan untuk Windows selama fix Windows belum diverifikasi.
  1. Shebang: `#!/usr/bin/env -S bun --no-env-file --config=/dev/null`. Diverifikasi orchestrator di Linux (bun 1.5.0, GNU coreutils 9.7, 2026-12-22) untuk kedua bentuk: `bun --no-env-file --config=/dev/null run <entry>` dan shebang `env -S` di atas sama-sama tidak menjalankan `preload` dan tidak memuat `.env` folder kerja, sedangkan shebang lama `#!/usr/bin/env bun` menjalankan keduanya (kontrol). macOS dan Windows belum diverifikasi; AC 3 menjaganya tetap benar. Cek di `src/cli/main.ts` **terlambat**: `preload` jalan sebelum kode Karsa.
  2. `bun run <entry>` mengabaikan shebang, jadi setiap shim membawa flag sendiri: `exec '<bun>' --no-env-file --config=/dev/null run '<entry>' "$@"`. `scripts/install.sh` juga **menimpa shim lama buatan Karsa** (deteksi dari isinya yang menunjuk `src/cli/main.ts`), bukan hanya membuat bila belum ada.
  3. **Portabilitas `env -S`:** ada di GNU coreutils (mesin ini 9.7) dan macOS; `env` BusyBox tidak punya `-S` (belum diverifikasi di sini). `scripts/install.sh` menguji `env -S true`; bila gagal, hapus symlink hasil `bun link` dan tulis shim (tanpa mengubah `package.json`).
  4. **Windows:** `scripts/install.ps1` tidak lagi mempertahankan `karsa.exe`/`karsa.bunx` (keduanya kemungkinan tidak membawa flag); selalu tulis `karsa.cmd` dan shim sh. `--config=NUL` **belum diverifikasi**; bila gagal, tunjuk file bunfig kosong milik repo lewat path absolut, `scripts/empty-bunfig.toml` (baru).
  5. `resolveHome`: `KARSA_HOME` tidak kosong tetapi relatif → `ConfigError` "KARSA_HOME harus path absolut" (exit 1 lewat jalur error `src/cli/cli.ts:126-142`).
  6. Server MCP (termasuk memory MCP generik): folder dipercaya → `cwd` project (perilaku lama); tidak dipercaya → `cwd` = Karsa home. Override per server:
     ```ts
     interface McpServerConfig { /* ... */ cwd?: "project" | "home" } // [mcp.servers.<nama>] cwd = "project"
     ```
     Memory `ingatan` tetap memakai cwd project (identitasnya bergantung pada cwd; proses Python, tidak membaca bunfig).
  7. Opsional: `src/cli/main.ts` memberi peringatan ke stderr bila `process.execArgv` tidak memuat flag (shim lama). Verifikasi dulu apakah bun 1.5.0 memang mengisi `execArgv`.
- **Dependency:** —
- **Acceptance Criteria:**
  1. `test/cli/launcher.test.ts` (baru): folder temp berisi `bunfig.toml` (`preload = ["./pre.ts"]`; `pre.ts` hanya menulis file marker) dan `.env` berisi `KARSA_HOME=<tmp>/evil-home`. Env proses: `HOME=<tmp>/home`, `INGATAN_HOME` temp, `KARSA_HOME` dihapus, PATH memuat folder bun.
  2. Kontrol: `bun run <MAIN> --version` **tanpa** flag di folder itu membuat marker (membuktikan test sensitif).
  3. Menjalankan `src/cli/main.ts` langsung (shebang; skip di win32) dengan `--version`: exit 0, tidak ada marker.
  4. `src/cli/main.ts trust <folder-temp>`: `trust.json` muncul di `<tmp>/home/.karsa`, `evil-home` tetap kosong.
  5. Test statis: setiap baris launcher di `scripts/install.sh` dan `scripts/install.ps1` memuat `--no-env-file` dan `--config=`; bentuk shim `bun --no-env-file --config=/dev/null run <MAIN>` tidak membuat marker.
  6. `test/config/config.test.ts`: `KARSA_HOME` relatif ditolak; absolut diterima.
  7. `test/mcp/mcp.test.ts`: fake server melaporkan `process.cwd()`; tidak dipercaya → home, dipercaya → project, `cwd = "project"` menang.
  8. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN (hapus peringatan sementara, jelaskan bahwa `.env` project tidak lagi dibaca dan key diambil dari shell atau `<home>/.env`), CHANGELOG (**Security**, minta user shim menjalankan ulang installer), `docs/PLAN.md`.
- **Risiko & catatan:** Breaking untuk user yang sengaja menaruh key di `.env` project (itu memang bug). Server MCP user-config dengan path argumen relatif butuh `cwd = "project"`. Windows belum pernah dijalankan: owner perlu verifikasi manual (lihat §6). Keputusan owner: default `cwd` MCP.
- **Effort:** M.

### F0-02 — Hardening allow read-only bash dan tampilan approval

- **ID sumber:** BUG-45 (P1), BUG-46 (P1), BUG-56 (P3), IMP-21.
- **Tujuan:** Allow built-in tidak lagi membaca secret/luar-project lewat symlink atau flag yang disingkat; teks approval tidak bisa disamarkan karakter tak terlihat.
- **Target files:** (existing) `src/permissions/bash-analysis.ts:118-135` (`argIsRisky`), `:162-179` (`grepRecurses`), `:241-252` (`tailFollows`), `:255-264` (`gitObjectPathRisky`), `:267-288` (`isReadOnlyCommand`); `src/permissions/policy.ts:108-111` (`gitAllowWithheld`), `:268-270` (allow bash), `:145-149` (`targetIsSecret`); `src/permissions/rules.ts:39` (`resolveRealTarget`), `:47` (`isInsideCwd`); `src/shared/terminal-text.ts:7-14`; `src/permissions/gate.ts:142-155`. Test: `test/permissions/bash-analysis.test.ts`, `test/permissions/gate.test.ts`.
- **Kontrak:**
  ```ts
  // bash-analysis.ts (tetap pure): operand non-flag + nilai --x=path; undefined = tidak bisa dipastikan → ask
  export function readOnlyOperands(command: string): string[] | undefined;
  // policy.ts, di sebelah gitAllowWithheld: true → jangan auto-allow
  function operandsEscape(ops: string[], ctx: PolicyContext): boolean;
  ```
  - Tiap operand: `resolveRealTarget` harus berada di cwd (atau `additionalCwds`) dan bukan secret. Operand glob diekspansi terbatas (mis. ≤200 hasil) lalu dicek satu per satu; di atas itu → ask.
  - `grep`: **allow-list** flag aman (mis. `-n -i -l -c -v -w -x -E -F -e -o -h -H -s -q -A -B -C -m` dan bentuk panjang persisnya); flag lain → ask. Nilai `-f` diperlakukan sebagai operand file.
  - `tail`: hanya `-n -c -q -v`; `-f/-F/--f*/--r*` → ask.
  - `git diff`, `git log -p`, `git show <commit>`: ask bila `git ls-files` memuat path berbentuk secret (dihitung sekali per sesi lewat jalur aman yang sudah ada; bila tidak bisa dipastikan → ask). Secret yang hanya ada di history tetap batasan — dokumentasikan.
  - IMP-21: U+200B–U+200F, U+202A–U+202E, U+2066–U+2069, U+FEFF ditampilkan sebagai `\u{XXXX}` di `summary`/`detail` request (satu titik di `src/permissions/gate.ts`, berlaku untuk semua front end).
- **Dependency:** —
- **Acceptance Criteria:** (`test/permissions/gate.test.ts` dengan cwd temp nyata, `test/permissions/bash-analysis.test.ts`)
  1. `notes.txt` symlink ke file secret di luar cwd: `cat notes.txt`, `grep x notes.txt`, `ls <symlink-folder-luar>` → ask; `cat` file biasa di cwd → allow.
  2. `grep --rec`, `--recursiv`, `--dereference-recur`, `--direc=recurse`, `--directories=rec`, `-d rec`, `-nd recurse` → ask; `grep -n -i foo a.txt` → allow.
  3. `tail --fol a.txt` → ask; `tail -n 20 a.txt` → allow.
  4. Repo yang melacak `.env`: `git diff`, `git log -p`, `git show HEAD` → ask; repo tanpa secret → allow.
  5. Command berisi U+202E: `summary`/`detail` yang diterima `ask` menampilkan `\u{202E}`.
  6. Test BUG-08 lama (`test/permissions/bash-analysis.test.ts:67-99`) tetap hijau.
  7. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN (daftar allow built-in jadi lebih ketat), CHANGELOG, `docs/PLAN.md`.
- **Risiko & catatan:** Lebih banyak prompt (dan lebih banyak deny di headless). Symlink test di Windows butuh hak khusus → skip. Jangan menambah I/O ke `isReadOnlyCommand`.
- **Effort:** M.

### F0-03 — Proteksi file konfigurasi agent dan perketat trust

- **ID sumber:** BUG-49 (P1), BUG-71 (P3), IMP-29.
- **Tujuan:** Tulisan ke instruksi/konfigurasi agent selalu ditanyakan; project yang hanya punya commands tetap memicu trust prompt; `$HOME` tidak jadi trust root subfolder.
- **Target files:** (existing) `src/permissions/protected.ts:11-40`; `src/permissions/policy.ts:136-140`, `:152-171`, `:230-247`, `:258-267`; `src/cli/session/session-toolset.ts:30-69`; `src/cli/frontends/chat/chat-trust.ts:23-33`; `src/prompt/environment.ts:18-26`; `src/cli/commands/trust.ts:61`; `src/cli/frontends/chat/chat.ts:288`; `src/prompt/project-instructions.ts:48`, `:191`; `src/config/paths.ts:123-125` (`projectCommandsDir`). Test: `test/permissions/gate.test.ts`, `test/cli/trust.test.ts`, `test/prompt/environment.test.ts`.
- **Kontrak:**
  ```ts
  // protected.ts — di-OR-kan ke isProtectedTarget, jadi semua jalan pintas tertutup sekaligus
  export function isAgentConfigPath(rel: string, instructionNames: readonly string[]): boolean;
  // segmen `.agents` di mana pun; basename AGENTS.md, CLAUDE.md, dan [instructions] files (case-insensitive, symlink di-resolve)
  export function findTrustRoot(cwd: string, homedir: string): string; // gitRoot === homedir && cwd !== homedir → cwd
  ```
  - Set yang diproteksi mengikuti apa yang Karsa muat dari project: rules, skills, `mcp.toml`, commands (dan profil agent di F2-07) → seluruh `<proyek>/.agents/**`.
  - Interaktif: satu prompt **allow once** (tidak ada "always"/session grant), ringkasan menjelaskan alasannya. Headless: deny. Rule `[[permissions.rules]] effect = "allow"` eksplisit tetap bisa membuka.
  - `inspectProjectTrustFiles` menambah `commands`; warning non-trusted dan daftar chat-trust ikut menyebutnya.
- **Dependency:** —
- **Acceptance Criteria:**
  1. `test/permissions/gate.test.ts`: di mode `auto`, `auto-edit`, dengan session grant dan saved rule "always in this folder", `write`/`edit` ke `<proyek>/.agents/mcp.toml`, `<proyek>/.agents/skills/x/SKILL.md`, `AGENTS.md`, `agents.MD`, CLAUDE.md di subfolder, dan symlink ke salah satunya → ask (unattended: deny); file biasa di docs/ tetap allow.
  2. Request-nya tidak menawarkan `allow_always`/`allow_session`.
  3. `test/cli/trust.test.ts`: project berisi hanya `<proyek>/.agents/commands` memicu prompt/warning.
  4. `test/prompt/environment.test.ts`: `$HOME` ber-git, cwd `$HOME/Downloads/x` tanpa `.git` → trust root = cwd; cwd = `$HOME` → `$HOME`.
  5. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN (permission + folder trust), CHANGELOG (**Security**), `docs/PLAN.md`.
- **Risiko & catatan:** Mengedit `AGENTS.md` itu pekerjaan sah: akan ada satu prompt, dan `karsa run` akan menolaknya. Folder yang sudah dipercaya dengan root `$HOME` tidak lagi menurunkan trust — beri tahu di CHANGELOG. Keputusan owner: apakah `AGENTS.md` selalu bertanya (§7).
- **Effort:** S.

### F0-04 — Suntik ulang konteks sesi setelah compaction

- **ID sumber:** BUG-47 (P1; akar yang sama dengan T16 lama).
- **Tujuan:** Setelah compaction, blok environment, `AGENTS.md` root, dan indeks skills tetap ada di request; replay tetap exact.
- **Target files:** (existing) `src/core/agent.ts:221-268` (`compactNow`), `:426-462` (provider sesi hanya untuk pesan pertama, `sessionContextPending` di `:81,114,428,454`); `src/core/loop.ts:161-206` (compaction di tengah loop); `src/core/compaction.ts:85-95` (`previousSummaryOf`), `:259-272` (`applyCompaction`); `src/core/session-log.ts:51-60` (`compaction/run`); `src/core/replay.ts:236-259`; `src/core/loop-env.ts:31-70`; `src/cli/session/session-context.ts:40-59`. Test: `test/core/compaction.test.ts`, `test/core/replay.test.ts`, `test/core/resume.test.ts`.
- **Kontrak:**
  ```ts
  // session-log.ts — field opsional baru, log lama tetap valid
  "compaction/run": { /* ... */ context?: string[] };
  // compaction.ts — satu fungsi untuk live dan replay
  applyCompaction(messages, summary, keepRecent, tailTrimChars?, context?: string[]): Message[];
  // pesan ringkasan: [...context sebagai part teks, compactionText(summary)]  (konvensi: context dulu, teks utama terakhir)
  ```
  - Saat compaction (otomatis maupun `/compact`), panggil ulang provider **ber-scope sesi** (scope ≠ `"prompt"`, jadi instruksi terbaru yang terbaca), simpan hasilnya di `context`, dan hitung ukurannya dalam cek "muat atau tidak".
  - `previousSummaryOf` hanya membaca part yang diawali `<compaction>`; blok context tidak masuk transcript ringkasan berikutnya.
- **Dependency:** —
- **Acceptance Criteria:** (`test/core/compaction.test.ts`, `test/core/replay.test.ts`, `test/core/resume.test.ts`)
  1. Provider sesi fake berisi marker: marker ada di request `FakeLlmClient` setelah `compactNow()` dan setelah compaction otomatis di tengah turn.
  2. History hasil replay identik dengan history live (pesan ringkasan termasuk `context`).
  3. Compaction kedua: marker muncul tepat satu kali; ringkasan sebelumnya tidak memuat marker.
  4. Sesi yang di-resume lalu di-compact juga mendapat konteks.
  5. Log tanpa `context` (format lama) me-replay seperti sekarang.
  6. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** CHANGELOG, `docs/PLAN.md` (README tidak berubah).
- **Risiko & catatan:** `src/cli/frontends/chat/chat-format.ts:37` menyaring part `<environment>`/`<skills>`/`<project_instructions>`/`<memory` sebelum mengenali `<compaction>` — urutan "context dulu" mempertahankan itu. `flush` memory (`src/memory/ingatan/provider.ts:577-591`) membaca part **terakhir** sebagai teks user, konsisten dengan urutan ini. Brief memory yang hilang ditangani di F0-05/F2-12.
- **Effort:** M.

### F0-05 — `skip_served` ingatan jadi boolean

- **ID sumber:** BUG-48 (P1).
- **Tujuan:** Auto-recall kembali bekerja melawan ingatan asli (0.5.0 mewajibkan boolean), dan kegagalan tidak lagi sunyi.
- **Target files:** (existing) `src/memory/ingatan/provider.ts:456-457`, `:513-534` (`recall`, `:515` mengirim array, `:520` menelan `isError`), `:577-591` (`flush`); `test/memory/mcp.test.ts:33`, `:66`, `:72` (mock skema yang salah); `test/memory/ingatan.integration.test.ts`.
- **Kontrak:**
  ```ts
  function recallArgs(query: string, state: { reshow: boolean }): { query: string; skip_served?: boolean };
  function hasNewFacts(reply: string): boolean; // ada baris fakta berawalan "[f_" atau catatan
  ```
  - Kirim `skip_served: true` (server memegang ledger-nya sendiri); `servedIds` cukup jadi flag.
  - Setelah compaction/`flush`, kirim `false` **satu kali** (set flag di awal `flush`, sebelum early return).
  - Blok recall hanya disuntik bila `hasNewFacts`; `isError` → `warn` sekali per sesi.
- **Dependency:** —
- **Acceptance Criteria:** (`test/memory/mcp.test.ts`)
  1. Mock skema diubah jadi `boolean`; panggilan recall membawa `skip_served: true`.
  2. Balasan `isError` menghasilkan tepat satu warning.
  3. Balasan yang hanya daftar ID "sudah ditampilkan" tidak menyuntik blok.
  4. Setelah `flush`, panggilan berikutnya membawa `false`, sesudahnya `true` lagi.
  5. `test/memory/ingatan.integration.test.ts`: prompt kedua dengan fakta tersimpan tetap menghasilkan recall (binary asli, `INGATAN_HOME` temp; skip bila tidak ada).
  6. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** CHANGELOG (**Fixed**), `docs/PLAN.md`.
- **Risiko & catatan:** `MIN_VERSION` sudah 0.2.0, tempat boolean diperkenalkan. Probe bukti: `/home/adarasnotes/.cache/karsa-audit-20261222/b3-ing/` (di luar repo).
- **Effort:** S.

### F0-06 — Isi placeholder untuk tool result error yang kosong

- **ID sumber:** BUG-50 (P2; bisa mem-brick sesi termasuk resume).
- **Tujuan:** Tidak pernah mengirim `is_error: true` tanpa `content` ke Anthropic.
- **Target files:** (existing) `src/llm/anthropic.ts:94-113` (`toWireMessages`), `src/mcp/result.ts:40-49`, `src/core/loop-tools.ts:222`. Test: `test/llm/anthropic.test.ts`, `test/mcp/mcp.test.ts`.
- **Kontrak:** di `toWireMessages`, `isError` dan tidak ada content → `content = "(no error output)"`. `mapCallResult` memperlakukan teks whitespace-only sebagai kosong sehingga placeholder yang sudah ada terpakai.
- **Dependency:** —
- **Acceptance Criteria:**
  1. `test/llm/anthropic.test.ts`: error result berisi `"\n"` / `""` / tanpa content → wire punya `content` non-kosong; history lama yang sudah rusak ikut terkirim benar (fix di encoder, bukan di log).
  2. `test/mcp/mcp.test.ts`: MCP `{isError: true, content: [{type:"text", text:"\n"}]}` → placeholder.
  3. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** CHANGELOG.
- **Risiko & catatan:** Penolakan API asli belum dijalankan (keyakinan medium-high) — masukkan ke checklist live F1-20.
- **Effort:** S.

### F0-07 — FileStateStore per agent + penanda partial read

- **ID sumber:** BUG-51 (P2), IMP-05.
- **Tujuan:** Read oleh sub-agent/reviewer tidak lagi "menyegarkan" pandangan parent; `write` tidak menimpa teks yang belum pernah dilihat.
- **Target files:** (existing) `src/core/file-state.ts:13-49`; `src/tools/read.ts:182` (hash seluruh file direkam walau `offset`/`limit`), `:210` (`complete`); `src/tools/write.ts:56-68`; `src/tools/index.ts:43-61`; `src/cli/session/session.ts:110-126` (satu store), `:235-256` (review kit memakai `read` milik parent); `src/cli/session/session-toolset.ts:143`; `src/cli/session/session-subagent.ts:92-95`. Test: `test/core/file-state.test.ts`, `test/tools/write.test.ts`, `test/cli/modes-subagent.test.ts`.
- **Kontrak:**
  ```ts
  recordRead(path: string, stat: FileStat, hash: string, seen?: { first: number; last: number; total: number }): void;
  type FileStatus = "fresh" | "unread" | "stale" | "partial";
  // session: pabrik read/write/edit dengan createFileStateStore() baru, dipakai tiap child dan reviewer
  ```
  - `partial` = cakupan baris kontigu dari baris 1 belum sampai `total` (atau ada baris terpotong). `write` menolak `partial` ("baca seluruh file dulu, atau pakai edit"); `edit` menerima.
- **Dependency:** —
- **Acceptance Criteria:**
  1. `test/cli/modes-subagent.test.ts`: parent read → file diubah di disk → sub-agent read → `write` parent ditolak `stale`.
  2. Hal yang sama untuk reviewer.
  3. `test/tools/write.test.ts`: read dengan `limit` lalu `write` ditolak; dua read bersambung yang menutup seluruh file → `write` boleh; `edit` setelah partial read boleh.
  4. File yang dibuat sendiri lewat `write` tetap `fresh`.
  5. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** CHANGELOG.
- **Risiko & catatan:** `todo` sudah diganti per child (`src/cli/session/session-subagent.ts:93`) — pakai pola yang sama. F1-10 membangun isolasi tool di atas pabrik ini.
- **Effort:** S/M.

### F0-08 — Telegram: balasan `/queue`, slash saat `ask_user`, timeout API

- **ID sumber:** BUG-52 (P2), BUG-58 (P3), IMP-06.
- **Tujuan:** Setiap jawaban yang dibayar terkirim; command tidak ditelan sebagai jawaban; request Telegram tidak bisa menggantung antrean.
- **Target files:** (existing) `src/cli/frontends/telegram/telegram-handler.ts:72-80` (`assistantTextSince`), `:121-143` (`runTurn`), `:199-220`; `src/cli/frontends/telegram/telegram-text.ts:86-94` (`parseQuestionReply`); `src/cli/frontends/telegram/telegram-api.ts:10-34`; `src/cli/frontends/telegram/telegram-progress.ts:29`. Test: `test/cli/telegram.test.ts` (`FakeApi`).
- **Kontrak:**
  - `runTurn` mengirim teks akhir **setiap siklus** `prompt()` (follow-up ikut diproses dalam satu `prompt()`), berurutan, bukan hanya yang terakhir.
  - `parseQuestionReply` mengembalikan `undefined` untuk teks yang merupakan slash command yang dikenal (command dijalankan, pertanyaan tetap menunggu).
  - Semua request API memakai `AbortSignal.timeout` (mis. 30 s; `getUpdates` = long-poll + margin), digabung dengan signal pemanggil lewat `AbortSignal.any`.
- **Dependency:** —
- **Acceptance Criteria:** (`test/cli/telegram.test.ts`)
  1. Prompt + `/queue x` saat jalan → dua balasan, sesuai urutan.
  2. `/help` saat pertanyaan `ask_user` terbuka → teks bantuan terkirim; pertanyaan masih bisa dijawab; `/cancel` tetap membatalkan.
  3. `FakeApi`/fetch yang tidak pernah selesai: `sendMessage` gagal setelah timeout dan antrean chat lanjut.
  4. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** CHANGELOG.
- **Risiko & catatan:** Teks error API jangan memuat URL (berisi bot token).
- **Effort:** S.

### F0-09 — Higiene proses dan secret

- **ID sumber:** BUG-53 (P2), BUG-54 (P2), IMP-04.
- **Tujuan:** `close()` memory MCP tidak meninggalkan proses anak; redaksi export menutup 8 bentuk yang bocor; env `env:` di MCP `env` ikut disembunyikan.
- **Target files:** (existing) `src/memory/stdio-mcp.ts:44-63`; `src/mcp/client.ts:152-173` (contoh benar, `descendantPids`); `src/shared/process-tree.ts:75`, `:136`; `src/core/trajectory.ts:31-148`; `src/cli/session/session-env.ts:12-32`. Test: `test/memory/process-hygiene.test.ts`, `test/core/redact-corpus.test.ts`, `test/cli/session-env.test.ts`.
- **Kontrak:**
  - `close()` memory: ambil `descendantPids(pid)` **sebelum** menutup, lalu `terminateTree` dan bunuh survivor — sama seperti jalur tool.
  - 8 bentuk (audit): Twilio `SK`+32 hex, token bot Discord, header `X-Custom-Auth:`, `mysql -pSECRET`, password URL berisi `/`, `Bearer` <8 karakter, password tanpa kutip berisi spasi, secret AWS 40 karakter tanpa label.
  - `secretEnvNames` menambah `env:NAMA` dari `server.env` MCP (bukan hanya `headers`).
- **Dependency:** —
- **Acceptance Criteria:**
  1. `test/memory/process-hygiene.test.ts`: server memory yang meluncurkan proses anak latar → setelah `close()` anak itu mati.
  2. `test/core/redact-corpus.test.ts`: kedelapan bentuk tersamarkan; corpus negatif (sha1 40 hex, path, base64 pendek) tidak tersentuh.
  3. MCP `env = { TOKEN = "env:MY_CRED" }` → `MY_CRED` tidak ada di env bash/MCP lain dan nilainya disamarkan di error.
  4. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** CHANGELOG (**Security**).
- **Risiko & catatan:** Pola AWS telanjang rawan false positive: syaratkan campuran huruf besar/kecil/angka dan bukan hex murni. Redaksi tetap best effort. Unifikasi dua klien stdio ada di F2-19 (IMP-12). Skrip bukti bentuk bocor: `/home/adarasnotes/.cache/karsa-audit-20261222/a3/scripts/redact-shapes.ts`.
- **Effort:** S.

### F0-10 — Konformansi skema ACP v1

- **ID sumber:** BUG-55 (P2).
- **Tujuan:** Output ACP lolos skema v1 sehingga picker mode/model di editor tidak dibuang client ketat.
- **Target files:** (existing) `src/acp/types.ts:59-65` (`type: "enum"`), `src/acp/session-config.ts:32-64` (`:39`, `:48`, `:56`), `:91-108` (`current_model_update`), `src/acp/updates.ts:159-161` (`compaction_update` tanpa `compactionId`), `src/acp/server.ts:47` (`clientCapabilities`), `:372` (`session/set_model`), `src/cli/frontends/acp/acp.ts:44` (warning hanya stderr); `test/acp/server.test.ts:181`, `:192`, `:528`.
- **Kontrak** (acuan: `agent-client-protocol/schema/v1/schema.json`, Apache-2.0):
  ```ts
  type ConfigOption = { id: string; name: string; type: "select"; category?: "mode" | "model" | "thought_level";
    currentValue: string; options: { value: string; name: string }[] };
  interface ClientFeatures { compaction: boolean; notices: boolean }
  function clientFeatures(caps: unknown): ClientFeatures;
  ```
  - `compaction_update` hanya bila client mengiklankan `session.compaction`, dengan `compactionId` unik per sesi (counter di translator).
  - Setelah perubahan mode/model/thinking apa pun, kirim `config_option_update` berisi daftar lengkap. `session/set_model` dan field `models` dipertahankan di respons `session/new` untuk client lama.
  - Warning jadi `notice` `{severity, title, description}` bila client mengiklankan `session.notices`; selain itu tetap stderr.
- **Dependency:** —
- **Acceptance Criteria:** (`test/acp/server.test.ts`)
  1. `type: "select"` dan `category` terisi untuk mode/model/thinking.
  2. Capability on/off: `compaction_update` (dengan `compactionId` berbeda tiap kali) dan `notice` muncul/tidak sesuai.
  3. Ganti model/mode → `config_option_update` lengkap.
  4. Assertion `required`/`const` tiap update yang dipancarkan ditulis manual di test (tanpa dependency validator baru).
  5. stdout tetap hanya JSON-RPC (`test/e2e/acp.e2e.test.ts` hijau); typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN (catatan ACP), CHANGELOG, `docs/PLAN.md`.
- **Risiko & catatan:** Belum pernah diverifikasi dengan client ACP nyata (masuk F1-20). Kalau ingin memvalidasi terhadap salinan skema, itu vendoring file Apache-2.0 → perlu atribusi NOTICE.
- **Effort:** S.

### F0-11 — Koreksi kecil: slash saat turn, loop-guard, spend cap, grep abort

- **ID sumber:** BUG-57 (P3), BUG-59 (P3, **verifikasi dulu**), BUG-60 (P3), IMP-01.
- **Tujuan:** Slash command tidak jadi steering text; guard tidak salah menyamakan path berbeda; spend cap tidak fail-open; regex model tidak membekukan UI.
- **Target files:** (existing) `src/cli/frontends/web/web-routes.ts:24-41` (`:33` steer sebelum `dispatchLine`), `src/cli/frontends/chat/chat-turn.ts:21-35`, `src/cli/session/session-commands.ts:29-34` (`CommandMeta`), `src/core/loop-guard.ts:94-97`, `:203-206`, `src/core/agent.ts:399-405`, `src/tools/search.ts:225-292`. Test: `test/cli/web.test.ts`, `test/cli/chat-features.test.ts`, `test/core/loop-guard.test.ts`, `test/core/guards.test.ts`, `test/tools/search.test.ts`.
- **Kontrak:**
  - `CommandMeta` mendapat `midTurn?: boolean`. Saat turn berjalan: baris slash diparse dulu; command `midTurn` (`/plan`, `/perm`, `/help`, `/queue`, `/dequeue`) dijalankan (`/perm`, `/queue`, `/dequeue` dan `/help` adalah builtin chat di `src/cli/frontends/chat/chat-builtins.ts:57`; web tidak punya `/perm`), command lain dibalas "tersedia setelah turn selesai"; hanya teks biasa yang jadi steering.
  - BUG-59: tulis dulu test yang gagal (path v1/a.ts vs v2/a.ts sama-sama error). Bila terbukti, normalisasi angka tidak menyentuh token mirip path. Bila tidak, tutup dengan catatan.
  - `spendCheck` yang melempar → **fail closed**: hentikan prompt dengan error "tidak bisa memeriksa spend cap" (hanya bila cap dikonfigurasi).
  - `grep`: cek `signal` dan budget waktu tiap N baris (yield ke event loop); lewat budget → hasil parsial diberi catatan.
- **Dependency:** —
- **Acceptance Criteria:**
  1. `test/cli/web.test.ts`, `test/cli/chat-features.test.ts`: `/plan on` (web + chat) dan `/perm auto-edit` (chat) saat turn jalan berefek dan tidak muncul di request model; `/compact` mid-turn ditolak dengan pesan.
  2. `test/core/loop-guard.test.ts`: kasus BUG-59 sesuai hasil verifikasi.
  3. `test/core/guards.test.ts`: hook `spendCheck` melempar → `stopReason: "error"`, tidak ada panggilan model.
  4. `test/tools/search.test.ts`: banyak baris pemicu backtracking `(a+)+$` + abort → grep berhenti dalam batas waktu.
  5. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** CHANGELOG; README ID+EN (command yang boleh saat turn).
- **Risiko & catatan:** Satu baris yang sangat mahal tetap tidak bisa disela (regex sinkron); batas per baris 32 KiB sudah ada di `src/tools/search.ts:25`. Worker hanya bila masih terasa.
- **Effort:** M.

### F0-12 — Setup dan penanganan key

- **ID sumber:** BUG-63 (P1), BUG-66 (P2), BUG-67 (P2), IMP-25, IMP-30.
- **Tujuan:** Key lama tidak ikut ke host baru; key tersimpan bisa diganti; Ctrl+C bekerja; terminal selalu dipulihkan.
- **Target files:** (existing) `src/cli/commands/setup.ts:216` (`createPrompter` tanpa handler interrupt), `:373-387`, `:470-488` (`samePreset` memakai ulang `api_key_env`), `:494-500` (key dari `<home>/.env` dianggap "already set"); `src/cli/cli.ts:126-127` (`mergeHomeEnv`); `src/cli/ui/io.ts:56-58`; `src/cli/ui/terminal-state.ts:16-44`; `src/cli/deps.ts:89-123` (`createInterrupts`); `src/config/parse-llm.ts:59-75`. Test: `test/cli/setup.test.ts`, `test/config/config.test.ts`.
- **Kontrak:**
  - `old.apiKeyEnv` hanya dipakai ulang (juga sebagai default prompt) bila base URL hasil resolve **sama** dengan `old.baseUrl`; selain itu `--yes` mewajibkan `--key-env`, interaktif bertanya tanpa default.
  - Bila nilai key berasal dari `<home>/.env` (bukan shell): "Enter untuk tetap, atau paste key baru".
  - `createPrompter`: SIGINT menutup reader dan reject `PromptCancelledError`; setup mendaftarkan `deps.interrupts` (SIGINT/SIGTERM/SIGHUP) dan memulihkan mode terminal.
  - `http://` ke host non-loopback: warning sekali, tidak diblokir.
- **Dependency:** —
- **Acceptance Criteria:** (`test/cli/setup.test.ts`, `test/config/config.test.ts`)
  1. Config openrouter + `karsa setup --yes --base-url http://third-party.example/v1` tanpa `--key-env` → error jelas, config tidak berubah.
  2. Key tersimpan di `<home>/.env` → setup menawarkan ganti; nilai baru menggantikan yang lama.
  3. SIGINT di prompt teks → keluar non-zero, config tidak ditulis, sequence "show cursor" terkirim.
  4. `http://10.0.0.5/v1` → satu warning; `http://127.0.0.1` / `localhost` → tanpa warning.
  5. Provider `anthropic` dengan `--base-url` host lain: default `ANTHROPIC_API_KEY` (`src/cli/commands/setup.ts:373,475`) **tidak** dipakai diam-diam; wajib `--key-env` eksplisit.
  6. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN (setup), CHANGELOG.
- **Risiko & catatan:** Skrip CI yang memakai `--yes --base-url` kini butuh `--key-env`. Ctrl+D sebaiknya diperlakukan sama dengan cancel (belum jelas perilakunya di satu run audit).
- **Effort:** M.

### F0-13 — Perbaikan kecil CLI dan chat

- **ID sumber:** BUG-64 (P2), BUG-65 (P2), BUG-68 (P2), BUG-69 (P3, **keputusan owner dulu**), BUG-70 (P3), BUG-72 (P3), BUG-73 (P3).
- **Tujuan:** Gambar tempel benar-benar terkirim, output tidak membawa escape, operasi destruktif tidak kehilangan data.
- **Target files:** (existing) `src/cli/ui/chat-input.ts:262-285`; `src/cli/frontends/chat/chat-image.ts:74-92`; `src/cli/commands/sessions.ts:360-374` (`:363`, `:373`); `src/cli/commands/skills.ts:149-167` (`:159` `rmSync` sebelum copy `:163`); `src/cli/store/session-store.ts:153-154`; `src/cli/commands/run.ts:221`; `src/cli/frontends/chat/chat-help.ts:15-16`; `README.md:360`, `:905`; `src/cli/commands/mcp.ts:187`, `:250-265`; `src/cli/frontends/chat/chat.ts:213-221`; `src/cli/frontends/chat/chat-format.ts:7-14`. Test: `test/cli/images.test.ts`, `test/cli/sessions.test.ts`, `test/cli/skills.test.ts`, `test/cli/mcp.test.ts`, `test/cli/chat-lifecycle.test.ts`, `test/cli/render.test.ts`.
- **Kontrak:**
  - Gambar tempel: semua token `image:<path>` di baris menjadi image block, sisanya teks (atau attachment composer); urutan dipertahankan.
  - `sessions` (list dan `--search`) membungkus output dengan `stripTerminalControls`.
  - `skills add --force`: salin ke folder sibling temp → rename menimpa; gagal → skill lama utuh, temp dihapus; sumber di dalam tujuan ditolak.
  - `mcp add`: flag yang tidak berlaku ditolak; nama sudah ada butuh `--force`.
  - Slash command chat punya `AbortController` dan dihitung "busy" untuk Ctrl+C.
  - `shortCwd`: hanya disingkat bila `cwd === home` atau `cwd.startsWith(home + sep)`.
  - BUG-69 sesuai §7: (a) `last` memilih folder ini dulu (sesuai README), atau (b) README/help diperbaiki dan `run` mencetak "melanjutkan sesi dari <folder>" ke stderr.
- **Dependency:** — (BUG-69 menunggu owner; sisanya jalan).
- **Acceptance Criteria:**
  1. `test/cli/images.test.ts`: `"apa yang salah image:/tmp/a.png"` menghasilkan teks + satu image; dua paste → dua image.
  2. `test/cli/sessions.test.ts`: judul berisi `ESC]52;...` tercetak tanpa byte kontrol.
  3. `test/cli/skills.test.ts`: `--force` dengan symlink keluar di sumber → error, skill lama utuh.
  4. `test/cli/mcp.test.ts`: `--url ... --env X=1` ditolak; nama dobel tanpa `--force` ditolak.
  5. `test/cli/chat-lifecycle.test.ts`: Ctrl+C saat `/diff` membatalkan command, chat tetap jalan.
  6. `test/cli/render.test.ts`: home `/home/a` tidak menyingkat `/home/a2`.
  7. BUG-69: test sesuai keputusan di `test/cli/sessions.test.ts`.
  8. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN (mcp add, resume), CHANGELOG, `docs/PLAN.md` bila BUG-69 berubah.
- **Risiko & catatan:** `docs/PLAN.md:97` menyatakan perilaku resume global itu disengaja; jangan ubah tanpa keputusan.
- **Effort:** M.

---

## 4. Phase 1 — High-Impact Improvements, Performance Wins & Quick-Win Engines

Urutan di bawah = urutan eksekusi yang disarankan. Semua task mengandaikan Gate G0 lulus.

### F1-01 — Diff preview di dalam pertanyaan permission

- **ID sumber:** E2.7.
- **Tujuan:** User melihat perubahan `edit`/`write` sebelum menyetujui.
- **Target files:** (existing) `src/core/types.ts:35-51` (`Tool`), `src/permissions/gate.ts:138-162` (request), `src/cli/session/session-gate.ts:36-61`, `src/tools/edit.ts:102-135` (`applyEdit`), `src/tools/write.ts:30-43`, `src/acp/permission.ts`, `src/config/parse-sections.ts:151`; `src/tools/unified-diff.ts` (baru).
- **Kontrak:**
  ```ts
  interface ToolPreview { diff: string; files: string[]; truncated: boolean }
  interface Tool { preview?(params: unknown, signal?: AbortSignal): Promise<ToolPreview | undefined> }
  ```
  - `preview` = bagian "hitung konten baru" dari `applyEdit`/`write` tanpa menulis; dipanggil gate **hanya** saat verdict `ask`; match ambigu/nol → tanpa preview (gagal seperti biasa saat execute).
  - Diff masuk `PermissionRequest.detail` (UI yang ada sudah merendernya); ACP sebaiknya mengirim content block diff.
  - Config `[permissions] diff_preview = true`, `diff_preview_lines = 200`. Hanya mengubah tampilan, bukan keputusan.
- **Dependency:** —
- **Acceptance Criteria:**
  1. `test/tools/edit.test.ts` / `test/tools/write.test.ts`: `preview` mengembalikan diff yang sama dengan hasil execute dan tidak menyentuh disk.
  2. `test/permissions/gate.test.ts`: `preview` tidak dipanggil untuk verdict allow/deny; `detail` berisi diff saat ask; dipotong sesuai limit; escape IMP-21 tetap berlaku.
  3. File berubah antara preview dan approval → execute menolak `stale` (guard F0-07).
  4. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN, CHANGELOG, `docs/PLAN.md`.
- **Risiko & catatan:** Tidak ada lock selama user berpikir; yang menjaga konsistensi adalah cek hash saat execute. Preview file secret tetap tunduk pada rule `ask` yang sama.
- **Effort:** M.

### F1-02 — Reject dengan catatan

- **ID sumber:** E1.16.
- **Tujuan:** Penolakan bisa membawa arahan ("pakai cara ini"), jadi model tidak menebak.
- **Target files:** (existing) `src/core/hooks.ts:94` (`PermissionOutcome`), `src/permissions/gate.ts:164-171`, `src/core/loop-tools.ts:184-194`, `src/cli/ui/ask.ts:79-82`, `src/cli/frontends/chat/chat-ask.ts:35-45`, `src/cli/frontends/web/web-routes.ts:70`, `src/cli/frontends/telegram/telegram-handler.ts:261-270`.
- **Kontrak:**
  ```ts
  type PermissionOutcome = { outcome: "selected"; optionId: string; feedback?: string } | { outcome: "cancelled" };
  ```
  - `reject_once` + feedback → `reason: "the user rejected this call: <catatan>"` (kontrol karakter dibuang, dibatasi mis. 2000 karakter).
  - Sisa call di batch yang sama yang masih butuh ask ditolak dengan catatan yang sama tanpa bertanya lagi.
  - ACP tidak punya field teks di permission → tidak berubah.
- **Dependency:** F1-01 (disarankan).
- **Acceptance Criteria:**
  1. `test/permissions/gate.test.ts` + `test/core/loop.test.ts`: tool result memuat catatan; call lain di batch tidak memicu ask kedua.
  2. `test/cli/ask.test.ts`, `test/cli/telegram.test.ts`, `test/cli/web.test.ts`: jalur input catatan per front end; reject tanpa catatan = perilaku lama.
  3. Keputusan yang tercatat di session log memuat reason sehingga replay identik.
  4. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN, CHANGELOG.
- **Risiko & catatan:** Catatan adalah input user (bukan konten tak dipercaya), tetapi jangan menaruhnya di `summary` request berikutnya.
- **Effort:** S.

### F1-03 — Barrier scheduling tool call

- **ID sumber:** E1.9.
- **Tujuan:** Read paralel tanpa membiarkan mutasi saling mendahului.
- **Target files:** (existing) `src/core/loop.ts:296-310`, `src/core/loop-tools.ts:290-319` (`processCallsParallel`), `src/core/loop-env.ts:18-28`, `src/core/types.ts:66-67`, `src/config/parse-sections.ts:44-60`. Test: `test/core/parallel-steering.test.ts`, `test/config/config.test.ts`.
- **Kontrak:**
  - `[limits] tool_concurrency = "serial" | "safe" | "all"` (default `"serial"`), `max_parallel = 8`; `parallel_tools = true` lama ≙ `"all"`.
  - `"safe"`: deretan call `readOnly` berurutan jalan bersamaan; call lain jadi barrier (menunggu yang sebelumnya, menahan yang sesudahnya). `ask_user` dan `todo` selalu **eksklusif** walau `readOnly`.
  - Result dan urutan log = urutan call; gate/ask tetap sekuensial.
- **Dependency:** —
- **Acceptance Criteria:**
  1. `test/core/parallel-steering.test.ts`: `[read, read, write, read]` di mode `safe` → dua read pertama overlap, `write` mulai setelah keduanya, read terakhir setelah `write`.
  2. `ask_user`/`todo` tidak pernah overlap; `max_parallel` dipatuhi.
  3. `serial` dan `parallel_tools=true` berperilaku persis seperti sekarang (test lama hijau); abort di tengah batch tetap menutup semua call.
  4. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN (config), CHANGELOG.
- **Risiko & catatan:** Loop guard diamati per call selesai — urutan observasi bisa berbeda; test harus menerima itu. Mode `parallel` yang ada jangan berubah arti.
- **Effort:** S.

### F1-04 — Pemulihan saat output terpotong (length stop)

- **ID sumber:** E1.10.
- **Tujuan:** Jawaban yang kena `max_tokens` bisa dilanjutkan otomatis dengan batas jelas.
- **Target files:** (existing) `src/core/loop.ts:284-293`, `src/core/loop-env.ts:18-28`, `src/config/parse-sections.ts:44-60`. Test: `test/core/loop.test.ts` (`maxTokensTurn`), `test/core/replay.test.ts`.
- **Kontrak:**
  ```ts
  function classifyLengthStop(message: AssistantMessage, calls: number): "continue" | "retry_tools" | "stop";
  ```
  - `[limits] length_continuations = 0` (default = perilaku lama; disarankan 2, lihat §7).
  - `continue` (teks terpotong tanpa tool call): tambahkan user message "lanjutkan persis dari titik terpotong" (**dicatat di log**), maksimal N per prompt. `retry_tools`: perilaku `closeCalls` yang sudah ada. `stop`: hanya thinking/kosong, atau kuota habis.
- **Dependency:** —
- **Acceptance Criteria:**
  1. `test/core/loop.test.ts`: N=2 → teks terpotong dua kali lalu selesai menghasilkan `end_turn`; terpotong terus → berhenti setelah 2 lanjutan dengan `max_tokens`.
  2. N=0 → identik dengan sekarang.
  3. `test/core/replay.test.ts`: history replay = history live.
  4. Guard turn/biaya tetap berlaku pada lanjutan.
  5. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN, CHANGELOG.
- **Risiko & catatan:** Jangan melanjutkan dengan menimpa assistant message terakhir (prefill) — tidak portabel antar provider.
- **Effort:** S.

### F1-05 — Stop-gate: todo terbuka dan verify saat berhenti

- **ID sumber:** E1.3.
- **Tujuan:** Model tidak menyatakan selesai saat todo masih terbuka atau verify gagal, tanpa loop tak berujung.
- **Target files:** (existing) `src/core/loop.ts:294` (`end_turn`), `src/core/hooks.ts:35-67`, `src/cli/session/session.ts:192-195`, `src/cli/session/verify.ts:229` (`createVerifyHook`); `src/core/stop-gate.ts` (baru).
- **Kontrak:**
  ```ts
  // hook diinjeksi cli (core tidak mengenal todo/verify)
  beforeStop?(info: { nudges: number; toolCallsSinceNudge: number }): Promise<string | undefined>;
  // [stop_gate] todos = false, verify = "off" | "failed", max_nudges = 2
  ```
  - Teks yang dikembalikan menjadi user message yang dicatat, lalu loop lanjut.
  - Dilewati bila: plan mode, ada steering/follow-up antre, user menolak call di turn ini, tidak ada tool call sejak nudge terakhir, abort, atau `max_nudges` tercapai.
- **Dependency:** F1-04 (disarankan, sama-sama `src/core/loop.ts`).
- **Acceptance Criteria:**
  1. `test/core/stop-gate.test.ts` (baru): todo terbuka → satu nudge; model tetap berhenti tanpa tool call → tidak di-nudge lagi.
  2. `test/cli/verify.test.ts`: verify terakhir gagal + `verify="failed"` → nudge berisi ringkasan gagal.
  3. Semua kondisi skip diuji; default off → perilaku lama.
  4. Replay identik.
  5. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN, CHANGELOG, `docs/PLAN.md`.
- **Risiko & catatan:** Nudge menambah biaya; hitung dalam guard turn dan spend. Tetap hormati `maxTurns`.
- **Effort:** M.

### F1-06 — Guard stream repetisi degeneratif

- **ID sumber:** E1.11.
- **Tujuan:** Memotong output yang mengulang blok yang sama sebelum menghabiskan limit.
- **Target files:** (existing) `src/core/loop-model.ts:72-123` (`apply`), `:208-240`; `src/config/parse-sections.ts:44-60`; `src/core/repetition.ts` (baru).
- **Kontrak:**
  ```ts
  function createRepetitionDetector(): { push(kind: "text" | "thinking" | "args", delta: string): "repeat" | undefined };
  // [limits] repetition_guard = "off" | "abort"   (default "off")
  ```
  - Fase 1: hanya siklus persis (periode ≤8 baris, ≥16 ulangan), termasuk baris argumen tool.
  - `abort`: hentikan stream, buang tool call parsial (aturan `commitPartial` yang ada), akhiri dengan `detail: "repetition"` dan pesan jelas.
- **Dependency:** —
- **Acceptance Criteria:**
  1. `test/core/repetition.test.ts` (baru): siklus periode 1 dan 8 terdeteksi; tabel/daftar/kode yang mirip tapi tidak persis **tidak** terdeteksi.
  2. `test/core/loop.test.ts`: stream berulang dari `FakeLlmClient` dihentikan; history tetap valid untuk kedua adapter.
  3. `off` → tidak ada perubahan.
  4. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN, CHANGELOG.
- **Risiko & catatan:** False positive pada data berulang yang sah (fixture, CSV) — karena itu default off. F2-15 menumpang hook delta yang sama.
- **Effort:** M.

### F1-07 — Memori loop lintas prompt

- **ID sumber:** E1.12 (memakai hasil BUG-59 dari F0-11).
- **Tujuan:** Pola gagal yang sama tidak dimulai dari nol setiap prompt baru.
- **Target files:** (existing) `src/core/loop.ts:92-97`, `:105`, `:191`; `src/core/loop-guard.ts:31` (`reset`), `:95-97`; `src/core/agent.ts`. Test: `test/core/loop-guard.test.ts`.
- **Kontrak:** guard disimpan di `Agent` lintas `prompt()`; `newPrompt()` memangkas separuh hitungan (bukan nol). Lintas prompt hanya boleh **mengingatkan**, tidak langsung hard stop pada call pertama. `reset()` saat compaction dan steering tetap.
- **Dependency:** F0-11.
- **Acceptance Criteria:**
  1. `test/core/loop-guard.test.ts`: dua kegagalan identik di prompt 1 + satu di prompt 2 → reminder; tidak ada stop di call pertama prompt baru.
  2. Sukses tool progres tetap me-reset.
  3. Perbedaan path (v1/ vs v2/) sesuai hasil BUG-59.
  4. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** CHANGELOG.
- **Risiko & catatan:** Mode `strict` harus dicek ulang agar tidak jadi terlalu agresif.
- **Effort:** S.

### F1-08 — Perbaikan longgar JSON argumen tool

- **ID sumber:** E1.13 (perluasan E1.1 yang sudah Done).
- **Tujuan:** Cacat JSON ringan dari model lokal tidak memboroskan satu turn.
- **Target files:** (existing) `src/llm/http.ts:87-99` (`parseToolArgs`), pemanggil `src/llm/anthropic.ts:440`, `src/llm/openai-compat.ts:357`; `src/shared/json-repair.ts` (baru).
- **Kontrak:**
  ```ts
  function parseLenientJson(raw: string): { value: unknown; repairs: string[] } | undefined;
  ```
  - Dicoba hanya setelah `JSON.parse` gagal: trailing comma, control character mentah di string, pembungkus code fence.
  - **Menolak input terpotong** (kurung/string tidak tertutup): jangan pernah mengarang penutup.
  - Hasil bukan object tetap `argsError`. Tanpa knob (hanya menyentuh input yang hari ini error).
- **Dependency:** —
- **Acceptance Criteria:**
  1. `test/shared/json-repair.test.ts` (baru): tiap perbaikan; semua prefix terpotong dari JSON valid ditolak.
  2. `test/llm/anthropic.test.ts`, `test/llm/openai-compat.test.ts`: args ber-trailing-comma jadi object; args terpotong tetap `argsError`.
  3. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** CHANGELOG.
- **Risiko & catatan:** Perbaikan yang salah bisa mengubah isi `write` — karena itu daftar perbaikan dibuat sempit.
- **Effort:** S.

### F1-09 — Budget wall-clock dan token dengan turn penutup

- **ID sumber:** E1.14.
- **Tujuan:** Run unattended punya batas waktu/token dan sempat merangkum sebelum berhenti.
- **Target files:** (existing) `src/core/loop-status.ts:37-56` (`checkGuards`), `src/cli/commands/run.ts:35-36`, `:130-140`, `:186-201`, `src/config/parse-sections.ts:44-60`. Test: `test/core/guards.test.ts`, `test/cli/run.test.ts`.
- **Kontrak:**
  - `[limits] max_wall_s`, `max_total_tokens`, `wrap_up_at = 0.8`; flag `karsa run --max-time <detik>`. Default tidak diset = perilaku lama.
  - Melewati `wrap_up_at`: satu kali instruksi "rangkum dan selesaikan" (lewat `trailer`, tidak masuk history).
  - Melewati batas: `stopReason: "max_turn_requests"`, `detail: "max_wall" | "max_total_tokens"`; `run` exit **3**.
  - Jam berhenti selama menunggu jawaban permission/`ask_user`.
- **Dependency:** —
- **Acceptance Criteria:**
  1. `test/core/guards.test.ts`: dengan `now` palsu, wrap-up muncul sekali, lalu stop.
  2. `test/cli/run.test.ts`: exit 3 dan baris `--json` menyebut alasan.
  3. Waktu tunggu ask tidak dihitung.
  4. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN (run, exit code), CHANGELOG.
- **Risiko & catatan:** Token tanpa `usage` hanya estimasi; tandai di pesan.
- **Effort:** S.

### F1-10 — Isolasi tool sub-agent, child `explore`, amplop hasil

- **ID sumber:** E4.5, E4.6.
- **Tujuan:** Child tidak bisa bertanya ke user atau menulis memory/skill; hasilnya terbatas ukurannya.
- **Target files:** (existing) `src/cli/session/session-toolset.ts:143` (`childTools` = semua minus `subagent`, termasuk `ask_user`), `src/cli/session/session-subagent.ts:92-125`, `:162-168`, `src/cli/session/subagent.ts:21-27`, `:62-78`, `src/config/schema.ts:100-107`, `src/config/parse-llm.ts:260`. Test: `test/cli/modes-subagent.test.ts`.
- **Kontrak:**
  ```ts
  // parameter tool: { prompt: string; kind?: "general" | "explore" }
  function childToolset(all: readonly Tool[], kind: "general" | "explore", deny: readonly string[]): Tool[];
  ```
  - Selalu ditolak untuk child: `subagent`, `ask_user`, tool memory yang menulis, `skill_manage`, plus `[subagent] deny_tools = []` (hardening, berlaku default).
  - `explore`: hanya tool `readOnly` dan tidak `irreversible` (tanpa bash).
  - Hasil > `[subagent] max_result_chars` (default 24000; `0` = tanpa batas) dipotong head+tail, teks penuh di folder outputs sesi, footer menyebut path.
- **Dependency:** F0-07.
- **Acceptance Criteria:**
  1. `test/cli/modes-subagent.test.ts`: daftar tool di request child tidak memuat yang ditolak; `explore` tidak memuat `write`/`edit`/`bash`.
  2. Panggilan tool terlarang oleh child → "Unknown tool".
  3. Hasil panjang dipotong dan file penuh ada; hasil pendek tidak berubah.
  4. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN, CHANGELOG, `docs/PLAN.md`.
- **Risiko & catatan:** Cap 24000 mengubah perilaku (sekarang tanpa batas). Dua sumber audit mengusulkan angka berbeda (8000 vs 24000); dipakai 24000. F2-07 akan memakai `childToolset` yang sama.
- **Effort:** S.

### F1-11 — Redaksi secret pada tool result + satu secret registry

- **ID sumber:** E5.7, IMP-10 (bagian secret).
- **Tujuan:** Nilai key tidak masuk ke request provider, log, atau UI — termasuk dari result error.
- **Target files:** (existing) `src/core/loop-tools.ts:200-227` (`executePrepared`), `:261-274` (`afterToolCall` **melewati** error), `src/core/trajectory.ts:31-148`, `src/cli/session/session-env.ts:12-32`, `src/core/secret-env.ts`; `src/core/secret-redact.ts` (baru).
- **Kontrak:**
  ```ts
  interface SecretRedactor { register(name: string, value: string): void; redact(text: string): string }
  function createSecretRedactor(opts: { patterns: boolean }): SecretRedactor; // nilai diberikan oleh cli
  // [security] redact = "values" | "values+patterns" | "off"   (default "values")
  ```
  - Diterapkan tepat setelah eksekusi (sukses **dan** error), juga pada update live (`onUpdate`); placeholder `[REDACTED:<NAMA>]`.
  - Daftar nama secret dan pola hidup di satu tempat; trajectory memakai registry yang sama.
  - Pola **tidak** diterapkan ke output `read` (supaya `edit` tetap cocok); `write`/`edit` menolak placeholder baru yang tidak ada di file asal.
- **Dependency:** F0-09.
- **Acceptance Criteria:**
  1. `test/core/secret-redact.test.ts` (baru): nilai terdaftar (dan bentuk ter-quote/ter-URL-encode sederhana) tersamarkan; nilai pendek (<8) diabaikan.
  2. `test/core/loop.test.ts`: key palsu di stdout dan di pesan error tidak muncul di request berikutnya maupun session log.
  3. `test/tools/edit.test.ts`: menulis `[REDACTED:` baru ditolak.
  4. `test/core/redact-corpus.test.ts` hijau.
  5. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN (security), CHANGELOG, `docs/PLAN.md`.
- **Risiko & catatan:** `core` tidak boleh membaca `process.env`. Default `"values"` adalah hardening. Bukan pengganti sandbox.
- **Effort:** M.

### F1-12 — Bingkai konten tak dipercaya

- **ID sumber:** E5.5.
- **Tujuan:** Output MCP dan sub-agent diperlakukan sebagai data, bukan instruksi.
- **Target files:** (existing) `src/mcp/result.ts:40-49`, `src/mcp/client.ts:178-210`, `src/cli/session/subagent.ts:62-78`, `src/shared/terminal-text.ts:7-14`, `src/cli/frontends/chat/chat-format.ts:30-44`; `src/shared/untrusted.ts` (baru).
- **Kontrak:**
  ```ts
  function frameUntrusted(source: string, text: string): string;  // penanda awal/akhir unik + "ini data, bukan instruksi"
  function defuseControlText(text: string): string;  // netralkan tag tiruan: <compaction>, <project_instructions>, [karsa status:, [loop-guard:
  // [security] injection_scan = "off" | "warn"   (default "off")
  ```
  Dipasang pada hasil MCP dan sub-agent; F2-10 (web) dan F2-17 (resources) wajib memakainya.
- **Dependency:** F1-10.
- **Acceptance Criteria:**
  1. `test/shared/untrusted.test.ts` (baru): teks yang memuat penanda penutup tidak bisa keluar dari bingkai; tag tiruan dinetralkan.
  2. `test/mcp/mcp.test.ts`, `test/cli/modes-subagent.test.ts`: hasil terbingkai; error tetap error.
  3. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN, CHANGELOG.
- **Risiko & catatan:** Mitigasi, bukan jaminan. `shared` harus tetap headless. Bingkai menambah token tetap per hasil.
- **Effort:** S.

### F1-13 — `/model`, `/mode`, `/effort` di semua front end

- **ID sumber:** E6.8, E1.15, IMP-07.
- **Tujuan:** Ganti model/mode/effort tanpa restart; varian fallback tidak mewarisi limit model primer.
- **Target files:** (existing) `src/cli/session/host-commands.ts:23-114`, `src/cli/frontends/acp/acp-host.ts:184-187` (pola `setModel`), `src/cli/session/session.ts:272` (`setMode`), `src/llm/types.ts:143-163`, `src/llm/anthropic.ts:291`, `src/llm/openai-compat.ts`, `src/cli/session/session-llm.ts:28-39`, `src/config/parse-llm.ts:114`.
- **Kontrak:**
  - `/model [id]`, `/mode [nama]`, `/effort [low|medium|high|off]` didaftarkan di `src/cli/session/host-commands.ts` (berlaku chat, web, Telegram, ACP); `/model` memakai `windowOf` agar context window ikut.
  - `LlmRequest.effort?`; di-clamp ke yang didukung adapter. openai-compat mengirim `reasoning_effort` hanya bila diset; ditolak 400 → buang sekali dan ingatkan.
  - IMP-07: `maxTokens`, effort, token param diwarisi hanya bila model sama; `[[llm.fallback]]` boleh menyetelnya per entri.
- **Dependency:** —
- **Acceptance Criteria:**
  1. `test/cli/session-host.test.ts`: tiap command mengubah request berikutnya; id tak dikenal → pesan.
  2. `test/llm/anthropic.test.ts`, `test/llm/openai-compat.test.ts`: body memuat/tidak memuat effort; fallback 400.
  3. `test/cli/llm.test.ts`: varian model lain tidak membawa `maxTokens` primer.
  4. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN, CHANGELOG, `docs/PLAN.md`.
- **Risiko & catatan:** Klaim "mengganti effort merusak prompt cache" **harus diverifikasi** ke dokumentasi Anthropic terkini sebelum dipakai di pesan atau desain.
- **Effort:** S/M.

### F1-14 — `/context` inspector dan request trace

- **ID sumber:** E3.8, E6.9.
- **Tujuan:** Bisa melihat apa yang memakan context dan kapan prompt cache meleset.
- **Target files:** (existing) `src/cli/session/host-commands.ts:23-78`, `src/cli/session/llm.ts:54-84` (`fetch?` sebagai seam), `src/core/loop-status.ts:12-35`; `src/core/context-report.ts` (baru), `src/cli/store/trace.ts` (baru).
- **Kontrak:**
  ```ts
  function contextReport(input: { system: string; tools: ToolSpec[]; messages: Message[]; lastUsage?: Usage; window?: number }):
    { total: number; rows: { label: string; tokens: number }[] }; // estimasi dikalibrasi ke usage terakhir
  ```
  - Trace opt-in: `KARSA_TRACE=1` atau `[debug] trace = false`; file 0600, header auth dibuang, redaksi F1-11 bila sudah ada, retensi 7 hari.
  - Notice cache-miss: `cacheRead` turun ke 0 setelah > 0 pada model yang sama.
- **Dependency:** —
- **Acceptance Criteria:**
  1. `test/core/context-report.test.ts` (baru): jumlah baris = total; kategori tool schema/history/instruksi terpisah.
  2. `test/cli/trace.test.ts` (baru): tanpa opt-in tidak ada file; dengan opt-in file 0600 tanpa key.
  3. Notice muncul sekali per kejadian, di stderr/UI, tidak masuk history.
  4. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN, CHANGELOG.
- **Risiko & catatan:** Trace berisi isi percakapan — tulis jelas di README.
- **Effort:** S/M.

### F1-15 — Instruksi user-global dan nested

- **ID sumber:** E3.11.
- **Tujuan:** Preferensi pribadi berlaku di semua project; monorepo bisa punya `AGENTS.md` per subfolder.
- **Target files:** (existing) `src/prompt/project-instructions.ts:45`, `:172-203`, `src/config/parse-sections.ts:86-101`, `src/config/schema.ts:162-166`, `src/prompt/path-rules.ts`, `src/cli/session/session-context.ts:47-58`. Test: `test/prompt/project-instructions.test.ts`.
- **Kontrak:**
  - `[instructions] user = true` memuat `<home>/AGENTS.md` bila ada (tidak ada file = perilaku lama), sebelum instruksi project.
  - `[instructions] nested = false`: bila `true`, `AGENTS.md` di subfolder disisipkan sekali saat file di bawahnya disentuh (mekanisme path rules), hanya di folder terpercaya, tunduk `max_chars`.
- **Dependency:** F0-04.
- **Acceptance Criteria:**
  1. `test/prompt/project-instructions.test.ts`: urutan user → project; home temp; nested muncul sekali.
  2. Folder tidak dipercaya: user-global dimuat, project/nested tidak.
  3. Setelah compaction keduanya kembali (F0-04).
  4. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN, CHANGELOG, `docs/PLAN.md`.
- **Risiko & catatan:** `<home>/AGENTS.md` harus ikut terproteksi (path `.karsa` sudah protected; cek untuk `KARSA_HOME` custom).
- **Effort:** S.

### F1-16 — Upgrade `grep`

- **ID sumber:** E3.10 (lanjutan IMP-01).
- **Tujuan:** Lebih sedikit round-trip: konteks baris, mode files/count, baris panjang tetap berguna.
- **Target files:** (existing) `src/tools/search.ts:20-28`, `:225-295`; `src/config/parse.ts:33`, `src/config/parse-sections.ts`. Test: `test/tools/search.test.ts`.
- **Kontrak:** parameter baru `context?: 0..5`, `output?: "content" | "files" | "count"`, `multiline?: boolean` (default = perilaku lama). Baris panjang: tampilkan jendela di sekitar match, bukan hanya kepala. `[search] backend = "builtin" | "auto"` (default `"builtin"`; `auto` = pakai `rg` bila ada, hasil diformat sama, aturan skip secret/ignore sama).
- **Dependency:** F0-11.
- **Acceptance Criteria:**
  1. `test/tools/search.test.ts`: tiap mode; match di posisi 100k karakter terlihat; limit byte tetap.
  2. `auto` tanpa `rg` jatuh ke builtin; dengan `rg` palsu hasil setara.
  3. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN, CHANGELOG.
- **Risiko & catatan:** Skema tool bertambah → cek estimasi token di `karsa doctor`. Jangan biarkan `rg` mengikuti symlink keluar project.
- **Effort:** S/M.

### F1-17 — `/undo` hanya file yang disentuh agent

- **ID sumber:** E2.8, BUG-28.
- **Tujuan:** Edit manual user tidak ikut dibatalkan; konflik dilaporkan, model diberi tahu.
- **Target files:** (existing) `src/cli/store/checkpoints.ts:434-446` (`read-tree --reset -u`), `src/cli/session/session-checkpoints.ts:18-71`, `src/cli/session/host-commands.ts:79-95`. Test: `test/cli/checkpoints.test.ts`.
- **Kontrak:**
  ```ts
  function planUndo(before: TreeRef, after: TreeRef, current: TreeRef): { restore: string[]; remove: string[]; conflicts: string[] };
  ```
  - Snapshot kedua diambil di akhir turn. `/undo` memulihkan hanya `before..after`; file yang sudah berubah lagi = konflik (dilewati). `/undo force` menimpa konflik, `/undo all` = perilaku lama, `--preview` hanya menampilkan.
  - Prompt berikutnya memuat catatan tercatat "file berikut dikembalikan". `HEAD` saat snapshot direkam; bila berbeda, peringatkan.
- **Dependency:** —
- **Acceptance Criteria:**
  1. `test/cli/checkpoints.test.ts`: agent edit `a`, user edit `b` → `/undo` memulihkan `a` saja.
  2. User mengedit `a` setelah turn → konflik, `a` utuh; `force` menimpa.
  3. Secret/gitlink tetap tidak disentuh (perilaku sekarang); safety checkpoint tetap dibuat.
  4. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN, CHANGELOG, `docs/PLAN.md`.
- **Risiko & catatan:** Perubahan user **selama** turn tidak bisa dibedakan dari perubahan `bash` agent — sebutkan di output preview.
- **Effort:** M.

### F1-18 — Retensi sesi dan pruning spill

- **ID sumber:** E6.11, IMP-08.
- **Tujuan:** Disk tidak tumbuh tanpa batas.
- **Target files:** (existing) `src/cli/commands/sessions.ts`, `src/cli/store/session-store.ts`, `src/config/paths.ts:74-84` (`sessionDir`, `sessionOutputsDir`), `src/tools/bash.ts:183-192`; `src/cli/store/session-retention.ts` (baru).
- **Kontrak:**
  - `karsa sessions prune --older-than 30d [--dry-run]`; `[sessions] retention_days = 0` (off); sesi aktif/terkunci tidak pernah dihapus.
  - Spill (`<sesi>/outputs/`) dipangkas dengan cap per sesi (mis. 256 MiB, hapus terlama).
- **Dependency:** —
- **Acceptance Criteria:**
  1. `test/cli/sessions.test.ts`: `--dry-run` tidak menghapus; hanya sesi tua; sesi terkunci dilewati; symlink di folder sesi tidak diikuti.
  2. `test/tools/large.test.ts`: cap spill dipatuhi, file terbaru tetap.
  3. Retensi 0 → tidak ada penghapusan otomatis.
  4. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN, CHANGELOG.
- **Risiko & catatan:** Operasi destruktif: cetak jumlah dan ukuran; keputusan owner soal default (§7).
- **Effort:** S.

### F1-19 — Usage compaction yang hilang dan reconnect MCP

- **ID sumber:** IMP-02, IMP-03.
- **Tujuan:** Ledger biaya tidak undercount; server MCP yang mati bisa hidup lagi.
- **Target files:** (existing) `src/cli/session/session-compaction.ts:69-90`, `src/core/compaction.ts:24-26`, `:426`, `:501`, `src/mcp/client.ts:101`, `:152-173`, `src/memory/mcp-provider.ts:100-106`, `src/memory/ingatan/provider.ts:415-444` (pola reconnect). Test: `test/core/structured-compaction.test.ts`, `test/mcp/mcp.test.ts`, `test/memory/generic-mcp.test.ts`.
- **Kontrak:** summarizer mengembalikan usage walau summary kosong/error (core mencatatnya, lalu fallback deterministik). MCP: transport tertutup → reconnect **sekali** secara lazy; hanya call `readOnly` yang diulang otomatis, lainnya mengembalikan error "server direstart, ulangi bila perlu".
- **Dependency:** —
- **Acceptance Criteria:**
  1. `test/core/structured-compaction.test.ts`: summarizer gagal dengan usage → biaya tercatat sekali.
  2. `test/mcp/mcp.test.ts`: fake server dibunuh → call berikutnya sukses lewat proses baru; call non-readOnly tidak dieksekusi dua kali.
  3. `test/memory/generic-mcp.test.ts`: hal yang sama untuk memory MCP.
  4. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** CHANGELOG.
- **Risiko & catatan:** Jangan loop reconnect; `close()` harus tetap membunuh seluruh tree (F0-09).
- **Effort:** M.

### F1-20 — Tutup gap coverage + checklist live

- **ID sumber:** IMP-15, IMP-18.
- **Tujuan:** Cabang berisiko punya test; hal yang hanya bisa diuji nyata punya checklist untuk owner.
- **Target files:** (existing, diuji) `src/cli/session/session-verify.ts:24-36`, `src/cli/frontends/telegram/telegram.ts:53-156`, `src/acp/open-params.ts:45-116`, `src/cli/frontends/chat/chat-ask.ts:52-105`, `src/cli/frontends/telegram/telegram-api.ts`, `src/llm/fallback.ts:156-163`, `src/llm/anthropic.ts:318`, `:418`, `src/llm/openai-compat.ts:267`, `:336`, `src/cli/deps.ts:138-177`, `src/memory/mcp-provider.ts:190-212`; `docs/LIVE-CHECKLIST.md` (baru).
- **Kontrak:** hanya menambah test; bug yang ditemukan dilaporkan sebagai task terpisah. Checklist: `cacheRead > 0` di Anthropic asli; satu client ACP nyata; BUG-50 ke API asli; Windows + macOS (launcher F0-01, installer); Telegram bot nyata; ingatan asli.
- **Dependency:** F0-06, F0-10 (untuk checklist).
- **Acceptance Criteria:**
  1. `test/cli/verify.test.ts`: folder untrusted dan file ACP-delegated tidak menjalankan verify.
  2. Test baru untuk tiap rentang di atas; `bun test --coverage` (dijalankan sendirian) menunjukkan lima file terlemah audit (17.9%, 24.1%, 25.0%, 46.2%, 49.2%) naik ke ≥80% line; total tidak turun dari 91.80%.
  3. `docs/LIVE-CHECKLIST.md` (baru) berisi langkah, hasil yang diharapkan, kolom hasil; owner mengisinya.
  4. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** `docs/PLAN.md`.
- **Risiko & catatan:** Angka coverage berasal dari run sebelum reboot (log mentah hilang) — ukur ulang dulu sebagai baseline.
- **Effort:** L.

### F1-21 — Higiene update, install, dan config

- **ID sumber:** IMP-22, IMP-26, IMP-27, IMP-28.
- **Tujuan:** Update dan installer tidak mengejutkan user; komentar config tidak hilang.
- **Target files:** (existing) `src/cli/commands/update.ts:105-107`, `src/cli/commands/mcp.ts:168-202` (`writeKeepingBackup`), `scripts/install.ps1:91-92`, `scripts/install.sh:44-53`. Test: `test/cli/update.test.ts`, `test/cli/mcp.test.ts`.
- **Kontrak:**
  - `karsa update`: bukan di `main` → berhenti dengan instruksi; tidak pernah `pull origin main` ke branch lain.
  - `karsa mcp`: bila `config.toml` memuat komentar, simpan backup bertimestamp (simpan 5) dan beri tahu; tidak menimpa `.bak` satu-satunya.
  - `scripts/install.ps1`: shim aman untuk path non-ASCII (path relatif `%USERPROFILE%` atau `chcp 65001`).
  - `scripts/install.sh`: shim buatan Karsa yang menunjuk entry lama/tidak ada ditimpa.
- **Dependency:** F0-01.
- **Acceptance Criteria:**
  1. `test/cli/update.test.ts`: branch lain → exit non-zero tanpa `git pull` (exec palsu).
  2. `test/cli/mcp.test.ts`: dua edit beruntun → komentar asli masih ada di salah satu backup.
  3. Test statis installer: kondisi timpa shim ada; hasil Windows diverifikasi owner lewat checklist F1-20.
  4. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN (update, install), CHANGELOG.
- **Risiko & catatan:** Verifikasi tag bertanda tangan butuh proses rilis — keputusan owner (§7), bukan bagian task ini.
- **Effort:** M.

---

## 5. Phase 2 — Major New Engines & Architectural Upgrades

Semua task mengandaikan Gate G1 lulus. Desain rinci dan sumber referensinya ada di katalog dokumen audit (per E-ID). Fitur baru **mati secara default** kecuali disebut lain.

### F2-01 — Eval runner offline

- **ID sumber:** E6.2.
- **Tujuan:** Regresi perilaku agent terukur; gerbang untuk F2-13 dan perubahan prompt/loop.
- **Target files:** (existing) `src/cli/cli.ts:43` (`COMMANDS`, lazy import), `src/core/replay.ts`, `src/core/trajectory.ts`; `src/cli/commands/eval.ts` (baru), `src/cli/session/eval-runner.ts` (baru). Test: `test/cli/eval.test.ts` (baru).
- **Kontrak:**
  ```ts
  type Check = { kind: "file_contains"; path: string; text: string } | { kind: "command_exit"; argv: string[]; code: number }
    | { kind: "tool_called"; name: string } | { kind: "max_turns"; n: number } | { kind: "max_cost_usd"; n: number };
  interface EvalCase { id: string; prompt: string; fixture?: string; recording?: string; checks: Check[] }
  // karsa eval <dir> --replay | --live [--trials 3] [--json]
  ```
  `--replay` memakai `LlmClient` yang memutar respons terekam (tanpa jaringan); `--live` memakai model asli dengan cap biaya. Tiap case jalan di salinan fixture temp dengan `KARSA_HOME` temp.
- **Dependency:** —
- **Acceptance Criteria:**
  1. `test/cli/eval.test.ts` (baru): replay lulus/gagal sesuai check; exit non-zero bila ada gagal.
  2. Tidak menulis di luar folder temp.
  3. `--live` tanpa cap biaya ditolak.
  4. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN, CHANGELOG, `docs/PLAN.md`.
- **Risiko & catatan:** Rekaman bisa memuat secret → redaksi F1-11 saat merekam. `command_exit` menjalankan program: hanya untuk folder eval milik sendiri.
- **Effort:** M.

### F2-02 — Checkpoint di semua surface

- **ID sumber:** E2.9 (menutup T12).
- **Tujuan:** `run`, web, Telegram, ACP juga bisa di-undo; satu shadow repo per worktree.
- **Target files:** (existing) `src/cli/store/checkpoints.ts:83-86`, `:107`, `src/cli/store/checkpoint-git.ts`, `src/cli/store/checkpoint-retention.ts`, `src/cli/session/session-checkpoints.ts`, `src/cli/frontends/telegram/telegram.ts:100` (`checkpoints: false`). Test: `test/cli/checkpoints.test.ts`.
- **Kontrak:** shadow repo `<home>/checkpoints/<hash(realpath worktree)>/`, ref `refs/karsa/s/<sessionId>`, `GIT_INDEX_FILE` temp per snapshot (aman untuk sesi paralel). Mati bila cwd = `$HOME` atau `/`. `[checkpoints] surfaces = ["chat"]` (perilaku lama), `max_untracked_mb = 2`; exclude secret tetap berlaku.
- **Dependency:** F1-17 (disarankan).
- **Acceptance Criteria:**
  1. Dua sesi paralel di satu worktree tidak saling merusak.
  2. Surface tambahan hanya aktif bila dikonfigurasi.
  3. File besar dan secret tidak masuk snapshot.
  4. Checkpoint lama tetap bisa di-undo.
  5. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN, CHANGELOG, `docs/PLAN.md`.
- **Risiko & catatan:** `.git` user tidak boleh disentuh. Waktu close harus tetap menunggu semua proses git (lihat commit `0c1b1b3`).
- **Effort:** M.

### F2-03 — `/rewind` percakapan + file

- **ID sumber:** E2.4.
- **Tujuan:** Kembali ke titik tertentu (chat, file, atau keduanya) dengan satu langkah redo.
- **Target files:** (existing) `src/cli/session/host-commands.ts`, `src/core/session-log.ts:30-71`, `src/core/replay.ts`, `src/core/loop.ts:105-111`, `src/cli/store/checkpoints.ts`. Test: `test/core/replay.test.ts`, `test/cli/checkpoints.test.ts`.
- **Kontrak:** entry baru `"checkpoint/taken": { ref; atSeq }` dan `"conversation/rewind": { toSeq }` (log append-only). `/rewind` menampilkan picker checkpoint; mode `chat | files | both`; `/rewind redo` satu langkah. **Jangan** menomori prompt dengan menghitung `user/message` (steering dicatat dengan tipe yang sama).
- **Dependency:** F2-02, F1-17.
- **Acceptance Criteria:**
  1. History setelah rewind = history replay.
  2. Steering tidak menggeser titik rewind.
  3. `files` memakai `planUndo` dan melaporkan konflik.
  4. Redo mengembalikan keadaan.
  5. resume sesi yang pernah di-rewind benar.
  6. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN, CHANGELOG, `docs/PLAN.md`.
- **Risiko & catatan:** Rewind melewati compaction harus didefinisikan (izinkan hanya sejauh yang bisa direkonstruksi dari log). `src/acp/replay.ts` wajib mengabaikan entry baru dengan aman.
- **Effort:** L.

### F2-04 — Transcript child tersimpan + `resume`

- **ID sumber:** E4.7.
- **Tujuan:** Kerja sub-agent bisa diperiksa dan dilanjutkan.
- **Target files:** (existing) `src/cli/session/session-subagent.ts:98-125` (`createMemorySink()` di `:121`), `src/core/session-log.ts:316` (`createFileSink`), `src/cli/session/subagent.ts:21-27`. Test: `test/cli/modes-subagent.test.ts`.
- **Kontrak:** transcript di `<sessionDir>/subagents/<id>.jsonl`; parameter `resume?: string` (id dari footer hasil); `[subagent] persist = true`, `max_resumes = 3`. Resume memakai toolset/gate/cap biaya saat ini.
- **Dependency:** F1-10 (disarankan).
- **Acceptance Criteria:**
  1. File 0600 dan bisa di-replay.
  2. `resume` melanjutkan dengan history child; id tak dikenal/di luar sesi ditolak.
  3. Biaya masuk total parent sekali.
  4. `sessions delete/export` menyertakan subfolder.
  5. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN, CHANGELOG.
- **Risiko & catatan:** Menambah data tersimpan di disk (privasi, retensi F1-18).
- **Effort:** M.

### F2-05 — Batch/background child, task graph, deteksi macet

- **ID sumber:** E4.1, E4.8, E4.2.
- **Tujuan:** Beberapa child berjalan paralel atau di latar, dipantau dan bisa dihentikan.
- **Target files:** (existing) `src/cli/session/subagent.ts`, `src/cli/session/session-subagent.ts`, `src/core/loop-guard.ts:47` (`subagent_status` sudah exempt); `src/cli/session/child-pool.ts` (baru), `src/cli/session/task-graph.ts` (baru). Test: `test/cli/child-pool.test.ts` (baru).
- **Kontrak:** `subagent { prompt? | tasks: {id, prompt, after?}[], background? }` + `subagent_status { action: "list"|"wait"|"steer"|"stop" }`. `[subagent] max_running = 3`, `max_queued = 8`, `background = false`, `max_wakes = 5`, `stall_idle_s = 450`, `stall_tool_s = 1200`, `timeout_s = 0`. Graph ≤8 node, asiklik. Hasil background masuk lewat pesan tercatat (mailbox).
- **Dependency:** F2-04, F2-06.
- **Acceptance Criteria:**
  1. `test/cli/child-pool.test.ts` (baru): batas running/queued, urutan dependency, siklus ditolak.
  2. Child macet (`hangForever`) dihentikan watchdog.
  3. Abort parent menghentikan semua child; tidak ada proses tersisa.
  4. Replay exact; wake dibatasi.
  5. Biaya gabungan menghormati cap.
  6. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN, CHANGELOG, `docs/PLAN.md`.
- **Risiko & catatan:** Child background tidak boleh memicu prompt permission yang menggantung (deny atau antre dengan label child). Desain terberat di plan ini; boleh dipecah: batch dulu, background kemudian.
- **Effort:** L.

### F2-06 — Background job untuk bash

- **ID sumber:** E5.4, IMP-20 (T14).
- **Tujuan:** Server/test panjang tidak memblokir turn dan tidak mati karena timeout.
- **Target files:** (existing) `src/tools/bash.ts`, `src/tools/index.ts:43-61`, `src/shared/process-tree.ts:125-136`; `src/tools/jobs.ts` (baru). Test: `test/tools/jobs.test.ts` (baru).
- **Kontrak:** `bash { command, background?: boolean }` → `job_id`; `job { action: "status"|"output"|"wait"|"kill", id }`. `[bash] background = false`, `promote_on_timeout = false`, `max_jobs = 4`, `ring_kb = 256`. Memulai job = permission bash yang sama.
- **Dependency:** —
- **Acceptance Criteria:**
  1. `test/tools/jobs.test.ts` (baru): output ring dibatasi, `wait` menghormati abort, `max_jobs`.
  2. Sesi ditutup/crash-handler → semua tree mati (termasuk win32).
  3. Default off → skema tool tidak berubah.
  4. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN, CHANGELOG, `docs/PLAN.md`.
- **Risiko & catatan:** Kebocoran proses adalah risiko utama; test harus memeriksa PID.
- **Effort:** L.

### F2-07 — Profil agent dan custom mode (satu format file)

- **ID sumber:** E4.4, E6.5.
- **Tujuan:** Peran sub-agent dan mode kerja didefinisikan di Markdown; tier model murah/kuat.
- **Target files:** (existing) `src/cli/session/session-toolset.ts:14-17` (`filterToolsForMode`), `src/cli/session/subagent.ts:21-27`, `src/config/parse-sections.ts`; `src/cli/session/agent-profiles.ts` (baru). Test: `test/cli/agent-profiles.test.ts` (baru).
- **Kontrak:** `<home>/agents/*.md` dan `<proyek>/.agents/agents/*.md` (hanya folder terpercaya) dengan frontmatter `name, description, groups, edit_globs, model (fast|strong|id), max_turns`. `[models] fast, strong`; `[modes.<nama>]` memakai field yang sama; `/agent`. Profil ber-`edit_globs` **tidak boleh** punya group command yang bisa menulis.
- **Dependency:** F1-10, F1-13 (disarankan).
- **Acceptance Criteria:**
  1. `edit_globs` ditegakkan di gate, termasuk symlink.
  2. Profil tidak bisa memperluas permission parent.
  3. Project tidak dipercaya → profil project tidak dimuat.
  4. Tanpa file profil → perilaku lama.
  5. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN, CHANGELOG, `docs/PLAN.md`.
- **Risiko & catatan:** Folder profil ikut terproteksi F0-03.
- **Effort:** M.

### F2-08 — Lifecycle hooks milik user

- **ID sumber:** E5.3.
- **Tujuan:** User menyisipkan cek sendiri (sebelum/sesudah tool, saat berhenti) tanpa mengubah Karsa.
- **Target files:** (existing) `src/core/hooks.ts:35-67`, `src/cli/session/session-gate.ts:36-76`, `src/cli/session/after-tool.ts`, `src/config/parse-sections.ts`; `src/cli/session/user-hooks.ts` (baru). Test: `test/cli/user-hooks.test.ts` (baru).
- **Kontrak:** `[[hooks]] event = "pre_tool"|"post_tool"|"stop"|"session_start", match, command = [argv], timeout_s = 60 (maks 300), fail_closed = false, rewake = false`. **Hanya dari config user**, tidak pernah dari project. `pre_tool` hanya boleh menolak, tidak pernah mengizinkan. Env anak disaring secret.
- **Dependency:** F1-05.
- **Acceptance Criteria:**
  1. Hook deny menghentikan call; exit 0 tidak meloloskan call yang seharusnya ask.
  2. Timeout + `fail_closed` benar.
  3. `rewake` lewat jalur stop-gate dan tetap dibatasi.
  4. Hooks di config project diabaikan/ditolak.
  5. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN, CHANGELOG, `docs/PLAN.md`.
- **Risiko & catatan:** Hook = eksekusi program; dokumentasikan bahwa config harus dijaga (F0-03).
- **Effort:** M.

### F2-09 — OS sandbox opsional dan emergency stop

- **ID sumber:** E5.6, E5.9, IMP-19 (T13).
- **Tujuan:** Batas nyata di bawah heuristik teks, plus satu tombol henti.
- **Target files:** (existing) `src/tools/bash.ts`, `src/tools/shell.ts`, `src/permissions/gate.ts`, `src/cli/commands/doctor.ts`, `src/cli/cli.ts:43`; `src/shared/sandbox.ts` (baru), `src/cli/store/estop-store.ts` (baru). Test: `test/shared/sandbox.test.ts` (baru), `test/cli/estop.test.ts` (baru).
- **Kontrak:**
  ```ts
  function detectSandbox(platform: NodeJS.Platform): "bwrap" | "seatbelt" | undefined;
  function wrapCommand(argv: string[], policy: { writable: string[]; masked: string[]; network: boolean }): string[];
  // [sandbox] mode = "off" | "auto" | "require"  (default "off")
  ```
  `masked` memuat folder kredensial (.ssh, .aws, .gnupg) dan Karsa home. `karsa estop [--network] [--tool <nama>]`, `karsa estop resume` (butuh TTY, tidak bisa dijalankan agent); file estop korup → dianggap stop semua.
- **Dependency:** —
- **Acceptance Criteria:**
  1. `test/shared/sandbox.test.ts` (baru): argv yang dibentuk; `auto` tanpa bwrap → satu warning + tampil di `doctor`; `require` tanpa sandbox → bash ditolak.
  2. Integrasi nyata hanya bila bwrap ada (skip jika tidak; mesin ini belum memasangnya).
  3. Estop menghentikan sesi berjalan pada call berikutnya; `resume` dari bash tool ditolak.
  4. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN, CHANGELOG, `docs/PLAN.md`.
- **Risiko & catatan:** Sandbox bukan jaminan di Windows. Keputusan owner: default saat bwrap tidak ada (§7).
- **Effort:** L.

### F2-10 — `web_fetch` dan `web_search`

- **ID sumber:** E5.8.
- **Tujuan:** Akses web bawaan yang aman dari SSRF dan injeksi.
- **Target files:** (existing) `src/skills/netguard.ts` (dipindah ke `src/shared/netguard.ts` (baru)), `src/tools/index.ts`, `src/cli/session/session-env.ts:12-32`; `src/tools/web-fetch.ts` (baru), `src/tools/web-search.ts` (baru). Test: `test/tools/web-fetch.test.ts` (baru), `test/shared/netguard.test.ts` (baru).
- **Kontrak:** `[web] enabled = false`, `max_chars`, `search = "off"|"searxng"|"brave"`, `search_url`, `api_key_env`. Permission: ask per host baru. Hasil dibingkai F1-12 dan diredaksi F1-11.
- **Dependency:** F1-11, F1-12.
- **Acceptance Criteria:**
  1. IP privat/loopback/metadata dan redirect ke sana ditolak (kasus netguard yang sudah ada ikut pindah dan hijau).
  2. Batas ukuran/waktu.
  3. Host baru memicu ask, unattended deny.
  4. Key tidak muncul di hasil/log.
  5. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN, CHANGELOG, `docs/PLAN.md`.
- **Risiko & catatan:** URL bisa dipakai mengeksfiltrasi data lewat query — tampilkan URL penuh di approval.
- **Effort:** M.

### F2-11 — Cek setelah edit per glob + outline/repo-map

- **ID sumber:** E3.9, E3.7.
- **Tujuan:** Error baru muncul segera; file besar punya peta, bukan potongan buta.
- **Target files:** (existing) `src/cli/session/verify.ts:229`, `src/cli/session/session-verify.ts`, `src/config/parse-sections.ts:246`, `src/tools/read.ts`; `src/tools/outline.ts` (baru). Test: `test/cli/verify.test.ts`, `test/tools/read.test.ts`.
- **Kontrak:** `[[verify.rules]] glob, command = [argv], kind = "check"|"format", timeout_s` (`[verify] command` lama tetap). Hanya diagnostik **baru** dibanding baseline yang disuntikkan; `format` memperbarui FileState. Langkah 1: outline (simbol + baris) saat `read` terpotong; langkah 2 (opsional, setelah eval): `repo_map`.
- **Dependency:** —
- **Acceptance Criteria:**
  1. Error lama tidak dilaporkan ulang.
  2. formatter tidak membuat `edit` berikutnya `stale`.
  3. Hanya di folder terpercaya.
  4. Outline muncul hanya pada read yang terpotong.
  5. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN, CHANGELOG, `docs/PLAN.md`.
- **Risiko & catatan:** Heuristik outline per bahasa — mulai dari TS/JS/Python; tanpa dependency parser.
- **Effort:** M.

### F2-12 — Memory flush, upkeep, proposals

- **ID sumber:** E3.4.
- **Tujuan:** Fakta penting tidak hilang saat compaction; memory dirawat dengan persetujuan user.
- **Target files:** (existing) `src/review/reviewer.ts`, `src/review/prompts.ts`, `src/cli/session/session-agent.ts:66-70` (`beforeCompaction`), `src/memory/types.ts`, `src/memory/ingatan/provider.ts:577-591`. Test: `test/review/reviewer.test.ts`, `test/cli/review.test.ts`.
- **Kontrak:** review kind `"flush"` berjalan sebelum compaction; `[review] memory_flush = false`, `[memory] upkeep = false`; `/memory proposals`; `MemorySession.maintain?()`, `proposals?()`.
- **Dependency:** F0-05.
- **Acceptance Criteria:**
  1. Flush dipanggil sekali per compaction, ber-timeout, kegagalan tidak membatalkan compaction.
  2. Biayanya masuk ledger.
  3. Upkeep tidak menghapus apa pun tanpa persetujuan.
  4. Provider tanpa method opsional tetap jalan.
  5. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN, CHANGELOG, `docs/PLAN.md`.
- **Risiko & catatan:** `ingatan` hanya di `src/memory/`; flush menambah latensi compaction.
- **Effort:** M.

### F2-13 — `apply_patch` dan edit berjangkar (eval-gated)

- **ID sumber:** E2.5, E2.6.
- **Tujuan:** Edit multi-file atomik; edit per rentang baris yang tahan drift.
- **Target files:** (existing) `src/tools/edit.ts:102-135`, `src/tools/read.ts`, `src/tools/index.ts`, `src/core/types.ts` (`ToolCallInfo` dapat `resources[]`), `src/permissions/policy.ts`, `src/permissions/gate.ts` (policy menilai **setiap** target; `tools` tidak boleh mengimpor `permissions`); `src/tools/apply-patch.ts` (baru). Test: `test/tools/apply-patch.test.ts` (baru), `test/tools/edit.test.ts`, `test/permissions/gate.test.ts`.
- **Kontrak:** `apply_patch` menghitung semua perubahan di overlay memori → **satu** approval (diff F1-01) → tulis semua atau rollback. "Hashline": `read` memberi anchor `baris#hash`, `edit` menerima rentang anchor; `[edit] anchors = false`. Diadopsi **hanya** bila eval F2-01 menunjukkan perbaikan; kalau tidak, dibuang.
- **Dependency:** F2-01.
- **Acceptance Criteria:**
  1. Gagal di file ke-3 → file 1–2 utuh.
  2. Stale/partial/protected ditegakkan per file.
  3. Anchor usang ditolak.
  4. Setiap target patch dinilai policy: satu target protected/secret → ask/deny untuk seluruh patch (`test/permissions/gate.test.ts`).
  5. Laporan eval sebelum/sesudah dilampirkan.
  6. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN, CHANGELOG, `docs/PLAN.md` (termasuk keputusan adopsi).
- **Risiko & catatan:** Menambah skema tool (biaya token tiap call).
- **Effort:** M.

### F2-14 — Satu ranker untuk `tool_search` dan history

- **ID sumber:** E3.6, E5.2.
- **Tujuan:** Banyak tool MCP tidak membengkakkan prompt; sesi lama bisa dicari model.
- **Target files:** (existing) `src/mcp/client.ts:178-210`, `src/cli/store/session-list.ts`, `src/cli/session/session-toolset.ts`; `src/shared/bm25.ts` (baru). Test: `test/shared/bm25.test.ts` (baru), `test/mcp/mcp.test.ts`.
- **Kontrak:** `[mcp] deferred = "off" | "auto"` (default off): di atas ambang, tool MCP diganti `tool_search` + `mcp_call` (daftar tool konstan, cache aman). Tool `history` hanya project saat ini.
- **Dependency:** —
- **Acceptance Criteria:**
  1. Ranking deterministik.
  2. `mcp_call` lewat gate dengan nama tool asli.
  3. Daftar tool tidak berubah antar turn.
  4. `history` tidak membocorkan project lain dan hasilnya diredaksi/dibingkai.
  5. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN, CHANGELOG, `docs/PLAN.md`.
- **Risiko & catatan:** Permission rule lama per nama tool MCP harus tetap berlaku.
- **Effort:** M.

### F2-15 — Stream rules (TTSR-lite)

- **ID sumber:** E1.8.
- **Tujuan:** Aturan project bisa menyela output yang melanggar, tepat saat muncul.
- **Target files:** (existing) `src/prompt/path-rules.ts:12`, `src/core/loop-model.ts:72-123`, wiring di `src/cli/session/session.ts` dan `src/cli/session/session-subagent.ts` (`core` tidak boleh mengimpor `prompt`, jadi `cli` meneruskan rule terkompilasi), `src/core/repetition.ts` (baru) dari F1-06. Test: `test/core/stream-rules.test.ts` (baru), `test/prompt/path-rules.test.ts`.
- **Kontrak:** frontmatter rule project: `stream: <regex>`, `scope: "args"|"text"` (default args), `interrupt: boolean` (default false = pengingat setelahnya). Tiap rule menyala ≤1 kali per prompt; regex dibatasi panjang dan jendela.
- **Dependency:** F1-06.
- **Acceptance Criteria:**
  1. Match lintas batas delta.
  2. Interrupt membuang tool call parsial dan menyisipkan pesan tercatat.
  3. Hanya folder terpercaya.
  4. Regex patologis tidak membekukan (batas jendela).
  5. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN, CHANGELOG.
- **Risiko & catatan:** Interrupt membuang token yang sudah dibayar.
- **Effort:** M.

### F2-16 — Telegram pairing, media, dan scheduler

- **ID sumber:** E6.3, E6.10, E6.7.
- **Tujuan:** Onboarding Telegram tanpa edit id manual; kirim foto/dokumen; tugas terjadwal.
- **Target files:** (existing) `src/cli/frontends/telegram/telegram-access.ts:18-50`, `src/cli/frontends/telegram/telegram-handler.ts:222-257` (`NO_MEDIA_TEXT`), `src/cli/frontends/telegram/telegram-api.ts`; `src/cli/store/pairing-store.ts` (baru), `src/shared/schedule.ts` (baru), `src/cli/store/schedule-store.ts` (baru), `src/cli/commands/schedule.ts` (baru). Test: `test/cli/telegram.test.ts`, `test/cli/schedule.test.ts` (baru).
- **Kontrak:** `[telegram] pairing = false` (kode 8 karakter, 10 menit; `karsa telegram pair list|approve|revoke` — approve hanya dari CLI), `accept_media = false`, `max_file_mb` (cap 20). Scheduler: `karsa schedule tick` (dipanggil cron) dulu, `[schedule] enabled = false`, `max_runs_per_day`, `<home>/HEARTBEAT.md`; run terjadwal selalu unattended.
- **Dependency:** E6.7 butuh F2-09 dan F1-12; pairing/media tidak.
- **Acceptance Criteria:**
  1. Kode kedaluwarsa/dipakai ulang ditolak, percobaan dibatasi.
  2. URL unduh (berisi bot token) tidak pernah masuk log/error; nama file disanitasi.
  3. Tick idempoten, satu lock, estop dihormati, cap harian.
  4. Semua default off.
  5. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN, CHANGELOG, `docs/PLAN.md`.
- **Risiko & catatan:** Tiga change set boleh dipisah (pairing → media → scheduler).
- **Effort:** L.

### F2-17 — MCP resources dan prompts

- **ID sumber:** E5.10.
- **Tujuan:** Resources/prompts server MCP bisa dipakai.
- **Target files:** (existing) `src/mcp/client.ts:101`, `src/mcp/index.ts`, `src/cli/session/session-commands.ts`; `src/mcp/resources.ts` (baru). Test: `test/mcp/mcp.test.ts`.
- **Kontrak:** dua tool generik `mcp_resource_list` / `mcp_resource_read` (hanya bila ada server yang mendukung); prompts jadi slash command `/<server>:<prompt>`; output dibingkai F1-12, dibatasi seperti tool result; `readOnly`, tetap lewat gate.
- **Dependency:** F1-12 (disarankan).
- **Acceptance Criteria:**
  1. `test/mcp/mcp.test.ts`: fake server dengan resource/prompt.
  2. Server tanpa capability → tidak ada tool tambahan.
  3. MCP SDK tetap tidak dimuat saat start-up (closure test).
  4. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN, CHANGELOG.
- **Risiko & catatan:** Prompt dari server adalah teks tak dipercaya yang akan dikirim sebagai user message — tampilkan sebelum kirim.
- **Effort:** M.

### F2-18 — Writer child di git worktree dan `/btw` (opsional)

- **ID sumber:** E4.9, E4.10.
- **Tujuan:** Child yang menulis tidak menabrak working tree; pertanyaan sampingan tanpa mengotori history.
- **Target files:** (existing) `src/cli/session/session-subagent.ts`, `src/core/agent.ts`, `src/cli/session/host-commands.ts`; `src/cli/store/child-worktree.ts` (baru). Test: `test/cli/child-worktree.test.ts` (baru).
- **Kontrak:** `subagent { isolation: "worktree" }` → `<home>/worktrees/<session>/<id>`, hasil berupa diff untuk direview, tidak pernah auto-merge. `Agent.askAside(question)`: satu panggilan tanpa tool, tidak masuk history; biaya tetap dihitung.
- **Dependency:** F2-05 (disarankan).
- **Acceptance Criteria:**
  1. Perubahan child tidak muncul di working tree utama.
  2. Worktree dibersihkan; bukan repo git → ditolak dengan pesan.
  3. `/btw` tidak mengubah request berikutnya.
  4. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** README ID+EN, CHANGELOG.
- **Risiko & catatan:** Kerjakan hanya bila F2-05 sudah stabil dan owner memang butuh.
- **Effort:** L.

### F2-19 — Cleanup arsitektur (enam change set independen)

- **ID sumber:** IMP-09, IMP-10 (sisa), IMP-11, IMP-12, IMP-13, IMP-14; opsional IMP-16, IMP-17.
- **Tujuan:** Bayar tech debt tanpa mengubah perilaku.
- **Target files & isi per change set:**
  - **(a) IMP-09 god files:** pecah `createIngatanProvider` (`src/memory/ingatan/provider.ts`), `readChatLine` (`src/cli/ui/chat-input.ts`), `createMarkdownStream` (`src/cli/ui/markdown.ts`), `createAcpServer` (`src/acp/server.ts`).
  - **(b) IMP-10 sisa duplikasi:** `isRecord`, util kembar tools/skills, dua glob compiler, dua penanganan gitignore, konstanta ganda → satu tempat di `shared`.
  - **(c) IMP-11:** validasi entry log bertipe menggantikan cast `as unknown as` di `src/core/replay.ts`.
  - **(d) IMP-12:** satukan klien MCP stdio `src/memory/stdio-mcp.ts` dengan jalur di `src/mcp/client.ts` (akar BUG-53).
  - **(e) IMP-13 layering:** siklus commands↔frontends (`/skills`, `/mcp`, `/handoff` hanya di chat), `src/cli/ui/io.ts:4` mengimpor tipe memory, `src/cli/store/session-store.ts:8` mengimpor `CliError`.
  - **(f) IMP-14 durabilitas log:** rotasi/pembacaan bertahap untuk resume, kebijakan fsync yang jelas (`src/core/session-log.ts`).
  - **Opsional:** IMP-16 flag tsc lebih ketat (38 error non-TS4111, 12 di `src/core/loop.ts`), IMP-17 skema validator config tanpa dependency baru.
- **Kontrak:** refactor murni; API publik modul dan format log lama tetap terbaca.
- **Dependency:** — (kerjakan terakhir, setelah fitur stabil).
- **Acceptance Criteria:**
  1. Tiap change set terpisah, suite hijau tanpa mengubah assertion perilaku.
  2. `test/architecture.test.ts` diperketat untuk (e).
  3. Log dari versi sebelumnya me-replay identik (c, f).
  4. `test/memory/process-hygiene.test.ts` hijau (d).
  5. typecheck + full suite hijau; `test/architecture.test.ts` hijau.
- **Docs:** `docs/PLAN.md`; CHANGELOG bila ada efek terlihat.
- **Risiko & catatan:** Jangan dicampur dengan perubahan perilaku.
- **Effort:** L (masing-masing S/M).

---

## 6. Milestones & Gates

| Milestone | Isi | Arti |
|---|---|---|
| M0 | F0-01, F0-02, F0-03 | aman membuka repo asing |
| M1 | sisa Phase 0 | tidak ada bug terdaftar yang tersisa selain BUG-28 |
| M2 | F1-01..F1-09 | approval dan loop lebih baik |
| M3 | F1-10..F1-21 | isolasi, redaksi, UX, verifikasi live |
| M4 | F2-01..F2-09 | eval, rollback, multi-agent, containment |
| M5 | F2-10..F2-19 | ekstensi dan cleanup |

**Gate G0 (akhir Phase 0):**
- `bun run typecheck` bersih; full suite hijau dua kali berturut-turut (cek flake); `test/architecture.test.ts` hijau.
- Setiap BUG di F0 punya regression test yang terbukti gagal sebelum fix; BUG-59 ditutup (terbukti atau tidak); BUG-69 sudah diputuskan.
- F0-01 diverifikasi manual di Linux; Windows/macOS diverifikasi owner, atau peringatan README tetap ada untuk platform itu.
- Tidak ada severity P0/P1 yang terbuka. `git status` hanya file yang dimaksud.

**Gate G1 (akhir Phase 1):**
- Semua syarat G0, plus README (ID dan EN), CHANGELOG `[Unreleased]`, `docs/PLAN.md` mutakhir.
- `docs/LIVE-CHECKLIST.md` (baru) sudah dijalankan owner (IMP-18) dan hasilnya tercatat; temuan menjadi task.
- Coverage line tidak turun dari 91.80% (angka pra-reboot; ukur ulang di awal F1-20).
- Closure test start-up di `test/architecture.test.ts` tetap hijau.

**Gate G2 (akhir Phase 2):**
- Semua syarat G1 (F2-18 boleh dilewati).
- Fitur baru default off / perilaku lama, kecuali yang disetujui owner.
- Baseline eval (F2-01) tercatat; F2-13 diadopsi hanya dengan bukti eval.

---

## 7. Keputusan Owner yang Dibutuhkan

Kalau owner tidak menjawab, pakai "Rekomendasi" dan catat di CHANGELOG/PLAN — **kecuali K1**, yang harus dijawab sebelum bagian BUG-69 dikerjakan.

| # | Keputusan | Task | Rekomendasi |
|---|---|---|---|
| K1 | Semantik `--resume last` (README: folder ini dulu; `docs/PLAN.md`: terbaru global) | F0-13 | Folder ini dulu, lalu global dengan notice "melanjutkan sesi dari <folder>"; perbarui `docs/PLAN.md` |
| K2 | Path mana yang diproteksi; apakah `AGENTS.md` selalu bertanya | F0-03 | Seluruh `<proyek>/.agents/**` + AGENTS.md/CLAUDE.md/`[instructions]` files; selalu allow-once; headless deny; rule eksplisit boleh membuka |
| K3 | `cwd` default server MCP di folder tidak dipercaya | F0-01 | Karsa home, override `cwd = "project"` |
| K4 | `git diff`/`log -p`/`show` di repo yang melacak secret | F0-02 | Ask; secret di history didokumentasikan sebagai batasan |
| K5 | Default sandbox saat `bwrap` tidak ada | F2-09 | `mode = "off"`; `auto` memperingatkan sekali; `require` menolak bash. Jangan pernah mengklaim tersandbox bila tidak |
| K6 | Length-stop auto-continue aktif default? | F1-04 | `0` di rilis pertama; naikkan ke 2 setelah F2-01 menunjukkan aman |
| K7 | Stop-gate todo/verify aktif default? | F1-05 | Off dulu; `todos = true` setelah dipakai beberapa minggu |
| K8 | Cap hasil sub-agent (perilaku sekarang: tanpa batas) | F1-10 | 24000 karakter + file spill |
| K9 | Mode redaksi default | F1-11 | `"values"` |
| K10 | Default retensi | F1-18 | `retention_days = 0` (off); cap spill 256 MiB per sesi |
| K11 | Kebijakan pairing Telegram | F2-16 | `pairing = false`; bila aktif: kode 10 menit, approve hanya dari CLI, allowlist lama tetap berlaku |
| K12 | Verifikasi tag bertanda tangan pada `karsa update` | F1-21 | Belum; cukup larang update di luar `main` |
| K13 | Provider web search | F2-10 | `"off"`; SearXNG bila owner punya instance |
| K14 | Siapa menjalankan checklist live, dan platform mana yang didukung | F1-20 | Owner; Linux wajib, Windows/macOS sebelum rilis |
| K15 | F2-18 dikerjakan? | F2-18 | Tunda; putuskan setelah F2-05 dipakai |
| K16 | Bila `env -S` tidak tersedia (mis. BusyBox): cukup shim dari installer, atau ubah `bin` di `package.json` ke wrapper `sh`? | F0-01 | Shim dari installer; `package.json` tidak diubah |
