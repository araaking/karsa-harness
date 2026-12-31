# Karsa Desktop Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Aplikasi Mac yang membuat Karsa bisa dipakai tanpa terminal: setup, chat per folder, izin, dan ganti model.

**Architecture:** UI Blood (`blood/karsa_desktop`) menyalakan mesin Karsa sebagai executable terpisah (`karsa serve`), lalu bicara lewat HTTP dan SSE di `127.0.0.1`. Semua logika agen, izin, kunci API, dan penyimpanan tetap di mesin. Yang ditambah di mesin hanya API, tanpa mengubah format log atau config.

**Tech Stack:** Bun 1.4.5+, TypeScript, `node:http`, `bun test`; Blood 0.0.27 dengan `ui`, `ui.app`, `ui.desktop`, `http`, `md`.

**Spec:** [PRD.md](PRD.md)

## Global Constraints

- macOS 15 ke atas, Apple Silicon. RSS seluruh proses ≤ 140 MB saat diam, ≤ 300 MB setelah 200 balasan panjang. CPU diam ≤ 1%. Siap dipakai ≤ 3 detik. `Karsa.app` ≤ 150 MB.
- Bind hanya `127.0.0.1`. Token lewat environment `KARSA_WEB_TOKEN`. Token dan kunci API tidak pernah masuk argv, log, URL halaman, atau pesan error.
- Teks buatan aplikasi berbahasa Indonesia. Pesan mesin tetap berbahasa Inggris seperti kode yang ada.
- Ikuti `AGENTS.md`: aturan import (`test/architecture.test.ts`), tidak mengubah `package.json`, test tidak menyentuh `~/.karsa` atau `~/.ingatan`.
- Tidak pernah `as any` atau `@ts-ignore`.
- Commit, push, dan PR hanya atas perintah owner. Karena itu langkah commit tidak ditulis di tiap tugas.
- Versi Blood dikunci: `toolchain: "0.0.27"`. Naik versi adalah tugas tersendiri.
- Perilaku CLI, `karsa serve` tanpa flag baru, Telegram, dan ACP tidak berubah.

## Review Focus

1. Mesin mati di tengah jawaban: aplikasi mengatakannya dan menawarkan menyalakan ulang, bukan diam (Task 20).
2. Pertanyaan izin di sesi yang tidak sedang dibuka, lebih dari 5 menit: tetap menunggu (Task 6).
3. Hasil tool sebesar 1 MB atau satu baris sangat panjang: dipotong dengan tanda, UI tidak macet (Task 7, 15).
4. Kunci API ditempel dengan spasi atau baris baru di ujung: dirapikan, bukan ditolak penyedia (Task 5).
5. Sesi yang sama sedang dibuka di `karsa chat`: riwayat tetap terbaca, log tidak rusak (Task 7).

## Urutan

```
M0 Gerbang Blood ──────────────┐
                               ├─ keputusan owner ─ M3 Fondasi UI ─ M4 Layar ─ M5 Paket & uji
M1 Mesin executable ─ M2 API ──┘
```

M0 dan M1 bisa berjalan bersamaan. M1 dan M2 tetap terpakai kalau UI-nya pindah ke Electrobun. M3 tidak dimulai sebelum owner memutuskan hasil G1.

| Milestone | Tugas | Hasil yang bisa dicoba |
|---|---|---|
| M0 | 0 | `REPORT.md` berisi hasil G1.1 sampai G1.8 |
| M1 | 1–3 | Satu file executable Karsa yang lengkap, ikut mati bersama induknya |
| M2 | 4–9 | Semua kebutuhan layar bisa dicoba dengan `curl` |
| M3 | 10–13 | Aplikasi Blood menyala dan menampilkan satu sesi sebagai teks |
| M4 | 14–20 | Semua layar sesuai desain |
| M5 | 21–23 | DMG untuk penguji |

## File Structure

```
src/shared/runtime.ts                  isCompiled()
src/shared/wasm-file.d.ts              tipe untuk import *.wasm
src/cli/session/provider-presets.ts    daftar penyedia (pindahan dari commands/setup.ts)
src/cli/session/llm-setup.ts           menyimpan pilihan model ke config dan .env
src/cli/frontends/web/web-state.ts     config aktif, termasuk keadaan belum disetel
src/cli/frontends/web/web-setup.ts     rute /api/setup*
src/cli/frontends/web/web-history.ts   rute riwayat
scripts/build-engine.sh                membuat executable mesin
scripts/build-desktop.sh               membuat Karsa.app dan DMG
blood/karsa_desktop/                   aplikasi
  package.blood  main.blood            manifest dan titik masuk
  engine.blood                         menyalakan, memantau, mematikan mesin
  api.blood  events.blood              klien HTTP, pembaca SSE
  state.blood  update.blood            State, Msg, dan perubahan state (murni)
  markdown.blood                       markdown ke blok siap gambar (murni)
  tokens.blood  widgets.blood          warna, ukuran, komponen
  view_*.blood                         satu berkas per bagian layar
```

---

## M0: Gerbang Blood

### Task 0: Percobaan yang menjawab G1

Kode buangan di luar repo: `~/Code/karsa-desktop-blood-spike`. Tidak ada bagiannya yang disalin ke `blood/karsa_desktop` tanpa ditulis ulang.

**Files:** Create: `~/Code/karsa-desktop-blood-spike/REPORT.md` beserta aplikasi percobaannya.

