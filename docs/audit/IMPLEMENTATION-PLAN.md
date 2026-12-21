# Karsa Harness — Implementation Plan (Phase 0 → Phase 1 → Phase 2)

- **Tanggal:** 2026-12-20
- **Basis kode:** HEAD `a23a0b7`, branch `main`, working tree bersih.
- **Dokumen pasangan:** [`docs/audit/HARNESS-AUDIT-AND-ATM.md`](HARNESS-AUDIT-AND-ATM.md). ID di dokumen ini didefinisikan di sana dan **tidak boleh diganti**:
  - `BUG-xx` = register bug (BUG-01..BUG-44; BUG-29 tidak dipakai),
  - `E1.1`…`E6.7` = katalog engine/fitur baru (6 pilar),
  - `T1`…`T17` = backlog code improvement/refactor.
- **Sumber kebenaran proyek:** `AGENTS.md` dan `docs/PLAN.md`. Bila dokumen ini bertentangan dengan `AGENTS.md`, `AGENTS.md` menang.
- **Mode dokumen:** hasil audit read-only. Tidak ada kode produksi yang diubah saat audit; semua tugas di bawah dieksekusi di sesi berikutnya.
- **Status eksekusi (2026-12-21):** Phase 0 (P0-1…P0-10) dan seluruh **Phase 1 (P1-1…P1-13)** sudah diimplementasikan di working tree (belum di-commit), termasuk perbaikan wiring lintas-lane (`loop_guard`, `prune`, `compaction.model`/`fallback`, `subagent.fallback`, `review.fallback`, pricing model kompaksi, `replay.ts` `keepRecent >= 1`, `spillPath` pada `pruneForRequest`). Yang belum diverifikasi live hanya cache Anthropic (`cacheRead > 0`) dan klien ACP nyata. Phase 2 belum dimulai.
- Semua kode dalam dokumen ini adalah **desain asli Karsa** (sketsa interface), bukan salinan dari repo referensi. Repo RED ZONE (`oh-my-openagent`, `claude-code`, `antigravity-cli`) hanya dipakai sebagai konsep (clean-room); tidak ada kode/teks yang disalin.

---

## 1. Cara Memakai Dokumen Ini (untuk coding agent)

### 1.1 Prasyarat lingkungan (keputusan owner)

`bun` **tidak terpasang** di mesin audit dan repo **tidak punya `node_modules`**. Sebelum task pertama, owner harus memutuskan dan melakukan: pasang bun, lalu `bun install` (dependensi sudah terkunci di `bun.lock`: `@modelcontextprotocol/client`, `@sinclair/typebox`, `smol-toml`). Audit menjalankan baseline di salinan `git archive HEAD`: `bun run typecheck` bersih, `bun test` = 1482 pass / 16 skip / 0 fail di 97 file test (skip = test integrasi ingatan karena `ingatan` tidak ada di PATH). Jalankan baseline yang sama di awal sesi implementasi; bila angkanya berbeda, catat sebelum mengubah apa pun.

### 1.2 Aturan kerja

1. **Ambil task berurutan** menurut ID dalam fase (P0-1, P0-2, …) kecuali peta dependency (bagian 2) mengizinkan lane paralel. Jangan lompat ke fase berikutnya sebelum milestone fase ini lulus.
2. **Satu task = satu change set** (satu cabang kerja/diff yang bisa di-review sendiri). Jangan campur dua task.
3. **Loop TDD per task:** (a) tulis test yang gagal dulu (path test ada di tiap task), (b) implementasi minimum, (c) `bun test` dan `bun run typecheck` hijau, (d) baru dokumentasi.
4. **Definition of Done (semua wajib):**
   - Test baru untuk setiap Acceptance Criteria; suite penuh `bun test` hijau; `bun run typecheck` hijau.
   - `README.md` (bagian ID **dan** EN), `CHANGELOG.md` (`[Unreleased]`) dan status di `docs/PLAN.md` diperbarui untuk setiap perilaku yang terlihat pengguna.
   - **Replay tetap exact:** apa pun yang mengubah history harus (i) dicatat di log sesi sebagai entry baru, atau (ii) berupa fungsi murni deterministik yang diterapkan pada salinan request keluar. Tambahkan test replay bila history berubah.
   - **Tanpa dependency baru. `package.json` tidak diedit.**
   - Layering `AGENTS.md` dipatuhi (`test/architecture.test.ts` hijau).
5. **Aturan global (dari sintesis audit):**
   - Ikuti `AGENTS.md`: `core` hanya mengimpor `core` + `llm/types`; `llm` dan `config` tidak mengimpor modul proyek lain; `tools`, `permissions`, `memory`, `prompt`, `skills`, `mcp` adalah tier-mate (boleh impor `core` dan `config`, tidak boleh saling impor, tidak boleh impor `cli`); `review` hanya `core`; `acp` hanya `acp` + `core`; hanya `cli` yang merangkai semuanya dan menyentuh terminal.
   - Terlarang di `src/core/` dan `src/llm/`: `console.`, `process.stdout`, `process.stdin`, `process.env`, `readline`, ANSI escape, string `ingatan` (huruf apa pun), path `.karsa`. String `ingatan` hanya boleh di `src/memory/ingatan/` dan `src/memory/index.ts`.
   - Di `karsa acp`, stdout hanya berisi JSON-RPC; semua diagnostik ke stderr. Hanya `src/cli/acp.ts` yang menulis ke stdout pada mode itu.
   - Test **tidak pernah** menyentuh `~/.karsa` atau `~/.ingatan` asli: selalu temp dir lewat `KARSA_HOME` / `INGATAN_HOME`.
   - **Tidak ada commit** kecuali owner memintanya.
   - Hanya kerjakan task yang ditugaskan; jangan menambah fitur di luar acceptance criteria.
6. **Konvensi test:** test unit di `test/<modul>/*.test.ts`, e2e di `test/e2e/`. Helper yang ada: `test/support/fake-llm.ts` (`textReply`, `toolCallTurn`), `test/support/agent-helpers.ts` (`makeAgent`, `textTool`), `test/cli/helpers.ts`, `test/tools/helpers.ts`, `test/permissions/helpers.ts`, `test/llm/helpers.ts`. File test baru ditandai **(new)**.
7. **Penanda path:** path yang tak bertanda `(new)` dan tak ada di HEAD hanya muncul sebagai rujukan balik ke file `(new)` yang didefinisikan di bagian Target Files task yang sama atau task sebelumnya (diberi tanda "dari P…"). `(existing)` = sudah ada di HEAD `a23a0b7` (nomor baris diverifikasi saat audit); `(new)` = belum ada, harus dibuat. Nomor baris bisa bergeser setelah task sebelumnya; cari ulang dengan `grep` bila perlu.

### 1.3 Konvensi umum di semua task

- Config baru selalu opsional dengan default yang mempertahankan perilaku lama, diparse di `src/config/load.ts` dengan pola `rejectUnknown`/`opt*` yang sudah ada (`parseX` per tabel, `toToml` untuk round-trip).
- Entry log sesi baru harus ditambahkan ke `src/core/session-log.ts` (`EntryType`/`EntryDataMap`), dibaca `src/core/replay.ts` (entry tak dikenal sudah ditoleransi), dan diabaikan dengan aman oleh `src/acp/replay.ts`.
- `test/support/arch-scanner.ts` mencocokkan teks terlarang di `src/core/` dan `src/llm/` terhadap **sumber mentah, termasuk komentar**: jangan menulis `console.`, `process.env`, `process.stdout`, `ingatan`, atau `.karsa` bahkan di komentar atau string file-file itu. Untuk `src/acp/` dilarang juga `process.`.
- Efek yang bisa dilihat model hanya lewat hasil tool atau pesan user; jangan menyuntik teks tersembunyi ke history tanpa log.

---

## 2. Peta Dependency

### 2.1 Graph

```mermaid
graph TD
  P0_1[P0-1 File integrity] --> P0_8[P0-8 Secret safety]
  P0_3[P0-3 Bash hygiene] --> P0_8
  P0_1 --> P1_4[P1-4 Edit engine v2]
  P1_4 --> P1_5[P1-5 FileState CAS]
  P0_1 --> P1_5
  P0_2[P0-2 Cache correctness] --> P1_6[P1-6 Context hygiene]
  P0_5[P0-5 Context-limit robustness] --> P1_6
  P0_5 --> P1_7[P1-7 Memory engine]
  P0_5 --> P1_12[P1-12 Structured LLM errors]
  P0_8 --> P1_7
  P0_4[P0-4 Permission hardening] --> P1_8[P1-8 mcp config]
  P0_7[P0-7 Front-end fixes] --> P1_1[P1-1 SessionHost]
  P0_6[P0-6 Checkpoint guard] --> P1_1
  P1_1 --> P1_8
  P1_1 --> P1_9[P1-9 Command registry]
  P1_1 --> P1_10[P1-10 ask_user + plan mode]
  P1_1 --> P1_11[P1-11 Live steering]
  P1_9 --> P1_13[P1-13 ACP polish]
  P1_3[P1-3 Loop guard v2] --> P2_1[P2-1 Subagent v2]
  P1_11 --> P2_1
  P1_12 --> P2_1
  P1_1 --> P2_2[P2-2 User hooks]
  P0_3[P0-3 Bash hygiene] --> P2_2
  P2_2 --> P2_3[P2-3 Stop gates]
  P0_6 --> P2_4[P2-4 Checkpoint ledger]
  P1_5 --> P2_4
  P1_1 --> P2_4
  P0_3 --> P2_5[P2-5 Background bash]
  P1_11 --> P2_5
  P0_7 --> P2_6[P2-6 Eval runner]
  P2_10c[P2-10c T11 replay schema] -.soft.-> P2_6
  P1_8 --> P2_7[P2-7 Deferred tool search]
  P1_4 --> P2_8[P2-8 Patch formats]
  P2_6 --> P2_8
  P0_4 --> P2_9[P2-9 Trust and containment]
  P1_3 --> P2_10d[P2-10d T5 split god files]
  P1_4 --> P2_10d
  P2_10c --> P2_10f[P2-10f T17 session-log fd]
  P0_3 --> P2_10b[P2-10b T6 src/proc]
  P1_8 --> P2_10b
  P0_1 & P0_2 & P0_3 & P0_4 & P0_5 & P0_6 & P0_7 & P0_8 & P0_9 --> P0_10[P0-10 Docs sync]
```

Dependensi lunak (urutan disarankan, bukan blokir keras): P0-7 → P1-1 mengurangi konflik merge di empat front-end; P0-9 dan P0-10 boleh di akhir fase.

### 2.2 Lane paralel yang disarankan

Task di satu lane menyentuh berkas yang sama dan **tidak boleh** dikerjakan bersamaan. Antar-lane aman paralel.

| Lane | Fokus | Task (urut) | Berkas panas |
|---|---|---|---|
| A | Loop & LLM | P0-2 → P0-5 → P1-12 → P1-6 → P1-3 → P1-2 | `src/core/loop.ts`, `src/core/compaction.ts`, `src/llm/*` |
| B | File & edit | P0-1 → P1-4 → P1-5 → P2-8 | `src/tools/edit.ts`, `src/tools/write.ts`, `src/core/fs-safe.ts` |
| C | Keamanan | P0-4 → P0-8 → P0-3 | `src/permissions/*`, `src/core/trajectory.ts`, `src/tools/bash.ts` |
| D | Front-end & sesi | P0-6 → P0-7 → P0-9 → P1-1 → {P1-8, P1-9, P1-10, P1-11} → P1-13 | `src/cli/*` |
| E | Docs | P0-10 (terakhir di Phase 0) | `README.md`, `CHANGELOG.md`, `docs/PLAN.md` |

Catatan: P1-7 (memory) menunggu P0-5 + P0-8 + disarankan P1-1; P2-x mengikuti graph di atas.

### 2.3 Milestone

| Milestone | Selesai bila | Kriteria keluar |
|---|---|---|
| **M-P0** | P0-1…P0-10 selesai | `bun test` dan `bun run typecheck` hijau; semua BUG P1 (01, 02, 04, 08, 25, 30, 31) punya test regresi hijau; BUG-26/27/10/12 punya test reproduksi hijau; suite dijalankan sekali di Linux (platform POSIX belum pernah diuji pemilik); README/CHANGELOG/PLAN sinkron dengan kode (P0-10). |
| **M-P1** | P1-1…P1-13 selesai | Semua front-end (chat/run/serve/telegram/acp) memakai `createSessionHost`; `[mcp]` berfungsi di semua front-end; request Anthropic berturut-turut menunjukkan prefix cache stabil (test prefix hijau); steering, `ask_user`, plan mode, command markdown bekerja di chat/web/telegram; `bun test` dan typecheck hijau; replay semua skenario exact. |
| **M-P2** | P2-1…P2-10 selesai (P2-11 opsional) | Subagent v2, hooks, stop-gate, ledger checkpoint + `/rewind`, background bash, `karsa eval`, `tool_search`, patch experimental (eval-gated), trust/containment, dan refactor T4/T6/T11/T5/T10/T17 selesai atau ditolak eksplisit oleh owner; laporan `karsa eval` pertama tersimpan sebagai baseline. |

---

## 3. Phase 0 — Critical Bug Fixes & Stability Hardening

Tujuan: menutup semua bug P1 dan bug P2/P3 yang bisa merusak data, membocorkan rahasia, atau membuat sesi macet. Tidak ada fitur baru kecuali yang dibutuhkan fix. Estimasi fase: ±14 hari kerja (angka sintesis awal 6–8 hari belum memuat P0-8/P0-9 dan kedalaman test per bug).

### P0-1 — File integrity engine (strict UTF-8, atomic write, per-path lock)

- **Menangani:** BUG-01 (P1), BUG-21, BUG-22, BUG-26 · E2.1
- **Tujuan:** Edit/tulis file tidak pernah merusak byte file non-UTF-8, tidak pernah meninggalkan file terpotong saat crash, dan dua edit paralel ke satu file tidak saling menimpa. Helper dipakai bersama `tools` dan `skills`, jadi tinggal di `core`.
- **Target Files:**
  - `src/core/fs-safe.ts` **(new)** — tier `core` (headless; hanya `node:fs`, `node:path`, tanpa `console`/`process.env`).
  - `src/core/index.ts` (existing, blok export :1-79) — export API baru.
  - `src/tools/edit.ts` (existing) — decode :205-215 (`raw.toString("utf8")` di :215), adaptasi EOL :222-250, tulis :295 dan :375.
  - `src/tools/write.ts` (existing) — baca file lama :40-50, tulis :54.
  - `src/skills/skill-manage.ts` (existing) — `patch` :191-203, `write_file` :231 (`create` pakai flag `wx` di :165, biarkan).
  - `test/core/fs-safe.test.ts` **(new)**; `test/tools/edit.test.ts`, `test/tools/write.test.ts`, `test/skills/skill-manage.test.ts` (existing).
- **Kontrak/Interface:**
  ```ts
  // src/core/fs-safe.ts
  export type Utf8Result = { ok: true; text: string; bom: boolean } | { ok: false; error: string };
  export function decodeUtf8Strict(buf: Uint8Array): Utf8Result;           // TextDecoder fatal:true; BOM dilaporkan, bukan dibuang diam-diam
  export interface AtomicWriteOptions { mode?: number; platform?: NodeJS.Platform }
  /** temp sibling + fsync + rename; mode file lama dipertahankan; Windows: retry rename saat EPERM/EBUSY (5x, 20-100 ms). */
  export function atomicWriteFile(path: string, data: string | Uint8Array, opts?: AtomicWriteOptions): Promise<void>;
  /** Mutex per path kanonik (realpath dari ancestor terdalam yang ada; case-insensitive di win32). */
  export function withPathLock<T>(path: string, fn: () => Promise<T>): Promise<T>;
  export function lockKey(path: string, platform?: NodeJS.Platform): string;
  ```
- **Langkah Implementasi:**
  1. Tulis test gagal: file Latin-1 → `edit` mengembalikan error dan byte tidak berubah; dua `edit` paralel ke file yang sama (pakai `Promise.all` langsung pada tool) keduanya mendarat; kegagalan di antara tulis-temp dan rename (inject lewat `opts` fungsi `rename` palsu atau dir read-only) menyisakan file asli; mode `0640` dipertahankan di POSIX.
  2. Implement `decodeUtf8Strict`, `lockKey`/`withPathLock` (rantai promise per key, hapus key saat idle), `atomicWriteFile` (temp `.<nama>.<pid>.<rand>.tmp` di dir yang sama, `fsync` fd, `rename`, bersihkan temp bila gagal).
  3. `edit.ts`: bungkus seluruh blok baca-ubah-tulis di `withPathLock(abs, …)`; ganti decode dengan `decodeUtf8Strict` → error "file is not valid UTF-8; edit refuses to rewrite it (use bash/write for binary-safe changes)"; ganti dua `writeFile` dengan `atomicWriteFile`.
  4. BUG-22: pada file CRLF-mayoritas dengan match LF-only exact, jangan konversi `newText` ke CRLF; pertahankan ending per-baris (hanya baris yang diganti memakai ending baris asalnya).
  5. `write.ts`: `withPathLock` + `atomicWriteFile`; baca versi lama untuk diff dengan `decodeUtf8Strict` (gagal → tanpa `oldText`, bukan U+FFFD).
  6. `skill-manage.ts` `patch`/`write_file`: pola yang sama.
  7. Dokumentasi: CHANGELOG `[Unreleased] / Fixed`.
- **Dependency:** none
- **Acceptance Criteria (TDD):**
  - `test/tools/edit.test.ts`: byte `63 61 66 e9 0a` (Latin-1) + edit → `isError` dan `Buffer.compare(before, after) === 0`.
  - `test/tools/edit.test.ts`: `Promise.all([edit(a→b), edit(c→d)])` pada satu file → isi akhir memuat kedua perubahan.
  - `test/core/fs-safe.test.ts`: rename gagal disuntik → file asli utuh, tidak ada `*.tmp` tersisa; `statSync(path).mode & 0o777` sama setelah tulis (skip di win32).
  - `test/tools/edit.test.ts`: file CRLF-mayoritas dengan satu baris LF, edit pada baris LF → ending baris lain tidak berubah.
  - `test/skills/skill-manage.test.ts`: `patch` pada SKILL.md non-UTF-8 → error, byte utuh.
  - Test lama edit/write tetap hijau tanpa perubahan assertion.
- **Estimasi:** 1,5 hari. Risiko: semantik `rename` di Windows (antivirus/indexer); retry harus berbatas. Jangan ubah format output hasil tool.
- **Referensi ATM:** `opencode/packages/core/src/file-mutation.ts`, `pi-mono/packages/coding-agent/src/core/tools/file-mutation-queue.ts`, `oh-my-pi/crates/edit/src/store.rs` (semua MIT/Apache; konsep dipakai ulang, kode ditulis sendiri).

### P0-2 — Prompt-cache correctness (status line di luar prefix ter-cache)

