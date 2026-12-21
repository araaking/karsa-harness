<p align="center">
  <h1 align="center">Karsa</h1>
  <p align="center">
    <strong>Harness agen AI kecil untuk terminal — model adalah otaknya, Karsa memberi tangan, rem, dan buku catatan.</strong><br />
    <em>A small AI agent harness for the terminal — the model is the brain, Karsa provides the hands, brakes, and notebook.</em>
  </p>
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" /></a>
  <img alt="Status: v0.4 Experimental" src="https://img.shields.io/badge/Status-v0.4_Experimental-orange.svg" />
  <img alt="Runtime: Bun" src="https://img.shields.io/badge/Runtime-Bun-black.svg" />
  <img alt="Language: TypeScript" src="https://img.shields.io/badge/Language-TypeScript-3178C6.svg" />
  <img alt="Tested on: Windows 11 with Git Bash" src="https://img.shields.io/badge/Tested_on-Windows_11_%2B_Git_Bash-lightgrey.svg" />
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
  - [Gambaran umum](#id-gambaran-umum) · [Fitur](#id-fitur) · [Arsitektur](#id-arsitektur) · [Teknologi](#id-teknologi) · [Persyaratan](#id-persyaratan) · [Instalasi](#id-instalasi) · [Konfigurasi](#id-konfigurasi) · [Env var](#id-env-var) · [Mulai cepat](#id-mulai-cepat) · [Pemakaian](#id-pemakaian) · [Pengembangan & pengujian](#id-pengembangan) · [Roadmap](#id-roadmap) · [FAQ](#id-faq) · [Kontribusi](#id-kontribusi) · [Lisensi](#id-lisensi)
- 🇬🇧 [English](#english)
  - [Overview](#en-overview) · [Features](#en-features) · [Architecture](#en-architecture) · [Tech stack](#en-tech-stack) · [Requirements](#en-requirements) · [Installation](#en-installation) · [Configuration](#en-configuration) · [Environment variables](#en-env-vars) · [Quick start](#en-quick-start) · [Usage](#en-usage) · [Development & testing](#en-development) · [Roadmap](#en-roadmap) · [FAQ](#en-faq) · [Contributing](#en-contributing) · [License](#en-license)

</details>

---

<a id="indonesia"></a>

## 🇮🇩 Bahasa Indonesia

<a id="id-gambaran-umum"></a>

### Gambaran umum

Karsa memberi model tangan (`read`, `write`, `edit`, `bash`, `grep`, `glob`, `ls`, `todo`), rem (izin `allow` / `ask` / `deny` dengan deny keras dan pemindai shell), dan buku catatan (memori lintas sesi lewat provider yang bisa diganti — bawaannya `ingatan`). Setiap sesi disimpan sebagai log JSONL event-sourced yang bisa di-replay, di-resume, di-branch, dan diekspor sebagai trajectory. Di atas itu ada skills, review latar belakang yang menyimpan hal yang layak disimpan, mode sesi, sub-agent satu tingkat, dan empat permukaan: CLI terminal, ACP untuk editor/UI, Web UI, dan bot Telegram.

Status: **v0.4, eksperimental.** Paket npm masih `0.0.0` dan belum diterbitkan; versi mengikuti milestone di [`docs/PLAN.md`](docs/PLAN.md) dan [`CHANGELOG.md`](CHANGELOG.md).

<a id="id-fitur"></a>

### Fitur utama

- `karsa chat` interaktif dan `karsa run -p "..."` satu perintah (opsional `--json`, tanpa pertanyaan izin).
- Tool inti — `read`, `write`, `edit`, `bash`, `grep`, `glob`, `ls` — plus `todo` (checklist sesi) dan tool `subagent` bawaan untuk mendelegasikan satu tugas terbatas. Pencarian berjalan in-process (melewati `.git`/`node_modules`/file terignore) tanpa dependensi ripgrep/fd.
- Dua jalur model: server kompatibel OpenAI Chat Completions apa pun dan Anthropic (klien HTTP tulisan sendiri, parser SSE sendiri).
- Izin berurutan yang jelas: deny keras → aturan deny → aturan allow/`--allow`/`--allow-all` → jawaban “selalu” tersimpan → grant sesi → allow bawaan read-only → tanya. Ditambah pemindai shell statis dan perlindungan berkas rahasia (`.env`, `*.pem`, kunci SSH, dst.).
- Memori pluggable lewat `MemoryProvider`: `ingatan` (bawaan), server MCP generik (`provider = "mcp"`), atau `none`. `config.toml` hanya menyimpan **nama** env var; API key boleh dari shell env atau disimpan terpisah di `~/.karsa/.env` (mode `0600` di POSIX) saat `karsa setup`.
- Log sesi JSONL dengan replay/resume/branch (`karsa sessions`, `--search`, `--branch --at <seq>`), kompaksi konteks terstruktur oleh model dengan fallback deterministik lokal saat jendela penuh (`[compaction] llm = false` untuk deterministik saja), dan ekspor trajectory ShareGPT/`messages` dengan redaksi rahasia bawaan. Log di-fsync per entry, diperbaiki bila ekornya terpotong crash, dan dijaga single-writer antar-proses.
- Loop guard & reflect-loop: panggilan identik beruntun diingatkan (sejak ke-3, lebih tegas sejak ke-8) di hasil tool-nya sendiri; model menerima status line ephemeral per turn; dan `[verify] command` (di folder terpercaya) otomatis menjalankan lint/typecheck setelah `write`/`edit`.
- Keandalan model & workspace: chain fallback `[[llm.fallback]]` dengan cooldown otomatis, cache registri `models.dev` (`cache/models-dev.json`) di atas tabel harga/jendela bawaan, multi-edit & fuzzy indentasi di `edit`, checkpoint shadow-git per prompt di `chat` (`/undo`), dan snapshot otomatis pustaka skill sebelum kurator (`karsa skills snapshots` / `undo`).
- Diet token: schema tool dikirim dalam bentuk ter-minify (deskripsi per-field dibuang — hemat ~30% token schema di setiap panggilan model), output `grep`/`glob`/`ls` dibatasi, dan `karsa doctor` menampilkan estimasi token schema tool per panggilan. Tool sebanyak apa pun tetap ringan: tidak ada dependensi baru, pencarian jalan in-process.
- Folder terpercaya: `AGENTS.md` proyek, `.agents/skills`, dan `.agents/mcp.toml` hanya dimuat dari folder yang kamu trust (`karsa trust [folder]`, cabut dengan `--revoke`; atau `KARSA_TRUST_PROJECT=1` per run). Di TTY interaktif, `karsa chat` menampilkan prompt **Folder access** (`Trust and continue`, `Continue without trusting`, atau `Exit`); di non-TTY folder lain dilewati dengan satu peringatan — membuka repo hasil clone tidak lagi menyuntikkan instruksi.
- Skills (`SKILL.md`) yang dimuat bertahap lewat `skill_view`, dikelola lewat `skill_manage` (create/patch/write_file/delete/import URL), dengan kondisi `platforms:`/`tools:` dan kurator berkala.
- Review latar belakang single-flight (memori + skill, model bisa dipisah lewat `[review]`) yang berjalan berkala dan sekali saat keluar dari `chat`.
- Mode `minimal` / `standard` / `parallel`, tool paralel opt-in, thinking opsional, dan gambar dalam prompt maupun hasil tool MCP.
- `karsa acp`: Karsa sebagai agen Agent Client Protocol v1 (JSON-RPC per baris di stdout) untuk editor/UI seperti Zed dan troupe — termasuk delegasi fs/terminal ke klien, `set_mode`/`set_model`/`set_config_option`, dan server MCP dari klien (stdio, HTTP, SSE).
- `karsa serve`: Web UI satu halaman (daftar sesi, chat streaming SSE, izin dua arah; token wajib untuk bind non-loopback). `karsa telegram`: bot long-polling dengan allowlist chat/pengirim.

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
    CLI --> ACPMCP[mcp<br/>MCP dari klien ACP / from ACP client]
    CORE --> LOG[(Log sesi JSONL / Session JSONL log)]
```

Aturan import dijaga oleh `test/architecture.test.ts`: `core` hanya mengimpor `core` dan `llm/types`; `llm`/`config` tidak mengimpor proyek lain; `tools`/`permissions`/`memory`/`prompt`/`skills` boleh mengimpor `core`+`config`, tidak saling mengimpor; `acp` sama bersihnya dengan `core`; hanya `cli` yang merangkai semuanya dan menyentuh terminal. Kostak khusus `ingatan` hanya boleh ada di `src/memory/ingatan/` dan `src/memory/index.ts`.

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
  cli/          main, setup, doctor, chat, run, acp, sessions, trajectory,
                web (serve), telegram, subagent, render, ask, tui, ...
test/           unit + integrasi + e2e (CLI asli sebagai subproses)
docs/PLAN.md    sumber kebenaran rencana & status
scripts/smoke-llm.ts   smoke test manual ke provider sungguhan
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

- [Bun](https://bun.sh) (dikembangkan dengan 1.4.5).
- Di Windows: [Git for Windows](https://git-scm.com/download/win) (Karsa menjalankan perintah lewat Git Bash).
- Satu API key dalam env var (atau tanpa key untuk server lokal).
- Hanya untuk provider memori bawaan: [`uv`](https://docs.astral.sh/uv/) dan `ingatan` (`uv tool install ingatan`). Tidak perlu bila memakai `provider = "none"`.

Sudah teruji di **Windows 11 + Git Bash**. Platform POSIX (Linux/macOS), TTY sungguhan, klien ACP sungguhan (Zed/troupe), dan sebagian jalur provider sungguhan **belum** terverifikasi — lihat Roadmap dan [`docs/PLAN.md`](docs/PLAN.md).

<a id="id-instalasi"></a>

### Instalasi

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
- **Linux / macOS:** menulis `~/.bun/bin/karsa` bila `karsa` belum tersedia di `PATH`, dan menampilkan perintah `export PATH=...` bila `~/.bun/bin` belum masuk `PATH` shell.

Atau manual:

```powershell
bun install
bun run src/cli/main.ts <command>   # dari folder repo
bun link                            # di Windows, `bun link` saja kadang tidak membuat shim; pakai install.ps1
karsa <command>
```

Contoh di dokumen ini memakai `karsa`.

<a id="id-konfigurasi"></a>

### Konfigurasi

File config: `config.toml` di folder home Karsa (`~/.karsa`, atau `$KARSA_HOME`). Kunci tak dikenal adalah error — typo ketahuan lebih awal. `config.toml` **tidak pernah** menyimpan nilai API key — hanya nama env var. Saat menjalankan `karsa setup` di terminal interaktif, key yang belum ada bisa langsung di-paste (bertopeng `•`) dan disimpan terpisah di `~/.karsa/.env` (mode `0600` di POSIX); env var shell yang sudah terisi tetap diprioritaskan.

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
| `[llm] effort` | tak diset | Anthropic saja: `low`…`max` |
| `[llm] auto_cache` | `true` | Anthropic saja: prompt caching otomatis |
| `[llm] eager_input_streaming` | `true` | Anthropic saja: streaming input tool besar |
| `[llm] anthropic_version` | `"2026-10-21"` | Header `anthropic-version` |
| `[llm] connect_timeout_s` / `idle_timeout_s` | `180` / `300` | Timeout koneksi awal / jeda antar-chunk; `0` = mati |
| `[[llm.fallback]]` | — | Rantai fallback (`provider`, `model`, `base_url?`, `api_key_env?`); cooldown 60 dtk |
| `[verify] command` / `timeout_s` | tak diset / `120` | Reflect-loop setelah `write`/`edit` di folder terpercaya |
| `[limits] max_turns` | `50` | Panggilan model per prompt pengguna |
| `[limits] max_cost_usd` | tak diset | Berhenti saat biaya tercapai (> 0) |
| `[limits] parallel_tools` | `false` | Tool satu turn berjalan bersamaan (izin tetap berurutan) |
| `[bash] shell` | auto (Git Bash di Windows) | Path shell, atau nama saja (`zsh`) yang dicari di PATH |
| `[bash] timeout_s` / `max_timeout_s` | `120` / `600` | Timeout default / maksimum per perintah (semua `*_timeout_s` maks. `86400`) |
| `[bash] env_passthrough` | `[]` | Env yang dipertahankan walau tampak rahasia (yang disaring: nama berisi KEY, SECRET, TOKEN, PASSWORD, PASSWD, CREDENTIAL, COOKIE, DATABASE_URL, PRIVATE, atau kata AUTH) |
| `[memory] provider` | `"ingatan"` | `"ingatan"`, `"mcp"`, atau `"none"` |
| `[memory.ingatan] command` / `env` | `"ingatan"` / — | Executable & env ekstra program ingatan |
| `[memory.mcp] command`/`args`/`env` | command wajib | Server memori MCP generik |
| `[memory.mcp] context_tool` / `tool_prefix` | — / `"memory"` | Tool konteks sesi / prefix nama tool (`<prefix>__<tool>`) |
| `[[permissions.rules]]` | — | `action`, `resource` (wildcard `*`), `effect`: `allow`/`deny`/`ask` |
| `[pricing."<model-id>"]` | tabel bawaan kecil | `input`, `output` (USD/juta token, wajib), `cache_read`, `cache_write` |
| `[skills] enabled` | `true` | `false` = tanpa indeks & tool skills |
| `[review] enabled` | `true` | Review latar belakang & kurator |
| `[review] memory_interval` / `skill_interval` | `10` / `10` | Interval pemicu; `0` = mati per jenis |
| `[review] max_iterations` | `8` | Panggilan model maksimum per review |
| `[review] on_exit` / `exit_timeout_s` | `true` / `60` | Review terakhir saat keluar dari chat |
| `[review] model` (+provider/base_url/dst.) | tak diset | Model review terpisah dari model utama |
| `[review] curator_interval` | `5` | Setiap review skill ke-N menjadi run kurator; `0` = mati |
| `[compaction] enabled` / `threshold_fraction` / `keep_recent` / `llm` | `true` / `0.85` / `20` / `true` | Kompaksi konteks terstruktur oleh model (fallback deterministik) |
| `[mode] default` | `"standard"` | `minimal`, `standard`, atau `parallel` |
| `[ui] show_thinking` | `false` | Tampilkan thinking model |
| `[subagent] enabled` / `model` / `max_turns` | `true` / model utama / `10` | Delegasi sub-agent |
| `[telegram] token_env` / `allowed_chat_ids` / `allowed_user_ids` / `cwd` | `"TELEGRAM_BOT_TOKEN"` / `[]` / `[]` / cwd | Pengaturan bot Telegram |

<a id="id-env-var"></a>

### Environment variable

| Variabel | Dipakai untuk |
|---|---|
| Nama di `[llm] api_key_env` | API key model (mis. `OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`) — hanya namanya yang masuk config |
| `KARSA_HOME` | Mengganti folder home Karsa (default `~/.karsa`) |
| `INGATAN_HOME` | Mengganti home program ingatan (dipakai juga oleh test) |
| `INGATAN_AGENT` | Di-set Karsa ke `karsa` untuk proses anak ingatan; `INGATAN_BUSINESS` tidak pernah di-set Karsa |
| Nama di `[telegram] token_env` | Token bot Telegram (default `TELEGRAM_BOT_TOKEN`) |
| `KARSA_WEB_TOKEN` | Token Web UI bila `--token` tidak diberikan |
| `KARSA_TRUST_PROJECT` | `1` mengizinkan `AGENTS.md`, skills proyek, & `[verify]` di folder saat ini |
| `KARSA_NO_CHECKPOINTS` | `1` mematikan checkpoint shadow-git & `/undo` di `chat` |
| `KARSA_BASH_COMMAND` | Internal: transport perintah ke Git Bash di Windows (dihapus sebelum perintah jalan) |

Shell yang dijalankan model tidak pernah menerima API key: env berpola `*KEY*`/`*SECRET*`/`*TOKEN*` dibuang, dan variabel `api_key_env` selalu dibuang apa pun namanya.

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

<a id="id-pemakaian"></a>

### Pemakaian

#### Chat & run

```
karsa chat                              # interaktif
karsa chat --resume last                # sesi terbaru (folder ini dulu, lalu semua proyek)
karsa chat --resume <session-id>
karsa run -p "list the TODO comments in src"   # satu prompt, tanpa pengawas
karsa run -p "..." --json               # stream event JSON
karsa run -p "..." --allow "npm test"   # izinkan prefix perintah ini
```

`karsa run` bersifat unattended: yang seharusnya bertanya akan ditolak dan model diberi tahu. Di TTY interaktif, `karsa chat` menampilkan header logo pixel **K**, composer full-width (ikut menyesuaikan saat resize) dengan info live `ctx % · $cost` di kanan atas garis, footer kiri/kanan (badge mode izin via `Shift+Tab`, model/`cwd`), dropdown `/` interaktif, serta picker full-width untuk izin, `ask_user`, `/resume`, `/perm`, dan prompt **Folder access**. Di dalam chat: `/sessions`, `/compact`, `/undo`, `/perm`, `/plan`, `/resume`, `/new`, `/paste`, `/help`. `/undo` yang diulang mundur satu checkpoint lagi; file yang di-gitignore dan file rahasia tidak ikut dipulihkan. Untuk mengelola folder terpercaya: `karsa trust [folder] [--revoke]` atau `--list`.

#### Izin

> **Ini guard kenyamanan, BUKAN sandbox.** Karsa membaca teks perintah untuk memutuskan izin; perintah yang tampak aman bisa tetap berbahaya. Jangan jalankan di mesin/folder yang kesalahan di dalamnya katastrofik; untuk itu pakai container/VM.

Urutan keputusan (yang cocok pertama menang): **deny keras** (perintah katastropik seperti `rm -rf /`, `mkfs`, fork bomb — selalu ditolak, bahkan oleh `--allow-all`; bentuk download-and-run `curl … | sh` dan redirect ke berkas rahasia juga diblok pemindai shell) → aturan deny → aturan allow & flag → “selalu” tersimpan per proyek → grant sesi (in-memory) → allow bawaan (baca di dalam proyek, daftar perintah read-only kecil, `skill_view`, tool memori non-destruktif) → **tanya**. Berkas rahasia tidak pernah ikut allow bawaan. Daftar read-only bawaan sengaja sempit: `grep -r`, `rg` tanpa file eksplisit, glob, `git show rev:.env`, dan `tail -f` tetap bertanya.

Penulisan ke folder `.git` mana pun (dan folder data Karsa) selalu bertanya: tidak tertutup grant sesi, “selalu di folder ini”, maupun `--allow-all`; hanya aturan allow eksplisit di config atau `--allow write` yang bisa. Setelah sebuah sesi menulis ke `.git/` atau menjalankan `git config`, allow git bawaan dimatikan untuk sisa sesi itu (config repo seperti `core.fsmonitor` bisa menjalankan program saat `git status`). `skill_manage` `delete` dan `import_url` juga dikonfirmasi satu per satu.

Di chat, pilihan dijawab dengan `y` (sekali), `a` (selalu), `s` (sesi ini), `n` (tolak) — hanya huruf yang ditawarkan yang berlaku. `--allow-all` melewati pertanyaan kecuali deny keras, tool irreversible, penulisan ke `.git/`, serta `skill_manage` delete/import_url. SIGTERM/SIGHUP menghentikan sesi dengan rapi (proses dipaksa keluar 10 detik kemudian bila belum selesai).

#### Memori

```powershell
karsa setup --memory none      # matikan memori
karsa setup --memory ingatan   # nyalakan lagi (bawaan)
```

Dengan `provider = "mcp"`, server MCP stdio apa pun menjadi provider memori: tool-nya muncul sebagai `memory__<tool>`, anotasi `readOnlyHint`/`destructiveHint` dihormati, dan `context_tool` opsional dipanggil sekali per sesi. Bila provider gagal start, sesi lanjut tanpa memori dengan peringatan.

Catatan ingatan: Karsa mengidentifikasi diri sebagai agent `karsa`. `karsa setup` boleh menulis `.ingatan.toml` di folder proyek (hanya setelah peringatan; masukkan ke `.gitignore`). Perekaman episode butuh build ingatan dengan `episode capture`; bila tidak ada, dilewati dengan satu peringatan per proses.

#### Skills

Skill adalah folder berisi `SKILL.md` (nama + deskripsi wajib; deskripsi boleh YAML block scalar `>`/`|`; nama folder = nama skill). Model hanya melihat indeks nama/deskripsi, lalu memuat isi penuh dengan `skill_view` saat relevan — prompt tetap kecil. Lokasi (prioritas tertinggi dulu): `<proyek>/.agents/skills/<nama>/` (hanya dibaca), lalu `~/.karsa/skills/<nama>/`. Tool: `skill_view`, `skills_list`, `skill_manage` (create/patch/write_file/delete/import_url — delete dan import_url selalu bertanya, tidak pernah tertutup `--allow-all`; `import_url` hanya mengambil host http(s) publik dan tidak tersedia untuk review latar belakang). Kondisi opsional `platforms:`/`tools:` menyembunyikan skill yang tidak berlaku.

> Skill adalah instruksi yang akan diikuti model di sesi berikutnya — perlakukan skill dari repo asing (dan skill tulisan review) seperti kode yang tidak kamu tulis.

#### Review latar belakang

Review adalah percakapan model pendek yang terpisah, berjalan di latar belakang (maksimal satu; prompt baru membatalkannya): berkala setiap interval dan sekali saat keluar dari `chat` (ditunggu maks. `exit_timeout_s`, Ctrl+C melewatinya). Review hanya bisa memakai `read` terbatas, tool skill, dan tool memori non-destruktif — tidak ada `write`/`edit`/`bash`. Setiap review skill ke-`curator_interval` menjadi run **kurator** yang mengonsolidasikan pustaka skill. `karsa run` tidak pernah mereview. Hasil tercatat sebagai notifikasi satu baris di stderr dan log `reviews/<n>.jsonl` per sesi.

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

Resume membangun ulang percakapan dari log (perbaikan otomatis untuk log terpotong di tengah tool call), melanjutkan usage/biaya, dan tidak menambahkan blok konteks dua kali. Ekspor trajectory menyamarkan rahasia secara default, termasuk di dalam JSON argumen dan hasil tool (`--no-redact` untuk melewatinya), dan tidak mengubah log; file `--out` hanya bisa dibaca pemiliknya (POSIX). Log dengan baris rusak di tengah tetap bisa di-resume: baris itu dilewati dengan peringatan.

#### ACP (`karsa acp`)

stdout hanya berisi JSON-RPC (satu pesan per baris); semua diagnostik ke stderr. Contoh Zed (`settings.json`):

```json
{ "agent_servers": { "Karsa": { "command": "karsa", "args": ["acp"] } } }
```

Didukung: `initialize`/`authenticate`, `session/new|load|resume|list|close|delete|prompt|cancel`, `set_mode`/`set_model`/`set_config_option`, `session/update` (termasuk konten **diff** bertipe untuk `edit`/`write`, checklist `plan` — atau `plan_update`/`plan_removed` teridentifikasi bila klien mengiklankan kemampuan `plan` — `compaction_update`, `agent_thought_chunk` opsional), `session/request_permission`, delegasi `fs/*` dan `terminal/*` ke klien bila klien mengiklankannya, `additionalDirectories`, gambar dalam prompt dan hasil MCP, serta server MCP dari klien (stdio/HTTP/SSE; tool-nya bertanya izin seperti tool tak dikenal). Tool `todo` menjadi plan sesi di klien.

#### Mode & sub-agent

- `minimal`: hanya tool read-only. `standard`: semua tool, berurutan. `parallel`: semua tool, panggilan yang disetujui berjalan bersamaan (izin tetap satu-satu).
- Tool `subagent` mendelegasikan satu tugas mandiri ke agen anak segar (satu tingkat, gate yang sama, berbagi sisa pagu biaya induk). Kemajuan dilaporkan sebagai `plan_update` di ACP.

#### Kompaksi konteks

Saat pemakaian mencapai `threshold_fraction` jendela (default 85%, bila ukuran jendela diketahui), riwayat lama diringkas secara terstruktur (Goal, Constraints, Progress, Key Decisions, Next Steps, Files read/modified) memakai model dengan memangkas output tool besar lebih dulu; bila `llm = false` atau panggilan gagal, Karsa turun ke ringkasan **deterministik lokal** — hasil tetap tersimpan di log sehingga replay eksak dan `/compact` memicu secara manual. Pesan terbaru dipertahankan apa adanya; bila ekor tersebut tetap melebihi jendela, Karsa berhenti dengan pesan jelas.

#### Web UI & Telegram

```
karsa serve                      # http://127.0.0.1:8787 (loopback)
karsa serve --port 9000 --host 0.0.0.0 --token rahasia   # token wajib untuk non-loopback
karsa telegram                   # long polling, tanpa webhook
```

Web UI: daftar sesi, chat SSE streaming, izin sebagai tombol; bind loopback menolak `Host`/`Origin` non-loopback, token dibandingkan timing-safe; pertanyaan izin tanpa browser yang terhubung ditolak setelah 5 menit; resume hanya menerima id sesi, bukan path. Telegram: satu sesi per chat yang diizinkan, izin dijawab dari chat (`y`/`a`/`s`/`n`), perintah `/new` `/sessions` `/resume` `/compact` `/cancel` `/help`; grup wajib pengirimnya ada di `allowed_user_ids`.

#### Berkas di disk

| Path | Isi |
|---|---|
| `config.toml` | Konfigurasi |
| `trust.json` | Folder terpercaya (instruksi, skills proyek, & `[verify]` boleh jalan) |
| `cache/models-dev.json` | Cache harga & jendela konteks dari `models.dev` (segar 24 jam) |
| `checkpoints/<sessionId>/` | Repo shadow-git per sesi untuk `/undo` di `chat` |
| `skills/<name>/SKILL.md` | Skill milikmu |
| `skills-backups/<stamp>/` | Snapshot pustaka skill sebelum kurator (`karsa skills undo`) |
| `sessions/<proyek>/<timestamp>_<id>/session.jsonl` | Log sesi (header `version: 1`) |
| `sessions/.../<id>/outputs/` | Output shell penuh yang terpotong dari konteks model |
| `sessions/.../<id>/reviews/<n>.jsonl` | Log setiap review |
| `projects/<proyek>/permissions.json` | Jawaban “selalu” per proyek |

Log sesi adalah teks biasa dan **mengandung isi berkas & output perintah** — perlakukan folder sesi seperti tempat rahasia bisa mendarat. Karsa tidak menulis apa pun ke folder proyekmu, kecuali `.ingatan.toml` dari setup memori.

<a id="id-pengembangan"></a>

### Pengembangan & pengujian

```powershell
bun install
bun test                  # seluruh suite, termasuk e2e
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
- **Belum teruji:** platform POSIX (Linux/macOS), Ctrl+C/warna di TTY sungguhan.
- **Belum dibangun:** permukaan UI untuk steering/follow-up dari chat & ACP (API core `Agent.steer()`/`followUp()` sudah ada dan teruji), registry skill untuk menelusuri/memasang banyak skill (import URL baru satu berkas `SKILL.md`), session tree di dalam satu berkas log (branching saat ini membuat berkas sesi baru), TUI.

<a id="id-faq"></a>

### FAQ & pemecahan masalah

**`karsa doctor` gagal di pemeriksaan shell?** Pasang Git for Windows, atau set path shell eksplisit di `[bash] shell`. Di POSIX Karsa memakai `bash -c`.

**`AGENTS.md` / skill proyek saya tidak dimuat?** Folder itu belum terpercaya. Jalankan `karsa trust <folder>` (default: git root folder saat ini) sekali saja, atau `KARSA_TRUST_PROJECT=1` untuk satu run. Skills milikmu sendiri di `~/.karsa/skills` tidak pernah kena gate ini.

**Guard jendela konteks mati / muncul peringatan “unknown window”?** Modelmu tidak ada di tabel bawaan. Set `[llm] context_window`. Biaya tampil “unknown” untuk model tanpa harga dikenal — tambahkan `[pricing."<model-id>"]`.

**Setup ingatan gagal di pemeriksaan `capture`?** Pemeriksaan itu milik ingatan untuk hook harness lain; kegagalannya kini hanya **peringatan** di setup dan `doctor` (`warn`), bukan FAIL — gate sebenarnya adalah koneksi server memori (`recall`/`remember` harus ditawarkan).

**Perintah bash berantai harus dijawab berkali-kali?** Jawab `s` (“sesi ini”) pada pertanyaan izin untuk grant sesi, atau `--allow "<prefix>"` / aturan config untuk yang persisten. Deny keras dan pemindai tidak bisa dilewati grant.

**Perintah sangat panjang gagal di Windows?** Perintah dikirim lewat env var ke Git Bash; batasnya 30.000 karakter di Windows (batas satu nilai env 32.767). Pecah pekerjaan atau tulis skrip ke berkas lalu jalankan berkasnya.

**Bisakah steering dikirim saat model sedang berjalan dari chat/ACP?** Belum — chat membaca baris hanya di antara prompt. API core-nya ada (lihat Roadmap).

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

Karsa gives the model hands (`read`, `write`, `edit`, `bash`, `grep`, `glob`, `ls`, `todo`), brakes (allow / ask / deny permissions with a hard deny list and a static shell scan), and a notebook (cross-session memory through a replaceable provider — `ingatan` by default). Every session is an event-sourced JSONL log that can be replayed, resumed, branched, and exported as a trajectory. On top of that sit skills, a background review that saves what is worth keeping, session modes, a one-level sub-agent, and four front ends: the terminal CLI, ACP for editors/UIs, a web UI, and a Telegram bot.

Status: **v0.4, experimental.** The npm package is still `0.0.0` and unpublished; versions follow the milestones in [`docs/PLAN.md`](docs/PLAN.md) and [`CHANGELOG.md`](CHANGELOG.md).

<a id="en-features"></a>

### Key features

- Interactive `karsa chat` and one-shot `karsa run -p "..."` (optional `--json`, unattended).
- Core tools — `read`, `write`, `edit`, `bash`, `grep`, `glob`, `ls` — plus `todo` (a session checklist) and a built-in `subagent` tool for delegating one bounded task. Search runs in-process (skipping `.git`/`node_modules`/ignored files) with no ripgrep/fd dependency.
- Two model paths: any OpenAI-compatible Chat Completions server, and Anthropic (hand-written HTTP client and SSE parser).
- An explicit permission order: hard deny → deny rules → allow rules/`--allow`/`--allow-all` → saved “always” answers → session grants → built-in read-only allows → ask. Plus a static shell scan and secret-file protection (`.env`, `*.pem`, SSH keys, …).
- Pluggable memory via `MemoryProvider`: `ingatan` (default), any MCP stdio server (`provider = "mcp"`), or `none`. `config.toml` stores only the environment variable **name**; API keys come from your shell env or an optional `~/.karsa/.env` file (`0600` on POSIX) written during `karsa setup`.
- JSONL session log with replay/resume/branch (`karsa sessions`, `--search`, `--branch --at <seq>`), structured LLM context compaction with local deterministic fallback (`[compaction] llm = false` for deterministic-only), and ShareGPT/`messages` trajectory export with secret redaction by default. The log is fsynced per entry, repaired after a torn crash tail, and guarded single-writer across processes.
- Loop guard & reflect-loop: consecutively identical calls are flagged in their own tool result (from the 3rd, more firmly from the 8th) without blocking; the model gets an ephemeral per-turn status line; and `[verify] command` (in trusted folders) automatically runs lint/typecheck checks after `write`/`edit`.
- Model & workspace resilience: `[[llm.fallback]]` provider/model chain with cooldown, `models.dev` pricing & context-window cache (`cache/models-dev.json`) layered above built-in tables, multi-edit & unique indent fuzzy fallback in `edit`, per-prompt shadow-git checkpoints in `chat` (`/undo`), and automatic skill snapshots before curator runs (`karsa skills snapshots` / `undo`).
- Token diet: tool schemas go out minified (per-field descriptions stripped — ~30% fewer schema tokens on every model call), `grep`/`glob`/`ls` output is capped, and `karsa doctor` reports the estimated per-call schema tokens. Many tools stay cheap: no new dependencies, search runs in-process.
- Trusted folders: project `AGENTS.md`, `.agents/skills`, and `.agents/mcp.toml` load only from folders you trust (`karsa trust [folder]`, revoke with `--revoke`; or `KARSA_TRUST_PROJECT=1` per run). On an interactive TTY, `karsa chat` presents a **Folder access** prompt (`Trust and continue`, `Continue without trusting`, or `Exit`); in non-TTY runs other folders are skipped with one warning — opening a cloned repo no longer injects instructions.
- Skills (`SKILL.md`) loaded on demand via `skill_view`, managed via `skill_manage` (create/patch/write_file/delete/import URL), with `platforms:`/`tools:` conditions and a periodic curator.
- Single-flight background review (memory + skills, separately configurable model via `[review]`) running periodically and once on `chat` exit.
- `minimal` / `standard` / `parallel` modes, opt-in parallel tool execution, optional thinking display, and images in prompts and MCP tool results.
- `karsa acp`: Karsa as an Agent Client Protocol v1 agent (JSON-RPC, one message per line on stdout) for editors/UIs such as Zed and troupe — including client fs/terminal delegation, `set_mode`/`set_model`/`set_config_option`, and client-provided MCP servers (stdio, HTTP, SSE).
- `karsa serve`: single-page web UI (session list, SSE-streamed chat, two-way permissions; token required for non-loopback binds). `karsa telegram`: long-polling bot with chat/sender allowlists.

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
    CLI --> ACPMCP[mcp<br/>MCP from ACP client]
    CORE --> LOG[(Session JSONL log)]
```

Import rules are enforced by `test/architecture.test.ts`: `core` imports only `core` and `llm/types`; `llm`/`config` import nothing else from the project; `tools`/`permissions`/`memory`/`prompt`/`skills` may import `core`+`config` but never each other; `acp` is as clean as `core`; only `cli` wires everything together and touches the terminal. Ingatan-specific code and the word `ingatan` may appear only in `src/memory/ingatan/` and `src/memory/index.ts`.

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
  cli/          main, setup, doctor, chat, run, acp, sessions, trajectory,
                web (serve), telegram, subagent, render, ask, tui, ...
test/           unit + integration + e2e (real CLI as a subprocess)
docs/PLAN.md    source of truth for the plan & status
scripts/smoke-llm.ts   manual smoke test against a real provider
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

- [Bun](https://bun.sh) (developed with 1.4.5).
- On Windows: [Git for Windows](https://git-scm.com/download/win) (Karsa runs commands through Git Bash).
- One API key in an environment variable (or none for a local server).
- Only for the default memory provider: [`uv`](https://docs.astral.sh/uv/) and `ingatan` (`uv tool install ingatan`). Not needed with `provider = "none"`.

Tested on **Windows 11 + Git Bash**. POSIX platforms (Linux/macOS), a real TTY, real ACP clients (Zed/troupe), and parts of the real-provider paths are **not yet** verified — see Roadmap and [`docs/PLAN.md`](docs/PLAN.md).

<a id="en-installation"></a>

### Installation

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
- **Linux / macOS:** writes `~/.bun/bin/karsa` if `karsa` is not yet on `PATH`, and prints an `export PATH=...` hint if `~/.bun/bin` is not in your shell's `PATH`.

Or manually:

```powershell
bun install
bun run src/cli/main.ts <command>   # from the repo folder
bun link                            # on Windows, `bun link` alone may not create a shim; prefer install.ps1
karsa <command>
```

Examples below use `karsa`.

<a id="en-configuration"></a>

### Configuration

Config file: `config.toml` in the Karsa home folder (`~/.karsa`, or `$KARSA_HOME`). Unknown keys are an error, so a typo is caught early. `config.toml` **never** stores key values — only the variable name. During interactive `karsa setup`, an unset key can be pasted directly (masked as `•`) and saved separately in `~/.karsa/.env` (`0600` on POSIX); any non-empty shell env var still takes precedence.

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
| `[llm] effort` | unset | Anthropic only: `low`…`max` |
| `[llm] auto_cache` | `true` | Anthropic only: automatic prompt caching |
| `[llm] eager_input_streaming` | `true` | Anthropic only: stream large tool inputs |
| `[llm] anthropic_version` | `"2026-10-21"` | `anthropic-version` header value |
| `[llm] connect_timeout_s` / `idle_timeout_s` | `180` / `300` | First-response / inter-chunk timeouts; `0` = off |
| `[[llm.fallback]]` | — | Fallback chain (`provider`, `model`, `base_url?`, `api_key_env?`); 60s cooldown |
| `[verify] command` / `timeout_s` | unset / `120` | Reflect-loop after `write`/`edit` in trusted folders |
| `[limits] max_turns` | `50` | Model calls per user prompt |
| `[limits] max_cost_usd` | unset | Stop when reached (> 0) |
| `[limits] parallel_tools` | `false` | Run one turn's approved calls concurrently (asks stay sequential) |
| `[bash] shell` | auto (Git Bash on Windows) | Shell path, or a bare name (`zsh`) looked up on PATH |
| `[bash] timeout_s` / `max_timeout_s` | `120` / `600` | Default / maximum per-command timeout (every `*_timeout_s` is at most `86400`) |
| `[bash] env_passthrough` | `[]` | Env vars kept even though they look secret (filtered: names containing KEY, SECRET, TOKEN, PASSWORD, PASSWD, CREDENTIAL, COOKIE, DATABASE_URL, PRIVATE, or the word AUTH) |
| `[memory] provider` | `"ingatan"` | `"ingatan"`, `"mcp"`, or `"none"` |
| `[memory.ingatan] command` / `env` | `"ingatan"` / — | Ingatan executable & extra env |
| `[memory.mcp] command`/`args`/`env` | command required | Generic MCP memory server |
| `[memory.mcp] context_tool` / `tool_prefix` | — / `"memory"` | Session context tool / tool-name prefix (`<prefix>__<tool>`) |
| `[[permissions.rules]]` | — | `action`, `resource` (`*` wildcards), `effect`: `allow`/`deny`/`ask` |
| `[pricing."<model-id>"]` | small built-in table | `input`, `output` (USD per million tokens, required), `cache_read`, `cache_write` |
| `[skills] enabled` | `true` | `false` removes the index and skill tools |
| `[review] enabled` | `true` | Background review & curator |
| `[review] memory_interval` / `skill_interval` | `10` / `10` | Trigger intervals; `0` disables per kind |
| `[review] max_iterations` | `8` | Max model calls per review |
| `[review] on_exit` / `exit_timeout_s` | `true` / `60` | Final review on chat exit |
| `[review] model` (+provider/base_url/…) | unset | Separate review model |
| `[review] curator_interval` | `5` | Every Nth skill review becomes a curator run; `0` = off |
| `[compaction] enabled` / `threshold_fraction` / `keep_recent` / `llm` | `true` / `0.85` / `20` / `true` | Structured LLM compaction (deterministic fallback) |
| `[mode] default` | `"standard"` | `minimal`, `standard`, or `parallel` |
| `[ui] show_thinking` | `false` | Show model thinking |
| `[subagent] enabled` / `model` / `max_turns` | `true` / main model / `10` | Sub-agent delegation |
| `[telegram] token_env` / `allowed_chat_ids` / `allowed_user_ids` / `cwd` | `"TELEGRAM_BOT_TOKEN"` / `[]` / `[]` / cwd | Telegram bot settings |

<a id="en-env-vars"></a>

### Environment variables

| Variable | Used for |
|---|---|
| Name in `[llm] api_key_env` | Model API key (e.g. `OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`) — only its name enters config |
| `KARSA_HOME` | Overrides the Karsa home folder (default `~/.karsa`) |
| `INGATAN_HOME` | Overrides the ingatan home (also used by tests) |
| `INGATAN_AGENT` | Set by Karsa to `karsa` for ingatan child processes; Karsa never sets `INGATAN_BUSINESS` |
| Name in `[telegram] token_env` | Telegram bot token (default `TELEGRAM_BOT_TOKEN`) |
| `KARSA_WEB_TOKEN` | Web UI token when `--token` is not given |
| `KARSA_TRUST_PROJECT` | `1` lets `AGENTS.md`, project skills, & `[verify]` run for the current folder |
| `KARSA_NO_CHECKPOINTS` | `1` disables shadow-git checkpoints & `/undo` in `chat` |
| `KARSA_BASH_COMMAND` | Internal: command transport to Git Bash on Windows (removed before the command runs) |

The shell the model runs never receives your API key: variables matching `*KEY*`/`*SECRET*`/`*TOKEN*` are stripped, and the `api_key_env` variable is always stripped whatever its name.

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

<a id="en-usage"></a>

### Usage

#### Chat & run

```
karsa chat                              # interactive
karsa chat --resume last                # newest session (this folder first, then all projects)
karsa chat --resume <session-id>
karsa run -p "list the TODO comments in src"   # one prompt, unattended
karsa run -p "..." --json               # JSON event stream
karsa run -p "..." --allow "npm test"   # allow this command prefix
```

`karsa run` cannot ask, so anything that would ask is denied and the model is told. On an interactive TTY, `karsa chat` renders a pixel **K** logo header, a full-width resize-aware composer with live right-aligned `ctx % · $cost` metadata above the top rule, a split left/right footer (permission mode badges cycled with `Shift+Tab`, model/`cwd`), a highlighted `/` dropdown, and unified full-width pickers for permissions, `ask_user`, `/resume`, `/perm`, and the **Folder access** trust prompt. Inside chat: `/sessions`, `/compact`, `/undo`, `/perm`, `/plan`, `/resume`, `/new`, `/paste`, `/help`. Repeating `/undo` goes one checkpoint further back; gitignored and secret files are not restored. Manage trusted folders with `karsa trust [folder] [--revoke]` or `--list`.

#### Permissions

> **This is a convenience guard, NOT a sandbox.** Karsa reads command text to decide; a harmless-looking command can still do harm. Do not run it where a mistake would be a disaster — use a container or VM for untrusted models.

Decision order (first match wins): **hard deny** (catastrophic commands such as `rm -rf /`, `mkfs`, fork bombs — always refused, even with `--allow-all`; download-and-run shapes like `curl … | sh` and redirects onto secret files are blocked by the shell scan too) → deny rules → allow rules & flags → saved “always” answers per project → session grants (in-memory) → built-in allows (reads inside the project, a small read-only command list, `skill_view`, non-destructive memory tools) → **ask**. Secret-looking files never ride on built-in allows. The built-in read-only list is deliberately narrow: `grep -r`, `rg` without explicit files, globs, `git show rev:.env` and `tail -f` still ask.

Writes into any `.git` folder (and Karsa's data folder) always ask: no session grant, “always in this folder” rule or `--allow-all` covers them; only an explicit config allow rule or `--allow write` does. Once a session has written into `.git/` or run `git config`, the built-in git allows are off for the rest of that session (repo config such as `core.fsmonitor` can run programs on `git status`). `skill_manage` `delete` and `import_url` are confirmed one call at a time too.

In chat, answers are `y` (once), `a` (always), `s` (this session), `n` (reject) — only the offered letters apply. `--allow-all` skips questions except hard denies, irreversible tools, writes into `.git/`, and `skill_manage` delete/import_url. SIGTERM/SIGHUP stop a session cleanly (the process is forced to exit 10 s later if it has not ended).

#### Memory

```powershell
karsa setup --memory none      # turn memory off
karsa setup --memory ingatan   # turn it back on (default)
```

With `provider = "mcp"`, any MCP stdio server becomes the memory provider: its tools appear as `memory__<tool>`, `readOnlyHint`/`destructiveHint` are honoured, and an optional `context_tool` is called once per session. If a provider fails to start, the session continues without memory with a warning.

Ingatan notes: Karsa identifies itself as agent `karsa`. `karsa setup` may write `.ingatan.toml` in your project folder (only after warning you; gitignore it). Episode recording needs an ingatan build with `episode capture`; without it, recording is skipped with one warning per run.

#### Skills

A skill is a folder with a `SKILL.md` (required `name` and `description`; the description may be a YAML block scalar `>`/`|`; folder name must equal the skill name). The model sees only a name/description index and loads the full text with `skill_view` when relevant — keeping the prompt small. Locations (highest priority first): `<project>/.agents/skills/<name>/` (read-only), then `~/.karsa/skills/<name>/`. Tools: `skill_view`, `skills_list`, `skill_manage` (create/patch/write_file/delete/import_url — delete and import_url always ask and are never covered by `--allow-all`; `import_url` only fetches public http(s) hosts and is not available to the background review). Optional `platforms:`/`tools:` conditions hide inapplicable skills.

> A skill is an instruction the model will follow in later sessions — treat skills from foreign repositories (and review-written ones) like code you did not write.

#### Background review

Review is a separate, short model conversation running in the background (at most one; a new prompt cancels it): periodically at the configured intervals and once on `chat` exit (waited up to `exit_timeout_s`; Ctrl+C skips it). Review tools are limited to bounded `read`, the skill tools, and non-destructive memory tools — no `write`/`edit`/`bash`. Every `curator_interval`-th skill review becomes a **curator** run consolidating the skill library. `karsa run` never reviews. Results are a one-line stderr notice plus a per-session `reviews/<n>.jsonl` log.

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

Resume rebuilds the conversation from the log (repairing a log cut off mid-tool-call), carries usage/cost forward, and does not re-add context blocks. Trajectory export masks secrets by default, including inside tool arguments and results (`--no-redact` to skip), and never modifies the log; `--out` files are owner-only (POSIX). A log with a corrupt line in the middle still resumes: the line is skipped with a warning.

#### ACP (`karsa acp`)

Stdout carries only JSON-RPC (one message per line); all diagnostics go to stderr. Zed example (`settings.json`):

```json
{ "agent_servers": { "Karsa": { "command": "karsa", "args": ["acp"] } } }
```

Supported: `initialize`/`authenticate`, `session/new|load|resume|list|close|delete|prompt|cancel`, `set_mode`/`set_model`/`set_config_option`, `session/update` (including typed **diff** content for `edit`/`write`, the sticky `plan` checklist — or identified `plan_update`/`plan_removed` when the client advertises the `plan` capability — `compaction_update`, optional `agent_thought_chunk`), `session/request_permission`, client `fs/*` and `terminal/*` delegation when the client advertises them, `additionalDirectories`, images in prompts and MCP results, and client-provided MCP servers (stdio/HTTP/SSE; their tools ask like unknown tools). The `todo` tool becomes the session plan in the client.

#### Modes & sub-agents

- `minimal`: read-only tools only. `standard`: all tools, sequentially. `parallel`: all tools, approved calls run concurrently (questions stay one-by-one).
- The `subagent` tool delegates one self-contained task to a fresh child agent (one level deep, same gate, shares the parent's remaining cost budget). Progress appears as ACP `plan_update`s.

#### Context compaction

When usage reaches `threshold_fraction` of the window (default 85%, if the window size is known), older history is condensed into a structured summary (Goal, Constraints, Progress, Key Decisions, Next Steps, Files read/modified) by the model after pruning large tool outputs; when `llm = false` or the call fails, Karsa falls back to a **local deterministic summary** — the resulting summary entry is logged so replay stays exact. `/compact` triggers it manually. If the kept tail alone still does not fit, Karsa stops with a clear message.

#### Web UI & Telegram

```
karsa serve                      # http://127.0.0.1:8787 (loopback)
karsa serve --port 9000 --host 0.0.0.0 --token secret   # token required for non-loopback
karsa telegram                   # long polling, no webhook
```

Web UI: session list, SSE-streamed chat, permission buttons; loopback binds reject non-loopback `Host`/`Origin`, tokens are compared in constant time; a permission question with no browser connected is denied after 5 minutes; resume accepts session ids only, never paths. Telegram: one session per allowed chat, permissions answered from chat (`y`/`a`/`s`/`n`), commands `/new` `/sessions` `/resume` `/compact` `/cancel` `/help`; groups additionally require the sender in `allowed_user_ids`.

#### Files on disk

| Path | Contents |
|---|---|
| `config.toml` | Configuration |
| `trust.json` | Trusted folders (project instructions, skills, & `[verify]` may run) |
| `cache/models-dev.json` | Cached pricing & context windows from `models.dev` (24h fresh) |
| `checkpoints/<sessionId>/` | Per-session shadow-git repo for `/undo` in `chat` |
| `skills/<name>/SKILL.md` | Your skills |
| `skills-backups/<stamp>/` | Pre-curator skill snapshots (`karsa skills undo`) |
| `sessions/<project>/<timestamp>_<id>/session.jsonl` | Session log (header `version: 1`) |
| `sessions/.../<id>/outputs/` | Full shell output truncated from model context |
| `sessions/.../<id>/reviews/<n>.jsonl` | Per-review logs |
| `projects/<project>/permissions.json` | Saved “always” answers per project |

Session logs are plain text and **contain file contents and command output** — treat the session folder as a place where secrets can land. Karsa writes nothing into your project folder except setup's `.ingatan.toml`.

<a id="en-development"></a>

### Development & testing

```powershell
bun install
bun test                  # whole suite, including e2e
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
- **Not yet tested:** POSIX platforms (Linux/macOS), Ctrl+C/colours on a real TTY.
- **Not yet built:** a chat/ACP steering & follow-up surface (core `Agent.steer()`/`followUp()` exist and are tested), a skill registry to browse/install many skills (URL import fetches a single `SKILL.md`), a session tree inside one log file (branching currently creates a new session file), and a TUI.

<a id="en-faq"></a>

### FAQ & troubleshooting

**`karsa doctor` fails the shell check?** Install Git for Windows, or set an explicit path in `[bash] shell`. On POSIX Karsa uses `bash -c`.

**My `AGENTS.md` / project skills are not loading?** That folder is not trusted yet. Run `karsa trust <folder>` once (default: the current folder's git root), or `KARSA_TRUST_PROJECT=1` for a single run. Your own skills under `~/.karsa/skills` are never gated by this.

**Context-window guard off / “unknown window” warning?** Your model is not in the built-in table. Set `[llm] context_window`. Cost shows as “unknown” for unpriced models — add `[pricing."<model-id>"]`.

**Ingatan setup fails on the `capture` check?** That check belongs to ingatan's hooks for other harnesses; its failure is now only a **warning** in setup and `doctor` (`warn`), not a FAIL — the real gate is the memory-server connection (`recall`/`remember` must be offered).

**Chained bash commands ask every time?** Answer `s` (“this session”) for a session grant, or use `--allow "<prefix>"` / config rules for persistent allows. Hard denies and the shell scan cannot be waved through by grants.

**Very long commands fail on Windows?** Commands are transported to Git Bash via an env var; the Windows limit is 30,000 characters (single env value max 32,767). Split the work or write a script file and run the file.

**Can I steer while the model is running from chat/ACP?** Not yet — chat reads a line only between prompts. The core API exists (see Roadmap).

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