- [ ] **Step 1: Pasang Blood 0.0.27.** Unduh `tools/install/install.sh` dari tag `v0.0.27`, baca isinya, lalu jalankan dengan `--version 0.0.27`. Catat semua yang dibuatnya. File shell startup tidak boleh berubah (bandingkan `shasum` sebelum dan sesudah). Pakai `BLOOD_CACHE_MAX_GB=3`.
- [ ] **Step 2: Buat satu jendela 1200×780** sesuai `design/4-bekerja.png`: sidebar, percakapan, kotak tulis `v.editor`. Data dari server SSE palsu lokal, tanpa model sungguhan.
- [ ] **Step 3: Teks campuran.** Coba dua cara: potongan per kata dalam baris yang membungkus sendiri, dan `v.canvas` dengan `ui.tokens` rich layout. Kalimat uji: "Ongkir dihitung di **satu tempat**, jadi cukup ubah `src/ongkir.ts` lalu jalankan test." pada lebar 640, 400, dan 280.
- [ ] **Step 4: Uji G1.3, G1.4, G1.7, G1.8** satu per satu di jendela sungguhan. Catat lolos atau tidak, dengan tangkapan layar.
- [ ] **Step 5: Ukur G1.1 dan G1.5** pada build release: 3 kali buka, 60 detik diam, lalu 200 balasan 150–300 kata. Jumlahkan RSS dan footprint UI beserta mesin, dan catat CPU 30 detik.
- [ ] **Step 6: Uji G1.6** dengan mesin dari Task 3. Kalau Task 3 belum selesai, pakai proses pengganti yang keluar saat stdin tertutup.
- [ ] **Step 7: Tulis `REPORT.md`:** tabel G1.1 sampai G1.8, angka mentah, cara yang dipilih untuk teks campuran, dan perintah untuk menghapus semuanya.

**Berhenti di sini.** Owner memutuskan lanjut dengan Blood atau pindah ke Electrobun. Setelah lolos, cocokkan signature Blood di Task 10–20 dengan API yang terbukti jalan di percobaan ini.

---

## M1: Mesin sebagai executable

### Task 1: Modul WASM ikut masuk ke executable

**Files:**
- Create: `src/shared/wasm-file.d.ts`
- Modify: `src/shared/search-wasm.ts:81`, `src/shared/compute-wasm.ts:34`, `src/permissions/perms-wasm.ts:99-112`, `src/cli/commands/doctor.ts`
- Test: `test/e2e/compiled.e2e.test.ts`, `test/cli/doctor.test.ts`

**Interfaces:**
- Produces: `isComputeWasmActive(): boolean` di `compute-wasm.ts`. `isSearchWasmAvailable()` dan `isPermsWasmActive()` sudah ada. `karsa doctor` mencetak baris `native kernels: search=wasm compute=wasm permissions=wasm` (`ts` untuk yang memakai cadangan).

- [ ] **Step 1: Tulis test yang gagal** di `test/e2e/compiled.e2e.test.ts`. `beforeAll` menjalankan `bun build --compile src/cli/main.ts --outfile <tmp>/karsa`, lalu executable dijalankan dari folder sementara dengan `KARSA_HOME` sementara.

```ts
test("the executable carries the native kernels", async () => {
  const { stdout } = await runCompiled(["doctor"]);
  expect(stdout).toContain("native kernels: search=wasm compute=wasm permissions=wasm");
});
```

- [ ] **Step 2: Jalankan** `bun test ./test/e2e/compiled.e2e.test.ts`. Harapan: gagal.
- [ ] **Step 3: Ganti path tetap dengan import berkas**, contohnya `import permsWasm from "../../blood/karsa_perms/karsa_perms.wasm" with { type: "file" };`. Cara ini sudah dicoba: jalan dari source dan dari executable. `wasm-file.d.ts` berisi `declare module "*.wasm" { const path: string; export default path; }`, karena tanpa itu `tsc` gagal dengan TS2307. Pemuatan tetap malas, dan override path untuk test tetap ada.
- [ ] **Step 4: Tambah baris `native kernels`** di `doctor`.
- [ ] **Step 5: Jalankan** test tadi, `bun run typecheck`, `bun test ./test/architecture.test.ts`, dan test kesamaan WASM yang sudah ada. Harapan: lolos semua.

### Task 2: Perilaku yang salah di dalam executable

**Files:**
- Create: `src/shared/runtime.ts`, `scripts/build-engine.sh`
- Modify: `src/cli/main.ts`, `src/tools/grep-regex.ts:57-70`, `src/tools/grep-regex-child.ts`
- Test: `test/e2e/compiled.e2e.test.ts`

**Interfaces:**
- Produces: `isCompiled(): boolean` (benar bila `import.meta.dir` diawali `/$bunfs/` atau `B:\~BUN`). `scripts/build-engine.sh <outfile>` membuat executable dengan `--no-compile-autoload-dotenv --no-compile-autoload-bunfig`. `beforeAll` di test memakai skrip ini.

- [ ] **Step 1: Tulis test yang gagal:**