- **Menangani:** BUG-02 (P1) · T3 · E3.1
- **Tujuan:** Status line ephemeral tidak lagi menjadi blok terakhir yang dipasangi breakpoint cache Anthropic, sehingga prefix percakapan benar-benar terbaca dari cache pada panggilan berikutnya. History/log/replay tetap tidak pernah melihat status line.
- **Target Files:**
  - `src/llm/types.ts` (existing) — `LlmRequest` :96-103: tambah `trailer?: string`.
  - `src/core/loop.ts` (existing) — hapus `withStatusLine` :159-165 dan pemakaiannya di :482; set `env.statusLine` :244 tetap, tapi teruskan sebagai `trailer: env.statusLine`.
  - `src/llm/anthropic.ts` (existing) — `toWireMessages` :78, body :236-243 (`cache_control` top-level di :240).
  - `src/llm/openai-compat.ts` (existing) — `toWireMessages` :68, body :198.
  - `test/llm/cache-prefix.test.ts` **(new)**; `test/llm/anthropic.test.ts` (existing, :204-242 mengunci bentuk `cache_control` lama), `test/llm/openai-compat.test.ts`, `test/core/loop-guard.test.ts` (:80-86), `test/core/prompt.test.ts` (:27), `test/core/resume.test.ts` (:48), `test/cli/acp.test.ts` (:555), `test/e2e/v02.e2e.test.ts` (:134) — assertion "status ada di pesan terakhir" berpindah ke `request.trailer`.
- **Kontrak/Interface:**
  ```ts
  // src/llm/types.ts
  export interface LlmRequest {
    model: string; system: string; messages: Message[]; tools: ToolSpec[]; maxTokens?: number;
    /** Teks ephemeral untuk model (status line). Bukan bagian history; adapter menaruhnya SETELAH breakpoint cache. */
    trailer?: string;
  }
  ```
  Anthropic: bila `trailer` ada → pasang `cache_control` eksplisit pada blok nyata terakhir, tambahkan blok teks `trailer` setelahnya, dan **jangan** set `cache_control` top-level (breakpoint sistem tetap; total ≤ 4). Tanpa `trailer`: perilaku lama. OpenAI-compat: tempelkan `trailer` ke pesan terakhir seperti sekarang (prefix cache sisi server tidak terpengaruh).
- **Langkah Implementasi:**
  1. Test gagal: dua request berurutan melalui adapter Anthropic dengan fetch palsu; tangkap kedua body; assert byte-prefix.
  2. Tambah field `trailer`; ubah loop agar tidak memutasi `messages` (hapus `withStatusLine`).
  3. Implement penempatan breakpoint di `anthropic.ts` (helper kecil `markLastBlock(messages)`), pastikan `tool_result` dan blok `image` tetap bisa menjadi blok terakhir.
  4. Perbarui lima test lama agar membaca `request.trailer` (fake LLM menyimpan request lengkap).
  5. `karsa doctor` tidak berubah. Catat di CHANGELOG bahwa verifikasi dengan API Anthropic sungguhan (cacheRead > 0 pada call kedua) belum dilakukan dan harus dicek pemilik.
- **Dependency:** none
- **Acceptance Criteria (TDD):**
  - `test/llm/cache-prefix.test.ts`: untuk request N dan N+1, setelah **semua key `cache_control` dibuang** dari kedua body (marker breakpoint memang berpindah maju tiap turn; itu pola cache Anthropic yang normal dan tidak memengaruhi kecocokan prefix), `tools` + `system` + `messages[0..k]` milik N (k = blok yang diberi breakpoint di N) **deep-equal** dengan bagian yang sama di N+1, dan blok trailer N **tidak** termasuk di dalam `messages[0..k]`. Test ini harus gagal pada kode sekarang (status line ada di dalam prefix) dan lulus setelah fix.
  - `test/core/loop-guard.test.ts` (diubah): `request.trailer` memuat `[karsa status: turn 2/50`; `agent.messages` dan log tidak pernah memuat "karsa status".
  - `test/llm/anthropic.test.ts`: dengan trailer, body tidak punya `cache_control` top-level dan `messages[-1].content` berakhir pada blok trailer; tanpa trailer, bentuk lama tidak berubah.
  - Replay sesi lama menghasilkan history identik (test `test/core/replay.test.ts` tetap hijau).
- **Estimasi:** 1 hari. Risiko: batas 4 breakpoint Anthropic (sistem + pesan = 2, aman); efek nyata pada tagihan hanya terukur dengan kunci API asli.
- **Referensi ATM:** `deepseek-harness/packages/compaction/compaction-basic/README.md` (catatan prefix cache hangat). Desain penempatan breakpoint adalah milik Karsa.

### P0-3 — Bash process hygiene (backpressure, exit-based completion, signal handling, env filter)

- **Menangani:** BUG-03, BUG-04 (P1), BUG-07, BUG-44, hardening env/`tail -f` · A3 hardening (ingatan env)
- **Tujuan:** Satu perintah liar tidak bisa menghabiskan RAM/disk; `cmd &` tidak memblokir sampai timeout; SIGTERM/SIGHUP menghentikan sesi dengan bersih; semua child process memakai satu filter env rahasia yang sama.
- **Target Files:**
  - `src/core/secret-env.ts` **(new)** — tier `core`: hanya regex dan fungsi murni (menerima record env sebagai argumen; tidak membaca `process.env`).
  - `src/tools/bash.ts` (existing) — `SECRET_NAME` :40, `filterEnv` :50-62, `killTree` :113-135, `createWriteStream` :228, spawn `detached` :239, `onData` :274-277 (`file.write(chunk)` tanpa backpressure), `child.on("close")` :318.
  - `src/cli/deps.ts` (existing) — `realDeps().interrupts` :69-74 (hanya SIGINT).
  - `src/memory/mcp-provider.ts` (existing) — `SECRET_ENV_NAME` :119, `childEnv` :127-134.
  - `src/memory/ingatan/cli-runner.ts` (existing) — `buildChildEnv` :50-60 dan `runCli` :40-84 (buffer tanpa batas, `child.kill()` satu pid).
  - `src/permissions/bash-analysis.ts` (existing) — `READ_ONLY_SINGLE` :19, `argIsRisky` :118.
  - `test/tools/bash.test.ts`, `test/cli/cli.test.ts`, `test/permissions/bash-analysis.test.ts`, `test/memory/generic-mcp.test.ts` (existing); `test/core/secret-env.test.ts` **(new)**.
- **Kontrak/Interface:**
  ```ts
  // src/core/secret-env.ts
  export const SECRET_ENV_NAME: RegExp;  // KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|DATABASE_URL|PRIVATE_KEY
  export function isSecretEnvName(name: string): boolean;
  export function filterSecretEnv(base: Record<string, string | undefined>, passthrough?: readonly string[]): Record<string, string>;

  // src/tools/bash.ts (internal)
  const MAX_OUTPUT_FILE_BYTES = 64 * 1024 * 1024;   // setelah itu: tulis "[output truncated on disk]" sekali, berhenti menulis
  interface LiveGroups { add(pid: number): void; remove(pid: number): void; killAll(): void }  // registry process group
  ```
- **Langkah Implementasi:**
  1. Test gagal dulu untuk tiap perilaku (lihat Acceptance).
  2. Backpressure: bila `file.write(chunk) === false` → `child.stdout.pause()`/`stderr.pause()`, `file.once("drain", resume)`; hitung byte tertulis, lewati batas `MAX_OUTPUT_FILE_BYTES` (sampler memori tetap jalan).
  3. Selesai pada event `exit` shell + grace 150 ms untuk menguras pipe (baca sisa data lalu `destroy()` stdout/stderr); anak latar belakang tetap hidup tapi pid group-nya dicatat di registry; `killAll()` dipanggil di `process.on("exit")` dan saat stop sesi.
  4. `deps.ts`: `interrupts` subscribe juga `SIGTERM` dan `SIGHUP` ke handler yang sama (abort → review finish terbatas → `session.stop()`); pastikan unsubscribe melepas ketiganya.
  5. `core/secret-env.ts` dipakai di `bash.ts`, `mcp-provider.ts` (ganti regex lokal), `cli-runner.ts` (pertahankan `INGATAN_*`, `PATH`, `HOME`, `USERPROFILE`, `SystemRoot`). `runCli`: batas buffer (mis. 4 MiB per stream) dan kill grup proses di timeout; serialkan `episode capture` per sesi (rantai promise).
  6. `bash-analysis.ts`: `tail`/`head` dengan `-f`, `-F`, `--follow` bukan read-only; `watch` tidak masuk allowlist.
- **Dependency:** none
- **Acceptance Criteria (TDD):**
  - `test/tools/bash.test.ts`: `yes xxxxxxxx` dengan `timeout_s=5` → RSS puncak proses test < 250 MB (ukur `process.memoryUsage().rss` sebelum/sesudah, longgar) dan file output ≤ 64 MiB + marker.
  - `test/tools/bash.test.ts`: `sleep 5 & echo hi` kembali < 1 s dengan `exit 0` dan teks `hi` (skip di win32 bila perlu).
  - `test/cli/cli.test.ts`: `realDeps().interrupts` terdaftar untuk SIGINT, SIGTERM, SIGHUP dan semuanya dilepas saat unsubscribe (cek `process.listenerCount`).
  - `test/permissions/bash-analysis.test.ts`: `tail -f x`, `tail -F x`, `tail --follow x` → `isReadOnlyCommand` false; `tail -n 5 x` tetap true.
  - `test/core/secret-env.test.ts`: `DATABASE_URL`, `PASSWD`, `AUTH_HEADER`, `COOKIE_JAR` terfilter; `PATH`, `HOME` lolos; `passthrough` tidak case-sensitive.
  - `test/memory/generic-mcp.test.ts`: child env tidak memuat kunci API; `INGATAN_HOME` tetap ada untuk child ingatan.
- **Estimasi:** 1,5 hari. Risiko: pause/resume stream pada Bun vs Node; pengukuran RSS rawan flaky (beri margin); perilaku `exit` vs `close` berbeda di Windows (jaga jalur Git Bash tetap lewat test yang ada).
- **Referensi ATM:** `hermes-agent/tools/process_manage_tool.py` (siklus hidup proses), `nanobot/nanobot/agent/tools/exec_session.py` (ring buffer + spill), `openclaw/docs/gateway/background-process.md`.

### P0-4 — Permission hardening (protected paths, read-only bash, shell-scan, import_url, MCP annotation)

- **Menangani:** BUG-25 (P1), BUG-08 (P1), BUG-09, BUG-05 + hardening annotation MCP
- **Tujuan:** Menutup jalur eksekusi kode tanpa prompt lewat `.git/config` (grant write sesi + `git status` bawaan), pembacaan rahasia lewat perintah "read-only" bawaan, installer-shape `sh -c "$(curl …)"`, dan impor skill dari URL internal.
- **Target Files:**
  - `src/core/paths.ts` (existing, 59 baris) — tambah `isProtectedPath`; `src/core/index.ts` (existing :36-37) export.
  - `src/permissions/policy.ts` (existing) — `matchesSaved` `tool_in_cwd` :62-67, `targetIsSecret` :70-74, `sessionGrantApplies` :78-92, `evaluate` langkah 3 (`allowAll`) dan 6 (built-in).
  - `src/permissions/bash-analysis.ts` (existing) — `READ_ONLY_GIT`/`DANGEROUS_FLAGS` :20-22, `argIsRisky` :118-135, `isReadOnlyCommand` :138-152.
  - `src/permissions/shell-scan.ts` (existing, 372 baris) — aturan block pipe-ke-interpreter (±:252-285) dan daftar `INTERPRETERS`.
  - `src/skills/skill-manage.ts` (existing) — `describe` (±:326-345), `importUrl` :263-315.
  - `src/cli/review.ts` (existing) — `reviewGate` (±:68-93): tolak `import_url`.
  - `src/mcp/client.ts` (existing) — anotasi :87-88, :180-183; `src/memory/mcp-provider.ts` :173-179; `src/cli/session.ts` :436-440 (`defaultAllowTools`) dan :257.
  - `test/permissions/gate.test.ts`, `test/permissions/integration.test.ts`, `test/permissions/bash-analysis.test.ts`, `test/permissions/shell-scan.test.ts`, `test/skills/skill-manage.test.ts`, `test/mcp/mcp.test.ts`, `test/memory/generic-mcp.test.ts` (existing).
- **Kontrak/Interface:**
  ```ts
  // src/core/paths.ts
  /** Target yang tidak boleh ikut grant sesi / aturan "always in this folder" / --allow-all: segmen `.git` mana pun, ditambah segmen ekstra dari pemanggil. */
  export function isProtectedPath(p: string, extraSegments?: readonly string[]): boolean;
  // `permissions` memanggilnya dengan extraSegments = [direktori data Karsa]; literal direktori itu TIDAK boleh muncul di src/core (arch test)

  // src/permissions/bash-analysis.ts: aturan baru isReadOnlyCommand (semua → false = ask)
  //  grep/egrep/fgrep dengan -r/-R/--recursive/-d recurse; rg tanpa operand berkas eksplisit; --hidden/-u/-uu/--no-ignore;
  //  argumen berisi * ? [ ; `git show|log|diff` dengan argumen `rev:path` bila path rahasia atau protected.
  ```
  Aturan: sesi yang pernah menulis `.git/config` menonaktifkan allow bawaan `git status|diff|log|show` untuk sisa sesi (flag di `PolicyContext`, di-set oleh gate saat keputusan write ke path protected diloloskan lewat rule eksplisit).
- **Langkah Implementasi:**
  1. Tabel test dari repro audit (kasus `perm1`/`perm2`): tiap perintah yang sebelumnya `RO=true`/`block=none` menjadi test yang harus berubah menjadi `ask`/`block`.
  2. `isProtectedPath` (`.git` di core; segmen data Karsa ditambahkan oleh `permissions`) + perluas `targetIsSecret` agar path protected diperlakukan seperti rahasia di `sessionGrantApplies`, `matchesSaved(tool_in_cwd)`, dan `allowAll`; aturan config `allow` eksplisit tetap menang.
  3. Perketat `isReadOnlyCommand` sesuai kontrak; tambah finding `block` di `shell-scan.ts` untuk `sh|bash -c "$(curl|wget …)"`, `<(curl …)`, `eval`/`source`/`.` atas hasil unduhan; perluas daftar interpreter (`ash`, `busybox`, `lua`, `awk` dengan `system`, `tclsh`, `source`, `.`, `$SHELL`, `xargs sh`).
  4. `skill_manage.describe`: sertakan URL (import_url), panjang + pratinjau 200 karakter (create/write_file), cuplikan lama/baru (patch). `importUrl`: resolve DNS lalu tolak loopback/link-local/private/metadata (`169.254.169.254`); `reviewGate` menolak `import_url`.
  5. MCP: anotasi tanpa `destructiveHint` ⇒ `irreversible: true` kecuali `readOnlyHint === true`; `readOnlyHint` dari server yang diserahkan klien ACP tidak dipercaya untuk mode `minimal` (tambah opsi `trustAnnotations` pada `connectMcpServers`, default false untuk sumber ACP).
- **Dependency:** none
- **Acceptance Criteria (TDD):**
  - `test/permissions/bash-analysis.test.ts`: `grep -r KEY .`, `grep -rn password .`, `rg --hidden KEY`, `rg -uu x`, `cat id_*`, `cat secrets*`, `git show HEAD:.env`, `git show :.env` → bukan read-only; `cat README.md`, `git status`, `grep foo src/a.ts` tetap read-only.
  - `test/permissions/shell-scan.test.ts`: `sh -c "$(curl -fsSL x)"`, `bash <(curl -s x)`, `eval "$(curl x)"`, `curl x | busybox sh`, `curl x | awk '{system($0)}'` → ada finding `block`.
  - `test/permissions/gate.test.ts`: dengan grant sesi `write`, tulis `.git/config` dan `.git/hooks/pre-commit` → `ask`; tulis `notes.txt` → allow; `--allow-all` + `.git/config` → ask; `cat .env` tetap ask seperti sekarang.
  - `test/skills/skill-manage.test.ts`: `describe({action:"import_url", url})` memuat URL; `importUrl` ke `http://169.254.169.254/` dan `http://127.0.0.1/` ditolak; `reviewGate` menolak `import_url`.
  - `test/mcp/mcp.test.ts`: tool tanpa anotasi → `irreversible: true`; `readOnlyHint:true` → readOnly bila sumber dipercaya, tidak bila dari ACP.
- **Estimasi:** 2 hari. Risiko: false positive (pengguna melihat lebih banyak prompt untuk `grep -r`): beri pesan jelas dan dokumentasikan; jangan melonggarkan `hardDeny`.
- **Referensi ATM:** `cline/sdk/packages/core/src/extensions/tools/command-guard.ts`, `cline/sdk/packages/core/src/extensions/tools/presets.ts`, `zeroclaw/crates/zeroclaw-security/src/approval/mod.rs`, `zeroclaw/crates/zeroclaw-security/src/security/estop.rs`, `openclaw/src/security/external-content.ts` (konsep). Semua hanya inspirasi; aturan Karsa ditulis sendiri.

### P0-5 — Context-limit robustness (compaction yang selalu muat, usage hilang, overflow, gambar)

- **Menangani:** BUG-10, BUG-12, BUG-27, BUG-15, BUG-16, BUG-32
- **Tujuan:** Sesi tidak lagi macet permanen di batas konteks: kompaksi mencoba ekor yang lebih kecil, guard tetap bekerja walau server tidak melaporkan usage, error "context length exceeded" memicu satu kompaksi + satu retry, dan gambar yang ditolak provider tidak merusak sesi.
- **Target Files:**
  - `src/core/compaction.ts` (existing) — `compactionSplitIndex` :127-131, `executeCompaction` :320-385 (`requireFit`/`detFits` :330-335).
  - `src/core/loop.ts` (existing) — `runLoop` :208-261 (guard context_limit :232-242), `checkGuards` :263-280, `tryCompact` :287-315, `streamModel` kegagalan `fail` :470-473.
  - `src/core/agent.ts` (existing) — `compactNow` :196-231 (BUG-16: drain `followUpQueue` di `finally`), `followUp` :299-304.
  - `src/core/usage.ts` (existing) — `record` :32 (BUG-15: tambah `addExternal`/`recordAuxiliary` yang tidak menimpa `lastCall`).
  - `src/llm/openai-compat.ts` (existing) — `mapUsage` :121-131 dan usage hanya dari chunk `include_usage` :276-279.
  - `src/llm/types.ts` (existing, `done` event :79-88) — tandai usage tak tersedia.
  - `src/cli/chat.ts` (existing) :271-290, `src/acp/content.ts` (existing) :40-45 — validasi gambar.
  - `src/core/image-check.ts` **(new)** — tier `core`, fungsi murni sniff magic byte.
  - `test/core/compaction.test.ts`, `test/core/loop.test.ts`, `test/core/conversation.test.ts`, `test/llm/openai-compat.test.ts`, `test/cli/images.test.ts` (existing); `test/core/overflow.test.ts` **(new)**.
- **Kontrak/Interface:**
  ```ts
  // src/core/image-check.ts
  export type ImageKind = "png" | "jpeg" | "gif" | "webp";
  export function sniffImage(base64: string): { kind: ImageKind; mediaType: string; bytes: number } | { error: string };
  export const MAX_IMAGE_BYTES_ANTHROPIC = 5 * 1024 * 1024;

  // src/llm/types.ts — event done
  { type: "done"; message: AssistantMessage; usage: Usage; stopReason: LlmStopReason; model?: string; usageMissing?: boolean }

  // src/core/compaction.ts
  export const KEEP_RECENT_LADDER = [20, 10, 6, 4] as const; // dicoba berurutan sampai `detFits`
  ```
  Estimasi guard saat `usageMissing`: `ceil(estimateMessagesChars(messages)/4)` untuk tujuan guard saja; **biaya tetap `undefined`** (tidak diada-adakan).
