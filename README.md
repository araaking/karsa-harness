<p align="center">
  <h1 align="center">Karsa</h1>
  <p align="center">
    <strong>Harness agen AI kecil untuk terminal — model adalah otaknya, Karsa memberi tangan, rem, dan buku catatan.</strong><br />
    <em>A small AI agent harness for the terminal — the model is the brain, Karsa provides the hands, brakes, and notebook.</em>
  </p>
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" /></a>
  <img alt="Status: v0.5-dev Experimental" src="https://img.shields.io/badge/Status-v0.5--dev_Experimental-orange.svg" />
  <img alt="Runtime: Bun" src="https://img.shields.io/badge/Runtime-Bun-black.svg" />
  <img alt="Language: TypeScript" src="https://img.shields.io/badge/Language-TypeScript-3178C6.svg" />
  <img alt="Tested on: Linux; earlier versions on Windows 11 with Git Bash" src="https://img.shields.io/badge/Tested_on-Linux_%7C_Windows_11_(earlier)-lightgrey.svg" />
</p>

<p align="center">
  <a href="#indonesia"><strong>🇮🇩 Bahasa Indonesia</strong></a>
  &nbsp;|&nbsp;
  <a href="#english"><strong>🇬🇧 English</strong></a>
</p>

<p align="center">
  <a href="CHANGELOG.md">Changelog</a> ·
  <a href="docs/PLAN.md">Rencana / Plan</a> ·
  <a href="AGENTS.md">AGENTS.md</a> ·
  <a href="NOTICE">NOTICE</a>
</p>

---

Karsa is a small, general-purpose AI agent harness written in TypeScript and Bun. It will not make a model smarter — intelligence comes from the model. What it offers is a codebase you can read in an afternoon, a free choice of model, a clear permission system, and a memory layer you can switch on, off, or replace.

Karsa adalah harness agen AI kecil untuk tujuan umum, ditulis dengan TypeScript dan Bun. Karsa tidak membuat model lebih pintar — kecerdasan datang dari model. Nilainya ada pada kode yang bisa dibaca dalam satu sore, kebebasan memilih model, sistem izin yang jelas, dan lapisan memori yang bisa dinyalakan, dimatikan, atau diganti.

<details>
<summary><strong>Daftar isi / Table of contents</strong> — klik untuk membuka / click to expand</summary>