```ts
test("no launcher warning from the executable", async () => {
  const { stderr } = await runCompiled(["--version"]);
  expect(stderr).toBe("");
});
test("a .env in the working folder is not loaded", async () => {
  await writeFile(join(cwd, ".env"), "KARSA_HOME=/nonexistent\n");
  expect((await runCompiled(["--version"])).code).toBe(0);
  expect((await runCompiled(["doctor"])).stdout).not.toContain("/nonexistent");
});
test("grep with a JavaScript-only regex works", async () => {
  // model palsu memanggil grep { pattern: "foo(?=bar)", regex: true } pada berkas berisi "foobar"
  expect(await grepThroughCompiled("foo(?=bar)")).toContain("1 match");
});
```

- [ ] **Step 2: Jalankan.** Harapan: test pertama dan ketiga gagal. Sesuaikan `"1 match"` dengan teks hasil `grep` yang sebenarnya sebelum lanjut.
- [ ] **Step 3: Lewati peringatan launcher** bila `isCompiled()`.
- [ ] **Step 4: Anak proses regex.** Bila `isCompiled()`, jalankan `[process.execPath, "__grep-regex-child", String(process.pid)]`. `main.ts` mengenali argumen itu sebelum `runCli` dan memuat `../tools/grep-regex-child` dengan `import()` literal. Bila tidak, perintah lama dipakai.
- [ ] **Step 5: Jalankan** test tadi dan `bun test ./test/tools ./test/architecture.test.ts`. Harapan: lolos.

### Task 3: Mesin memberi tahu kapan siap, dan mati bersama induknya

**Files:**
- Modify: `src/cli/frontends/web/web.ts` (`SERVE_OPTIONS`, `SERVE_HELP`, `serveCommand`)
- Test: `test/e2e/serve-lifecycle.e2e.test.ts`

**Interfaces:**
- Produces: `--ready-file <path>`, ditulis atomik dengan mode 0600 setelah server mendengarkan, dan dihapus saat berhenti. Isinya `{ "api": 1, "port": number, "pid": number, "version": string }`. `--exit-on-stdin-close`: berhenti lewat jalur yang sama dengan SIGINT saat stdin tertutup.

- [ ] **Step 1: Tulis test yang gagal:**

```ts
test("the ready file names the port and holds no token", async () => {
  const p = startServe(["--port", "0", "--ready-file", ready], { KARSA_WEB_TOKEN: "secret-token" });
  const info = JSON.parse(await waitForFile(ready));
  expect(info).toMatchObject({ api: 1, pid: p.pid });
  expect((await fetch(`http://127.0.0.1:${info.port}/api/health`, { headers: { "x-karsa-token": "secret-token" } })).status).toBe(200);
  expect(JSON.stringify(info)).not.toContain("secret-token");
  expect((await stat(ready)).mode & 0o777).toBe(0o600);
});
test("closing stdin stops the server and its running tools", async () => {
  const p = await startServeWithRunningBash("sleep 60"); // --exit-on-stdin-close
  p.stdin.end();
  expect(await exitWithin(p, 5000)).toBe(true);
  expect(isAlive(p.bashPid)).toBe(false);
});
```

- [ ] **Step 2: Jalankan.** Harapan: gagal karena flag tidak dikenal.
- [ ] **Step 3: Implementasikan** kedua flag dengan `atomicWriteFile` dan `finish()` yang sudah ada. Tanpa flag, stdin tidak dibaca.
- [ ] **Step 4: Jalankan** test tadi dan `bun test ./test/cli/web.test.ts`. Harapan: lolos.

---

## M2: API untuk aplikasi

Semua rute memakai penjaga yang ada (`targetAllowed`, `authorized`, `contentTypeAllowed`). Error berbentuk `{ "error": string, "code"?: string }`. Test baru memakai `startWeb` dari `test/cli/web.test.ts`, yang dipindahkan ke `test/cli/web-support.ts`.

### Task 4: Menyala tanpa config

**Files:**
- Create: `src/cli/frontends/web/web-state.ts`, `test/cli/web-support.ts`
- Modify: `src/cli/frontends/web/web.ts`, `web-routes.ts`
- Test: `test/cli/web-state.test.ts`

**Interfaces:**
- Produces:

```ts
export interface WebState {
  current(): { loaded: LoadedConfig; sessions: SessionRegistry } | undefined;
  /** Membaca ulang config dan `<home>/.env`, lalu membuat registry bila belum ada. */
  reload(): Promise<void>;
  problem(): string | undefined;
}
```

  Flag `--allow-setup`: `karsa serve` tetap menyala saat config tidak ada atau tidak sah. Ditolak pada bind non-loopback. `GET /api/state` menjawab `{ api: 1, version, configured, problem?, setup: boolean, defaults?: { provider, model, effort, permissionMode, mode }, modes }`. Rute sesi menjawab 409 `code: "not_configured"` selama belum disetel.

- [ ] **Step 1: Tulis test yang gagal:** tanpa config dan tanpa flag, perilaku lama (pesan `llm section is missing`, exit 1). Dengan flag, `GET /api/state` memberi `configured: false` dan `POST /api/sessions` memberi 409 `not_configured`. Dengan config sah, `configured: true` dan `defaults.model` sama dengan config. `--allow-setup --host 0.0.0.0` ditolak dengan exit 2.
- [ ] **Step 2: Jalankan** `bun test ./test/cli/web-state.test.ts`. Harapan: gagal.
- [ ] **Step 3: Implementasikan.** `RouteContext` memegang `state: WebState`, bukan `loaded` dan `sessions` langsung.
- [ ] **Step 4: Jalankan** test tadi dan `web.test.ts`. Harapan: lolos.

### Task 5: Setup dari aplikasi

**Files:**
- Create: `src/cli/session/provider-presets.ts`, `src/cli/session/llm-setup.ts`, `src/cli/frontends/web/web-setup.ts`
- Modify: `src/cli/commands/setup.ts` (memakai kedua modul baru, `buildConfig` tetap diekspor dari sini)
- Test: `test/cli/web-setup.test.ts`, `test/cli/setup.test.ts` tetap lolos tanpa diubah

**Interfaces:**
- Produces:

```ts
export interface ProviderPreset { name: string; provider: LlmProviderName; baseUrl?: string; apiKeyEnv: string; hint: string }
export const PRESETS: readonly ProviderPreset[];