- **Langkah Implementasi:**
  1. Test gagal: (a) LLM palsu tanpa usage, history besar → kompaksi terjadi pada estimasi 85%; (b) skenario ekor raksasa (2–3 tool result 200 KB) → kompaksi sukses dengan `keepRecent` turun atau tool-result ekor dipotong; (c) LLM palsu mengembalikan error "context length exceeded" pada call pertama → kompaksi sekali → retry berhasil; error kedua → berhenti dengan pesan jelas (`stopReason: "error"`, `detail: "context_overflow"`).
  2. `executeCompaction`: iterasi `KEEP_RECENT_LADDER` dan, bila masih tidak muat, pangkas isi tool-result di ekor (head+tail seperti `pruneMessagesForSummary`) sebelum menyerah; hasilnya dicatat di `compaction/run` (`keepRecent` aktual) sehingga replay tetap exact.
  3. `usageMissing`: adapter openai-compat menandai bila tidak ada chunk usage; loop memakai estimasi untuk `checkGuards`; status line menampilkan `context ~N tokens (estimated)`.
  4. Overflow: di `fail` (loop.ts ±:470), jika error cocok pola overflow (sementara pakai regex dari `src/llm/fallback.ts:18`; P1-12 menggantinya dengan `kind`), panggil `tryCompact` sekali (flag `overflowRetried` per prompt) lalu ulangi panggilan model.
  5. Usage ringkasan: gunakan jalur `addExternal` agar `lastCall` utama tidak tertimpa; `compactNow` menguras `followUpQueue` di `finally`.
  6. Gambar: `sniffImage` di `chat.ts` dan `acp/content.ts` (tolak non-base64, MIME tidak didukung, > 5 MB untuk provider anthropic); bila panggilan model **pertama** sebuah prompt gagal `invalid_request` karena lampiran, buang blok gambar dari pesan user yang baru ditambahkan dan catat entry log baru `history/strip-images {reason}` yang di-apply `src/core/replay.ts` (mengganti semua blok `image` pada pesan user terakhir dengan `[image removed: provider rejected it]`), sehingga resume tidak memutar ulang gambar yang sama dan replay tetap exact.
- **Dependency:** none (P1-12 kemudian mengganti regex overflow dengan `kind`)
- **Acceptance Criteria (TDD):**
  - `test/core/compaction.test.ts`: ekor raksasa → `executeCompaction(requireFit:true)` mengembalikan hasil (bukan `undefined`); replay `compaction/run` menghasilkan `Message[]` identik.
  - `test/core/overflow.test.ts` **(new)**: error overflow sekali → sukses setelah kompaksi; dua kali → `stopReason "error"` dengan pesan yang menyebut "context"; replay exact.
  - `test/llm/openai-compat.test.ts`: stream tanpa usage → event `done` membawa `usageMissing: true`; `test/core/loop.test.ts`: guard 85% terpicu dengan estimasi.
  - `test/core/conversation.test.ts`: `followUp()` saat `compactNow()` berjalan → promise settle (tidak menggantung).
  - `test/cli/images.test.ts`: PNG 6 MB untuk provider anthropic ditolak sebelum agen dipanggil; `.png` yang sebenarnya JPEG dikirim dengan `mediaType` yang benar; ACP blok `image/svg+xml` ditolak.
- **Estimasi:** 2 hari. Risiko: estimasi chars/4 kasar (hanya untuk guard); jangan memengaruhi perhitungan biaya.
- **Referensi ATM:** `deepseek-harness/packages/compaction/compaction-basic/README.md` (overflow → satu reduksi maksimal → retry satu kali), `pi-mono/packages/coding-agent/src/core/compaction/compaction.ts`, `hermes-agent/agent/error_classifier.py`.

### P0-6 — Checkpoint guard (circuit breaker, secret exclude, lock, undo cursor)

- **Menangani:** BUG-11, BUG-35, BUG-43, sebagian BUG-28 · T12 (bagian guard)
- **Tujuan:** Checkpoint shadow-git tidak lagi memblokir prompt pertama di folder besar, tidak menyalin `.env`/kunci ke repo bayangan, tidak meninggalkan `index.lock`, dan `/undo` berulang benar-benar mundur (bukan redo).
- **Target Files:**
  - `src/cli/checkpoints.ts` (existing) — `runGit` :107-134 (timeout 120 s), `ensureRepo` :194, `takeCheckpoint` :220-228, `restoreCheckpoint` :247-285, `undoTarget` :287-292, penanganan `.gitignore` leluhur :156-192.
  - `src/cli/session.ts` (existing) — `promptCount` + `onPromptStart` :662-682, `undo()` :874-890.
  - `src/cli/chat.ts` (existing) — teks `/undo` dan `/checkpoints` (help di :227-263).
  - `test/cli/checkpoints.test.ts` (existing, hanya 3 test), `test/cli/chat.test.ts`.
- **Kontrak/Interface:**
  ```ts
  // src/cli/checkpoints.ts
  export const CHECKPOINT_LIMITS = { maxFiles: 20_000, maxBytes: 512 * 1024 * 1024, staleLockMs: 15_000 } as const;
  export type GuardVerdict = { ok: true } | { ok: false; reason: string };       // dihitung dari `git ls-files -co --exclude-standard`, dibatasi
  export function checkWorkspaceSize(store: CheckpointStore): Promise<GuardVerdict>;
  // ref pelacak undo: refs/karsa/undo-cursor → checkpoint berlabel "prompt N" yang terakhir dipulihkan
  export function undoTarget(store: CheckpointStore): Promise<CheckpointInfo | undefined>; // melewati commit "pre-undo safety" dan "undo to …"
  ```
  `info/exclude` shadow repo selalu berisi: `.env`, `.env.*` (kecuali `*.example|sample|template|dist`), `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa*`, `id_ed25519*`, `.npmrc`, `.netrc`, `.pypirc`, `.git-credentials`, `credentials*`, `secrets.*` (selaras `isSecretPath` di `src/core/paths.ts`).
- **Langkah Implementasi:**
  1. Test gagal dulu (lihat Acceptance), memakai folder temp dengan `git init` kecil dan folder sintetis berisi > batas file (turunkan batas lewat parameter `store.limits` untuk test).
  2. `checkWorkspaceSize` sebelum `add -A`: lewati checkpoint (peringatan **sekali**, nonaktifkan untuk sisa sesi) bila melebihi batas.
  3. Tulis `info/exclude` di `ensureRepo`; hapus `index.lock` lebih tua dari `staleLockMs` setelah timeout git.
  4. `onPromptStart` jangan di-`await` penuh: mulai `takeCheckpoint` sebagai promise, simpan sebagai `pendingCheckpoint`; bungkus gate sehingga sebelum tool non-`readOnly` jalan, `await pendingCheckpoint` (model call pertama berjalan paralel dengan snapshot).
  5. `promptCount` diturunkan dari jumlah checkpoint berlabel `prompt N` saat sesi dibuka/di-resume (label tidak bertabrakan).
  6. `undoTarget`: abaikan commit safety; setelah `/undo` sukses, simpan kursor sehingga `/undo` berikutnya menuju checkpoint `prompt` yang lebih tua dari kursor; prompt tanpa perubahan file tidak menggeser target. `/undo` mencetak "N file yang di-gitignore tidak dipulihkan" (hitung `git ls-files -o -i --exclude-standard`, dibatasi) dan `/help` menjelaskan semantiknya.
- **Dependency:** none
- **Acceptance Criteria (TDD):**
  - `test/cli/checkpoints.test.ts`: folder dengan 25.000 file kosong (atau batas diturunkan) → `onPromptStart` kembali < 2 s dan satu warning; checkpoint kedua tidak mencoba lagi.
  - `test/cli/checkpoints.test.ts`: `.env` dan `server.pem` ada di folder → tidak muncul di `git ls-tree` repo bayangan.
  - `test/cli/checkpoints.test.ts`: timeout git buatan meninggalkan `index.lock` → checkpoint berikutnya berhasil setelah lock basi dihapus.
  - `test/cli/checkpoints.test.ts`: edit v0→v1→v2 lalu `/undo` tiga kali → v1, v0, (tidak ada target lagi → pesan "no earlier checkpoint"); bukan v1, v2, v1.
  - `test/cli/chat.test.ts`: `/undo` menampilkan catatan file ter-ignore.
  - Resume sesi lalu prompt baru → label `prompt N+1`, tidak bentrok.
- **Estimasi:** 1,5 hari. Risiko: operasi git di Windows; jangan mengubah format ref lama (sesi lama harus tetap bisa di-undo).
- **Referensi ATM:** `FreeHand/src/freehand/snapshots.py` (undo sadar-konflik), `cline/sdk/packages/core/src/session/checkpoint-restore.ts`, `opencode/packages/core/src/session/revert.ts`, `opencode/packages/core/src/snapshot.ts` — hanya konsep.

### P0-7 — Front-end & durability fixes (web, telegram, replay, MCP, subagent, config)

- **Menangani:** BUG-06, BUG-13, BUG-14, BUG-17, BUG-18, BUG-19, BUG-20, BUG-23, BUG-24, BUG-36, BUG-37, BUG-39, BUG-40, BUG-41, BUG-42 + hardening web/telegram (BUG-44 dikerjakan di P0-3 karena berkas yang sama)
- **Tujuan:** Satu bug = satu test regresi. Task ini besar; kerjakan dalam empat potongan berurutan (web/telegram → replay/MCP → skills/config/tools → chat/sessions/review) dengan `bun test` hijau di tiap potongan.
- **Target Files:**
  - `src/cli/web.ts` (existing) — halaman inline `open()` :84-85 (tidak POST `resumeId`; `openWebSession` menerimanya :184-189), kredensial query `:293` (`=== opts.token`, header memakai `tokenEquals` :142), `decodeURIComponent` :377 dan :460, ask tanpa subscriber :211-222 (`pending`).
  - `src/cli/telegram.ts` (existing) — `getUpdates` :513.
  - `src/core/replay.ts` (existing) — `parseSessionLog` :76-90; `src/cli/session-store.ts` (existing) — `looksLikePath` :39, `loadSessionForChat` :159-179, `loadStoredSessionDir` :95 (perbaikan log non-atomik).
  - `src/mcp/client.ts` (existing) — `killTree` :60, `listTools` :160; `src/memory/mcp-provider.ts` (existing) — `killTree` :79, `listTools` :171.
  - `src/cli/subagent.ts` (existing, `isError` :69-70) dan `src/cli/session.ts` :579-660 (`runSubagentImpl`).
  - `src/review/reviewer.ts` (existing) — `cur.done = execute(...).finally(...)` :265; `src/review/digest.ts` (existing) :91-107.
  - `src/skills/frontmatter.ts` (existing) — `parseFrontmatter` :20-47; `src/skills/discover.ts` (existing) :91-110.
  - `src/config/load.ts` (existing) — `optNumber` :262-272 (tanpa batas atas).
  - `src/tools/shell.ts` (existing) — resolusi shell :100-127.
  - `src/cli/chat.ts` (existing) — parser slash :267-270; `src/cli/sessions.ts` (existing) — batas search :236-252.
  - Test: `test/cli/web.test.ts`, `test/cli/telegram.test.ts`, `test/core/replay.test.ts`, `test/cli/resume.test.ts`, `test/mcp/mcp.test.ts`, `test/cli/modes-subagent.test.ts`, `test/review/reviewer.test.ts`, `test/review/nudge-digest.test.ts`, `test/skills/discover.test.ts`, `test/config/config.test.ts`, `test/tools/shell.test.ts`, `test/cli/chat.test.ts`, `test/cli/sessions.test.ts` (semua existing).
- **Kontrak/Interface:**
  ```ts
  // src/core/replay.ts
  export interface ParseOptions { tolerant?: boolean }          // default false (strict; test lama tidak berubah)
  export type ParseResult = { ok: true; log: ParsedLog & { skipped?: number[] } } | { ok: false; error: string };
  // src/config/load.ts — batas atas semua *_timeout_s dan exit_timeout_s
  const MAX_TIMEOUT_S = 86_400;                                  // 0 tetap berarti "nonaktif"
  // src/cli/subagent.ts — SubagentOutcome.stopReason selain "end_turn" ⇒ isError + alasan di footer
  ```
- **Langkah Implementasi:**
  1. **Web/Telegram:** halaman `open()` melakukan `POST /api/sessions {resumeId}` dan memakai `sessionId` yang dikembalikan sebelum membuka `EventSource` (BUG-06); `decodeURIComponent` dibungkus try/catch → 400 (BUG-13); token query dibandingkan lewat `tokenEquals`; permintaan izin tanpa subscriber SSE otomatis `deny` setelah 120 s (BUG-24); resume lewat web/telegram hanya menerima id, bukan path (tolak `looksLikePath`); `getUpdates` memakai `AbortSignal.any([abortCtl.signal, AbortSignal.timeout(45_000)])` (BUG-20).
  2. **Replay/MCP:** `parseSessionLog(text, {tolerant:true})` melewati baris rusak dengan daftar `skipped` dan peringatan; `chat --resume`, `sessions`, web/ACP memakai mode tolerant, strict tetap default di test (BUG-14). `listTools` mengikuti `nextCursor` sampai habis (batas 20 halaman) di dua tempat (BUG-17). `killTree` POSIX: `SIGTERM` ke process group lalu `SIGKILL` setelah 2 s (BUG-18).
  3. **Subagent/review:** footer `[subagent: …, stopped: max_turn_requests]` + `isError: true` bila `stopReason !== "end_turn"` (BUG-19); `.catch(internalError)` pada `execute(...)` di reviewer (BUG-23); `digestHistory` memotong argumen `tool_call` (≥ 2000 char), mengganti blok `image` dengan `[image]`, dan membuang thinking (BUG-39).
  4. **Skills/config/tools:** `parseFrontmatter` mendukung block scalar `>`, `>-`, `|`, `|-` (kumpulkan baris berindentasi; `>` melipat); `checkSkillText` menolak deskripsi yang hanya indikator YAML (BUG-36). `optNumber` menerima `max`; terapkan `MAX_TIMEOUT_S` ke `max_timeout_s`, `connect_timeout_s`, `idle_timeout_s`, `verify.timeout_s`, `review.exit_timeout_s` (BUG-37). `bash.shell` berupa nama polos di-resolve lewat `which`; fallback ke `/bin/sh` memunculkan peringatan sesi + `doctor` (BUG-41).
  5. **Chat/sessions:** parser slash: `/kata args` dengan kata dikenal → pesan usage, kata tidak dikenal hanya "Unknown command" bila bukan path yang ada, case-insensitive (BUG-42; P1-9 menggantinya dengan registry); `sessions --search` mencetak `searched N of M sessions (skipped K > 50 MB)` ke stderr (BUG-40).
- **Dependency:** none (urut sebelum P1-1 untuk menghindari konflik merge)
- **Acceptance Criteria (TDD):** satu test per bug, di file yang tercantum:
  - `web.test.ts`: klik sesi tersimpan → POST `resumeId` terjadi; `GET /api/sessions/%E0%A4%A/events` → 400; ask tanpa subscriber → deny setelah timeout (fake timer); query token salah → 401.
  - `telegram.test.ts`: `getUpdates` yang menggantung diabort setelah 45 s (fake timer).
  - `replay.test.ts`: log dengan baris rusak di tengah → strict `ok:false`, tolerant `ok:true` + `skipped:[n]`.
  - `mcp.test.ts`: server fake dengan dua halaman `tools/list` → semua tool muncul; server yang mengabaikan SIGTERM terbunuh setelah grace.
  - `modes-subagent.test.ts`: child berhenti di `max_turn_requests` → hasil tool `isError` dan footer menyebut alasan.
  - `reviewer.test.ts`: `execute` yang melempar tidak menghasilkan unhandled rejection (`process.on("unhandledRejection")` spy).
  - `discover.test.ts`: `description: >` + baris berindentasi → deskripsi terlipat benar; deskripsi `>` saja ditolak.
  - `config.test.ts`: `idle_timeout_s = 99999999` → `ConfigError` yang menyebut batas 86400.
  - `chat.test.ts`: `/undo 2` → pesan usage (tidak dikirim ke model); `/tmp` yang ada sebagai path → diteruskan sebagai prompt; `/Undo` dikenali.
- **Estimasi:** 2,5 hari. Risiko: lingkup lebar; jangan menyentuh jalur ACP stdout.
- **Referensi ATM:** tidak ada (perbaikan internal).

### P0-8 — Secret-safety engine (redaksi sebelum serialisasi, regex linear, bentuk rahasia baru, mode file 0600)

- **Menangani:** BUG-30 (P1), BUG-33, BUG-34 + hardening A3 (mode file, env ingatan, episode capture, trust `$HOME`)
- **Tujuan:** Ekspor trajectory default (ShareGPT) benar-benar menutup rahasia berbentuk JSON/kutip; redaksi tidak bisa di-ReDoS; bentuk token vendor umum tertutup; berkas sensitif dibuat dengan izin ketat.
- **Target Files:**
  - `src/core/trajectory.ts` (existing) — `redactSecrets` :40-93 (regex lazy `[\w-]*?` di :61-64), `redactDeep` :94+, `toolResponse` :105-113, `toShareGpt` :115-171 (redaksi terakhir :155-159).
  - `src/cli/trajectory.ts` (existing) :73-86 (tulis `--out`).
  - `src/config/load.ts` (existing) — `writeConfig` :846-849; `src/core/session-log.ts` (existing) — `createFileSink` (±:183-218); `src/permissions/store.ts` (existing) :84; `src/config/trust.ts` (existing) :81-103; `src/cli/session.ts` — `outputs/` dir.
  - `src/core/fs-safe.ts` (dari P0-1) — dipakai untuk `atomicWriteFile({mode:0o600})`.
  - `src/memory/ingatan/provider.ts` (existing) — `onTurnEnd` :393-405 (episode capture); `src/memory/ingatan/cli-runner.ts` — `buildChildEnv` (selesai di P0-3).
  - `src/config/trust.ts` :41-55 dan `src/cli/trust.ts` (existing) — tolak mempercayai `$HOME` atau `/` tanpa `--force`.
  - `test/core/trajectory.test.ts`, `test/cli/trajectory.test.ts`, `test/config/trust.test.ts`, `test/memory/generic-mcp.test.ts` (existing); `test/core/redact-corpus.test.ts` **(new)**.
- **Kontrak/Interface:**
  ```ts
  // src/core/trajectory.ts
  export function redactSecrets(text: string): string;            // linear-time; panjang per pola dibatasi
  export function redactDeep<T>(value: T): T;                      // diekspor; string di mana pun, kunci bernama rahasia → REDACTED
  // src/core/fs-safe.ts (dari P0-1): aturan pembuatan berkas sensitif; POSIX saja, diabaikan di win32
  export const FILE_MODE = 0o600; export const DIR_MODE = 0o700;
  ```