- 🇮🇩 [Bahasa Indonesia](#indonesia)
  - [Gambaran umum](#id-gambaran-umum) · [Fitur](#id-fitur) · [Arsitektur](#id-arsitektur) · [Teknologi](#id-teknologi) · [Persyaratan](#id-persyaratan) · [Instalasi](#id-instalasi) · [Karsa Desktop](#id-desktop) · [Konfigurasi](#id-konfigurasi) · [Env var](#id-env-var) · [Mulai cepat](#id-mulai-cepat) · [Pemakaian](#id-pemakaian) · [Pengembangan & pengujian](#id-pengembangan) · [Roadmap](#id-roadmap) · [FAQ](#id-faq) · [Kontribusi](#id-kontribusi) · [Lisensi](#id-lisensi)
- 🇬🇧 [English](#english)
  - [Overview](#en-overview) · [Features](#en-features) · [Architecture](#en-architecture) · [Tech stack](#en-tech-stack) · [Requirements](#en-requirements) · [Installation](#en-installation) · [Karsa Desktop](#en-desktop) · [Configuration](#en-configuration) · [Environment variables](#en-env-vars) · [Quick start](#en-quick-start) · [Usage](#en-usage) · [Development & testing](#en-development) · [Roadmap](#en-roadmap) · [FAQ](#en-faq) · [Contributing](#en-contributing) · [License](#en-license)

</details>

---

<a id="indonesia"></a>

## 🇮🇩 Bahasa Indonesia

<a id="id-gambaran-umum"></a>

### Gambaran umum

Karsa memberi model tangan (`read`, `write`, `edit`, `bash`, `grep`, `glob`, `ls`, `todo`), rem (izin `allow` / `ask` / `deny` dengan deny keras dan pemindai shell), dan buku catatan (memori lintas sesi lewat provider yang bisa diganti — bawaannya `ingatan`). Setiap sesi disimpan sebagai log JSONL event-sourced yang bisa di-replay, di-resume, di-branch, dan diekspor sebagai trajectory. Di atas itu ada skills, review latar belakang yang menyimpan hal yang layak disimpan, mode sesi, sub-agent satu tingkat, dan empat permukaan: CLI terminal, ACP untuk editor/UI, Web UI, dan bot Telegram. Untuk orang yang tidak memakai terminal ada juga [Karsa Desktop](#id-desktop), aplikasi Mac di atas API Web UI.

Status: **v0.5-dev, eksperimental.** Belum ada paket npm yang diterbitkan; versi mengikuti milestone di [`docs/PLAN.md`](docs/PLAN.md) dan [`CHANGELOG.md`](CHANGELOG.md).

<a id="id-fitur"></a>

### Fitur utama

- `karsa chat` interaktif, dan `karsa run` untuk skrip dan CI: prompt dari stdin, `--resume`, batas biaya dan langkah per run, satu baris hasil JSON, dan exit code yang jelas.
- Biaya terkendali: pagu per sesi, per hari, dan per bulan untuk semua front-end, dan `karsa stats` untuk melihat pemakaian per hari, model, dan permukaan.
- Setelah setiap turn, chat menampilkan ringkasan berkas yang berubah; `/diff` menampilkan isinya, `/undo` membatalkannya, dan `/handoff` melanjutkan di sesi baru dengan ringkasan singkat.
- Tool inti — `read`, `write`, `edit`, `bash`, `grep`, `glob`, `ls` — plus `todo` (checklist sesi) dan tool `subagent` bawaan untuk mendelegasikan satu tugas terbatas. Pencarian berjalan in-process (melewati `.git`/`node_modules`/file terignore) tanpa dependensi ripgrep/fd. `edit` dan `write` menolak berkas yang belum dibaca atau sudah berubah sejak dibaca; `write` juga menolak berkas yang baru dibaca sebagian (lewat `offset`/`limit`, atau ada baris yang terpotong) — baca sisanya, atau pakai `edit`.
- `grep` dengan `regex: true` mencocokkan di proses terpisah, jadi pola yang meledak (mis. `(a+)+$`) tidak membekukan sesi: Ctrl+C menghentikannya, dan setelah 10 detik pencocokan hasil sebagian dikembalikan dengan catatan.
- Dua jalur model: server kompatibel OpenAI Chat Completions apa pun dan Anthropic (klien HTTP tulisan sendiri, parser SSE sendiri).
- Izin berurutan yang jelas: deny keras → aturan deny → aturan allow/`--allow`/`--allow-all` → jawaban “selalu” tersimpan → grant sesi → allow bawaan read-only → tanya. Ditambah pemindai shell statis dan perlindungan berkas rahasia (`.env`, `*.pem`, kunci SSH, dst.). `karsa perm test "<perintah>"` menjelaskan keputusan untuk satu perintah tanpa menjalankannya.
- Memori pluggable lewat `MemoryProvider`: `ingatan` (bawaan), server MCP generik (`provider = "mcp"`), atau `none`. `config.toml` hanya menyimpan **nama** env var; API key boleh dari shell env atau disimpan terpisah di `~/.karsa/.env` (mode `0600` di POSIX) saat `karsa setup`.
- Log sesi JSONL dengan replay/resume/branch (`karsa sessions`, `--search`, `--branch --at <seq>`), kompaksi konteks terstruktur oleh model dengan fallback deterministik lokal saat jendela penuh (`[compaction] llm = false` untuk deterministik saja), dan ekspor trajectory ShareGPT/`messages` dengan redaksi rahasia bawaan. Log di-fsync pada titik penting (prompt, akhir turn, kompaksi, penutupan), diperbaiki bila ekornya terpotong crash, dan hanya boleh dibuka satu proses pada satu waktu.
- Loop guard & reflect-loop: panggilan identik beruntun diingatkan (sejak ke-3, lebih tegas sejak ke-8) di hasil tool-nya sendiri; model menerima status line ephemeral per turn; dan `[verify] command` (di folder terpercaya) otomatis menjalankan lint/typecheck setelah `write`/`edit` terakhir dalam satu kelompok panggilan.
- Keandalan model & workspace: chain fallback `[[llm.fallback]]` dengan cooldown otomatis, cache registri `models.dev` (`cache/models-dev.json`) di atas tabel harga/jendela bawaan, multi-edit & fuzzy indentasi di `edit`, checkpoint shadow-git per prompt di `chat` (`/undo`), dan snapshot otomatis pustaka skill sebelum kurator (`karsa skills snapshots` / `undo`).
- Diet token: schema tool dikirim dalam bentuk ter-minify (deskripsi per-field dibuang — hemat ~30% token schema di setiap panggilan model), output `grep`/`glob`/`ls` dibatasi, output `bash` yang berulang dipadatkan (`[bash] condense`; teks lengkap tetap tersimpan), output tool lama tidak dikirim ulang utuh, dan `karsa doctor` menampilkan estimasi token schema tool per panggilan.
- Folder terpercaya: `AGENTS.md` (atau `CLAUDE.md`) proyek, `.agents/rules`, `.agents/skills`, `.agents/commands`, dan `.agents/mcp.toml` hanya dimuat dari folder yang kamu trust (`karsa trust [folder]`, cabut dengan `--revoke`; atau `KARSA_TRUST_PROJECT=1` per run). Di TTY interaktif, `karsa chat` menampilkan prompt **Folder access** (`Trust and continue`, `Continue without trusting`, atau `Exit`); di non-TTY folder lain dilewati dengan satu peringatan — membuka repo hasil clone tidak lagi menyuntikkan instruksi. Trust berlaku untuk git root; `$HOME` yang dikelola git tidak mewakili folder di bawahnya, jadi subfolder tanpa `.git` sendiri (mis. arsip di `~/Downloads`) dipercaya (atau tidak) sendiri.
- Skills (`SKILL.md`) yang dimuat bertahap lewat `skill_view`, dikelola lewat `skill_manage` (create/patch/write_file/delete/import URL), dengan kondisi `platforms:`/`tools:` dan kurator berkala. Perubahan skill dari review latar belakang menunggu persetujuanmu (`karsa skills pending`).
- Review latar belakang single-flight (memori + skill, model bisa dipisah lewat `[review]`) yang berjalan berkala dan sekali saat keluar dari `chat`.
- Mode `minimal` / `standard` / `parallel`, tool paralel opt-in, thinking opsional, dan gambar dalam prompt maupun hasil tool MCP.
- `karsa acp`: Karsa sebagai agen Agent Client Protocol v1 (JSON-RPC per baris di stdout) untuk editor/UI seperti Zed dan troupe — termasuk delegasi fs/terminal ke klien, `set_mode`/`set_model`/`set_config_option`, dan server MCP dari klien (stdio, HTTP, SSE).
- Server MCP milikmu sendiri lewat `karsa mcp add` (stdio, HTTP, SSE), dipakai di semua front-end.
- `karsa serve`: Web UI satu halaman (daftar sesi, chat streaming SSE, izin dan `ask_user` dua arah; API selalu butuh token). `karsa telegram`: bot long-polling dengan allowlist chat/pengirim.

<a id="id-arsitektur"></a>

### Arsitektur

```mermaid
flowchart LR
    U[Pengguna / User] --> CLI[karsa cli<br/>chat · run · acp · serve · telegram]
    CLI --> CORE[core<br/>agent loop · events · replay · compaction]
    CORE --> LLM[llm<br/>openai-compat · anthropic]
    LLM --> P((Provider model / Model provider))
    CORE --> TOOLS[tools<br/>read · write · edit · bash · grep · glob · ls · todo]
    CORE --> GATE[permissions<br/>gate · shell scan · store]
    CLI --> MEM[memory<br/>MemoryProvider]
    MEM --> ING[(ingatan<br/>via MCP + CLI)]
    MEM --> MCPMEM[(server MCP generik / generic MCP server)]
    CLI --> SK[skills]
    CLI --> REV[review<br/>background review + curator]
    CLI --> ACPMCP[mcp<br/>MCP milikmu & dari klien ACP / yours & from ACP client]
    CORE --> LOG[(Log sesi JSONL / Session JSONL log)]
```

Aturan import dijaga oleh `test/architecture.test.ts`: `shared` adalah lapisan daun yang boleh dipakai semua modul; `core` hanya mengimpor `core`, `shared`, dan `llm/types`; `llm`/`config` hanya mengimpor `shared`; `tools`/`permissions`/`memory`/`prompt`/`skills`/`mcp` boleh mengimpor `core`+`config`, tidak saling mengimpor; `acp` sama bersihnya dengan `core`; hanya `cli` yang merangkai semuanya dan menyentuh terminal. Kode khusus `ingatan` hanya boleh ada di `src/memory/ingatan/` dan `src/memory/index.ts`.

#### Struktur proyek

```
src/
  core/         types, events, agent, loop, session-log, hooks, usage,
                replay, compaction, trajectory
  llm/          types, anthropic, openai-compat, sse, pricing, retry
  tools/        read, write, edit, bash, shell resolver, truncate
  permissions/  rules, policy, store, gate, shell-scan
  memory/       MemoryProvider (registry), none, mcp-provider (generik),
                ingatan/ (MCP client, CLI runner, brief, episode)
  config/       paths, load
  prompt/       system prompt statis, <environment>, <project_instructions>
  skills/       frontmatter, discover, index-provider, skill-view, skill-manage
  review/       nudge, digest, prompts, reviewer (single-flight)
  acp/          jsonrpc, params, content, updates, permission, replay, server
  mcp/          klien MCP generik (stdio / http / sse)
  shared/       penulisan atomik, kill pohon proses, teks terminal, body HTTP
  cli/          main, cli (router perintah), deps
    commands/   setup, doctor, run, stats, sessions, skills, mcp, perm, trust, ...
    frontends/  chat/, acp/, web/, telegram/ (tidak saling mengimpor)
    session/    SessionHost dan perakitan sesi, config, sub-agent, review, notifikasi
    store/      sesi, checkpoint, buku biaya, cache model, .env
    ui/         composer, picker, render, markdown, clipboard
blood/          kernel WASM (karsa_search, karsa_compute, karsa_perms) dan aplikasi Mac (karsa_desktop)
test/           unit + integrasi + e2e (CLI asli sebagai subproses)
docs/PLAN.md    sumber kebenaran rencana & status
scripts/smoke-llm.ts   smoke test manual ke provider sungguhan
scripts/build-engine.sh, build-desktop.sh   mesin sebagai satu executable; Karsa.app dan DMG
scripts/build-kernels.sh   membangun kernel WASM; `--check` membandingkan yang di-commit dengan source-nya
```

<a id="id-teknologi"></a>

### Teknologi

| Bagian | Teknologi |
|---|---|
| Bahasa | TypeScript |
| Runtime & bundler | Bun (`bun run`, `bun test`, `bun link`) |
| Skema tool | TypeBox (`@sinclair/typebox`) |
| Klien MCP | `@modelcontextprotocol/client` 2.5.0 (resmi) |
| Config TOML | `smol-toml` |
| Protokol UI | Agent Client Protocol v1 (JSON-RPC 2.0, newline-delimited) |
| Memori bawaan | `ingatan` (Python/`uv`, via MCP stdio + CLI) — opsional |
| Shell (Windows) | Git Bash |

<a id="id-persyaratan"></a>

### Persyaratan

- [Bun](https://bun.sh) 1.4.5 atau lebih baru.
- Di Windows: [Git for Windows](https://git-scm.com/download/win) (Karsa menjalankan perintah lewat Git Bash).
- Git, untuk `/undo`, `/checkpoints`, dan `karsa update`.
- Satu API key dalam env var (atau tanpa key untuk server lokal).
- Hanya untuk provider memori bawaan: [`uv`](https://docs.astral.sh/uv/) dan `ingatan` (`uv tool install ingatan`). Tidak perlu bila memakai `provider = "none"`.

Versi ini diuji di **Linux** (suite penuh dan terminal sungguhan); versi sebelumnya diuji di Windows 11 + Git Bash. Windows untuk versi ini, macOS, klien ACP sungguhan (Zed/troupe), dan sebagian jalur provider sungguhan **belum** terverifikasi — lihat Roadmap dan [`docs/PLAN.md`](docs/PLAN.md).

<a id="id-instalasi"></a>

### Instalasi

> **Peringatan untuk Windows dan macOS:** jangan jalankan `karsa` di folder yang tidak kamu percaya. Perbaikan yang mencegah Bun memuat `bunfig.toml` (bisa menjalankan kode) dan `.env` milik folder kerja baru diverifikasi di Linux.

Dari sumber (belum ada paket npm yang diterbitkan):

```powershell
git clone https://github.com/araaking/karsa-harness.git
cd karsa-harness
```

Cara paling mudah (install dependency, buat perintah `karsa` di `PATH`, lalu jalankan setup):

```powershell
# Windows (PowerShell)
.\scripts\install.ps1
```

```bash
# Linux / macOS
sh scripts/install.sh
```

*(Tambahkan `-NoSetup` / `--no-setup` jika hanya ingin install tanpa menjalankan `karsa setup`; flag lama `-Setup` / `--setup` tetap diterima.)*

Skrip installer otomatis menanam path absolut `bun` ke shim `karsa`:
- **Windows:** menulis `karsa.cmd` + shim Git Bash `karsa` di `%USERPROFILE%\.bun\bin`, mengganti shim `karsa.exe`+`karsa.bunx` yang error `bun is not installed in %PATH%`, dan menambahkan `%USERPROFILE%\.bun\bin` ke User `PATH`.
- **Linux / macOS:** memakai link buatan `bun link`; menulis shim `~/.bun/bin/karsa` bila `karsa` belum tersedia di `PATH`, bila `env` tidak mengenal `-S` (mis. BusyBox), atau bila ada shim lama buatan Karsa (ditimpa). Perintah `export PATH=...` ditampilkan bila `~/.bun/bin` belum masuk `PATH` shell.

Semua peluncur menjalankan Bun dengan `--no-env-file --config=...`, sehingga `bunfig.toml` dan `.env` di folder tempat kamu menjalankan `karsa` **tidak** dibaca. `karsa` memperingatkan di stderr bila dijalankan tanpa flag itu (mis. shim dari versi lama): jalankan ulang skrip installer.

Atau manual:

```powershell
bun install
bun run src/cli/main.ts <command>   # hanya dari folder repo: `bun run` tidak memakai flag di atas
bun link                            # Linux/macOS; di Windows pakai install.ps1
karsa <command>
```

Memperbarui instalasi hasil clone: `karsa update` (`--check` hanya memeriksa). Perintah ini menolak bila ada perubahan yang belum di-commit atau bila clone-mu tidak di branch `main`, hanya melakukan fast-forward, lalu memasang dependency dan menulis ulang launcher `karsa`. Bila launcher gagal ditulis ulang, update tetap berhasil dan perintah manualnya dicetak.

Bila muncul `warning: karsa was started without --no-env-file and --config`, launcher-mu dari versi lama. Jalankan perintah yang tercetak di peringatan itu (`sh scripts/install.sh --shim-only`, di Windows `scripts\install.ps1 -ShimOnly`), atau `karsa update` sekali lagi. Keduanya hanya menyentuh launcher milik clone ini.

Contoh di dokumen ini memakai `karsa`.

<a id="id-desktop"></a>

### Karsa Desktop (aplikasi Mac)

Karsa tanpa terminal: hubungkan model, pilih folder, beri tugas, jawab pertanyaan izin. Antarmukanya ditulis dengan Blood ([`blood/karsa_desktop`](blood/karsa_desktop)). Mesinnya Karsa yang sama dengan CLI, dikompilasi menjadi satu executable di dalam `Karsa.app` (`karsa serve` di `127.0.0.1` dengan token acak per peluncuran), jadi config, key, dan sesi di `~/.karsa` dipakai bersama. Teks aplikasi berbahasa Indonesia; pesan mesin dan model tampil apa adanya. **Belum ada unduhan rilis** — DMG dibangun sendiri. Rencana: [`docs/desktop/PRD.md`](docs/desktop/PRD.md) dan [`docs/desktop/PLAN.md`](docs/desktop/PLAN.md).

- Layar setup saat pertama dibuka: Anthropic, OpenRouter, OpenAI, DeepSeek, Vercel AI Gateway, Ollama, LM Studio, atau server lain. Config baru dari aplikasi memakai memori `none`; pada config yang sudah ada, memorinya tetap.
- Sesi dikelompokkan per folder dan menunjukkan mana yang bekerja atau menunggu jawaban. ⌘N sesi baru, ⌘K cari, ⌘B sidebar, ⌘, Pengaturan.
- Jawaban ber-markdown yang muncul bertahap, satu baris per tool, diff untuk perubahan berkas, tombol "Salin".
- Pertanyaan izin dan `ask_user` menggantikan kotak tulis (angka, Enter, Esc). Model, tingkat usaha, dan mode izin diganti dari kotak tulis.
- Pesan yang dikirim selagi Karsa bekerja menjadi arahan tambahan; Esc atau tombol berhenti menghentikan tugas. Keluar saat ada tugas meminta konfirmasi, dan bila mesin mati aplikasi menawarkan menyalakannya lagi.
- Saat menyalakan mesin, aplikasi menjalankan shell login-mu sekali supaya `PATH` dan env var-mu ikut terbawa.

#### Persyaratan

- Memakai: macOS 15 atau lebih baru, Apple Silicon, dan satu API key atau server lokal (Ollama, LM Studio). Bun tidak perlu.
- Membangun: Bun 1.5.0 (versi di `.bun-version`; `KARSA_ANY_BUN=1` mengizinkan versi lain), Xcode Command Line Tools (`xcode-select --install`), dan Blood **0.0.27** (versi dikunci). Untuk Blood, unduh [`tools/install/install.sh` dari tag `v0.0.27`](https://github.com/anomalyco/blood/blob/v0.0.27/tools/install/install.sh), baca isinya, lalu jalankan dengan `--version 0.0.27`.

#### Membangun DMG

```bash
bun install
sh scripts/build-desktop.sh    # BLOOD=<path> bila blood tidak ada di ~/.blood/bin atau PATH
```

Hasilnya `dist/Karsa.app` dan `dist/Karsa-0.1.0.dmg`, ditandatangani ad hoc dan **tidak dinotarisasi**.

#### Memasang

1. Buka DMG, seret Karsa ke Applications, lalu buka Karsa.
2. DMG yang datang dari unduhan, chat, atau AirDrop akan ditahan macOS. Tutup dialognya, buka **System Settings → Privacy & Security**, gulir ke bagian Security, klik **Open Anyway**, lalu konfirmasi.

Lakukan ini hanya untuk DMG yang kamu bangun sendiri atau dari orang yang kamu percaya.

#### Batasan yang diketahui

- Folder yang dipilih di aplikasi **tidak** otomatis dipercaya: `AGENTS.md`, rules, skills, perintah, dan MCP milik proyek diabaikan sampai kamu menjalankan `karsa trust <folder>` di terminal.
- Mode izin, plan mode, dan tingkat usaha yang kamu pilih untuk sebuah sesi tidak disimpan: sesudah aplikasi ditutup, sesi kembali ke bawaan config, yang bisa **lebih longgar** dari pilihanmu.
- Token API lokal dikirim ke mesin lewat environment, sehingga proses lain milik pengguna yang sama (termasuk perintah model yang kamu izinkan) bisa membacanya, misalnya dengan `ps eww`.
- Berpindah antar penyedia kompatibel OpenAI (termasuk ke Ollama) mempertahankan `[[llm.fallback]]`, jadi fallback cloud tetap bisa menerima percakapan; layar simpan memberi tahu. Semua server "Lainnya" berbagi satu variabel key (`KARSA_CUSTOM_API_KEY`). Menyimpan Pengaturan menulis ulang `config.toml` (komentar hilang).
- Diff yang sangat besar (lebih dari 20.000 baris, atau teksnya terlalu panjang) dipotong, dengan tanda di kartunya.
- Teks jawaban tidak bisa diseleksi dengan mouse; pakai "Salin".
- Paling banyak 8 sesi hidup sekaligus. Sesi yang sedang dibuka `karsa chat` bisa dibaca, tetapi tidak dilanjutkan sebelum ditutup di sana.
- Satu jendela, tema gelap, bahasa Indonesia. Belum ada: lampiran gambar, layar untuk MCP, skills, undo/checkpoint, dan jadwal, layar Pengaturan penuh (hanya kembali ke setup), update otomatis, Mac Intel, Windows, Linux.

#### Belum diverifikasi

- Baru dicoba di satu Mac Apple Silicon (macOS 27). Belum: macOS 15, Mac atau akun lain tanpa Bun dan Blood, Mac tanpa Command Line Tools, memasang dari DMG unduhan (termasuk "Open Anyway"), dan membuka dari Finder.
- Belum diuji menyeluruh dengan keyboard, mouse, dan input method sungguhan. VoiceOver, ubah ukuran jendela, dialog folder macOS, dan permintaan izin macOS untuk Documents, Desktop, atau Downloads belum dicoba.
- Belum dengan provider atau model sungguhan; semua uji memakai model tiruan.
- Belum ada uji kegunaan dengan orang yang baru memakai Karsa.
- Angka penerimaan PRD §4 (RAM, CPU, waktu buka, ukuran) tidak ditulis di sini; lihat [status Karsa Desktop di `docs/PLAN.md`](docs/PLAN.md#karsa-desktop).

<a id="id-konfigurasi"></a>

### Konfigurasi

File config: `config.toml` di folder home Karsa (`~/.karsa`, atau `$KARSA_HOME`). Kunci tak dikenal adalah error — typo ketahuan lebih awal. `config.toml` **tidak pernah** menyimpan nilai API key — hanya nama env var. Saat menjalankan `karsa setup` di terminal interaktif, key yang belum ada bisa langsung di-paste (bertopeng `•`) dan disimpan terpisah di `~/.karsa/.env` (mode `0600` di POSIX); env var shell yang sudah terisi tetap diprioritaskan.

`.env` di folder proyek **tidak** dibaca: API key diambil dari shell atau dari `<home>/.env`. Kalau sebelumnya kamu menaruh key di `.env` proyek, pindahkan ke salah satu dari keduanya.

Server kompatibel OpenAI:

```toml
[llm]
provider = "openai-compat"
model = "<model-id>"
base_url = "https://openrouter.ai/api/v1"
api_key_env = "OPENROUTER_API_KEY"
```

Vercel AI Gateway (termasuk Token Pass — tersedia sebagai preset **`vercel`** di `karsa setup`):

```toml
[llm]
provider = "openai-compat"
model = "zai/glm-5.3"
base_url = "https://ai-gateway.vercel.sh/v1"
api_key_env = "AI_GATEWAY_API_KEY"
```

*(Opsional: tambahkan `[pricing."<model>"]` dengan `input`, `cache_read`, `output` jika model belum ada di tabel bawaan/registry `models.dev`. Untuk Token Pass-scoped key, `429` dianggap `rate_limit` sehingga bisa fallback ke `[[llm.fallback]]`, sedangkan `403` dianggap `auth` fatal dan langsung berhenti.)*

Server lokal tanpa key — kosongkan nama variabelnya, header `authorization` tidak dikirim:

```toml
[llm]
provider = "openai-compat"
model = "<model-id>"
base_url = "http://localhost:11434/v1"
api_key_env = ""
```

Anthropic (`base_url` opsional, `api_key_env` wajib):

```toml
[llm]
provider = "anthropic"
model = "<model-id>"
api_key_env = "ANTHROPIC_API_KEY"
```

Memori mati / MCP generik:

```toml
[memory]
provider = "none"   # atau "ingatan" (bawaan), atau "mcp"
```

#### Referensi config

| Kunci | Default | Arti |
|---|---|---|
| `[llm] provider` | wajib | `"openai-compat"` atau `"anthropic"` |
| `[llm] model` | wajib | ID model |
| `[llm] base_url` | wajib untuk openai-compat | URL dasar API (wajib berisi path versi) |
| `[llm] api_key_env` | `""` (wajib untuk anthropic) | **Nama** env var berisi key; kosong = tanpa key |
| `[llm] context_window` | tabel bawaan (Anthropic dikenal) | Token; mengaktifkan guard ~85% jendela |
| `[llm] max_tokens` | tak diset | Batas output per panggilan model |
| `[llm] max_tokens_param` | `"max_tokens"` | `"max_tokens"` atau `"max_completion_tokens"` |
| `[llm] effort` | tak diset | `low`…`max`: Anthropic apa adanya; openai-compat sebagai `reasoning_effort` (`xhigh`/`max` dikirim `high`). Bisa diganti dengan `/effort` |
| `[llm] auto_cache` | `true` | Anthropic saja: prompt caching otomatis |
| `[llm] eager_input_streaming` | `true` | Anthropic saja: streaming input tool besar |
| `[llm] anthropic_version` | `"2026-10-21"` | Header `anthropic-version` |
| `[llm] connect_timeout_s` / `idle_timeout_s` | `180` / `300` | Timeout koneksi awal / jeda antar-chunk; `0` = mati |
| `[[llm.fallback]]` | — | Rantai fallback (`provider`, `model`, `base_url?`, `api_key_env?`); cooldown 60 dtk |
| `[verify] command` / `timeout_s` | tak diset / `120` | Reflect-loop setelah `write`/`edit` di folder terpercaya |
| `[limits] max_turns` | `50` | Panggilan model per prompt pengguna |
| `[limits] max_cost_usd` | tak diset | Berhenti saat biaya sesi tercapai (> 0); sub-agent memakai pagu yang sama |
| `[limits] max_cost_usd_per_day` / `max_cost_usd_per_month` | tak diset | Pagu biaya semua sesi per hari / per bulan (waktu lokal), termasuk review dan sub-agent; dihitung saat sebuah prompt selesai |
| `[limits] loop_guard` | `"advisory"` | `"strict"` = loop yang tidak maju dihentikan, bukan hanya diperingatkan |
| `[limits] parallel_tools` | `false` | Tool satu turn berjalan bersamaan (izin tetap berurutan) |
| `[limits] tool_concurrency` / `max_parallel` | `"safe"` / `8` | `"safe"`: tool read-only berjalan bersamaan, tool lain jadi pembatas; `"serial"`: satu per satu; `"all"` sama dengan `parallel_tools = true` |
| `[limits] length_continuations` | `0` | Lanjutkan otomatis jawaban teks yang terpotong batas output, paling banyak sebanyak ini per prompt |
| `[limits] repetition_guard` | `"off"` | `"abort"` = hentikan output model yang mengulang blok baris yang persis sama |
| `[limits] max_wall_s` / `max_total_tokens` / `wrap_up_at` | tak diset / tak diset / `0.8` | Anggaran waktu dan token per prompt; di `wrap_up_at` model diminta merangkum |
| `[stop_gate] todos` / `verify` / `max_nudges` | `false` / `"off"` / `2` | Minta satu turn lagi bila todo masih terbuka, atau (`verify = "failed"`) verify terakhir gagal |
| `[[verify.rules]] glob` / `command` / `kind` / `timeout_s` | — | Cek (`"check"`) atau formatter (`"format"`) per glob, `command` berupa array tanpa shell; `{file}` diganti path |
| `[search] backend` | `"builtin"` | `"auto"` = `grep` memakai ripgrep bila terpasang |
| `[sessions] history_tool` | `false` | `true` = model mendapat tool `history` (cari sesi lama proyek ini) |
| `[security] redact` | `"values"` | Samarkan nilai key: `"values"`, `"values+patterns"` (juga bentuk key yang dikenal), atau `"off"`; lihat “Redaksi rahasia” |
| `[security] injection_scan` | `"off"` | `"warn"` = beri peringatan bila konten tak dipercaya mirip injeksi prompt |
| `[debug] trace` | `false` | Catat jejak request ke `<home>/traces/` (juga `KARSA_TRACE=1`) |
| `[bash] shell` | auto (Git Bash di Windows) | Path shell, atau nama saja (`zsh`) yang dicari di PATH. Pemeriksaan izin membaca perintah sebagai bash: dengan `zsh`/`fish` perintah ber-`(` bertanya, dengan shell lain (`pwsh`, `nu`) allow bawaan dan “selalu” tidak berlaku |
| `[bash] timeout_s` / `max_timeout_s` | `120` / `600` | Timeout default / maksimum per perintah (semua `*_timeout_s` maks. `86400`) |
| `[bash] env_passthrough` | `[]` | Env yang dipertahankan walau tampak rahasia (yang disaring: nama berisi KEY, SECRET, TOKEN, PASSWORD, PASSWD, CREDENTIAL, COOKIE, DATABASE_URL, PRIVATE, atau kata AUTH) |
| `[bash] condense` | `true` | Padatkan output berulang (baris sama, progress bar) sebelum dikirim ke model |
| `[instructions] files` / `max_chars` | `["AGENTS.md", "CLAUDE.md"]` / `40000` | Nama berkas instruksi proyek menurut prioritas / batas ukurannya |
| `[instructions] user` / `nested` | `true` / `false` | Muat `<home>/AGENTS.md` milikmu / tempelkan `AGENTS.md` subfolder saat berkas di bawahnya disentuh (lihat Instruksi dan rules proyek) |
| `[memory] provider` | `"ingatan"` | `"ingatan"`, `"mcp"`, atau `"none"` |
| `[memory.ingatan] command` / `env` | `"ingatan"` / — | Executable & env ekstra program ingatan |
| `[memory.ingatan] auto_recall` / `recall_budget_tokens` / `directive_capture` | `true` / `1200` / `true` | Ingatan yang relevan ikut di setiap prompt / batas tokennya / simpan "ingat: …" dari promptmu |
| `[memory.mcp] command`/`args`/`env` | command wajib | Server memori MCP generik |
| `[memory.mcp] context_tool` / `tool_prefix` | — / `"memory"` | Tool konteks sesi / prefix nama tool (`<prefix>__<tool>`) |
| `[memory.mcp] cwd` | menurut trust | `"project"` atau `"home"`, sama seperti `[mcp.servers.<nama>] cwd` |
| `[[permissions.rules]]` | — | `action`, `resource` (wildcard `*`), `effect`: `allow`/`deny`/`ask` |
| `[permissions] default_mode` | `"ask"` | `strict`, `ask`, `auto-edit`, atau `auto` (sama dengan `/perm`) |
| `[permissions] diff_preview` / `diff_preview_lines` | `true` / `200` | Diff di pertanyaan izin `edit`/`write`/`apply_patch` / jatah barisnya (minimum 10) |
| `[edit] anchors` / `patch_models` | `false` / `[]` | Edit berjangkar `baris#hash` / model yang mendapat `apply_patch` (`"*"` = semua) |
| `[mcp] enabled` | `true` | `false` mematikan semua server MCP dari config |
| `[mcp] deferred` / `deferred_threshold` | `"off"` / `20` | `"auto"` = bila tool MCP sebanyak ambang atau lebih, model mendapat `tool_search` + `mcp_call` sebagai gantinya |
| `[mcp.servers.<nama>] command`/`args`/`env` | — | Server stdio; nilai env `env:NAMA` dibaca dari environment variable `NAMA` |
| `[mcp.servers.<nama>] url`/`transport`/`headers` | — / `"http"` / — | Server jarak jauh (`http` atau `sse`); nilai header juga boleh `env:NAMA` |
| `[mcp.servers.<nama>] enabled` / `timeout_s` | `true` / `60` | Nyala/mati per server / batas waktu satu permintaan |
| `[mcp.servers.<nama>] shared` | `false` | `true` = semua sesi `karsa serve` (termasuk Karsa Desktop) yang akan menyalakan server ini dengan cara yang sama (perintah, env, folder awal) memakai satu proses, yang ditutup 60 detik sesudah sesi terakhir selesai. Hanya untuk server yang tidak menyimpan keadaan per koneksi: tab browser, transaksi, atau login di dalam server ikut terbagi. Dengan `cwd = "home"` satu proses melayani semua folder. Di `chat`, `run`, `acp`, dan `telegram` tidak berpengaruh |
| `[mcp.servers.<nama>] cwd` | menurut trust | Folder awal server stdio: `"project"` (folder kerja) atau `"home"` (`<home>/mcp-cwd`, folder kosong). Tanpa key ini: folder kerja bila dipercaya, selain itu `<home>/mcp-cwd` |
| `[sessions] durability` | `"turn"` | Kapan log sesi di-fsync: `"turn"` (prompt, akhir turn, kompaksi, penutupan), `"entry"` (setiap entri), `"close"` (hanya saat ditutup) |
| `[checkpoints] surfaces` / `max_untracked_mb` | `["chat"]` / `2` | Front end yang mengambil checkpoint (`/undo`, `/rewind`) / batas file untracked yang disimpan (MB, `0` = tanpa batas) |
| `[pricing."<model-id>"]` | tabel bawaan kecil | `input`, `output` (USD/juta token, wajib), `cache_read`, `cache_write` |
| `[skills] enabled` | `true` | `false` = tanpa indeks & tool skills |
| `[review] enabled` | `true` | Review latar belakang & kurator |
| `[review] memory_interval` / `skill_interval` | `10` / `10` | Interval pemicu; `0` = mati per jenis |
| `[review] max_iterations` | `8` | Panggilan model maksimum per review |
| `[review] on_exit` / `exit_timeout_s` | `true` / `60` | Review terakhir saat keluar dari chat |
| `[review] model` (+provider/base_url/dst.) | tak diset | Model review terpisah. `base_url` yang berbeda dari model utama wajib disertai `api_key_env` (`""` = tanpa key) |
| `[review] curator_interval` | `5` | Setiap review skill ke-N menjadi run kurator; `0` = mati |
| `[review] auto_accept_skills` | `false` | `true` = skill tulisan review langsung dipakai tanpa `karsa skills accept` |
| `[review] memory_flush` | `false` | Simpan yang penting ke memori sebelum kompaksi membuang pesan (lihat Memori) |
| `[compaction] enabled` / `threshold_fraction` / `keep_recent` / `llm` | `true` / `0.85` / `20` / `true` | Kompaksi konteks terstruktur oleh model (fallback deterministik) |
| `[compaction] keep_recent_tokens` / `model` / `prune` | tak diset / model utama / `true` | Ekor yang dipertahankan dalam token (menang atas `keep_recent`) / model peringkas / jangan kirim ulang output tool lama secara utuh |
| `[compaction]`, `[review]`, `[subagent]` `fallback` | `"inherit"` | `"none"` = peran itu tidak memakai rantai `[[llm.fallback]]` |
| `[mode] default` | `"standard"` | `minimal`, `standard`, `parallel`, atau nama `[modes.<name>]` |
| `[ui] show_thinking` | `false` | Tampilkan thinking model |
| `[notify] bell` / `command` / `min_seconds` | `false` / — / `20` | Beri tahu saat prompt yang lama selesai atau saat ada pertanyaan (`chat`, `run`): bel terminal dan/atau perintah shell, yang menerima `KARSA_NOTIFY_EVENT`, `KARSA_NOTIFY_MESSAGE`, dan `KARSA_NOTIFY_CWD` |
| `[subagent] enabled` / `model` / `max_turns` | `true` / model utama / `10` | Delegasi sub-agent |
| `[subagent] deny_tools` / `max_result_chars` | `[]` / `24000` | Tool tambahan yang ditolak untuk anak; batas ukuran hasil anak (`0` = tanpa batas) |
| `[subagent] persist` / `max_resumes` | `true` / `3` | Simpan transcript anak dan tawarkan `resume`; berapa kali boleh dilanjutkan |
| `[subagent] batch` / `background` | `false` / `false` | Tawarkan `tasks` (beberapa anak sekaligus) / `background: true` dan `subagent_status` |
| `[subagent] max_running` / `max_queued` / `max_wakes` | `3` / `8` / `5` | Batas anak batch dan latar belakang |
| `[subagent] stall_idle_s` / `stall_tool_s` / `timeout_s` | `450` / `1200` / `0` | Watchdog anak (detik; `0` = mati) |
| `[subagent] worktree` | `false` | Eksperimental: tawarkan `isolation: "worktree"` |
| `[subagent] btw` | `false` | Eksperimental: daftarkan perintah `/btw` |
| `[models] fast` / `strong` | tak diset | Model untuk `fast` / `strong` di profil agent dan `[modes.<name>]` |
| `[modes.<name>] groups` / `edit_globs` / `model` / `prompt` / `max_turns` | tak diset | Custom mode (lihat [Mode & sub-agent](#id-mode)) |
| `[telegram] token_env` / `allowed_chat_ids` / `allowed_user_ids` / `cwd` | `"TELEGRAM_BOT_TOKEN"` / `[]` / `[]` / cwd | Pengaturan bot Telegram |
| `[telegram] pairing` / `accept_media` / `max_file_mb` | `false` / `false` / `20` | Pairing chat baru / terima foto dan dokumen / batas ukurannya (maks. 20). Lihat [Telegram: pairing dan media](#id-telegram) |
| `[web] enabled` / `max_chars` | `false` / `20000` | Tool `web_fetch` / batas teks per halaman atau hasil cari (min. 500). Lihat [Akses web](#id-web) |
| `[web] search` / `search_url` / `api_key_env` | `"off"` / — / — | `"searxng"` atau `"brave"` menambah `web_search` / alamat SearXNG / **nama** env var berisi key Brave |

#### Job latar belakang bash, hooks, sandbox, dan stop darurat

**Job latar belakang** (mati secara bawaan):

```toml
[bash]
background = true          # menambah parameter `background` pada tool bash
promote_on_timeout = true  # perintah yang melewati timeout_s diteruskan sebagai job, tidak dimatikan
max_jobs = 4               # job berjalan sekaligus
ring_kb = 256              # output terakhir yang disimpan per job (KB)
```

Tool `job` (`status`/`output`/`wait`/`kill`/`list`) hanya menyentuh job milik sesi itu, jadi tidak bertanya izin; di mode plan `kill` ditolak. Memulai job perlu izin yang sama dengan bash, dan job berjalan di bawah sandbox yang sama. Perintah yang dipromosikan tetap menulis ke file output lengkapnya. Menghentikan job atau menutup sesi mematikan seluruh pohon prosesnya, termasuk sisa `cmd &`. Batasan: di Windows belum diuji, dan sub-agent tidak punya tool `job`.

**Hooks milik user** hanya dibaca dari `config.toml` di home Karsa, tidak pernah dari proyek:

```toml
[[hooks]]
event = "pre_tool"         # pre_tool | post_tool | stop | session_start
match = "bash"             # pola nama tool (opsional)
command = ["/home/saya/bin/cek.sh"]
timeout_s = 60             # maks. 300; saat habis, seluruh grup proses hook dimatikan
fail_closed = false        # true = hook yang gagal juga menolak
rewake = false             # hanya `stop`: minta model melanjutkan
```

Jawaban hook adalah exit code: `0` tidak keberatan (tidak pernah memberi izin), `2` menolak (`pre_tool`) atau melaporkan masalah (`post_tool`), selain itu hook **gagal** dan hanya menghalangi bila `fail_closed = true`. Hook `stop` adalah pemeriksaan: exit bukan nol memicu `rewake`, dibatasi `[stop_gate] max_nudges`. Payload JSON lengkap ada di stdin; `KARSA_HOOK_PAYLOAD` dibatasi 8192 karakter dan bila terpotong berisi `"truncated": true` (serta `KARSA_HOOK_PAYLOAD_TRUNCATED=1`). Variabel rahasia disaring. `post_tool` dan `stop` berlaku untuk agen utama saja.

**Sandbox OS** (opsional, mati secara bawaan):

```toml
[sandbox]
mode = "off"               # off | auto | require
network = false            # true = perintah di sandbox boleh memakai jaringan
extra_writable = []        # folder tambahan yang boleh ditulis
```

Memakai bubblewrap (Linux) atau `sandbox-exec` (macOS): root hanya-baca, folder kerja dapat ditulis, login program umum di home (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.netrc`, `~/.npmrc`, `~/.git-credentials`, `~/.config/gh`, `~/.config/gcloud`, `~/.docker/config.json`, login agen lain, dan sejenisnya), home Karsa, dan home memori (`INGATAN_HOME` dari `[memory.ingatan] env` atau environment, serta `~/.ingatan`) disembunyikan, jadi `gh`, `kubectl`, atau `npm` dengan registry privat tidak punya login di dalamnya. Di Linux `/run/user/<uid>` (bus sesi, keyring, ssh-agent) juga disembunyikan; soket milik sistem seperti `/run/docker.sock` tidak. `auto` tanpa launcher, atau dengan launcher yang terpasang tetapi tidak bisa jalan (mis. diblokir AppArmor; dicoba sekali saat sesi dibuka), memberi satu peringatan lalu menjalankan bash **tanpa sandbox**; `require` menolak bash. `karsa doctor` melaporkan keadaannya. Yang dibungkus hanya tool bash (depan dan latar belakang), bukan verify, hooks, atau server MCP. Argumen bwrap sudah diuji. Test isolasi nyata ada, tetapi dilewati di mesin tanpa bubblewrap (termasuk mesin pengembangan), jadi belum pernah dijalankan; di Windows tidak ada sandbox.

**Stop darurat:**

```
karsa estop                      # hentikan semua tool call, di sesi yang berjalan juga
karsa estop --network            # blokir tool web, MCP, memori, dan jaringan bash
karsa estop --tool write         # bekukan satu tool
karsa estop status
karsa estop resume               # hanya dari terminalmu sendiri
```

Sesi yang berjalan menolak call berikutnya dan mematikan perintah latar belakangnya; saat semua dihentikan, verify dan hooks tidak dijalankan. `--network` menolak tool web, semua panggilan tool MCP (termasuk resource dan tool server memori, sebab server bisa memakai jaringan), dan `skill_manage import_url`. Jaringan bash, perintah verify, dan hooks diputus bila bubblewrap/`sandbox-exec` terpasang (walau `[sandbox]` mati). Bila tidak, **bash ditolak, verify dan hooks tidak dijalankan** (dengan satu baris pemberitahuan), dan call yang dijaga hook `pre_tool` ikut ditolak, sampai `karsa estop resume`. Terminal milik klien ACP juga ditolak karena tidak bisa diputus. Yang tidak diputus: proses server MCP itu sendiri, recall/capture memori otomatis, dan `[notify] command`. Model tidak bisa mencabut stop: perintah bash yang mencoba ditolak apa pun aturannya, dan `resume` menolak tanpa TTY atau di bawah shell yang dibuka Karsa. Batasan: tanpa sandbox, program yang sengaja dibuat untuk itu masih bisa menghapus file status (`estop.json`); hanya sandbox yang benar-benar menutupnya.

<a id="id-env-var"></a>

### Environment variable

| Variabel | Dipakai untuk |
|---|---|
| Nama di `[llm] api_key_env` | API key model (mis. `OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`) — hanya namanya yang masuk config |
| `KARSA_HOME` | Mengganti folder home Karsa (default `~/.karsa`); harus path absolut |
| `INGATAN_AGENT` | Di-set Karsa ke `karsa` untuk proses anak ingatan; `INGATAN_BUSINESS` tidak pernah di-set Karsa |
| Nama di `[telegram] token_env` | Token bot Telegram (default `TELEGRAM_BOT_TOKEN`) |
| `KARSA_WEB_TOKEN` | Token Web UI bila `--token` tidak diberikan (tanpa keduanya, token acak dibuat dan dicetak di URL). Lebih aman daripada `--token`, yang terlihat di daftar proses; minimal 16 karakter untuk alamat non-loopback |
| `KARSA_TRUST_PROJECT` | `1` mengizinkan instruksi, rules, skills, perintah, dan server MCP proyek, serta `[verify]`, di folder saat ini |
| `KARSA_DEBUG_INPUT` | `1` membuat `karsa chat` mencatat siklus input terminal ke `<home>/logs/input-debug.log` (untuk melaporkan keyboard yang mati; isi ketikan tidak pernah dicatat) |
| `NO_COLOR` | Diisi apa saja: keluaran tanpa warna |
| `KARSA_NO_CHECKPOINTS` | `1` mematikan checkpoint shadow-git & `/undo` di semua permukaan |
| `KARSA_BASH_COMMAND` | Internal: transport perintah ke Git Bash di Windows (dihapus sebelum perintah jalan) |

Shell yang dijalankan model tidak pernah menerima API key: env yang namanya tampak rahasia (`*KEY*`, `*SECRET*`, `*TOKEN*`, dst.) dibuang, dan variabel `api_key_env` selalu dibuang apa pun namanya.

Variabel yang dirujuk `env:NAMA` di `env` atau `headers` sebuah server `[mcp]` di config user juga disembunyikan dari shell dan dari server MCP lain (`env_passthrough` tidak mengembalikannya); hanya server yang memintanya yang menerimanya. Jadi tulis nilai yang bukan rahasia secara langsung. Variabel sistem seperti `PATH` dan `HOME` tidak disembunyikan.

**Redaksi rahasia** (`[security] redact`, bawaan `"values"`). Nilai variabel key yang dikonfigurasi (`api_key_env` LLM, fallback, review, dan web, token Telegram, rujukan `env:` di `[mcp]`) diganti `[REDACTED:<NAMA>]`, termasuk bentuk URL-encode dan JSON-escape-nya: di hasil tool (sukses maupun error), update live, teks yang ditambahkan verify, hook, atau `AGENTS.md` bersarang, pesan stop-gate, log sesi, dan request ke model. `"values+patterns"` juga menyamarkan bentuk key yang dikenal (kecuali isi file dari `read`, supaya `edit` tetap cocok). `edit`, `write`, dan `apply_patch` menolak menulis placeholder `[REDACTED…]` yang belum ada di file. Batasan: nilai di bawah 8 karakter diabaikan; nilai yang diubah dulu (base64, dipotong, dieja) lolos; ini bukan pengganti sandbox.

<a id="id-mulai-cepat"></a>

### Mulai cepat

```powershell
karsa setup     # pilih provider memori & preset provider, lalu model dari daftar provider
$env:MY_API_KEY = "..."   # PowerShell — sesuaikan dengan nama di setup
karsa doctor    # cek Bun, config, env key, shell, memori
karsa chat
```

Setup interaktif menawarkan preset (Anthropic, OpenRouter, OpenAI, DeepSeek, Ollama/LM Studio lokal, atau custom), mengambil daftar model dari provider (`GET …/models`), lalu kamu memilih nomornya. Setup non-interaktif untuk skrip:

```powershell
karsa setup --yes --memory none --provider openai-compat --model <id> --base-url <url> --key-env MY_API_KEY
```

Menjalankan setup lagi hanya mengubah kunci yang dijawab (`[llm]` dan `[memory]`); bagian lain config tetap utuh, termasuk `[[llm.fallback]]` selama provider tidak berganti. File lama disimpan sebagai `config.toml.bak`. Config yang tidak valid tidak akan ditimpa kecuali dengan `--force`.

Key tidak pernah ikut ke host lain: bila base URL berubah, `--yes` mewajibkan `--key-env` dan setup interaktif menanyakan nama variabel tanpa nilai bawaan (URL milik preset tetap memakai variabel preset itu). Skrip yang memakai `--yes --base-url` mungkin perlu menambah `--key-env`. Key yang tersimpan di `~/.karsa/.env` bisa diganti dengan menjalankan setup lagi (Enter untuk tetap memakainya). Ctrl+C atau Ctrl+D membatalkan setup tanpa menulis `config.toml`. Base URL `http://` ke mesin lain diberi peringatan saat setup dan saat sesi dimulai, karena key dan semua yang dikirim tidak terenkripsi. `[review]` dan `[[llm.fallback]]` yang punya `api_key_env` sendiri tanpa `base_url` juga tidak ikut pindah: setup menulis base URL lama (dan model lama untuk `[review]`) ke bagian itu dan menyebutkannya. Pada config yang diedit manual, sesi memperingatkan bila key bagian seperti itu dikirim ke `base_url` milik `[llm]`.

<a id="id-pemakaian"></a>

### Pemakaian

#### Chat & run

```
karsa                                   # di terminal: sama dengan karsa chat
karsa chat                              # interaktif
karsa chat --resume last                # sesi terbaru (folder ini dulu, lalu semua proyek)
karsa chat --resume <session-id>
karsa run -p "list the TODO comments in src"   # satu prompt, tanpa pengawas
git diff | karsa run -p -               # prompt dari stdin (maks. 1 MiB)
karsa run -p "..." --json               # event JSON, lalu satu baris {"type":"result",…}
karsa run -p "..." --allow "npm test"   # izinkan prefix perintah ini
karsa run -p "lanjutkan" --resume last --max-cost 0.50 --max-turns 20
karsa stats --days 7                    # token dan biaya per hari, model, dan permukaan
```

`karsa run` bersifat unattended: yang seharusnya bertanya akan ditolak dan model diberi tahu. Panggilan yang ditolak dicantumkan di akhir beserta flag yang mengizinkannya. Exit code: `0` selesai, `1` error, `2` salah pakai, `3` berhenti di batas (langkah, biaya, pagu, output, atau konteks), `130` dihentikan. Baris hasil `--json` berisi `sessionId`, `stopReason`, `exitCode`, `text`, `usage`, `costUsd` (`null` bila harga tidak dikenal), `modelCalls`, `durationMs`, `denied`, dan `error`.

`--resume last` (juga `/resume last` dan `sessions --branch last`) mengambil sesi terbaru folder ini. Bila folder ini belum punya sesi, yang diambil sesi terbaru dari proyek lain, dijalankan di foldernya, dengan pemberitahuan `resuming the session from <folder>` (`karsa run`: di stderr). Folder sesi tanpa log (mis. hanya gambar tempel yang tak pernah dikirim) dilewati.

Di TTY interaktif, `karsa chat` menampilkan header logo pixel **K**, composer full-width (ikut menyesuaikan saat resize) dengan info live `ctx % · $cost` di kanan atas garis, footer kiri/kanan (badge mode izin via `Shift+Tab`, model/`cwd`), dropdown `/` interaktif, serta picker full-width untuk izin, `ask_user`, `/resume`, `/perm`, dan prompt **Folder access**. Header dan composer langsung muncul; pesan yang dikirim sebelum memori dan MCP siap akan menunggu.

| Perintah di chat | Guna |
|---|---|
| `/diff [all]` | Perubahan berkas sejak prompt terakhir, atau sejak awal sesi |
| `/undo [--preview] [force\|all]`, `/checkpoints` | Batalkan perubahan agent dari prompt terakhir; daftar checkpoint |
| `/rewind [n] [chat\|files\|both]`, `/rewind redo` | Kembali ke awal prompt ke-n (percakapan, berkas, atau keduanya) |
| `/model`, `/mode [nama]`, `/effort [level]` | Pilih, cari, atau favoritkan model dari semua provider; ganti mode atau effort tanpa restart |
| `/compact [yang dijaga]` | Ringkas percakapan sekarang |
| `/context` | Apa yang mengisi jendela konteks, per kategori |
| `/handoff [fokus]` | Sesi baru yang dimulai dari ringkasan sesi ini; sesi lama tetap utuh |
| `/queue <teks>`, `/dequeue` | Antrekan prompt untuk setelah turn ini; kosongkan antrean |
| `/memory [proposals\|maintain]`, `/<server>:<prompt>` | Usulan dan perapian memori; prompt dari server MCP |
| `/plan [on\|off]`, `/perm [mode]` | Mode rencana (tanpa perubahan); mode izin |
| `/new`, `/resume [id\|last]`, `/sessions` | Sesi baru, lanjutkan sesi, daftar sesi |
| `/skills`, `/mcp`, `/paste`, `/help`, `/exit` | Skill, server MCP, gambar dari clipboard, bantuan, keluar |

Alt+Enter atau Ctrl+J membuat baris baru, dan teks multi-baris yang di-paste tetap satu pesan. Yang kamu ketik saat model bekerja mengarahkan turn itu; yang belum dikirim muncul lagi di composer berikutnya. `/undo` yang diulang mundur satu checkpoint lagi; file yang di-gitignore dan file rahasia tidak ikut dipulihkan (rinciannya di [Undo dan rewind](#id-undo)). Semua `image:<path>` di satu baris (termasuk hasil Ctrl+V di tengah kalimat) dikirim sebagai gambar, sesuai urutannya; yang di tengah baris dan file-nya tidak ada tetap dikirim sebagai teks, dengan pemberitahuan. Sebelum dikirim, tiap file yang dilampirkan disebut (`Attaching image: <path>`). File yang isinya bukan png/jpg/gif/webp, file rahasia, yang ada di `.git` atau folder data Karsa (kecuali tempel clipboard), atau yang ditolak aturan `read` tidak pernah dilampirkan, dan pesannya tidak dikirim. Hanya `karsa chat` yang mengambil file dari teks: Web, Telegram, dan `karsa run` mengirim teks apa adanya, dan ACP hanya melampirkan gambar yang dikirim klien. Ctrl+C selama perintah `/…` berjalan tidak keluar dari chat: `/diff`, `/checkpoints`, `/sessions`, `/paste`, dan `/skills add <url>` dibatalkan, sedangkan yang mengubah berkas seperti `/undo` ditunggu sampai selesai. Untuk mengelola folder terpercaya: `karsa trust [folder] [--revoke]` atau `--list`.

Perintah slash saat turn berjalan: `/plan`, `/perm`, `/queue`, `/dequeue`, dan `/help` langsung berlaku (di web hanya `/plan`; `/perm` tanpa argumen menampilkan daftar, bukan picker). Perintah lain dijawab dengan pesan dan tidak dikirim ke model; hanya teks biasa yang mengarahkan turn.

#### Penjaga loop, anggaran, pencarian, dan konteks

Semua penjaga di bawah **mati secara default**; nyalakan lewat config.

- **Anggaran.** `[limits] max_wall_s` dan `max_total_tokens` berlaku per prompt (`karsa run --max-time <detik>` untuk satu run). Token yang dihitung adalah **semua** token tiap panggilan, termasuk baca/tulis prompt cache; untuk membatasi biaya pakai `max_cost_usd`. Waktu menunggu kamu (pertanyaan izin, `ask_user`) tidak dihitung. Saat berhenti di anggaran, `karsa run` keluar dengan kode `3`.
- **Stop-gate.** `[stop_gate] todos = true` atau `verify = "failed"`: bila model menyatakan selesai padahal todo masih terbuka, atau verify terakhir gagal (perintah keluar non-nol, atau ada diagnostik baru), ia diminta satu turn lagi, paling banyak `max_nudges` kali. Dilewati di mode rencana, setelah kamu menolak sebuah panggilan, saat ada pesan antre, atau bila batas sudah tercapai.
- **Verify per glob.** `[[verify.rules]]` berjalan setelah `write`/`edit` di folder terpercaya. Rule `check` hanya melaporkan diagnostik **baru** dibanding sebelum edit pertama (nomor baris dan durasi diabaikan); rule `format` tidak membuat `edit` berikutnya dianggap usang. Baris yang sama persis di tempat lain dihitung baru hanya bila jumlahnya bertambah.
- **`grep`.** Parameter `context` (0–5), `output` (`content`, `files`, `count`), dan `multiline`; baris panjang ditampilkan di sekitar match. Dengan `[search] backend = "auto"`, ripgrep hanya mencocokkan file yang dipilih walker bawaan, jadi file rahasia, `.karsa`, `.git`, `node_modules`, dan `.gitignore` tetap dilewati. Dialek regex ripgrep sedikit berbeda dari JavaScript (mis. `\d` mencakup digit Unicode); pola yang ditolaknya dicari oleh pencari bawaan.
- **`read`** yang terpotong batas ukuran menyertakan daftar simbol di bagian yang belum tampil (TS/JS, Python, Go, Rust; heuristik, tidak lengkap). Bacaan dengan `offset`/`limit` tidak.
- **`history`** (`[sessions] history_tool = true`): mencari sesi lama proyek ini saja, hasilnya diredaksi dan dibingkai sebagai data.
- **Konten tak dipercaya.** Hasil server MCP, web, sub-agent, dan `history` dibingkai `<karsa-untrusted-…>` sebagai data, bukan instruksi. Ini mitigasi, bukan jaminan.
- **Stream rules.** Di `.agents/rules/*.md` (folder terpercaya), frontmatter `stream: <regex>`, `scope: args|text` (default `args`), `interrupt: true|false`. Tiap rule menyala paling banyak sekali per prompt. `interrupt: true` memotong output dan menyisipkan rule; tanpa itu rule menjadi pengingat sebelum panggilan model berikutnya (bila jawaban sudah selesai, ikut prompt berikutnya di sesi yang sama; `karsa run` sekali jalan tidak punya prompt berikutnya). Batas: 32 rule, pola 200 karakter, jendela 4096 karakter; pola yang bisa membekukan (quantifier di dalam grup yang diulang, atau lebih dari 3 quantifier tak terbatas) ditolak dengan peringatan.
- **`/context`** merinci isi jendela konteks. **Trace** (`[debug] trace` atau `KARSA_TRACE=1`) mencatat method, URL, header (tanpa key), ukuran, status, dan durasi tiap request ke `<home>/traces/<sesi>.jsonl` (mode 0600, disimpan 7 hari); isi percakapan tidak ikut dicatat.

#### Izin

> **Ini guard kenyamanan, BUKAN sandbox.** Karsa membaca teks perintah untuk memutuskan izin; perintah yang tampak aman bisa tetap berbahaya. Jangan jalankan di mesin/folder yang kesalahan di dalamnya katastrofik; untuk itu pakai container/VM.

Urutan keputusan (yang cocok pertama menang): **deny keras** (perintah katastropik seperti `rm -rf /`, `mkfs`, fork bomb — selalu ditolak, bahkan oleh `--allow-all`; bentuk download-and-run `curl … | sh` dan redirect ke berkas rahasia juga diblok pemindai shell) → aturan deny → aturan allow & flag → “selalu” tersimpan per proyek → grant sesi (in-memory) → allow bawaan (baca di dalam proyek, daftar perintah read-only kecil, `skill_view`, tool memori non-destruktif) → **tanya**. Berkas rahasia tidak pernah ikut allow bawaan. Tool `read`, `write`, `edit`, dan `apply_patch` pada berkas rahasia bertanya juga di mode `auto`, dengan `--allow-all`, dan walau ada jawaban “selalu” untuk folder itu (di `karsa run` ditolak); hanya `--allow <tool>` atau aturan config yang mencakupnya. Perintah yang menyebut berkas rahasia, mencapainya lewat symlink, atau mencetak isi file lewat git di repo yang melacak rahasia, tetap bertanya walau ada jawaban “selalu”, grant sesi, mode `auto`, atau `--allow-all` (di `karsa run` ditolak); hanya `--allow` atau aturan config yang mencakupnya. Daftar read-only bawaan sengaja sempit: hanya opsi yang dikenal, ditulis lengkap (singkatan seperti `grep --rec` atau `tail --fol` bertanya), jadi `grep -r`, `rg` tanpa file eksplisit, glob, `git show rev:.env`, dan `tail -f` tetap bertanya. Symlink diikuti: argumen yang berujung di luar folder kerja atau ke berkas rahasia bertanya, seperti tool `read`; pertanyaannya hanya menawarkan sekali atau tolak dan menyebut tujuan link. Path yang dibentuk variabel atau `$(…)`, dan perintah yang menyusuri folder (`grep -R`, `tar -h`), tidak bisa diikuti. Di repo yang melacak berkas berpola rahasia, `git diff`, `git log -p`, `git show` (dan `git status -v`) bertanya karena mencetak isi file; rahasia yang hanya tersisa di **history** git tidak terdeteksi, jadi `git log -p` di repo seperti itu masih bisa mencetaknya. Karakter tak terlihat dan pengubah arah teks (mis. U+202E) ditampilkan sebagai `\u{202E}` di pertanyaan izin.

Perintah git di folder yang belum terpercaya bertanya bila config repo itu bisa menjalankan program (hook, `core.fsmonitor`, filter, alias).

**Memori sesudah isi dari luar.** Tool memori yang menyimpan (mis. `remember`) biasanya jalan tanpa bertanya. Begitu ada teks dari luar di sesi itu (halaman web, jawaban server MCP, atau keluaran `curl`, `wget`, dan `gh`), menyimpan ke memori bertanya dulu dengan teks lengkapnya, sebab satu halaman bisa menitipkan instruksi yang lalu dibaca di semua sesi berikutnya. Di `karsa run` ditolak. Membaca memori tidak berubah, dan pilihanmu tetap berlaku: jawaban “sesi ini” atau “selalu”, `--allow <tool>`, aturan config, dan mode `auto`. Review latar belakang tidak diberi hasil web dan MCP. Batasnya: isi berkas hasil clone, `git log`, dan ringkasan yang ditulis model sendiri tidak dihitung; percakapan yang ditangkap di akhir giliran (episode) juga tidak ditahan.

**Yang bisa disimpan sebagai “selalu”.** Jawaban “selalu” untuk bash menyimpan awalan perintah (`git push`, `npm test`, `make`), dan tidak pernah mencakup perintah yang bisa menjalankan program lain: shell dan pembungkus (`bash`, `sudo`, `env`, juga dengan path seperti `/bin/bash`), `awk`, `sed`, `ssh`, editor, `git config|rebase|submodule|bisect|…`, `docker run|exec`, `uv run`, `go run`, dan sejenisnya, serta opsi seperti `git fetch --upload-pack`, `tar --checkpoint-action`, atau `rg --pre`. Interpreter disimpan bersama skripnya (`python3 t.py`, bukan `python3`). Aturan lama di `permissions.json` ikut dinilai begitu: isinya tidak dihapus, tetapi perintahnya bertanya lagi (di `karsa run` ditolak, dengan alasannya). Kalau memang perlu, pakai `--allow "git config"` atau `[[permissions.rules]]`; keduanya tidak dibatasi. Menghapus aturan dari `permissions.json` langsung berlaku, juga di sesi yang sedang berjalan. Ini daftar bentuk yang dikenal, bukan sandbox: `make` atau `npm test` tetap menjalankan kode proyekmu.

Penulisan ke folder `.git` mana pun (dan folder data Karsa) selalu bertanya: tidak tertutup grant sesi, jawaban “selalu”, mode `auto`, maupun `--allow-all`, dan `karsa run` menolaknya; hanya aturan allow eksplisit di config atau flag `--allow` (`--allow write`, atau prefix perintah seperti `--allow cp`) yang bisa. Ini berlaku juga untuk bash yang menyebut (atau mencapai lewat link atau glob) folder itu dan ada bagian yang bisa mengubah berkas, mis. `echo x >> .git/config` atau `cp f .git/hooks/pre-commit`; membaca (`cat .git/HEAD`, `ls .git`, `git status`) tidak berubah. Perintah yang menulis ke `.git` tanpa menyebutnya (`git config`, `git remote add`, `git checkout`) tidak termasuk. Setelah sebuah sesi menulis ke `.git/` atau menjalankan `git config`, allow git bawaan dimatikan untuk sisa sesi itu (config repo seperti `core.fsmonitor` bisa menjalankan program saat `git status`). `skill_manage` `delete` dan `import_url` juga dikonfirmasi satu per satu.

**Instruksi dan konfigurasi agent selalu bertanya.** Penulisan ke folder `.agents/` mana pun (server MCP, skills, rules, perintah), `AGENTS.md` dan `CLAUDE.md` di folder mana pun (huruf apa pun, juga lewat symlink), berkas `[instructions] files`, dan berkas yang di-`@import` berkas instruksi hanya menawarkan sekali atau tolak: tidak tertutup grant sesi, “selalu di folder ini”, mode `auto`/`auto-edit`, `--allow-all`, maupun flag `--allow`, dan `karsa run` menolaknya. Hanya aturan `[[permissions.rules]]` dengan `effect = "allow"` yang membukanya. Perintah bash diperlakukan sama bila menyebut (atau mencapai lewat link atau glob) salah satunya dan ada bagian yang bisa mengubah berkas; membaca (`cat`, `grep`, `ls`, `find`, `git diff`, …) serta `git add`/`git commit` tidak berubah. Isi heredoc yang hanya ditulis ke berkas (`cat > catatan.md <<'EOF'`) tidak dihitung sebagai sebutan. Perintah bash lebih dari 131.072 karakter tidak diperiksa dan langsung ditolak (pakai tool `write` untuk teks panjang). Ini pemeriksaan atas teks perintah, bukan sandbox: skrip, nama yang dirakit dari variabel, `git checkout <branch>`, `tar`, atau `patch` bisa mengubah berkas itu tanpa terdeteksi.

Di terminal, pilih dengan ↑/↓ atau angka lalu tekan Enter; Esc menolak, `e` menggulir perintah yang panjang, dan ketikan yang kebetulan masuk saat pertanyaan muncul tidak menjawab apa pun. Tanpa TTY, jawab dengan `y` (sekali), `a` (selalu), `s` (sesi ini), `n` (tolak), atau `v` untuk melihat perintah lengkap — hanya huruf yang ditawarkan yang berlaku. `--allow-all` melewati pertanyaan kecuali deny keras, tool irreversible, penulisan ke `.git/` atau ke instruksi/konfigurasi agent, serta `skill_manage` delete/import_url. SIGTERM/SIGHUP menghentikan sesi dengan rapi (proses dipaksa keluar 10 detik kemudian bila belum selesai).

**Pratinjau diff.** Saat `edit`, `write`, atau `apply_patch` harus bertanya, pertanyaannya memuat diff: semua hunk ditampilkan, dengan jatah `[permissions] diff_preview_lines` (default 200, minimum 10) untuk seluruh hunk dan file. Baris yang tidak muat disebut jumlahnya (`… N more lines (+a -b)`), baris lebih dari 2000 karakter dipotong di tengah, dan nilai rahasia disamarkan sesuai `[security] redact`. Untuk file lama yang biner atau lebih dari 16 MiB hanya isi baru yang ditampilkan. `diff_preview = false` mematikannya (daftar file tetap tampil). Batasan: `write` yang didelegasikan ke file system klien ACP belum punya pratinjau.

**Tolak dengan catatan.** Penolakan bisa membawa arahan, mis. “pakai bun”, yang dikirim ke model: di terminal pilih “Reject with a note…” (tanpa TTY: `n <catatan>`), di Telegram balas `n <catatan>`, di web isi kolom catatan lalu tekan Reject. Catatan berlaku juga untuk tool call lain dari balasan model yang sama yang masih perlu ditanyakan (ditolak tanpa bertanya lagi); balasan berikutnya ditanyakan seperti biasa. Maksimum 2000 karakter. ACP tidak punya kolom teks.

**`apply_patch` dan edit berjangkar (opsional, default mati).** `[edit] patch_models = ["<id-model>"]` (atau `["*"]`; dibaca saat sesi dibuka) memberi model itu tool `apply_patch`: buat, ubah, dan hapus sampai 20 file sekaligus, semua atau tidak sama sekali. Setiap target dinilai sendiri: satu target terlarang menolak seluruh patch, satu target yang perlu ditanyakan (rahasia, di luar proyek, `.git`, instruksi agent) membuat seluruh patch ditanyakan, dan semua file disebut di pertanyaan. Penghapusan tidak pernah lolos lewat `auto-edit`, jawaban “selalu”, grant sesi, atau aturan `edit`; hanya jawaban langsung, mode `auto`/`--allow-all`, `--allow apply_patch`, atau aturan dengan `action = "apply_patch"`. `[edit] anchors = true` membuat `read` menampilkan `baris#hash| teks`, dan `edit` menerima `startAnchor`/`endAnchor` + `newText` yang mengganti tepat baris itu (walau isinya berulang); anchor usang ditolak. Keduanya belum dievaluasi dengan `karsa eval`, karena itu mati secara default.

**Tool MCP lewat `mcp_call`** (`[mcp] deferred = "auto"`) dinilai sebagai tool tujuannya: nama, tanda irreversible/read-only, aturan, jawaban “selalu”, dan grant sesi semuanya per tool tujuan, jadi izin untuk satu tool tidak pernah mencakup yang lain.

Untuk melihat keputusan tanpa menjalankan apa pun:

```
karsa perm test "git push --force"                  # keputusan dan alasannya di folder ini
karsa perm test --permission auto --allow "npm test" "npm test && rm -rf dist"
```

Kode keluar: `0` diizinkan, `3` bertanya, `4` ditolak, `2` salah pakai.

<a id="id-web"></a>

#### Akses web (`web_fetch`, `web_search`)

Mati secara default. Nyalakan di `config.toml`:

```toml
[web]
enabled = true                        # menambah tool web_fetch
search = "searxng"                    # default "off"; "searxng" atau "brave" menambah web_search
search_url = "http://localhost:8888"  # untuk searxng
# api_key_env = "BRAVE_API_KEY"       # untuk brave: NAMA env var berisi key
```

- `web_fetch` mengambil URL `http(s)` publik; HTML diubah jadi teks. Alamat loopback, privat, link-local, dan metadata cloud (juga bentuk IPv6, IPv4-mapped, NAT64, 6to4) ditolak setelah DNS, di setiap redirect, dan lagi saat koneksi dibuat.
- Pengambilan halaman bertanya dan menampilkan URL penuh (periksa query-nya: URL bisa membawa data keluar). `karsa run` menolaknya tanpa `--allow web_fetch` atau aturan `[[permissions.rules]]` dengan `action = "web"`, `resource = "docs.example.com"`, `effect = "allow"` (aturan ini per host). Jawaban “untuk sesi ini” atau “selalu” juga hanya berlaku untuk host yang ditanyakan (`web_search`: untuk penyedia pencariannya).
- Redirect ke host (atau port) lain tidak diikuti: model harus memanggil `web_fetch` lagi dengan URL baru, yang diperiksa izinnya untuk host itu.
- Batas: isi 2 MB (hasil cari 1 MB), total 60 detik per fetch (cari 30 detik), maks. 5 redirect. Halaman yang dibentuk JavaScript hanya memberi HTML awalnya.
- `search_url` boleh loopback atau LAN karena alamat itu dari config-mu, bukan dari model. SearXNG harus mengizinkan format `json` (`search.formats` di `settings.yml`), dan permintaan dikirim ke `/search` di akar server (SearXNG di subpath belum didukung).
- Hasil dibingkai sebagai data tak tepercaya, bukan instruksi. Key pencarian tidak ikut ke `bash` maupun server MCP lain, dan disamarkan dari hasil tool.

#### Instruksi dan rules proyek

Di folder terpercaya, Karsa membaca `AGENTS.md` terdekat (atau `CLAUDE.md`; lihat `[instructions] files`), dari folder saat ini naik sampai git root (bukan sampai `$HOME` yang dikelola git). Baris `@docs/aturan.md` yang berdiri sendiri mengimpor berkas Markdown lain dari proyek yang sama. Berkas yang melebihi `max_chars` tetap memuat bagian-bagian utuh (aturan, test, keamanan, git, dan perintah didahulukan) dan mencantumkan bagian yang tidak dimuat.

**Instruksi milikmu sendiri.** `<home>/AGENTS.md` (`~/.karsa/AGENTS.md`, atau di `$KARSA_HOME`), bila ada, dimuat sebelum instruksi proyek di setiap folder, juga yang tidak dipercaya. Ia mendapat paling banyak setengah `max_chars` (sisanya dipotong); instruksi proyek memakai sisa jatah. Matikan dengan `[instructions] user = false`. Menulis ke berkas itu selalu bertanya izin.

**`AGENTS.md` di subfolder (opsional).** Dengan `[instructions] nested = true`, saat `read`, `write`, atau `edit` menyentuh sebuah berkas, berkas instruksi di folder-folder antara berkas itu dan root proyek (per folder: nama pertama dari `files` yang ada) ditempelkan sekali ke hasil tool. Hanya di folder terpercaya; satu hasil tool mendapat paling banyak `max_chars` (yang tidak muat menyusul di hasil berikutnya); ditempelkan lagi sesudah kompaksi; berlaku juga untuk sub-agent (bukan anak worktree). Batasnya: `apply_patch`, `bash`, dan `grep` tidak memicunya, dan baris `@berkas.md` di dalamnya tidak diimpor.

Rules per path ada di `.agents/rules/*.md`. Rules tidak memakan token sampai model menyentuh berkas yang cocok; saat itu rule ditempelkan sekali ke hasil tool tersebut:

```markdown
---
paths: ["src/**/*.ts", "test/**/*.ts"]
---
Jangan pernah mengimpor CLI dari core.
```

Glob dihitung dari root proyek (`*.ts` hanya cocok dengan berkas di root; pakai `**/*.ts` untuk semua). Batas: 50 berkas, 8.000 karakter per rule, 12.000 per hasil tool. Rule ditampilkan lagi setelah kompaksi.

#### Memori

```powershell
karsa setup --memory none      # matikan memori
karsa setup --memory ingatan   # nyalakan lagi (bawaan)
```

Dengan `provider = "mcp"`, server MCP stdio apa pun menjadi provider memori: tool-nya muncul sebagai `memory__<tool>`, anotasi `readOnlyHint`/`destructiveHint` dihormati, dan `context_tool` opsional dipanggil di awal sesi dan sekali lagi setiap kompaksi. Bila provider gagal start, sesi lanjut tanpa memori dengan peringatan. Prompt menunggu ingatan paling lama 3 detik.

Perintah seperti "ingat: …" disimpan langsung hanya bila ada di baris pertama prompt yang pendek (maks. 3 baris dan 400 karakter) dan tidak tampak berisi rahasia.

`[review] memory_flush = true` menjalankan satu review memori singkat atas pesan yang akan dibuang, sebelum setiap kompaksi. Berlaku di semua front-end, juga `karsa run` (yang selain itu tidak pernah mereview), butuh `[review] enabled` dan provider yang punya tool; paling lama 20 detik, kegagalannya tidak membatalkan kompaksi, dan biayanya masuk ledger sebagai review. `/memory proposals` menampilkan usulan yang menunggu persetujuanmu. `/memory maintain` menampilkan daftar kerja perapian (`ingatan consolidate`) sebagai pratinjau: tidak ada yang diubah atau dihapus. Keduanya hanya untuk provider `ingatan`, dan tidak ada perapian otomatis.

Catatan ingatan: Karsa mengidentifikasi diri sebagai agent `karsa`. `karsa setup` boleh menulis `.ingatan.toml` di folder proyek (hanya setelah peringatan; masukkan ke `.gitignore`). Perekaman episode butuh build ingatan dengan `episode capture`; bila tidak ada, dilewati dengan satu peringatan per proses.

#### Skills

Skill adalah folder berisi `SKILL.md` (nama + deskripsi wajib; deskripsi boleh YAML block scalar `>`/`|`; nama folder = nama skill). Model hanya melihat indeks nama/deskripsi, lalu memuat isi penuh dengan `skill_view` saat relevan — prompt tetap kecil. Lokasi (prioritas tertinggi dulu): `<proyek>/.agents/skills/<nama>/` (hanya dibaca), lalu `~/.karsa/skills/<nama>/`. Tool: `skill_view`, `skills_list`, `skill_manage` (create/patch/write_file/delete/import_url — delete dan import_url selalu bertanya, tidak pernah tertutup `--allow-all`; `import_url` hanya mengambil host http(s) publik dan tidak tersedia untuk review latar belakang). Kondisi opsional `platforms:`/`tools:` menyembunyikan skill yang tidak berlaku.

Dari terminal: `karsa skills list | add <path-atau-url> | remove <nama>`, dan di chat `/skills`. Skill yang dibuat atau diubah oleh review latar belakang tidak langsung dipakai: lihat dengan `karsa skills pending`, lalu `karsa skills accept <nama>` atau `reject <nama>` (`[review] auto_accept_skills = true` melewati langkah ini). `add --force` menyalin dulu lalu mengganti: bila salinan gagal, skill lama tetap utuh. Sumber yang berada di dalam skill yang akan diganti ditolak.

> Skill adalah instruksi yang akan diikuti model di sesi berikutnya — perlakukan skill dari repo asing (dan skill tulisan review) seperti kode yang tidak kamu tulis.

#### Server MCP

```
karsa mcp add files -- npx -y @modelcontextprotocol/server-filesystem .   # server stdio
karsa mcp add docs --url https://example.com/mcp                          # server jarak jauh
karsa mcp add gh --env GITHUB_TOKEN -- github-mcp-server stdio            # hanya nama env var yang disimpan
karsa mcp list | enable <nama> | disable <nama> | remove <nama>
```

`mcp add` menolak nama yang sudah ada (pakai `--force` untuk menggantinya) dan opsi yang tidak berlaku (`--env` dengan `--url`, `--transport` tanpa `--url`). Tool-nya muncul sebagai `mcp__<server>__<tool>` di sesi berikutnya dan bertanya izin seperti tool lain. Proyek terpercaya boleh membawa `.agents/mcp.toml` dengan bentuk yang sama, tetapi nilai `env:NAMA` di berkas itu tidak dibaca. Hasil di atas 2.000 baris atau 50 KB dipotong untuk model; teks lengkapnya tersimpan di folder sesi.

Setiap perubahan `karsa mcp` / `/mcp` menyimpan file lama sebagai `config.toml.bak`. Komentar di `config.toml` tidak ikut ditulis ulang: bila ada, salinan bertanggal `config.toml.bak.<waktu>` disimpan (5 terbaru) dan lokasinya diberitahukan.

Di folder yang **tidak** dipercaya, server stdio (juga server dari klien ACP dan server memori `provider = "mcp"`) tidak dijalankan di folder kerja melainkan di `<home>/mcp-cwd`, karena server berbasis Bun atau dotenv akan memuat `bunfig.toml`/`.env` folder itu. Server yang butuh path relatif terhadap proyek (seperti `.` pada contoh di atas): `karsa trust <folder>`, atau set `cwd = "project"` di tabel server itu.

**Server yang mati.** Koneksi yang putus dipasang ulang saat dibutuhkan, paling banyak 5 kali per server per sesi (yang pertama langsung, berikutnya menunggu 0,5 dtk, 1 dtk, 2 dtk, 4 dtk). Panggilan yang belum sempat terkirim dijalankan sekali di proses baru. Panggilan yang terputus di tengah jalan hanya diulang bila tool-nya read-only (`readOnlyHint` dari server di configmu); selain itu model diberi tahu bahwa panggilan itu tidak diulang. Server memori `provider = "mcp"` mengikuti aturan yang sama.

**Banyak tool MCP (opsional).** Dengan `[mcp] deferred = "auto"`, bila jumlah tool MCP mencapai `deferred_threshold` (default 20), model tidak menerima semua skemanya, melainkan `tool_search` (cari menurut kata kunci; hasilnya nama, deskripsi, dan parameter) dan `mcp_call` (jalankan dengan nama persis). Izin, aturan, dan jawaban “selalu” tetap per tool tujuan. Tool resources tidak ikut ditunda. Default `"off"`: semua tool ditawarkan langsung.

**Resources dan prompts.** Bila ada server yang mendukung resources, muncul tool `mcp_resource_list` dan `mcp_resource_read` (satu pasang untuk semua server, termasuk yang dari klien ACP); hasil dan pesan errornya dibingkai sebagai data tak dipercaya dan dipotong seperti hasil tool lain. Prompt server menjadi perintah `/<server>:<prompt>` (karakter selain huruf, angka, `_`, dan `-` menjadi `_`) di chat, web, Telegram, dan ACP. Argumen ditulis `/docs:review topic=auth style=pendek`, atau berurutan `/docs:review auth pendek` (yang terakhir mengambil sisanya); prompt dengan satu argumen mengambil seluruh teks. Perintah itu hanya **menampilkan** isinya. `/docs:review --send` mengirim persis teks yang tadi tampil, masih di dalam bingkai tak dipercaya.

#### Review latar belakang

Review adalah percakapan model pendek yang terpisah, berjalan di latar belakang (maksimal satu; prompt baru membatalkannya): berkala setiap interval setelah chat diam 25 detik, dan sekali saat keluar dari `chat` bila sesi itu berisi minimal 3 prompt atau 5 panggilan tool (ditunggu maks. `exit_timeout_s`, Ctrl+C melewatinya). Review hanya bisa memakai `read` terbatas, tool skill, dan tool memori non-destruktif — tidak ada `write`/`edit`/`bash`. Ingatan yang ditulisnya diberi tanda `[src:review]`, paling banyak 3 per review. Setiap review skill ke-`curator_interval` menjadi run **kurator** yang mengonsolidasikan pustaka skill. `karsa run` tidak pernah mereview. Hasil tercatat sebagai notifikasi satu baris di stderr dan log `reviews/<n>.jsonl` per sesi.

#### Sesi: resume, branch, trajectory

```
karsa sessions                          # semua sesi, semua proyek, terbaru dulu
karsa sessions --search <teks>          # cari isi log sesi (streaming)
karsa sessions --resume <id>
karsa sessions --branch <id> [--at <seq>]   # sesi baru dari salinan prefix log
karsa skills snapshots                  # daftar snapshot sebelum kurator
karsa skills undo [snapshot]            # kembalikan pustaka skill
karsa trajectory export last            # ShareGPT (default), satu baris JSON
karsa trajectory export <id> --format messages --out t.jsonl
```

Resume membangun ulang percakapan dari log (perbaikan otomatis untuk log terpotong di tengah tool call), melanjutkan usage/biaya, dan tidak menambahkan blok konteks dua kali. Sesi yang masih terbuka di proses lain ditolak. Ekspor trajectory menyamarkan rahasia secara default, termasuk di dalam JSON argumen dan hasil tool (`--no-redact` untuk melewatinya), dan tidak mengubah log; file `--out` hanya bisa dibaca pemiliknya (POSIX). Log dengan baris rusak di tengah tetap bisa di-resume: baris itu dilewati dengan peringatan.

<a id="id-undo"></a>

#### Undo dan rewind

Checkpoint adalah snapshot folder kerja di repo shadow-git milik Karsa (`.git` proyekmu tidak disentuh), diambil di awal dan di akhir setiap prompt. Diambil di `chat` selalu; di permukaan lain hanya bila didaftarkan:

```toml
[checkpoints]
surfaces = ["chat"]        # tambahkan "run", "web", "telegram", "acp"
max_untracked_mb = 2       # file untracked yang lebih besar tidak disimpan (0 = tanpa batas)
```

Sesi yang mengambil checkpoint (termasuk web, Telegram, dan ACP) punya `/undo`, `/checkpoints`, `/diff`, dan `/rewind`. Checkpoint dimatikan bila folder kerja adalah `$HOME` atau `/`.

- `/undo` hanya membatalkan yang **diubah agent** di prompt itu. Berkas yang juga kamu ubah sesudahnya (atau selagi snapshot akhir diambil) adalah **konflik** dan dibiarkan; `/undo force` menimpanya, `/undo all` mengembalikan seluruh folder ke sebelum prompt itu (editmu ikut dibatalkan). `--preview` menampilkan persis apa yang akan diubah, tanpa menulis apa pun.
- Berkas yang sudah ada sebelum turn tetapi tidak disimpan (terlalu besar, di-gitignore, repo git di dalam proyek) **tidak pernah dihapus**.
- Bila Karsa ditutup paksa atau crash sebelum snapshot akhir, `/undo` menolak (perubahan agent tidak bisa dibedakan dari milikmu) dan menyarankan `/undo all`.
- Edit yang kamu lakukan **selama** turn berjalan tidak bisa dibedakan dari perubahan lewat `bash` oleh agent.
- `/rewind` menampilkan titik yang sama (nomor sama) dengan `/checkpoints`. `/rewind 2` kembali ke awal prompt ke-2 dari yang terbaru: percakapan dan semua perubahan agent sejak saat itu (`chat`, `files`, atau `both`; `--preview`, `force`). Rewind percakapan dicatat di log sesi, jadi resume memberi riwayat yang sama, dan biaya panggilan yang di-rewind tetap dihitung.
- `/rewind redo` membatalkan rewind **terakhir**: percakapan dan berkas yang diubahnya kembali seperti sebelum rewind. Satu langkah, hanya di sesi yang sedang berjalan, sampai ada prompt baru. Aturannya sama dengan `/undo`: berkas yang berubah lagi sejak rewind adalah konflik, disebut dan dibiarkan; berkas yang tidak pernah disimpan tidak bisa dikembalikan. Setelah `/compact`, hanya berkasnya yang bisa dikembalikan.

<a id="id-model"></a>

#### Ganti model, mode, effort

`/model <id>`, `/mode minimal|standard|parallel` (atau nama [custom mode](#id-mode)), dan `/effort low|medium|high|xhigh|max|off` berlaku untuk permintaan berikutnya di chat, web, Telegram, dan ACP.

**Memilih model.** `/model` tanpa argumen menampilkan semua model dari semua provider yang dikonfigurasi, dalam bagian berurutan: **★ Favorites**, **Recently used** (30 hari terakhir), lalu satu bagian per provider: `[llm]` dulu (`primary`), lalu tiap provider berbeda di `[[llm.fallback]]` (`fallback`; berbeda artinya `provider` + `base_url` + `api_key_env` berbeda). Di bagian aggregator seperti OpenRouter, model dikelompokkan lagi per vendor (`anthropic/`, `deepseek/`, …). Model yang dipakai ditandai `current`, favorit ditandai ★; jendela konteks dan harga per juta token ditampilkan bila diketahui.

- **Di chat pada terminal:** picker. Ketik untuk mencari, ↑/↓ memilih, Enter mengganti, **Ctrl+F** menambah/menghapus favorit, Esc batal. Mengetik `/model ` juga memunculkan pelengkapan di dropdown.
- **Di luar terminal (pipe, web, Telegram, ACP, `karsa run -p /model`):** daftar bernomor dengan bagian yang sama, paling banyak 30. `/model <nomor>` memilih dari daftar terakhir.

```
/model                        # daftar / picker
/model sonet                  # pencarian longgar: menemukan claude-sonnet
/model @anthropic opus        # @provider atau @vendor mempersempit
/model @deepseek flash
/model 3                      # nomor dari daftar terakhir
/model fav                    # jadikan model sekarang favorit
/model fav openai/gpt-5       # atau model lain (juga nomor, atau @provider <id>)
/model unfav openai/gpt-5
/model favs                   # daftar favorit
```

**Pencarian** mencocokkan id model, nama tanpa prefix vendor, vendor, dan provider; urutannya: persis, awalan, potongan, lalu huruf berurutan (fuzzy). Satu-satunya yang cocok langsung dipakai; bila lebih, semuanya ditampilkan bernomor. Kecocokan longgar untuk teks yang diketik seperti id utuh (ada `-`, `/`, `.`) tidak pernah dipakai otomatis: itu dianggap salah ketik dan yang terdekat hanya disarankan.

**Pindah provider.** Memilih model di bagian provider lain memindahkan sesi ke provider itu (`Switched to <model> on <provider>`), dengan riwayat percakapan tetap utuh. Tiap API key hanya dikirim ke provider-nya sendiri, dan provider yang tidak ada di config tidak bisa dipilih. Blok thinking bertanda tangan dan data khusus provider tidak dikirim ke provider lain (tetap disimpan, dan dikirim lagi bila kamu kembali). Pindah provider ditolak selagi turn berjalan. Rantai `[[llm.fallback]]` tetap berlaku di belakang provider yang dipilih. Model dari `[models]`, mode, `[subagent]`, `[review]`, dan `[compaction]` yang disebut di config tetap milik provider utama; peran tanpa model sendiri ikut pindah. Pilihanmu dicatat di log sesi, jadi `--resume` melanjutkan di provider dan model yang sama (`--model` menang, di provider utama).

**Sumber daftar.** Tiap provider ditanya daftarnya (`GET …/models`) dengan key-nya sendiri ke `base_url`-nya sendiri (redirect ditolak), di-cache 24 jam per provider di `cache/provider-models.json`, ditunggu paling lama ±3 detik; bila gagal dipakai katalog `models.dev` provider itu, dan bila kosong hanya model config. Provider yang variabel key-nya belum diset tidak ditanya dan tidak bisa dipilih. Favorit disimpan di `model-favorites.json` di folder Karsa (`config.toml` tidak pernah diubah). Engine eksternal memakai perilaku `/model`-nya sendiri.

`/model` menolak id yang tidak dikenal config, katalog model, maupun daftar provider (`/model <id> --force` untuk memaksa di provider sekarang, atau `/model @provider <id> --force`). Setiap model memakai batasnya sendiri: `max_tokens` dan `effort` dari `[llm]` hanya untuk model utama, dari `[[llm.fallback]]` untuk model cadangan itu; model lain tidak membawa keduanya. Server `openai-compat` yang menolak `reasoning_effort` membuatnya tidak dikirim lagi, dengan satu peringatan.

<a id="id-retensi"></a>

#### Retensi sesi

```toml
[sessions]
retention_days = 0     # 0 = mati. N > 0: saat sesi dibuka, sesi yang lebih tua dari N hari dihapus
max_spill_mb = 256     # batas outputs/ per sesi; yang terlama dihapus selagi sesi berjalan, yang terbaru tetap
```

`karsa sessions prune --older-than 30d [--dry-run]` menghapus manual (`d`, `h`, `m`). Sesi yang sedang aktif atau terkunci tidak pernah dihapus, dan symlink tidak diikuti.

<a id="id-eval"></a>

#### Eval

```
karsa eval ./eval --replay                        # putar rekaman sesi, tanpa jaringan
karsa eval ./eval --live --max-cost 0.50 --trials 3 --json
```

Satu case per berkas `*.json`: `{"id", "prompt", "fixture"?, "recording"? (log sesi untuk --replay), "allow"?, "checks": [...]}`; check: `file_contains`, `command_exit`, `tool_called`, `max_turns`, `max_cost_usd`. Tiap percobaan berjalan di salinan fixture sementara dengan `HOME` sementara dan hanya variabel environment dasar (tanpa API key). Tool melewati gate izin tanpa pengawas: baca, dan edit di dalam salinan itu, ditambah yang ada di `allow` case (nama tool atau prefix bash; `bash` membuka semua perintah). `--live` wajib punya batas biaya (`--max-cost` atau `[limits] max_cost_usd`, per percobaan) dan harga model yang diketahui; run berhenti begitu batasnya lewat, dan batas harian/bulanan ikut berlaku. `command_exit` dan `allow` menjalankan program: jalankan hanya folder eval milikmu sendiri.

<a id="id-telegram"></a>

#### Telegram: pairing dan media

Keduanya mati secara default.

```toml
[telegram]
pairing = false        # true: chat pribadi tak dikenal mendapat kode 8 karakter (berlaku 10 menit)
accept_media = false   # true: foto/dokumen dari chat yang diizinkan disimpan lalu disebut di prompt
max_file_mb = 20       # maksimum 20
```

Kode disetujui hanya dari terminal: `karsa telegram pair approve <kode>` (`list`, `revoke <chatId>`). Satu chat dijawab paling banyak sekali per 10 menit. Berkas media disimpan di `<home>/telegram-inbox/<chatId>/` dengan nama yang dibersihkan.

#### Jadwal dan heartbeat

```toml
[schedule]
enabled = false                # true untuk menjalankan
max_runs_per_day = 24
heartbeat_every = "30m"        # seberapa sering <home>/HEARTBEAT.md dijalankan; "off" = tidak
active_hours = "8-22"          # jam lokal; kosong = kapan saja (boleh melewati tengah malam: "22-6")

[[schedule.jobs]]
id = "triage"
when = "0 9 * * 1-5"           # cron 5 kolom, "every:2h", atau "at:2026-12-31T09:00:00"
prompt = "ringkas issue baru"
# active_hours = "9-17"        # menggantikan nilai [schedule] untuk job ini
```

`karsa schedule tick` (dipanggil cron atau systemd timer, mis. tiap 5 menit) menjalankan yang jatuh tempo secara unattended lewat `karsa run` (selalu engine Karsa); `karsa schedule` menampilkan status. Heartbeat dan setiap job berjalan paling banyak sekali per interval, tick ganda tidak mengulang, `HEARTBEAT.md` kosong tidak memanggil model, dan estop serta batas harian berlaku.

#### ACP (`karsa acp`)

stdout hanya berisi JSON-RPC (satu pesan per baris); semua diagnostik ke stderr. Contoh Zed (`settings.json`):

```json
{ "agent_servers": { "Karsa": { "command": "karsa", "args": ["acp"] } } }
```

Didukung: `initialize`/`authenticate`, `session/new|load|resume|list|close|delete|prompt|cancel`, `set_mode`/`set_model`/`set_config_option`, `session/update` (termasuk konten **diff** bertipe untuk `edit`/`write`, checklist `plan` — atau `plan_update`/`plan_removed` teridentifikasi bila klien mengiklankan kemampuan `plan` — `compaction_update`, `agent_thought_chunk` opsional), `session/request_permission`, delegasi `fs/*` dan `terminal/*` ke klien bila klien mengiklankannya, `additionalDirectories`, gambar dalam prompt dan hasil MCP, serta server MCP dari klien (stdio/HTTP/SSE; tool-nya bertanya izin seperti tool tak dikenal). Tool `todo` menjadi plan sesi di klien.

Skema ACP v1: `mode`, `model`, dan `thinking` dikirim sebagai config option `select` berkategori (`mode`, `model`, `thought_level`), dan setiap perubahannya disusul `config_option_update` berisi daftar lengkap. `set_model` dan field `models` bukan bagian v1; keduanya dipertahankan untuk klien lama. `compaction_update` hanya dikirim bila klien mengiklankan `session.compaction`. Bila klien mengiklankan `session.notices`, peringatan sesi (mis. server MCP yang dilewati) juga dikirim sebagai `notice`; stderr tetap menerimanya. `elicitation/create` hanya dipakai bila klien mengiklankan `elicitation.form`, selain itu pertanyaan lewat `session/request_permission`. Model yang sedang dipakai (mis. dari `--model`) selalu ada di daftar pilihan model. Bentuk pesan diperiksa test terhadap salinan skema v1, belum dengan klien sungguhan.

`additionalDirectories`: Karsa tidak mengiklankan `sessionCapabilities.additionalDirectories`, jadi klien v1 yang patuh tidak mengirimnya. Bila klien tetap mengirim folder (path absolut) di `session/new|load|resume`, membaca di sana (`read`, `grep`, `glob`, `ls`, dan perintah bash read-only bawaan) tidak bertanya izin, dan folder itu disebut di blok `<environment>`. Selain itu tidak ada yang berubah: file rahasia tetap tidak dilonggarkan, izin tulis tidak bertambah, `AGENTS.md`/skills dari folder itu tidak dimuat, dan sesi yang sudah terbuka tetap memakai folder awalnya.

<a id="id-mode"></a>

#### Mode & sub-agent

- `minimal`: hanya tool read-only. `standard`: semua tool, berurutan. `parallel`: semua tool, panggilan yang disetujui berjalan bersamaan (izin tetap satu-satu).
- Tool `subagent` mendelegasikan satu tugas mandiri ke agen anak segar (satu tingkat, gate yang sama, berbagi satu pagu biaya dengan induk). Kemajuan dilaporkan sebagai `plan_update` di ACP. Tiap agen mencatat sendiri berkas yang sudah dibacanya (induk, tiap sub-agent, review): bacaan satu agen tidak berlaku untuk yang lain, dan sesudah satu agen mengubah berkas, agen lain harus membacanya lagi sebelum mengubahnya.
- Anak tidak pernah mendapat `subagent`, `ask_user`, `skill_manage`, tool memory yang menulis, `job`, atau nama di `[subagent] deny_tools`, dan tidak bisa memulai job latar belakang. `kind: "explore"` hanya memberi tool read-only. Anak memakai redaksi secret, batas (`max_turns`, `max_wall_s`, `max_total_tokens`, pagu biaya, `repetition_guard`), stream rule proyek, dan hook `post_tool` yang sama dengan induk. Batas waktu dan token berlaku per anak; pemakaiannya juga masuk hitungan induk.
- Hasil anak dibingkai sebagai data tak tepercaya. Di atas `[subagent] max_result_chars` hasilnya dipotong (awal dan akhir) dan teks penuhnya disimpan di folder `outputs/` sesi.
- Transcript disimpan di `<folder sesi>/subagents/<id>.jsonl`; `resume: "<id>"` (dari footer hasil) melanjutkannya, paling banyak `max_resumes` kali; `[subagent] persist = false` tidak menyimpan transcript dan tidak menawarkan `resume`. `karsa trajectory export` menyertakannya, dan menghapus sesi ikut menghapusnya.
- `[subagent] batch = true` (bawaan mati) menambah `tasks: [{id, prompt, after?}]`: sampai 8 anak; yang punya `after` menunggu. Pertanyaan izin tetap satu per satu. `[subagent] background = true` (bawaan mati) membuka `background: true` dan tool `subagent_status` (list, wait, steer, stop). Anak latar tidak pernah bertanya (yang butuh izin ditolak), dan selesainya membangunkan induk paling banyak `max_wakes` kali per sesi. Membatalkan induk (Ctrl+C) menghentikan semua anak.
- Anak yang diam `stall_idle_s`, tertahan di satu tool `stall_tool_s`, atau melewati `timeout_s` dihentikan; waktu menunggu jawaban izin tidak dihitung.
- Profil agent: `~/.karsa/agents/*.md` (dan `.agents/agents/*.md` hanya di folder tepercaya) dengan frontmatter `name`, `description`, `groups` (`read`, `edit`, `command`, `mcp`), `edit_globs`, `model` (`fast`/`strong`, atau id untuk profil user), `max_turns`; dipakai lewat `agent: "<name>"` (ditawarkan hanya bila saat sesi dibuka ada profil yang bisa dipakai), didaftar oleh `/agent`. Profil hanya mempersempit: ia beririsan dengan `[modes]` sesi dan izin induk. `edit_globs` membatasi bash ke perintah read-only dan MCP ke tool read-only. Daftar kosong berarti tidak ada. Frontmatter dibaca ketat: hanya baris `key: value` tanpa indentasi, item `- …` di bawah key kosong, blok `>`/`|`, komentar `#`, dan baris kosong. Baris lain (mis. `  groups: read` yang menjorok), key ganda, grup atau key tak dikenal, atau `max_turns` yang bukan angka membuat profil tidak dipakai (diberi tahu saat sesi mulai) — tidak pernah dipakai dengan batasan yang lebih longgar. Profil proyek tidak bisa menaikkan `max_turns`.
- **Custom mode.** `[modes.<name>]` di `config.toml` berisi `groups`, `edit_globs`, `model` (`fast`/`strong`/id), `prompt`, dan `max_turns`. Pilih dengan `/mode <name>`, `--mode <name>`, `[mode] default`, pilihan mode di web, atau mode picker ACP. Selama mode itu aktif: `groups`/`edit_globs` berlaku untuk induk dan sub-agent (beririsan dengan profil agent), `model` dipakai (`--model` saat mulai menang; `/model` berlaku sampai ganti mode, dan menjadi model bagi mode tanpa `model`), `prompt` ditambahkan ke system prompt (mengganti mode mengulang prompt cache), dan `max_turns` mengganti `limits.max_turns` (`--max-turns` menang). `prompt` dan `max_turns` tidak diteruskan ke sub-agent. Tabel bernama `minimal`/`standard`/`parallel` mengubah mode bawaan itu.

  ```toml
  [modes.review]
  groups = ["read"]
  model = "strong"
  prompt = "Tinjau saja: laporkan masalah, jangan mengubah berkas."
  max_turns = 20
  ```
- **Worktree (eksperimental, bawaan mati).** `[subagent] worktree = true` menambah `isolation: "worktree"`: anak bekerja di `~/.karsa/worktrees/<sesi>/<id>` dari commit `HEAD` (perubahan yang belum di-commit tidak terlihat), hasilnya diff (termasuk isi berkas baru) yang tidak pernah di-merge, lalu worktree dihapus; bila diff gagal diambil, worktree dibiarkan. Batasan: hanya untuk satu `prompt` di latar depan; berkas yang di-ignore git hanya disebut namanya; tool yang menulis di luar worktree (mis. MCP) tidak diberikan; `[verify]` dan path rules tidak jalan. Tool berkas tidak bisa menulis di luar worktree, tetapi bash hanya diperiksa dari teks perintahnya — untuk batas yang sungguhan nyalakan `[sandbox]`.
- `/btw <pertanyaan>`: satu pertanyaan sampingan tentang percakapan ini. Riwayat dan log tidak berubah, tidak ada tool yang dijalankan, biayanya masuk buku biaya dan tunduk pada pagu, Ctrl+C membatalkannya. Tidak tersedia saat turn berjalan. Mati secara bawaan: nyalakan dengan `[subagent] btw = true`.

#### Kompaksi konteks

Saat pemakaian mencapai `threshold_fraction` jendela (default 85%, bila ukuran jendela diketahui), riwayat lama diringkas secara terstruktur (Goal, Constraints, Progress, Key Decisions, Next Steps, Files read/modified) memakai model dengan memangkas output tool besar lebih dulu; bila `llm = false` atau panggilan gagal, Karsa turun ke ringkasan **deterministik lokal** — hasil tetap tersimpan di log sehingga replay eksak dan `/compact` memicu secara manual. Permintaan pertama, ringkasan sebelumnya, dan pesan terbaru dipertahankan; `/compact <yang harus dijaga>` mengarahkan ringkasannya. Bila ekor tersebut tetap melebihi jendela, Karsa berhenti dengan pesan jelas. Di antara dua kompaksi, output tool lama dikirim dalam bentuk pendek (log tidak berubah).

#### Web UI & Telegram

```
karsa serve                      # http://127.0.0.1:8787, URL yang dicetak sudah berisi token
KARSA_WEB_TOKEN=... karsa serve --port 9000 --host 0.0.0.0   # non-loopback wajib punya token sendiri
karsa telegram                   # long polling, tanpa webhook
```

Web UI: daftar sesi, chat SSE streaming, izin dan `ask_user` sebagai tombol. API selalu butuh token (tanpa `--token` atau `KARSA_WEB_TOKEN`, token acak dibuat saat start); bind loopback menolak `Host`/`Origin` non-loopback, token dibandingkan timing-safe; pertanyaan tanpa browser yang terhubung dibatalkan setelah 5 menit; sesi yang diam 15 menit ditutup dan paling banyak 8 sesi hidup sekaligus; resume hanya menerima id sesi, bukan path. Program yang menyalakan `karsa serve` sendiri (seperti [Karsa Desktop](#id-desktop)) memakai `--allow-setup` (menyala juga tanpa config dan menyediakan `/api/setup`; hanya loopback), `--ready-file`, `--exit-on-stdin-close`, dan `--full-diffs`; lihat `karsa serve --help`. Telegram: satu sesi per chat yang diizinkan (atau dipasangkan, lihat [Telegram: pairing dan media](#id-telegram)), izin dijawab dari chat (angka atau `y`/`a`/`s`/`n`, satu pertanyaan pada satu waktu), perintah `/new` `/sessions` `/resume` `/compact` `/plan` `/queue` `/cancel` `/help`; foto dan dokumen hanya bila `accept_media = true`; grup wajib pengirimnya ada di `allowed_user_ids`.

#### Claude engines

Mati secara bawaan. Dengan `[engine] kind = "claude-cli"` (atau `--engine claude-cli` di `chat`, `run`, `serve`, `telegram`, `acp`), pekerjaan sesi **baru** dikerjakan oleh CLI `claude` milikmu sendiri, tanpa diubah. Karsa menjadi kokpitnya: front end, daftar sesi dan resume, checkpoint (`/undo`, `/diff`, `/checkpoints`, `/rewind <n> files`), stop darurat, serta tool memori dan server `[mcp]` Karsa yang dipinjamkan ke Claude lewat server MCP Karsa (`karsa`, hanya di 127.0.0.1, path acak dan token).

Ada dua engine eksternal:

| `--engine` | Label | Status |
|---|---|---|
| `claude-cli` | Claude (via Claude CLI) | tersedia |
| `acp` | Claude (ACP) | tersedia; belum pernah diuji dengan adapter asli |

**Login.** Jalankan `claude auth login` sendiri. Karsa tidak pernah membaca atau menyimpan kredensial Claude, tidak membaca `~/.claude`, dan hanya melihat exit code serta `authMethod` dari `claude auth status`.

**Pemberitahuan** (muncul sekali, dan diulang di `karsa doctor`):

> Claude (via Claude CLI) runs your own Claude Code with your own login. Karsa never reads or stores your Claude credentials. Subscription usage limits assume ordinary individual use, and Anthropic may limit or suspend accounts. Third-party products need Anthropic's approval to offer subscription access. For anything shared, use an API key (`[engine.claude_cli] use_api_key = true`).

```toml
[engine]
kind = "karsa"            # bawaan; atau "claude-cli"
[engine.claude_cli]
command = "claude"
model = ""                # opsional, --model; kosong = pilihan Claude sendiri (ganti dengan /model di chat)
use_api_key = false       # true: ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN diteruskan ke claude
env_passthrough = []      # variabel mirip rahasia yang boleh dilihat Claude (token OAuth tidak pernah)
```

- **Tetap milik Claude:** tool, `CLAUDE.md`, settings, hooks, server MCP, skills, dan sub-agent-nya. Karsa tidak memberi flag apa pun yang mengubahnya; konfigurasi tidak menerima argumen bebas. `/model`, `/compact`, `/context`, dan `/perintah` yang tidak dikenal Karsa diteruskan ke Claude.
- **Izin:** settings Claude yang menentukan apa yang jalan tanpa bertanya; yang akan ditanyakannya, Karsa tanyakan kepadamu (sekali saja atau tolak, boleh dengan catatan). Di `karsa run` (termasuk jadwal) tidak ada yang ditanya: ditolak. Perintah katastrofik dan `estop resume` selalu ditolak Karsa, dan `karsa estop` berlaku (semua: prompt baru ditolak dan turn berjalan dibatalkan; `--network`: Bash, web, dan MCP ditolak; `--tool` memakai nama Claude atau nama Karsa). Panggilan yang diizinkan Claude sendiri tidak pernah sampai ke Karsa, jadi ini bukan sandbox: saat stop penuh, Karsa membatalkan turn begitu melihat pemakaian tool (upaya terbaik).
- **Hanya folder tepercaya** (`karsa trust`): `claude -p` menjalankan hooks `.claude/settings.json` proyek dan menyambung server `.mcp.json`-nya tanpa bertanya.
- **Pemakaian bersama ditolak** kecuali `use_api_key = true`: bot Telegram dengan lebih dari satu pengguna (atau grup atau pairing), dan `karsa serve` di alamat non-loopback. Dengan `use_api_key` pun, di sana harus ada autentikasi API (bukan login langganan).
- **Tidak tersedia:** `--mode`, `--permission`, `--allow`, `--allow-all`, plan mode, `/perm`, `/effort`, `/skills`, `/agent`, `/btw`, `/handoff`, sisi percakapan dari `/rewind`, branch, review latar belakang, panduan memori dan auto-recall (tool memorinya ada; akhir turn tetap direkam), `[verify]`, `[[hooks]]`, `[sandbox]`, dan pagu biaya (biaya adalah estimasi Claude sendiri, ditandai "est.", tidak masuk `karsa stats`).
- **Sesi:** sesi tetap memakai engine awalnya (`--resume` dengan `--engine` lain ditolak; `karsa sessions` menandainya `[claude-cli]`). Log Karsa mencatat percakapannya (hasil tool dipotong di 32 KiB); riwayat lengkapnya disimpan Claude. Bila Claude sudah tidak punya percakapannya, Karsa memulai yang baru dan memberi tahu.
- **Rahasia:** teks jawaban, argumen tool, hasil tool, dan diff dari engine eksternal disensor dengan redactor sesi (`[security] redact`) sebelum ditampilkan atau dicatat, juga bila rahasianya terpotong di dua potongan stream.
- **Jadwal:** `karsa schedule` selalu memakai engine Karsa sendiri (dengan satu baris pemberitahuan), supaya job tanpa pengawas tidak memakai login langganan.

**Engine `acp` ("Claude (ACP)").** `[engine] kind = "acp"` (atau `--engine acp`). Karsa menjadi klien [Agent Client Protocol](https://agentclientprotocol.com) dari sebuah agen di proses terpisah, bawaannya adapter Claude lewat `npx` (versi dipatok; tidak menjadi dependensi Karsa, `npx` mengunduhnya saat pertama dipakai):

```toml
[engine]
kind = "acp"
[engine.acp]
name = "Claude (ACP)"     # label yang ditampilkan
command = "npx"           # command dan args berpasangan: ganti keduanya
args = ["-y", "@agentclientprotocol/claude-agent-acp@0.119.2"]
use_api_key = false       # true: ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN diteruskan ke agen
env_passthrough = []
```

> Claude (ACP) runs your own Claude agent with your own login. Karsa never reads or stores your Claude credentials. Subscription usage limits assume ordinary individual use, and Anthropic may limit or suspend accounts. Third-party products need Anthropic's approval to offer subscription access. For anything shared, use an API key (`[engine.acp] use_api_key = true`).

Aturan di atas berlaku sama (folder tepercaya, pemakaian bersama, stop darurat, fitur yang tidak tersedia), dengan perbedaan berikut:

- Karsa tidak pernah mengirim system prompt, `_meta`, atau permintaan login (`authenticate`), dan tidak menawarkan sistem berkas atau terminal. Status login dibaca dari `auth/status` bila agen menyediakannya; bila belum login, jalankan `claude auth login`.
- Server MCP Karsa hanya diberikan bila agen mendukung MCP HTTP; kalau tidak, Karsa memberi tahu sekali dan tool memori serta `[mcp]` tidak tersedia bagi agen.
- Izin: hanya sekali atau tolak, seperti di `claude-cli`. Pilihan "selalu izinkan" milik agen tidak ditawarkan, supaya setiap panggilan tetap lewat Karsa dan stop darurat. Hanya bila agen tidak punya persetujuan sekali pakai, "izinkan" dari kamu diteruskan sebagai "selalu izinkan" miliknya dan Karsa memberi tahu bahwa panggilan sejenis berikutnya tidak lewat Karsa lagi. Catatan yang diketik saat menolak hanya dicatat, tidak dikirim ke agen.
- `/model` memakai opsi model agen bila ada; `/perintah` lain diteruskan ke agen.
- Resume memakai `session/resume`, kalau tidak ada `session/load` (riwayat yang diputar ulang tidak ditampilkan lagi), kalau tidak ada keduanya sesi baru dengan pemberitahuan.
- Membatalkan turn mengirim `session/cancel` lalu mengakhiri seluruh pohon proses agen (agen yang tidak bisa resume/load dibiarkan hidup bila ia menjawab cancel); `npx` yang mengunduh pertama kali bisa butuh waktu (batas 3 menit).
- Biaya hanya tampil bila agen melaporkannya (dalam USD).

#### Berkas di disk

| Path | Isi |
|---|---|
| `config.toml` | Konfigurasi |
| `config.toml.before-app` | Config dari sebelum Karsa Desktop pertama kali menggantinya |
| `.env` | API key yang di-paste saat setup (hanya pemilik yang bisa membaca, POSIX) |
| `trust.json` | Folder terpercaya (instruksi, rules, skills, perintah, MCP proyek, & `[verify]`) |
| `mcp-cwd/` | Folder kosong tempat server MCP dijalankan bila folder kerja tidak dipercaya |
| `commands/<nama>.md` | Perintah slash buatanmu |
| `cache/models-dev.json` | Cache harga & jendela konteks dari `models.dev` (segar 24 jam) |
| `cache/provider-models.json` | Daftar model tiap provider untuk `/model` (segar 24 jam; tanpa key atau URL) |
| `model-favorites.json` | Model favorit dari `/model` |
| `logs/input-debug.log` | Hanya dengan `KARSA_DEBUG_INPUT=1`: siapa yang membaca terminal dan berapa byte masuk, tanpa isi ketikan |
| `checkpoints/<hash folder kerja>/` | Repo shadow-git untuk `/undo`, satu per folder kerja, satu ref per sesi; ref dihapus setelah 14 hari atau di luar 20 sesi terbaru, lalu objeknya dibersihkan (`git gc`) |
| `skills/<name>/SKILL.md` | Skill milikmu |
| `skills-pending/` | Perubahan skill dari review yang menunggu persetujuanmu |
| `skills-backups/<stamp>/` | Snapshot pustaka skill sebelum kurator (`karsa skills undo`) |
| `sessions/<proyek>/<timestamp>_<id>/session.jsonl` | Log sesi (header `version: 1`) |
| `sessions/.../<id>/outputs/` | Output shell dan MCP lengkap yang dipotong untuk model |
| `sessions/.../<id>/reviews/<n>.jsonl` | Log setiap review |
| `sessions/.../<id>/subagents/<id>.jsonl` | Transcript setiap sub-agent |
| `agents/<nama>.md` | Profil agent milikmu |
| `worktrees/<sesi>/<id>/` | Worktree sub-agent (bila `[subagent] worktree = true`), dihapus sesudah diff diambil |
| `projects/<proyek>/permissions.json` | Jawaban “selalu” per proyek |
| `spend/<YYYY-MM>.jsonl` | Buku biaya: token dan biaya per prompt, tanpa isi prompt dan tanpa path |

Log sesi adalah teks biasa dan **mengandung isi berkas & output perintah** — perlakukan folder sesi seperti tempat rahasia bisa mendarat. Karsa tidak menulis apa pun ke folder proyekmu, kecuali `.ingatan.toml` dari setup memori.

<a id="id-pengembangan"></a>

### Pengembangan & pengujian

```powershell
bun install
bun test                  # seluruh suite, termasuk e2e
bun run test:unit         # tanpa e2e
bun run test:e2e          # hanya e2e
bun run typecheck         # tsc --noEmit
bun run dev -- <command>  # jalankan dari sumber
```

Semua test memakai folder sementara (`KARSA_HOME`/`INGATAN_HOME` selalu ditunjuk ke folder temp; test tidak pernah menyentuh `~/.karsa`/`~/.ingatan` sungguhan). Test e2e menjalankan CLI asli sebagai subproses melawan server OpenAI streaming palsu lokal. Smoke test manual ke provider sungguhan (butuh key-mu):

```powershell
bun run scripts/smoke-llm.ts --provider anthropic|openai-compat --model <id> --key-env <ENV_NAME> [--base-url <url>]
```

Aturan arsitektur ditegakkan `test/architecture.test.ts` (ringkasannya di bagian Arsitektur). Sumber kebenaran implementasi adalah [`docs/PLAN.md`](docs/PLAN.md); panduan untuk agen pengkode ada di [`AGENTS.md`](AGENTS.md).

<a id="id-roadmap"></a>

### Roadmap — yang belum ada / belum terbukti

Jujur dari status terakhir di `docs/PLAN.md`, bukan janji tanggal:

- **Belum terverifikasi sungguhan:** klien ACP nyata (Zed/troupe) termasuk bentuk persis field `modes`/`models`/`configOptions`; adapter Anthropic, review, sub-agent, thinking, dan gambar lawan model nyata; server MCP resmi (npx/uv) dan MCP HTTP/SSE sungguhan; `karsa serve`/`telegram` lawan browser/Telegram sungguhan; jalur `uv tool install` ingatan.
- **Belum teruji untuk versi ini:** Windows (termasuk `install.ps1`), macOS. Installer dan `karsa update` baru diuji di Linux dengan remote lokal.
- **Engine `claude-cli` dan `acp`** baru diuji dengan `claude` dan agen ACP tiruan di Linux; belum pernah dijalankan melawan `claude` atau adapter asli.
- **Belum dibangun:** foto di bot Telegram, registry skill untuk menelusuri/memasang banyak skill (import URL baru satu berkas `SKILL.md`), session tree di dalam satu berkas log (branching saat ini membuat berkas sesi baru).

<a id="id-faq"></a>

### FAQ & pemecahan masalah

**`karsa doctor` gagal di pemeriksaan shell?** Pasang Git for Windows, atau set path shell eksplisit di `[bash] shell`. Di POSIX Karsa memakai `bash -c`.

**`AGENTS.md` / skill proyek saya tidak dimuat?** Folder itu belum terpercaya. Jalankan `karsa trust <folder>` (default: git root folder saat ini) sekali saja, atau `KARSA_TRUST_PROJECT=1` untuk satu run. Skills milikmu sendiri di `~/.karsa/skills` tidak pernah kena gate ini.

**Guard jendela konteks mati / muncul peringatan “unknown window”?** Modelmu tidak ada di tabel bawaan maupun di `models.dev`. Set `[llm] context_window`. Biaya tampil “unknown” untuk model tanpa harga dikenal — tambahkan `[pricing."<model-id>"]`.

**Setup ingatan gagal di pemeriksaan `capture`?** Pemeriksaan itu milik ingatan untuk hook harness lain; kegagalannya kini hanya **peringatan** di setup dan `doctor` (`warn`), bukan FAIL — gate sebenarnya adalah koneksi server memori (`recall`/`remember` harus ditawarkan).

**Mengapa perintah ini bertanya (atau ditolak)?** Jalankan `karsa perm test "<perintah>"`: ia mencetak keputusan dan aturan yang menentukannya tanpa menjalankan perintah.

**`/undo` tidak mengembalikan sebuah berkas?** Berkas yang di-gitignore, berkas rahasia, dan isi repo git di dalam folder proyek tidak ikut checkpoint. Berkas yang kamu ubah sesudah turn adalah konflik dan dibiarkan (`/undo force` menimpanya).

**Perintah bash berantai harus dijawab berkali-kali?** Jawab `s` (“sesi ini”) pada pertanyaan izin untuk grant sesi, atau `--allow "<prefix>"` / aturan config untuk yang persisten. Deny keras dan pemindai tidak bisa dilewati grant.

**Perintah sangat panjang gagal di Windows?** Perintah dikirim lewat env var ke Git Bash; batasnya 30.000 karakter di Windows (batas satu nilai env 32.767). Pecah pekerjaan atau tulis skrip ke berkas lalu jalankan berkasnya.

**Tidak bisa mengetik lagi di `karsa chat` (misalnya di Windows sesudah menjawab pertanyaan izin)?** Jalankan `karsa update`, lalu coba lagi. Kalau masih terjadi, nyalakan catatan input, ulangi sampai macet, ketik beberapa huruf, tutup jendela terminal, lalu kirim berkas `~/.karsa/logs/input-debug.log` (di Windows `%USERPROFILE%\.karsa\logs\input-debug.log`). Di PowerShell: `$env:KARSA_DEBUG_INPUT = "1"; karsa`. Di bash: `KARSA_DEBUG_INPUT=1 karsa`. Berkas itu hanya berisi waktu, pembaca terminal, dan jumlah byte, bukan apa yang diketik.

**Bisakah saya mengarahkan model saat ia sedang bekerja?** Ya. Di `karsa chat` (terminal) dan Telegram, yang kamu ketik saat model berjalan langsung mengarahkan turn itu; `/queue <teks>` menyimpannya untuk setelah turn selesai.

**Apakah izin Karsa adalah sandbox?** Bukan. Ini guard berbasis teks perintah. Untuk model tak tepercaya, jalankan di container/VM.

<a id="id-kontribusi"></a>

### Berkontribusi

Ikuti [`AGENTS.md`](AGENTS.md) (aturan import, larangan di `core`/`llm`, aturan memori, keselamatan test) dan [`docs/PLAN.md`](docs/PLAN.md) sebagai sumber kebenaran. Sebelum mengirim perubahan: `bun test` dan `bun run typecheck` harus bersih, dan test baru tidak boleh menyentuh home sungguhan (`KARSA_HOME`/`INGATAN_HOME` temp). Filosofi proyek adalah **ATM (Amati, Tiru, Modifikasi)**: tiru pola yang terbukti dari harness lain, jangan menyalin kode tanpa menjaga catatan hak ciptanya di `NOTICE`.

<a id="id-lisensi"></a>

### Lisensi & apresiasi

Apache-2.0 — lihat [LICENSE](LICENSE) dan [NOTICE](NOTICE). Keputusan desain dan sumber ATM-nya dicatat di tabel keputusan [`docs/PLAN.md`](docs/PLAN.md) (antara lain: pola loop dari pi-mono, izin dari opencode/ACP, deny keras dari nanobot/picoclaw, prompt dari FreeHand, log JSONL dari deepseek-harness, review dari hermes, memori bawaan `ingatan`). Kita meniru pola, bukan menyalin rupa.

---

<a id="english"></a>

## 🇬🇧 English

<a id="en-overview"></a>

### Overview

Karsa gives the model hands (`read`, `write`, `edit`, `bash`, `grep`, `glob`, `ls`, `todo`), brakes (allow / ask / deny permissions with a hard deny list and a static shell scan), and a notebook (cross-session memory through a replaceable provider — `ingatan` by default). Every session is an event-sourced JSONL log that can be replayed, resumed, branched, and exported as a trajectory. On top of that sit skills, a background review that saves what is worth keeping, session modes, a one-level sub-agent, and four front ends: the terminal CLI, ACP for editors/UIs, a web UI, and a Telegram bot. For people who do not use a terminal there is also [Karsa Desktop](#en-desktop), a Mac app on top of the Web UI's API.

Status: **v0.5-dev, experimental.** No npm package has been published; versions follow the milestones in [`docs/PLAN.md`](docs/PLAN.md) and [`CHANGELOG.md`](CHANGELOG.md).

<a id="en-features"></a>

### Key features

- Interactive `karsa chat`, and `karsa run` for scripts and CI: prompt from stdin, `--resume`, cost and step limits per run, one JSON result line, and clear exit codes.
- Spending under control: caps per session, per day and per month across every front end, and `karsa stats` for usage per day, model and surface.
- After each turn, chat shows a summary of the files that changed; `/diff` shows the changes, `/undo` takes them back, and `/handoff` continues in a new session from a short brief.
- Core tools — `read`, `write`, `edit`, `bash`, `grep`, `glob`, `ls` — plus `todo` (a session checklist) and a built-in `subagent` tool for delegating one bounded task. Search runs in-process (skipping `.git`/`node_modules`/ignored files) with no ripgrep/fd dependency. `edit` and `write` refuse a file that was not read or has changed since it was; `write` also refuses a file only read in part (through `offset`/`limit`, or with a line that was cut) — read the rest, or use `edit`.
- `grep` with `regex: true` matches in a separate process, so a runaway pattern (e.g. `(a+)+$`) cannot freeze the session: Ctrl+C stops it, and after 10 seconds of matching the partial result comes back with a note.
- Two model paths: any OpenAI-compatible Chat Completions server, and Anthropic (hand-written HTTP client and SSE parser).
- An explicit permission order: hard deny → deny rules → allow rules/`--allow`/`--allow-all` → saved “always” answers → session grants → built-in read-only allows → ask. Plus a static shell scan and secret-file protection (`.env`, `*.pem`, SSH keys, …). `karsa perm test "<command>"` explains the decision for one command without running it.
- Pluggable memory via `MemoryProvider`: `ingatan` (default), any MCP stdio server (`provider = "mcp"`), or `none`. `config.toml` stores only the environment variable **name**; API keys come from your shell env or an optional `~/.karsa/.env` file (`0600` on POSIX) written during `karsa setup`.
- JSONL session log with replay/resume/branch (`karsa sessions`, `--search`, `--branch --at <seq>`), structured LLM context compaction with local deterministic fallback (`[compaction] llm = false` for deterministic-only), and ShareGPT/`messages` trajectory export with secret redaction by default. The log is fsynced at the points that matter (prompts, turn ends, compactions, close), repaired after a torn crash tail, and open in one process at a time.
- Loop guard & reflect-loop: consecutively identical calls are flagged in their own tool result (from the 3rd, more firmly from the 8th) without blocking; the model gets an ephemeral per-turn status line; and `[verify] command` (in trusted folders) automatically runs lint/typecheck checks after the last `write`/`edit` of a batch.
- Model & workspace resilience: `[[llm.fallback]]` provider/model chain with cooldown, `models.dev` pricing & context-window cache (`cache/models-dev.json`) layered above built-in tables, multi-edit & unique indent fuzzy fallback in `edit`, per-prompt shadow-git checkpoints in `chat` (`/undo`), and automatic skill snapshots before curator runs (`karsa skills snapshots` / `undo`).
- Token diet: tool schemas go out minified (per-field descriptions stripped — ~30% fewer schema tokens on every model call), `grep`/`glob`/`ls` output is capped, repetitive `bash` output is condensed (`[bash] condense`; the full text is still saved), old tool output is not re-sent in full, and `karsa doctor` reports the estimated per-call schema tokens.
- Trusted folders: project `AGENTS.md` (or `CLAUDE.md`), `.agents/rules`, `.agents/skills`, `.agents/commands`, and `.agents/mcp.toml` load only from folders you trust (`karsa trust [folder]`, revoke with `--revoke`; or `KARSA_TRUST_PROJECT=1` per run). On an interactive TTY, `karsa chat` presents a **Folder access** prompt (`Trust and continue`, `Continue without trusting`, or `Exit`); in non-TTY runs other folders are skipped with one warning — opening a cloned repo no longer injects instructions. Trust applies to the git root; a `$HOME` kept in git does not stand for the folders under it, so a subfolder without its own `.git` (say an archive in `~/Downloads`) is trusted, or not, on its own.
- Skills (`SKILL.md`) loaded on demand via `skill_view`, managed via `skill_manage` (create/patch/write_file/delete/import URL), with `platforms:`/`tools:` conditions and a periodic curator. Skill changes from a background review wait for your approval (`karsa skills pending`).
- Single-flight background review (memory + skills, separately configurable model via `[review]`) running periodically and once on `chat` exit.
- `minimal` / `standard` / `parallel` modes, opt-in parallel tool execution, optional thinking display, and images in prompts and MCP tool results.
- `karsa acp`: Karsa as an Agent Client Protocol v1 agent (JSON-RPC, one message per line on stdout) for editors/UIs such as Zed and troupe — including client fs/terminal delegation, `set_mode`/`set_model`/`set_config_option`, and client-provided MCP servers (stdio, HTTP, SSE).
- Your own MCP servers through `karsa mcp add` (stdio, HTTP, SSE), used by every front end.
- `karsa serve`: single-page web UI (session list, SSE-streamed chat, two-way permissions and `ask_user`; the API always needs a token). `karsa telegram`: long-polling bot with chat/sender allowlists.

<a id="en-architecture"></a>

### Architecture

```mermaid
flowchart LR
    U[User] --> CLI[karsa cli<br/>chat · run · acp · serve · telegram]
    CLI --> CORE[core<br/>agent loop · events · replay · compaction]
    CORE --> LLM[llm<br/>openai-compat · anthropic]
    LLM --> P((Model provider))
    CORE --> TOOLS[tools<br/>read · write · edit · bash · grep · glob · ls · todo]
    CORE --> GATE[permissions<br/>gate · shell scan · store]
    CLI --> MEM[memory<br/>MemoryProvider]
    MEM --> ING[(ingatan<br/>via MCP + CLI)]
    MEM --> MCPMEM[(Generic MCP memory server)]
    CLI --> SK[skills]
    CLI --> REV[review<br/>background review + curator]
    CLI --> ACPMCP[mcp<br/>your MCP servers & the ACP client's]
    CORE --> LOG[(Session JSONL log)]
```

Import rules are enforced by `test/architecture.test.ts`: `shared` is the leaf layer every module may use; `core` imports only `core`, `shared` and `llm/types`; `llm`/`config` import only `shared`; `tools`/`permissions`/`memory`/`prompt`/`skills`/`mcp` may import `core`+`config` but never each other; `acp` is as clean as `core`; only `cli` wires everything together and touches the terminal. Ingatan-specific code and the word `ingatan` may appear only in `src/memory/ingatan/` and `src/memory/index.ts`.

#### Project structure

```
src/
  core/         types, events, agent, loop, session-log, hooks, usage,
                replay, compaction, trajectory
  llm/          types, anthropic, openai-compat, sse, pricing, retry
  tools/        read, write, edit, bash, shell resolver, truncate
  permissions/  rules, policy, store, gate, shell scan
  memory/       MemoryProvider (registry), none, generic mcp-provider,
                ingatan/ (MCP client, CLI runner, brief, episode)
  config/       paths, load
  prompt/       static system prompt, <environment>, <project_instructions>
  skills/       frontmatter, discover, index-provider, skill-view, skill-manage
  review/       nudge, digest, prompts, single-flight reviewer
  acp/          jsonrpc, params, content, updates, permission, replay, server
  mcp/          generic MCP client (stdio / http / sse)
  shared/       atomic writes, process-tree kill, terminal text, HTTP bodies
  cli/          main, cli (command router), deps
    commands/   setup, doctor, run, stats, sessions, skills, mcp, perm, trust, ...
    frontends/  chat/, acp/, web/, telegram/ (never import each other)
    session/    SessionHost and session wiring, config, sub-agents, review, notifications
    store/      sessions, checkpoints, spend ledger, model cache, .env
    ui/         composer, pickers, render, markdown, clipboard
blood/          WASM kernels (karsa_search, karsa_compute, karsa_perms) and the Mac app (karsa_desktop)
test/           unit + integration + e2e (real CLI as a subprocess)
docs/PLAN.md    source of truth for the plan & status
scripts/smoke-llm.ts   manual smoke test against a real provider
scripts/build-engine.sh, build-desktop.sh   the engine as one executable; Karsa.app and the DMG
scripts/build-kernels.sh   builds the WASM kernels; `--check` compares the committed ones with their source
```

<a id="en-tech-stack"></a>

### Tech stack

| Layer | Technology |
|---|---|
| Language | TypeScript |
| Runtime & bundler | Bun (`bun run`, `bun test`, `bun link`) |
| Tool schemas | TypeBox (`@sinclair/typebox`) |
| MCP client | `@modelcontextprotocol/client` 2.5.0 (official) |
| TOML config | `smol-toml` |
| UI protocol | Agent Client Protocol v1 (JSON-RPC 2.0, newline-delimited) |
| Default memory | `ingatan` (Python/`uv`, via MCP stdio + CLI) — optional |
| Shell (Windows) | Git Bash |

<a id="en-requirements"></a>

### Requirements

- [Bun](https://bun.sh) 1.4.5 or later.
- On Windows: [Git for Windows](https://git-scm.com/download/win) (Karsa runs commands through Git Bash).
- Git, for `/undo`, `/checkpoints`, and `karsa update`.
- One API key in an environment variable (or none for a local server).
- Only for the default memory provider: [`uv`](https://docs.astral.sh/uv/) and `ingatan` (`uv tool install ingatan`). Not needed with `provider = "none"`.

This version is tested on **Linux** (full suite and a real terminal); earlier versions were tested on Windows 11 + Git Bash. Windows for this version, macOS, real ACP clients (Zed/troupe), and parts of the real-provider paths are **not yet** verified — see Roadmap and [`docs/PLAN.md`](docs/PLAN.md).

<a id="en-installation"></a>

### Installation

> **Warning for Windows and macOS:** do not run `karsa` in a folder you do not trust. The fix that keeps Bun from loading the working folder's `bunfig.toml` (which can run code) and `.env` has been verified on Linux only.

From source (no published npm package yet):

```powershell
git clone https://github.com/araaking/karsa-harness.git
cd karsa-harness
```

Easiest way (installs dependencies, ensures `karsa` is on `PATH`, then runs setup):

```powershell
# Windows (PowerShell)
.\scripts\install.ps1
```

```bash
# Linux / macOS
sh scripts/install.sh
```

*(Pass `-NoSetup` / `--no-setup` to install without running `karsa setup`; the older `-Setup` / `--setup` flags are still accepted.)*

The installer scripts embed the absolute path to `bun` inside the `karsa` shim:
- **Windows:** writes `karsa.cmd` plus a POSIX `karsa` shim for Git Bash in `%USERPROFILE%\.bun\bin`, replaces a broken Bun-generated `karsa.exe`+`karsa.bunx` pair (the `bun is not installed in %PATH%` error), and adds `%USERPROFILE%\.bun\bin` to your User `PATH`.
- **Linux / macOS:** keeps the link made by `bun link`; writes a `~/.bun/bin/karsa` shim when `karsa` is not yet on `PATH`, when `env` has no `-S` (BusyBox, for instance), or when an older Karsa shim is there (it is rewritten). Prints an `export PATH=...` hint if `~/.bun/bin` is not in your shell's `PATH`.

Every launcher starts Bun with `--no-env-file --config=...`, so the `bunfig.toml` and `.env` of the folder you run `karsa` in are **not** read. `karsa` warns on stderr when it was started without those flags (a shim from an older version, for instance): run the installer script again.

Or manually:

```powershell
bun install
bun run src/cli/main.ts <command>   # from the repo folder only: `bun run` does not pass the flags above
bun link                            # Linux/macOS; on Windows use install.ps1
karsa <command>
```

To update a cloned install: `karsa update` (`--check` only looks). It refuses when there are uncommitted edits or when the clone is not on `main`, only fast-forwards, then installs the dependencies and rewrites the `karsa` launcher. If the launcher cannot be rewritten, the update still succeeds and prints the command to run by hand.

If you see `warning: karsa was started without --no-env-file and --config`, your launcher is from an older version. Run the command the warning prints (`sh scripts/install.sh --shim-only`, on Windows `scripts\install.ps1 -ShimOnly`), or `karsa update` once more. Both only touch a launcher of this clone.

Examples below use `karsa`.

<a id="en-desktop"></a>

### Karsa Desktop (Mac app)

Karsa without a terminal: connect a model, pick a folder, give a task, answer permission questions. The interface is written in Blood ([`blood/karsa_desktop`](blood/karsa_desktop)). The engine is the same Karsa as the CLI, compiled into one executable inside `Karsa.app` (`karsa serve` on `127.0.0.1` with a random token per launch), so the config, keys and sessions in `~/.karsa` are shared. The app's own text is Indonesian; engine and model text is shown as it is. **There is no release download yet** — you build the DMG yourself. Plans (in Indonesian): [`docs/desktop/PRD.md`](docs/desktop/PRD.md) and [`docs/desktop/PLAN.md`](docs/desktop/PLAN.md).

- A setup screen on first launch: Anthropic, OpenRouter, OpenAI, DeepSeek, Vercel AI Gateway, Ollama, LM Studio, or another server. A new config written by the app uses memory `none`; an existing config keeps its memory.
- Sessions are grouped by folder and show which are working or waiting for an answer. ⌘N new session, ⌘K search, ⌘B sidebar, ⌘, settings.
- Streaming markdown answers, one line per tool call, diffs for file changes, "Salin" (copy) buttons.
- Permission and `ask_user` questions take the place of the write box (numbers, Enter, Esc). Model, effort and permission mode are changed from the write box.
- A message sent while Karsa works steers the task; Esc or the stop button ends it. Quitting with a task running asks first, and when the engine dies the app offers to start it again.
- To start the engine the app runs your login shell once, so that your `PATH` and environment variables come along.

#### Requirements

- To use it: macOS 15 or later, Apple Silicon, and one API key or a local server (Ollama, LM Studio). Bun is not needed.
- To build it: Bun 1.5.0 (the version in `.bun-version`; `KARSA_ANY_BUN=1` allows another), Xcode Command Line Tools (`xcode-select --install`), and Blood **0.0.27** (pinned). For Blood, download [`tools/install/install.sh` from tag `v0.0.27`](https://github.com/anomalyco/blood/blob/v0.0.27/tools/install/install.sh), read it, and run it with `--version 0.0.27`.

#### Building the DMG

```bash
bun install
sh scripts/build-desktop.sh    # BLOOD=<path> if blood is not in ~/.blood/bin or on PATH
```

It produces `dist/Karsa.app` and `dist/Karsa-0.1.0.dmg`, signed ad hoc and **not notarized**.

#### Installing

1. Open the DMG, drag Karsa to Applications, and open Karsa.
2. macOS blocks a DMG that arrived by download, chat or AirDrop. Close the dialog, open **System Settings → Privacy & Security**, scroll to Security, click **Open Anyway**, and confirm.

Do this only for a DMG you built yourself or got from someone you trust.

#### Known limits

- A folder chosen in the app is **not** trusted by that: the project's `AGENTS.md`, rules, skills, commands and MCP servers are ignored until you run `karsa trust <folder>` in a terminal.
- The permission mode, plan mode and effort you chose for a session are not saved: after the app is closed the session is back on the config's defaults, which can be **looser** than your choice.
- The local API token reaches the engine through the environment, so another process of the same user (including a model command you allowed) can read it, for example with `ps eww`.
- Switching between OpenAI-compatible providers (Ollama included) keeps `[[llm.fallback]]`, so a cloud fallback can still receive the conversation; the save screen says so. All "Lainnya" (other) servers share one key variable (`KARSA_CUSTOM_API_KEY`). Saving the settings rewrites `config.toml` (comments are lost).
- A very large diff (over 20,000 lines, or too much text) is cut, and the card shows that it was.
- Answer text cannot be selected with the mouse; use "Salin".
- At most 8 sessions are live at once. A session open in `karsa chat` can be read, but not continued until it is closed there.
- One window, dark theme, Indonesian. Not there: image attachments, screens for MCP, skills, undo/checkpoints and schedules, a full settings screen (only the way back to setup), auto-update, Intel Macs, Windows, Linux.

#### Not verified

- Tried on one Apple Silicon Mac only (macOS 27). Not yet: macOS 15, another Mac or account without Bun and Blood, a Mac without Command Line Tools, installing from a downloaded DMG ("Open Anyway" included), and opening from Finder.
- Not yet used thoroughly with a real keyboard, mouse or input method; VoiceOver, window resizing, the macOS folder dialog and the macOS permission prompts for Documents, Desktop or Downloads are untried.
- Not run against a real provider or model; every test uses a stand-in model.
- No usability test with people new to Karsa.
- The PRD §4 acceptance numbers (memory, CPU, start time, size) are not given here; see the [Karsa Desktop status in `docs/PLAN.md`](docs/PLAN.md#karsa-desktop).

<a id="en-configuration"></a>

### Configuration

Config file: `config.toml` in the Karsa home folder (`~/.karsa`, or `$KARSA_HOME`). Unknown keys are an error, so a typo is caught early. `config.toml` **never** stores key values — only the variable name. During interactive `karsa setup`, an unset key can be pasted directly (masked as `•`) and saved separately in `~/.karsa/.env` (`0600` on POSIX); any non-empty shell env var still takes precedence.

A project's `.env` is **not** read: API keys come from your shell or from `<home>/.env`. If you kept a key in a project `.env`, move it to one of those.

OpenAI-compatible server:

```toml
[llm]
provider = "openai-compat"
model = "<model-id>"
base_url = "https://openrouter.ai/api/v1"
api_key_env = "OPENROUTER_API_KEY"
```

Vercel AI Gateway (including Token Pass — available as the **`vercel`** preset in `karsa setup`):

```toml
[llm]
provider = "openai-compat"
model = "zai/glm-5.3"
base_url = "https://ai-gateway.vercel.sh/v1"
api_key_env = "AI_GATEWAY_API_KEY"
```

*(Optional: add `[pricing."<model>"]` with `input`, `cache_read`, and `output` if the model is not in the built-in table or `models.dev` registry. For Token Pass-scoped keys, `429` is classified as `rate_limit` and can fail over to `[[llm.fallback]]`, while `403` is classified as fatal `auth` and stops immediately.)*

Local server with no key — leave the variable name empty; no `authorization` header is sent:

```toml
[llm]
provider = "openai-compat"
model = "<model-id>"
base_url = "http://localhost:11434/v1"
api_key_env = ""
```

Anthropic (`base_url` optional, `api_key_env` required):

```toml
[llm]
provider = "anthropic"
model = "<model-id>"
api_key_env = "ANTHROPIC_API_KEY"
```

Memory off / generic MCP:

```toml
[memory]
provider = "none"   # or "ingatan" (default), or "mcp"
```

#### Configuration reference

| Key | Default | Meaning |
|---|---|---|
| `[llm] provider` | required | `"openai-compat"` or `"anthropic"` |
| `[llm] model` | required | Model ID |
| `[llm] base_url` | required for openai-compat | API base URL (must include the version path) |
| `[llm] api_key_env` | `""` (required for anthropic) | **Name** of the env var holding the key; empty = no key |
| `[llm] context_window` | built-in table (known Anthropic models) | Tokens; enables the ~85% window guard |
| `[llm] max_tokens` | unset | Output limit per model call |
| `[llm] max_tokens_param` | `"max_tokens"` | `"max_tokens"` or `"max_completion_tokens"` |
| `[llm] effort` | unset | `low`…`max`: as is for Anthropic; sent as `reasoning_effort` to openai-compat (`xhigh`/`max` as `high`). Change it with `/effort` |
| `[llm] auto_cache` | `true` | Anthropic only: automatic prompt caching |
| `[llm] eager_input_streaming` | `true` | Anthropic only: stream large tool inputs |
| `[llm] anthropic_version` | `"2026-10-21"` | `anthropic-version` header value |
| `[llm] connect_timeout_s` / `idle_timeout_s` | `180` / `300` | First-response / inter-chunk timeouts; `0` = off |
| `[[llm.fallback]]` | — | Fallback chain (`provider`, `model`, `base_url?`, `api_key_env?`); 60s cooldown |
| `[verify] command` / `timeout_s` | unset / `120` | Reflect-loop after `write`/`edit` in trusted folders |
| `[limits] max_turns` | `50` | Model calls per user prompt |
| `[limits] max_cost_usd` | unset | Stop when the session cost reaches this (> 0); sub-agents share the budget |
| `[limits] max_cost_usd_per_day` / `max_cost_usd_per_month` | unset | Spending caps over all sessions per day / month (local time), reviews and sub-agents included; counted when a prompt ends |
| `[limits] loop_guard` | `"advisory"` | `"strict"` stops a loop that makes no progress instead of only warning |
| `[limits] parallel_tools` | `false` | Run one turn's approved calls concurrently (asks stay sequential) |
| `[limits] tool_concurrency` / `max_parallel` | `"safe"` / `8` | `"safe"`: read-only tools run together, any other tool is a barrier; `"serial"`: one at a time; `"all"` is what `parallel_tools = true` does |
| `[limits] length_continuations` | `0` | Continue a text answer cut off by the output limit, at most this often per prompt |
| `[limits] repetition_guard` | `"off"` | `"abort"` stops model output that repeats an exact block of lines |
| `[limits] max_wall_s` / `max_total_tokens` / `wrap_up_at` | unset / unset / `0.8` | Time and token budget per prompt; at `wrap_up_at` the model is asked to sum up |
| `[stop_gate] todos` / `verify` / `max_nudges` | `false` / `"off"` / `2` | Ask for one more turn when todos are open, or (`verify = "failed"`) the last verify run failed |
| `[[verify.rules]] glob` / `command` / `kind` / `timeout_s` | — | A check (`"check"`) or formatter (`"format"`) per glob; `command` is an array run without a shell, `{file}` is the path |
| `[search] backend` | `"builtin"` | `"auto"` makes `grep` use ripgrep when it is installed |
| `[sessions] history_tool` | `false` | `true` gives the model the `history` tool (search this project's earlier sessions) |
| `[security] redact` | `"values"` | Mask key values: `"values"`, `"values+patterns"` (known key shapes too) or `"off"`; see “Secret redaction” |
| `[security] injection_scan` | `"off"` | `"warn"` adds a warning when untrusted content looks like a prompt injection |
| `[debug] trace` | `false` | Write request traces to `<home>/traces/` (also `KARSA_TRACE=1`) |
| `[bash] shell` | auto (Git Bash on Windows) | Shell path, or a bare name (`zsh`) looked up on PATH. The permission check reads commands as bash: with `zsh`/`fish` a command with `(` asks, with any other shell (`pwsh`, `nu`) built-in allows and “always” answers do not apply |
| `[bash] timeout_s` / `max_timeout_s` | `120` / `600` | Default / maximum per-command timeout (every `*_timeout_s` is at most `86400`) |
| `[bash] env_passthrough` | `[]` | Env vars kept even though they look secret (filtered: names containing KEY, SECRET, TOKEN, PASSWORD, PASSWD, CREDENTIAL, COOKIE, DATABASE_URL, PRIVATE, or the word AUTH) |
| `[bash] condense` | `true` | Condense repetitive output (equal lines, progress bars) before it goes to the model |
| `[instructions] files` / `max_chars` | `["AGENTS.md", "CLAUDE.md"]` / `40000` | Project instruction file names in order of preference / size budget |
| `[instructions] user` / `nested` | `true` / `false` | Load your own `<home>/AGENTS.md` / attach a subfolder's `AGENTS.md` when a file below it is touched (see Project instructions and rules) |
| `[memory] provider` | `"ingatan"` | `"ingatan"`, `"mcp"`, or `"none"` |
| `[memory.ingatan] command` / `env` | `"ingatan"` / — | Ingatan executable & extra env |
| `[memory.ingatan] auto_recall` / `recall_budget_tokens` / `directive_capture` | `true` / `1200` / `true` | Add relevant memories to each prompt / their token budget / save "remember: …" from your prompt |
| `[memory.mcp] command`/`args`/`env` | command required | Generic MCP memory server |
| `[memory.mcp] context_tool` / `tool_prefix` | — / `"memory"` | Session context tool / tool-name prefix (`<prefix>__<tool>`) |
| `[memory.mcp] cwd` | by trust | `"project"` or `"home"`, like `[mcp.servers.<name>] cwd` |
| `[[permissions.rules]]` | — | `action`, `resource` (`*` wildcards), `effect`: `allow`/`deny`/`ask` |
| `[permissions] default_mode` | `"ask"` | `strict`, `ask`, `auto-edit`, or `auto` (the same as `/perm`) |
| `[permissions] diff_preview` / `diff_preview_lines` | `true` / `200` | Diff in the `edit`/`write`/`apply_patch` permission question / its line budget (minimum 10) |
| `[edit] anchors` / `patch_models` | `false` / `[]` | Anchored `line#hash` edits / models that get `apply_patch` (`"*"` = all) |
| `[mcp] enabled` | `true` | `false` turns every configured MCP server off |
| `[mcp] deferred` / `deferred_threshold` | `"off"` / `20` | `"auto"` = with that many MCP tools or more, the model gets `tool_search` + `mcp_call` instead |
| `[mcp.servers.<name>] command`/`args`/`env` | — | Stdio server; an env value `env:NAME` is read from the environment variable `NAME` |
| `[mcp.servers.<name>] url`/`transport`/`headers` | — / `"http"` / — | Remote server (`http` or `sse`); header values may be `env:NAME` too |
| `[mcp.servers.<name>] enabled` / `timeout_s` | `true` / `60` | On/off per server / limit for one request |
| `[mcp.servers.<name>] shared` | `false` | `true` = all sessions of `karsa serve` (Karsa Desktop included) that would start this server the same way (command, env, start folder) use one process, which ends 60 seconds after the last of them. Only for servers that keep nothing per connection: browser tabs, transactions or a login inside the server are shared too. With `cwd = "home"` one process serves every folder. No effect in `chat`, `run`, `acp` and `telegram` |
| `[mcp.servers.<name>] cwd` | by trust | Where a stdio server starts: `"project"` (the working folder) or `"home"` (`<home>/mcp-cwd`, an empty folder). Without it: the working folder when trusted, else `<home>/mcp-cwd` |
| `[sessions] durability` | `"turn"` | When the session log is fsynced: `"turn"` (prompts, turn ends, compactions, close), `"entry"` (every entry), `"close"` (only on close) |
| `[checkpoints] surfaces` / `max_untracked_mb` | `["chat"]` / `2` | Front ends that take checkpoints (`/undo`, `/rewind`) / largest untracked file stored (MB, `0` = no limit) |
| `[pricing."<model-id>"]` | small built-in table | `input`, `output` (USD per million tokens, required), `cache_read`, `cache_write` |
| `[skills] enabled` | `true` | `false` removes the index and skill tools |
| `[review] enabled` | `true` | Background review & curator |
| `[review] memory_interval` / `skill_interval` | `10` / `10` | Trigger intervals; `0` disables per kind |
| `[review] max_iterations` | `8` | Max model calls per review |
| `[review] on_exit` / `exit_timeout_s` | `true` / `60` | Final review on chat exit |
| `[review] model` (+provider/base_url/…) | unset | Separate review model. A `base_url` other than the main one needs its own `api_key_env` (`""` = no key) |
| `[review] curator_interval` | `5` | Every Nth skill review becomes a curator run; `0` = off |
| `[review] auto_accept_skills` | `false` | `true` uses review-written skills at once, without `karsa skills accept` |
| `[review] memory_flush` | `false` | Save what matters to memory before a compaction drops messages (see Memory) |
| `[compaction] enabled` / `threshold_fraction` / `keep_recent` / `llm` | `true` / `0.85` / `20` / `true` | Structured LLM compaction (deterministic fallback) |
| `[compaction] keep_recent_tokens` / `model` / `prune` | unset / main model / `true` | Kept tail in tokens (wins over `keep_recent`) / summarizer model / do not re-send old tool output in full |
| `[compaction]`, `[review]`, `[subagent]` `fallback` | `"inherit"` | `"none"` keeps that role off the `[[llm.fallback]]` chain |
| `[mode] default` | `"standard"` | `minimal`, `standard`, `parallel`, or the name of a `[modes.<name>]` |
| `[ui] show_thinking` | `false` | Show model thinking |
| `[notify] bell` / `command` / `min_seconds` | `false` / — / `20` | Tell you when a long prompt ends or a question waits (`chat`, `run`): terminal bell and/or a shell command, which gets `KARSA_NOTIFY_EVENT`, `KARSA_NOTIFY_MESSAGE` and `KARSA_NOTIFY_CWD` |
| `[subagent] enabled` / `model` / `max_turns` | `true` / main model / `10` | Sub-agent delegation |
| `[subagent] deny_tools` / `max_result_chars` | `[]` / `24000` | More tools denied to children; size cap of a child's result (`0` = none) |
| `[subagent] persist` / `max_resumes` | `true` / `3` | Keep child transcripts and offer `resume`; how often one may be resumed |
| `[subagent] batch` / `background` | `false` / `false` | Offer `tasks` (several children at once) / `background: true` and `subagent_status` |
| `[subagent] max_running` / `max_queued` / `max_wakes` | `3` / `8` / `5` | Limits of batch and background children |
| `[subagent] stall_idle_s` / `stall_tool_s` / `timeout_s` | `450` / `1200` / `0` | Child watchdog (seconds; `0` = off) |
| `[subagent] worktree` | `false` | Experimental: offer `isolation: "worktree"` |
| `[subagent] btw` | `false` | Experimental: register the `/btw` command |
| `[models] fast` / `strong` | unset | Models for `fast` / `strong` in agent profiles and `[modes.<name>]` |
| `[modes.<name>] groups` / `edit_globs` / `model` / `prompt` / `max_turns` | unset | Custom modes (see [Modes & sub-agents](#en-modes)) |
| `[telegram] token_env` / `allowed_chat_ids` / `allowed_user_ids` / `cwd` | `"TELEGRAM_BOT_TOKEN"` / `[]` / `[]` / cwd | Telegram bot settings |
| `[telegram] pairing` / `accept_media` / `max_file_mb` | `false` / `false` / `20` | Pairing of new chats / accept photos and documents / their size limit (at most 20). See [Telegram pairing and media](#en-telegram) |
| `[web] enabled` / `max_chars` | `false` / `20000` | The `web_fetch` tool / text limit per page or search result (min. 500). See [Web access](#en-web) |
| `[web] search` / `search_url` / `api_key_env` | `"off"` / — / — | `"searxng"` or `"brave"` adds `web_search` / the SearXNG address / the **name** of the env var holding the Brave key |

#### Background bash jobs, hooks, sandbox and emergency stop

**Background jobs** (off by default):

```toml
[bash]
background = true          # adds the `background` parameter to the bash tool
promote_on_timeout = true  # a command that exceeds timeout_s goes on as a job instead of being killed
max_jobs = 4               # jobs running at once
ring_kb = 256              # last output kept per job (KB)
```

The `job` tool (`status`/`output`/`wait`/`kill`/`list`) only touches jobs this session started, so it asks no permission; in plan mode `kill` is denied. Starting a job needs the same permission as bash, and a job runs under the same sandbox. A promoted command keeps writing to its full-output file. Stopping a job or closing the session ends its whole process tree, leftovers of `cmd &` included. Limits: not tested on Windows, and sub-agents have no `job` tool.

**User hooks** are read from `config.toml` in the Karsa home only, never from a project:

```toml
[[hooks]]
event = "pre_tool"         # pre_tool | post_tool | stop | session_start
match = "bash"             # tool name pattern (optional)
command = ["/home/me/bin/check.sh"]
timeout_s = 60             # max 300; on timeout the hook's whole process group is killed
fail_closed = false        # true = a failing hook blocks too
rewake = false             # `stop` only: ask the model to go on
```

A hook answers with its exit code: `0` has no objection (it never grants a permission), `2` denies (`pre_tool`) or reports a problem (`post_tool`), anything else means the hook **failed** and blocks only with `fail_closed = true`. A `stop` hook is a check: any non-zero exit triggers `rewake`, limited by `[stop_gate] max_nudges`. The complete JSON payload is on stdin; `KARSA_HOOK_PAYLOAD` is capped at 8192 characters and, when cut, holds `"truncated": true` (with `KARSA_HOOK_PAYLOAD_TRUNCATED=1`). Secret variables are filtered out. `post_tool` and `stop` apply to the main agent only.

**OS sandbox** (optional, off by default):

```toml
[sandbox]
mode = "off"               # off | auto | require
network = false            # true = sandboxed commands may use the network
extra_writable = []        # more folders that may be written
```

Uses bubblewrap (Linux) or `sandbox-exec` (macOS): read-only root, writable working folder; the logins of common programs in the home folder (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.netrc`, `~/.npmrc`, `~/.git-credentials`, `~/.config/gh`, `~/.config/gcloud`, `~/.docker/config.json`, those of other agents, and the like), the Karsa home and the memory home (`INGATAN_HOME` from `[memory.ingatan] env` or the environment, and `~/.ingatan`) hidden, so `gh`, `kubectl` or `npm` with a private registry have no login in there. On Linux `/run/user/<uid>` (session bus, keyring, ssh-agent) is hidden too; system sockets such as `/run/docker.sock` are not. `auto` without a launcher, or with one that is installed but cannot run (e.g. blocked by AppArmor; tried once when a session opens), warns once and runs bash **unsandboxed**; `require` refuses bash. `karsa doctor` reports the state. Only the bash tool (foreground and background) is wrapped, not verify commands, hooks or MCP servers. The bwrap arguments are tested. Tests of the real isolation exist but are skipped where bubblewrap is not installed (the development machine included), so they have never run; Windows has no sandbox.

**Emergency stop:**

```
karsa estop                      # halt every tool call, in running sessions too
karsa estop --network            # block web, MCP and memory tools, and bash network use
karsa estop --tool write         # freeze one tool
karsa estop status
karsa estop resume               # only from your own terminal
```

A running session refuses the next call and kills its background commands; while everything is stopped, verify commands and hooks are not started. `--network` denies the web tools, every MCP tool call (resources and the memory server's tools included, since a server can use the network) and `skill_manage import_url`. bash, verify commands and hooks are cut off from the network where bubblewrap/`sandbox-exec` is installed (even with `[sandbox]` off). Elsewhere **bash is refused, verify commands and hooks are not started** (with a one-line notice), and a call guarded by a `pre_tool` hook is denied, until `karsa estop resume`. An ACP client's terminal is refused too, as it cannot be cut off. Not cut off: the MCP server processes themselves, automatic memory recall/capture, and `[notify] command`. The model cannot lift a stop: bash commands that try are denied whatever the rules say, and `resume` refuses without a TTY or under a shell Karsa started. Limit: without a sandbox, a program written for the purpose can still delete the state file (`estop.json`); only the sandbox truly closes that.

<a id="en-env-vars"></a>

### Environment variables

| Variable | Used for |
|---|---|
| Name in `[llm] api_key_env` | Model API key (e.g. `OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`) — only its name enters config |
| `KARSA_HOME` | Overrides the Karsa home folder (default `~/.karsa`); must be an absolute path |
| `INGATAN_AGENT` | Set by Karsa to `karsa` for ingatan child processes; Karsa never sets `INGATAN_BUSINESS` |
| Name in `[telegram] token_env` | Telegram bot token (default `TELEGRAM_BOT_TOKEN`) |
| `KARSA_WEB_TOKEN` | Web UI token when `--token` is not given (without either, a random one is made and printed in the URL). Safer than `--token`, which shows in the process list; at least 16 characters for a non-loopback address |
| `KARSA_TRUST_PROJECT` | `1` lets project instructions, rules, skills, commands and MCP servers, & `[verify]` run for the current folder |
| `KARSA_DEBUG_INPUT` | `1` makes `karsa chat` log the lifecycle of the terminal input to `<home>/logs/input-debug.log` (to report a dead keyboard; what you type is never logged) |
| `NO_COLOR` | Set to anything: output without colours |
| `KARSA_NO_CHECKPOINTS` | `1` disables shadow-git checkpoints & `/undo` everywhere |
| `KARSA_BASH_COMMAND` | Internal: command transport to Git Bash on Windows (removed before the command runs) |

The shell the model runs never receives your API key: variables whose name looks secret (`*KEY*`, `*SECRET*`, `*TOKEN*`, …) are stripped, and the `api_key_env` variable is always stripped whatever its name.

A variable referenced as `env:NAME` in the `env` or `headers` of an `[mcp]` server in your user config is hidden from the shell and from other MCP servers too (`env_passthrough` does not bring it back); only the server that asks for it receives it. So write a value that is not a secret literally. System variables such as `PATH` and `HOME` are not hidden.

**Secret redaction** (`[security] redact`, default `"values"`). The values of the configured key variables (`api_key_env` of the LLM, fallbacks, review and web search, the Telegram token, `env:` references in `[mcp]`) become `[REDACTED:<NAME>]`, their URL-encoded and JSON-escaped forms too: in tool results (success or error), live updates, text appended by verify, hooks or a nested `AGENTS.md`, the stop gate's message, the session log and the requests to the model. `"values+patterns"` also masks known key shapes (not the file text of `read`, so that `edit` still matches). `edit`, `write` and `apply_patch` refuse to write a `[REDACTED…]` placeholder the file did not already hold. Limits: values under 8 characters are ignored; a value that was transformed first (base64, cut up, spelled out) gets through; this is no substitute for a sandbox.

<a id="en-quick-start"></a>

### Quick start

```powershell
karsa setup     # pick a memory provider & provider preset, then a model from the provider's list
$env:MY_API_KEY = "..."   # PowerShell — match the name you gave setup
karsa doctor    # check Bun, config, key env, shell, memory
karsa chat
```

Interactive setup offers presets (Anthropic, OpenRouter, OpenAI, DeepSeek, local Ollama/LM Studio, or custom), fetches the provider's model list (`GET …/models`), and lets you pick by number. Non-interactive setup for scripts:

```powershell
karsa setup --yes --memory none --provider openai-compat --model <id> --base-url <url> --key-env MY_API_KEY
```

Running setup again changes only the answered keys (`[llm]` and `[memory]`); the rest of the config is kept, including `[[llm.fallback]]` while the provider stays the same. The previous file is saved as `config.toml.bak`. An invalid config is never overwritten unless you pass `--force`.

A key is never carried to another host: when the base URL changes, `--yes` requires `--key-env` and interactive setup asks for the variable name with no default (a preset's own URL still takes that preset's variable). Scripts that use `--yes --base-url` may need `--key-env` added. A key saved in `~/.karsa/.env` can be replaced by running setup again (Enter keeps it). Ctrl+C or Ctrl+D cancels setup without writing `config.toml`. An `http://` base URL on another machine gets a warning at setup and when a session starts, because the key and everything you send are unencrypted. `[review]` and `[[llm.fallback]]` entries with their own `api_key_env` and no `base_url` do not move either: setup writes the old base URL (and, for `[review]`, the old model) into them and says so. For a hand-edited config, a session warns when such a section's key goes to the `base_url` taken from `[llm]`.

<a id="en-usage"></a>

### Usage

#### Chat & run

```
karsa                                   # on a terminal: the same as karsa chat
karsa chat                              # interactive
karsa chat --resume last                # newest session (this folder first, then all projects)
karsa chat --resume <session-id>
karsa run -p "list the TODO comments in src"   # one prompt, unattended
git diff | karsa run -p -               # prompt from stdin (at most 1 MiB)
karsa run -p "..." --json               # JSON events, then one {"type":"result",…} line
karsa run -p "..." --allow "npm test"   # allow this command prefix
karsa run -p "go on" --resume last --max-cost 0.50 --max-turns 20
karsa stats --days 7                    # tokens and cost per day, model and surface
```

`karsa run` cannot ask, so anything that would ask is denied and the model is told. Denied calls are listed at the end with the flag that would allow them. Exit codes: `0` finished, `1` error, `2` usage error, `3` stopped at a limit (steps, cost, spend cap, output or context), `130` interrupted. The `--json` result line holds `sessionId`, `stopReason`, `exitCode`, `text`, `usage`, `costUsd` (`null` when the price is unknown), `modelCalls`, `durationMs`, `denied` and `error`.

`--resume last` (also `/resume last` and `sessions --branch last`) takes this folder's newest session. When this folder has none, it takes the newest one of any project, runs in that project's folder and says `resuming the session from <folder>` (`karsa run`: on stderr). A session folder without a log (say, only an image that was pasted and never sent) is passed over.

On an interactive TTY, `karsa chat` renders a pixel **K** logo header, a full-width resize-aware composer with live right-aligned `ctx % · $cost` metadata above the top rule, a split left/right footer (permission mode badges cycled with `Shift+Tab`, model/`cwd`), a highlighted `/` dropdown, and unified full-width pickers for permissions, `ask_user`, `/resume`, `/perm`, and the **Folder access** trust prompt. The header and composer appear at once; a message sent before memory and MCP are ready waits for them.

| Command in chat | Use |
|---|---|
| `/diff [all]` | File changes since the last prompt, or since the session started |
| `/undo [--preview] [force\|all]`, `/checkpoints` | Take back what the agent changed in the last prompt; list the checkpoints |
| `/rewind [n] [chat\|files\|both]`, `/rewind redo` | Go back to the start of prompt n (conversation, files, or both) |
| `/model`, `/mode [name]`, `/effort [level]` | Pick, search or star a model of any provider; switch mode or effort without restarting |
| `/compact [what to keep]` | Summarise the conversation now |
| `/context` | What fills the context window, by category |
| `/handoff [focus]` | A new session that starts from a brief of this one; the old one is untouched |
| `/queue <text>`, `/dequeue` | Queue a prompt for after this turn; empty the queue |
| `/memory [proposals\|maintain]`, `/<server>:<prompt>` | Memory proposals and upkeep; prompts of MCP servers |
| `/plan [on\|off]`, `/perm [mode]` | Plan mode (no changes); permission mode |
| `/new`, `/resume [id\|last]`, `/sessions` | New session, continue a session, list sessions |
| `/skills`, `/mcp`, `/paste`, `/help`, `/exit` | Skills, MCP servers, image from the clipboard, help, leave |

Alt+Enter or Ctrl+J starts a new line, and a pasted multi-line block stays one message. What you type while the model works steers that turn; what you did not send is back in the next composer. Repeating `/undo` goes one checkpoint further back; gitignored and secret files are not restored (details under [Undo and rewind](#en-undo)). Every `image:<path>` in a line (a Ctrl+V paste in the middle of a sentence too) is sent as an image, in order; one later in the line that names no file stays text, and the chat says so. Every file is named before it is sent (`Attaching image: <path>`). A file that is not really a png/jpg/gif/webp, a secret-looking file, one in `.git` or Karsa's data folder (clipboard pastes excepted), or one a `read` rule denies is never attached, and the message is not sent. Only `karsa chat` reads files named in the text: Web, Telegram and `karsa run` send the text as it is, and ACP attaches only the images the client sends. Ctrl+C while a `/…` command runs does not leave the chat: `/diff`, `/checkpoints`, `/sessions`, `/paste` and `/skills add <url>` are cancelled, and one that changes files, such as `/undo`, is waited for. Manage trusted folders with `karsa trust [folder] [--revoke]` or `--list`.

Slash commands while a turn runs: `/plan`, `/perm`, `/queue`, `/dequeue` and `/help` act at once (on the web only `/plan`; `/perm` without an argument lists the modes instead of opening the picker). Any other command is answered with a message and not sent to the model; only plain text steers the turn.

#### Loop guards, budgets, search and context

Every guard below is **off by default**; turn it on in the config.

- **Budgets.** `[limits] max_wall_s` and `max_total_tokens` apply per prompt (`karsa run --max-time <seconds>` for one run). The token budget counts **every** token of every call, prompt-cache reads and writes included; use `max_cost_usd` to limit money. Time spent waiting for you (permission questions, `ask_user`) does not count. A run stopped by a budget exits `3`.
- **Stop gate.** `[stop_gate] todos = true` or `verify = "failed"`: when the model says it is done while todos are open, or the last verify run failed (non-zero exit, or new diagnostics), it is asked for one more turn, at most `max_nudges` times. Skipped in plan mode, after you refused a call, while a message is queued, or when a limit is reached.
- **Verify per glob.** `[[verify.rules]]` run after `write`/`edit` in trusted folders. A `check` rule reports only diagnostics that are **new** compared with before the first edit (line numbers and durations are ignored; an identical message counts as new when there is one more of it). A `format` rule does not make the next `edit` stale.
- **`grep`.** Parameters `context` (0–5), `output` (`content`, `files`, `count`) and `multiline`; long lines are shown around the match. With `[search] backend = "auto"` ripgrep only matches the files the built-in walk picks, so secret files, `.karsa`, `.git`, `node_modules` and `.gitignore` are skipped as before. ripgrep's regex dialect differs slightly from JavaScript's (e.g. `\d` includes Unicode digits); a pattern it refuses is searched by the built-in engine.
- **`read`** cut off by the size limits lists the symbols in the part not shown (TS/JS, Python, Go, Rust; a partial heuristic). Ranged reads (`offset`/`limit`) do not.
- **`history`** (`[sessions] history_tool = true`): searches earlier sessions of this project only; results are redacted and framed as data.
- **Untrusted content.** MCP, web, sub-agent and `history` results are framed in `<karsa-untrusted-…>` as data, not instructions. A mitigation, not a guarantee.
- **Stream rules.** In `.agents/rules/*.md` (trusted folders), frontmatter `stream: <regex>`, `scope: args|text` (default `args`), `interrupt: true|false`. A rule fires at most once per prompt. `interrupt: true` cuts the output and injects the rule; otherwise it is a reminder before the next model call (after a final answer it comes with your next prompt of the same session; a one-shot `karsa run` has none). Limits: 32 rules, 200-character patterns, a 4096-character window; patterns that could freeze (a quantifier inside a repeated group, or more than 3 open-ended quantifiers) are refused with a warning.
- **`/context`** shows what fills the window. **Trace** (`[debug] trace` or `KARSA_TRACE=1`) records method, URL, headers (no keys), size, status and duration of each request in `<home>/traces/<session>.jsonl` (mode 0600, kept 7 days); conversation content is not recorded.

#### Permissions

> **This is a convenience guard, NOT a sandbox.** Karsa reads command text to decide; a harmless-looking command can still do harm. Do not run it where a mistake would be a disaster — use a container or VM for untrusted models.

Decision order (first match wins): **hard deny** (catastrophic commands such as `rm -rf /`, `mkfs`, fork bombs — always refused, even with `--allow-all`; download-and-run shapes like `curl … | sh` and redirects onto secret files are blocked by the shell scan too) → deny rules → allow rules & flags → saved “always” answers per project → session grants (in-memory) → built-in allows (reads inside the project, a small read-only command list, `skill_view`, non-destructive memory tools) → **ask**. Secret-looking files never ride on built-in allows. The `read`, `write`, `edit` and `apply_patch` tools ask for one in `auto` mode too, with `--allow-all`, and despite an “always” answer for the folder (in `karsa run` they are denied); only `--allow <tool>` or a config rule covers it. A command that names one, reaches one through a symlink, or prints file contents with git in a repository that tracks one, still asks despite a saved “always”, a session grant, `auto` mode or `--allow-all` (in `karsa run` it is denied); only `--allow` or a config rule covers it. The built-in read-only list is deliberately narrow: only options it knows, spelled out in full (abbreviations such as `grep --rec` or `tail --fol` ask), so `grep -r`, `rg` without explicit files, globs, `git show rev:.env` and `tail -f` still ask. Symlinks are followed: an argument that ends up outside the working folder or at a secret file asks, as the `read` tool does; the question offers only once or reject and names where the link goes. A path built by a variable or `$(…)`, and a command that walks a folder (`grep -R`, `tar -h`), cannot be followed. In a repository that tracks secret-looking files, `git diff`, `git log -p`, `git show` (and `git status -v`) ask, because they print file contents; a secret that is only left in git **history** is not detected, so `git log -p` in such a repository can still print it. Invisible and text-reordering characters (U+202E and friends) are shown as `\u{202E}` in permission questions.

A git command in a folder you have not trusted asks when that repository's config can run programs (hooks, `core.fsmonitor`, filters, aliases).

**Memory after text from outside.** Memory tools that save (e.g. `remember`) normally run without a question. Once text from outside is in the session (a web page, an MCP server's answer, or the output of `curl`, `wget` or `gh`), saving to memory asks first and shows the full text, because one page could otherwise plant instructions that every later session reads. In `karsa run` it is denied. Reading memory is unchanged, and your own choices hold: a “this session” or “always” answer, `--allow <tool>`, a config rule, and `auto` mode. The background review is not given web and MCP results. Limits: files of a clone, `git log` and summaries the model writes itself do not count, and the conversation captured at the end of a turn (an episode) is not held back.

**What “always” can save.** An “always” answer for bash saves a command prefix (`git push`, `npm test`, `make`), and never covers a command that can run another program: shells and wrappers (`bash`, `sudo`, `env`, also by path, as in `/bin/bash`), `awk`, `sed`, `ssh`, editors, `git config|rebase|submodule|bisect|…`, `docker run|exec`, `uv run`, `go run` and the like, and options such as `git fetch --upload-pack`, `tar --checkpoint-action` or `rg --pre`. An interpreter is saved with its script (`python3 t.py`, not `python3`). Older rules in `permissions.json` are judged the same way: they are not deleted, but their commands ask again (in `karsa run` they are denied, with the reason). If you do need one, use `--allow "git config"` or `[[permissions.rules]]`; neither is limited. Taking a rule out of `permissions.json` counts at once, also in a running session. This is a list of known shapes, not a sandbox: `make` or `npm test` still runs your project's own code.

Writes into any `.git` folder (and Karsa's data folder) always ask: no session grant, saved “always” answer, `auto` mode or `--allow-all` covers them, and `karsa run` denies them; only an explicit config allow rule or an `--allow` flag (`--allow write`, or a command prefix such as `--allow cp`) does. This covers bash too, when a command names (or reaches through a link or glob) such a folder and some part of it may change files, e.g. `echo x >> .git/config` or `cp f .git/hooks/pre-commit`; reading (`cat .git/HEAD`, `ls .git`, `git status`) is unaffected. A command that writes into `.git` without naming it (`git config`, `git remote add`, `git checkout`) is not included. Once a session has written into `.git/` or run `git config`, the built-in git allows are off for the rest of that session (repo config such as `core.fsmonitor` can run programs on `git status`). `skill_manage` `delete` and `import_url` are confirmed one call at a time too.

**Agent instructions and config always ask.** A write into any `.agents/` folder (MCP servers, skills, rules, commands), into `AGENTS.md` or `CLAUDE.md` in any folder (any letter case, through a symlink too), into an `[instructions] files` entry, or into a file the instruction file `@import`s offers only once or reject: no session grant, “always in this folder” rule, `auto`/`auto-edit` mode, `--allow-all` or `--allow` flag covers it, and `karsa run` denies it. Only a `[[permissions.rules]]` entry with `effect = "allow"` opens it. A bash command is treated the same when it names (or reaches through a link or glob) one of these and some part of it may change files; reading (`cat`, `grep`, `ls`, `find`, `git diff`, …) and `git add`/`git commit` are unaffected. The body of a heredoc that only goes into a file (`cat > notes.md <<'EOF'`) does not count as naming one. A bash command longer than 131,072 characters is not analysed and is refused (use the `write` tool for long text). This is a check of the command text, not a sandbox: a script, a name built from variables, `git checkout <branch>`, `tar` or `patch` can change those files unnoticed.

In a terminal, choose with ↑/↓ or a number and press Enter; Esc rejects, `e` scrolls a long command, and typing that happens to land while the question appears answers nothing. Without a TTY, answer `y` (once), `a` (always), `s` (this session), `n` (reject), or `v` to see the whole command — only the offered letters apply. `--allow-all` skips questions except hard denies, irreversible tools, writes into `.git/` or into agent instructions and config, and `skill_manage` delete/import_url. SIGTERM/SIGHUP stop a session cleanly (the process is forced to exit 10 s later if it has not ended).

**Diff preview.** When `edit`, `write` or `apply_patch` has to ask, the question carries the diff: every hunk is shown, within `[permissions] diff_preview_lines` (default 200, minimum 10) for all hunks and files together. Lines that do not fit are counted (`… N more lines (+a -b)`), a line over 2000 characters is cut in the middle, and secret values are masked as `[security] redact` says. For an old file that is binary or over 16 MiB only the new content is shown. `diff_preview = false` turns it off (the list of files stays). Limit: a `write` delegated to an ACP client's file system has no preview yet.

**Reject with a note.** A rejection can carry guidance, such as “use bun”, which goes to the model: in the terminal pick “Reject with a note…” (without a TTY: `n <note>`), in Telegram reply `n <note>`, in the web UI fill the note field and press Reject. The note also answers the other tool calls of the same model reply that still need a question (rejected without asking again); the next reply is asked as usual. At most 2000 characters. ACP has no text field.

**`apply_patch` and anchored edits (optional, off by default).** `[edit] patch_models = ["<model-id>"]` (or `["*"]`; read when the session opens) gives that model the `apply_patch` tool: create, change and delete up to 20 files at once, all or nothing. Every target is judged on its own: one denied target denies the whole patch, one target that needs a question (a secret, outside the project, `.git`, agent instructions) makes the whole patch a question, and the question lists every file. A delete never passes through `auto-edit`, a saved “always”, a session grant or an `edit` rule; only a direct answer, `auto`/`--allow-all`, `--allow apply_patch` or a rule with `action = "apply_patch"`. `[edit] anchors = true` makes `read` show `line#hash| text`, and `edit` takes `startAnchor`/`endAnchor` + `newText`, replacing exactly those lines (also when their text repeats); a stale anchor is refused. Neither has been evaluated with `karsa eval` yet, which is why both are off.

**MCP tools behind `mcp_call`** (`[mcp] deferred = "auto"`) are judged as the target tool: name, irreversible/read-only flags, rules, saved “always” answers and session grants are all per target, so a permission for one tool never covers another.

To see a decision without running anything:

```
karsa perm test "git push --force"                  # the decision and the reason, in this folder
karsa perm test --permission auto --allow "npm test" "npm test && rm -rf dist"
```

Exit codes: `0` allowed, `3` asks, `4` denied, `2` usage error.

<a id="en-web"></a>

#### Web access (`web_fetch`, `web_search`)

Off by default. Turn it on in `config.toml`:

```toml
[web]
enabled = true                        # adds the web_fetch tool
search = "searxng"                    # default "off"; "searxng" or "brave" adds web_search
search_url = "http://localhost:8888"  # for searxng
# api_key_env = "BRAVE_API_KEY"       # for brave: the NAME of the env var holding the key
```

- `web_fetch` gets a public `http(s)` URL; HTML is turned into text. Loopback, private, link-local and cloud-metadata addresses (IPv6, IPv4-mapped, NAT64 and 6to4 forms too) are refused after DNS, on every redirect and again when the connection is made.
- A fetch asks and shows the full URL (check the query: a URL can carry data out). `karsa run` denies it without `--allow web_fetch` or a `[[permissions.rules]]` entry with `action = "web"`, `resource = "docs.example.com"`, `effect = "allow"` (such a rule is per host). A “for this session” or “always” answer also covers only the host that was asked about (`web_search`: its search provider).
- A redirect to another host (or port) is not followed: the model has to call `web_fetch` again with the new URL, which is checked for that host.
- Limits: 2 MB per page (1 MB of search results), 60 s in total per fetch (30 s per search), at most 5 redirects. A page built by JavaScript gives only its initial HTML.
- `search_url` may be loopback or on your LAN, because it comes from your config, not from the model. SearXNG must allow the `json` format (`search.formats` in `settings.yml`), and the request goes to `/search` at the server's root (a SearXNG under a subpath is not supported yet).
- Results are framed as untrusted data, not instructions. The search key is not passed to `bash` or to other MCP servers, and it is masked in tool results.

#### Project instructions and rules

In a trusted folder Karsa reads the nearest `AGENTS.md` (or `CLAUDE.md`; see `[instructions] files`), from the current folder up to the git root (but not up to a `$HOME` kept in git). A line `@docs/rules.md` on its own imports another Markdown file of the same project. A file over `max_chars` keeps whole sections (rules, tests, security, git and commands first) and lists the sections left out.

**Your own instructions.** `<home>/AGENTS.md` (`~/.karsa/AGENTS.md`, or in `$KARSA_HOME`), when it exists, is loaded before the project's in every folder, untrusted ones too. It gets at most half of `max_chars` (the rest is cut); the project's instructions use what is left. Turn it off with `[instructions] user = false`. Writing to it always asks.

**`AGENTS.md` in subfolders (optional).** With `[instructions] nested = true`, when `read`, `write` or `edit` touches a file, the instruction files of the folders between that file and the project root (per folder: the first name of `files` that exists) are attached once to the tool result. Trusted folders only; one tool result gets at most `max_chars` of them (what does not fit comes with a later one); they are attached again after a compaction, and sub-agents get them too (not worktree children). Limits: `apply_patch`, `bash` and `grep` do not trigger them, and `@file.md` lines inside them are not imported.

Path rules live in `.agents/rules/*.md`. They cost nothing until the model touches a matching file; then the rule is added once to that tool result:

```markdown
---
paths: ["src/**/*.ts", "test/**/*.ts"]
---
Never import the CLI from core.
```

Globs are relative to the project root (`*.ts` matches only files in the root; use `**/*.ts` for all). Limits: 50 files, 8,000 characters per rule, 12,000 per tool result. A rule is shown again after a compaction.

#### Memory

```powershell
karsa setup --memory none      # turn memory off
karsa setup --memory ingatan   # turn it back on (default)
```

With `provider = "mcp"`, any MCP stdio server becomes the memory provider: its tools appear as `memory__<tool>`, `readOnlyHint`/`destructiveHint` are honoured, and an optional `context_tool` is called at the start of a session and again at each compaction. If a provider fails to start, the session continues without memory with a warning. A prompt waits for memory for at most 3 seconds.

An instruction such as "remember: …" is saved directly only when it is the first line of a short prompt (at most 3 lines and 400 characters) and does not look like it holds a secret.

`[review] memory_flush = true` runs one short memory review over the messages that are about to be dropped, before each compaction. It works in every front end, `karsa run` included (which otherwise never reviews), needs `[review] enabled` and a provider with tools, takes at most 20 seconds, never stops the compaction when it fails, and its cost goes to the spend ledger as a review. `/memory proposals` lists the proposals waiting for your approval. `/memory maintain` shows the tidy-up work list (`ingatan consolidate`) as a preview: nothing is changed or deleted. Both exist only for the `ingatan` provider, and nothing is tidied automatically.

Ingatan notes: Karsa identifies itself as agent `karsa`. `karsa setup` may write `.ingatan.toml` in your project folder (only after warning you; gitignore it). Episode recording needs an ingatan build with `episode capture`; without it, recording is skipped with one warning per run.

#### Skills

A skill is a folder with a `SKILL.md` (required `name` and `description`; the description may be a YAML block scalar `>`/`|`; folder name must equal the skill name). The model sees only a name/description index and loads the full text with `skill_view` when relevant — keeping the prompt small. Locations (highest priority first): `<project>/.agents/skills/<name>/` (read-only), then `~/.karsa/skills/<name>/`. Tools: `skill_view`, `skills_list`, `skill_manage` (create/patch/write_file/delete/import_url — delete and import_url always ask and are never covered by `--allow-all`; `import_url` only fetches public http(s) hosts and is not available to the background review). Optional `platforms:`/`tools:` conditions hide inapplicable skills.

From the terminal: `karsa skills list | add <path-or-url> | remove <name>`, and `/skills` in chat. A skill written or changed by the background review is not used at once: look at it with `karsa skills pending`, then `karsa skills accept <name>` or `reject <name>` (`[review] auto_accept_skills = true` skips this step). `add --force` copies first and swaps after: a failed copy leaves the old skill whole. A source inside the skill it would replace is refused.

> A skill is an instruction the model will follow in later sessions — treat skills from foreign repositories (and review-written ones) like code you did not write.

#### MCP servers

```
karsa mcp add files -- npx -y @modelcontextprotocol/server-filesystem .   # stdio server
karsa mcp add docs --url https://example.com/mcp                          # remote server
karsa mcp add gh --env GITHUB_TOKEN -- github-mcp-server stdio            # stores only the env var name
karsa mcp list | enable <name> | disable <name> | remove <name>
```

`mcp add` refuses a name that is already there (`--force` replaces it) and an option that does not apply (`--env` with `--url`, `--transport` without `--url`). Their tools appear as `mcp__<server>__<tool>` from the next session on and ask for permission like any other tool. A trusted project may carry an `.agents/mcp.toml` of the same shape, but `env:NAME` values in that file are not read. Results over 2,000 lines or 50 KB are cut for the model; the full text is kept in the session folder.

Every `karsa mcp` / `/mcp` change keeps the old file as `config.toml.bak`. A rewrite drops comments in `config.toml`: when there are any, a dated `config.toml.bak.<time>` copy is kept (the newest 5) and you are told where.

In a folder that is **not** trusted, stdio servers (those an ACP client hands over and the `provider = "mcp"` memory server too) do not start in the working folder but in `<home>/mcp-cwd`, because a server run by Bun or using dotenv would load that folder's `bunfig.toml`/`.env`. For a server that needs paths relative to the project (like the `.` above): `karsa trust <folder>`, or set `cwd = "project"` in its table.

**A server that dies.** A lost connection is restarted when it is next needed, at most 5 times per server in a session (the first at once, then after 0.5 s, 1 s, 2 s and 4 s). A call that was never sent runs once on the new process. A call cut off under way is repeated only when its tool is read-only (`readOnlyHint` from a server in your config); otherwise the model is told it was not repeated. The `provider = "mcp"` memory server follows the same rules.

**Many MCP tools (optional).** With `[mcp] deferred = "auto"`, once there are `deferred_threshold` MCP tools (default 20) the model is not given all their schemas but `tool_search` (keyword search; returns names, descriptions and parameters) and `mcp_call` (run one by its exact name). Permissions, rules and saved “always” answers stay per target tool. The resource tools are not deferred. Default `"off"`: every tool is offered directly.

**Resources and prompts.** When a server supports resources, the tools `mcp_resource_list` and `mcp_resource_read` appear (one pair over all servers, those of an ACP client included); their results and errors are framed as untrusted data and cut like any tool result. A server prompt becomes the command `/<server>:<prompt>` (characters other than letters, digits, `_` and `-` become `_`) in chat, web, Telegram and ACP. Write the arguments as `/docs:review topic=auth style=short`, or in order, `/docs:review auth short` (the last one takes the rest); a prompt with one argument takes the whole text. The command only **shows** the text. `/docs:review --send` sends exactly what was shown, still inside its untrusted frame.

#### Background review

Review is a separate, short model conversation running in the background (at most one; a new prompt cancels it): at the configured intervals once the chat has been quiet for 25 seconds, and once on `chat` exit when the session had at least 3 prompts or 5 tool calls (waited up to `exit_timeout_s`; Ctrl+C skips it). Review tools are limited to bounded `read`, the skill tools, and non-destructive memory tools — no `write`/`edit`/`bash`. The memories it writes are marked `[src:review]`, at most 3 per review. Every `curator_interval`-th skill review becomes a **curator** run consolidating the skill library. `karsa run` never reviews. Results are a one-line stderr notice plus a per-session `reviews/<n>.jsonl` log.

#### Sessions: resume, branch, trajectory

```
karsa sessions                          # all sessions, all projects, newest first
karsa sessions --search <text>          # search across stored session logs
karsa sessions --resume <id>
karsa sessions --branch <id> [--at <seq>]   # new session from a copy of the log prefix
karsa skills snapshots                  # list pre-curator skill snapshots
karsa skills undo [snapshot]            # restore the skill library from a snapshot
karsa trajectory export last            # ShareGPT (default), one JSON line
karsa trajectory export <id> --format messages --out t.jsonl
```

Resume rebuilds the conversation from the log (repairing a log cut off mid-tool-call), carries usage/cost forward, and does not re-add context blocks. A session that is still open in another process is refused. Trajectory export masks secrets by default, including inside tool arguments and results (`--no-redact` to skip), and never modifies the log; `--out` files are owner-only (POSIX). A log with a corrupt line in the middle still resumes: the line is skipped with a warning.

<a id="en-undo"></a>

#### Undo and rewind

A checkpoint is a snapshot of the working folder in Karsa's own shadow-git repo (your project's `.git` is not touched), taken at the start and at the end of every prompt. `chat` always takes them; the other front ends only when listed:

```toml
[checkpoints]
surfaces = ["chat"]        # add "run", "web", "telegram", "acp"
max_untracked_mb = 2       # larger untracked files are not stored (0 = no limit)
```

A session that takes checkpoints (web, Telegram and ACP included) has `/undo`, `/checkpoints`, `/diff` and `/rewind`. There are none when the working folder is `$HOME` or `/`.

- `/undo` takes back only what the **agent** changed in that prompt. A file you changed afterwards too (or while the end snapshot was being taken) is a **conflict** and is left alone; `/undo force` overwrites it, `/undo all` restores the whole folder to before that prompt (your edits included). `--preview` shows exactly what would change and writes nothing.
- A file that existed before the turn but was not stored (too large, gitignored, a git repository inside the project) is **never deleted**.
- If Karsa was killed or crashed before the end snapshot, `/undo` refuses (the agent's changes cannot be told apart from yours) and points at `/undo all`.
- What you edit **while** a turn runs cannot be told apart from what the agent changes through `bash`.
- `/rewind` lists the same points, with the same numbers, as `/checkpoints`. `/rewind 2` goes back to the start of the second newest prompt: the conversation and everything the agent changed since (`chat`, `files` or `both`; `--preview`, `force`). A conversation rewind is written to the session log, so a resume gives the same history, and the rewound calls' cost still counts.
- `/rewind redo` takes back the **last** rewind: the conversation and the files it changed are as before it. One step, in the running session only, until there is a new prompt. The rule is that of `/undo`: a file changed again since the rewind is a conflict, named and left alone; a file that was never stored cannot be brought back. After `/compact` only the files can be redone.

<a id="en-model"></a>

#### Switching model, mode and effort

`/model <id>`, `/mode minimal|standard|parallel` (or a [custom mode](#en-modes) name) and `/effort low|medium|high|xhigh|max|off` apply to the next request in chat, web, Telegram and ACP.

**Choosing a model.** `/model` with no argument shows the models of every configured provider, in sections: **★ Favorites**, **Recently used** (last 30 days), then one section per provider: `[llm]` first (`primary`), then each distinct `[[llm.fallback]]` provider (`fallback`; distinct means a different `provider` + `base_url` + `api_key_env`). Inside an aggregator's section such as OpenRouter, models are grouped by vendor (`anthropic/`, `deepseek/`, …). The model in use is marked `current`, favorites ★; the context window and the price per million tokens are shown when known.

- **In chat on a terminal:** a picker. Type to search, ↑/↓ to move, Enter to switch, **Ctrl+F** to star or unstar, Esc to cancel. Typing `/model ` also offers completions in the dropdown.
- **Without a terminal (pipes, web, Telegram, ACP, `karsa run -p /model`):** a numbered list with the same sections, at most 30. `/model <n>` picks from the last list.

```
/model                        # the list / picker
/model sonet                  # fuzzy: finds claude-sonnet
/model @anthropic opus        # @provider or @vendor narrows
/model @deepseek flash
/model 3                      # a number from the last list
/model fav                    # star the model in use
/model fav openai/gpt-5       # or another one (also a number, or @provider <id>)
/model unfav openai/gpt-5
/model favs                   # list the favorites
```

**Search** matches the model id, its name without the vendor prefix, the vendor and the provider, ranked exact, prefix, substring, then letters in order (fuzzy). A single match is used at once; several are listed with numbers. A loose match of something typed like a whole id (with `-`, `/`, `.`) is never taken on its own: it counts as a typo, and the closest ones are only suggested.

**Changing provider.** Picking a model in another provider's section moves the session there (`Switched to <model> on <provider>`) and keeps the conversation. Each API key only goes to its own provider, and a provider the config does not name cannot be picked. Signed thinking and other provider-specific data are not sent to another provider (they are kept, and sent again when you go back). A provider change is refused while a turn is running. The `[[llm.fallback]]` chain stays behind the provider you picked. Models the config names in `[models]`, modes, `[subagent]`, `[review]` and `[compaction]` remain the primary provider's; roles without a model of their own move with you. The choice is written to the session log, so `--resume` continues on the same provider and model (`--model` wins, on the primary).

**Where the lists come from.** Each provider is asked for its own (`GET …/models`) with its own key at its own `base_url` (redirects are refused), cached per provider for 24 hours in `cache/provider-models.json` and waited for at most about 3 seconds; when that fails, the `models.dev` entries of that provider are used, and when there are none, the configured models. A provider whose key variable is not set is not asked and cannot be picked. Favorites are kept in `model-favorites.json` in the Karsa home (`config.toml` is never rewritten). External engines keep their own `/model`.

`/model` refuses an id that neither the config, the model catalog nor a provider's list knows (`/model <id> --force` switches anyway on the current provider, or `/model @provider <id> --force`). Each model gets its own limits: `[llm]` `max_tokens` and `effort` belong to the main model, a `[[llm.fallback]]` entry's to that model; another model gets neither. An `openai-compat` server that refuses `reasoning_effort` is not sent it again, with one warning.

<a id="en-retention"></a>

#### Session retention

```toml
[sessions]
retention_days = 0     # 0 = off. N > 0: opening a session removes sessions older than N days
max_spill_mb = 256     # cap on a session's outputs/; the oldest go while it runs, the newest stays
```

`karsa sessions prune --older-than 30d [--dry-run]` prunes by hand (`d`, `h`, `m`). Active or locked sessions are never removed, and symlinks are not followed.

<a id="en-eval"></a>

#### Eval

```
karsa eval ./eval --replay                        # replay recorded sessions, no network
karsa eval ./eval --live --max-cost 0.50 --trials 3 --json
```

One case per `*.json` file: `{"id", "prompt", "fixture"?, "recording"? (a session log, for --replay), "allow"?, "checks": [...]}`; checks: `file_contains`, `command_exit`, `tool_called`, `max_turns`, `max_cost_usd`. Each trial runs in a temporary copy of the fixture with a temporary `HOME` and only basic environment variables (no API keys). Tools pass the unattended permission gate: reads, and edits inside the copy, plus the case's `allow` (tool names or bash prefixes; `bash` opens every command). `--live` needs a cost cap (`--max-cost` or `[limits] max_cost_usd`, per trial) and a model with a known price; the run stops once the cap is passed, and the daily/monthly caps apply too. `command_exit` and `allow` run programs: only run eval folders of your own.

<a id="en-telegram"></a>

#### Telegram pairing and media

Both are off by default.

```toml
[telegram]
pairing = false        # true: an unknown private chat gets an 8-character code (10 minutes)
accept_media = false   # true: photos/documents from allowed chats are saved and named in the prompt
max_file_mb = 20       # at most 20
```

A code is approved from a terminal only: `karsa telegram pair approve <code>` (`list`, `revoke <chatId>`). A chat is answered at most once per 10 minutes. Media is saved under `<home>/telegram-inbox/<chatId>/` with a sanitised name.

#### Schedule and heartbeat

```toml
[schedule]
enabled = false                # true to run anything
max_runs_per_day = 24
heartbeat_every = "30m"        # how often <home>/HEARTBEAT.md runs; "off" never
active_hours = "8-22"          # local hours; empty = any time (may wrap midnight: "22-6")

[[schedule.jobs]]
id = "triage"
when = "0 9 * * 1-5"           # 5-field cron, "every:2h", or "at:2026-12-31T09:00:00"
prompt = "summarise the new issues"
# active_hours = "9-17"        # overrides the [schedule] value for this job
```

`karsa schedule tick` (run it from cron or a systemd timer, e.g. every 5 minutes) runs what is due, unattended, through `karsa run` (always Karsa's own engine); `karsa schedule` shows the status. The heartbeat and each job run at most once per interval, a repeated tick does nothing, an empty `HEARTBEAT.md` calls no model, and the emergency stop and daily cap hold.

#### ACP (`karsa acp`)

Stdout carries only JSON-RPC (one message per line); all diagnostics go to stderr. Zed example (`settings.json`):

```json
{ "agent_servers": { "Karsa": { "command": "karsa", "args": ["acp"] } } }
```

Supported: `initialize`/`authenticate`, `session/new|load|resume|list|close|delete|prompt|cancel`, `set_mode`/`set_model`/`set_config_option`, `session/update` (including typed **diff** content for `edit`/`write`, the sticky `plan` checklist — or identified `plan_update`/`plan_removed` when the client advertises the `plan` capability — `compaction_update`, optional `agent_thought_chunk`), `session/request_permission`, client `fs/*` and `terminal/*` delegation when the client advertises them, `additionalDirectories`, images in prompts and MCP results, and client-provided MCP servers (stdio/HTTP/SSE; their tools ask like unknown tools). The `todo` tool becomes the session plan in the client.

ACP v1 schema: `mode`, `model` and `thinking` are sent as `select` config options with a category (`mode`, `model`, `thought_level`), and every change is followed by `config_option_update` with the full list. `set_model` and the `models` field are not part of v1; both stay for older clients. `compaction_update` is sent only when the client advertises `session.compaction`. When the client advertises `session.notices`, a session's warnings (for example a skipped MCP server) are also sent as `notice`; stderr still gets them. `elicitation/create` is used only when the client advertises `elicitation.form`; otherwise the question goes through `session/request_permission`. The model in use (for example from `--model`) is always one of the model choices. Message shapes are checked by the tests against a copy of the v1 schema, not yet with a real client.

`additionalDirectories`: Karsa does not advertise `sessionCapabilities.additionalDirectories`, so a client that follows v1 does not send it. If a client sends folders (absolute paths) with `session/new|load|resume` anyway, reading there (`read`, `grep`, `glob`, `ls` and the built-in read-only bash commands) needs no permission question, and the folders are named in the `<environment>` block. Nothing else changes: secret files get no exception, writing gets no extra permission, their `AGENTS.md`/skills are not loaded, and a session that is already open keeps the folders it started with.

<a id="en-modes"></a>

#### Modes & sub-agents

- `minimal`: read-only tools only. `standard`: all tools, sequentially. `parallel`: all tools, approved calls run concurrently (questions stay one-by-one).
- The `subagent` tool delegates one self-contained task to a fresh child agent (one level deep, same gate, one cost budget shared with the parent). Progress appears as ACP `plan_update`s. Every agent keeps its own record of the files it has read (the parent, each sub-agent, a review): one agent's read does not count for another, and after one changes a file the others must read it again before changing it.
- A child never gets `subagent`, `ask_user`, `skill_manage`, a memory-writing tool, `job`, or a name in `[subagent] deny_tools`, and it cannot start background jobs. `kind: "explore"` gives read-only tools only. A child has the parent's secret redaction, limits (`max_turns`, `max_wall_s`, `max_total_tokens`, cost caps, `repetition_guard`), project stream rules and `post_tool` hooks. Time and token limits apply to each child; what it uses also counts against the parent.
- A child's result is framed as untrusted data. Above `[subagent] max_result_chars` it is cut (head and tail) and the full text is kept in the session's `outputs/` folder.
- Transcripts are kept in `<session folder>/subagents/<id>.jsonl`; `resume: "<id>"` (from the result footer) continues one, at most `max_resumes` times; with `[subagent] persist = false` no transcript is kept and `resume` is not offered. `karsa trajectory export` includes them, and removing a session removes them.
- `[subagent] batch = true` (off by default) adds `tasks: [{id, prompt, after?}]`: up to 8 children; one with `after` waits. Permission questions stay one at a time. `[subagent] background = true` (off by default) opens `background: true` and the `subagent_status` tool (list, wait, steer, stop). A background child never asks (what needs approval is denied), and finishing wakes the parent at most `max_wakes` times per session. Cancelling the parent (Ctrl+C) stops every child.
- A child that is silent for `stall_idle_s`, stuck in one tool for `stall_tool_s`, or past `timeout_s` is stopped; time spent waiting for a permission answer does not count.
- Agent profiles: `~/.karsa/agents/*.md` (and `.agents/agents/*.md` in trusted folders only) with frontmatter `name`, `description`, `groups` (`read`, `edit`, `command`, `mcp`), `edit_globs`, `model` (`fast`/`strong`, or an id in a user profile), `max_turns`; used with `agent: "<name>"` (offered only when a usable profile exists as the session opens), listed by `/agent`. A profile only narrows: it intersects with the session's `[modes]` restriction and the parent's permissions. `edit_globs` limits bash to read-only commands and MCP to read-only tools. An empty list means none. The frontmatter is read strictly: only unindented `key: value` lines, `- …` items under an empty key, `>`/`|` blocks, `#` comments and blank lines. Any other line (an indented `  groups: read`, say), a key given twice, an unknown group or key, or a `max_turns` that is not a number makes the profile unusable (said at session start) — it is never used with fewer restrictions. A project profile cannot raise `max_turns`.
- **Custom modes.** A `[modes.<name>]` table in `config.toml` takes `groups`, `edit_globs`, `model` (`fast`/`strong`/id), `prompt` and `max_turns`. Select it with `/mode <name>`, `--mode <name>`, `[mode] default`, the web mode picker or the ACP mode picker. While it is on: `groups`/`edit_globs` hold for the parent and its sub-agents (intersected with an agent profile), `model` is used (`--model` wins at start; a `/model` choice lasts until the mode changes and is what modes without a `model` use), `prompt` is added to the system prompt (switching modes restarts the prompt cache), and `max_turns` replaces `limits.max_turns` (`--max-turns` wins). `prompt` and `max_turns` are not passed on to sub-agents. A table named `minimal`/`standard`/`parallel` changes that built-in mode.

  ```toml
  [modes.review]
  groups = ["read"]
  model = "strong"
  prompt = "Review only: report problems, do not change files."
  max_turns = 20
  ```
- **Worktree (experimental, off by default).** `[subagent] worktree = true` adds `isolation: "worktree"`: the child works in `~/.karsa/worktrees/<session>/<id>` from the `HEAD` commit (uncommitted changes are not visible), returns a diff (new files' contents included) that is never merged, and the worktree is then removed; if the diff cannot be taken, the worktree is kept. Limits: single foreground `prompt` only; files git ignores are only named; tools that could write outside the worktree (e.g. MCP) are withheld; `[verify]` and path rules do not run. File tools cannot write outside the worktree, but bash is checked by its text only — turn `[sandbox]` on for a real boundary.
- `/btw <question>`: one side question about the current conversation. History and log stay unchanged, no tool is run, its cost goes to the spend ledger and obeys the caps, Ctrl+C cancels it. Not available while a turn runs. Off by default: turn it on with `[subagent] btw = true`.

#### Context compaction

When usage reaches `threshold_fraction` of the window (default 85%, if the window size is known), older history is condensed into a structured summary (Goal, Constraints, Progress, Key Decisions, Next Steps, Files read/modified) by the model after pruning large tool outputs; when `llm = false` or the call fails, Karsa falls back to a **local deterministic summary** — the resulting summary entry is logged so replay stays exact. `/compact` triggers it manually, and `/compact <what to keep>` steers the summary. The first request, earlier summaries and the newest messages are kept. Between compactions, old tool output is sent in a shortened form (the log is unchanged). If the kept tail alone still does not fit, Karsa stops with a clear message.

#### Web UI & Telegram

```
karsa serve                      # http://127.0.0.1:8787, the printed URL carries the token
KARSA_WEB_TOKEN=... karsa serve --port 9000 --host 0.0.0.0   # non-loopback needs a token of your own
karsa telegram                   # long polling, no webhook
```

Web UI: session list, SSE-streamed chat, permission and `ask_user` buttons. The API always needs a token (without `--token` or `KARSA_WEB_TOKEN` a random one is made at start); loopback binds reject non-loopback `Host`/`Origin`, tokens are compared in constant time; a question with no browser connected is cancelled after 5 minutes; a session idle for 15 minutes is closed and at most 8 are live at once; resume accepts session ids only, never paths. A program that starts `karsa serve` itself (like [Karsa Desktop](#en-desktop)) uses `--allow-setup` (starts without a config too and serves `/api/setup`; loopback only), `--ready-file`, `--exit-on-stdin-close` and `--full-diffs`; see `karsa serve --help`. Telegram: one session per allowed (or paired, see [Telegram pairing and media](#en-telegram)) chat, permissions answered from chat (a number or `y`/`a`/`s`/`n`, one question at a time), commands `/new` `/sessions` `/resume` `/compact` `/plan` `/queue` `/cancel` `/help`; photos and documents only with `accept_media = true`; groups additionally require the sender in `allowed_user_ids`.

#### Claude engines

Off by default. With `[engine] kind = "claude-cli"` (or `--engine claude-cli` on `chat`, `run`, `serve`, `telegram`, `acp`) the work of a **new** session is done by your own `claude` CLI, unmodified. Karsa is the cockpit: the front ends, session list and resume, checkpoints (`/undo`, `/diff`, `/checkpoints`, `/rewind <n> files`), the emergency stop, and Karsa's memory tools and `[mcp]` servers, lent to Claude through Karsa's own MCP server (`karsa`, on 127.0.0.1 only, random path and token).

There are two external engines:

| `--engine` | Label | Status |
|---|---|---|
| `claude-cli` | Claude (via Claude CLI) | available |
| `acp` | Claude (ACP) | available; never run against the real adapter |

**Login.** Run `claude auth login` yourself. Karsa never reads or stores your Claude credentials, never reads `~/.claude`, and looks only at the exit code and `authMethod` of `claude auth status`.

**Notice** (shown once, and again by `karsa doctor`):

> Claude (via Claude CLI) runs your own Claude Code with your own login. Karsa never reads or stores your Claude credentials. Subscription usage limits assume ordinary individual use, and Anthropic may limit or suspend accounts. Third-party products need Anthropic's approval to offer subscription access. For anything shared, use an API key (`[engine.claude_cli] use_api_key = true`).

```toml
[engine]
kind = "karsa"            # default; or "claude-cli"
[engine.claude_cli]
command = "claude"
model = ""                # optional --model; empty leaves Claude's choice (switch with /model in the chat)
use_api_key = false       # true: ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN are handed to claude
env_passthrough = []      # secret-looking variables Claude may see (never the OAuth token)
```

- **Stays Claude's:** its tools, `CLAUDE.md`, settings, hooks, MCP servers, skills and sub-agents. Karsa passes no flag that changes them, and the config takes no free-form arguments. `/model`, `/compact`, `/context` and any `/command` Karsa does not know go to Claude.
- **Permissions:** Claude's settings decide what runs without asking; what it would ask, Karsa asks you (allow once or reject, with an optional note). In `karsa run` (scheduled runs included) nobody is asked: it is denied. Karsa always refuses catastrophic commands and `estop resume`, and applies `karsa estop` (all: new prompts refused and a running turn aborted; `--network`: Bash, web and MCP tools denied; `--tool` takes Claude's name or Karsa's). Calls Claude approves by itself never reach Karsa, so this is not a sandbox: under a full stop Karsa aborts the turn when it sees a tool use (best effort).
- **Trusted folders only** (`karsa trust`): `claude -p` runs a project's `.claude/settings.json` hooks and connects its `.mcp.json` servers without asking.
- **Shared use is refused** unless `use_api_key = true`: a Telegram bot with more than one user (or a group, or pairing), and `karsa serve` on a non-loopback address. Even with `use_api_key` those need API authentication there, never the subscription login.
- **Not available:** `--mode`, `--permission`, `--allow`, `--allow-all`, plan mode, `/perm`, `/effort`, `/skills`, `/agent`, `/btw`, `/handoff`, the conversation side of `/rewind`, branching, the background review, memory guidance and auto-recall (the memory tools work; turn ends are still captured), `[verify]`, `[[hooks]]`, `[sandbox]`, and spend limits (cost is Claude's own estimate, marked "est.", not in `karsa stats`).
- **Sessions:** a session keeps the engine it started with (`--resume` with another `--engine` is refused; `karsa sessions` marks it `[claude-cli]`). Karsa's log mirrors the conversation (tool results cut at 32 KiB); the full history is Claude's. If Claude no longer has the conversation, Karsa starts a new one and says so.
- **Secrets:** an external engine's answer text, tool arguments, tool results and diffs are masked by the session's redactor (`[security] redact`) before they are shown or logged, also when a secret is split across two stream chunks.
- **Schedule:** `karsa schedule` always uses Karsa's own engine (with a one-line notice), so unattended jobs never run on a subscription login.

**The `acp` engine ("Claude (ACP)").** `[engine] kind = "acp"` (or `--engine acp`). Karsa is the [Agent Client Protocol](https://agentclientprotocol.com) client of an agent in its own process, by default the Claude adapter started with `npx` (version pinned; not a dependency of Karsa, `npx` downloads it on first use):

```toml
[engine]
kind = "acp"
[engine.acp]
name = "Claude (ACP)"     # the label shown
command = "npx"           # command and args belong together: change both
args = ["-y", "@agentclientprotocol/claude-agent-acp@0.119.2"]
use_api_key = false       # true: ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN are handed to the agent
env_passthrough = []
```

> Claude (ACP) runs your own Claude agent with your own login. Karsa never reads or stores your Claude credentials. Subscription usage limits assume ordinary individual use, and Anthropic may limit or suspend accounts. Third-party products need Anthropic's approval to offer subscription access. For anything shared, use an API key (`[engine.acp] use_api_key = true`).

The rules above apply alike (trusted folders, shared use, emergency stop, what is not available), with these differences:

- Karsa never sends a system prompt, `_meta` or a login request (`authenticate`), and offers no file system or terminal. The login state comes from `auth/status` when the agent offers it; when not logged in, run `claude auth login`.
- Karsa's MCP server is passed only when the agent supports HTTP MCP; else Karsa says so once, and the memory and `[mcp]` tools are not available to the agent.
- Permissions: allow once or reject, as with `claude-cli`. The agent's "always allow" is not offered, so that every call keeps passing Karsa and the emergency stop. Only when the agent has no one-time approval is your "allow" sent as its "always allow", and Karsa says that later calls of that kind will bypass it. A note typed with a rejection is only logged, not sent to the agent.
- `/model` uses the agent's model option when it has one; other `/commands` go to the agent.
- Resume uses `session/resume`, else `session/load` (the replayed history is not shown again), else a new session with a notice.
- Cancelling a turn sends `session/cancel` and then ends the agent's whole process tree (an agent that can neither resume nor load is kept when it answers the cancel); a first `npx` download can take a while (3 minute limit).
- Cost is shown only when the agent reports it (in USD).

#### Files on disk

| Path | Contents |
|---|---|
| `config.toml` | Configuration |
| `config.toml.before-app` | The config as it was before Karsa Desktop first replaced it |
| `.env` | API keys pasted during setup (owner-only on POSIX) |
| `trust.json` | Trusted folders (project instructions, rules, skills, commands, MCP servers, & `[verify]`) |
| `mcp-cwd/` | Empty folder where MCP servers start when the working folder is not trusted |
| `commands/<name>.md` | Your own slash commands |
| `cache/models-dev.json` | Cached pricing & context windows from `models.dev` (24h fresh) |
| `cache/provider-models.json` | Each provider's model list for `/model` (24h fresh; no key, no URL) |
| `model-favorites.json` | The models starred in `/model` |
| `logs/input-debug.log` | Only with `KARSA_DEBUG_INPUT=1`: who reads the terminal and how many bytes arrive, never what was typed |
| `checkpoints/<worktree hash>/` | Shadow-git repo for `/undo`, one per working folder with one ref per session; refs go after 14 days or beyond the newest 20 sessions, and their objects are then freed (`git gc`) |
| `skills/<name>/SKILL.md` | Your skills |
| `skills-pending/` | Skill changes from a review, waiting for you |
| `skills-backups/<stamp>/` | Pre-curator skill snapshots (`karsa skills undo`) |
| `sessions/<project>/<timestamp>_<id>/session.jsonl` | Session log (header `version: 1`) |
| `sessions/.../<id>/outputs/` | Full shell and MCP output that was cut for the model |
| `sessions/.../<id>/reviews/<n>.jsonl` | Per-review logs |
| `sessions/.../<id>/subagents/<id>.jsonl` | Per-sub-agent transcripts |
| `agents/<name>.md` | Your agent profiles |
| `worktrees/<session>/<id>/` | Sub-agent worktrees (with `[subagent] worktree = true`), removed once the diff is taken |
| `projects/<project>/permissions.json` | Saved “always” answers per project |
| `spend/<YYYY-MM>.jsonl` | Spend ledger: tokens and cost per prompt, without prompt text or paths |

Session logs are plain text and **contain file contents and command output** — treat the session folder as a place where secrets can land. Karsa writes nothing into your project folder except setup's `.ingatan.toml`.

<a id="en-development"></a>

### Development & testing

```powershell
bun install
bun test                  # whole suite, including e2e
bun run test:unit         # without e2e
bun run test:e2e          # e2e only
bun run typecheck         # tsc --noEmit
bun run dev -- <command>  # run from source
```

Every test uses temporary folders (`KARSA_HOME`/`INGATAN_HOME` always point at a fresh temp dir; tests never touch your real `~/.karsa`/`~/.ingatan`). E2E tests run the real CLI as a subprocess against a local fake streaming OpenAI server. Manual smoke test against a real provider (needs your key):

```powershell
bun run scripts/smoke-llm.ts --provider anthropic|openai-compat --model <id> --key-env <ENV_NAME> [--base-url <url>]
```

Architecture rules are enforced by `test/architecture.test.ts` (summarised under Architecture). [`docs/PLAN.md`](docs/PLAN.md) is the implementation source of truth; [`AGENTS.md`](AGENTS.md) guides coding agents.

<a id="en-roadmap"></a>

### Roadmap — not yet built / not yet proven

Honest state from the latest `docs/PLAN.md` status, not date promises:

- **Not yet verified for real:** a real ACP client (Zed/troupe) including the exact shape of `modes`/`models`/`configOptions`; the Anthropic adapter, review, sub-agents, thinking, and images against real models; official MCP servers (npx/uv) and real MCP HTTP/SSE; `karsa serve`/`telegram` against a real browser/Telegram; the real `uv tool install` ingatan path.
- **Not yet tested for this version:** Windows (including `install.ps1`), macOS. The installer and `karsa update` were tested only on Linux with a local remote.
- **The `claude-cli` and `acp` engines** have been tested only against a stand-in `claude` and a stand-in ACP agent on Linux; they have not been run against the real `claude` or adapter.
- **Not yet built:** photos in the Telegram bot, a skill registry to browse/install many skills (URL import fetches a single `SKILL.md`), and a session tree inside one log file (branching currently creates a new session file).

<a id="en-faq"></a>

### FAQ & troubleshooting

**`karsa doctor` fails the shell check?** Install Git for Windows, or set an explicit path in `[bash] shell`. On POSIX Karsa uses `bash -c`.

**My `AGENTS.md` / project skills are not loading?** That folder is not trusted yet. Run `karsa trust <folder>` once (default: the current folder's git root), or `KARSA_TRUST_PROJECT=1` for a single run. Your own skills under `~/.karsa/skills` are never gated by this.

**Context-window guard off / “unknown window” warning?** Your model is neither in the built-in table nor on `models.dev`. Set `[llm] context_window`. Cost shows as “unknown” for unpriced models — add `[pricing."<model-id>"]`.

**Ingatan setup fails on the `capture` check?** That check belongs to ingatan's hooks for other harnesses; its failure is now only a **warning** in setup and `doctor` (`warn`), not a FAIL — the real gate is the memory-server connection (`recall`/`remember` must be offered).

**Why does this command ask (or get denied)?** Run `karsa perm test "<command>"`: it prints the decision and the rule behind it without running the command.

**`/undo` did not bring a file back?** Gitignored files, secret files, and the contents of git repositories nested in the project folder are not in a checkpoint. A file you changed after the turn is a conflict and is left alone (`/undo force` overwrites it).

**Chained bash commands ask every time?** Answer `s` (“this session”) for a session grant, or use `--allow "<prefix>"` / config rules for persistent allows. Hard denies and the shell scan cannot be waved through by grants.

**Very long commands fail on Windows?** Commands are transported to Git Bash via an env var; the Windows limit is 30,000 characters (single env value max 32,767). Split the work or write a script file and run the file.

**Cannot type any more in `karsa chat` (for example on Windows after answering a permission question)?** Run `karsa update` and try again. If it still happens, turn the input log on, repeat until it hangs, type a few letters, close the terminal window and send the file `~/.karsa/logs/input-debug.log` (on Windows `%USERPROFILE%\.karsa\logs\input-debug.log`). PowerShell: `$env:KARSA_DEBUG_INPUT = "1"; karsa`. Bash: `KARSA_DEBUG_INPUT=1 karsa`. The file holds only times, which part of Karsa was reading, and byte counts, not what was typed.

**Can I steer the model while it is working?** Yes. In `karsa chat` (a terminal) and Telegram, what you type while the model runs steers that turn; `/queue <text>` keeps it for after the turn.

**Is Karsa's permission system a sandbox?** No. It is a guard based on command text. For untrusted models, run inside a container/VM.

<a id="en-contributing"></a>

### Contributing

Follow [`AGENTS.md`](AGENTS.md) (import rules, `core`/`llm` prohibitions, the memory rule, test safety) and [`docs/PLAN.md`](docs/PLAN.md) as the source of truth. Before sending changes: `bun test` and `bun run typecheck` must pass, and new tests must never touch a real home (`KARSA_HOME`/`INGATAN_HOME` temp dirs). The project philosophy is **ATM (Observe, Imitate, Modify)**: adopt proven patterns from other harnesses, and never copy code without preserving its copyright notice in `NOTICE`.

<a id="en-license"></a>

### License & acknowledgments

Apache-2.0 — see [LICENSE](LICENSE) and [NOTICE](NOTICE). Design decisions and their ATM sources are recorded in the decision table in [`docs/PLAN.md`](docs/PLAN.md) (among others: loop patterns from pi-mono, permissions from opencode/ACP, hard denies from nanobot/picoclaw, prompt structure from FreeHand, the JSONL log from deepseek-harness, review from hermes, default memory `ingatan`). We imitate patterns, not surfaces.

---

<p align="center">
  <em>Model adalah otak. Karsa memberi tangan, rem, dan buku catatan. / The model is the brain. Karsa provides the hands, brakes, and notebook.</em><br />
  <a href="#indonesia">🇮🇩 Bahasa Indonesia</a> · <a href="#english">🇬🇧 English</a>
</p>