export interface LlmSetupInput { preset: string; model: string; apiKey?: string; baseUrl?: string }
export function saveLlmSetup(deps: CliDeps, input: LlmSetupInput): Promise<{ path: string; backup?: string }>;
```

  - `GET /api/setup/providers` → `{ providers: { id, needsKey, hasKey }[] }`, isi `PRESETS` ditambah `custom`.
  - `POST /api/setup/models` `{ preset, apiKey?, baseUrl? }` → `{ models: string[] }`, atau 422 `{ error, code }` dengan `code` dari `ModelFetchFailure.reason`. Batas waktu 10 detik.
  - `POST /api/setup` dengan `LlmSetupInput` → `{ ok: true }`, lalu `state.reload()`.
  - Ketiganya 404 bila server tidak dijalankan dengan `--allow-setup`.
  - `custom` memakai variabel `KARSA_CUSTOM_API_KEY`, atau tanpa kunci bila kosong. Config baru memakai memori `none`. Config lama mempertahankan memorinya.

- [ ] **Step 1: Tulis test yang gagal**, dengan `listModels` palsu:

```ts
test("a pasted key is trimmed, stored privately and never echoed", async () => {
  const res = await post("/api/setup", { preset: "anthropic", model: "claude-sonnet-5-6", apiKey: "  sk-test-123\n" });
  expect(await res.text()).not.toContain("sk-test-123");
  expect(await readFile(join(home, ".env"), "utf8")).toContain('ANTHROPIC_API_KEY="sk-test-123"');
  expect(await readFile(join(home, "config.toml"), "utf8")).not.toContain("sk-test-123");
  expect((await (await get("/api/state")).json()).configured).toBe(true);
});
test("a refused key says so", async () => {
  listModels = () => Promise.reject(new Error("HTTP 401"));
  const res = await post("/api/setup/models", { preset: "anthropic", apiKey: "bad" });
  expect(res.status).toBe(422);
  expect((await res.json()).code).toBe("auth");
});
```

  Tambahan: kunci dengan spasi atau baris baru di tengah ditolak 400; config lama tersimpan sebagai `config.toml.bak`; `ollama` berhasil tanpa kunci; sesi yang dibuka tepat setelah setup memakai kunci baru tanpa menyalakan ulang server.
- [ ] **Step 2: Jalankan.** Harapan: gagal.
- [ ] **Step 3: Pindahkan** `PRESETS`, `buildConfig`, `pinSections`, `pickExtras` tanpa mengubah perilaku, lalu buat rutenya. `classifyModelFetchError` di `model-catalog.ts` diekspor.
- [ ] **Step 4: Jalankan** kedua berkas test dan test arsitektur. Harapan: lolos.

### Task 6: Status semua sesi dalam satu aliran

**Files:**
- Modify: `src/cli/frontends/web/web-sessions.ts`, `web-routes.ts`
- Test: `test/cli/web-events.test.ts`

**Interfaces:**
- Produces: `type SessionState = "idle" | "working" | "waiting"` (`waiting` bila ada pertanyaan terbuka, `working` bila `busy` atau `active > 0`). `GET /api/sessions?offset=&limit=` → `{ sessions: (ListedSession & { state: SessionState })[], hasMore }`, dengan `limit` bawaan 100. `GET /api/events` (SSE): `session` `{ sessionId, cwd, state }` tiap kali berubah, `removed` `{ sessionId }`, dan keadaan semua sesi hidup saat tersambung.

- [ ] **Step 1: Tulis test yang gagal:** urutan `working`, `waiting`, `working`, `idle` untuk satu prompt dengan satu izin. Lalu, dengan timer palsu, pertanyaan di sesi tanpa pelanggan **tidak** batal setelah 6 menit selama ada pelanggan `/api/events`, dan batal bila tidak ada pelanggan sama sekali (BUG-24 tetap berlaku).
- [ ] **Step 2: Jalankan.** Harapan: gagal.
- [ ] **Step 3: Implementasikan** dengan satu `createSseHub` tingkat server. `connected` pada pertanyaan menjadi `hub.size > 0 || serverHub.size > 0`. Aturan menutup sesi yang diam 15 menit tetap memakai pelanggan sesinya.
- [ ] **Step 4: Jalankan** test tadi dan `web.test.ts`. Harapan: lolos.

### Task 7: Riwayat tanpa menyalakan sesi

**Files:**
- Create: `src/cli/frontends/web/web-history.ts`
- Modify: `web-routes.ts`
- Test: `test/cli/web-history.test.ts`

**Interfaces:**
- `GET /api/sessions/:id/events?after=` memberi nomor pada event (`id:`). Klien yang koneksinya putus mengirim nomor terakhirnya di `after` (atau header `Last-Event-ID`): `event: stream` dengan `{"resumed":true}` lalu tepat yang terlewat, atau `{"resumed":false}` lalu pertanyaan yang masih terbuka, dan riwayat harus dibaca ulang. Disimpan paling banyak 1 MB per sesi, 30 detik sesudah klien terakhir pergi. Tanpa `after` format lama tidak berubah.
- `slim=1` (hanya nilai `1`; hanya di stream sesi, `GET /api/events` tetap) memberi event `agent` versi ringkas, yaitu yang dibaca halaman web dan Karsa Desktop: tanpa `turn_end`, `tool_execution_update`, pesan role `tool`, dan `message_update` selain `text_delta` (juga thinking); `message_start` kosong (`content: []`); `message_end` tanpa blok thinking/opaque dan tanpa `providerData`/`origin`; data gambar dikosongkan; `result.details` di `tool_execution_end` tinggal `{"startLine":n}` atau tidak ada. Nomor event sama untuk kedua versi, jadi klien ringkas melihat loncatan; saat menyambung lagi kirim `slim=1` lagi bersama nomor terakhir, kalau tidak jawabannya `{"resumed":false}`. Engine lama mengabaikan `slim`.
- Produces: `GET /api/sessions/:id/history?limit=&before=` → `{ sessionId, cwd, title?, items: HistoryItem[], omitted: number }`. `HistoryItem` adalah `ConversationItem` ditambah `clipped?: true`. `limit` bawaan 400 item terakhir, maksimum 2000. `before=N` hanya melihat N item pertama: kirim `omitted` dari jawaban sebelumnya untuk halaman yang lebih lama. Setiap teks hasil tool dan setiap string di argumen dipotong pada 8.000 karakter.

- [ ] **Step 1: Tulis test yang gagal:** urutan `user`, `assistant_text`, `tool_call`, `tool_result` dari sesi tersimpan; sesi itu tidak menjadi hidup (`GET /api/sessions/:id` tetap 404); hasil tool 1 MB kembali dengan `clipped: true` dan seluruh jawaban di bawah 100 KB; id yang cocok di dua proyek 409; id berbentuk path 400; log dengan baris terakhir terpotong tetap terbaca, dan isinya sama persis sebelum dan sesudah dibaca.
- [ ] **Step 2: Jalankan.** Harapan: gagal.
- [ ] **Step 3: Implementasikan** dengan `findStoredSessionDirAnywhere`, `readStoredSession`, dan `conversationItems`.
- [ ] **Step 4: Jalankan.** Harapan: lolos.

### Task 8: Model, usaha, dan mode izin

**Files:**
- Modify: `src/cli/session/model-command.ts`, `host-commands.ts`, `session-host.ts`, `web-routes.ts`
- Test: `test/cli/web-models.test.ts`

**Interfaces:**
- Produces:

```ts
export interface ModelEntry { provider: string; providerName: string; model: string; section: string; favorite: boolean; current: boolean }
// ModelCommand dan SessionHost mendapat: modelEntries(): Promise<ModelEntry[]>
```

  - `GET /api/sessions/:id/models` → `{ models: ModelEntry[] }`.
  - `PATCH /api/sessions/:id` `{ model?, provider?, effort?, permissionMode? }` → keadaan sesi: `{ sessionId, cwd, model, provider, effort, permissionMode, mode, state }`. `GET /api/sessions/:id` memberi bentuk yang sama ditambah `busy`.
  - `effort`: `low|medium|high|xhigh|max|off`. `permissionMode`: `strict|ask|auto-edit|auto`. Nilai lain 400. Ganti model saat bekerja 409. Permintaan yang ditolak tidak mengubah apa pun.

- [ ] **Step 1: Tulis test yang gagal** untuk setiap butir di atas, ditambah: favorit muncul dengan `favorite: true`, dan `PATCH` berisi model sah serta `effort` tidak sah tidak mengganti modelnya.
- [ ] **Step 2: Jalankan.** Harapan: gagal.
- [ ] **Step 3: Implementasikan** dengan `session.setModel`, `agent.setEffort`, dan `session.setPermissionMode`. Semua nilai diperiksa sebelum ada yang diterapkan.
- [ ] **Step 4: Jalankan** test tadi dan `bun test ./test/cli/model-picker.test.ts`. Harapan: lolos.

### Task 9: Prompt tanpa menunggu, dan izin yang bisa diterjemahkan

**Files:**
- Modify: `web-routes.ts`, `src/core/hooks.ts:99-109`, `src/permissions/gate.ts:281-286`
- Test: `test/cli/web-prompt.test.ts`, `test/permissions/gate.test.ts`

**Interfaces:**
- Produces:
  - `POST /api/sessions/:id/prompt` `{ text, wait: false }` → 202 `{ mode: "started" }`. Hasilnya datang di aliran sesi sebagai `turn_result` `{ stopReason, explanation? }`. Tanpa `wait: false`, perilaku lama.
  - `PermissionRequest.options[]` mendapat `scope?: { kind: "bash_prefix" | "tool_in_cwd" | "tool" | "tool_resource"; value: string }` pada `allow_always`. Nama berbahasa Inggris tetap ada, jadi front-end lain tidak berubah.

- [ ] **Step 1: Tulis test yang gagal:** `wait: false` kembali sebelum model selesai, lalu `turn_result` datang tepat satu kali, juga saat turn gagal. Izin untuk `npm test` punya `scope: { kind: "bash_prefix", value: "npm test" }`.
- [ ] **Step 2: Jalankan.** Harapan: gagal.
- [ ] **Step 3: Implementasikan.** Error dari prompt yang tidak ditunggu harus menjadi `turn_result`, bukan unhandled rejection.
- [ ] **Step 4: Jalankan** `bun run typecheck && bun test`. Harapan: lolos semua. Di shell dengan `TERM=dumb` atau `NO_COLOR`, 8 test TTY gagal. Itu sudah terjadi sebelum rencana ini, jadi jalankan dengan `env -u NO_COLOR TERM=xterm-256color`.

---

## M3: Fondasi aplikasi

Dikerjakan setelah G1 lolos. Test Blood dijalankan dengan `blood test blood/karsa_desktop/`. Fungsi murni diuji tanpa jendela, dan tampilan diuji dengan `ui.Scene` serta `ui.FakeShell`.

### Task 10: Paket, warna, dan komponen dasar

**Files:** Create: `blood/karsa_desktop/{package,main,tokens,widgets}.blood`, `widgets_tests.blood`, `.gitignore` (sama dengan paket `blood/*` lain)

**Interfaces:**
- Produces: `tokens.Palette` dengan nilai dari desain:

| Nama | Nilai | Nama | Nilai |
|---|---|---|---|
| `strip` | `#0B0B0B` | `text3` | `#8C8C8C` |
| `panel` | `#141414` | `ghost` | `#212121` |
| `raised` | `#1F1F1F` | `solid` / `solid_ink` | `#EDEDED` / `#141414` |
| `hover` | `#2B2B2B` | `wait` | `#E8B04A` |
| `line` | putih 10% | `add` / `add_bg` | `#86C79B` / `#1A2A1F` |
| `text` / `text2` | `#EDEDED` / `#A6A6A6` | `bad` / `scrim` | `#EE8F84` / hitam 65% |

  Ukuran huruf 12, 13, 14. Radius 8 dan 12. Lebar sidebar 256, kolom percakapan 640. Widget: `list_row`, `session_row`, `folder_row`, `button`, `icon_button`, `picker_label`, `wordmark`.

- [ ] **Step 1:** Tulis test: setiap pasangan teks dan latar yang dipakai punya kontras minimal 4,5:1. `session_row` dengan status menunggu punya nama aksesibel berisi "menunggu jawaban".
- [ ] **Step 2:** Implementasikan. Jendela 1200×780, minimum 800×560, `Toolbar.Unified`.
- [ ] **Step 3:** Jalankan `blood test` dan `blood run`. Harapan: lolos, jendela kosong berwarna benar.

### Task 11: Menyalakan dan memantau mesin

**Files:** Create: `engine.blood`, `engine_tests.blood`

**Interfaces:**
- Consumes: flag dan berkas dari Task 3.
- Produces: `Engine.start(bin: str, home_dir: str) -> Engine`, `Engine.info() -> EngineInfo { port, token, version }`, `Engine.stop(move e)`. Gagal dengan `EngineError.{ NotFound, NotReady { log }, WrongApi { found } }`.

- [ ] **Step 1:** Tulis test dengan skrip pengganti mesin: siap dalam batas 10 detik; `NotReady` membawa 20 baris stderr terakhir tanpa token; `api` selain 1 menjadi `WrongApi`; `stop` menutup stdin, menunggu 5 detik, lalu SIGKILL.
- [ ] **Step 2:** Implementasikan dengan `std.sys.spawn_stdin` (stdin menjadi tali pengaman) dan token acak 32 byte lewat environment. Argumen: `serve --port 0 --allow-setup --exit-on-stdin-close --ready-file <tmp>`. Lingkungan proses diambil dari login shell supaya `PATH` pengguna terbaca.
- [ ] **Step 3:** Jalankan test, lalu ulangi G1.6 dengan mesin sungguhan. Harapan: mesin mati dalam 2 detik setelah `kill -9`.

### Task 12: Klien API dan state

**Files:** Create: `api.blood`, `events.blood`, `state.blood`, `update.blood`, masing-masing dengan `_tests.blood`

**Interfaces:**
- Consumes: semua rute Task 4–9.
- Produces: `State` (folder, sesi, sesi terbuka, item percakapan, pertanyaan, koneksi), `Msg`, dan `update(mut s: State, move msg: Msg, mut cmds: ui.Cmds<Msg>)`. Item percakapan: `User`, `Text`, `Tool { action, target, result, diff }`, `Notice`, `Failed`.

- [ ] **Step 1:** Tulis test untuk `update` tanpa jaringan:
  - `text_delta` bertubi-tubi menjadi satu item `Text`.
  - `tool_execution_start` lalu `_end` menjadi satu item `Tool`. `edit` menjadi aksi "Ubah" dengan hasil "2 baris ditambah".
  - `turn_result` dengan `stopReason` selain `end_turn` menjadi `Failed` berisi `explanation`.
  - Event milik sesi lain hanya mengubah statusnya di sidebar.
  - Riwayat lalu aliran langsung tidak menggandakan item.
  - Aliran putus lalu tersambung lagi: riwayat dimuat ulang, dan teks yang sudah tampil tidak hilang selama menunggu.
- [ ] **Step 2:** Implementasikan. Jaringan berjalan di tugas latar dan membangunkan jendela lewat `Shell.fd`. Hasil tool dipetakan ke aksi: `read` Baca, `write` Tulis, `edit` dan `apply_patch` Ubah, `bash` Jalankan, `grep` dan `glob` Cari, `ls` Lihat, `web_fetch` dan `web_search` Web. Yang lain memakai nama aslinya.
- [ ] **Step 3:** Jalankan test. Harapan: lolos.

### Task 13: Markdown

**Files:** Create: `markdown.blood`, `markdown_tests.blood`

**Interfaces:**
- Produces: `parse(src: str) -> Vec<MdBlock>`, dengan `MdBlock.{ Paragraph, Heading, Code { lang, text }, List, Quote, Table, Rule }` dan potongan sebaris `Span { text, bold, italic, code, link }`. Dibangun di atas `md.EventStream`.

- [ ] **Step 1:** Tulis test: kalimat uji Task 0 menghasilkan lima potongan dengan tanda yang benar; blok kode yang belum ditutup saat streaming tetap `Code`; HTML mentah menjadi teks; tautan `javascript:` menjadi teks biasa; memotong teks di setiap posisi byte lalu menggabungkannya memberi hasil yang sama dengan mengurai sekaligus.
- [ ] **Step 2:** Implementasikan, lalu gambar dengan cara yang terpilih di Task 0. Hanya blok terakhir yang diurai ulang selama streaming.
- [ ] **Step 3:** Jalankan test. Harapan: lolos.

---

## M4: Layar

Setiap tugas selesai bila test `ui.Scene` lolos **dan** tangkapan layarnya sudah dibandingkan dengan gambar di `design/`.

### Task 14: Sidebar dan kerangka
**Files:** Create: `view_shell.blood`, `view_sidebar.blood`. **Acuan:** `design/4-bekerja.png`, `design/7-sidebar-tutup.png`. **PRD:** R5, R6.
- [ ] Test: sesi terkelompok per folder dan terurut terbaru; ⌘B menyembunyikan dan menampilkan; titik kuning muncul di tombol sidebar saat sidebar tertutup dan ada sesi lain yang menunggu; waktu tampil sebagai "baru saja", "2 jam", "kemarin", "6 hari"; judul panjang dipotong satu baris.
- [ ] Implementasikan dan bandingkan dengan desain. Grup "Disematkan" tidak dibuat.

### Task 15: Percakapan
**Files:** Create: `view_conversation.blood`. **Acuan:** `design/4-bekerja.png`. **PRD:** R8, R10, R11, R13, R14.
- [ ] Test: hanya item yang terlihat (dan sedikit di luarnya) yang digambar pada 500 item; tampilan mengikuti teks baru hanya bila pengguna sudah di paling bawah; "Salin" menyalin markdown aslinya, bukan tampilannya; item `clipped` menampilkan "Dipotong, terlalu panjang untuk ditampilkan"; satu baris 100.000 karakter tidak membuat frame melewati 33 ms.
- [ ] Implementasikan dengan `v.list`. Nomor baris diff hanya tampil bila `startLine` tersedia.

### Task 16: Kotak tulis, izin, dan pertanyaan
**Files:** Create: `view_composer.blood`, `view_ask.blood`. **Acuan:** `design/5-minta-izin.png`. **PRD:** R12, R15, R16, R17.
- [ ] Test: Enter mengirim, Shift+Enter baris baru; draf tersimpan per sesi; Esc menghentikan hanya saat bekerja; pertanyaan menggantikan kotak tulis dan draf kembali setelah dijawab; `detail` tampil lengkap dan bisa digulir; opsi yang tidak dikirim mesin tidak muncul; Esc membuka isian alasan, dan Enter di sana mengirim `reject_once` beserta `feedback`; Enter ganda tidak menjawab pertanyaan berikutnya (jeda 400 ms); `ask_user` tanpa pilihan langsung berupa isian.
- [ ] Label: "Izinkan sekali", "Selalu izinkan {value} di proyek ini", "Izinkan semua perintah bash di sesi ini" (tool lain: "Izinkan {tool} di sesi ini"), "Tolak dan beri alasan".

### Task 17: Setup
**Files:** Create: `view_setup.blood`. **Acuan:** `design/1-setup.png`, `design/2-setup-kunci-ditolak.png`. **PRD:** R1–R4.
- [ ] Test: `configured: false` membuka layar ini; Ollama tidak menampilkan isian kunci; `auth` menampilkan "{Penyedia} menolak kunci ini. Salin ulang, lalu tempel lagi."; `network` dan `timeout` menampilkan "{Penyedia} tidak bisa dihubungi. Periksa internet, lalu coba lagi."; Ollama yang mati menampilkan "Ollama tidak jalan. Buka aplikasinya, lalu coba lagi."; tombol "Mulai" aktif hanya bila model sudah dipilih; kunci hilang dari state setelah tersimpan.
- [ ] Implementasikan. "Pengaturan" di sidebar membuka layar yang sama dengan nilai yang sekarang.

### Task 18: Model, usaha, mode izin
**Files:** Create: `view_picker.blood`. **Acuan:** `design/6-ganti-model.png`. **PRD:** R19.
- [ ] Test: ketik untuk menyaring, panah dan Enter memilih, Esc menutup tanpa mengubah; 409 menampilkan "Tunggu tugas ini selesai untuk mengganti model."; label mode izin "tanya semua", "tanya dulu", "edit otomatis", "otomatis" untuk `strict`, `ask`, `auto-edit`, `auto`; label usaha "rendah", "sedang", "tinggi", "sangat tinggi", "maksimal", "mati".
- [ ] Implementasikan. Memilih "otomatis" menampilkan satu kalimat: "Karsa akan menjalankan perintah tanpa bertanya di sesi ini."

### Task 19: Sesi baru dan pencarian
**Files:** Create: `view_home.blood`. **Acuan:** `design/3-sesi-baru.png`. **PRD:** R7, R9.
- [ ] Test: folder terakhir dipakai terpilih; dialog macOS yang dibatalkan tidak mengubah apa pun; folder yang sudah dihapus menampilkan "Folder ini sudah tidak ada."; tidak ada sesi yang dibuat sebelum pesan dikirim, atau model atau izin dibuka; ⌘K mencari judul dan folder tanpa membedakan huruf besar.
- [ ] Implementasikan. Daftar "Terakhir diubah Karsa" tidak dibuat.

### Task 20: Keluar, putus, dan menyala ulang
**Files:** Create: `view_dialog.blood`. **Acuan:** `design/8-keluar.png`. **PRD:** R18, R20–R22.
- [ ] Test: ⌘Q tanpa tugas langsung keluar; dengan tugas menampilkan dialog, dan jumlah tugasnya benar; mesin mati di tengah jawaban menampilkan "Mesin Karsa berhenti. Percakapan sampai sini sudah tersimpan." dengan tombol "Nyalakan lagi"; setelah menyala ulang, sesi yang sama terbuka beserta drafnya; mati 3 kali dalam satu menit berhenti mencoba dan menampilkan 20 baris log terakhir.
- [ ] Implementasikan dengan `Shell.on_quit` dan `QuitPolicy.Ask`.

---

## M5: Paket dan uji

### Task 21: `Karsa.app` dan DMG
**Files:** Create: `scripts/build-desktop.sh`, `blood/karsa_desktop/macos/Info.plist`, `blood/karsa_desktop/macos/icon.icns`
- [ ] Skrip membuat mesin (Task 2), UI release, lalu `Karsa.app/Contents/{MacOS/Karsa,Resources/karsa-engine}`, menandatangani ad-hoc (`codesign -s -`) dari dalam ke luar, dan membuat DMG ke `dist/` (sudah ada di `.gitignore`).
- [ ] `Info.plist` berisi alasan akses folder (`NSDocumentsFolderUsageDescription`, `NSDesktopFolderUsageDescription`, `NSDownloadsFolderUsageDescription`): "Karsa membaca dan mengubah file di folder yang kamu pilih." Uji folder kerja di `~/Documents`, termasuk saat izin macOS ditolak: aplikasi menampilkan "macOS belum mengizinkan Karsa membuka folder ini." beserta cara membukanya.
- [ ] Periksa: `codesign --verify --deep --strict` lolos; ukuran ≤ 150 MB; aplikasi jalan setelah disalin ke `/Applications` di akun Mac lain yang tidak punya Bun, Blood, atau `~/.karsa`; di Mac tanpa Xcode Command Line Tools, membuka aplikasi dan satu percakapan tanpa tool tidak memunculkan dialog pemasangan.

### Task 22: Uji penerimaan
**Files:** Create: `docs/desktop/ACCEPTANCE.md`
- [ ] Ukur ulang semua angka PRD bagian 4 pada DMG, dengan cara yang sama seperti Task 0. Tulis angka mentahnya, termasuk yang gagal.
- [ ] Jalankan satu tugas sungguhan per penyedia yang tersedia, minimal satu kompatibel OpenAI dan Anthropic. Kunci disediakan owner.
- [ ] Uji dengan 3 orang yang belum pernah memakai Karsa. Catat di mana mereka berhenti, tanpa membantu.
- [ ] Telusuri R1–R22 satu per satu dengan bukti. Lewati semua layar dengan keyboard saja, lalu dengan VoiceOver.

### Task 23: Dokumentasi
**Files:** Modify: `README.md` (Indonesia dan Inggris), `CHANGELOG.md`, `docs/PLAN.md` (status), `AGENTS.md` (aturan `blood/karsa_desktop` dan perintah build)
- [ ] Tulis cara memasang DMG tanpa notarization, batasan yang diketahui, dan apa yang belum diverifikasi.

---

## Cakupan PRD

| PRD | Tugas | PRD | Tugas |
|---|---|---|---|
| R1–R4 | 4, 5, 17 | R15–R17 | 9, 16 |
| R5, R6 | 6, 14 | R18 | 6, 20 |
| R7, R9 | 19 | R19 | 8, 18 |
| R8 | 7, 15 | R20 | 6, 20 |
| R10, R13 | 0, 13, 15 | R21 | 3, 11 |
| R11, R14 | 9, 12, 15 | R22 | 7, 11, 20 |
| R12 | 9, 16 | Bagian 4 | 0, 22 |

## Belum pasti

- Signature Blood di M3 dan M4 dibaca dari dokumentasi dan source v0.0.27, belum pernah dikompilasi di sini. Task 0 yang memastikannya.
- Desain untuk `ask_user`, layar mesin berhenti, dan sesi kosong belum ada di FigCraft. Dibuat sebelum M4, memakai komponen yang sudah ada.
- Ikon aplikasi belum ada. Tulisan "karsa" di desain masih usulan.