- **Langkah Implementasi:**
  1. Kumpulkan korpus uji `test/core/redact-corpus.test.ts`: tiap bentuk dari BUG-34 (`ya29.`, `glpat-`, `sk_live_`, `npm_`, `SG.x.y`, URL webhook Slack, token bot Telegram, `Authorization: token x`, header `Cookie:`/`Set-Cookie:`, `curl -u user:pass`, `DB_PASS=`, Azure `AccountKey=`, `?key=`/`&sig=`) + kasus JSON-escaped dari BUG-30; untuk setiap bentuk: sebelum fix = gagal.
  2. Ubah `toShareGpt`/`toolResponse`: redaksi **sebelum** `JSON.stringify` (`redactSecrets(textOf(...))` untuk `content`, `redactDeep(args)` untuk `<tool_call>`), tanpa pass kedua atas JSON yang sudah di-escape.
  3. Tulis ulang regex nama=nilai: awalan `[\w-]{0,40}`, wajib batas kata atau `_`/`-` sebelum kata kunci, panjang nilai dibatasi; tambah tabel prefix vendor dan aturan header/URL-query/flag CLI.
  4. Test performa: `redactSecrets("a".repeat(200_000) + "token")` dan `"token_".repeat(20_000)` < 100 ms.
  5. Mode file: `writeConfig`, log sesi, `outputs/`, `permissions.json`, `trust.json`, `--out` trajectory dibuat 0600 (dir 0700) lewat `atomicWriteFile`/`mkdir({mode})`.
  6. Redaksi sebelum `captureEpisode` di `onTurnEnd` (pakai `redactSecrets` dari `core`); `karsa trust` menolak `$HOME` dan `/` kecuali `--force`.
- **Dependency:** P0-1 (untuk `atomicWriteFile`), P0-3 (filter env bersama)
- **Acceptance Criteria (TDD):**
  - `test/core/trajectory.test.ts`: sesi dengan `cat .env` (`DATABASE_PASSWORD="s3cr3t pass"`) dan `config.json` berisi `"api_key":"abcd1234efgh5678"` → `toShareGpt` **dan** `toMessagesDocument` tidak memuat nilai asli.
  - `test/core/redact-corpus.test.ts`: semua bentuk BUG-34 tertutup; bentuk yang tidak rahasia (kalimat biasa, hash git 40 hex) tidak ikut tertutup.
  - Performa: dua string adversarial < 100 ms (ukur dengan `performance.now()`, margin 5×).
  - `test/cli/trajectory.test.ts`: `--out` dibuat 0600 (POSIX); `test/config/config.test.ts`: `writeConfig` menghasilkan 0600 dan atomik.
  - `test/memory/generic-mcp.test.ts` atau `test/memory/mcp.test.ts`: episode capture menerima teks yang sudah diredaksi.
  - `test/config/trust.test.ts`: `setFolderTrusted($HOME)` ditolak tanpa `force`.
- **Estimasi:** 1,5 hari. Risiko: redaksi terlalu agresif merusak trajectory (jaga daftar false-positive di korpus); `chmod` tidak berlaku di Windows.
- **Referensi ATM:** `openclaw/src/security/external-content.ts` (pembungkus konten tak tepercaya, konsep), `zeroclaw/crates/zeroclaw-memory/src/threat.rs` (threat scan memori). Pola regex ditulis sendiri.

### P0-9 — `karsa setup` mempertahankan config

- **Menangani:** BUG-31 (P1)
- **Tujuan:** `karsa setup` (termasuk `--yes`) tidak lagi membuang `[compaction]`, `[mode]`, `[ui]`, `[subagent]`, `[telegram]`, `[verify]`, dan `[[llm.fallback]]`; config lama yang tidak valid tidak ditimpa diam-diam.
- **Target Files:**
  - `src/cli/setup.ts` (existing) — `buildConfig` :404-428 (hanya menyalin llm/limits/bash/memory/permissions/pricing/skills/review), `pickExtras` :431+, alur konfirmasi "Replace it?" (±:218-228).
  - `src/config/load.ts` (existing) — `toToml` :727-840, `writeConfig` :846-849.
  - `test/cli/setup.test.ts` (existing).
- **Kontrak/Interface:**
  ```ts
  function buildConfig(existing: Config | undefined, answers: LlmAnswers, memoryName: string, memorySettings: Record<string, Record<string, unknown>>): Config {
    // mulai dari { ...existing } lengkap; override hanya llm (provider/model/baseUrl/apiKeyEnv) dan memory
    // fallback: dipertahankan bila provider/model utama tidak berubah; bila provider berubah → tanyakan atau kosongkan dengan pesan
  }
  // CLI: karsa setup --force  (menimpa config lama yang tidak valid); tanpa --force → CliError yang menyebut baris/kunci rusak
  ```
- **Langkah Implementasi:**
  1. Test round-trip: config dengan SEMUA seksi → `setup --yes --model baru` → parse ulang → semua seksi non-LLM identik.
  2. Ubah `buildConfig` jadi spread penuh `existing` + override.
  3. Tulis `config.toml.bak` (atomik, 0600) sebelum menimpa; `--yes` tidak lagi menimpa tanpa backup.
  4. Config lama gagal validasi → hentikan dengan pesan jelas kecuali `--force` (backup tetap dibuat).
  5. Update README (bagian setup) dan CHANGELOG.
- **Dependency:** none (memakai `atomicWriteFile` dari P0-1 bila sudah ada; bila belum, `writeFile` + rename lokal)
- **Acceptance Criteria (TDD):**
  - `test/cli/setup.test.ts`: round-trip semua seksi (`[telegram] allowed_chat_ids`, `[verify] command`, `[subagent] enabled=false`, `[mode] default="parallel"`, `[compaction]`, `[ui] show_thinking`, `[[permissions.rules]]`, `[[llm.fallback]]`) tetap sama.
  - Config tidak valid + `--yes` → exit non-zero, file asli tidak berubah, tidak ada `.bak` baru yang menimpa; dengan `--force` → `.bak` berisi isi lama.
  - Ganti provider → fallback lama tidak dibawa diam-diam (ada pesan).
- **Estimasi:** 0,5 hari. Risiko: kecil.
- **Referensi ATM:** tidak ada (perbaikan internal).

### P0-10 — Docs sync

- **Menangani:** Daftar mismatch dokumentasi A1 §5 (README roadmap, PLAN stale, angka test)
- **Tujuan:** README/PLAN/CHANGELOG jujur terhadap kode setelah semua perbaikan Phase 0.
- **Target Files:**
  - `README.md` (existing) — roadmap ID :423-432 dan EN (±:846); bagian konfigurasi; keterbatasan (tidak ada `[mcp]`, tidak ada `ask_user`/plan/subagent v2/`tool_search`).
  - `docs/PLAN.md` (existing) — judul :1 ("v0.1, v0.2 dan v0.3"), tabel status :5-25, Batch B :107-124 (referensi `src/cli/ask-user.ts`, berkas yang tidak ada di repo), "Risiko" :792+ (klaim kompaksi tanpa panggilan model sudah usang), deskripsi tool (klaim batas "50KB" untuk grep/glob/ls; kode: 100 match / 16 KiB), arsitektur (`cli/registry.ts`, `checkpoints.ts`, `verify.ts`, `skill-snapshots.ts`, `trust.ts`, `notices.ts` belum tercantum), statistik test (1391/83 → angka hasil run baru).
  - `CHANGELOG.md` (existing) — rapikan `[Unreleased]` dan tambahkan entri Phase 0.
  - `docs/audit/` — tautkan dokumen audit dari README (opsional, satu baris).
- **Kontrak/Interface:** tidak ada kode. Tabel status PLAN menambah baris untuk setiap task P0-x yang selesai.
- **Langkah Implementasi:**
  1. Jalankan `bun test`, catat jumlah pass/file untuk menggantikan statistik lama.
  2. Perbarui tiap butir mismatch A1 §5 (1–10) satu per satu; jangan mengubah keputusan yang terkunci tanpa menandai bahwa itu superseded.
  3. Tambahkan bagian "Batasan yang diketahui" yang jujur (tanpa OS sandbox, POSIX baru diuji di Linux lewat Phase 0, adapter Anthropic belum diverifikasi dengan API asli bila memang belum).
  4. Pastikan README EN dan ID konsisten.
- **Dependency:** P0-1 … P0-9 (dikerjakan terakhir)
- **Acceptance Criteria (TDD/verifikasi):**
  - `grep -n "ask-user.ts" docs/PLAN.md` tidak lagi menyebutnya sebagai berkas yang ada; angka test di PLAN = angka `bun test` terakhir.
  - README memuat daftar celah (`ask_user`, plan mode, subagent v2, `[mcp]`, `tool_search`, hooks) di ID dan EN.
  - `bun test` hijau (tidak ada perubahan kode) dan tautan relatif di dokumen valid (`ls` setiap path yang disebut).
- **Estimasi:** 0,5 hari. Risiko: tidak ada.
- **Referensi ATM:** tidak ada.

---

## 4. Phase 1 — High-Impact Code Improvements & Quick-Win Engines

Tujuan: fondasi bersama (SessionHost), keandalan loop (arg-repair, loop guard, error terstruktur), integritas edit, hemat token (context hygiene), dan perluasan ekosistem (`[mcp]`, command markdown, `ask_user`, steering). Estimasi total ±32 hari-orang berurutan; dengan dua lane paralel (bagian 2.2) ±4–5 minggu kalender.

### P1-1 — SessionHost + pemecahan `openSession`

- **Menangani:** T1, T2 · E6.3 (bagian SessionHost) · hapus cast `web.ts:205`
- **Tujuan:** Satu tempat untuk jembatan izin, subscribe event, reviewer, steering, perintah, dan close; `openSession` (±600 baris) dipecah menjadi factory yang bisa diuji. Fondasi untuk P1-8…P1-11, P2-1, P2-2, P2-4.
- **Target Files:**
  - `src/cli/session.ts` (existing, 898 baris) — `openSession` :294-897: LLM chain :301-327, toolset :341-424, gate :426-452, `compactWith` :513-552, verify :554-577, subagent runner :579-660, checkpoints :662-682, `setMode` :817-838, review kit :735-804.
  - `src/cli/session-host.ts` **(new)** (tier cli); factory baru **(new)** (tier cli): `src/cli/session-llm.ts` (`buildLlmChain`), `src/cli/session-toolset.ts` (`buildToolset(mode)`), `src/cli/session-subagent.ts` (`buildSubagentRunner`), `src/cli/session-compaction.ts` (`buildCompactionSummarizer`), `src/cli/session-review.ts` (`buildReviewKit`).
  - Konsumen yang dimigrasi: `src/cli/chat.ts` (:148-213), `src/cli/web.ts` (:205-262, cast `undefined as unknown as Session` di :205), `src/cli/telegram.ts` (:450-470), `src/cli/acp.ts` (:462-500); `src/cli/review.ts` (existing, `startReviewer`).
  - `test/cli/session-host.test.ts` **(new)**, `test/cli/session-factories.test.ts` **(new)**; test lama `chat/web/telegram/acp/review/modes-subagent` (existing) harus tetap hijau.
- **Kontrak/Interface:**
  ```ts
  // src/cli/session-host.ts
  export interface HostTransport {
    ask: AskPermission;                                   // dari core/hooks.ts
    notice(message: string): void;                        // peringatan/ info review; di ACP → stderr
    emit(event: AgentEvent): void | Promise<void>;        // front-end merender sendiri
  }
  export interface HostFeatures { checkpoints: boolean; review: boolean; steering: boolean }
  export interface SessionHost {
    session: Session;
    prompt(text: string): Promise<PromptResult>;
    steer(text: string): void;                            // Agent.steer (agent.ts:285)
    followUp(text: string): Promise<PromptResult>;        // Agent.followUp (agent.ts:299)
    runCommand(name: string, args: string): Promise<CommandResult>;   // diisi P1-9
    close(): Promise<void>;                               // abort → review.finish (terbatas) → dispose → session.stop(); idempoten
  }
  export function createSessionHost(opts: { deps: CliDeps; loaded: LoadedConfig; session: Omit<SessionOptions, "ask" | "onWarning">; transport: HostTransport; features: HostFeatures }): Promise<SessionHost>;
  ```
- **Langkah Implementasi:**
  1. Kunci perilaku sekarang: jalankan `bun test`, simpan hasil; tambahkan test karakterisasi untuk `compactWith` (belum ada) dan runner subagent via `test/cli/modes-subagent.test.ts`.
  2. Pindahkan **tanpa perubahan perilaku** tiap blok `openSession` ke factory (satu factory per langkah, suite hijau di tiap langkah); `openSession` menjadi komposisi. `setMode` dihitung ulang murni dari `(tools, skills, providers)`.
  3. Implement `createSessionHost` dengan urutan close yang sama seperti `chat.ts`; satu helper `permissionBridge` bersama.
  4. Migrasi `chat.ts` dulu, lalu `telegram.ts`, lalu `web.ts` (hapus cast; `WebSession.host` bertipe `SessionHost`), terakhir `acp.ts` (tetap menulis stdout hanya lewat `src/cli/acp.ts`).
  5. Perbarui README bagian arsitektur dan PLAN (daftar modul baru).
- **Dependency:** none (disarankan setelah P0-6 dan P0-7 agar tidak konflik)
- **Acceptance Criteria (TDD):**
  - `test/cli/session-host.test.ts`: `close()` dipanggil dua kali aman; urutan abort → review.finish → dispose → stop terekam oleh spy; ask diteruskan ke transport; `steer` mengantre ke agent.
  - `test/cli/session-factories.test.ts`: `buildCompactionSummarizer` dengan LLM palsu menghasilkan ringkasan terstruktur + usage; `buildToolset("minimal")` hanya berisi tool `readOnly`.
  - Semua test lama chat/web/telegram/acp/review tetap hijau tanpa perubahan assertion; `grep -n "as unknown as Session" src/cli/web.ts` kosong.
  - `wc -l src/cli/session.ts` < 350.
- **Estimasi:** 4 hari. Risiko: tinggi untuk regresi perilaku; kerjakan sebagai urutan commit-able kecil dan jangan campur dengan fitur baru.
- **Referensi ATM:** `nanobot/nanobot/bus/queue.py`, `nanobot/nanobot/channels/base.py` (pola host/channel); `pi-mono/packages/coding-agent/src/core/agent-session.ts`.

### P1-2 — Tool-argument auto-repair + saran nama tool

- **Menangani:** E1.1
- **Tujuan:** Argumen tool yang salah bentuk tapi jelas maksudnya (angka/boolean sebagai string, array/objek yang di-stringify dua kali, `null` untuk opsional) diperbaiki sebelum eksekusi; nama tool yang salah ketik mendapat saran. Hemat satu putaran model per kesalahan.
- **Target Files:**
  - `src/core/args-repair.ts` **(new)** (tier core, murni).
  - `src/core/loop.ts` (existing) — `prepareCall` :604-674, tepat setelah cek `isPlainObject(call.args)` (:618) dan sebelum `describe`/gate (agar izin melihat args hasil perbaikan); pesan `Unknown tool` :607.
  - `src/core/index.ts` (existing) — export; `src/tools/util.ts` (existing, `validate` :23-37) tidak berubah.
  - `test/core/args-repair.test.ts` **(new)**; `test/core/loop.test.ts`, `test/core/tool-specs.test.ts` (existing).
- **Kontrak/Interface:**
  ```ts
  // src/core/args-repair.ts — schema = JsonSchema (TypeBox menghasilkan JSON Schema biasa; MCP juga)
  export interface RepairResult { args: Record<string, unknown>; repairs: string[] }   // ["limit:string->integer", "paths:json->array"]
  export function repairArgs(schema: JsonSchema, args: Record<string, unknown>): RepairResult;
  export function unknownArgNames(schema: JsonSchema, args: Record<string, unknown>): string[];
  export function suggestToolName(name: string, known: readonly string[]): string | undefined; // normalisasi huruf/`-`↔`_`/prefix `functions.`; hanya bila tepat satu kandidat
  ```
  Aturan: string→integer/number/boolean hanya pada posisi yang dideklarasikan skema; string JSON → array/objek hanya bila skema posisi itu mengharapkan kontainer; `"null"`/`null` dibuang untuk properti opsional; nilai yang ambigu dibiarkan dan dilaporkan error presisi oleh tool.
- **Langkah Implementasi:**
  1. Tabel golden test (input malformed → output + `repairs`).
  2. Implement `repairArgs` (rekursif, mengembalikan objek yang sama bila tak ada perubahan).
  3. Pasang di `prepareCall`: simpan `repairs` pada `PreparedCall`; setelah eksekusi, tambahkan ke `ToolResult.details.repairs` (UI/log; tidak masuk teks model → hemat token). Args hasil perbaikan dipakai untuk `describe`, gate, `execute`, dan entry log `tool/call` tetap menyimpan args asli model.
  4. `Unknown tool: X` → `Unknown tool: X. Did you mean Y?` bila `suggestToolName` menemukan satu kandidat, selain itu daftar nama tool.
  5. Argumen tak dikenal pada tool bawaan: tambahkan satu baris `[ignored unknown argument(s): x. Valid: a, b]` ke hasil.
- **Dependency:** none
- **Acceptance Criteria (TDD):**
  - `test/core/args-repair.test.ts`: `{limit:"42"}`→`42`; `{replaceAll:"true"}`→`true`; `{edits:"[{\"oldText\":\"a\",\"newText\":\"b\"}]"}`→array; properti bertipe `string` yang berisi JSON tidak diubah; `{path:null}` untuk opsional dibuang; `"abc"` untuk integer tetap ditolak tool dengan pesan jelas.
  - `test/core/loop.test.ts`: call dengan args ber-string-angka sukses dan `result.details.repairs` terisi; log `tool/call` memuat args asli; `Unknown tool: raed` → saran `read`.
  - Replay sesi berisi call yang diperbaiki menghasilkan history sama.
- **Estimasi:** 1 hari. Risiko: salah menafsirkan string literal; dijaga aturan posisi-skema.
- **Referensi ATM:** `hermes-agent/tools/arg_coercion.py`, `hermes-agent/tools/arg_validation.py`, `oh-my-pi/packages/ai/src/utils/validation.ts`, `pi-mono/packages/schema/src/coerce.ts`.

### P1-3 — Loop guard v2

- **Menangani:** E1.2
- **Tujuan:** Deteksi siklus A-B-A-B, spiral error, dan hasil identik tanpa kemajuan; eskalasi advisory → strong → (opsional) berhenti. Menggantikan `countRepeat` yang hanya mengenali panggilan identik berurutan.
- **Target Files:**
  - `src/core/loop-guard.ts` **(new)** (tier core).
  - `src/core/loop.ts` (existing) — hapus/ganti `REPEAT_*`, `stableStringify`, `countRepeat`, `withRepeatReminder` :99-135, `LoopEnv.repeatGuard` (:63-65 area), pemanggil di `prepareCall` :625, `evaluateCall` :724-731, `processCallsParallel` :735-760.
  - `src/core/types.ts` (existing) — `AgentLimits` tambah `loopGuard?`; `src/config/load.ts` (existing) — `parseLimits` :405-418; `src/core/agent.ts` (existing) — `ResolvedLimits`.
  - `test/core/loop-guard.test.ts` (existing, assertion lama tetap berlaku untuk mode advisory), `test/config/config.test.ts`.
- **Kontrak/Interface:**
  ```ts
  export type GuardVerdict =
    | { kind: "none" }
    | { kind: "remind"; text: string }        // ditambahkan ke hasil (perilaku lama)
    | { kind: "stub"; text: string }          // hasil identik ≥512 char diganti stub (hemat token)
    | { kind: "stop"; reason: string };       // LoopOutcome { stopReason: "max_turn_requests", detail: "loop_detected" }
  export interface LoopGuard { observe(call: { name: string; args: unknown }, result: ToolResult): GuardVerdict; reset(): void }
  export function createLoopGuard(opts: { mode: "advisory" | "strict"; progressTools: ReadonlySet<string>; exempt: ReadonlySet<string> }): LoopGuard;
  // TOML: [limits] loop_guard = "advisory" | "strict"   (default advisory)
  ```
  Detektor: (1) kegagalan identik (peringatan di 2, tegas di 5, di-reset oleh mutasi sukses `write`/`edit`/`bash` exit 0), (2) beda argumen tapi gagal terus pada satu tool (3 → peringatan; 8 → stop di strict), (3) hasil identik tanpa progres pada tool baca (2/5), (4) identik berurutan (3 dan 8, perilaku lama), (5) siklus periode 2–4 dengan ≥3 putaran, (6) unknown-tool berturut-turut, (7) hasil identik ≥512 char → stub. Sidik jari menormalkan digit (id/timestamp). `todo` dan `subagent_status` dikecualikan.
- **Langkah Implementasi:**
  1. Test gagal untuk tiap detektor (urutan panggilan palsu lewat `toolCallTurn`).
  2. Implement guard murni (hash FNV-1a atas JSON kanonik; tanpa `node:crypto`).
  3. Ganti pemanggil di loop; di jalur paralel, umpankan hasil dalam urutan call setelah batch selesai.
  4. Parse `[limits] loop_guard`; default `advisory` = perilaku lama + detektor baru hanya memberi `remind`/`stub`; `strict` mengaktifkan `stop`.
  5. Pesan berorientasi aksi (diagnosis kecil, jalur absolut, laporkan blocker).
- **Dependency:** none
- **Acceptance Criteria (TDD):** di `test/core/loop-guard.test.ts`:
  - A-B-A-B-A-B (3 putaran) → `remind`; kegagalan `bash` sama berulang dengan argumen berbeda sedikit → peringatan di ke-3.
  - `write` sukses di antara dua kegagalan identik → penghitung di-reset.
  - Dua hasil `read` identik ≥512 char → hasil kedua berupa stub yang menyebut tool dan args singkat.
  - `strict`: spiral 8 kegagalan → `stopReason max_turn_requests` + `detail "loop_detected"`; `advisory` tidak pernah menghentikan.
  - Test lama (3x/4x identik, `todo` tak terhitung) hijau tanpa perubahan.
- **Estimasi:** 2 hari. Risiko: false positive pada polling; gunakan daftar exempt dan reset oleh steering user.
- **Referensi ATM:** `hermes-agent/agent/tool_guardrails.py`, `hermes-agent/agent/repetition_guard.py`, `oh-my-pi/packages/ai/src/utils/tool-call-loop-guard.ts`.

### P1-4 — Edit engine v2 (unifikasi + tier chain)

- **Menangani:** E2.2 · T7
- **Tujuan:** Satu jalur kode untuk edit tunggal dan multi; tier pencocokan deterministik T0–T4; kesalahan yang menolong model (nomor baris, petunjuk baris terdekat) tanpa pernah menerapkan edit berdasarkan skor kemiripan.
- **Target Files:**
  - `src/tools/edit-match.ts` **(new)** (tier tools) — mesin pencocokan murni.
  - `src/tools/edit.ts` (existing, 407 baris) — jalur lama :241-318 vs multi :320-404, `toLFWithMap` :45-59, fuzzy indent :95-157, laporan :258-291.
  - `test/tools/edit.test.ts` (existing, 19 test), `test/tools/edit-property.test.ts` **(new)**.
- **Kontrak/Interface:**
  ```ts
  // src/tools/edit-match.ts
  export type Tier = "exact" | "lf" | "typographic" | "trailing-ws" | "indent";
  export type MatchResult =
    | { ok: true; start: number; end: number; tier: Tier; startLine: number }       // offset di konten ASLI
    | { ok: false; reason: "not_found"; hint?: string }                              // hint: 3 baris terdekat (hanya untuk pesan)
    | { ok: false; reason: "ambiguous"; lines: number[] };                           // tier pertama yang kena menentukan; >1 hit = error, tanpa fall-through
  export function matchEdit(content: string, oldText: string, opts?: { replaceAll?: boolean }): MatchResult[]; // satu entri per hit bila replaceAll
  // edit tool: parameter baru `replaceAll?: boolean` (hanya tier T0–T2); `edits[]` tetap
  ```
  T2 = normalisasi tipografi 1:1 (kutip lengkung, em/en dash, NBSP/spasi lebar) sehingga offset terjaga. Hasil tool menambahkan potongan konteks pasca-edit (±3 baris, maks 12). Penghitung gagal per path (di closure tool): kegagalan ke-2 menyertakan kutipan wilayah terdekat; ke-4 menyarankan `read` ulang / `write`.
- **Langkah Implementasi:**
  1. Test properti/golden sebelum refactor (CRLF/BOM/campuran, offset fuzzy) pada kode **lama**; harus hijau.
  2. Normalisasi `{oldText,newText}` menjadi `edits[1]`, hapus jalur lama; test lama tetap hijau.
  3. Implement `matchEdit` tier demi tier dengan test per tier.
  4. Tambah `replaceAll`, snippet konteks, penghitung gagal.
  5. Dokumentasikan tier di deskripsi tool secara singkat (hemat token).
- **Dependency:** P0-1
- **Acceptance Criteria (TDD):** `test/tools/edit.test.ts` + `edit-property.test.ts`:
  - Kutip lengkung `“x”` di file vs `"x"` di `oldText` → match tier `typographic`; NBSP; trailing whitespace; tab vs spasi (indent) masing-masing satu test.
  - `oldText` yang cocok di 2 tempat → error menyebut kedua nomor baris; tidak ada yang berubah.
  - Baris yang tidak diedit mempertahankan byte aslinya (CRLF/BOM/campuran).
  - `replaceAll:true` mengganti semua kemunculan eksak; ditolak bila hanya cocok di tier `indent`.
  - 2 kegagalan beruntun pada path yang sama → pesan kedua memuat kutipan; replay tidak terpengaruh (hasil tool dicatat apa adanya).
- **Estimasi:** 3 hari. Risiko: regresi offset; jangan menambah tier berbasis kemiripan (ditolak).
- **Referensi ATM:** `opencode/packages/core/src/tool/plugin/edit.ts`, `oh-my-pi/crates/edit/src/fuzzy.rs`, `Roo-Code/src/core/tools/ApplyDiffTool.ts`.

### P1-5 — FileState tracker + CAS

- **Menangani:** E2.3
- **Tujuan:** Menolak menimpa file yang belum pernah dibaca sesi ini atau yang berubah di disk sejak dibaca; mencegah edit buta atas perubahan user/proses lain.
- **Target Files:**
  - `src/core/file-state.ts` **(new)** (tier core) — interface + implementasi (hash `sha1` dari `node:crypto`).
  - `src/tools/index.ts` (existing, `createTools` :27-40; opsi baru `fileState?`), `src/tools/read.ts` (existing, baca :60-100 → `recordRead`), `src/tools/edit.ts`, `src/tools/write.ts` (cek sebelum tulis; stat ulang sebelum rename).
  - `src/cli/session.ts` (existing, `createTools` :341-352) — satu store per sesi; `src/cli/acp.ts` (existing, `clientReadTool` :226, `clientWriteTool` :272) — jalur delegasi klien memakai konten dari klien dan `recordRead` dengan hash teks yang dikembalikan.
  - `test/core/file-state.test.ts` **(new)**, `test/tools/edit.test.ts`, `test/tools/write.test.ts`, `test/tools/read.test.ts`, `test/cli/acp-delegation.test.ts` (existing).
- **Kontrak/Interface:**
  ```ts
  export type FileStatus = "fresh" | "unread" | "stale";
  export interface FileStateStore {
    recordRead(path: string, stat: { mtimeMs: number; size: number }, hash: string): void;
    recordWrite(path: string, stat: { mtimeMs: number; size: number }, hash: string): void; // tulisan agen sendiri = fresh
    check(path: string, current: { mtimeMs: number; size: number; hash?: string }): FileStatus;
  }
  export function createFileStateStore(): FileStateStore;
  ```
  Aturan: `edit`/`write` atas file yang **ada** dan `unread` → error "baca dulu"; `stale` → "file berubah sejak dibaca, baca ulang"; file baru tidak terpengaruh; setelah resume, status mulai kosong (model membaca ulang, biaya satu `read`).
- **Langkah Implementasi:**
  1. Test gagal: baca → ubah file di luar → `edit` ditolak; `write` atas file ada tanpa baca ditolak; file baru lolos.
  2. Implement store (kunci = path kanonik dari `fs-safe.lockKey`).
  3. Hubungkan `read` (rekam hash konten penuh bila file ≤ batas; untuk `offset/limit` rekam hash seluruh isi yang dibaca dari disk), `edit`, `write`; stat ulang tepat sebelum rename di `atomicWriteFile` callback.
  4. ACP delegasi: bila klien memegang fs, gunakan konten klien; jangan memblokir tulis klien.
  5. Pesan error singkat dan bisa ditindaklanjuti; dokumentasikan di README.
- **Dependency:** P0-1, P1-4
- **Acceptance Criteria (TDD):**
  - `test/tools/edit.test.ts`: modifikasi eksternal antara read dan edit → error yang menyebut "read it again"; tanpa modifikasi → sukses; edit kedua langsung setelah edit pertama (tanpa read ulang) → sukses (`recordWrite`).
  - `test/tools/write.test.ts`: overwrite file ada tanpa read → error; file baru → sukses.
  - `test/cli/acp-delegation.test.ts`: tool klien tidak terblokir oleh store.
  - Test lama yang menulis tanpa read perlu helper `readFirst()` di `test/tools/helpers.ts` (existing).
- **Estimasi:** 2 hari. Risiko: friksi ke model (satu `read` ekstra); beri pesan jelas dan ukur dengan `karsa eval` (P2-6) nanti.
- **Referensi ATM:** `Roo-Code/src/core/context-tracking/FileContextTracker.ts`, `oh-my-pi/crates/edit/src/store.rs` (desain CAS penuh adalah milik Karsa; tidak ada referensi yang melakukannya).

### P1-6 — Context hygiene engine

- **Menangani:** E3.2, bagian E3.3 · T9
- **Tujuan:** Output tool lama tidak ikut terkirim penuh di setiap request; ambang pemangkasan bergerak per chunk besar agar cache jarang pecah; `keepRecent` berbasis token; ringkasan boleh memakai model murah.
- **Target Files:**
  - `src/core/prune.ts` **(new)** (tier core, murni).
  - `src/core/loop.ts` (existing) — salinan request keluar di `streamModel` (±:482) memanggil `pruneForRequest`.
  - `src/core/compaction.ts` (existing) — `compactionSplitIndex` :127-131 → varian berbasis token; `estimateMessagesChars` :110.
  - `src/tools/read.ts` (existing :60-100) — spill output penuh ke `outputs/<callId>.txt` seperti `bash.ts` :178.
  - `src/config/load.ts` (existing) — `CompactionConfig` :60-67, `parseCompaction` :570-587: `keep_recent_tokens`, `model`, `prune`.
  - `src/cli/session.ts` / `src/cli/session-compaction.ts` (dari P1-1) — `compactWith` memakai `[compaction] model` (mewarisi fallback chain; P1-12).
  - `test/core/prune.test.ts` **(new)**, `test/core/compaction.test.ts`, `test/tools/read.test.ts`, `test/llm/cache-prefix.test.ts` (dari P0-2).
- **Kontrak/Interface:**
  ```ts
  // src/core/prune.ts
  export interface PruneSettings {
    enabled: boolean;
    protectAssistantTurns: number;   // 3
    softTrimChars: number;           // 4000: head+tail, sisanya diganti penanda
    hardClearFraction: number;       // 0.5: bila konteks terakhir ≥ 50% jendela, hasil lama diganti stub
    chunkTokens: number;             // 8000: batas pemangkasan hanya maju kelipatan chunk
    spillPath?: (toolCallId: string) => string | undefined;   // mis. <session>/outputs/<id>.txt
  }
  export function pruneForRequest(messages: readonly Message[], s: PruneSettings, ctx: { contextWindow?: number; lastCallTokens?: number }): Message[];
  // stub: `[tool result cleared: <tool> <bytes> bytes; full output: <path>]`
  // TOML: [compaction] prune = true, keep_recent_tokens = 20000, model = "<id>"
  ```
- **Langkah Implementasi:**
  1. Test gagal untuk determinisme dan monotonisitas batas (sejarah yang sama → keluaran identik; menambah satu pesan kecil tidak menggeser batas).
  2. Implement `pruneForRequest` (tidak memutasi input; ID panggilan/hasil tetap berpasangan).
  3. Terapkan pada salinan request di loop (history/log/replay tidak berubah → replay exact).
  4. `read` menyimpan output penuh ke berkas bila terpotong dan menyebut path di hasil.
  5. Cut point kompaksi berbasis token (akumulasi mundur dari ujung, tidak memisah pasangan call/result); `[compaction] model` memilih klien ringkasan.
  6. Ukur dengan test prefix P0-2: pemangkasan hanya mengubah prefix saat batas chunk berpindah.
- **Dependency:** P0-2, P0-5
- **Acceptance Criteria (TDD):**
  - `test/core/prune.test.ts`: output deterministik; 3 giliran asisten terakhir tidak pernah dipangkas; hasil > 4000 char lama → head+tail; konteks ≥ 50% → stub bertuliskan path spill.
  - `test/llm/cache-prefix.test.ts`: untuk 10 call berturut-turut, jumlah perubahan prefix ≤ 1 per chunk; selain itu prefix identik.
  - `test/core/compaction.test.ts`: cut berbasis token tidak memisah tool call dari hasilnya; `keep_recent_tokens` dihormati.
  - Replay semua skenario menghasilkan `Message[]` identik (pemangkasan tak pernah masuk log).
- **Estimasi:** 4 hari. Risiko: model melakukan `read` ulang setelah stub (biaya kecil); bug off-by-one pada pasangan tool call/result (dijaga test).
- **Referensi ATM:** `oh-my-pi/packages/agent/src/compaction/pruning.ts`, `pi-mono/packages/coding-agent/src/core/session-manager.ts`, `pi-mono/packages/coding-agent/src/core/tools/output-accumulator.ts`, `openclaw/docs/concepts/session-pruning.md`, `openclaw/src/agents/embedded-agent-runner/tool-result-truncation.ts`, `pi-mono/packages/coding-agent/src/core/compaction/compaction.ts`, `deepseek-harness/packages/compaction/compaction-basic/README.md`.

### P1-7 — Memory engine (recall per prompt, flush sebelum kompaksi, reconnect)

- **Menangani:** E3.4, E3.5 · BUG-38 · hardening ingatan
- **Tujuan:** Memori jangka panjang dipakai tanpa menunggu model memanggil `recall`: blok recall per prompt dengan anggaran token dan ledger id yang sudah disajikan; fakta penting disimpan sebelum kompaksi membuang pesan; koneksi ingatan pulih otomatis.
- **Target Files:**
  - `src/core/hooks.ts` (existing :61-64) — `ContextProvider.scope?: "session" | "prompt"`; `Hooks.beforeCompaction?` (tambahan opsional, :36-57).
  - `src/core/agent.ts` (existing) — blok konteks :326-349 (tambahkan blok `scope:"prompt"` ke setiap pesan user baru, ikut tercatat di entry `user/message` → replay exact); `src/core/loop.ts` `tryCompact` :287-315 dan `agent.compactNow` :196-231 memanggil `beforeCompaction`.
  - `src/memory/types.ts` (existing :22-47) — `MemorySession.flush?(dropped, signal)`; `src/memory/ingatan/provider.ts` (existing, :339-374 `callTool`, :393-405 `onTurnEnd`), `src/memory/ingatan/mcp.ts` (existing :195-262, reconnect), `src/memory/ingatan/brief.ts`.
  - `src/cli/session.ts` — komposisi hook (`beforeCompaction` → `memory.flush`, batas 20 s).
  - `test/memory/mcp.test.ts`, `test/memory/guidance.test.ts`, `test/core/compaction.test.ts`, `test/core/conversation.test.ts` (existing); fixtures server ingatan palsu di `test/memory/fixtures/` dan `test/memory/sandbox.ts` (existing).
- **Kontrak/Interface:**
  ```ts
  // core/hooks.ts
  export interface ContextProvider { scope?: "session" | "prompt"; blocks(query?: string): Promise<string[]> }   // prompt-scope menerima teks user
  export interface Hooks { /* … */ beforeCompaction?(dropped: Message[], signal: AbortSignal): Promise<void> }  // terbatas waktu; kegagalan tidak memblokir kompaksi
  // TOML: [memory.ingatan] auto_recall = true, recall_budget_tokens = 1200, directive_capture = true
  ```
  Ledger id tersaji per sesi dikirim sebagai `skip_served` ke tool recall; direktif ("remember:", "ingat ya") di teks user diteruskan ke tool `remember` bila server menawarkannya.
- **Langkah Implementasi:**
  1. Test gagal: server ingatan palsu menghitung panggilan recall per prompt.
  2. Tambah `scope`/`beforeCompaction` (opsional, kompatibel mundur).
  3. Provider ingatan mengimplementasi recall per prompt (anggaran token = potong hasil), ledger, dan `flush` (satu run memori-saja yang dibatasi 20 s memanggil `remember` untuk fakta dari pesan yang dibuang).
  4. Reconnect sekali pada error tutup/EPIPE/ECONNRESET lalu ulangi panggilan; peringatan sekali.
  5. Anotasi tool dari server menggantikan nama tool yang di-hardcode untuk `readOnly`/`irreversible` (`provider.ts` ±:370-372).
  6. Redaksi sebelum `captureEpisode` sudah ada dari P0-8; jangan duplikasi.
- **Dependency:** P0-5, P0-8 (disarankan P1-1)
- **Acceptance Criteria (TDD):**
  - `test/memory/mcp.test.ts`: dua prompt → dua panggilan recall; panggilan kedua memuat id dari yang pertama di `skip_served`; blok recall tercatat di entry `user/message`.
  - `test/core/compaction.test.ts`: `beforeCompaction` dipanggil dengan pesan yang dibuang; bila melempar atau timeout, kompaksi tetap jalan.
  - `test/memory/mcp.test.ts`: server dimatikan di tengah sesi → panggilan berikutnya sukses setelah satu reconnect; kegagalan kedua → pesan jelas.
  - Resume menghasilkan history yang sama (blok recall bagian dari pesan user yang di-log).
- **Estimasi:** 3 hari. Risiko: biaya token recall (anggaran + opsi `auto_recall=false`); jangan menambah string `ingatan` di luar `src/memory/ingatan/` dan `src/memory/index.ts`.
- **Referensi ATM:** `ingatan0-mem/src/ingatan/integrations/claude_code/hooks.py`, `ingatan0-mem/src/ingatan/search/assemble.py`, `ingatan0-mem/src/ingatan/episodes/directives.py`, `openclaw/src/auto-reply/reply/memory-flush-plan.ts`, `nanobot/nanobot/templates/agent/consolidator_archive.md`.

### P1-8 — `[mcp]` config untuk semua front-end

- **Menangani:** E5.1
- **Tujuan:** `chat`, `run`, `serve`, `telegram` (selain `acp`) bisa memakai server MCP dari config; kegagalan satu server tidak menggagalkan sesi.
- **Target Files:**
  - `src/config/load.ts` (existing) — `Config` :98-124, tambah `McpConfig`; parser baru `parseMcp`; `toToml` :727-840.
  - `src/mcp/client.ts` (existing) — `connectMcpServers` :215, `ConnectOptions` :41, `McpServerInput`; opsi `trustAnnotations`.
  - `src/cli/mcp-config.ts` **(new)** (tier cli) — gabung server user + server proyek tepercaya → `McpServerInput[]`.
  - `src/config/paths.ts` (existing) — tambah `projectMcpPath(cwd)` (`<cwd>/.agents/mcp.toml`).
  - `src/cli/session.ts` / `src/cli/session-toolset.ts` (dari P1-1) — `extraTools` dari config; `src/cli/doctor.ts` (existing :62-69) — cek keberadaan command.
  - `test/config/mcp-config.test.ts` **(new)**, `test/mcp/mcp.test.ts` (existing), `test/cli/doctor.test.ts`, `test/mcp/fake-server.ts` (existing).
- **Kontrak/Interface:**
  ```toml
  [mcp]
  enabled = true
  [mcp.servers.docs]          # stdio
  command = "npx"; args = ["-y", "some-mcp-server"]; env = { LOG = "1" }
  timeout_s = 60
  [mcp.servers.remote]        # http/sse
  url = "https://example.test/mcp"; transport = "http"   # "stdio" | "http" | "sse"
  enabled = true
  ```
  ```ts
  export interface McpServerConfig { command?: string; args?: string[]; env?: Record<string,string>; url?: string; transport?: "stdio"|"http"|"sse"; enabled?: boolean; timeoutS?: number }
  export interface McpConfig { enabled: boolean; servers: Record<string, McpServerConfig> }
  ```
  Server dari `<home>/config.toml` = dipercaya (anotasi dipakai); server dari `<project>/.agents/mcp.toml` hanya di folder tepercaya (`src/config/trust.ts`); server dari ACP = tidak dipercaya anotasinya (P0-4).
- **Langkah Implementasi:**
  1. Test config (parse, `rejectUnknown`, round-trip `toToml`).
  2. `cli/mcp-config.ts` menyusun input; koneksi paralel dengan timeout 35 s per server; kegagalan → warning, sesi lanjut.
  3. Hubungkan ke `openSession` untuk semua front-end (lewat `SessionHost`/factory toolset); tool tampil sebagai `mcp__<server>__<tool>`; agen review tidak pernah mendapatkannya (aturan lama).
  4. `doctor` mencantumkan server dan peringatan command hilang.
  5. README (ID+EN) + contoh config.
- **Dependency:** P1-1 (atau wiring per front-end), P0-4
- **Acceptance Criteria (TDD):**
  - `test/mcp/mcp.test.ts`: dengan `[mcp.servers.fake]` (fake-server) sesi chat/run/serve/telegram mendaftar `mcp__fake__<tool>`.
  - Folder tidak tepercaya: server dari `.agents/mcp.toml` diabaikan dengan peringatan; folder tepercaya: dimuat.
  - Satu server gagal start → sesi tetap terbuka, warning memuat nama server.
  - `test/config/mcp-config.test.ts`: kunci tak dikenal ditolak; `transport` tidak valid ditolak.
- **Estimasi:** 2,5 hari. Risiko: eksekusi proses dari config proyek (hanya folder tepercaya; dokumentasikan).
- **Referensi ATM:** `picoclaw/pkg/config/config.go`, `pi-mono/packages/coding-agent/docs/mcp.md`.

### P1-9 — Command registry + slash command markdown

- **Menangani:** E6.1 · perbaikan penuh BUG-42
- **Tujuan:** Perintah slash dari registry (bukan rantai `if`), perintah buatan user dari file markdown, dan perintah yang sama tersedia di chat/telegram/web/ACP.
- **Target Files:**
  - `src/skills/commands.ts` **(new)** (tier skills) — loader + expander (memakai `parseFrontmatter` dari `src/skills/frontmatter.ts` (existing)).
  - `src/cli/commands.ts` **(new)** (tier cli) — registry built-in (`/help /exit /quit /compact /undo /checkpoints /sessions /mode /plan …`) + perintah user; menggantikan rantai `if` `src/cli/chat.ts` :227-263 dan `src/cli/telegram.ts` :231-285.
  - `src/config/paths.ts` (existing) — `commandsDir(home)` dan `projectCommandsDir(cwd)` (`<cwd>/.agents/commands`).
  - `src/acp/updates.ts` (existing) / `src/acp/server.ts` (existing) — `available_commands_update`; `src/cli/web.ts` (existing) — endpoint perintah.
  - `test/skills/commands.test.ts` **(new)**, `test/cli/commands.test.ts` **(new)**, `test/cli/chat.test.ts`, `test/cli/telegram.test.ts`, `test/cli/acp.test.ts`.
- **Kontrak/Interface:**
  ```ts
  // src/skills/commands.ts
  export interface CommandDef { name: string; description: string; argumentHint?: string; body: string; source: "user" | "project" }
  export function loadCommands(dirs: { user?: string; project?: string }): { defs: CommandDef[]; warnings: string[] };
  export function expandCommand(def: CommandDef, args: string): string;   // $ARGUMENTS, $1..$9, ${@}; args tidak di-expand ulang; tanpa interpolasi !bash
  // src/cli/commands.ts
  export interface BuiltinCommand { name: string; description: string; run(args: string, host: SessionHost): Promise<CommandResult> }
  export type CommandResult = { kind: "handled"; output?: string } | { kind: "prompt"; text: string } | { kind: "exit" };
  ```
  Nama: `[a-z0-9][a-z0-9_-]{0,39}`; built-in selalu menang; file maks 20.000 char; folder proyek hanya bila tepercaya. Teks hasil ekspansi masuk history sebagai pesan user biasa (replay exact, tanpa tipe event baru).
- **Langkah Implementasi:**
  1. Test loader/expander (frontmatter `description`, `argument-hint`, placeholder, nama bentrok, file terlalu besar).
  2. Registry built-in; migrasi `chat.ts` dan `telegram.ts` ke registry (perilaku sama; perbaikan BUG-42 sempurna).
  3. `SessionHost.runCommand` memanggil registry; web mendapat `GET /api/commands`.
  4. ACP: kirim `available_commands_update` setelah `session/new|load`; `session/prompt` yang diawali `/nama` diekspansi.
  5. Sertakan contoh `review.md` di README (bukan di kode).
- **Dependency:** P1-1
- **Acceptance Criteria (TDD):**
  - `<home>/commands/review.md` (dengan `$ARGUMENTS`) → `/review src/a.ts` mengirim teks terekspansi sebagai prompt di chat, telegram, web.
  - ACP: setelah `session/new`, klien menerima `available_commands_update` yang memuat built-in + `review`; prompt `/review x` diekspansi.
  - Built-in tidak bisa ditimpa file; command proyek diabaikan di folder tidak tepercaya.
  - `/help` terbentuk dari registry (test snapshot).
- **Estimasi:** 1,5 hari. Risiko: kecil.
- **Referensi ATM:** `pi-mono/packages/coding-agent/src/core/prompt-templates.ts`, `FreeHand/src/freehand/usercommands.py`, `Roo-Code/src/services/command/commands.ts`, `agent-client-protocol/docs/protocol/v1/slash-commands.mdx`.

### P1-10 — `ask_user` + plan mode

- **Menangani:** E1.4, E1.5 (PLAN 7b/7c)
- **Tujuan:** Model bisa bertanya kepada user lewat tool terstruktur; plan mode benar-benar menolak perubahan di gate (bukan sekadar prompt).
- **Target Files:**
  - `src/core/hooks.ts` (existing) — tipe `AskUser`, `AskUserRequest`, `AskUserAnswer` (dipakai bersama tools dan cli).
  - `src/tools/ask-user.ts` **(new)** (tier tools); `src/tools/index.ts` (existing, :27-40; tidak ditambah otomatis — dirangkai `cli`).
  - `src/permissions/policy.ts` (existing, `evaluate` :95-154, `PolicyContext`) dan `src/permissions/gate.ts` (existing) — flag `planMode` (tolak `write`, `edit`, bash non-read-only, `skill_manage`, tool MCP non-`readOnly`).
  - `src/cli/session-host.ts` (dari P1-1) — `session.setPlanMode(on)`; `src/cli/commands.ts` (P1-9) — `/plan`, `/plan off`; `src/cli/chat.ts`, `src/cli/web.ts`, `src/cli/telegram.ts`, `src/acp/server.ts` (elicitation bila diiklankan klien; fallback `request_permission`).
  - `test/tools/ask-user.test.ts` **(new)**, `test/permissions/gate.test.ts`, `test/cli/chat.test.ts`, `test/acp/server.test.ts` (existing).
- **Kontrak/Interface:**
  ```ts
  // core/hooks.ts
  export interface AskUserRequest { question: string; options?: { id: string; label: string }[]; allowFreeText?: boolean }
  export type AskUserAnswer = { kind: "option"; id: string } | { kind: "text"; text: string } | { kind: "cancelled" };
  export type AskUser = (req: AskUserRequest, signal: AbortSignal) => Promise<AskUserAnswer>;
  // src/tools/ask-user.ts
  export const ASK_USER_TOOL = "ask_user";
  export function createAskUserTool(ask: AskUser | undefined): Tool;   // undefined (run/unattended) → isError "no interactive user is available; decide yourself or report the blocker"
  // permissions: PolicyContext.planMode?: boolean → Verdict deny, reason "plan mode: describe the plan; do not change anything"
  ```
- **Langkah Implementasi:**
  1. Test gagal: gate menolak write/edit/bash mutating saat `planMode`; `ask_user` dijawab, dibatalkan, dan tanpa interaksi.
  2. Implement tipe + tool; `ask_user` `readOnly: true`, ada di `defaultAllowTools`; satu pertanyaan per panggilan, maksimal 6 opsi.
  3. Transport: chat (prompt terminal), web (event SSE + POST jawaban), telegram (balasan teks/angka), ACP (elicitation bila ada, jika tidak `request_permission` dengan opsi).
  4. Plan mode: `Session.setPlanMode`, tool `todo` tetap boleh; keluar dari plan mode lewat `/plan off`.
  5. Dokumentasi + update PLAN 7b/7c menjadi "terimplementasi".
- **Dependency:** P1-1 (P1-9 untuk `/plan`)
- **Acceptance Criteria (TDD):**
  - `gate.test.ts`: dalam plan mode `write`, `edit`, `bash rm x`, `skill_manage create` → deny dengan alasan plan mode; `read`, `grep`, `bash ls` tetap boleh; `--allow-all` tidak mengalahkan plan mode.
  - `ask-user.test.ts`: opsi dipilih → hasil tool memuat id/label; cancel → `isError` sopan; tanpa `ask` → pesan tanpa interaksi.
  - `acp/server.test.ts`: klien dengan elicitation menerima permintaan elicitation; tanpa → `request_permission`.
  - Replay: hasil `ask_user` berupa tool result biasa (history exact).
- **Estimasi:** 3 hari. Risiko: UX tiap front-end; jangan membuat plan mode hanya advisory.
- **Referensi ATM:** `opencode/packages/core/src/tool/plugin/question.ts`, `pi-mono/packages/coding-agent/examples/extensions/question.ts`, `pi-mono/packages/coding-agent/examples/extensions/plan-mode/`, `hermes-agent/tools/clarify_tool.py`, `hermes-agent/agent/plan_prompt.py`, `oh-my-pi/packages/coding-agent/src/plan-mode/plan-tools.ts`, `cline/sdk/packages/core/src/extensions/tools/presets.ts`.

### P1-11 — Live steering UX

- **Menangani:** E1.6
- **Tujuan:** Pengguna bisa mengarahkan agen saat sedang berjalan (Enter = steer, antrian follow-up) di chat, web, dan telegram. API core sudah ada dan teruji.
- **Target Files:**
  - `src/cli/chat.ts` (existing, loop prompt :213-335) dan `src/cli/io.ts` (existing :37-101) — input saat agen berjalan.
  - `src/cli/web.ts` (existing; `POST` prompt saat `busy` :~397-440), `src/cli/telegram.ts` (existing; serialisasi per chat :~216).
  - `src/core/agent.ts` (existing, `steer` :285, `followUp` :299-304) — tambah `clearFollowUps(): number` dan `pendingFollowUps`.
  - `test/core/parallel-steering.test.ts` (existing), `test/cli/chat.test.ts`, `test/cli/web.test.ts`, `test/cli/telegram.test.ts`.
- **Kontrak/Interface:**
  ```ts
  // Agent (core)
  clearFollowUps(): number;                  // menolak (cancelled) semua follow-up antrean; mengembalikan jumlahnya
  get pendingFollowUps(): number;
  // UX: chat — baris biasa saat agen berjalan = steer; `/queue <teks>` = followUp; `/dequeue` = clearFollowUps
  // web: POST /api/sessions/:id/prompt saat busy → {mode:"steer"}; telegram: pesan saat berjalan → steer, "/queue" → followUp
  ```
- **Langkah Implementasi:**
  1. Test gagal: input saat run mengubah arah di batas turn berikutnya (tool tidak dipotong di tengah).
  2. `chat.ts`: baca input secara konkuren selama `agent.prompt` berjalan (pemisahan renderer dan input), tanpa merusak prompt izin (izin tetap mendapat prioritas input).
  3. Web/telegram: rute `steer`/`followUp` lewat `SessionHost`.
  4. Tampilkan konfirmasi singkat "(steer queued)" dan penanda saat steer masuk history.
  5. Dokumentasi (README: hapus butir roadmap steering).
- **Dependency:** P1-1
- **Acceptance Criteria (TDD):**
  - `test/cli/chat.test.ts`: teks diketik saat tool berjalan → masuk sebagai pesan user setelah hasil tool, sebelum panggilan model berikutnya; prompt izin tidak menelan baris steering.
  - `test/cli/web.test.ts`: POST saat `busy` → 202 `{mode:"steer"}` dan agen menerimanya; `test/cli/telegram.test.ts`: pesan saat berjalan → steer.
  - `test/core/parallel-steering.test.ts`: `clearFollowUps()` menyelesaikan promise follow-up sebagai `cancelled`.
  - ACP: perilaku tidak berubah (test ACP lama hijau).
- **Estimasi:** 1,5 hari. Risiko: kontensi input terminal pada Windows.
- **Referensi ATM:** `pi-mono/packages/coding-agent/docs/usage.md`, `pi-mono/packages/coding-agent/src/core/agent-session.ts`.

### P1-12 — LLM error terstruktur + failover v2

- **Menangani:** T8 · E1.7, E4.3 · menggantikan regex di `fallback.ts`
- **Tujuan:** Klasifikasi error berdasarkan `kind` dari adapter (bukan regex teks), cooldown per alasan, rantai fallback per peran (subagent, review, kompaksi), dan penjaga respons kosong.
- **Target Files:**
  - `src/llm/types.ts` (existing :79-88) — `StreamEvent` error; `src/llm/anthropic.ts` (existing; event error + status HTTP), `src/llm/openai-compat.ts` (existing), `src/llm/retry.ts` (existing :55-84, status/Retry-After), `src/llm/http.ts` (existing).
  - `src/llm/fallback.ts` (existing :13-32 regex, :48-122 klien) — klasifikasi `kind`, cooldown per alasan.
  - `src/core/loop.ts` (existing) — `fail` :470-473 memakai `kind` (`context_overflow` → jalur P0-5); penjaga respons kosong.
  - `src/cli/session-llm.ts` (dari P1-1) / `src/cli/session.ts` (:301-327 chain utama; :583-586 subagent; :737-804 review; `compactWith` :513-552) — rantai per peran; `src/config/load.ts` — `[subagent] fallback`, `[review] fallback`, `[compaction] fallback` (`inherit` default).
  - `test/llm/fallback.test.ts`, `test/llm/anthropic.test.ts`, `test/llm/openai-compat.test.ts`, `test/llm/retry.test.ts`, `test/core/overflow.test.ts` (dari P0-5), `test/cli/modes-subagent.test.ts`.
- **Kontrak/Interface:**
  ```ts
  export type LlmErrorKind = "auth" | "rate_limit" | "overloaded" | "context_overflow" | "refusal" | "network" | "invalid_request" | "other";
  // StreamEvent: { type: "error"; error: string; kind?: LlmErrorKind; status?: number; retryAfterMs?: number }
  export function classifyLlmError(e: { error: string; kind?: LlmErrorKind; status?: number }): "fatal" | "fallback";   // fatal: auth, refusal, invalid_request, context_overflow
  // cooldown: rate_limit/overloaded → retryAfterMs atau 60 s; network → 15 s; probe throttle 1 per 30 s per entry
  ```
  `kind` opsional agar test dan klien lama tetap valid; tanpa `kind` jatuh ke regex lama (deprecated, dipertahankan satu versi).
- **Langkah Implementasi:**
  1. Test gagal berbasis `kind` untuk tiap cabang (menggantikan tabel regex).
  2. Adapter mengisi `kind/status/retryAfterMs` dari respons HTTP dan error SSE Anthropic (`overloaded_error`, `rate_limit_error`, `invalid_request_error`).
  3. `fallback.ts` memakai `kind`; cooldown per alasan; probe throttle.
  4. Terapkan rantai ke subagent/review/kompaksi (inherit dari rantai utama; `fallback = "none"` untuk menonaktifkan).
  5. Penjaga respons kosong di loop: pesan asisten tanpa teks dan tanpa tool call → retry model sekali (pesan kosong tidak dicatat); kedua kali → error "empty response".
- **Dependency:** P0-5
- **Acceptance Criteria (TDD):**
  - `test/llm/fallback.test.ts`: `kind: "auth"` tidak fallback; `overloaded` fallback + cooldown sesuai `retryAfterMs`; error tanpa `kind` tetap diklasifikasi lewat regex lama.
  - `test/llm/anthropic.test.ts`: event `overloaded_error` → `kind:"overloaded"`; HTTP 429 dengan `retry-after` → `retryAfterMs`.
  - `test/core/overflow.test.ts`: `kind:"context_overflow"` memicu kompaksi + retry (P0-5) tanpa regex.
  - `test/cli/modes-subagent.test.ts`: klien subagent mewarisi rantai; respons kosong dua kali → `stopReason error`.
- **Estimasi:** 2,5 hari. Risiko: pesan error provider bervariasi; pertahankan fallback regex.
- **Referensi ATM:** `openclaw/src/agents/auth-profiles/usage-failure-state.ts`, `openclaw/src/agents/model-fallback-cooldown.ts`, `hermes-agent/agent/error_classifier.py`, `hermes-agent/agent/empty_response_guard.py`.

### P1-13 — ACP polish

- **Menangani:** E6.4
- **Tujuan:** Klien ACP mendapat kapabilitas, judul sesi, daftar perintah, dan konten terminal yang benar.
- **Target Files:**
  - `src/acp/server.ts` (existing; kapabilitas :493-497 `sessionCapabilities: { list, resume, close, delete }` → tambah `title: {}`; handler `session/set_title`); `src/acp/updates.ts` (existing, 338 baris) — `session_info_update` (`title`, `updatedAt`) dan `available_commands_update`; `src/acp/tool-meta.ts` (existing) — konten `{type:"terminal", terminalId}` pada tool call bash yang didelegasikan.
  - `src/cli/acp.ts` (existing; `clientBashTool` :335+, `openSession` :462-500) — sumber judul (dari prompt pertama, kandidat: 60 char pertama); `src/cli/acp-store.ts` (existing) — simpan judul.
  - `test/acp/server.test.ts`, `test/acp/protocol.test.ts`, `test/cli/acp.test.ts`, `test/cli/acp-delegation.test.ts`, `test/e2e/acp.e2e.test.ts` (existing).
- **Kontrak/Interface:**
  ```ts
  // src/acp/updates.ts — nama field mengikuti spesifikasi ACP v1
  { sessionUpdate: "session_info_update"; title?: string | null; updatedAt?: string | null }
  { sessionUpdate: "available_commands_update"; availableCommands: { name: string; description: string; input?: { hint: string } }[] }
  // tool call content: { type: "terminal"; terminalId: string }
  ```
  `acp` tetap hanya mengimpor `acp` + `core`; judul dan daftar perintah disuntik dari `cli` lewat callback.
- **Langkah Implementasi:**
  1. Test protokol gagal untuk tiap update dan kapabilitas.
  2. Iklankan `sessionCapabilities.title`; implement `session/set_title` (judul klien menang atas judul hasil generate).
  3. Kirim `session_info_update` setelah prompt pertama selesai dan saat judul berubah; `session/list` memuat judul.
  4. Sematkan `terminalId` pada tool call bash klien-terminal.
  5. Verifikasi stdout hanya JSON-RPC (test e2e ACP yang ada).
- **Dependency:** P1-9 (daftar perintah); disarankan P1-1
- **Acceptance Criteria (TDD):**
  - `test/acp/protocol.test.ts`: respons `initialize` memuat `sessionCapabilities.title`; `session/set_title` menyimpan dan mengembalikan judul.
  - `test/cli/acp.test.ts`: setelah prompt pertama, klien menerima `session_info_update` dengan judul; tool call bash klien-terminal memuat konten `terminal`.
  - `test/e2e/acp.e2e.test.ts` hijau; `grep -n "console\." src/acp` kosong.
- **Estimasi:** 2 hari. Risiko: belum pernah diverifikasi dengan klien ACP nyata (Zed/troupe); catat tetap tidak terverifikasi.
- **Referensi ATM:** `agent-client-protocol/docs/protocol/v1/terminals.mdx`, `agent-client-protocol/docs/protocol/v1/session-titles.mdx`, `agent-client-protocol/docs/protocol/v1/slash-commands.mdx`.

---

## 5. Phase 2 — Major New Engines & Architectural Upgrades

Tujuan: kapabilitas transformatif yang bergantung pada fondasi Phase 1. Estimasi total ±52 hari-orang (6–10 minggu kalender). Task bertanda "eval-gated" tidak boleh menjadi default sebelum `karsa eval` (P2-6) menunjukkan keuntungan terukur.

### P2-1 — Subagent v2

- **Menangani:** E4.1 (PLAN item 8)
- **Tujuan:** Batch paralel (maks 4), tugas latar belakang dengan status/steer/stop, mode `explore` read-only, batas hasil anak, dan anggaran biaya yang dibagi — menutup celah anggaran 4× pada kode saat ini (`session.ts` :588-594).
- **Target Files:** `src/cli/subagent.ts` (existing, skema :21-27, `execute` :48-76); `src/cli/session-subagent.ts` (dari P1-1; asal: `src/cli/session.ts` :579-660); `src/cli/subagent-registry.ts` **(new)** (tier cli); `src/cli/session-host.ts` (injeksi hasil lewat `steer`); `src/config/load.ts` (`SubagentConfig` :77-83, `parseSubagent` :602); `src/core/loop-guard.ts` (exempt `subagent_status`); `src/acp/updates.ts` (daftar plan penuh per update); `test/cli/modes-subagent.test.ts` (existing), `test/cli/subagent-registry.test.ts` **(new)**.
- **Kontrak/Interface:**
  ```ts
  // parameter tool `subagent` — {prompt} lama tetap valid
  type SubagentTask = { prompt: string; title?: string; mode?: "standard" | "explore"; category?: "quick" | "deep"; background?: boolean };
  type SubagentParams = { prompt: string } | { tasks: SubagentTask[] /* 1..max_concurrent */ };
  // tool `subagent_status`: { task_id?: string; action?: "status" | "result" | "steer" | "stop"; text?: string }
  interface SubagentOutcome { index: number; status: "completed" | "failed" | "cancelled" | "stalled" | "refused"; text: string; spillPath?: string; modelCalls: number; costUsd?: number; stopReason: StopReason }
  // TOML: [subagent] max_concurrent = 4, result_cap_chars = 24000, stall_s = 300, auto_wake_streak = 10
  ```
  Anak: tanpa tool memori/`ask_user`/`subagent`; hasil dibungkus sebagai konten tak tepercaya (P2-9 menyempurnakan); tool `explore` = filter `readOnly` seperti mode `minimal`.
- **Langkah Implementasi:** (1) test batch 4 paralel dengan LLM palsu + pembagian biaya; (2) registry + runner per task, anggaran sisa dibagi `remaining / n`; (3) cap hasil (head+tail, ≤50% sisa konteks induk / n, spill ke `outputs/`); (4) `background:true` → `SubagentRegistry` dan injeksi hasil via `host.steer` di batas turn; `subagent_status` tidak pernah mengembalikan teks penuh saat masih berjalan; (5) deteksi stale (`stall_s`) dan batas auto-wake; (6) ACP: kirim seluruh daftar plan tiap update.
- **Dependency:** P1-1, P1-11, P1-12 (disarankan P1-3)
- **Acceptance Criteria (TDD):** `test/cli/modes-subagent.test.ts`/`subagent-registry.test.ts`: batch 4 berjalan bersamaan dan total biaya ≤ sisa anggaran; hasil latar belakang masuk di batas turn berikutnya; hasil > 24k char terpotong dengan path spill; anak `explore` tidak bisa `write`/`edit`; `stop` menghentikan anak; parameter `{prompt}` lama berperilaku sama.
- **Estimasi:** 6 hari. Risiko: kompleksitas konkurensi, biaya; tetap satu tingkat (anak tidak membuat anak).
- **Referensi ATM:** `hermes-agent/tools/delegate_task_tool.py`, `hermes-agent/agent/subagents/`, `troupe/src-tauri/src/acp/orchestrator/`, `picoclaw/pkg/tools/spawn*.go`, `nanobot/nanobot/agent/subagent.py`, `pi-mono/packages/coding-agent/examples/extensions/subagent/`.

### P2-2 — User hooks `[[hooks]]`

- **Menangani:** E5.3
- **Tujuan:** Hook shell buatan user pada event siklus hidup; hook `pre_tool` hanya bisa menolak (tidak pernah mengubah deny gate menjadi allow).
- **Target Files:** `src/cli/user-hooks.ts` **(new)** (tier cli — tanpa perubahan aturan arsitektur); `src/config/load.ts` (`HookConfig`, `parseHooks`, `toToml`); `src/cli/session-host.ts` (komposisi dengan gate :426-452 dan `afterToolCall`/`[verify]` :554-577); `src/cli/doctor.ts` (daftar hook, command hilang); `test/cli/user-hooks.test.ts` **(new)**, `test/config/hooks-config.test.ts` **(new)**.
- **Kontrak/Interface:**
  ```toml
  [[hooks]]
  event = "pre_tool"          # session_start | prompt_submit | pre_tool | post_tool | pre_compact | stop | session_end
  matcher = "bash|write"      # regex penuh atas nama tool (hanya event tool); regex rusak → peringatan, dilewati
  command = "python check.py"
  timeout_s = 60              # default 60, maks 120
  ```
  ```ts
  // stdin: {"event":"pre_tool","tool":"bash","args":{…redacted…},"sessionId":"…","cwd":"…"}  (args lewat redactDeep)
  // exit 0 = lanjut; exit 2 = deny (stderr ≤1000 char → model); lainnya = peringatan. stdout/stderr hook ke berkas temp, tidak ke terminal ACP.
  export function composeGate(base: Hooks["beforeToolCall"], hooks: UserHook[]): Hooks["beforeToolCall"]; // gate dulu; hook hanya menambah deny
  ```
- **Langkah Implementasi:** (1) test config + runner; (2) runner memakai shell dari `resolveShell`, `filterSecretEnv` (P0-3), stdio ke berkas temp, bunuh pohon proses saat timeout; (3) hook hanya dari config user; hook proyek hanya di folder tepercaya; (4) `KARSA_NO_HOOKS=1`; (5) `stop` baru terhubung di P2-3.
- **Dependency:** P1-1, P0-3
- **Acceptance Criteria (TDD):** `pre_tool` exit 2 → hasil tool "denied by hook" dan tool tidak jalan; hook tidak bisa melonggarkan deny dari permissions (test: policy deny + hook exit 0 → tetap deny); hook proyek diabaikan di folder tidak tepercaya; hook yang melebihi timeout dibunuh dan dianggap peringatan; di `karsa acp` stdout tetap hanya JSON-RPC.
- **Estimasi:** 3 hari. Risiko: eksekusi perintah arbitrer (hanya config user; dokumentasikan jujur).
- **Referensi ATM:** `cline/sdk/packages/core/src/hooks/`, `hermes-agent/agent/shell_hooks/`, `FreeHand/src/freehand/hooks.py`, `picoclaw/pkg/agent/hooks.go` (lewati aksi `respond`), `pi-mono/packages/coding-agent/src/core/extensions/types.ts`; `claude-code` hanya sebagai konsep lifecycle (RED ZONE, clean-room, tanpa salinan).

### P2-3 — Stop-gate chain

- **Menangani:** E1.3
- **Tujuan:** Saat model berhenti (`end_turn`), rantai gate terbatas dapat meminta lanjut: todo belum selesai, bukti verifikasi hilang, atau hook `stop` user.
- **Target Files:** `src/core/hooks.ts` (existing, tambah `beforeStop?`), `src/core/loop.ts` (existing, titik `end_turn` :255-257), `src/core/session-log.ts` (existing, `user/message` bertanda `synthetic?: boolean`), `src/core/replay.ts`, `src/acp/replay.ts` dan `src/core/trajectory.ts` (sembunyikan pesan sintetis dari replay ACP/ekspor); `src/cli/stop-gates.ts` **(new)** (tier cli); `src/tools/todo.ts` (existing, `TodoStore`); `src/config/load.ts` (`[limits] stop_gates`, `stop_nudges`); `test/core/loop.test.ts`, `test/cli/stop-gates.test.ts` **(new)**.
- **Kontrak/Interface:**
  ```ts
  export interface StopGateResult { nudge: string; label: "todo" | "verify" | "user-hook" }
  // Hooks.beforeStop?(snap: TurnSnapshot): Promise<StopGateResult | undefined>
  // TOML: [limits] stop_gates = ["todo", "verify"], stop_nudges = 2   (run/telegram default ["todo"]; chat default ["todo"])
  ```
- **Langkah Implementasi:** (1) test loop: gate meminta lanjut → pesan user sintetis `[karsa: …]` masuk history dan log dengan `synthetic:true`; (2) batas per label (`stop_nudges`) dan aturan stagnasi: bila setelah nudge model menjawab tanpa mengubah todo → berhenti menyundul; (3) gate todo membaca `TodoStore`; gate verify memakai `[verify]` bila ada, jika tidak mendeteksi perintah test/lint/typecheck sukses setelah edit terakhir; (4) hook `stop` user dari P2-2; (5) anggaran turn/biaya habis → jawaban kandidat tetap berlaku.
- **Dependency:** P2-2
- **Acceptance Criteria (TDD):** todo `in_progress` → maksimal `stop_nudges` nudge lalu berhenti; stagnasi menghentikan nudge; pesan sintetis tidak muncul di replay ACP/ekspor trajectory tetapi ada di history model; replay exact; tanpa gate = perilaku lama.
- **Estimasi:** 2 hari. Risiko: loop tak berujung (dibatasi counter dan `maxTurns`).
- **Referensi ATM:** `hermes-agent/agent/turn_stop_gates.py`, `hermes-agent/agent/verification_stop.py`; konsep todo-continuation dari `oh-my-openagent` (RED ZONE, clean-room, tanpa kode/teks).

### P2-4 — Checkpoint ledger + `/rewind`

- **Menangani:** E2.4 · BUG-28
- **Tujuan:** Rewind yang hanya memulihkan file yang disentuh agen (dengan cek konflik terhadap edit user) dan, opsional, memotong percakapan ke prompt tertentu; tersedia di semua front-end.
- **Target Files:** `src/cli/checkpoints.ts` (existing :194-292), `src/core/session-log.ts` (entry baru `checkpoint/taken`), `src/core/replay.ts` (abaikan/ baca entry), `src/cli/session-store.ts` (existing; `branchStoredSession` :204 dipakai untuk rewind percakapan), `src/cli/session-host.ts` (`features.checkpoints` untuk semua front-end), `src/cli/commands.ts` (`/rewind`), `src/cli/web.ts`, `src/cli/telegram.ts`; `test/cli/checkpoints.test.ts` (existing), `test/cli/rewind.test.ts` **(new)**.
- **Kontrak/Interface:**
  ```ts
  // log: { type: "checkpoint/taken", data: { ref: string; label: string; promptIndex: number; touched: { path: string; hashAfter: string }[] } }
  // /rewind [N] [--files] [--conversation] [--force]   (default: keduanya untuk prompt ke-N terakhir)
  export function restoreTouched(store: CheckpointStore, ref: string, touched: TouchedFile[], opts: { force: boolean }): Promise<{ restored: string[]; conflicts: string[] }>;
  ```
- **Langkah Implementasi:** (1) test konflik: user mengubah file setelah agen → rewind menolak (daftar konflik) tanpa `--force`; (2) catat `touched` dari panggilan `write`/`edit`/`apply_patch` (+ `bash` terlacak lewat diff status git sebelum/sesudah); (3) restore selektif (checkout file dari commit bayangan, hapus file yang dibuat agen); (4) rewind percakapan = `branchStoredSession(--at seq)` dan lanjut di cabang; (5) aktifkan checkpoint lazy (tool mutasi pertama) di semua front-end; (6) `/undo` lama menjadi alias file-only.
- **Dependency:** P0-6, P1-1, P1-5
- **Acceptance Criteria (TDD):** rewind hanya memulihkan file milik agen; file yang diubah user setelahnya → konflik dan tidak berubah tanpa `--force`; percakapan lanjut dari cabang prompt yang dipilih; berfungsi di chat/web/telegram; replay sesi lama tanpa entry baru tetap exact.
- **Estimasi:** 5 hari. Risiko: pelacakan efek `bash` tidak lengkap (dokumentasikan; fallback ke snapshot penuh dengan peringatan).
- **Referensi ATM:** `cline/sdk/packages/core/src/session/checkpoint-restore.ts`, `opencode/packages/core/src/session/revert.ts`, `Roo-Code/src/core/message-manager/index.ts`, `FreeHand/src/freehand/snapshots.py`, `oh-my-pi/packages/coding-agent/src/tools/checkpoint.ts`.

### P2-5 — Background bash + tool `process`

- **Menangani:** E5.4 · T14 (sebagian)
- **Tujuan:** Menjalankan server dev/watcher di latar belakang, membaca output bertahap, mematikannya, dan membangunkan agen saat selesai.
- **Target Files:** `src/tools/jobs.ts` **(new)** (tier tools) (registry job: ring buffer 256 KiB + spill, registry process group dari P0-3); `src/tools/process.ts` **(new)**; `src/tools/bash.ts` (existing; parameter `background?: boolean`, `createWriteStream` :228); `src/permissions/policy.ts` (describe: `process kill` atas job sendiri diperbolehkan; mulai job tetap lewat gate bash); `src/cli/session-host.ts` (`onJobExit` → `followUp`); `test/tools/process.test.ts` **(new)**, `test/tools/bash.test.ts`.
- **Kontrak/Interface:**
  ```ts
  // bash: { command, timeout_s?, background?: boolean }  → hasil langsung: "job j1 started (pid …)"
  // process: { action: "list" | "poll" | "kill"; job_id?: string; since?: number }  → poll mengembalikan output baru + status
  export interface JobRegistry { start(cmd: string): JobInfo; poll(id: string, since?: number): { output: string; next: number; exited?: number }; kill(id: string): Promise<void>; killAll(): Promise<void>; onExit(cb: (j: JobInfo) => void): void }
  ```
- **Langkah Implementasi:** (1) test lifecycle (start/poll/kill); (2) registry di atas helper spawn/kill P0-3; (3) tool `process`; (4) wake: job selesai → `host.followUp("[job j1 exited 0]")` dengan batas; (5) sesi berakhir/SIGTERM → `killAll`; (6) mode `minimal` tidak menawarkan `process kill`/`background`.
- **Dependency:** P0-3, P1-11
- **Acceptance Criteria (TDD):** mulai `sleep 30` latar belakang → kembali < 1 s, `poll` menampilkan status berjalan, `kill` menghentikan grup proses; job yang selesai membangunkan agen; akhir sesi tidak meninggalkan proses (cek pid); output besar ter-spill dan tidak membengkakkan RSS.
- **Estimasi:** 4 hari. Risiko: kebocoran proses di Windows (taskkill pohon).
- **Referensi ATM:** `hermes-agent/tools/process_manage_tool.py`, `nanobot/nanobot/agent/tools/exec_session.py`, `openclaw/docs/gateway/background-process.md`.

### P2-6 — Offline eval runner `karsa eval`

- **Menangani:** E6.2
- **Tujuan:** Mengukur perubahan harness/prompt/model secara deterministik: rekam sesi menjadi fixture, putar ulang offline untuk regresi harness, atau jalankan live terhadap model baru dengan laporan JSON.
- **Target Files:** `src/cli/eval.ts` **(new)** (tier cli) dan `src/cli/eval-fixture.ts` **(new)**; `src/cli/cli.ts` (existing; tabel `COMMANDS` :66-78); `src/core/replay.ts` (`replaySession` dipakai untuk klien LLM skrip); `src/cli/trajectory.ts` (pola ekspor yang ada); `test/cli/eval.test.ts` **(new)**, `test/fixtures/eval/` **(new)**.
- **Kontrak/Interface:**
  ```ts
  // fixture JSON: tolak expectation kosong
  interface EvalCase { id: string; prompt: string; workspace?: string; session?: string /* log rekaman */; expect: Expectation[] }
  type Expectation = { kind: "stop_reason"; equals: StopReason } | { kind: "file_contains"; path: string; text: string } | { kind: "tool_called"; name: string; times?: number } | { kind: "no_tool_error" } | { kind: "max_cost_usd"; value: number };
  // CLI: karsa eval record <session> --out <fixture> · karsa eval run <dir> [--replay | --live] [--json report.json]
  // replay = klien LLM skrip dari log: deterministik, offline. live = model terkonfigurasi; metrik next-step agreement
  ```
- **Langkah Implementasi:** (1) test fixture-validator (expectation kosong ditolak); (2) `record`: ekstrak prompt + ekspektasi dari log; (3) mode replay: `createScriptedClient(messages)` mengembalikan balasan rekaman → jalankan Agent penuh di workspace temp; (4) mode live: model baru, workspace temp, laporan JSON (pass/fail, token, biaya, durasi); (5) metrik "next-step agreement": untuk tiap giliran rekaman, bandingkan tool call pertama prediksi model vs rekaman.
- **Dependency:** P0-7 (replay tolerant); disarankan P2-10c (validasi skema replay)
- **Acceptance Criteria (TDD):** `karsa eval run --replay` dua kali menghasilkan laporan identik (deterministik, tanpa jaringan); fixture tanpa expectation ditolak; `--live` dengan `fake-openai` (`test/e2e/fake-openai.ts`) menulis laporan JSON sah; tidak menyentuh `~/.karsa` asli.
- **Estimasi:** 5 hari. Risiko: nilai bergantung pada kualitas fixture; mulai dengan 5–10 fixture nyata.
- **Referensi ATM:** `zeroclaw/crates/zeroclaw-eval/src/case.rs`, `zeroclaw/crates/zeroclaw-eval/src/replay.rs`, `zeroclaw/crates/zeroclaw-eval/src/runner.rs`, `zeroclaw/crates/zeroclaw-eval/src/record.rs`, `FreeHand/src/freehand/runtime/calltrace.py`, `FreeHand/src/freehand/stats.py`.

### P2-7 — Deferred tool discovery (`tool_search` + `mcp_call`)

- **Menangani:** E5.2
- **Tujuan:** Dengan banyak tool MCP, hanya `tool_search` dan gateway `mcp_call` yang dikirim; daftar tool stabil sepanjang sesi (aman untuk cache Anthropic, yang merender tools lebih dulu).
- **Target Files:** `src/tools/bm25.ts` **(new)**; `src/tools/tool-search.ts` **(new)**; `src/mcp/client.ts` (existing; ekspos katalog tool tanpa mendaftarkannya sebagai tool langsung); `src/config/load.ts` (`[mcp] exposure = "direct" | "deferred"`, `defer_threshold = 20`); `src/cli/mcp-config.ts` (P1-8); `test/tools/bm25.test.ts` **(new)**, `test/tools/tool-search.test.ts` **(new)**, `test/mcp/mcp.test.ts`.
- **Kontrak/Interface:**
  ```ts
  export function rank(query: string, docs: { name: string; text: string; namespace: string }[], limit?: number): { name: string; score: number }[]; // BM25 k1=1.2 b=0.75, bobot nama 3×
  // tool_search { query: string; limit?: number } → daftar {name, description, parameters} (maks 8)
  // mcp_call { name: string; arguments: object } → memanggil mcp__server__tool; argumen divalidasi/diperbaiki dengan P1-2
  ```
- **Langkah Implementasi:** (1) golden test ranking; (2) BM25 tanpa dependency (tokenisasi `Intl.Segmenter`, daftar stop-word kecil); (3) mode `deferred` otomatis bila jumlah tool MCP > `defer_threshold`; (4) izin: `mcp_call` mewarisi anotasi tool target (readOnly/irreversible) lewat `describe`; (5) dokumentasikan penghematan token (angka dari `karsa doctor`).
- **Dependency:** P1-8
- **Acceptance Criteria (TDD):** dengan 30 tool palsu hanya `tool_search` + `mcp_call` yang dikirim; spesifikasi tool byte-identik di seluruh sesi; query "baca issue github" menempatkan tool yang benar di 3 teratas (golden); `mcp_call` ke tool irreversible tetap meminta izin.
- **Estimasi:** 4 hari. Risiko: model gagal menemukan tool (tuning deskripsi).
- **Referensi ATM:** `nanobot/nanobot/agent/tools/tool_search.py`, `nanobot/nanobot/agent/tools/tool_search_index.py`, `picoclaw/pkg/tools/search_tool.go`, `pi-mono/packages/coding-agent/src/extensions/tool-search/tool.ts`, `pi-mono/packages/codemode/src/ranking.ts`.

### P2-8 — Format patch (eksperimental, eval-gated)

- **Menangani:** E2.5, E2.6
- **Tujuan:** `apply_patch` multi-file all-or-nothing untuk model yang mahir format itu, dan anchored edit "hashline-lite" opt-in. Keduanya tidak menjadi default tanpa bukti eval.
- **Target Files:** `src/tools/apply-patch.ts` **(new)**; `src/tools/edit-anchored.ts` **(new)**; `src/tools/index.ts` (existing); `src/config/load.ts` (`[edit] format = "edit" | "apply_patch" | "auto"`, `experimental_anchors = false`); `src/tools/read.ts` (nomor baris + tag berkas hanya bila anchors aktif); `test/tools/apply-patch.test.ts` **(new)**, `test/tools/edit-anchored.test.ts` **(new)**.
- **Kontrak/Interface:**
  ```ts
  // apply_patch { patch: string } — amplop teks: "*** Begin Patch / *** Update File: p / @@ / -old / +new / *** End Patch" (parser ditulis sendiri)
  export function parsePatch(text: string): { ok: true; ops: PatchOp[] } | { ok: false; error: string };
  // tahap 1: validasi semua hunk terhadap isi saat ini (pakai matchEdit P1-4); tahap 2: tulis via atomicWriteFile dengan rollback jika ada yang gagal
  ```
- **Langkah Implementasi:** (1) test parser + all-or-nothing (satu hunk gagal → tidak ada file berubah); (2) validasi/terapkan dengan `matchEdit` + `withPathLock` + `FileState`; (3) routing `auto` per keluarga model (tabel kecil di config, bukan hardcode luas); (4) anchored edit: tag berkas + nomor baris di `read`, edit menyebut `anchor`; tolak bila tag basi; (5) tambahkan fixture eval untuk membandingkan keberhasilan/token vs `edit`.
- **Dependency:** P1-4, P2-6
- **Acceptance Criteria (TDD):** patch dua file dengan hunk kedua gagal → kedua file tidak berubah; patch sukses menghasilkan diff yang sama dengan edit setara; laporan `karsa eval` menampilkan success-rate dan token untuk `edit` vs `apply_patch` sebelum ada perubahan default (dokumentasikan hasilnya di PLAN).
- **Estimasi:** 5 hari. Risiko: tinggi (nilai tak pasti); berhenti bila eval tidak menunjukkan gain.
- **Referensi ATM:** `opencode/packages/util/src/patch.ts`, `opencode/packages/core/src/tool/plugin/patch.ts`, `cline/sdk/packages/core/src/extensions/tools/executors/apply-patch-parser.ts`, `cline/sdk/packages/core/src/extensions/tools/model-tool-routing.ts`, `Roo-Code/src/core/tools/ApplyPatchTool.ts`, `oh-my-pi/crates/edit/src/modes/hashline/`.

### P2-9 — Trust & containment

- **Menangani:** E5.5, E5.6
- **Tujuan:** Konten dari web/MCP/subagent ditandai tak tepercaya; penulisan memori dipindai pola injeksi; ada kill-switch; dan sandbox OS opsional yang fail-closed.
- **Target Files:** `src/core/untrusted.ts` **(new)** (core, murni); `src/mcp/client.ts` (existing; bungkus hasil tool); `src/cli/subagent.ts` (bungkus hasil anak); `src/memory/mcp-provider.ts` dan `src/memory/ingatan/provider.ts` (pindai sebelum `remember`); `src/cli/sandbox.ts` **(new)** (tier cli); `src/tools/bash.ts` (opsi `wrapCommand?`); `src/permissions/gate.ts` (kill-switch `<home>/ESTOP`); `src/config/load.ts` (`[bash] sandbox = "off" | "auto" | "require"`); `test/core/untrusted.test.ts` **(new)**, `test/cli/sandbox.test.ts` **(new)**, `test/permissions/gate.test.ts`.
- **Kontrak/Interface:**
  ```ts
  export function wrapUntrusted(source: "web" | "mcp" | "subagent", text: string): string;      // <untrusted source="…">…</untrusted>; penutup di isi dinetralkan
  export function scanInjection(text: string): { flagged: boolean; findings: string[] };
  // sandbox: wrapCommand(shell: string, args: string[], cwd: string): { cmd: string; args: string[] } | { error: string }
  // POSIX: bwrap (ro-bind /, bind cwd rw, opsional --unshare-net); macOS: sandbox-exec; win32: tanpa sandbox + peringatan. "require" + wrapper hilang → tolak bash (fail-closed)
  ```
- **Langkah Implementasi:** (1) test wrapper (penetral tag penutup, deterministik → replay exact karena hasil dibungkus sebelum dicatat); (2) terapkan di jalur MCP/subagent/`import_url`; (3) pemindaian injeksi di penulisan memori: bila `flagged` → minta konfirmasi/tolak di mode unattended; (4) kill-switch: file `ESTOP` ada → semua tool ditolak dengan pesan; (5) sandbox wrapper + `doctor` melaporkan ketersediaan `bwrap`.
- **Dependency:** P0-4 (disarankan P2-1)
- **Acceptance Criteria (TDD):** hasil MCP berisi `</untrusted>` tidak bisa keluar dari pembungkus; `remember` dengan "ignore previous instructions…" ditandai; `ESTOP` menolak tool; `[bash] sandbox="require"` tanpa `bwrap` → bash ditolak (bukan jalan tanpa sandbox); sandbox "off" tidak mengubah perilaku.
- **Estimasi:** 4 hari. Risiko: sandbox dapat memecah toolchain (default `off`); Windows tanpa containment — jujur di dokumentasi.
- **Referensi ATM:** `openclaw/src/security/external-content.ts`, `zeroclaw/crates/zeroclaw-security/src/security/estop.rs`, `zeroclaw/crates/zeroclaw-memory/src/threat.rs`, `picoclaw/pkg/isolation/`, `nanobot/nanobot/execution/sandbox.py`.

### P2-10 — Pembersihan arsitektur (enam sub-task; masing-masing change set sendiri)

Semua sub-task bersifat **behaviour-preserving**: suite lama harus hijau tanpa perubahan assertion. Format ringkas: tiap butir memuat Menangani (ID T), Target Files, Test/Acceptance, Dependency, Estimasi/risiko; kontrak interface publik tidak berubah kecuali disebut.

- **P2-10a — T4: config sebagai skema/validator tabel.** Pecah `src/config/load.ts` (849 baris; `parseX` :281-660, `toToml` :727-840) menjadi `src/config/sections/*.ts` **(new)** (tier config) + validator berbasis tabel; API `parseConfig`/`toToml`/`writeConfig` tidak berubah. Test: seluruh `test/config/*.test.ts` (existing) hijau; tambah satu test round-trip per seksi. Dependency: none (lebih baik **sebelum** P2-2/P2-3 menambah seksi). Estimasi 3 hari; risiko sedang. Ref: tidak ada.
- **P2-10b — T6: modul `src/proc/` (new) bersama.** Spawn dengan filter env, kill-tree, `BoundedCapture` (`src/cli/verify.ts` :40-83), menggantikan `killTree` di `src/tools/bash.ts` :113-135, `src/mcp/client.ts` :60, `src/memory/mcp-provider.ts` :79, `src/memory/ingatan/mcp.ts`, `src/memory/ingatan/cli-runner.ts`. **Butuh keputusan owner:** tambah tier `proc` di `AGENTS.md` dan `ALLOWED_IMPORTS` di `test/support/arch-scanner.ts` serta `test/architecture.test.ts` (tier-mate boleh impor `proc`; `proc` hanya impor `core`). Satu klien MCP stdio: provider memori menerima factory yang disuntik `cli`. Test: `test/proc/proc.test.ts` **(new)** + test bash/mcp/memory lama. Dependency: P0-3, P1-8. Estimasi 3 hari; risiko sedang (Windows).
- **P2-10c — T11: skema envelope log sesi.** `src/core/replay-schema.ts` **(new)** (core) memvalidasi tiap `EntryType` dengan TypeBox; ganti 10 `as unknown as` di `src/core/replay.ts` :64, :170-211, :284-305; entry rusak menghasilkan error yang menyebut baris dan tipe. Test: `test/core/replay.test.ts` + korpus log rusak. Dependency: none (P0-7 menambah mode tolerant). Estimasi 2,5 hari; risiko: jangan menolak entry tipe-tak-dikenal (tetap ditoleransi).
- **P2-10d — T5: pecah file besar.** `src/core/loop.ts` → `src/core/loop/{stream,dispatch,guards}.ts` **(new)**; `src/tools/search.ts` → `glob.ts`, `ignore.ts`, `walk.ts` **(new)**; `src/acp/server.ts` → `lifecycle.ts`, `prompt.ts`, `config-options.ts` **(new)**. Murni pemindahan; export publik tidak berubah. Dependency: P1-3, P1-4 (agar tidak konflik). Estimasi 3 hari; risiko rendah-sedang.
- **P2-10e — T10: refresh models.dev di latar belakang.** `src/cli/registry.ts` :80-104, `src/cli/session.ts` :484 (pembacaan sinkron), `src/cli/deps.ts` :75-100: stale-while-revalidate + penanda gagal (TTL 1 jam) agar start offline tidak menunggu 5 s. Test: `test/cli/session-env.test.ts`/`test/llm/registry.test.ts` + test baru offline < 500 ms. Dependency: none. Estimasi 1,5 hari.
- **P2-10f — T17: durabilitas log sesi.** `src/core/session-log.ts` :183-218: fd tetap terbuka per sink, `fsync` per batas turn bila `[limits] durability = "turn"` (default `"entry"` = perilaku lama), parse streaming saat resume (`src/core/replay.ts`). Test: `test/core/session-log.test.ts`, `test/core/session-durability.test.ts` (existing). Dependency: P2-10c. Estimasi 1,5 hari; risiko: jangan melemahkan jaminan torn-tail.

### P2-11 — Backlog opsional (tidak terjadwal; kerjakan hanya atas permintaan owner)

| ID | Isi singkat | Estimasi | Referensi |
|---|---|---|---|
| E1.8 | TTSR: aturan regex pada stream menghentikan stream, menyuntik interupsi tersembunyi, retry | 3 h | `oh-my-pi/docs/ttsr-injection-lifecycle.md` |
| E4.2 | DAG task untuk subagent (`dependsOn`, maks 32 task) | 2 h | `troupe/src-tauri/src/acp/orchestrator/` |
| E4.4 | Routing model ringan/berat (kompaksi, judul, triase review) | 1,5 h | `picoclaw/pkg/routing/` |
| E3.6 | Tool pencarian/riwayat sesi untuk model atas log JSONL | 1,5 h | `openclaw/docs/concepts/compaction.md` |
| E3.7 | `repo_map` (regex + PageRank; tanpa tree-sitter) | 4 h | `aider/aider/repomap.py` |
| E6.5 | Mode/persona dengan tool + `edit_paths` regex, `/mode` live | 3 h | `Roo-Code/packages/types/src/mode.ts` |
| E6.6 | `karsa stats` (usage/biaya/tool dari log) | 1,5 h | `hermes-agent/agent/insights.py`, `FreeHand/src/freehand/stats.py` |
| E6.7 | Scheduler cron 5-field + heartbeat untuk bot Telegram | 3 h | `nanobot/nanobot/cron/service.py`, `picoclaw/pkg/heartbeat/service.go` |
| — | Pemutus repetisi teks streaming (degenerate output) | 1 h | `hermes-agent/agent/repetition_guard.py` |

Semua butuh test dan DoD yang sama dengan task lain; ID E-x.y didefinisikan di dokumen audit.

---

## 6. Di Luar Scope / Ditolak

Daftar lengkap dengan alasan ada di `HARNESS-AUDIT-AND-ATM.md` (bagian "Ditolak"). Ringkasan satu baris:

- Auto-apply edit berbasis kemiripan (risiko salah edit; fuzzy aider sendiri dimatikan oleh `return` kosong di `aider/aider/coders/editblock_coder.py` baris 183).
- Strategi diff-match-patch dan elipsis `...` ala aider.
- Apa pun berbasis tree-sitter (dependency native; `package.json` dibekukan); operasi blok hashline yang butuh tree-sitter.
- SQLite/FTS5/vektor/embedding di Karsa (embedding dimiliki ingatan di hulu).
- Backend Docker/terminal, gateway multi-tenant, infrastruktur auth, kebun kanal, kanban.
- Pustaka cron sebagai dependency baru (parser 5-field ditulis sendiri bila E6.7 dikerjakan).
- Sandbox Windows restricted-token/AppContainer.
- RFD ACP yang belum stabil (mcp-over-acp, rewind, cursors).
- Auto-review LLM untuk perintah berisiko; sub-agent recall yang memblokir (openclaw).
- Micro-compaction hermes (memecah cache oleh headernya sendiri); cache keep-alive/warming (berbiaya); eksekusi tool spekulatif.
- Pohon sesi satu-berkas + ekspor HTML ala pi; paket eval/metaharness yang butuh Docker/SQLite; kerangka plugin cordis (deepseek).
- Aksi hook `respond` picoclaw (melewati gate).
- Filosofi "tanpa plan/todo/subagent" FreeHand dan transkrip yang diedit model; stash-di-repo-user ala cline untuk checkpoint; packaging marketplace/registry.

---

## 7. Ringkasan Effort per Phase

| Phase | Jumlah task | Estimasi hari-orang (berurutan) | Risiko utama |
|---|---|---|---|
| Phase 0 — Bug fix & hardening | 10 (P0-1…P0-10) | ±14,5 | Regresi pada izin/bash; perilaku POSIX belum pernah diuji pemilik; rename atomik di Windows |
| Phase 1 — Perbaikan berdampak tinggi | 13 (P1-1…P1-13) | ±32 | Regresi saat memecah `openSession` (P1-1); friksi CAS ke model (P1-5); ACP belum diverifikasi dengan klien nyata |
| Phase 2 — Engine & arsitektur besar | 11 (P2-1…P2-11; P2-10 = 6 sub-task; P2-11 opsional, tidak dihitung hari) | ±52,5 | Konkurensi subagent/background; nilai patch eksperimental tak pasti; keputusan owner untuk `src/proc/` |
| **Total** | 34 ID task (10 + 13 + 11; P2-10 punya 6 sub-task, P2-11 opsional) | **±99** | — |

Catatan estimasi: angka adalah hari-orang berurutan untuk satu coding agent; dengan lane paralel (bagian 2.2) waktu kalender turun, tetapi review manusia di tiap milestone tetap diperlukan. Angka sintesis awal (Phase 0 ≈ 6–8 hari, Phase 1 ≈ 3–4 minggu, Phase 2 ≈ 6–10 minggu) sejalan setelah penambahan P0-8/P0-9 dan kedalaman test per bug.
