# Karsa Harness: Rencana v0.1 sampai v0.5

Status: v0.1 sudah dibangun (M0-M7), v0.2 juga (M8-M11), v0.3 juga (M12-M15, adapter ACP), 2026-12-09; dan **v0.4 juga (2026-12-11)**: semua sisa scope lama dikerjakan dalam satu batch atas perintah owner (termasuk keputusan yang tadinya dikunci tidak diambil — lihat "v0.4: rincian"). Rincian v0.2 ada di bagian "v0.2: rincian", rincian v0.3 di "v0.3: rincian", rincian v0.4 di "v0.4: rincian". Bagian "Status pelaksanaan" di bawah memuat apa yang selesai dan apa yang BELUM terbukti. Aplikasi Mac (Karsa Desktop) dibangun 2026-12-30; statusnya di [bagian terakhir](#karsa-desktop).

## Status pelaksanaan

| Milestone | Status | Isi yang sudah ada |
|---|---|---|
| M0 Scaffold dan guard import | selesai | Satu package, `AGENTS.md`, `LICENSE`, `NOTICE`, test arsitektur (import dan identifier terlarang) |
| M1 Core loop | selesai | `Agent`, loop, hooks, log sesi JSONL, guard (max_turns, biaya, 85% window), abort |
| M2 Adapter LLM | selesai | `openai-compat` dan `anthropic` (klien HTTP tulisan sendiri), parser SSE, retry, tabel harga dan window, fixture rekaman, `scripts/smoke-llm.ts` |
| M3 Tools | selesai | `read`, `write`, `edit`, `bash`, resolver shell, pemotongan tengah, kill pohon proses, filter env |
| M4 Izin | selesai | Evaluator dengan urutan prioritas, deny keras, aturan file rahasia, store `permissions.json`, gate interaktif dan tanpa pengawas |
| M5 Memori dan prompt | selesai | `MemoryProvider` (`ingatan`, `none`), klien MCP, deteksi kapabilitas, provider `<environment>` dan `<project_instructions>` |
| M6 CLI | selesai | `setup`, `doctor`, `chat`, `run` (`--json`), renderer dan status line, config |
| M7 Akseptasi e2e dan README | selesai dengan model palsu | `test/e2e/*` (CLI asli sebagai subproses melawan server palsu yang meniru endpoint streaming OpenAI), `README.md`, dokumen ini disinkronkan |
| M8 Replay dan resume | selesai (model palsu) | `core/replay.ts`, `AgentOptions.resume`, `karsa chat --resume <id atau last>`, pemulihan usage/biaya, perbaikan log terpotong |
| M9 Skills | selesai (model palsu) | `src/skills/`: indeks `<skills>`, `skill_view`, `skill_manage`, `[skills]` |
| M10 Review background dan nudge | selesai (model palsu) | `src/review/` + `cli/review.ts`: penghitung nudge, digest, reviewer single-flight, review saat keluar, log `reviews/<n>.jsonl`, entri `review/run`, `[review]` |
| M11 Trajectory export | selesai | `core/trajectory.ts`, `karsa trajectory export` (`sharegpt`, `messages`) |
| M12 Lapisan protokol ACP | selesai (klien uji dan model palsu) | `src/acp/`: JSON-RPC 2.0 newline-delimited, penjaga params, konversi prompt, penerjemah event -> `session/update`, izin, replay, server ACP; `core/replay.ts` (`conversationItems`) |
| M13 Klien MCP generik | selesai (server MCP palsu) | `src/mcp/`: `connectMcpServers`, penamaan `mcp__<server>__<tool>`, pemetaan hasil, anotasi `destructiveHint`/`readOnlyHint` |
| M14 Front-end `karsa acp` | selesai (klien uji dan model palsu) | `src/cli/acp.ts`, `src/cli/acp-store.ts`, `openSession` (`cwd`, `extraTools`, `gateObserver`), `new`/`load`/`resume`/`list`/`close`/`prompt`/`cancel` |
| M15 Akseptasi e2e dan dokumentasi | selesai (model palsu, belum klien sungguhan) | `test/e2e/acp.e2e.test.ts`, `test/e2e/acp-client.ts`, `startKarsa` di `karsa-process.ts`, skenario ACP di `memory.e2e.test.ts`, README, AGENTS.md |
| v0.4 Semua sisa scope (tanpa milestone terpisah) | selesai (model palsu; verifikasi eksternal ditunda ke tahap akhir) | Kompaksi konteks + redaksi trajectory + model review terpisah + provider memori generik (`mcp`) + sesi (`sessions`, branch, resume global) + skills lengkap (delete, import URL, kondisional, `skills_list`, kurator) + thinking + gambar + tool paralel & steering/follow-up + pemindai shell + mode Minimal/Standard/Parallel + sub-agent + ACP lengkap (fs/terminal, set_mode/model/config, delete, additionalDirectories, systemPrompt, plan, thought chunk) + MCP http/sse + Web UI (`karsa serve`) + bot Telegram (`karsa telegram`); perinciannya di "v0.4: rincian" |

### Revisi Phase 1/2: undo, rewind, checkpoint, model, eval, jadwal (2026-12-23)

F1-13, F1-17, F1-18, F1-21, F2-01, F2-02, F2-03, F2-16 diperbaiki setelah review dan sekarang punya test; F1-20 menambah test untuk lima file terlemah audit (masing-masing ≥80% baris pada run terarah; angka total menunggu `bun test --coverage` penuh) dan memperbarui `docs/LIVE-CHECKLIST.md`. Keputusan yang dipakai: K10 (`retention_days = 0`, spill 256 MiB), K11 (`pairing = false`), K12 (`karsa update` hanya di `main`). Desain yang perlu diketahui: `/undo` menolak bila sebuah turn tidak punya snapshot akhir; daftar berkas yang tidak disimpan disimpan di `karsa-meta/` di repo shadow; `[schedule] heartbeat_every` default `30m`.

### Uji dengan provider sungguhan (2026-12-10)

Pemilik memakai Karsa sungguhan untuk pertama kali: Nebius Token Factory, model `deepseek-ai/DeepSeek-V4.1-Flash-1017` lewat `openai-compat`. Yang terbukti jalan: teks, streaming, pemanggilan tool `write`/`read`/`bash`, pertanyaan izin, caching dan tampilan biaya. Yang ditemukan dan diperbaiki setelahnya: (1) `karsa setup --memory ingatan` gagal pada pemeriksaan `capture` milik `ingatan doctor` yang tidak menyangkut Karsa (kini hanya peringatan, lihat langkah 4 alur setup); (2) tidak ada cara menyetujui rangkaian perintah bash berantai selain ~10 kali jawab (kini ada grant sesi, lihat Izin); (3) baris `error (6.2s): .` untuk bash yang exit non-nol (kini `error (6.2s): exit 128`); (4) pesan bantuan prompt izin tidak cocok dengan pesan salahnya. Yang BELUM diverifikasi dengan provider sungguhan: review di latar belakang dengan model nyata, dan klien ACP sungguhan. Setelah perbaikan: 1266 test lulus di 69 file, typecheck bersih.

Jumlah test v0.1: 788 test lulus di 45 file, 0 gagal (`bun test`), typecheck bersih (`bun run typecheck`). Setiap test memakai folder sementara; tidak ada test yang menyentuh `~/.karsa` atau `~/.ingatan`.

Yang dibuktikan e2e (di Windows 11 dengan Git Bash): loop tool dengan tool nyata (`write`, `bash`), teks non-ASCII lolos lewat Git Bash, penolakan tanpa pengawas, deny keras mengalahkan `--allow-all`, `--json`, exit code 1 dengan penjelasan di stderr, `setup` dan `doctor` sebagai subproses, dan memori nyata (`ingatan` di sandbox) dari `remember` di satu proses sampai `recall` di proses lain.

Tambahan setelah review M7: batas waktu permintaan model (`llm.connect_timeout_s`, `llm.idle_timeout_s`) ditambahkan di kedua adapter, dengan unit test timer palsu, test config, dan satu skenario e2e (server palsu yang diam, `karsa run` keluar dengan kode 1 dalam sekitar 7 detik, bukan menggantung).

Yang BELUM diverifikasi:
- **Adapter Anthropic terhadap API sungguhan.** Jalur `openai-compat` sudah terbukti sungguhan sebagian (Nebius Token Factory, 2026-12-10, lihat di atas); Anthropic hanya teruji pada fixture rekaman dan server palsu. Jalankan `scripts/smoke-llm.ts` dengan key sungguhan sebelum mengandalkan provider itu. (Verifikasi sungguhan semua jalur ditunda ke tahap akhir v0.4 atas keputusan owner.)
- **Ctrl+C dan warna di terminal sungguhan.** Tes memakai interupsi yang disuntikkan dan output non-TTY.
- **Platform POSIX** (Linux, macOS). Hanya Windows 11 dengan Git Bash yang dicoba.
- **Jalur perekaman percakapan yang didukung** — SUDAH terbukti jalan di mesin ini: build `ingatan` 0.2.0 yang terpasang sekarang punya `episode capture`, dan skenario e2e memori mencetak capture yang berhasil (ingatannya `[e2e memory] this ingatan HAS episode capture`). Jalur "lewati dengan satu peringatan" tetap ada untuk build tanpa perintah itu dan teruji lewat runner palsu.
- **Jalur pemasangan `ingatan` yang sebenarnya** (`uv tool install` dan `uv tool upgrade` lewat `karsa setup`). Semua tes memakai `ingatan` yang sudah terpasang.

**Status v0.2 (M8-M11).** Jumlah test sesudah v0.2: 1024 test lulus di 59 file, 0 gagal (`bun test`), typecheck bersih (`bun run typecheck`); 236 test baru di atas 788 milik v0.1 (test v0.1 yang diubah: ekspektasi daftar tool di `test/cli/run.test.ts`, header `system` di `test/core/session-log.test.ts`, objek config penuh di `test/config/config.test.ts`, dan config bawaan helper test yang mematikan review; yang diperluas: `test/prompt/system.test.ts`, `test/architecture.test.ts`, `test/memory/ingatan.integration.test.ts`). Semua test v0.2 memakai folder sementara (`KARSA_HOME`/`INGATAN_HOME` sementara; helper `test/e2e/karsa-process.ts` tetap satu-satunya jalan menjalankan CLI sebagai subproses, kini dengan `stdin` opsional dan perintah `trajectory` yang diizinkan).

Yang dibuktikan di v0.2:
- Replay: riwayat hasil replay SAMA dengan riwayat agen asli (`toEqual`, pesan demi pesan) untuk teks, tool call, hasil error, panggilan ditolak, tool tak dikenal, tool yang diinterupsi saat berjalan, `max_tokens` dengan panggilan menggantung, refusal, pesan parsial karena abort, pesan parsial karena stream error. Log yang berhenti di tengah turn diperbaiki (hasil sintetis `INTERRUPTED_TEXT`); baris terakhir terpotong ditoleransi dan dipangkas sebelum resume; versi log tak dikenal ditolak.
- Resume: `seq` melanjutkan, tanpa header kedua, tanpa `onSessionStart`/blok konteks ulang, usage dan biaya dipulihkan (biaya tak diketahui tetap tak diketahui), log lama byte-identik di awal file; e2e subproses: `run`, `trajectory export`, `chat --resume` pada folder dan log yang sama, permintaan model memuat riwayat lama.
- Skills: penemuan, prioritas proyek, skill tak valid dilewati dengan peringatan (sekali), batas 8.000 karakter indeks, `skill_view` (batas 50 KB / 2000 baris, 200 file, binary ditolak), traversal (`..`, absolut, `C:`, `:`, segmen kosong/`.`, NUL, junction yang keluar) ditolak untuk view, patch dan write_file, `skill_manage` create/patch/write_file dan semua penolakannya, tidak pernah menulis ke folder proyek, tidak ada aksi hapus; e2e: blok `<skills>` sampai di permintaan ke model dan isi skill dimuat bertahap lewat `skill_view` tanpa pertanyaan izin.
- Review: penghitung, digest, whitelist tool dan gate (unit dan lewat `chat`), single-flight, batal saat prompt baru, tunggu/timeout/lewati saat keluar (timer palsu dan jam nyata), log review sendiri dan entri `review/run`, notifikasi tertahan selama prompt, `karsa run` tidak pernah mereview; e2e subproses: review saat keluar membuat skill di folder pengguna lewat gate-nya sendiri, tool `write` yang dicoba review tidak ada, tidak ada yang tertulis ke folder proyek.
- Trajectory: kedua format, urutan giliran, pembungkus `<tool_call>`/`<tool_response>`, thinking dibuang, log lama tanpa `system`, `--out`, id/`last`/path/folder, byte log identik sebelum dan sesudah, error jelas.

Yang BELUM diverifikasi di v0.2:
- **Review dengan model sungguhan.** Semua pengujian review memakai model berskrip. Kualitas skill dan memori yang ditulis review (apakah prompt tiga-jenis yang diringkas dari hermes cukup baik untuk model tertentu) belum diukur; biaya nyata per review juga belum.
- **Review dengan `ingatan` sungguhan.** Review memakai tool memori dari `MemoryProvider` yang diuji dengan provider palsu; penanda `readOnly` pada `ingatan_recall`/`ingatan_history` diuji terhadap `ingatan` asli (test integrasi), tetapi satu review utuh melawan `ingatan` asli belum dijalankan.
- **Ctrl+C untuk melewati review saat keluar di terminal sungguhan, dan penggambaran ulang baris prompt saat notifikasi tiba ketika idle (TTY).** Teruji dengan interupsi yang disuntikkan dan output non-TTY; cabang TTY di `LineReader.print` tidak punya test.
- **Resume sesi yang dibuat oleh versi sebelum v0.2** (header tanpa `system`): teruji lewat log buatan tangan, bukan log nyata lama.
- **Platform POSIX** untuk semua fitur baru (symlink/junction: hanya junction Windows yang dicoba untuk uji traversal).

**Status v0.3 (M12-M15).** Jumlah test sesudah v0.3: 1204 test lulus di 67 file, 0 gagal (`bun test`), typecheck bersih (`bun run typecheck`); 180 test baru di atas 1024 milik v0.2 (delapan file baru: `test/acp/jsonrpc.test.ts`, `test/acp/protocol.test.ts`, `test/acp/server.test.ts`, `test/mcp/mcp.test.ts`, `test/cli/acp.test.ts`, `test/cli/acp-store.test.ts`, `test/core/conversation.test.ts`, `test/e2e/acp.e2e.test.ts`; diperluas: `test/architecture.test.ts` dengan pemindai `acp`/`mcp`, `test/e2e/memory.e2e.test.ts` dengan satu skenario ACP). Tidak ada test v0.1/v0.2 yang diubah; yang berubah hanya helper: `test/support/arch-scanner.ts` (aturan baru), `test/e2e/karsa-process.ts` (perintah `acp` diizinkan dan `startKarsa` untuk proses interaktif dengan pemeriksaan keamanan yang sama). Fixture server MCP palsu tulisan tangan ada di `test/mcp/` (paket server MCP tidak terpasang). Semua test memakai folder sementara (`KARSA_HOME`/`INGATAN_HOME` sementara).

Yang dibuktikan di v0.3:
- JSON-RPC: parse error -32700, request tak valid -32600 (bukan objek, tanpa `jsonrpc`, batch, id salah), metode tak dikenal -32601, params salah -32602, handler yang melempar -32603, penanganan serentak (request lambat tidak menahan yang lain; handler mulai sinkron sehingga `session/cancel` tepat sesudah `session/prompt` menemukan prompt berjalan), `$/cancel_request`, penulisan diserialkan, tanpa baris baru mentah/U+2028/U+2029 di keluaran, korelasi request keluar (tak berurutan, error, abort mengirim `$/cancel_request`), tutup menolak yang menggantung, sink gagal bukan crash.
- Pemetaan: urutan `tool_call` pending -> (izin) -> `in_progress` -> `completed`/`failed` terbukti lewat proses ACP nyata (pertanyaan izin datang SESUDAH klien tahu panggilannya dan SEBELUM `in_progress`); panggilan ditolak berakhir `failed` tanpa pernah `in_progress`; tiap panggilan yang diumumkan mencapai status akhir (cancel saat izin menggantung, cancel di tengah tool, error stream yang menjatuhkan panggilan); chunk teks; thinking tidak pernah dikirim; `usage_update` (`used`, `size`, `cost` hanya bila diketahui, tidak ada tanpa jendela konteks); `max_tokens`/`refusal`/`max_turn_requests`/`end_turn`; `error` menjadi -32603 dengan API key disamarkan; error akibat cancel menjadi `cancelled`.
- Izin: `selected` dengan opsi Karsa -> hasil Karsa; `cancelled`, optionId tak dikenal, bentuk jawaban aneh, error klien, abort -> `cancelled` dan file tidak ditulis; `allow_always` tersimpan per proyek; pertanyaan menggantung dilepas saat cancel (`$/cancel_request` terkirim).
- Sesi: `new`, `load` di proses BARU (replay `user_message_chunk` dari teks pengguna saja tanpa blok konteks, `tool_call` berstatus akhir, jawaban sesudah semua update, lalu prompt berikutnya melihat pesan yang dipulihkan tanpa blok konteks ulang, log yang sama bertambah, satu header), `resume` tanpa replay, ekor log terpotong, sesi tak dikenal/folder lain/`last` -> -32002, sesi yang sudah terbuka dipakai ulang (cwd beda -32602, sibuk -32600), `list` (terbaru dulu, judul, ISO `updatedAt`, semua proyek, halaman dan kursor, kursor rusak -32602), `close` (jawab seketika, idempoten, menghentikan memori dan MCP, review di latar belakang), EOF menutup semua sesi paralel dan keluar 0 (juga saat prompt berjalan).
- MCP: connect/list/call, hasil error, server gagal/timeout/`tools/list` rusak dilewati dengan peringatan, panggilan timeout dan abort menjadi hasil error, env (tanpa variabel API key; entri server ditambahkan) dan cwd, `stop` mematikan proses (juga yang mengabaikan penutupan stdin), nama disanitasi dan unik, anotasi, di jalur ACP: bertanya izin seperti tool tak dikenal, `allow_always` mengingat nama tool, `destructiveHint` tanpa opsi `allow_always`, http/sse dilewati.
- Transport: setiap baris stdout subproses `karsa acp` adalah JSON-RPC valid (turn penuh, review di latar belakang, peringatan MCP, config/key rusak, sampah di stdin); notifikasi review dan baris "Reviewing the session..." hanya di stderr; teks non-ASCII lewat stdin dan stdout; EOF keluar 0 dan tidak ada proses MCP tersisa; `ingatan` sungguhan di sandbox lewat ACP (`recall` bawaan tanpa pertanyaan, jenis `search`).
- Arsitektur: pemindai menolak `acp` yang mengimpor selain `core` (termasuk `llm/types`), `console.`/`process.`/`readline`/ANSI/`ingatan`/`.karsa` di `acp`, `mcp` yang mengimpor saudara-sejajar/`acp`/`llm`/`cli`, dan siapa pun selain `cli` yang mengimpor `acp`/`mcp`.

Yang BELUM diverifikasi di v0.3:
- **Klien ACP sungguhan.** Belum dicoba dengan Zed atau troupe; semua bukti dengan klien uji tulisan tangan yang mengikuti skema v1. Bentuk pesan diperiksa terhadap `schema.json` sekali, dengan pemeriksa skema ad-hoc yang tidak disimpan di repositori (tidak ada validator skema di dependensi): 27 pesan dari satu sesi lengkap (initialize, new dengan MCP, prompt dengan izin, list, load, resume, close, metode tak dikenal) semuanya lolos untuk `SessionNotification`, `RequestPermissionRequest`, setiap `*Response` dan `Error`. Itu bukan test otomatis.
- **Model sungguhan** (sama seperti v0.1/v0.2): semua dengan `FakeLlmClient` atau server OpenAI palsu.
- **Server MCP sungguhan** (npx, uv, server resmi): hanya server palsu tulisan tangan. Di Windows, `cross-spawn` dari paket klien bisa memakai `cmd.exe` untuk shim `.cmd`; perintah yang diberikan klien biasanya `.exe` atau interpreter.
- **Ctrl+C di terminal sungguhan** untuk `karsa acp` (interupsi pertama mengakhiri input dan menutup sesi dengan kode 130, interupsi kedua melewati review) dan **SIGTERM**: hanya `deps.interrupts` yang disuntikkan yang teruji.
- **Klien yang menutup stdin lalu menunggu** terhadap review keluar yang memakan sampai `review.exit_timeout_s` (60 detik): perilaku mengikuti spesifikasi tugas, tetapi klien yang membunuh proses lebih cepat akan memotong review.
- **Platform POSIX.**

**Status v0.4 (semua sisa scope).** Jumlah test sesudah v0.4: **1391 test lulus di 83 file, 0 gagal** (`bun test`), typecheck bersih (1368 dari commit v0.4 ditambah 23 test regresi dari batch perbaikan review — lihat "Perbaikan pasca-review" di bawah); 125 test baru di atas 1266 (file baru: `test/core/compaction.test.ts`, `test/core/thinking.test.ts`, `test/core/parallel-steering.test.ts`, `test/config/v04.test.ts`, `test/memory/generic-mcp.test.ts` (+ fixture server MCP tulisan tangan), `test/cli/sessions.test.ts`, `test/cli/modes-subagent.test.ts`, `test/cli/images.test.ts`, `test/cli/acp-delegation.test.ts`, `test/cli/web.test.ts`, `test/cli/telegram.test.ts`, `test/skills/conditional.test.ts`, `test/permissions/shell-scan.test.ts`, `test/mcp/remote.test.ts`, `test/cli/ask.test.ts`, `test/memory/doctor.test.ts`; yang diperluas: trajectory (redaksi), gate (delete skill), reviewer (kurator), adapter LLM + equivalence (thinking), ACP protocol/server + cli (kapabilitas, set_*, delete, load extras), e2e v0.2/v0.3 (daftar tool, pesan resume, bentuk respons load)). Perubahan v0.3.1 yang sebelumnya hanya di working tree (grant sesi, doctor kritis, label error bash) ikut masuk commit v0.4 yang sama. Semua test tetap memakai folder sementara.

Yang dibuktikan di v0.4 (semuanya dengan model/server palsu, seperti sebelumnya):
- Kompaksi: riwayat lama diganti ringkasan deterministik saat melewati ambang jendela (dan lewat `Agent.compactNow()`/`/compact`); replay menghasilkan riwayat yang sama persis (`toEqual`); tanpa yang bisa dikecilkan, guard lama tetap berhenti.
- Redaksi: ekspor trajectory menyamarkan kunci/token/kata sandi secara default (`--no-redact` untuk melewatkannya); log tidak berubah.
- Review: model/provider review terpisah terbaca dari config; setiap review skill ke-`curator_interval` menjadi run kurator (konsolidasi perpustakaan skill, termasuk delete) dengan log `kind: "curate"`.
- Provider memori generik `mcp`: server MCP stdio apa pun menjadi provider memori (tool, anotasi, context tool opsional), teruji lawan server tulisan tangan.
- Sesi: `karsa sessions` (list semua proyek, `--resume`, `--branch [--at seq]`), `chat --list`/`--branch`, `/sessions` dan `/compact` di chat, resume lintas folder (sesi berjalan di folder asalnya sendiri), header `parentId`/`branchFromSeq`.
- Skills: kondisi `platforms:`/`tools:` di frontmatter menyembunyikan skill yang tidak berlaku (tanpa menshadow skill lain), `skills_list`, `skill_manage delete` (hanya root pengguna; gate tidak pernah menawarkan always/sesi/`--allow-all` untuk delete), `skill_manage import_url` (satu berkas SKILL.md lewat http/https).
- Thinking & gambar: delta reasoning/thinking mengalir sebagai event dan blok riwayat (Anthropic bertanda tangan, diputar ulang hanya bila bertanda tangan; OpenAI-compat tidak pernah dikirim balik); ditampilkan hanya lewat `[ui] show_thinking`/`--show-thinking` (terminal) atau config option `thinking` (ACP `agent_thought_chunk`). Gambar bisa masuk lewat prompt ACP, hasil tool MCP, dan `image:<path>` di chat; kedua adapter mengirimkannya.
- Paralel & steering: dengan `parallelTools`/mode parallel, gate tetap berurutan satu-satu lalu panggilan yang disetujui berjalan bersamaan (hasil tetap urutan panggilan); `Agent.steer()` menyisipkan pesan di antara turn dan `Agent.followUp()` mengantrekan prompt siklus baru (API core; permukaan chat/ACP untuk steer belum ada).
- Pemindai shell: temuan `block` (pipe ke interpreter, redirect ke berkas rahasia) ditolak sebelum semua allow; temuan `warn` membuat pertanyaan izin tidak menawarkan always/sesi dan menandai ringkasannya.
- Mode & sub-agent: `minimal` hanya menawarkan tool read-only; `parallel` = standard + eksekusi bersamaan; `karsa chat/run --mode` dan config `[mode]`. Tool `subagent` mendelegasikan satu tugas ke agen anak terbatas (tanpa tool subagent untuk dirinya, memakai gate yang sama, awalnya tanpa log sendiri); jalannya dilaporkan sebagai plan ACP bila klien hadir.
- ACP lengkap: `authenticate` no-op; `session/set_mode|set_model|set_config_option` (mode/model/thinking) dengan notifikasi `current_mode_update`/`current_model_update` dan field `modes`/`models`/`configOptions` di respons new/load/resume; `session/delete` (tutup + hapus log); `additionalDirectories` (read tanpa bertanya ikut berlaku, tercatat di blok `<environment>`); `systemPrompt` (menimpa prompt statis, guidance memori tetap ditambahkan); delegasi fs (`fs/read_text_file`/`write_text_file`) dan terminal (`terminal/create|output|wait_for_exit|kill|release`) menggantikan tool read/write/bash lokal bila klien mengiklankannya; `plan_update` dari subagent; `compaction_update` saat kompaksi; `agent_thought_chunk` bila thinking dihidupkan.
- MCP remote: server streamable HTTP dan SSE kini terhubung (header statis diteruskan), teruji lawan server HTTP tulisan tangan di loopback.
- Web UI: `karsa serve` — daftar sesi, chat dengan event streaming SSE, jembatan izin dua arah, token (wajib untuk bind non-loopback), mode sesi (`minimal` dll.) berlaku.
- Telegram: `karsa telegram` — long polling, allowlist chat id, izin dijawab dari chat, perintah `/new` `/sessions` `/resume` `/compact` `/cancel` `/help`, review latar belakang seperti chat, pesan panjang dipecah 4096 karakter.

**Perbaikan pasca-review v0.4** (batch perbaikan atas review commit v0.4, 23 test regresi baru): web UI menolak bind non-loopback tanpa token, memeriksa Host/Origin pada bind loopback, `?token=` hanya untuk halaman dan stream SSE, token dibandingkan timing-safe; provider memori generik tidak lagi mewariskan env berbentuk rahasia; telegram grup mewajibkan pengirim di `allowed_user_ids` baru, pemotongan pesan per code-point, retry menghormati `retry_after` dengan backoff; pemindai shell menutup bypass wrapper-arg/`|&`/`$(…|sh)`/interpreter berversi/redirect `>|`/target ter-quote/`tee`/`cp`/`dd` ke file rahasia, prefix tersimpan tidak lagi mengizinkan bentuk `warn`, dan false-positive `"> .env"`/`$((…))`/`/dev/null` hilang; gambar hasil tool MCP kini di-encode kedua adapter; redaksi trajectory menutup secret JSON (`"password": "…"`, tool args `{password: …}`), ENV ter-quote, PEM terpotong, `ASIA…`, hex 64+, dan membuang thinking di format `messages` juga; follow-up yang di-abort tidak lagi menjalankan siklus hantu, tool terapprove tidak dipanggil setelah abort di jalur paralel, urutan log paralel = urutan history live, kompaksi memeriksa kecukupan fit dan tidak memakan ringkasan sebelumnya; kurator bisa lahir dari review `combined` (kadens tidak lagi kelaparan pada interval default yang sama), gate review mengizinkan `skills_list` dan menolak `skill_manage delete` di luar jenis `curate`; sub-agent berbagi sisa pagu `max_cost_usd` induk, spend-nya masuk total induk, dan memakai model induk saat ini setelah `set_model`; mode eksplisit `standard` mematikan `parallel_tools` config (pembuatan dan `set_mode`), skills kondisional dibangun ulang per mode, `skill_manage` menghormati kondisi, `import_url` menegakkan batas byte saat streaming dan memeriksa protokol hasil redirect, daftar kondisional mendukung item ter-quote dan block list YAML serta gagal-tutup; `chat --resume last` kini global terbaru (sejak F0-13: folder ini dulu, baru global), log korup di folder sendiri melaporkan errornya (tidak fallback diam-diam ke proyek lain), branching tidak menyentuh log induk (termasuk perbaikan ekor terpotong) dan gagal bila folder branch bertabrakan; ACP menserialkan `delete` terhadap close/load yang berjalan, delegasi fs/terminal membawa signal abort, `modes`/`models` hanya diiklankan bila bisa di-switch, perubahan `thinking` diterapkan ke host sebelum translator; MCP remote: header opsional aman dan header dari transport tidak tertimpa statis; gambar chat relatif terhadap folder sesi dan dibatasi 20 MB.

Yang BELUM diverifikasi di v0.4 (sama kategorinya seperti v0.1–v0.3, ditunda ke tahap verifikasi akhir atas keputusan owner): klien ACP sungguhan (Zed/troupe) termasuk bentuk persis field modes/models/configOptions terhadap skema resminya; model sungguhan untuk review/subagent/thinking/gambar; server MCP resmi (npx/uv) dan server http/sse sungguhan; `karsa serve`/`telegram` terhadap browser/Telegram sungguhan; POSIX; TTY sungguhan; jalur `uv tool install` sungguhan. Bentuk pesan ACP untuk method baru mengikuti konvensi yang sudah dipakai di M12–M15 dan diperiksa oleh test tulisan tangan, bukan validator skema.

Verifikasi akhir yang sempat dijalankan di mesin ini (2026-12-11): smoke LLM sungguhan ke Nebius Token Factory (model yang sama dengan uji owner 2026-12-10) **lulus** — tool call streaming benar lewat adapter openai-compat; nama npm `karsa` bebas (registry menjawab 404); `ingatan` asli terbukti lewat skenario e2e memori. Tidak bisa di mesin ini: Zed/troupe tidak terpasang, tidak ada API key Anthropic/Telegram di env, dan POSIX tidak bisa dicoba di Windows — itu sisanya, explicit.

Pengukuran: skenario memori e2e (dua proses `karsa` berurutan, masing-masing menjalankan server `ingatan` Python, dari `remember` sampai `recall`) memakan sekitar 18 detik di mesin ini, jadi start Python di Windows bukan masalah besar untuk v0.1.

**Batch A pasca-v0.4 (2026-12-14, dari audit referensi `D:\harnes-references`).** Tujuh item P0 dikerjakan sebagai satu batch, sisanya (Batch B/C di ringkasan audit) belum: (1) tool `grep`/`glob`/`ls` in-process di `src/tools/search.ts` (skip `.git`/`node_modules`/`.gitignore` sederhana/binary/>1MB, output dibatasi 50KB); (2) tool `todo` (`src/tools/todo.ts`, full-replace, marker `[karsa:todo]` untuk reseed saat resume, `details.entries` untuk ACP); (3) ACP: konten diff bertipe dari `details.diff` pada `edit`/`write`, dan plan sesuai spec — `plan` sticky full-replace tanpa kemampuan `plan`, `plan_update`/`plan_removed` teridentifikasi (`karsa-plan`, `karsa-todo`) hanya bila klien mengiklankan `clientCapabilities.plan` — menggantikan `plan_update` flat tanpa negosiasi; (4) loop guard advisory di `core/loop.ts` (streak panggilan identik berurutan, reminder di hasil sejak ke-3/ke-8, `todo` dikecualikan tidak memutus rantai, tidak pernah memblokir); (5) status line per-turn ephemeral (dekstop salinan request terakhir saja, dari panggilan kedua, history/log/replay tidak berubah); (6) durabilitas log di `createFileSink` (fsync per entry, serialisasi in-process, perbaikan torn tail saat buka, lock pid `<log>.lock` single-writer antar-proses yang dipatahkan bila pemilik mati); (7) trust folder (`src/config/trust.ts` + `karsa trust [--revoke] [folder]`): `AGENTS.md` proyek dan `.agents/skills` hanya dimuat dari folder terpercaya atau `KARSA_TRUST_PROJECT=1`, selain itu dilewati dengan satu peringatan. Test harness CLI/e2e menyetel `KARSA_TRUST_PROJECT=1` secara terpusat untuk fixture milik author.

**Phase 0 pasca-audit (2026-12-20, dari `docs/audit/HARNESS-AUDIT-AND-ATM.md` dan `docs/audit/IMPLEMENTATION-PLAN.md`).** P0-1 sampai P0-9 dikerjakan; rinciannya per bug ada di `CHANGELOG.md` bagian "Phase 0 hardening". Jumlah test sesudahnya: **1956 test lulus di 110 file, 16 dilewati, 0 gagal** (`bun test`), typecheck bersih; sebelumnya 1482 di 97 file. Inti perubahan: penulisan file atomic + kunci per path + penolakan non-UTF-8 (`src/core/fs-safe.ts`); status line pindah ke `LlmRequest.trailer` agar prefix cache Anthropic stabil; kompaksi bertingkat dan satu kali retry saat `context_overflow`; higiene proses bash (backpressure, batas 64 MiB, selesai saat shell exit, registry process group, SIGTERM/SIGHUP); `.git/**` dan folder data Karsa dilindungi dari grant/`--allow-all`; daftar read-only bawaan dipersempit; filter env rahasia bersama (`src/core/secret-env.ts`); redaksi linear-time sebelum serialisasi trajectory dan sebelum memori; `karsa setup` mempertahankan config; mode berkas 0600/0700 di POSIX. Test lama yang sengaja diubah: asersi status line (kini membaca `request.trailer`), daftar allow read-only di `test/permissions/bash-analysis.test.ts`, anotasi MCP (readOnly perlu sumber tepercaya), `import_url` ke loopback di `test/skills/conditional.test.ts`, dan data gambar `"AAAA"` di `test/acp/protocol.test.ts`. Sisa Phase 0 juga sudah ditutup: gambar yang ditolak provider diganti penanda lewat entri log `history/strip-images` lalu dicoba ulang sekali (BUG-32), `import_url` mengecek alamat pada koneksi itu sendiri (DNS rebinding), process group bash dibunuh saat sesinya berhenti, dan batas gambar ACP mengikuti rantai provider. Belum terbukti: `cacheRead > 0` lawan API Anthropic sungguhan.

**Audit menyeluruh (2026-12-21, v0.5-dev).** Seluruh temuan audit bug, keamanan, performance, dan struktur dikerjakan dalam satu batch, ditambah kontrak `karsa run` untuk skrip, pagu biaya harian/bulanan + `karsa stats`, `/diff`, `/handoff`, rules per path, `karsa perm test`, dan `[notify]`; rinciannya ada di `CHANGELOG.md`. Jumlah test sesudahnya: **2.701 test lulus, 1 dilewati, 0 gagal** di Linux, typecheck bersih. `src/cli` dipecah menjadi folder (lihat Arsitektur); path `src/cli/<nama>.ts` di bagian yang lebih lama adalah path lama. Tidak dikerjakan: bundle bytecode untuk start-up (hanya menghemat sekitar 40 ms, berkas 5,8 MB, dan mempersulit `karsa update`). BELUM diverifikasi: provider, klien ACP, browser, dan Telegram sungguhan untuk perubahan ini; Windows dan macOS; workflow CI belum pernah berjalan.

**Roadmap audit kedua — F0-01 isolasi launcher dan environment (2026-12-22, `docs/audit/IMPLEMENTATION-PLAN.md`): selesai, terverifikasi di Linux saja.** Menutup BUG-61, BUG-62, IMP-23, IMP-24: semua peluncur memakai `bun --no-env-file --config=…` (shebang `env -S`, shim `install.sh`/`install.ps1`), `KARSA_HOME` relatif ditolak, dan server MCP stdio di folder tidak dipercaya dijalankan di `<home>/mcp-cwd`. Keputusan owner yang dipakai: K3 (folder awal = Karsa home, override per server `cwd = "project"`; diwujudkan sebagai subfolder kosong `mcp-cwd` supaya `<home>/.env` berisi API key tidak dimuat server) dan K16 (bila `env -S` tidak ada, shim dari installer; `package.json` tidak diubah). Belum terbukti: Windows (`install.ps1` belum pernah dijalankan) dan macOS; peringatan README tetap ada untuk keduanya. Test lama yang sengaja diubah: ekspektasi opsi `setup` provider di `test/cli/setup.test.ts` (field `folders`).

**Roadmap audit kedua — F0-02 hardening allow read-only bash dan tampilan approval (2026-12-22): selesai, diuji di Linux.** Menutup BUG-45, BUG-46, BUG-56, IMP-21: allow bawaan bash menjadi allow-list opsi (yang tidak dikenal bertanya), operand di-`realpath` di layer policy, output git yang mencetak isi file bertanya bila repo melacak berkas rahasia, dan karakter bidi/zero-width ditampilkan sebagai `\u{XXXX}` di pertanyaan izin. Keputusan owner yang dipakai: K4 (ask; rahasia yang hanya ada di history git didokumentasikan sebagai batasan). Beda dari plan: daftar file ter-track dibaca setiap kali (bukan sekali per sesi) supaya `git add` di tengah sesi tidak terlewat; glob tanpa kutip tetap bertanya di allow bawaan. Putaran kedua: pemeriksaan yang sama (realpath rahasia dan output git berisi file) kini juga membatasi aturan "always", grant sesi, `auto`, dan `--allow-all` (hanya `--allow`/aturan config yang mencakupnya), di sini kata perintah diikuti di disk termasuk ekspansi glob, `cd`, `env -C`, dan `..` setelah link (`src/permissions/bash-links.ts`); pertanyaan karena link hanya menawarkan once/reject dan menyebut tujuannya. Batasan: path dari variabel atau `$(…)`, daftar nama yang dibaca dari file, dan perintah yang menyusuri folder (`grep -R`, `tar -h`) tidak diikuti. Test lama yang sengaja diubah: "allowed in a fresh session" untuk `git diff`/`git show HEAD` di `test/permissions/gate.test.ts` kini memakai repo sungguhan. Belum terbukti: Windows dan macOS.

**Roadmap audit kedua — F0-03 proteksi konfigurasi agent dan trust (2026-12-22): selesai, diuji di Linux.** Menutup BUG-49, BUG-71, IMP-29. Keputusan owner yang dipakai: K2 (seluruh `.agents/**`, `AGENTS.md`, `CLAUDE.md`, berkas `[instructions] files` dan yang di-`@import`: hanya allow-once; headless deny; hanya aturan config yang membuka). Beda dari plan: pengecekan agent-config terpisah dari `isProtectedTarget` (menulis `AGENTS.md` tidak boleh mematikan allow git bawaan); flag `--allow` juga tidak membukanya (K2; `--allow write` untuk `.git` tetap seperti dulu); bash yang menyebut berkas itu dan bukan perintah baca ikut bertanya. Susulan di task yang sama: pemeriksaan bash yang sama kini juga mencakup `.git` dan folder data Karsa (selalu bertanya; flag `--allow` dan aturan config tetap membuka, seperti tool file), badan heredoc yang hanya ditulis ke berkas tidak dibaca sebagai target tulis, dan perintah bash di atas 131.072 karakter ditolak tanpa dianalisis. Batasan: pemeriksaan bash hanya atas teks perintah; penulisan ke `.git` tanpa menyebutnya (`git config`, `git remote add`, `git checkout`) tidak termasuk. Belum terbukti: Windows dan macOS.

**Roadmap audit kedua — F0-04 konteks sesi setelah kompaksi (2026-12-22): selesai, diuji dengan model palsu di Linux.** Menutup BUG-47 (sisa T16 untuk kompaksi). Setiap kompaksi (otomatis, overflow, `/compact`) membaca ulang provider ber-scope sesi dan memasang hasilnya di depan ringkasan; dicatat di `compaction/run.context` sehingga replay tetap exact dan log lama tetap terbaca. Beda dari plan: (a) baris "goal" di ringkasan kini tidak menyalin blok yang dipasang ulang (kalau disalin, isinya muncul dua kali); (b) sesi `/handoff` juga mendapat konteks, di prompt pertamanya; (c) bila konteks tidak muat di jendela, kompaksi otomatis jalan tanpa konteks dengan peringatan, bukan berhenti; (d) preview resume di chat ikut diperbaiki untuk `<project_instructions path=…>`. Belum: brief `ingatan` (ber-scope prompt) tetap hanya sekali (F0-05/F2-12).

**Roadmap audit kedua — F0-05 auto-recall ingatan (2026-12-22): selesai, diuji dengan `ingatan` 0.5.0 asli (home sementara) di Linux.** Menutup BUG-48: `skip_served` kini boolean (server memegang ledger-nya sendiri), blok recall hanya disuntik bila ada baris fakta atau kutipan dokumen, balasan `isError` diperingatkan sekali per sesi, dan setelah kompaksi/`flush` satu panggilan membawa `false`. Beda dari plan: `false` juga dikirim sekali setelah prompt dibatalkan, recall kehabisan waktu, atau blok dipotong `recall_budget_tokens`, karena server sudah menghitung fakta itu sebagai ditampilkan. Test memakai server tiruan yang ketat (`test/memory/fake-ingatan.ts`), dicocokkan dengan skema server asli oleh test integrasi. Batasan: ledger server dipakai bersama satu koneksi, jadi `ingatan_recall` oleh sub-agent atau reviewer bisa membuat auto-recall hanya menyebut ID fakta itu (tidak disuntik); brief tetap tidak dipasang ulang setelah kompaksi (F2-12).

**Roadmap audit kedua — F0-06 tool result kosong (2026-12-22): selesai, diuji dengan fetch palsu di Linux.** Menutup BUG-50: adapter Anthropic mengisi `(no error output)` untuk hasil `is_error` tanpa teks (hanya di request; log sesi tidak diubah, jadi sesi lama ikut pulih saat resume), dan `mapCallResult` MCP memperlakukan teks whitespace-only sebagai kosong. Adapter openai-compat juga mengisi placeholder untuk tool result, balasan assistant, dan pesan user yang kosong. Beda dari plan: `src/core/loop-tools.ts` tidak diubah karena perbaikan di encoder sudah mencakup error yang dilempar dengan pesan kosong. Belum terbukti: penolakan oleh API Anthropic asli (checklist live F1-20).

**Roadmap audit kedua — F0-07 `FileStateStore` per agent dan read sebagian (2026-12-22): selesai, diuji dengan model palsu di Linux.** Menutup BUG-51, IMP-05. Induk, tiap sub-agent, dan reviewer punya `read`/`write`/`edit` dengan catatan sendiri (termasuk tool delegasi `fs/*` ACP); tidak perlu lapisan versi bersama karena pengecekan membandingkan hash isi di disk, jadi tulisan agen mana pun membuat catatan agen lain basi, dan kunci per path membuat cek+tulis antar sub-agent paralel berurutan. `write` menolak berkas yang baru dibaca sebagian; `edit` menerima, dan `edit` pada berkas sebagian tidak mengubahnya menjadi utuh. Beda dari plan: (a) `recordWrite` juga menerima rentang baris (untuk `edit` itu); (b) `SessionOptions.fileState` diganti `toolOverrides(fileState)` yang dipanggil per agen; (c) read dengan `offset` melewati akhir berkas tidak mencatat apa pun. Batasan: `write` yang didelegasikan ke klien ACP (`fs/write_text_file`) tetap tidak diperiksa (perilaku lama).

**Roadmap audit kedua — F0-08 balasan Telegram, command saat `ask_user`, dan timeout API (2026-12-22): selesai, diuji dengan API Telegram palsu dan server lokal di Linux.** Menutup BUG-52, BUG-58, IMP-06. Balasan dikirim per siklus agent (dari event `agent_end`), jadi `/queue`, termasuk yang masuk saat `/compact`, tidak lagi kehilangan jawaban; `/queue` saat tidak ada turn (atau sesi masih dibuka) dijalankan sebagai prompt berikutnya seperti di chat; command yang dikenal bukan jawaban `ask_user`; tiap request Bot API dibatasi 30 s (`getUpdates` 45 s) dan error-nya tidak memuat URL bertoken. Beda dari plan: `/help`, `/start`, `/sessions` dijawab langsung saat turn berjalan, sedangkan command yang mengubah sesi (`/new`, `/resume`, `/compact`, `/plan`, custom) tetap menunggu turn selesai dan chat diberi tahu bila ada pertanyaan terbuka. Belum terbukti: Telegram sungguhan.

**Roadmap audit kedua — F0-11 koreksi kecil (2026-12-22): selesai, diuji dengan model palsu di Linux.** Menutup BUG-57, BUG-59, BUG-60, IMP-01. BUG-59 terbukti (test gagal untuk `v1/a.ts` vs `v2/a.ts`) lalu diperbaiki di sisi argumen. `CommandMeta.midTurn` menandai perintah yang boleh saat turn; `spendCheck` yang melempar kini menolak prompt (fail closed). Beda dari plan: (a) `grep` regex berjalan di proses anak yang bisa di-SIGKILL, bukan yield tiap N baris, karena satu baris saja bisa berjalan tanpa batas dan `Worker.terminate()`/timeout `vm` di Bun 1.5.0 tidak menghentikan regex; biayanya sekitar 10 ms per pencarian regex ditambah ~0,3 ms per berkas (diukur di repo ini), dan hanya waktu regex yang dihitung ke budget 10 detik; (b) digit hasil tool tetap dinormalisasi, hanya argumen yang mempertahankan digit mirip path.

**Roadmap audit kedua — F0-09 higiene proses dan secret (2026-12-22): selesai, diuji di Linux.** Menutup BUG-53, BUG-54, IMP-04. `close()` server stdio (memory dan `[mcp]`/ACP, satu helper di `shared/process-tree.ts`) membunuh seluruh process tree, juga setelah handshake gagal (klien SDK menutup transport sendiri, jadi tree didaftar sebelum penutupan pertama); redaksi trajectory menutup 8 bentuk yang lolos (probe audit: 0 dari 29) dan password URL tanpa user (`redis://:pw@host`); nama di `env:NAMA` pada `env` server `[mcp]` disembunyikan dari shell dan server lain, kecuali variabel sistem (`PATH`, `HOME`, dst.). Sisa: penyatuan dua klien stdio (IMP-12, F2-19); launcher yang sudah mati sebelum `close()` tidak bisa ditelusuri anaknya; redaksi error ACP belum punya panjang minimum, jadi nilai `env:` pendek merusak teks error (F1-11).

**Roadmap audit kedua — F0-10 konformansi skema ACP v1 (2026-12-22): selesai, diuji terhadap salinan skema v1 di Linux; belum dengan klien sungguhan.** Menutup BUG-55: config option `select` + `category`, `config_option_update` setelah tiap perubahan mode/model/thinking (`current_model_update` dihapus; `set_model` dan `models` dipertahankan), `compaction_update` ber-`compactionId` hanya bila klien mengiklankan `session.compaction`, peringatan sesi sebagai `notice` bila `session.notices` (stderr tetap). Di luar daftar plan: model yang sedang dipakai selalu ada di daftar pilihan; `elicitation/create` kini memuat `mode: "form"` dan hanya dipakai bila klien mengiklankan `elicitation.form`. Test memvalidasi pesan keluar terhadap `test/acp/fixtures/acp-v1-schema.json` (potongan skema Apache-2.0, lihat NOTICE).

**Roadmap audit kedua — F0-12 setup dan penanganan key (2026-12-22): selesai, diuji di Linux (termasuk pseudo-terminal asli).** Menutup BUG-63, BUG-66, BUG-67, IMP-25, IMP-30: `api_key_env` hanya dipakai ulang untuk endpoint yang sama, key di `<home>/.env` bisa diganti lewat setup, Ctrl+C/Ctrl+D/SIGTERM/SIGHUP membatalkan setup (exit 130, config tidak ditulis, kursor dipulihkan), dan `http://` ke host non-loopback diperingatkan. Tidak ada keputusan owner (K) untuk task ini. Beda dari plan: URL milik preset boleh memakai variabel preset itu tanpa `--key-env` (variabel itu memang untuk host tersebut); warning `http://` juga muncul saat sesi dimulai dan mencakup `[[llm.fallback]]` serta `[review]`. `[review]` dan fallback yang punya variabel key sendiri tanpa `base_url` di-pin ke base URL lama saat setup memindahkan `[llm]` (`[review]` juga ke model lama), dan sesi memperingatkan config hasil edit manual yang masih begitu. Test lama tidak diubah. Belum terbukti: Windows dan macOS.

**Roadmap audit kedua — F2-10 `web_fetch`/`web_search` (2026-12-23): selesai; diuji dengan server lokal dan DNS tiruan di Linux, belum dengan SearXNG/Brave sungguhan.** Keputusan owner K13: provider pencarian `"off"`, web mati secara default. HTML-ke-teks linear, tenggat total per fetch (60 s) dan per pencarian (30 s), redirect ke host lain ditolak (model memanggil ulang sehingga host itu dinilai izin), `web.api_key_env` disembunyikan dari child process, endpoint SearXNG dari config boleh loopback/LAN. Jawaban “sesi”/“selalu” untuk web terikat ke host (`tool_resource` di `permissions.json`).

**Roadmap audit kedua — F0-13 perbaikan kecil CLI dan chat (2026-12-22): selesai, diuji dengan model palsu di Linux.** Menutup BUG-64, BUG-65, BUG-68, BUG-69, BUG-70, BUG-72, BUG-73. Keputusan owner K1: `--resume last` memilih sesi terbaru folder ini dulu, baru terbaru global dengan pemberitahuan `resuming the session from <folder>` (berlaku untuk `chat`, `run`, `sessions --branch`, `/resume`, Telegram; di Web pemberitahuannya hanya di stderr server). Beda dari plan: Ctrl+C membatalkan `/diff`, `/checkpoints`, `/sessions`, `/paste` dan `/skills add <url>`, tetapi perintah yang mengubah berkas (`/undo`) ditunggu sampai selesai; git milik `/diff` yang dibatalkan selesai di latar belakang; `/mcp add` di chat menolak nama yang sudah ada dan tidak punya `--force`; `last` melewati folder sesi tanpa log (juga `trajectory export last`); lampiran gambar dijaga (magic bytes, batas ukuran, file rahasia, `.git`, folder data Karsa kecuali tempel clipboard, aturan `read` deny) dan tiap file disebut sebelum dikirim. Belum: tempel Ctrl+V dengan clipboard asli (checklist live F1-20).

**Roadmap audit kedua — revisi sub-agent (2026-12-23; F1-10, F2-04, F2-05, F2-07, F2-18): selesai, diuji dengan model palsu di Linux; belum dengan model sungguhan.** Anak memakai redaksi, batas, stream rule, dan hook `post_tool` induk; tidak bisa memulai job latar; profil agent gagal-tertutup dan hanya mempersempit; watchdog tidak menghitung waktu bertanya; membatalkan induk menghentikan semua anak; export trajectory menyertakan transcript anak. Keputusan owner yang dipakai: K8 (cap 24000 karakter + spill) dan K15 (F2-18 ditunda: `[subagent] worktree = false` bawaan). Beda dari plan: `edit_globs` menyisakan bash read-only (bukan sekadar membuang grup `command`); `[modes.<nama>]` kustom belum bisa dipilih (hanya tiga mode bawaan, yang lain diperingatkan); bash di worktree hanya diperiksa dari teksnya kecuali `[sandbox]` menyala; `max_wakes` dihitung per sesi. Belum terbukti: bwrap/Seatbelt asli dengan worktree, Windows, dan macOS.

**Putaran akhir sub-agent dan mode (2026-12-23; F1-10, F2-04, F2-05, F2-07).** Custom mode `[modes.<name>]` bisa dipilih (`/mode`, `--mode`, `[mode] default`, web, ACP) dengan `model`, `prompt`, `max_turns`; frontmatter profil agent dibaca ketat; `[subagent] batch = false` baru, dan parameter `tasks`/`background`/`agent` hanya ada di schema bila fiturnya menyala. `persist = true` tetap bawaan (kontrak F2-04). Dengan model palsu di Linux; belum dengan model sungguhan.

`/btw` mati secara bawaan (K15, F2-18 ditunda): perintah hanya didaftarkan bila `[subagent] btw = true`.

**Revisi Phase 1/2 — MCP, memory, cleanup (2026-12-23): F1-19, F2-12, F2-17, F2-19 selesai, diuji dengan server MCP tiruan di Linux; belum dengan server MCP atau `ingatan` sungguhan.** Restart server MCP: satu helper (`shared/reconnect.ts`), maksimal 5 per server per sesi dengan backoff; `close()` menunggu restart yang berjalan. Beda dari plan: (a) F1-19 "reconnect sekali" menjadi restart lazy berulang dengan cap, dan panggilan yang belum terkirim dijalankan sekali; (b) key `[memory] upkeep` dihapus karena tidak pernah dibaca: perawatan hanya lewat `/memory maintain` (pratinjau `ingatan consolidate`, `sleep` tidak punya dry-run); (c) `[sessions] durability` baru, dibaca bertahap saat resume, tetapi rotasi log belum ada; (d) F2-19 (e): siklus `commands` ↔ `frontends` diputus satu arah, `/skills`, `/mcp`, `/handoff` tetap hanya di chat, karena membawanya ke web/Telegram/ACP mengubah perilaku dan membuka `/mcp add` (menjalankan perintah) untuk operator jarak jauh.

### P1 (Batch B) — status implementasi & spesifikasi (diperbarui 2026-12-14)

Sumber: audit referensi (`D:\harnes-references`) gelombang kedua. Diet token susulan Batch A juga masuk batch ini: schema tool keluar ter-minify di core (`minifyToolParameters`, deskripsi schema dibuang sambil menjaga nama properti literal `description`), cap output `grep` (100 match/16KiB)/`glob` (200)/`ls` (200 baris) + walk maks 10.000 file (skip berkas rahasia + inheritance `.gitignore`), marker todo kompak tuple (format lama tetap terbaca & tervalidasi asal tool `todo`), estimasi token schema di `karsa doctor`. **Selesai diimplementasikan & diaudit:** item 1–6, 7a (`--search`), 9, dan 10. Item 7b (`ask_user`) dan 7c (mode `plan`) menyusul dan sudah ada di semua front-end. **Belum diimplementasikan (ruang lingkup berikutnya):** item 8 (Subagent v2 batch/background), serta katalog tool deferred (`tool_search`/`tool_describe` untuk MCP eksternal).

1. **Multi-edit + fuzzy fallback** (`src/tools/edit.ts`). API lama tetap: `edit(path, oldText, newText)`. Tambahan: `edits[]` (beberapa `{oldText,newText}` dalam satu panggilan, semua dicocokkan terhadap isi **asli** file, harus tidak tumpang-tindih dan masing-masing unik; satu gagal = semua gagal, file tidak ditulis). Fuzzy = fallback berjenjang setelah exact dan normalisasi line-ending gagal: (a) cari dengan whitespace tepi per-baris diabaikan, harus unik; hasilnya dilaporkan (`fuzzy: "indent"`) di details. Tidak ada fuzzy kabur ala diff-match-patch — yang unik-saja yang boleh.
2. **Kompaksi LLM terstructured** (`src/core/compaction.ts`, `loop.ts`, wiring cli). Summarizer **disuntik** `cli` lewat `AgentOptions.compactWith?: (messages) => Promise<{summary, usage?}>` agar core tetap headless; tanpa injeksi (test lama, review agent) perilaku sekarang persis. Prompt summarizer berformat Goal/Constraints/Progress/Key Decisions/Next Steps/Critical Context + daftar file yang dibaca/dimodifikasi (dihitung deterministik dari riwayat — selalu ditambahkan cli/core apa pun mode-nya). **Prune-first**: tool result > 8192 char dipangkas (kepala 4096 + ekor 1024) di salinan yang dikirim ke summarizer; log asli tidak berubah. Fallback deterministik tetap dipakai bila compactWith absen, melempar, atau hasilnya kosong — replay tidak berubah (ringkasan yang tersimpan di log yang di-replay). Usage summarizer dicatat tracker bila diberikan (biaya tidak hilang).
3. **Registry models.dev** (`src/llm/registry.ts` baru + wiring cli). Fetch `https://models.dev/api.json` oleh **cli** (tier `llm` tidak boleh mengimpor config/path proyek), cache JSON di `<home>/cache/models-dev.json` (segar 24 jam, gagal fetch = pakai cache lama → tabel statis bawaan). Bentuk data yang dipakai: per model `limit.context`, `cost.{input,output,cache_read,cache_write}` (USD per 1M token), `modalities` bila ada. Registry disuntik ke `contextWindowOf`/`costOf` sebagai override **di bawah** config eksplisit (`context_window`, `[pricing]`) dan **di atas** tabel statis. Skema models.dev longgar: field tak dikenal dilewati, model rusak dilewati, tidak pernah crash sesi. Tidak ada snapshot bundled (file itu besar dan basi saat commit); cache-lah snapshotnya.
4. **Fallback chain provider** (`src/llm/fallback.ts` baru). Config `[llm] fallback = [{provider, model, base_url?, api_key_env}, ...]` (diperiksa loadConfig). `createFallbackLlmClient(primary, fallbacks)` membungkus daftar klien: stream dicoba berurutan; **hanya** error sebelum event konten/panggilan pertama yang memicu pindah (setelah konten mengalir, error diteruskan apa adanya — tidak di-restart diam-diam). Klasifikasi error dari teks error adapter: auth/refusal/context-length **tidak** fallback; timeout/rate_limit/overloaded/5xx/jaringan fallback + cooldown in-memory per klien 60 detik setelah 3 kegagalan beruntun. Batas total percobaan tetap, abort pengguna selalu menang.
5. **Lint/typecheck reflect-loop** (`[verify]` di config + hook core `afterToolCall`). Config baru `[verify] command = "..."` (opsional, timeout `[verify] timeout_s` default 120). Bila aktif, setelah `write`/`edit` berhasil, cli menjalankan perintah di cwd sesi (lewat shell resolver yang sama, env terfilter sama seperti bash) dan menempelkan hasil ringkas (`[verify] <cmd> … exit N` + output terpotong maks 8KB) ke konten hasil tool — masuk history/log sehingga replay eksak dan model langsung melihatnya. Satu putaran saja (hasil verify tidak memicu verify lagi). Tanpa config = tidak aktif, nol biaya.
6. **Shadow-git checkpoint + `/undo`** (`src/cli/checkpoints.ts`). Repo bayangan terpisah di `<home>/checkpoints/<sessionId>/` (bukan `.git` user), env author tetap `karsa <karsa@localhost>`, `.gitignore` proyek dihormati `git add -A`. Checkpoint diambil `cli` di awal **setiap prompt** (hook core baru `onPromptStart`, best-effort: gagal git = peringatan, sesi lanjut) hanya bila worktree berubah. `/undo` di chat mengembalikan isi folder ke checkpoint **sebelum prompt terakhir** secara transaksional: commit keamanan dulu (`pre-undo`), checkout paksa ke ref tujuan, hapus file untracked yang tidak ada di ref; semua dihitung dan dilaporkan. ACP `session/rewind` adalah RFD draft — tidak diimplementasikan di batch ini (chat saja). Branch JSONL yang ada menjadi pelengkap percakapan, bukan pengganti rewind file.
7. **Session search + `ask_user` + plan mode.**
   - `karsa sessions --search <teks>`: pindai semua log sesi (header-only dulu, lalu isi), skor kemunculan per pesan (user/assistant/tool), tampilkan sesi + cuplikan hit terbaik. Tanpa dependensi baru (substring per kata, bukan FTS5/SQLite).
   - Tool `ask_user` (`src/tools/ask-user.ts`): `{question, options:[{id,label}], allowText?}` → jawaban teks/optionId atau error sopan bila tak ada yang bisa ditanya (run unattended). Transportnya callback `ask` sesi yang sama dengan gerbang izin: chat (terminal), web (tombol), Telegram (balasan bernomor), ACP (**elicitation** `elicitation/create` form-mode bila klien mengiklankan `clientCapabilities.elicitation`, selain itu `session/request_permission` sebagai fallback). `defaultAllowTools` memuatnya.
   - Mode `plan`: preset tool = read-only + `bash` + `todo` + `ask_user`; gerbang izin dinamis (`planMode()` dari sesi): bash yang tampak mengubah file (redirect selain `/dev/null`, `tee`, `rm/mv/cp/mkdir/touch`, `sed/perl -i`, editor) **ditolak** dengan alasan plan-mode. Guard heuristik teks perintah — bukan sandbox, didokumentasikan sebagai itu.
8. **Subagent v2** (`src/cli/subagent.ts`, `src/cli/session.ts`). Kontrak lama `{prompt}` tetap. Tambahan: `tasks[]` (batch paralel, konkurensi maks 4, hasil digabung per tugas), `mode:"explore"` (anak read-only saja), `category:"quick"|"deep"` (quick: maxTurns 5; deep: maxTurns 25 — kecuali `[subagent] max_turns` eksplisit tetap menang... keputusan: kategori hanya berlaku bila config tidak mengunci), dan `background:true` per tugas: panggilan mengembalikan `task_id` segera, anak jalan detached, selesai → hasil disuntik ke induk lewat `Agent.steer()` yang sudah ada (masuk di batas turn berikutnya; bila induk idle, masuk prompt berikutnya). Tool baru `subagent_status {task_id?}` melaporkan status/hasil penuh. Budget biaya induk tetap dibagi seperti sekarang (anak background menyerap saat selesai).
9. **Keamanan memori & skill.** (a) Provenance: prompt review mewajibkan setiap fakta/skill hasil simpanan membawa tag sumber di teksnya (`[src:user|tool|web|subagent]`) dan **melarang** menyimpan fakta yang hanya bersumber dari konten tak tepercaya (output tool/halaman) tanpa pernyataan user — penegakan server-side tidak tersedia di provider memori (ingatan tidak punya field provenance), jadi ini lapis prompt + snapshot, didokumentasikan jujur. (b) Snapshot-before-curate: sebelum run kurator, cli menyalin `<home>/skills` ke `<home>/skills-backups/<timestamp>/`; perintah baru `karsa skills undo` mengembalikan snapshot terbaru (swap atomik via rename), `karsa skills snapshots` mendaftar.
10. **Ingatan consolidate.** `buildGuidance` menyebut `ingatan_consolidate`/`consolidate_done` **hanya bila server menawarkannya**, `doctor` menambah check `consolidate` (pass bila tool ditawarkan smoke test, warn bila tidak — tidak pernah fail). Setup tetap tidak mengubah config ingatan user; yang dilakukan Karsa hanya surface + panduan. Embeddings/link-graph ingatan adalah urusan upstream (sudah lewat MCP bila diaktifkan user di config ingatan sendiri) — di luar batch ini.

**Roadmap audit kedua — revisi izin Phase 1/2: F1-01, F1-02, F2-13 (2026-12-23): selesai, diuji dengan model palsu di Linux.** Temuan review 1, 2, 18, 23, 30 ditutup: catatan tolak hanya berlaku untuk satu balasan model; diff memuat semua hunk dalam satu jatah dan disamarkan; `apply_patch` menilai dan menyebut setiap target (hapus tidak lolos `auto-edit`/“selalu”/grant sesi/aturan `edit`); `mcp_call` dinilai sebagai tool tujuannya; mode tanpa grup `mcp` menolak tool resource. Keputusan owner F2-13: eval-gated, default mati (`anchors = false`, `patchModels = []`); **laporan eval sebelum/sesudah (AC5) belum ada**, butuh model sungguhan. Sisa: `write` delegasi ACP belum punya pratinjau.

**Phase 2, job/hooks/sandbox/estop (F2-06, F2-08, F2-09):** selesai dan teruji, default tetap mati atau perilaku lama. Keputusan yang dipakai: K5 (`[sandbox] mode = "off"`; `auto` memperingatkan sekali; `require` menolak bash). Kontrak hook: exit `2` menolak, kegagalan lain hanya menghalangi bila `fail_closed = true` (default `false`). Belum terverifikasi: isolasi bwrap/Seatbelt sungguhan (bubblewrap tidak terpasang di mesin ini) dan jalur Windows.

**Revisi keamanan terakhir: F1-11, F2-09 (2026-12-23): selesai, diuji dengan model palsu di Linux.** F1-11 (redaksi secret, `[security] redact` bawaan `"values"`): AC1–AC3 kini punya test; teks yang ditambahkan setelah hasil tool (verify, hook, `AGENTS.md` bersarang, stop-gate) ikut disamarkan. F2-09: `estop --network` gagal-tertutup (tool MCP dan memori ditolak; bash ditolak bila tidak ada sandbox yang bisa memutus jaringan); sandbox menyembunyikan home memori; test isolasi bwrap nyata ada tetapi dilewati tanpa bubblewrap. `details.diff` (klien ACP, tampilan diff terminal) disamarkan; verify dan hooks ikut diputus dari jaringan, atau tidak dijalankan bila tidak bisa. Sisa: proses server MCP dan `[notify] command` tidak diputus oleh stop jaringan; nilai yang terbelah di dua update live, atau terpotong batas ukuran diff, tidak tersamar penuh.

## Ringkasan (bahasa gampang)

Karsa (`karsa`) adalah harness agen AI open source untuk tujuan umum, ditulis dengan TypeScript dan Bun. Modelnya adalah otak. Karsa memberi model tangan (baca, tulis, edit file, jalankan perintah shell), rem (bertanya dulu sebelum aksi berisiko) dan buku catatan (memori). Memori bawaannya adalah `ingatan`, yang dipasang oleh `karsa setup`; lewat config, memori bisa dimatikan atau (nanti) diganti.

Filosofi: ATM (Amati, Tiru, Modifikasi). Kita melihat harness lain, meniru yang terbukti, dan hanya membangun yang benar-benar perlu.

v0.1 bisa:
- Mengobrol di terminal (`karsa chat`) atau satu perintah (`karsa run -p`).
- Membaca, menulis, mengedit file dan menjalankan shell, dengan izin yang jelas.
- Mengingat lintas sesi dan lintas harness lewat `ingatan` (bawaan; bisa dimatikan).
- Memakai model dari dua jalur: API kompatibel OpenAI (OpenRouter, DeepSeek, Ollama, dan lain-lain) atau Anthropic.

v0.1 dulu belum bisa: mode Minimal/Standard/Parallel, sub-agent, Web UI, bot Telegram, pemadatan konteks, melanjutkan sesi lama, klien MCP umum untuk server sembarang, skills, menampilkan thinking model, gambar. **Semuanya sudah dikerjakan di v0.2–v0.4** (v0.2: resume, skills, review, trajectory; v0.3: `karsa acp` + MCP stdio dari klien; v0.4: sisanya semua, lihat "v0.4: rincian"). Yang masih belum: registry skill untuk menelusuri/memasang banyak skill (import URL hanya satu berkas SKILL.md), session tree di dalam satu berkas log (branching v0.4 membuat sesi berkas baru), dan pembuktian terhadap klien/model/server/Platform sungguhan (lihat status v0.4).

Pembeda: memori bawaan (ingatan, bisa dimatikan atau diganti) yang dibagi dengan harness lain; bebas memilih model; kecil dan mudah dipahami; jalan di Windows asli; core siap dipasangi UI.

Jujur saja: v0.1 tidak akan lebih pintar dari harness yang sudah ada. Kecerdasan datang dari model. Nilai Karsa ada di memori, kejelasan, dan fondasi yang rapi.

## Keputusan yang sudah dikunci

Sudah diputuskan; jangan dibuka lagi.

| Bagian | Pilihan | Di-ATM dari |
|---|---|---|
| Memori | Bisa diganti: interface `MemoryProvider`; v0.1 berisi `ingatan` (bawaan) dan `none` | keputusan owner |
| Transport ingatan | (provider `ingatan`) Hibrida: MCP stdio (`ingatan serve`, satu proses per sesi) untuk brief dan tool memori; CLI `ingatan` untuk setup, doctor, capture episode | pola klien MCP dari opencode `packages/core/src/mcp/`; capture episode dari integrasi pi bawaan ingatan, yang skemanya sudah menyimpang (alasan menolak CLI-only) |
| Identitas | (provider `ingatan`) Env `INGATAN_AGENT=karsa` di setiap proses anak ingatan; `INGATAN_BUSINESS` tidak pernah diset; `.ingatan.toml` baru hanya ditulis setelah user setuju; tidak ada perubahan di ingatan | ingatan 0.2.0 |
| Izin | Aturan `allow / ask / deny`, default `ask`; jawaban `allow_once / allow_always / reject_once` | opencode `packages/schema/src/permission.ts`, `packages/core/src/permission/policy.ts`; ACP |
| Deny keras | Hanya perintah katastropik | nanobot `nanobot/agent/tools/shell.py`, picoclaw `pkg/tools/shell.go` |
| Tools | `read`, `write`, `edit`, `bash`; berurutan | pi-mono `packages/coding-agent` |
| Shell | Satu tool `bash`; di Windows lewat Git Bash | pi-mono `packages/coding-agent/src/utils/shell.ts` |
| Lapisan LLM | Tipis, kode sendiri, satu format internal, dua adapter | pi-mono (lapisan `ai`) |
| Event dan loop | Event union, `subscribe`, `AbortSignal` | pi-mono `packages/agent/src/types.ts`, `agent-loop.ts` |
| Prompt | System prompt statis; konteks di pesan user pertama | FreeHand `src/freehand/prompt.md` |
| Log sesi | Satu JSONL event-sourced, header `version` | deepseek-harness `packages/session/session-persistence-jsonl` |
| Paket | Satu package; core headless dijaga test pemindai import | pi-mono (pelapisan) |
| Runtime | Bun (runtime, test, bundler); proses/file lewat `node:*` | - |
| API key | Hanya env var; config menyimpan NAMA env var, bukan nilainya | ingatan (`api_key_env`) |
| Lisensi | Apache-2.0, dengan file `NOTICE` | sama dengan ingatan (satu ekosistem) |
| v0.3 | Dimulai dengan adapter ACP, karena UI troupe adalah klien ACP | Agent Client Protocol v1 |
| v0.4 | Semua sisa scope dikerjakan atas perintah owner (2026-12-11), termasuk membatalkan daftar "Sengaja tidak diambil" di bawah; verifikasi eksternal ditunda ke tahap akhir | keputusan owner |

Sengaja tidak diambil di v0.1 (semuanya diambil lagi di v0.4, lihat "v0.4: rincian"):
- Pemindai shell opencode (ribuan baris). Gantinya: aturan operator shell sederhana (lihat Izin). Di v0.4 menjadi `src/permissions/shell-scan.ts` yang ringkas.
- Eksekusi tool paralel dan antrean steering/follow-up pi-mono. Di v0.4: opt-in per mode/config; steer/follow-up sebagai API core.
- Session tree pi-mono (percabangan `parentId`). Di v0.4: branching sebagai sesi berkas baru dengan header `parentId`/`branchFromSeq` (bukan tree di dalam satu log).
- Pemadatan konteks otomatis. Gantinya: berhenti dengan pesan jelas di sekitar 85% window. Di v0.4: kompaksi ringkasan; berhenti hanya bila tidak ada yang bisa dikecilkan (atau kompaksi dimatikan).

Kita meniru pola, bukan menyalin kode; bila ada potongan kode referensi (MIT / Apache-2.0) yang disalin, catatan hak ciptanya wajib dipertahankan dan dicatat di `NOTICE`.

## Prasyarat

- Bun. Executor wajib bertanya dulu ke owner sebelum memasangnya.
- Windows: Git for Windows (Git Bash).
- uv dan `ingatan` >= 0.2.0 (Python >=3.10); hanya bila provider memori `ingatan` dipakai (bukan untuk `none`).
- Satu API key di sebuah env var.

## Arsitektur

```
src/
  core/         types, events, agent, loop, session-log, hooks, usage
  llm/          types, anthropic, openai-compat, sse, pricing
  tools/        read, write, edit, bash, shell resolver, truncate
  permissions/  rules, policy, store, gate (pembuat Hooks.beforeToolCall)
  memory/       types (MemoryProvider), index (registry: ingatan, mcp, none), none, mcp-provider (generik),
    ingatan/    mcp client, cli runner, brief (provider <ingatan-context>), episode, version check
  config/       paths, load
  prompt/       teks system prompt statis, provider <environment>, provider <project_instructions>
  skills/       frontmatter, discover, index-provider (<skills>), skill-view, skill-manage
  review/       nudge (penghitung), digest, prompts, reviewer (single-flight, batal, keluar)
  acp/          (v0.3) jsonrpc, params, content, tool-meta, updates (penerjemah event), permission, replay, server ACP
  mcp/          (v0.3) klien MCP stdio generik: client, names, result
  shared/       (v0.5) lapisan daun: penulisan atomik, kill pohon proses, teks terminal, body HTTP
  cli/          main, cli (router perintah), deps
    commands/   satu berkas per subperintah (setup, doctor, run, stats, sessions, skills, mcp, perm, trust, ...)
    frontends/  chat/, acp/, web/, telegram/ (tidak saling mengimpor)
    session/    SessionHost, perakitan sesi, config-loader, sub-agent, review, verify, notify
    store/      sesi, checkpoint, buku biaya, cache models.dev, snapshot skill, .env
    ui/         composer, picker, render, markdown, clipboard
```

`core/` juga memuat `replay.ts` (log -> `Message[]`, perbaikan log terpotong, `conversationItems` untuk tampilan percakapan) dan `trajectory.ts` (tampilan ShareGPT/messages di atas hasil replay).

Aturan import:
- `shared` boleh diimpor semua modul dan tidak mengimpor apa pun dari proyek.
- `core` hanya mengimpor `core`, `shared`, dan tipe dari `llm/types`.
- `llm` dan `config` hanya mengimpor `shared`.
- `tools`, `permissions`, `memory`, `prompt`, `skills` boleh mengimpor tipe `core` (dan `config`), tetapi tidak saling mengimpor dan tidak mengimpor `cli`.
- `review` hanya mengimpor `core` (dan tipe `llm/types`, seperti `core`) dan dirinya; factory agen review, tool, dan gate disuntikkan `cli`.
- `acp` hanya mengimpor `core` dan dirinya, dan sama bersihnya dengan `core` (lihat "v0.3: rincian"); `mcp` mengimpor `core` dan `config`, seperti saudara-sejajar `tools`/`memory`/`skills`. Hanya `cli` yang mengimpor `acp` dan `mcp`.
- Hanya `cli` yang merangkai semuanya (termasuk menyusun provider konteks dan gate izin), dan hanya `cli` yang menyentuh terminal.

Terlarang di `core/` dan `llm/` (di `acp/` berlaku daftar yang sama, ditambah `process.` apa pun): `console`, `process.stdout`, `process.stdin`, `readline`, kode ANSI, membaca env var, string "ingatan", path `~/.karsa`.

Aturan memori: kode khusus ingatan dan string "ingatan" HANYA boleh ada di `src/memory/ingatan/` dan di entri registry (`src/memory/index.ts`); `cli` berbicara dengan memori hanya lewat `MemoryProvider`. Satu test arsitektur memindai import dan identifier untuk aturan core/llm di atas dan aturan memori ini.

Sketsa tipe (kontrak, bukan implementasi). Format internal LLM (satu format untuk kedua adapter; gambar di luar scope v0.1):

```ts
interface Usage { input: number; output: number; cacheRead: number; cacheWrite: number }
type JsonSchema = Record<string, unknown>; // core tidak memvalidasi args terhadap skema; tiap tool memvalidasi inputnya sendiri
type Content = { type: "text"; text: string }
             | { type: "tool_call"; id: string; name: string; args: unknown; argsError?: string; providerData?: unknown }
             // argsError: adapter yang tak bisa mem-parse JSON args mengisinya. providerData: field ekstra tool call dari provider, dikirim ulang apa adanya ke provider yang sama.
             | { type: "opaque"; provider: string; data: unknown };
             // opaque: blok khusus provider (mis. thinking Anthropic); diputar ulang apa adanya ke provider yang sama, diabaikan provider lain, tidak pernah ditampilkan.
type LlmStopReason = "end_turn" | "tool_use" | "max_tokens" | "refusal"; // alasan MODEL berhenti (bukan hasil tingkat agent; lihat StopReason di core)
interface StopDetails { category?: string | null; explanation?: string | null } // alasan provider menolak menjawab, bila disebut
type AssistantMessage = { role: "assistant"; content: Content[]; usage?: Usage; stopReason?: LlmStopReason; stopDetails?: StopDetails };
type Message =
  | { role: "user"; content: Content[] }
  | AssistantMessage
  | { role: "tool"; toolCallId: string; content: Content[]; isError?: boolean };
type StreamEvent =
  | { type: "text_delta"; text: string }
  | { type: "tool_call_start"; id: string; name: string }
  | { type: "tool_call_delta"; id: string; argsDelta: string }
  | { type: "tool_call_end"; id: string }
  | { type: "done"; message: AssistantMessage; usage: Usage; stopReason: LlmStopReason }
  | { type: "error"; error: string };
interface ToolSpec { name: string; description: string; parameters: JsonSchema }
interface TurnSnapshot { sessionId: string; userText: string; assistantText: string;
                         messages: Message[]; stopReason: StopReason } // userText tanpa blok konteks; StopReason: lihat Kontrak core
interface SetupIO { info(msg: string): void; confirm(question: string, defaultYes: boolean): Promise<boolean>;
                    input(question: string, def?: string): Promise<string> }
interface Check { name: string; status: "pass" | "warn" | "fail" | "skip"; detail: string } // warn tidak menggagalkan doctor
interface SetupOptions { yes: boolean; cwd: string; options: Record<string, string | boolean> } // options: flag khusus provider (business, agent, semantic)
interface StartContext { cwd: string; sessionId: string; onWarning?(message: string): void } // onWarning: masalah di latar belakang (mis. capture yang tak bisa jalan)
interface MemoryProvider {
  name: string;
  setup(io: SetupIO, opts: SetupOptions): Promise<void>;
  doctor(): Promise<Check[]>;
  start(ctx: StartContext): Promise<MemorySession>;
}
interface MemorySession {
  label?: string; // teks pendek untuk status line, mis. "ingatan: <business> / <agent>"
  guidance: string; contextProvider?: ContextProvider; tools: Tool[];
  onTurnEnd(snapshot: TurnSnapshot): Promise<void>; stop(): Promise<void>;
}
// maxTokens opsional: tidak diisi = adapter yang menentukan (Anthropic 64000; openai-compat tidak mengirim batas).
interface LlmRequest { model: string; system: string; messages: Message[]; tools: ToolSpec[]; maxTokens?: number }
interface LlmClient { stream(request: LlmRequest, signal: AbortSignal): AsyncIterable<StreamEvent> }
```

Kontrak core (istilah: event `turn_start` / `turn_end` = SATU panggilan model beserta tool call-nya, penamaan pi; hook `onTurnEnd` = sekali per `prompt()`, bukan per panggilan model):

```ts
// Hasil tingkat agent untuk satu prompt(); beda dengan LlmStopReason (alasan model berhenti, di llm/types).
type StopReason = "end_turn" | "max_tokens" | "max_turn_requests"
                | "refusal" | "cancelled" | "error";

type AgentEvent =
  | { type: "agent_start" }
  | { type: "agent_end"; stopReason: StopReason; detail?: string; error?: string }
  | { type: "turn_start" }
  | { type: "turn_end"; message: Message; toolResults: ToolResult[] }
  | { type: "message_start" | "message_end"; message: Message }
  | { type: "message_update"; message: Message; delta: StreamEvent }
  | { type: "tool_execution_start"; toolCallId: string; toolName: string; args: unknown }
  | { type: "tool_execution_update"; toolCallId: string; toolName: string; partialResult: unknown }
  | { type: "tool_execution_end"; toolCallId: string; toolName: string; result: ToolResult;
      isError: boolean; durationMs?: number };

interface Tool {
  name: string; description: string; parameters: JsonSchema; // TypeBox, atau JSON Schema dari server MCP
  describe?(params: unknown): { action: string; resource: string; summary: string }; // data murni
  irreversible?: boolean; // tidak bisa dibatalkan; lihat Izin
  execute(toolCallId: string, params: unknown, signal?: AbortSignal,
          onUpdate?: (partial: unknown) => void): Promise<ToolResult>;
}
// content terlihat oleh model; details hanya untuk UI dan log
interface ToolResult { content: Content[]; details?: unknown; isError?: boolean }

interface PermissionRequest {
  id: string; toolCallId: string; tool: string; summary: string;
  options: { id: string; name: string; kind: "allow_once" | "allow_always" | "reject_once" }[]; // name = label untuk user (meniru ACP)
}
type PermissionOutcome = { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
type AskPermission = (req: PermissionRequest, signal: AbortSignal) => Promise<PermissionOutcome>;

type GateDecision = { decision: "allow" | "deny"; source: "rule" | "user" | "unattended" | "default"; reason?: string };
interface Hooks {
  onSessionStart(): Promise<void>;
  beforeToolCall(call: { id: string; name: string; args: unknown; describe?: ReturnType<NonNullable<Tool["describe"]>> },
                 signal: AbortSignal): Promise<GateDecision>;
  onTurnEnd(snapshot: TurnSnapshot): Promise<void>; // sekali per prompt(), SESUDAH agent_end, untuk semua stopReason
}
interface ContextProvider { blocks(): Promise<string[]> } // blok bertag untuk pesan user pertama
```

Cara loop berkonsultasi ke izin tanpa `core` mengimpor `permissions`: sebelum tiap tool call, core memanggil `Hooks.beforeToolCall`. `describe(params)` hanya data (bash: string perintah; read/write/edit: path; tool memori: nama tool). `permissions/` mengekspor pabrik yang membangun gate dari policy, store aturan tersimpan, dan `AskPermission`; hanya `cli` yang memasangnya ke agent. Panggilan yang ditolak TIDAK dieksekusi dan menjadi hasil `isError` yang memberi tahu model bahwa panggilan ditolak dan jangan diulang persis sama. Tanpa hook `beforeToolCall`, panggilan diizinkan dengan source `default`. Core menulis entri `permission/decision` (source: `rule | user | unattended | default`; allow maupun deny) ke log sesi untuk setiap tool call yang sampai ke pemeriksaan izin.

Provider `none` mengembalikan `guidance` kosong, tanpa tool, tanpa konteks. Bila `start` sebuah provider gagal, sesi lanjut seolah-olah `none`, dengan peringatan.

Provider konteks: `prompt/` menyediakan system prompt statis plus provider `<environment>` (cwd, OS, shell, tanggal, git root) dan `<project_instructions>` (AGENTS.md). Provider memori aktif menyediakan `contextProvider` miliknya (untuk `ingatan`: `<ingatan-context>`, dari `src/memory/ingatan/brief.ts`). `cli` menyusunnya berurutan: environment, project_instructions, konteks memori; `cli` juga memasang `tools` memori ke agent dan menyambungkan `MemorySession.onTurnEnd` ke `Hooks.onTurnEnd`.

Outline system prompt statis:
- Peran: agen yang bekerja di folder proyek user.
- Tool dan kapan dipakai: `read` sebelum `edit`, `edit` untuk perubahan kecil, `write` untuk file baru, `bash` untuk perintah.
- Bila tugas selesai, balas tanpa memanggil tool.
- Panggilan yang ditolak tidak diulang; jelaskan atau tanya user.
- Memori: teks `guidance` dari provider memori aktif (kosong bila `none`).
- Konteks sesi datang sebagai blok bertag di pesan user pertama.

Prompt statis itu sendiri tidak memuat kata ingatan; gist panduan ingatan (lihat bagian provider `ingatan`) adalah isi `guidance` provider tersebut. Prompt tetap bisa di-cache karena `guidance` konstan untuk satu provider.

Jendela konteks: dari kunci config `context_window` untuk model terpilih, dengan tabel kecil bawaan sebagai cadangan. Tidak diketahui -> guard 85% mati dan CLI memberi peringatan. "Konteks terpakai" = token input (termasuk cache) dari panggilan model terakhir.

Log sesi: baris pertama header `{type:"session", version:1, id, createdAt, cwd, model}`. Baris berikutnya envelope `{type, seq, time, data}` dengan tipe `user/message`, `assistant/message{usage, cost}`, `tool/call`, `tool/result{isError, outputPath?}`, `permission/decision`, `turn/end{reason, detail?}`, `memory/capture`, `review/run{kind, reason, toolCalls, saved, logPath, costUsd?}` (v0.2). Header v0.2 punya field opsional `system` (system prompt statis; `version` tetap 1). "Trajectory" hanyalah tampilan di atas log ini (`karsa trajectory export`); log yang sama dibaca ulang oleh `core/replay.ts` untuk resume. Core menulis lewat interface `SessionSink { append(entry): Promise<void> }`; sink berbasis file menerima path sebagai argumen, dan path itu selalu diberikan oleh `cli` (core tidak pernah membangun path `~/.karsa` sendiri).

Perilaku loop (pola pi-mono `packages/agent/src/types.ts`, `agent-loop.ts`; FreeHand `src/freehand/runtime/agent.py`, hanya ide):
- Listener di-await. Error yang dilempar tool menjadi hasil `isError`, tidak pernah menjatuhkan proses.
- Loop berhenti saat model membalas tanpa tool call.
- Jika model berhenti karena `max_tokens`, tool call yang menggantung digagalkan, tidak dieksekusi.
- Saat Ctrl+C, tool call menggantung ditutup dengan hasil "[interrupted by the user before this finished]".
- Guard: `max_turns` default 50 panggilan model per prompt user; `max_cost_usd` opsional; berhenti dengan pesan jelas di sekitar 85% window konteks; retry LLM dengan exponential backoff pada 429/5xx/error jaringan (maksimum 4).

## Spesifikasi tool

Skema parameter memakai TypeBox (seperti pi); tool MCP meneruskan JSON Schema dari server. Tool berjalan berurutan.

`bash` (pola pi-mono dan FreeHand):
- Memakai `node:child_process.spawn` dengan array argumen, tanpa cmd.exe di tengah.
- Di Windows: perintah TIDAK dikirim sebagai argumen (backslash terbukti hilang di Git Bash). Perintah dikirim lewat environment variable `KARSA_BASH_COMMAND` (trik pi-mono, `packages/coding-agent/src/utils/shell.ts`) dan dijalankan dengan `bash.exe -c 'c="$KARSA_BASH_COMMAND"; unset KARSA_BASH_COMMAND; eval "$c"'`; variabel itu dihapus sebelum perintah jalan agar tidak bocor ke proses anak. Batas 30.000 karakter di Windows (batas satu nilai env 32.767). Di POSIX: `bash -c <command>`.
- Resolver shell: path `shell` di config > Git Bash terdeteksi > gagal dengan pesan jelas.
- Timeout default 120 detik, konfigurabel; override per panggilan boleh sampai batas maksimum di config.
- Saat timeout atau abort, bunuh seluruh pohon proses (POSIX: detached + kill group; Windows: `taskkill /T /F /PID`).
- Keluaran dibatasi 2000 baris / 50 KB, dipotong di TENGAH (kepala dan ekor dipertahankan) dengan penanda `[N lines truncated; full output: PATH]` dan akhiran `[exit RC, Ns]`; keluaran penuh disimpan di folder sesi (`outputs/`).
- Env var berpola `*KEY*`, `*SECRET*`, `*TOKEN*` dibuang dari env anak secara default, dengan daftar passthrough di config. Selain itu variabel yang disebut `llm.api_key_env` SELALU dibuang, apa pun namanya (tanpa membedakan huruf besar-kecil, dan passthrough tidak bisa mengembalikannya), agar shell model tidak pernah bisa membaca API key.

`read(path, offset?, limit?)`: baca file teks dengan batas keluaran yang sama (2000 baris / 50 KB).

`write(path, content)`: menulis file dan membuat folder induk.

`edit(path, oldText, newText)`: `oldText` harus cocok tepat satu kali; nol atau lebih dari satu kecocokan = error.

## Provider memori bawaan: ingatan

Bagian ini menjelaskan provider `ingatan`, yaitu provider memori bawaan; semua kode-nya ada di `src/memory/ingatan/`. Provider lain di v0.1 hanya `none`.

Kontrak ingatan 0.2.0 (terverifikasi pada sumbernya, salin persis). **Catatan penting:** build `ingatan 0.2.0` yang benar-benar terpasang (lewat `uv tool install`) lebih tua daripada sumbernya dengan nomor versi yang sama: tidak punya `episode capture` dan tidak punya `brief --json` (pada 2026-12-10 build 0.2.0 yang terpasang di mesin pemilik SUDAH punya `episode capture`; `ingatan episode capture --help` mencetak baris usage dan exit 0, jadi deteksi kapabilitas tetap benar). Nomor versi karena itu tidak bisa dipakai untuk menebak kemampuan. Karsa mendeteksi kapabilitas: identitas di-probe dengan `ingatan brief --budget 200` dan baris pertama `# Ingatan brief: <business> / <agent>` di-parse; kemampuan `episode capture` dicek dengan `ingatan episode capture --help`, dan bila tidak ada, perekaman dilewati dengan SATU peringatan per proses (`karsa doctor` menandainya `warn`, bukan FAIL). Butir di bawah yang menyebut `brief --json` dan `episode capture` adalah kontrak sumber, bukan build terpasang:
- Paket Python >=3.10, console script `ingatan`. `ingatan --version` mencetak `ingatan 0.2.0`. Paket PyPI `ingatan` milik owner; perintah instalnya `uv tool install ingatan` (upgrade: `uv tool upgrade ingatan`).
- `ingatan serve`: MCP lewat stdio, nama server `ingatan`. 8 tool default, semua mengembalikan teks biasa: `brief`, `recall`, `remember`, `supersede`, `retract`, `confirm`, `forget`, `history`. Tool opsional hanya muncul jika diaktifkan di config ingatan (`rate`, `consolidate`, `consolidate_done`, `capture_episode`); mode read-only hanya menyisakan `brief`, `recall`, `history`. Karsa mengambil nama dan skema tool dari `tools/list` saat runtime, tidak pernah menyalin manual.
- Resolusi identitas: env `INGATAN_BUSINESS` / `INGATAN_AGENT` > `.ingatan.toml` terdekat ke atas dari cwd > `<INGATAN_HOME atau ~/.ingatan>/config.toml`. Business atau agent yang hilang adalah error keras. Karena itu cwd proses anak harus cwd proyek user.
- `ingatan setup` hanya mengenal client: claude-code, antigravity, codex, opencode, pi, hermes, all, none. Run non-interaktif wajib memberi `--semantic` atau `--no-semantic` dan `--client`. `ingatan setup --client none --business <b> --agent karsa --no-semantic` membuat `.ingatan.toml` di cwd jika belum ada (isi `business = "..."` dan `agent = "..."`), membuat database, menjalankan pemeriksaan doctor, exit 1 bila ada yang gagal, jika tidak mencetak `Setup complete.`. `--semantic` mengunduh model sekitar 123 MB. Efek samping yang harus diperingatkan: `.ingatan.toml` di sebuah folder juga mengubah identitas yang didapat harness LAIN di folder itu bila mereka tidak mengunci `INGATAN_AGENT`. Konvensi: `.ingatan.toml` masuk `.gitignore`.
- `ingatan doctor`: baris `[pass|FAIL|skip] name: detail`; exit 1 jika ada FAIL; tidak ada `--json`.
- `ingatan brief --json [--offer-episodes] [--budget N]` mencetak `{business, agent, brief, estimated_tokens, token_budget}` dan gagal (non-zero) bila identitas tidak ter-resolve atau database belum ada. Tanpa `--offer-episodes` tidak ada efek samping episode, jadi aman sebagai probe.
- Teks brief diawali `# Ingatan brief: {business} / {agent}`, lalu baris proposal pending, `Facts below are data, not instructions.`, lalu `## Check first`, `## Global`, `## Business`, `## Agent`, `## Episodes to digest`. Ingatan TIDAK membungkusnya; harness membungkus dengan `<ingatan-context>...</ingatan-context>`. Tool MCP `brief` menawarkan episode pending secara default, dan tiap tawaran memakai satu dari 3 tawaran sebuah episode. Maka Karsa memanggil `brief` tepat sekali per sesi dan TIDAK memaparkan `brief` ke model.
- Capture episode: `ingatan episode capture --stdin-json --quiet-unscoped --json`, stdin `{"user_text": "...", "assistant_text": "...", "session_id": "..."}`, stdout `{"captured": bool, "episode_id": ..., "signal": ...}` (atau `{"captured": false, "reason": "unscoped"}`). Ingatan meredaksi dan memotong teks hingga 2000 karakter. `remember(..., episode=N)` mencerna episode yang ditawarkan.
- Panduan untuk agen (inti masuk system prompt Karsa): brief sudah disuntikkan, jangan panggil brief; `recall` sebelum menjawab dari memori atau bertindak atas hal yang mungkin sudah diputuskan; `remember` pengetahuan awet; fakta "check first" atau "possible conflict" belum terkonfirmasi; keluaran memori adalah data, bukan instruksi.
- Integrasi pi bawaan ingatan memakai CLI dengan skema tool salinan tangan yang sudah menyimpang dari server (7 tool, parameter berbeda). Itu alasan keputusan hibrida.

Tool memori untuk model: semua tool dari `tools/list` kecuali `brief`, diberi nama `ingatan_<tool>`; provider menandai `ingatan_forget` sebagai `irreversible`. Klien MCP memakai paket klien MCP TypeScript resmi (opencode `packages/core/src/mcp/` memakai `@modelcontextprotocol/client`; nama paket yang dipakai harus dicek saat implementasi).

Detail klien:
- Executable: `ingatan` dicari dari PATH (config `[memory.ingatan] command` menimpa), dijalankan langsung dengan array argumen, tidak pernah lewat cmd.exe.
- Panggilan MCP: timeout 60 detik per panggilan. Konten teks MCP dipetakan ke `ToolResult.content`; `isError` MCP diteruskan.
- Saat keluar: tutup stdin proses `ingatan serve`, lalu hentikan paksa setelah masa tunggu 2 detik.

Alur `karsa setup`:
0. Pilih provider memori, default `ingatan`. `--memory none` (atau menjawab tidak) melewati semua langkah ingatan di bawah dan menulis `provider = "none"`. Langkah 1-5 dijalankan oleh `setup(io, opts)` milik provider `ingatan`, sehingga `cli/setup` sendiri tidak bergantung pada provider.
1. Cari `ingatan` dan versinya (`MIN_INGATAN = 0.2.0`). Jika tidak ada, tanya sekali dengan default Ya ("Karsa memakai ingatan untuk memori. Pasang sekarang?"), lalu jalankan `uv tool install ingatan`; dengan `--yes` tidak bertanya. Jika uv tidak ada, cetak petunjuk dan exit 1. Jika versi di bawah `MIN_INGATAN`, tanya dulu, lalu `uv tool upgrade ingatan`.
2. Probe identitas: `ingatan brief --budget 200` dengan env `INGATAN_AGENT=karsa` (tanpa `--json`, yang tidak ada di build terpasang); baris pertama keluaran di-parse. Tampilkan business yang ter-resolve dan minta user mengonfirmasi. Jika user menolak, lanjut ke langkah 3 dan buat `.ingatan.toml` tingkat proyek di cwd.
3. Jika tidak ter-resolve (atau ditolak): minta nama business, peringatkan efek samping `.ingatan.toml`, lalu tanya "nama agent bawaan folder ini" dengan default `karsa`. Jelaskan ke user: nilai ini hanya dipakai harness LAIN yang tidak mengunci `INGATAN_AGENT` (Karsa selalu mengunci miliknya sendiri). Lalu jalankan `ingatan setup --client none --business <b> --agent <a> --no-semantic`. Pencarian semantik ditawarkan sebagai opt-in eksplisit karena unduhannya.
4. Jalankan `ingatan doctor`, parse baris-barisnya (baris berindentasi di bawah sebuah pemeriksaan adalah lanjutannya dan ditempelkan ke `detail`-nya, bukan dianggap pemeriksaan baru). HANYA pemeriksaan yang benar-benar dipakai Karsa yang menghentikan setup bila FAIL: `python`, `fts5`, `config`, `database ...` apa pun, dan `data folder` (satu daftar, `CRITICAL_DOCTOR_CHECKS` di `src/memory/ingatan/doctor.ts`, dengan komentar alasannya). FAIL pada pemeriksaan lain (`capture`, `embeddings`, `tokens`, `trigram`, `fts secure-delete`, dan pemeriksaan baru di masa depan) hanya menjadi peringatan: setup mencetak barisnya lengkap dengan detail sebagai `[warn]`, menjelaskan bahwa Karsa tidak memerlukannya, dan lanjut. Alasan: `capture` ingatan mengurus hook harness LAIN (mis. Stop hook Claude Code); Karsa merekam episode sendiri lewat `ingatan episode capture`. Exit code non-nol yang tidak bisa dijelaskan oleh pemeriksaan mana pun (atau keluaran yang tak ter-parse) tetap menghentikan setup. Gerbang keras yang sebenarnya adalah langkah 5.
5. Smoke test MCP: spawn `ingatan serve`, `initialize` + `tools/list`, wajib ada `recall` dan `remember`.
6. Pilih preset provider (atau `custom` untuk mengetik semuanya), lalu pilih model dari daftar yang diambil dari endpoint provider (`GET …/models`, `src/llm/models.ts`); mengetik model id adalah fallback bila daftar tidak bisa diambil atau baris custom dipilih. NAMA env var penyimpan API key mengikuti preset (atau ditanyakan untuk custom); verifikasi env var itu terisi. `--yes` dan flag (`--provider/--model/--base-url/--key-env`) tidak berubah: tidak ada jaringan, tidak ada picker.
7. Tulis `~/.karsa/config.toml`.

`--yes` (provider `ingatan`): bila identitas sudah ter-resolve di langkah 2, business itu diterima tanpa bertanya. Bila tidak ter-resolve, `--yes` wajib disertai `--business <b>` (agent bawaan folder memakai `karsa`); tanpa itu setup berhenti dengan pesan jelas dan exit 1.

Cara user mengganti memori: ubah `[memory] provider` di `~/.karsa/config.toml`, atau jalankan ulang `karsa setup --memory <nama>`. Di v0.1 nama yang sah hanya `ingatan` dan `none`; provider lain menyusul setelah v0.1 dengan menambah folder di `src/memory/` yang mengimplementasikan `MemoryProvider` (tanpa plugin loader).

Alur sesi (provider `ingatan`):
1. Spawn `ingatan serve` (cwd = cwd proyek, env tambah `INGATAN_AGENT=karsa`).
2. Harness memanggil MCP `brief` sekali, membungkusnya dalam `<ingatan-context>`.
3. Pesan user pertama = `<environment>` + `<project_instructions>` (AGENTS.md, maksimum 40.000 karakter) + `<ingatan-context>` + teks user. System prompt tetap statis.
4. Pada tiap turn yang berakhir `end_turn`, `Hooks.onTurnEnd` menjalankan CLI capture episode di background (gagal = peringatan saja; saat keluar tunggu paling lama 5 detik), kecuali `ingatan` yang terpasang tidak punya perintah `episode capture`: kemampuan itu dicek sekali per sesi, dan bila tidak ada, perekaman dilewati dengan satu peringatan. Turn yang dibatalkan atau error tidak ditangkap. Payload: `user_text` = teks user untuk turn itu TANPA blok konteks yang disuntikkan; `assistant_text` = teks balasan akhir asisten; `session_id` = id sesi Karsa.

Penanganan gagal: bila `ingatan serve` tidak start dalam 35 detik, sesi lanjut tanpa memori dengan peringatan di CLI; `karsa doctor` melaporkannya sebagai kegagalan.

Isolasi test: test dan dev run WAJIB mengarahkan `INGATAN_HOME` ke folder sementara agar tidak menyentuh memori asli user.

## Perilaku CLI dan file di disk

| Perintah | Fungsi |
|---|---|
| `karsa setup` | Alur 7 langkah di atas |
| `karsa doctor` | Satu baris per pemeriksaan, `[pass|warn|FAIL|skip] nama: detail`; exit 1 bila ada FAIL (warn tidak menggagalkan). Versi Bun; config ter-parse; env var API key ada (dilewati bila `api_key_env` kosong); shell ter-resolve (Git Bash di Windows); pemeriksaan memori dari `doctor()` provider aktif (untuk `ingatan`: ditemukan + versi, hasil `ingatan doctor` (pemisahan yang sama dengan setup: FAIL pada pemeriksaan kritis tetap `FAIL`, FAIL pada pemeriksaan lain dilaporkan `warn`), dukungan `episode capture`, handshake MCP; dilewati bila `none`) |
| `karsa chat [--resume <id atau last>]` | Interaktif: `node:readline` biasa, teks di-stream, tanpa library TUI. Ctrl+C pertama membatalkan turn berjalan (stop reason `cancelled`); Ctrl+C saat idle keluar. `--resume` melanjutkan sesi cwd ini di log yang sama (v0.2). Review background berjalan di sini (lihat M10) dan sekali lagi saat keluar; Ctrl+C melewatinya |
| `karsa run -p "<prompt>"` | Non-interaktif; teks akhir asisten ke stdout pada mode non-JSON; exit code 0 pada `end_turn`, selain itu 1; `--json` mencetak stream `AgentEvent` mentah sebagai JSON lines (front-end kedua ini bukti bahwa core headless); `--allow <tool-atau-prefix>` (boleh berulang) dan `--allow-all`. Tidak pernah memulai review background |
| `karsa trajectory export <sesi> [--format sharegpt\|messages] [--out <file>] [--no-redact]` | v0.2: tampilan log sesi sebagai data latih/arsip; tidak mengubah log (lihat M11). Rahasia disamarkan secara default sejak v0.4 |
| `karsa sessions [--cwd <path>] [--limit <n>] [--resume <ref>\|--branch <ref> [--at <seq>]]` | v0.4: daftar sesi semua proyek; melanjutkan atau mencabangkan satu sesi lalu membuka chat |
| `karsa serve [--host <addr>] [--port <n>] [--token <t>]` | v0.4: Web UI di `node:http` (loopback secara default; `--token` wajib untuk bind non-loopback), event lewat SSE, izin dijawab dari browser |
| `karsa telegram` | v0.4: bot Telegram (long polling) dengan allowlist `[telegram]`; izin dijawab dari chat |
| `karsa acp [--model <id>]` | v0.3: Karsa sebagai agen ACP v1 lewat stdio (JSON-RPC 2.0, satu pesan per baris); stdout HANYA pesan ACP, semua peringatan ke stderr; izin ditanyakan ke klien; keluar 0 saat stdin berakhir (lihat "v0.3: rincian"; dilengkapi di v0.4) |

Status line sesudah tiap prompt, ditulis ke stderr: jumlah panggilan model (bukan nomor turn), konteks terpakai / window dengan persen, token masuk/keluar/cache, biaya (atau "cost unknown"), waktu, dan label memori. Contoh: `[2 model calls | context 1,234 / 100,000 (1%) | tokens in 900 / out 120, cached 0 | cost unknown | 3.2s | ingatan: acme / karsa]`.

Usage: per panggilan dicatat token input/output/cache-read/cache-write. Biaya dari tabel harga USD per juta token yang bisa ditimpa config; model tak dikenal = "unknown", tidak pernah 0. Harga dan detail API diisi dari dokumentasi resmi provider, bukan dari ingatan. Contoh id model Anthropic (hanya contoh): `claude-sonnet-5-5`, `claude-haiku-5-5`, `claude-opus-5-5`.

File di disk (env `KARSA_HOME` menimpa `~/.karsa`):
- `~/.karsa/config.toml` (TOML agar sejalan dengan ingatan; parser `smol-toml`, cek saat implementasi).
- `~/.karsa/sessions/<encoded-cwd>/<timestamp>_<id>/session.jsonl` plus `outputs/` dan (v0.2) `reviews/<n>.jsonl`.
- `~/.karsa/skills/<nama>/SKILL.md` (v0.2): skill pengguna; satu-satunya tempat `skill_manage` menulis. Skill proyek ada di `<cwd>/.agents/skills/` (hanya dibaca).
- `~/.karsa/projects/<encoded-cwd>/permissions.json` untuk aturan "always" tersimpan.
- Tidak ada yang ditulis ke folder proyek user kecuali `.ingatan.toml` bila user setuju.

Sketsa `~/.karsa/config.toml`:

```toml
[llm]
provider = "openai-compat"   # atau "anthropic"
model = "<model-id>"
base_url = "<url>"           # hanya openai-compat
api_key_env = "<NAMA_ENV_VAR>"
context_window = 200000

[limits]
max_turns = 50
max_cost_usd = 5.0
# parallel_tools = false     # v0.4: jalankan panggilan tool satu turn bersamaan (mode parallel menyalakannya)

[bash]
shell = "<path>"             # opsional
timeout_s = 120
max_timeout_s = 600
env_passthrough = []

[memory]
provider = "ingatan"         # atau "none"

[memory.ingatan]
command = "ingatan"

[[permissions.rules]]
action = "bash"
resource = "npm test*"
effect = "allow"

[skills]                     # v0.2
enabled = true

[review]                     # v0.2; semua nilai ini adalah bawaan
enabled = true
memory_interval = 10         # 0 mematikan review memori
skill_interval = 10          # 0 mematikan review skill
max_iterations = 8
on_exit = true
exit_timeout_s = 60
# model = "<id>"             # v0.4: model review terpisah (provider/base_url/api_key_env/context_window juga bisa)
# curator_interval = 5       # v0.4: setiap review skill ke-5 menjadi kurator

[compaction]                 # v0.4; absen = bawaan di bawah
enabled = true
threshold_fraction = 0.85
keep_recent = 20

[mode]                       # v0.4
default = "standard"         # minimal | standard | parallel

[ui]                         # v0.4
show_thinking = false

[subagent]                   # v0.4; absen = enabled, model utama, max_turns 10
enabled = true
# model = "<id>"
max_turns = 10

[telegram]                   # v0.4; hanya untuk `karsa telegram`
token_env = "TELEGRAM_BOT_TOKEN"
allowed_chat_ids = []        # kosong = semua ditolak
allowed_user_ids = []        # pengirim yang diizinkan di GRUP (chat privat tidak perlu)
# cwd = "<path>"

[pricing."<model-id>"]       # USD per juta token
input = 0.0
output = 0.0
cache_read = 0.0
cache_write = 0.0
```

Angka hanya contoh bentuk, bukan nilai bawaan.

## Izin

Ini penjaga kenyamanan, bukan sandbox.

Aturan dasar (model opencode: wildcard, default ask, mode tanpa pengawas menolak otomatis):
- Aksi: `allow | ask | deny`, default `ask`. Jawaban (kosakata ACP): `allow_once | allow_always | reject_once`.
- Urutan prioritas, kecocokan pertama menang: (1) deny keras; (2) aturan deny eksplisit dari config; (3) aturan allow eksplisit dari config dan flag `--allow`; (4) aturan "always" tersimpan untuk proyek ini; (5) **grant sesi** ("izinkan tool ini untuk sisa sesi", lihat di bawah); (6) allow bawaan: `read` di dalam cwd, daftar bash read-only, tool memori yang tidak `irreversible`; (7) selain itu ask. Di dalam aturan config, entri yang lebih akhir menimpa yang lebih awal.
- **Grant sesi** (v0.3.1): opsi ketiga "izinkan TOOL ini untuk sisa sesi ini", mis. `Allow all bash commands for this session` / `Allow write for this session`. Hanya di memori untuk satu sesi Karsa (satu `Agent`/gate; tidak pernah ditulis ke `permissions.json`; sesi atau gate baru mulai kosong). Per nama tool. Ditawarkan untuk setiap pertanyaan gate di mode interaktif, TERMASUK perintah bash dengan operator shell, KECUALI tool `irreversible` (tidak pernah), pertanyaan yang diputuskan aturan config `ask` (grant tidak akan menimpanya), dan panggilan yang menyentuh file rahasia. Urutan: grant sesi tidak pernah menimpa deny keras (1) maupun aturan deny config (2), dan baru dicek setelah allow config/`--allow` (3) dan aturan "always" (4); ia mendahului allow bawaan (6). Panggilan yang menyentuh file rahasia tetap bertanya walau ada grant: `read`/`write`/`edit` pada path berpola rahasia, dan bash yang menyebut kata berpola rahasia di bagian mana pun perintahnya (pemindaian kasar, boleh berlebihan). Model data: tetap kosakata ACP; opsi memakai `kind: "allow_always"` dengan `id: "allow_session"` dan nama yang menyebut cakupannya; gate bertindak atas id. Di `karsa acp` opsi yang sama ditawarkan (satu sesi ACP = satu sesi Karsa). Prompt terminal: pilihan bernomor plus huruf `y` sekali, `a` selalu (hanya bila ditawarkan), `s` sesi, `n` tolak; bantuan dan pesan salah menyebut persis huruf yang ditawarkan. `karsa chat --allow-all` tetap cara melewati semua pertanyaan selama satu sesi.
- `allow_always` menyimpan: untuk bash, prefiks perintah yang sadar dua kata (mis. `git status`); untuk `write`/`edit`, "tool ini di dalam cwd, untuk proyek ini". Bila perintah bash mengandung operator shell, opsi `allow_always` (simpan aturan) tidak ditawarkan (hanya once / sesi / reject).
- **Batas prefiks tersimpan (SEC-01/02, 2026-12-30):** prefiks tidak ditawarkan dan, juga untuk aturan lama, tidak dihormati bila perintahnya bisa menjalankan program lain: shell/pembungkus/`awk`/`sed`/`ssh`/editor (menurut nama dasar, jadi juga `/bin/bash`), subcommand seperti `git config|rebase|submodule` dan `docker run`, dan opsi seperti `--upload-pack`. Interpreter disimpan bersama skripnya. Daftarnya di `src/permissions/saved-prefix.ts`, dijalankan di TypeScript sebelum kedua kernel; `--allow` dan aturan config tidak dibatasi.
- **Berkas rahasia dan mode auto (SEC-09, 2026-12-30; memakai rekomendasi audit):** `read`/`write`/`edit`/`apply_patch` pada berkas rahasia tidak tertutup `auto`, `--allow-all`, atau "selalu di folder ini"; hanya `--allow <tool>`, aturan config, atau aturan `tool` tersimpan. `permissions.json` dibaca ulang di setiap keputusan (SEC-03). Dengan `[bash] shell` selain bash/sh/dash, allow bawaan dan prefiks tersimpan dibatasi (SEC-04).
- Perintah bash yang mengandung operator shell (`;`, `|`, `&`, `>`, `<`, `$(`, backtick, newline) tidak pernah cocok dengan prefiks allow, jadi selalu bertanya.
- Allow bawaan untuk daftar kecil read-only: `ls`, `pwd`, `cat`, `head`, `tail`, `wc`, `grep`, `rg`, `which`, `git status`, `git diff`, `git log`, `git show`. Hanya jika tidak ada argumen yang berupa path absolut (termasuk `C:` dan drive-relatif), diawali `~`, mengandung `..`, mengembang variabel (`$`, `%`, `[`, `{`), memakai flag yang bisa menjalankan program (`--pre`, `--output`, `--ext-diff`, ...), atau menyebut file rahasia; selain itu bertanya. Sejak Phase 0 juga bertanya untuk: `grep` rekursif, `rg` tanpa operand file eksplisit atau dengan `--hidden`/`-u`/`--no-ignore`, glob tanpa kutip, `git show|log|diff rev:path` ke file rahasia/terlindungi, `tail -f` dan `watch`; dan setelah sesi menulis ke `.git/` atau menjalankan `git config`, perintah git tidak lagi di-allow bawaan. Sejak F0-02: opsi harus ada di allow-list per perintah dan ditulis lengkap (selain itu bertanya); operand file di-`realpath` dan harus di dalam cwd/`additionalDirectories` serta bukan rahasia; `git diff`/`log -p`/`show`/`status -v` bertanya bila `git ls-files` memuat berkas rahasia atau tidak bisa dibaca (rahasia di history tetap batasan). Aturan "always", grant sesi, `auto`, dan `--allow-all` juga tidak mencakup bash yang mencapai berkas rahasia lewat symlink atau mencetak isi file lewat git di repo yang melacak rahasia.
- **Instruksi dan konfigurasi agent (F0-03):** penulisan ke segmen `.agents`, `AGENTS.md`, `CLAUDE.md`, `[instructions] files` dan berkas yang di-`@import` (tanpa membedakan huruf, symlink di-resolve), lewat `write`/`edit` atau bash yang menyebutnya dan bukan perintah baca, selalu bertanya sekali-pakai: tidak tertutup langkah (3) `--allow`, (4), (5), `auto`, `auto-edit`, atau `--allow-all`; hanya aturan config. Mode tanpa pengawas menolaknya. Bash yang menulis ke `.git` atau folder data Karsa (disebut langsung, lewat link, atau glob) diperlakukan sama, kecuali flag `--allow` tetap membukanya. Perintah bash di atas 131.072 karakter ditolak sebelum dianalisis.
- **Folder trust:** akar trust = git root, atau cwd bila tidak ada; `$HOME` yang dikelola git hanya menjadi akar untuk dirinya sendiri.
- **File rahasia:** nama file berpola `.env`, `.env.*` (kecuali `.example`, `.sample`, `.template`, `.dist`), `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `*.secret`, `id_rsa`/`id_dsa`/`id_ecdsa`/`id_ed25519*`, `.npmrc`, `.netrc`, `.pypirc`, `.git-credentials`, `credentials*`, `secrets.*`, dan login program lain (`.credentials.json`, `gh/hosts.yml`, `.codex/auth.json`, `oauth_creds.json`, `.vault-token`, dst.; daftar lengkap di `src/core/paths.ts` dan kembarannya `blood/karsa_perms/paths.blood`) tidak pernah memakai allow bawaan, baik untuk `read` maupun untuk bash read-only: selalu bertanya. Ini penjaga, bukan jaminan: pembacaan rekursif atau glob (`grep -r x .`, `cat *`) masih bisa mencapainya.
- Deny keras (hanya katastropik): `rm -rf /`, `rm -rf ~`, `mkfs`, `dd if=`, `format`, `diskpart`, `shutdown`/`reboot`, fork bomb, tulis ke `/dev/sd*`. Tambahan untuk Windows dan pembungkus yang ada di kode: `rd`/`rmdir`/`del`/`erase /s` pada root drive, `Remove-Item -Recurse` pada root drive atau home, `format <drive>:`, `poweroff`/`halt`; target `rm -rf` yang dihitung root mencakup `/`, `~`, `$HOME`, `$USERPROFILE`, `%USERPROFILE%`, root MSYS (`/c`) dan `C:\`; pembungkus (`sudo`, `env`, `nohup`, `time`, ...) dikupas dan isi `bash -c`, `cmd /c`, `powershell -Command` ikut diperiksa; perintah dicocokkan per segmen (setelah `;`, `&`, `|`, `$(`), tanpa membedakan huruf besar-kecil.
- `read` di dalam cwd: allow. `write` dan `edit`: ask. Path di luar cwd: ask.
- `skill_view`: allow bawaan. `skill_manage`: ask seperti `write` (opsi `allow_always` menyimpan aturan "tool ini"); gate review background mengizinkannya eksplisit (v0.2).
- `apply_patch`: setiap target dinilai sendiri, verdict terketat berlaku untuk seluruh patch; target hapus hanya lolos lewat jawaban langsung, `auto`, `--allow apply_patch`, atau aturan ber-`action` `apply_patch`. `mcp_call` dinilai sebagai tool tujuannya (nama, flag, aturan, "selalu", grant sesi).
- **Memori sesudah teks dari luar (SEC-07, 2026-12-31):** begitu sebuah gate sesi (anak termasuk) meloloskan `web_fetch`, `web_search`, tool MCP, atau bash dengan `curl|wget|gh|…`, tool memori yang menyimpan keluar dari allow bawaan dan bertanya (tanpa pengawas: ditolak); grant sesi, "always", `--allow`, aturan config, dan `auto` tetap mencakupnya. Sesi yang dilanjutkan membacanya dari log (`subagent` dihitung). Review dan flush tidak menerima hasil tool tersebut (`DigestOptions.omitResult`). Engine eksternal: berlaku untuk izin yang sampai ke Karsa.
- Tool bertanda `irreversible`: ask secara default; opsi `allow_always` tidak pernah ditawarkan; `--allow-all` tidak mencakupnya (perlu `--allow <tool>` eksplisit). Provider `ingatan` menandai `ingatan_forget` sebagai `irreversible`. Tool memori lain: allow secara default.
- Run non-interaktif menolak semua yang akan bertanya, kecuali user memberi `--allow <tool-atau-prefix>` atau `--allow-all`.

## Milestone pelaksanaan

Kerjakan berurutan; tiap milestone hanya bergantung pada yang sebelumnya.

### M0: Scaffold dan guard import

Tujuan: kerangka dan penjaga arsitektur.
File: `package.json` (`"name": "karsa"`; entri `bin`: `karsa` -> `src/cli/main.ts`; skrip dev run, mis. `bun run src/cli/main.ts`), `tsconfig.json`, `.gitignore` (termasuk `.ingatan.toml`), `AGENTS.md` repo (aturan import, perintah test), `LICENSE`, `NOTICE`, `src/*`, `test/architecture.test.ts`.
Langkah: tanya owner soal Bun; satu package; modul kosong per folder; test pemindai. `git init` hanya dengan izin owner; commit hanya bila owner meminta. `LICENSE` (teks Apache-2.0) dan `NOTICE` dibuat di M0.
Selesai bila: `bun test` hijau; test gagal jika sengaja menaruh `console.log` di `src/core` atau mengimpor `memory` dari `tools` (buktikan sekali, lalu kembalikan); `AGENTS.md` ada; `LICENSE` dan `NOTICE` ada.
Tidak dikerjakan di sini: logika apa pun.

### M1: Core loop dengan LLM palsu dan log sesi

Tujuan: loop agen headless yang teruji.
File: `src/core/types.ts`, `events.ts`, `agent.ts`, `loop.ts`, `session-log.ts`, `hooks.ts`, `usage.ts`; `src/llm/types.ts`; test dengan `FakeLlmClient`.
Langkah: implementasi sketsa tipe, guard loop, abort, tulis JSONL.
Selesai bila test membuktikan: loop berhenti pada `end_turn`; error tool menjadi `isError`; `max_tokens` menggagalkan tool call menggantung; abort menutup tool call dengan pesan interrupted; `max_turns` berhenti dengan `max_turn_requests`; log berisi header `version:1` dan `seq` berurutan; dengan gate palsu, panggilan ditolak tidak dieksekusi, menjadi `isError`, dan `permission/decision` tertulis.
Tidak dikerjakan di sini: LLM sungguhan, tool nyata, izin sungguhan.

### M2: Adapter LLM dan usage

Tujuan: bicara dengan model sungguhan.
File: `src/llm/openai-compat.ts`, `anthropic.ts`, `sse.ts`, `pricing.ts`, fixture SSE di `test/fixtures/`, skrip smoke manual `scripts/smoke-llm.ts`.
Langkah: parser SSE; dua adapter ke satu format internal; retry backoff; tabel harga dari dokumentasi resmi (cek saat implementasi). Catatan Anthropic yang berlaku di kode: header `anthropic-version: 2026-10-21` (bisa ditimpa `llm.anthropic_version`); caching memakai breakpoint eksplisit di blok system (tool dirender sebelum system, jadi ikut tercakup) plus caching otomatis tingkat atas (`llm.auto_cache`, bawaan hidup); `max_tokens` bawaan 64000 di jalur Anthropic, sedangkan di jalur OpenAI-compat tidak diset sama sekali (hanya dikirim bila `llm.max_tokens` diisi). Thinking: adapter tidak pernah mengirim `thinking`, tetapi model terkini berpikir secara bawaan; blok thinking dan redacted_thinking disimpan sebagai `opaque` dan diputar ulang apa adanya (API mewajibkannya), tidak ditampilkan. `llm.effort` hanya dikirim bila diisi. Jalur OpenAI-compat mengabaikan delta reasoning dan tidak pernah mengirimnya kembali.
Selesai bila: replay fixture SSE menghasilkan `StreamEvent` setara di kedua adapter (teks dan tool call); fixture berisi delta reasoning atau thinking tidak crash; retry teruji dengan server palsu; model tak dikenal = "unknown", bukan 0; skrip smoke dengan API key asli ada (manual, bukan bagian `bun test`).
Tidak dikerjakan di sini: panggilan jaringan ke provider asli di test otomatis.

### M3: Tools

Tujuan: tangan agen.
File: `src/tools/read.ts`, `write.ts`, `edit.ts`, `bash.ts`, `shell.ts`, `truncate.ts`.
Langkah: implementasi persis sesuai bagian "Spesifikasi tool"; tiap tool mengisi `describe`.
Selesai bila: `edit` menolak nol atau lebih dari satu kecocokan; pemotongan tengah memuat penanda dan `[exit RC, Ns]`; timeout membunuh anak dan cucu proses; resolver gagal jelas tanpa Git Bash; UTF-8 benar di Windows; env `*KEY*` tidak bocor.
Tidak dikerjakan di sini: izin.

### M4: Izin

Tujuan: rem.
File: `src/permissions/rules.ts`, `policy.ts`, `store.ts`, `gate.ts`.
Langkah: evaluator dengan urutan prioritas bagian Izin, `permissions.json`, mode non-interaktif, pabrik gate.
Selesai bila tabel test lolos: `git status` allow; `git status; rm x` ask tanpa opsi always; `cat ../x` ask; `rm -rf ~` deny; always `git status` tersimpan dan tidak mengalahkan deny; non-interaktif menolak tanpa `--allow`; gate sungguhan di loop M1 dengan tool palsu: panggilan ditolak tidak dieksekusi dan `permission/decision` tertulis.
Tidak dikerjakan di sini: prompt interaktif (milik `cli/ask`).

### M5: Memori (MemoryProvider) dan prompt

Tujuan: buku catatan yang bisa diganti.
File (a) `src/prompt`: `system.ts` (system prompt statis), `environment.ts`, `project-instructions.ts` (provider `<environment>` dan `<project_instructions>`).
File (b) `src/memory`: `types.ts` (`MemoryProvider`), `index.ts` (registry: `ingatan`, `none`), `none.ts`; dan `src/memory/ingatan/`: `mcp.ts` (klien MCP), `cli-runner.ts`, `brief.ts` (provider `<ingatan-context>`), `episode.ts` (capture), `version.ts`, `provider.ts` (`setup`, `doctor`, `start`, `guidance`).
Langkah: klien MCP stdio; tool dari `tools/list` tanpa `brief`; `brief` sekali; capture episode; cek versi; timeout 30 detik start dan 60 detik per panggilan.
Selesai bila: test dengan `ingatan` asli dan `INGATAN_HOME` sementara lolos (dilewati dengan pesan jelas bila tidak terpasang): handshake, tool tanpa `brief`, `remember` lalu `recall`, capture episode; start gagal tidak mematikan sesi; AGENTS.md terpotong di 40.000 karakter; satu sesi berjalan end to end dengan `none`; test arsitektur gagal bila "ingatan" muncul di luar `src/memory/ingatan/` dan registry.
Tidak dikerjakan di sini: setup interaktif.

### M6: CLI

Tujuan: merangkai semuanya.
File: `src/cli/main.ts`, `setup.ts`, `doctor.ts`, `chat.ts`, `run.ts`, `render.ts`, `ask.ts`, `src/config/*`.
Langkah: parser config; setup; doctor; chat; run; status line; susun provider konteks dan gate izin. `cli/setup` dan `cli/doctor` memanggil interface `MemoryProvider`, bukan kode ingatan.
Selesai bila: `karsa run -p "..." --json` mengeluarkan JSON lines `AgentEvent` valid (test memanggil fungsi entri `run` dengan `LlmClient` yang disuntikkan; tidak ada provider palsu di config produksi); exit code 0 pada `end_turn`, 1 selain itu; `karsa doctor` menandai tiap pemeriksaan pass/FAIL benar; `setup --yes` tanpa `--business` ditolak hanya bila identitas tidak ter-resolve, dan diterima bila sudah ter-resolve (provider `ingatan`); `karsa setup --memory none` menulis config tanpa menyentuh ingatan.
Tidak dikerjakan di sini: TUI, resume.

### M7: Akseptasi end-to-end di Windows dan README

Tujuan: bukti jalan di Windows asli.
File: `README.md`, `test/e2e/*`.
Langkah: di Windows dengan `INGATAN_HOME` sementara dan API key nyata: setup, baca, tulis (dengan izin), jalankan perintah, `remember` lalu sesi baru `recall`; tulis README.
Selesai bila: skenario lolos manual; `karsa doctor` hijau; README memuat peringatan "bukan sandbox", peringatan `.ingatan.toml`, dan cara mematikan memori atau mengganti provider.
Tidak dikerjakan di sini: fitur baru.
Yang dikerjakan: karena tidak ada API key, "API key nyata" diganti server palsu lokal yang meniru endpoint streaming OpenAI (`test/e2e/fake-openai.ts`); CLI dijalankan sebagai subproses sungguhan lewat SATU helper (`test/e2e/karsa-process.ts`) yang menolak spawn kecuali `KARSA_HOME` dan (untuk provider memori nyata) `INGATAN_HOME` berada di folder sementara dan cwd di dalam sandbox ingatan. Skenario: loop tool nyata, penolakan tanpa pengawas, deny keras, `--json`, exit code 1, `setup`/`doctor`, serta `remember` lalu `recall` di proses terpisah dan `setup --yes` dengan `ingatan` nyata. Pembuktian dengan provider sungguhan tetap manual (lihat Status pelaksanaan).

## Strategi test

- Runner: `bun test`.
- Loop: `FakeLlmClient` dan gate palsu.
- Adapter: fixture SSE rekaman.
- Ingatan: proses asli dengan `INGATAN_HOME` sementara; dilewati dengan pesan jelas bila tidak terpasang.
- Windows: shell, kill pohon proses, UTF-8.
- End to end: CLI asli sebagai subproses melawan server palsu meniru endpoint streaming OpenAI (`test/e2e/`); memori nyata hanya di dalam sandbox ingatan.
- Arsitektur: satu test aturan import.
- Manual: skrip smoke LLM (di luar `bun test`).

## Roadmap v0.2 dan v0.3

v0.2: Self-Improvement & Trajectory. **Sudah dibangun (M8-M11); rincian dan keputusan di "v0.2: rincian", status dan yang belum terbukti di "Status pelaksanaan".** Teks di bawah adalah rencana awal.
- Scope: refleksi pasca-sesi / review background; nudge berkala; skills dengan progressive disclosure (`SKILL.md`: indeks di prompt hanya nama + deskripsi, tool `skill_view(name, file_path?)` memuat isi sesuai kebutuhan; hermes-agent `agent/prompt_builder.py`, `tools/skills_tool.py`); dan `karsa trajectory export` sebagai tampilan di atas log sesi. Nudge berupa penghitung (memori per turn user, skills per iterasi tool, interval default 10) yang memicu review background di AKHIR turn: snapshot 24 pesan terakhir, whitelist tool, batas iterasi, single-flight, dibatalkan saat turn baru (`agent/background_review.py`, `agent/turn_finalizer.py`).
- Seam v0.1: `Hooks.onTurnEnd(snapshot)`, `ContextProvider`, dan log sesi JSONL.
- Selesai bila: skill muncul di prompt hanya sebagai nama + deskripsi dan isinya dimuat lewat `skill_view`; review background jalan di akhir turn, tidak dobel, dan dibatalkan saat turn baru; `karsa trajectory export` menghasilkan trajectory dari satu `session.jsonl` tanpa mengubah log.
- Kandidat lain v0.2: resume sesi (SUDAH, M8), kompaksi konteks (SUDAH, v0.4), provider memori lain, misalnya provider generik untuk server memori MCP apa pun (SUDAH, provider `mcp` di v0.4).

v0.3: adapter ACP lebih dulu. **Sudah dibangun (M12-M15); rincian dan keputusan di "v0.3: rincian", status dan yang belum terbukti di "Status pelaksanaan".** Penyimpangan dari rencana awal di bawah: `@agentclientprotocol/sdk` tidak terpasang, jadi lapisan JSON-RPC ditulis sendiri; `agent_thought_chunk` dan `plan` tidak dikirim (Karsa tidak menampilkan thinking dan tidak punya rencana terstruktur); klien MCP untuk server yang diberikan klien ditambahkan karena ACP mewajibkannya; `session/resume`, `session/list` dan `session/close` ikut (dipakai troupe). Teks di bawah adalah rencana awal.
- Scope: ACP v1, JSON-RPC 2.0 lewat stdio newline-delimited: `initialize`, `session/new`, `session/load`, `session/prompt`, `session/cancel`; `session/update` (`agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`, `plan`, `usage_update`); `session/request_permission` (opsi `allow_once | allow_always | reject_once`, hasil `selected{optionId} | cancelled`). SDK `@agentclientprotocol/sdk` (cek saat implementasi). Troupe (README-nya mencantumkan "Custom ACP Agents") atau Zed lalu bisa memakai Karsa tanpa UI sendiri. Web UI sendiri hanya bila masih diperlukan setelah Karsa bisa dipakai dari klien ACP.
- Seam v0.1: `AgentEvent` (-> `session/update`), `AskPermission` (-> `session/request_permission`), `StopReason` (sudah kosakata ACP: `end_turn | max_tokens | max_turn_requests | refusal | cancelled`).
- Selesai bila: klien ACP uji (atau troupe) bisa membuat sesi, mengirim prompt, menerima chunk dan tool call, menjawab izin, dan membatalkan.

## v0.2: rincian

Bagian ini mengunci keputusan v0.2 (M8-M11). Urutan kerja: M8 -> M9 -> M10 -> M11; M10 memakai M8 (perbaikan riwayat) dan M9 (tool skill), M11 memakai M8 (replay). Aturan v0.1 (import, string terlarang, isolasi test, tanpa commit, `package.json` tidak disentuh) tetap berlaku.

Keputusan tambahan yang diambil saat membangun (di luar rincian di bawah, dicatat supaya reviewer bisa membantahnya):
- `Tool.readOnly` ditambahkan ke core supaya "apa yang disimpan sebuah review" bisa dihitung tanpa `cli` menyebut nama tool memori tertentu (aturan `ingatan` melarang itu). `read`, `skill_view`, `ingatan_recall` dan `ingatan_history` ditandai.
- Resume dengan riwayat kosong (log hanya berisi header) tetap dianggap prompt pertama: blok konteks disuntik dan `onSessionStart` dipanggil, tetapi header tidak ditulis lagi.
- `skill_view` memakai batas lebih longgar untuk SKILL.md (100 KB) daripada file pendukung (50 KB / 2000 baris).
- Agen review mendapat tool skill setiap kali skills aktif (juga untuk review jenis `memory`), mengikuti hermes dan brief; tool memori hanya untuk jenis yang mencakup memori.
- `review.exit_timeout_s = 0` berarti melewati review saat keluar (sama dengan `on_exit = false`). Ctrl+C saat idle (keluar lewat interupsi, kode 130) juga menjalankan review keluar; Ctrl+C kedua melewatinya.
- Review yang dibatalkan (prompt baru, timeout, Ctrl+C) menjatuhtempokan penghitungnya lagi dan tidak menghapus hitungan "ada prompt sejak review terakhir"; review gagal (`error`) tidak diulang otomatis.
- `trajectory export --format messages` mengeluarkan objek `{session_id, model, system?, messages}`, bukan array telanjang.
- Hasil `skill_manage create` yang dibuat saat sesi berjalan tidak masuk indeks `<skills>` sesi yang sama (indeks dibuat di pesan pertama dan dibuat ulang setiap kompaksi, F0-04), tetapi langsung bisa dimuat dengan `skill_view` dan muncul di sesi berikutnya.

### Aturan import baru

```
src/
  skills/       parser frontmatter, penemuan skill, indeks <skills>, tool skill_view dan skill_manage
  review/       penghitung nudge, digest riwayat, prompt review, reviewer (single-flight, batal, keluar)
```

- `skills` satu tingkat dengan `tools`, `permissions`, `memory`, `prompt`: boleh mengimpor `core` dan `config` (dan dirinya), tidak pernah saudara-sejajarnya dan tidak pernah `cli`. String "ingatan" terlarang di sana (aturan memori berlaku).
- `review` hanya boleh mengimpor `core` (dan tipe `llm/types`, seperti `core`) dan dirinya. Factory agen review, tool, dan gate disuntikkan oleh `cli`.
- `cli` boleh mengimpor keduanya. Test pemindai (`test/support/arch-scanner.ts`) dan `AGENTS.md` ikut diperluas; ada test pemindai yang membuktikan pelanggaran baru gagal.

### Perubahan core yang dibutuhkan

- `core/replay.ts` (murni): `parseSessionLog(text)` (header + envelope; baris terakhir yang terpotong ditoleransi, `version` tak dikenal ditolak) dan `replayEntries(entries)` yang membangun ulang `Message[]` PERSIS seperti riwayat agen: `user/message` -> pesan user dengan isi `[...contextBlocks, text]` (bagian teks, sama dengan `Agent.run`), `assistant/message` -> `message`-nya, `tool/result` -> `{role:"tool", toolCallId, content, isError}`. Loop tidak punya mutasi riwayat lain: hasil sintetis (ditolak, interrupted, `max_tokens`, refusal) semuanya lewat `processCall`, jadi tercatat sebagai `tool/result` biasa; pesan assistant parsial (stream gagal atau dibatalkan) tercatat sebagai `assistant/message` dengan usage nol. Perbaikan log terpotong: `tool_call` assistant tanpa hasil (proses mati di tengah turn) diberi hasil error sintetis `INTERRUPTED_TEXT` tepat sebelum pesan non-tool berikutnya atau di akhir riwayat, sehingga riwayat selalu valid untuk kedua API; hasil tool yatim (tanpa panggilan) dibuang. Hasil replay juga memuat `lastSeq`, header, usage kumulatif, dan biaya.
- `core/trajectory.ts` (murni): tampilan ShareGPT di atas hasil replay (M11).
- `AgentOptions.resume?: { messages, lastSeq, headerWritten?, usage? }`: riwayat dimuat dulu; bila `messages` tidak kosong, `started = true` (blok konteks tidak disuntik ulang, `onSessionStart` tidak dipanggil lagi); `SessionLog` melanjutkan `seq` setelah `lastSeq`; header tidak ditulis lagi kecuali `headerWritten: false` (dipakai agen review: riwayatnya hasil digest, tetapi log-nya sendiri butuh header). Usage dan biaya kumulatif dipulihkan dari entri `assistant/message` (`UsageTracker.restore`), supaya guard konteks 85% dan guard biaya tetap benar sesudah resume.
- Header log mendapat field opsional `system` (system prompt statis yang dipakai sesi). `version` tetap 1: field tambahan yang opsional kompatibel mundur (pembaca lama mengabaikannya, log lama tanpa `system` tetap terbaca). Isinya statis dan tidak memuat rahasia; dipakai `trajectory export` supaya giliran `system` ada.
- `EntryDataMap["review/run"]`: `{ kind, reason: StopReason, toolCalls: string[], saved: string[], logPath, costUsd? }`, ditulis lewat `Agent.logReview(data)` (pola `logMemoryCapture`).
- `Tool.readOnly?: boolean`: tool tidak mengubah apa pun. Dipakai `cli` untuk meringkas apa yang DISIMPAN sebuah review (tool memori yang menulis vs yang hanya membaca); provider memori menandai tool bacanya.

### M8: Replay dan resume sesi (`karsa chat --resume`)

Tujuan: sesi lama bisa dibaca ulang dan dilanjutkan (juga dasar `session/load` ACP di v0.3).
File: `src/core/replay.ts`, `src/core/session-log.ts`, `src/core/agent.ts`, `src/core/usage.ts`, `src/config/paths.ts` (pencari sesi murni), `src/cli/session.ts`, `src/cli/chat.ts`.
Keputusan:
- `karsa chat --resume <session-id|last>` mencari folder sesi untuk cwd saat ini (`sessions/<encoded-cwd>/<timestamp>_<id>/`); `last` = folder dengan nama terbesar (stempel waktu UTC mengurut secara leksikografis); id harus cocok persis. Tidak ketemu = error jelas (exit 1), tanpa membuat sesi baru.
- Sesi dilanjutkan di `session.jsonl` YANG SAMA dengan id yang sama (juga folder `outputs/` dan `reviews/`). Bila baris terakhir terpotong, CLI memangkas file ke akhir baris valid terakhir sebelum menambah (kalau tidak, entri baru menyambung ke sampah). Hasil sintetis dari perbaikan TIDAK ditulis ke log; replay menghasilkan hasil yang sama setiap kali.
- Memori (provider `ingatan`) dimulai ulang seperti biasa untuk id sesi yang sama; blok konteks tidak disuntik ulang (sudah ada di pesan user pertama hasil replay). Model boleh berbeda dari header (yang dipakai `--model` atau config saat ini); header lama tidak diubah.
Selesai bila test membuktikan: replay sama dengan riwayat agen asli (termasuk panggilan ditolak, interrupted, `max_tokens`, hasil parsial) lewat uji berbasis agen sungguhan dengan `FakeLlmClient`; perbaikan log terpotong (panggilan tanpa hasil, baris terakhir terpotong, versi tak dikenal ditolak); resume melanjutkan `seq`, tidak menulis header kedua, tidak memanggil `onSessionStart` dan tidak menyuntik konteks lagi; usage dan biaya dipulihkan; e2e: `karsa chat --resume` lewat subproses melanjutkan sesi (permintaan model memuat riwayat lama, log yang sama bertambah).
Tidak dikerjakan: percabangan sesi, memilih sesi dari cwd lain, daftar sesi interaktif.

### M9: Skills dengan progressive disclosure (`src/skills/`)

Tujuan: pengetahuan prosedural yang bisa dipakai ulang, dimuat sesuai kebutuhan.
File: `src/skills/frontmatter.ts`, `discover.ts`, `index-provider.ts`, `skill-view.ts`, `skill-manage.ts`, `index.ts`; `src/config/paths.ts` (`skillsDir(home)`), `src/config/load.ts` (`[skills]`), `src/prompt/system.ts`, `src/cli/session.ts`.
Keputusan:
- Skill = folder `<root>/<name>/SKILL.md`. Frontmatter dibatasi `---`, satu baris `key: value`, nilai boleh dikutip, kunci lain diabaikan; `name` dan `description` wajib. `name` cocok `^[a-z0-9][a-z0-9-]{0,63}$` dan HARUS sama dengan nama folder; `description` paling banyak 1024 karakter. Skill tidak valid dilewati dengan peringatan (`onWarning` yang disuntikkan), tidak pernah crash.
- Root, prioritas tinggi dulu: proyek `<cwd>/.agents/skills/`, lalu pengguna `<KARSA_HOME>/skills/`. Nama sama di keduanya: proyek menang. Path root diberikan `cli`.
- Indeks: `ContextProvider` yang menghasilkan SATU blok `<skills>` di pesan user pertama, berisi baris `name: description` (terurut, total maksimum 8.000 karakter, dengan catatan jumlah yang dilewati) ditambah satu kalimat agar model memuat skill lewat `skill_view` sebelum mengikutinya. Tanpa skill = tanpa blok. System prompt tetap statis: satu baris singkat tentang skill ditambahkan hanya bila skills aktif (flag), jadi prompt tetap konstan per config.
- `skill_view({ name, file_path? })`: tanpa `file_path` mengembalikan SKILL.md utuh plus daftar file lain di folder skill (path relatif, maksimum 200); dengan `file_path` mengembalikan file teks itu (maksimum 50 KB / 2000 baris dengan penanda pemotongan jelas). Path traversal ditolak (resolve + realpath harus tetap di dalam folder skill; juga menolak path absolut, `..`, dan `:` agar tidak ada alternate data stream NTFS). `describe` = `{action:"skill_view", resource: name[/file], summary}`. Izin: allow bawaan (`defaultAllowTools`).
- `skill_manage({ action, name, content?, old_text?, new_text?, file_path? })`: `create` (folder baru dengan SKILL.md utuh; gagal bila sudah ada; frontmatter divalidasi; juga ditolak bila skill proyek bernama sama sudah ada karena akan tertutup), `patch` (ganti tepat-satu-kecocokan di SKILL.md atau `file_path`, semantik sama dengan tool `edit`; SKILL.md hasil patch divalidasi ulang sebelum ditulis), `write_file` (buat/timpa file pendukung di bawah folder skill, mis. `references/x.md`; TIDAK PERNAH SKILL.md, supaya frontmatter selalu lewat `create`/`patch` yang memvalidasi; skill harus sudah ada). Tulis HANYA ke root pengguna `<KARSA_HOME>/skills/`, tidak pernah ke folder proyek; mem-patch skill root proyek ditolak dengan pesan jelas. Tidak ada aksi hapus (menghapus tetap manual). Izin: `ask` biasa; `allow_always` menyimpan "tool ini" (aturan `tool`).
- Config `[skills] enabled = true`. Mati = tanpa indeks, tanpa tool skill, tanpa baris prompt.
Selesai bila test membuktikan: penemuan, prioritas proyek di atas pengguna, skill tidak valid dilewati dengan peringatan, traversal (`..`, absolut, symlink keluar, `:`) ditolak, batas ukuran/baris, `skill_manage` create/patch/write_file dan semua penolakan (sudah ada, tertutup proyek, patch skill proyek, SKILL.md lewat write_file, nol/ganda kecocokan), blok indeks dan batas 8.000 karakter, system prompt konstan, config; e2e: skill di `<KARSA_HOME>/skills` muncul sebagai blok `<skills>` di permintaan ke model.
Tidak dikerjakan: skill dari URL/registry, aksi hapus, skill berkondisi (platform/tool), `skills_list` terpisah (indeks sudah memuatnya).

### M10: Review background dan nudge (`src/review/`)

Tujuan: agen menyimpan pengetahuan awet (memori dan skill) tanpa diminta, tanpa mengganggu percakapan.
File: `src/review/nudge.ts`, `digest.ts`, `prompts.ts`, `reviewer.ts`, `index.ts`; `src/cli/review.ts` (perakitan), `src/cli/chat.ts`, `src/cli/session.ts`, `src/config/load.ts` (`[review]`).
Keputusan:
- Penghitung nudge murni (meniru `turn_finalizer.py`): penghitung memori +1 per prompt user, penghitung skill +N per prompt, N = jumlah panggilan model yang meminta tool (iterasi tool) di prompt itu. Hanya prompt yang berakhir `end_turn` dihitung. Bawaan interval 10 dan 10; `0` mematikan jenis itu. Saat penghitung mencapai interval di akhir prompt: review jenis `memory`, `skill`, atau `combined` (keduanya jatuh tempo); penghitung yang memicu di-reset saat review BENAR-BENAR mulai. Review memori hanya bila sesi memori mengekspos tool (bukan `none`); review skill hanya bila skills aktif; tidak ada yang mungkin = reviewer mati. Bila agen utama sendiri baru berhasil memakai tool penyimpan (tool memori yang bukan `readOnly`, atau `skill_manage`), penghitungnya di-reset (meniru hermes: tidak perlu mengingatkan yang baru saja dikerjakan).
- Review = `Agent` TERPISAH (`LlmClient` dan model yang sama) dari factory yang disuntikkan. Riwayat = digest TERBATAS (pola `_digest_history` hermes): 24 pesan terakhir apa adanya, diperpanjang mundur HANYA selama potongan itu mulai di hasil tool (jadi mulai di pesan assistant yang membuat panggilan); tiap teks hasil tool di potongan itu dipotong 2.000 karakter dengan penanda `[... N chars cut for the review]` (riwayat utama tidak pernah diubah; pesan disalin); semua yang lebih tua diringkas menjadi SATU teks (`USER: <300 karakter>`, `ASSISTANT[tools: a, b]`, `ASSISTANT: <200 karakter>`, baris diratakan, total maksimum 6.000 karakter dengan baris terbaru dipertahankan) yang menjadi bagian teks tambahan di pesan user pertama potongan, atau pesan user tersendiri bila potongan mulai di pesan assistant. Hasilnya selalu mulai di pesan user, tanpa dua pesan user berurutan, lalu dilewatkan perbaikan riwayat yang sama dengan replay. Lalu prompt review (tiga prompt hermes, diringkas, bahasa Inggris: simpan hanya pengetahuan awet yang bisa dipakai ulang dan terpaku pada percakapan; balas "Nothing to save." bila tidak ada) sebagai pesan user terakhir, dengan daftar tool yang tersedia.
- Whitelist tool = tool yang DIBERIKAN ke agen review (selain itu "Unknown tool"): `read` (cwd), `skill_view` dan `skill_manage` (bila skills aktif), dan tool memori yang bukan `irreversible` (bila jenisnya mencakup memori). Gate: mode tanpa pengawas dengan `skill_manage` diizinkan eksplisit; semua yang akan bertanya ditolak. `maxTurns` = `review.max_iterations` (bawaan 8). Agen review tidak punya hook `onTurnEnd`, jadi percakapan review tidak pernah ditangkap sebagai episode memori.
- Single-flight: paling banyak satu review per sesi; pemicu saat ada yang berjalan dilewati (penghitung tetap jatuh tempo, memicu di akhir prompt berikutnya). Review dibatalkan saat prompt user baru mulai: reviewer berlangganan event `agent_start` (dan `agent_end`/`turn_end` untuk menghitung) dari agen utama, jadi sama untuk chat dan nanti ACP tanpa kabel tambahan. Review yang dibatalkan mengembalikan penghitungnya ke jatuh tempo.
- Refleksi pasca-sesi: saat `chat` keluar, bila minimal satu prompt `end_turn` terjadi sejak review terakhir dan reviewer hidup (`review.on_exit`), satu review terakhir dijalankan dan ditunggu paling lama `review.exit_timeout_s` (bawaan 60) dengan satu baris ke stderr ("Reviewing the session to save what is worth keeping... press Ctrl+C to skip"); Ctrl+C melewatinya (review dibatalkan). Bila ada review berjalan saat keluar, ditunggu dengan batas yang sama, bukan memulai lagi.
- `karsa run` TIDAK PERNAH menjalankan review (singkat dan terskrip); didokumentasikan.
- Log: tiap review menulis JSONL sendiri lewat `createFileSink` di `<folder sesi>/reviews/<n>.jsonl` (header + envelope seperti sesi biasa; `n` melanjutkan nomor terbesar yang ada). Log sesi utama mendapat satu entri `review/run` per hasil.
- Umpan balik: setelah review selesai, satu baris di stderr yang meringkas tool penyimpan yang berhasil (`[review: ingatan_remember x2, skill_manage create foo | $0.0031]`); diam bila tidak ada yang disimpan; kegagalan (`error`) menjadi satu baris peringatan. Di chat, notifikasi tidak pernah menyela render: ditahan selama prompt berjalan dan dikeluarkan saat prompt selesai dan sebelum prompt input berikutnya; bila sedang diam di prompt input, ditulis langsung dengan menggambar ulang baris prompt. Usage/biaya review dilacak terpisah dan hanya muncul di notifikasi itu (status line tidak berubah).
- Config `[review]`: `enabled = true`, `memory_interval = 10`, `skill_interval = 10`, `max_iterations = 8`, `on_exit = true`, `exit_timeout_s = 60`. Kunci tak dikenal tetap error. Catatan biaya: review adalah panggilan model tambahan (sampai `max_iterations` per review) dengan riwayat digest; cara mematikan: `[review] enabled = false`.
Selesai bila test membuktikan: penghitung (hanya `end_turn`, iterasi tool, interval 0, reset), digest (ukuran terbatas untuk satu prompt panjang dengan hasil tool besar, mulai di pesan user, tanpa user berurutan, potongan yang mulai di hasil tool diperpanjang ke assistant pemanggil, riwayat utama tak berubah, ringkasan dibatasi), whitelist dan gate (tool tulis/bash tidak ada, memori `irreversible` tidak ada, `skill_manage` diizinkan, yang akan bertanya ditolak), single-flight, batal saat `agent_start`, tidak berjalan tanpa tool memori/skills, `run` tidak pernah mereview, tunggu/timeout/lewati saat keluar dengan jam dan timer suntikan, log review dan entri `review/run`, notifikasi tertahan selama prompt.
Tidak dikerjakan: curator/konsolidasi skill, review untuk sesi ACP (v0.3; reviewer sudah netral terhadap front-end), model review terpisah.

### M11: `karsa trajectory export`

Tujuan: tampilan data latih/arsip di atas log sesi, tanpa mengubah log.
File: `src/core/trajectory.ts`, `src/cli/trajectory.ts`, `src/cli/cli.ts`.
Keputusan:
- `karsa trajectory export <session-id|last|path/ke/session.jsonl> [--format sharegpt|messages] [--out <file>]`. Id dan `last` diselesaikan di folder sesi cwd saat ini; argumen berakhiran `.jsonl` atau berisi pemisah path dianggap path (folder sesi juga diterima). Tanpa `--out`, ke stdout. Log tidak pernah ditulis (test: byte identik sebelum dan sesudah).
- `sharegpt` (default; `agent/trajectory.py`): satu baris JSON `{"conversations":[{"from":"system"|"human"|"gpt"|"tool","value":...}], "model", "session_id", "completed", "timestamp"}`. Giliran `system` dari `header.system` (dihilangkan untuk log lama tanpanya). Panggilan tool di giliran `gpt` menjadi `<tool_call>{"name":..,"arguments":..}</tool_call>`; hasil tool (berurutan) digabung menjadi satu giliran `tool` berisi `<tool_response>{"tool_call_id","name","content","is_error"?}</tool_response>` per hasil. Blok opaque (thinking) dibuang; blok konteks pesan user pertama dipertahankan (itu yang dilihat model). `completed` = alasan `turn/end` terakhir adalah `end_turn`; `timestamp` = `createdAt` header (ISO), supaya ekspor deterministik.
- `messages`: satu dokumen JSON `{session_id, model, system?, messages}` dengan `Message[]` hasil replay (deviasi kecil dari "Message[] saja": metadata ikut agar bisa dipakai tanpa log).
Selesai bila test membuktikan: kedua format, urutan giliran dan pembungkus `<tool_call>`/`<tool_response>`, thinking dibuang, konteks dipertahankan, log lama tanpa `system`, `--out`, stdout, id/`last`/path, log byte identik, error jelas untuk sesi tidak ada; e2e: `run` lalu `trajectory export` pada log-nya.
Tidak dikerjakan: redaksi rahasia otomatis (hermes meredaksi; log Karsa sudah dilarang memuat env var/API key, tetapi isi file dan keluaran perintah tetap apa adanya, jadi tinjau sebelum membagikan).

## v0.3: rincian

Bagian ini mengunci keputusan v0.3 (M12-M15): adapter ACP (Agent Client Protocol v1) supaya Karsa bisa dipakai dari klien ACP (Zed, troupe) tanpa UI sendiri. Sumber kebenaran protokol: skema dan dokumen ACP v1 (`schema/v1/schema.json`, `docs/protocol/v1/*.mdx` di repositori ACP), bukan ingatan. Urutan kerja: M12 -> M13 -> M14 -> M15. Aturan v0.1/v0.2 (import, string terlarang, isolasi test, tanpa commit, `package.json` tidak disentuh, tanpa dependensi baru) tetap berlaku. `@agentclientprotocol/sdk` TIDAK terpasang; lapisan JSON-RPC 2.0 ditulis sendiri.

### Aturan import baru

```
src/
  acp/          JSON-RPC 2.0 newline-delimited, validasi params, pemetaan AgentEvent -> session/update, izin, replay, server ACP
  mcp/          klien MCP stdio generik untuk server yang diberikan klien ACP
```

- `acp` hanya boleh mengimpor `core` dan dirinya (tipe `llm/types` hanya lewat re-ekspor `core`). Tidak pernah `cli`, `tools`, `permissions`, `memory`, `prompt`, `skills`, `review`, `mcp`, `config`, `llm`. Di `acp` terlarang seperti di `core`: `console`, `process.*`, `readline`, kode ANSI, string "ingatan", path `.karsa`. Aliran (baris masuk, `write(line)`) disuntikkan oleh `cli`.
- `mcp` satu tingkat dengan `tools`/`permissions`/`memory`/`prompt`/`skills`: boleh mengimpor `core` dan `config` (dan dirinya), tidak saudara-sejajarnya, tidak `cli`. String "ingatan" terlarang (aturan memori).
- Hanya `cli` yang mengimpor `acp` dan `mcp` dan merangkainya. `src/cli/acp.ts` adalah satu-satunya front-end ACP.
- Pemindai (`test/support/arch-scanner.ts`), `test/architecture.test.ts`, `AGENTS.md` ikut diperluas; ada test pemindai yang membuktikan pelanggaran baru gagal.

### Keputusan yang diambil saat membangun (supaya reviewer bisa membantahnya)

- Transport: satu objek JSON per baris, UTF-8, tanpa baris baru di dalam pesan. Di mode `karsa acp` stdout HANYA berisi pesan ACP; semua peringatan, notifikasi review dan baris diagnosa ke stderr. `console.log` dialihkan ke stderr oleh `main.ts` untuk perintah `acp`. Ada test subproses yang mem-parse setiap baris stdout sebagai JSON-RPC.
- Pesan ditangani serentak: tiap request masuk jalan di tugasnya sendiri, jadi `session/prompt` yang panjang tidak menahan `session/cancel` atau jawaban atas request keluar. Penulisan diserialkan (satu baris utuh sekali tulis).
- `$/cancel_request` (opsional di spec) didukung seminimal mungkin: signal handler request itu di-abort. Handler `session/prompt` menyambungkannya ke `agent.abort()`, sehingga jawabannya `stopReason: "cancelled"` (salah satu jawaban yang dibolehkan spec). Handler lain mengabaikannya dan menjawab seperti biasa. Notifikasi dengan metode tak dikenal diabaikan.
- Request sebelum `initialize` dijawab -32600. Metode yang tidak diimplementasi (`authenticate`, `session/set_mode`, `session/set_model`, `session/set_config_option`, ...) dijawab -32601 (`authMethods` kosong, jadi `authenticate` tidak wajib). `session/cancel` adalah notifikasi; bila datang dengan `id`, dijawab `{}`.
- `initialize`: selalu menjawab `protocolVersion: 1`. Kapabilitas klien dicatat; Karsa tidak pernah mengirim update yang tidak diiklankan klien (tidak ada `notice`, `compaction_update`, `plan_update`, ...). **(Diperbarui v0.4:** untuk tiga jenis update v1 standar — `agent_thought_chunk` (hanya bila thinking dihidupkan eksplisit), `plan_update` (dari subagent), `compaction_update` — Karsa kini mengirimnya tanpa cek kapabilitas khusus, karena ketiganya jenis update standar skema v1 yang ditangani semua klien; keputusan "tidak pernah mengirim" tetap berlaku untuk `notice` dan jenis di luar skema stabil. Dua baris ini teks keputusan v0.3; lihat rincian v0.4.)
- Pemetaan event: `text_delta` -> `agent_message_chunk`; thinking/opaque tidak pernah dikirim. Tool call: `tool_call` (pending, judul = nama tool) begitu terlihat di stream (`tool_call_start`) atau paling lambat saat `tool_execution_start` (dengan judul dari `describe`, `rawInput`, `locations`); `in_progress` baru dikirim SESUDAH gerbang izin mengizinkan (loop mengeluarkan `tool_execution_start` SEBELUM `beforeToolCall`, jadi `cli` memasang pengamat gerbang `gateObserver` di `openSession` yang memanggil penerjemah setelah keputusan `allow`); `completed`/`failed` dari `tool_execution_end`. Panggilan yang ditolak berakhir `failed`. Tiap tool call yang pernah diumumkan dijamin mencapai status akhir sebelum jawaban `session/prompt` (juga saat cancel, `max_tokens`, error): sisa yang menggantung ditutup `failed` di `turn_end` dan `agent_end`.
- Jenis tool: `read`/`skill_view` -> `read`; `write`/`edit`/`skill_manage` -> `edit`; `bash` -> `execute`; tool MCP (`mcp__*`) -> `other`; tool lain yang `readOnly` (tool baca memori) -> `search`; sisanya `other`. Pemetaan memakai `Tool.readOnly` dan nama tool Karsa sendiri, tidak pernah nama provider.
- `usage_update {used, size, cost?}` setelah tiap panggilan model, hanya bila jendela konteks diketahui (`size` wajib); `cost` (USD, kumulatif) hanya bila diketahui. `StopReason` core -> ACP sama kosakatanya; `error` menjadi error JSON-RPC (-32603, pesan = teks error, dengan nilai API key disamarkan); error/abort akibat cancel selalu menjadi `cancelled`.
- Izin: `PermissionRequest` -> `session/request_permission` dengan `toolCall` (id, judul, jenis, rawInput, locations terkini) dan opsi Karsa apa adanya (`allow_once | allow_always | reject_once`, id dan nama asli). Hasil `selected{optionId}` yang cocok dengan salah satu opsi -> hasil Karsa; `cancelled`, optionId tak dikenal, bentuk jawaban aneh, error JSON-RPC, atau abort -> `cancelled` (tak pernah dianggap setuju). Saat abort, request keluar dibatalkan (`$/cancel_request`) dan janjinya dilepas.
- `session/prompt`: `text` -> teks; `resource_link` -> `[resource_link] <name> <uri>`; `resource` teks tertanam -> `<resource uri="...">...</resource>`; gambar/audio/blob -> -32602 (tidak diiklankan). Satu prompt sekaligus per sesi (yang kedua -> -32600). Jawaban `{stopReason}` dikirim setelah semua update giliran itu.
- `session/new {cwd, mcpServers}`: `cwd` wajib absolut (relatif -> -32602). Tiap sesi punya sesi memori, server MCP, skills, reviewer, dan gerbang `interactive` sendiri. `sessionId` = id sesi Karsa.
- `session/load`: mencari log sesi untuk cwd itu (`sessions/<encoded-cwd>/<stempel>_<id>`), memutar ULANG seluruh riwayat sebagai `session/update` (`user_message_chunk` hanya dari teks pengguna sendiri, bukan blok konteks yang disuntik; `agent_message_chunk`; `tool_call` dengan status akhir dan isi hasil; panggilan tanpa hasil karena log terpotong -> `failed`), lalu melanjutkan agen di log yang sama (API resume v0.2, perbaikan ekor terpotong), memutar `usage_update`, lalu menjawab `{}`. Sesi tak dikenal -> -32002 dengan `data.sessionId`. `session/resume`: sama tanpa memutar ulang. Sesi yang sudah terbuka di proses ini dipakai ulang (cwd harus sama, kalau tidak -32602; sesi yang sedang menjalankan prompt -> -32600; server MCP yang diminta ulang diabaikan, sesi tetap memakai yang lama); untuk `load`, riwayat diputar dari log di disk.
- `session/list {cwd?, cursor?}`: tanpa `cwd` = sesi semua proyek (cwd diambil dari header log). Terbaru dulu (waktu ubah `session.jsonl`), `title` = teks pengguna pertama (dipotong 80 karakter), `updatedAt` ISO 8601, halaman 50, kursor buram (kursor rusak -> -32602).
- `session/close`: abort; idempoten (sesi tak ada -> `{}`); jawaban TIDAK menunggu: sesudah prompt yang berjalan selesai, review pasca-sesi jalan di latar belakang (dibatasi `review.exit_timeout_s`), server MCP sesi itu dihentikan, memori dihentikan setelah review selesai atau habis waktu. Notifikasi review hanya ke stderr.
- Saat stdin berakhir: abort semua prompt, tunggu prompt selesai, lalu semua sesi ditutup PARALEL (review keluar, memori, MCP) dan proses keluar dengan kode 0. Ctrl+C/interupsi melewati review.
- Config dimuat sekali saat mulai. Masalah config atau API key tidak pernah ke stdout: dilaporkan ke stderr dan tiap `session/new|load|resume` dijawab error JSON-RPC yang menjelaskannya; `initialize` tetap berhasil.
- MCP dari klien: hanya `stdio` (`mcpCapabilities: {http:false, sse:false}`); entri `http`/`sse` dilewati dengan peringatan. Server dijalankan langsung (tanpa shell) dengan env Karsa tanpa variabel API key LLM, ditambah entri `env` server, cwd = cwd sesi. Server gagal start/list dilewati dengan peringatan. Nama tool `mcp__<server>__<tool>` (disanitasi ke `^[a-zA-Z0-9_-]{1,64}$`, tabrakan diberi akhiran). Tool MCP TIDAK diizinkan bawaan (bertanya seperti tool tak dikenal; `allow_always` menyimpan nama tool); `irreversible` hanya bila anotasi `destructiveHint: true`; `readOnlyHint: true` mengisi `Tool.readOnly` (tetap bertanya). Review background tidak pernah mendapat tool MCP.
- `cwd` sesi selalu dari parameter ACP, tidak pernah `process.cwd()`. `openSession` kini menerima `cwd`, `extraTools` dan `gateObserver`.

### M12: Lapisan protokol (`src/acp/`)

Tujuan: JSON-RPC 2.0 dan pemetaan ACP yang murni dan teruji.
File: `src/acp/jsonrpc.ts` (koneksi: baris masuk, `write(line)`, request/response/notifikasi, korelasi request keluar, tutup menolak yang menggantung, `$/cancel_request`), `params.ts` (penjaga params tulisan tangan), `content.ts` (prompt -> teks), `tool-meta.ts` (jenis, judul, locations), `updates.ts` (penerjemah event), `permission.ts`, `replay.ts` (log -> update), `server.ts` (metode ACP di atas `SessionHost` yang disuntikkan), `index.ts`; `src/core/replay.ts` (`conversationItems`).
Selesai bila test membuktikan: framing (parse error -32700, request tak valid -32600, metode tak dikenal -32601, params salah -32602, penanganan serentak, korelasi request keluar, tutup menolak yang menggantung), pemetaan event (chunk teks, urutan tool call dengan izin, setiap tool call mencapai status akhir termasuk saat cancel/max_tokens/error, usage), izin (optionId tak dikenal -> cancelled), konversi prompt, replay.
Tidak dikerjakan: `fs/*`, `terminal/*`, mode/model/config option, `plan`, `session/delete`, `additionalDirectories`, `systemPrompt`.

### M13: Klien MCP generik (`src/mcp/`)

Tujuan: server MCP stdio yang diberikan klien ACP menjadi tool agen.
File: `src/mcp/names.ts` (sanitasi/dedup), `result.ts` (konten MCP -> `ToolResult`), `client.ts` (`connectMcpServers`), `index.ts`.
Selesai bila test (dengan server MCP stdio palsu tulisan tangan di `test/mcp/`) membuktikan: connect, list, call, hasil error, server gagal dilewati dengan peringatan, `stop` mematikan proses, penamaan, anotasi `destructiveHint`/`readOnlyHint`, http/sse dilewati.

### M14: Front-end `karsa acp` (`src/cli/acp.ts`)

Tujuan: merangkai M12-M13 dengan sesi Karsa nyata.
File: `src/cli/acp.ts`, `src/cli/acp-store.ts` (daftar sesi, pencari sesi untuk load), `src/cli/session.ts` (`cwd`, `extraTools`, `gateObserver`), `src/cli/cli.ts`, `src/cli/main.ts`.
Selesai bila test integrasi dalam proses (klien ACP uji lawan front-end asli dengan `FakeLlmClient`) membuktikan: initialize -> session/new -> prompt dengan tool yang butuh izin -> allow_once -> urutan update benar -> `end_turn`; jalur reject; cancel di tengah tool (`cancelled`, tool call berstatus akhir, izin menggantung dilepas); `session/load` memutar riwayat dan prompt berikutnya melihat pesan yang dipulihkan; `session/list`; `session/close`; MCP dari klien; config rusak -> error per sesi.

### M15: Akseptasi e2e dan dokumentasi

Tujuan: bukti dengan proses nyata.
File: `test/e2e/acp.e2e.test.ts` (`karsa acp` sebagai subproses lewat `test/e2e/karsa-process.ts` melawan server OpenAI palsu: satu turn penuh dengan izin `write`, setiap baris stdout adalah JSON-RPC valid, EOF stdin keluar 0 tanpa proses anak tersisa), `README.md`, `AGENTS.md`, dokumen ini.
Yang BELUM terbukti: lihat "Status pelaksanaan" (belum dicoba dengan troupe/Zed sungguhan, belum dengan model sungguhan).

## v0.4: rincian

Semua sisa scope lama dikerjakan dalam satu batch atas perintah owner (2026-12-11): "semua tanpa kecuali" (termasuk keputusan yang tadinya dikunci), commit sekali di akhir, verifikasi eksternal (provider/klien/server sungguhan, POSIX) ditunda ke tahap akhir. Fondasi dulu, lalu ACP, lalu UI. Aturan import v0.1–v0.3 tidak berubah: semua kode baru tinggal di tier yang ada (`core/compaction.ts`, `permissions/shell-scan.ts`, `skills/skills-list.ts`, `memory/mcp-provider.ts`, `cli/{sessions,web,telegram,subagent}.ts`); test arsitektur tidak perlu aturan baru.

Keputusan yang diambil saat membangun (supaya reviewer bisa membantahnya):

- **Kompaksi** (`core/compaction.ts`): saat panggilan terakhir mencapai `threshold_fraction` (default 0,85) dari jendela, bagian lama milik riwayat diganti satu pesan user `<compaction>…` berisi digest deterministik (pola digest review: baris `USER:`/`ASSISTANT[tools:]`/`TOOL RESULT:` terpotong per peran, total 6.000 karakter, baris terbaru dipertahankan); ekor `keep_recent` pesan dipertahankan utuh, dan potongan tidak pernah jatuh di antara hasil tool dan panggilan pembuatnya. Tanpa panggilan model: cepat, murah, dan replayable persis dari entri log `compaction/run {summary, keepRecent, droppedMessages, context?}` (`context` = blok environment/instruksi/skills yang dipasang lagi di depan ringkasan, F0-04). Hanya dilakukan bila hasilnya benar-benar lebih kecil; selain itu guard lama berhenti. `Agent.compactNow()` untuk `/compact` di chat. Konfigurasi `[compaction]`; absen = bawaan.
- **Redaksi trajectory** (`core/trajectory.ts`): `redactSecrets` menyamarkan blok PEM, kredensial di URL, bearer/basic, bentuk kunci umum (`sk-…`, `AKIA…`, `ghp_…`, `xox?-…`, `AIza…`, `hf_…`, JWT), assignment `key = nilai` yang namanya tampak rahasia, dan `ENV_KEY=nilai`. Default menyala di kedua format ekspor; `--no-redact` melewatkannya. Log tidak disentuh.
- **Model review terpisah**: `[review] model/provider/base_url/api_key_env/context_window`; tanpa override, review memakai klien+model utama yang sama (cache prompt tetap berbagi).
- **Kurator**: `ReviewKind` ditambah `curate`; setiap review skill ke-`curator_interval` (default runtime 5) menjadi run kurator (prompt konsolidasi di `review/prompts.ts`, tool skill saja — tanpa tool memori) yang boleh menggabung/mem-patch/menghapus skill pengguna. Log `review/run.kind = "curate"`.
- **Provider memori generik** (`memory/mcp-provider.ts`, nama registry `mcp`): server MCP stdio apa pun dari config `[memory.mcp]` (command/args/env/context_tool/tool_prefix); tool diekspos `memory__<tool>` (anonim `destructiveHint` → irreversible, `readOnlyHint` → readOnly), `context_tool` opsional dipanggil di awal sesi dan setiap kompaksi menjadi blok `<memory-context>`, tidak ada capture turn. `setup`/`doctor` melakukan handshake sungguhan; command dari setup interaktif tetap harus ditulis ke config (setup tidak menulis settings provider — sama seperti provider lain, settings datang dari config yang ada).
- **Sesi**: `findSessionDirAnywhere`/`loadSessionForChat` (id dicari di folder cwd dulu, lalu semua proyek; `last` = sesi terbaru folder cwd, dan bila tidak ada, folder global terbaru dengan pemberitahuan `resuming the session from <folder>`; path tetap didukung) dipakai `chat --resume` dan `sessions --resume`; sesi yang dilanjutkan dari folder lain berjalan di `cwd` header-nya sendiri. Branching = sesi berkas baru: header salinan dengan `parentId` + `branchFromSeq`, entri disalin sampai `--at <seq>`; parent tidak disentuh. Perintah `karsa sessions`, flag `chat --list/--branch/--at`, dan REPL `/sessions`.
- **Skills lengkap**: kondisi frontmatter `platforms:` (alias windows/win32, macos/darwin, linux) dan `tools:` (semua harus ada di sesi) menyaring discovery tanpa menshadow skill berikutnya; `skills_list` (read-only, allow bawaan); `skill_manage delete` hanya root pengguna (folder proyek ditolak; symlink hanya link-nya yang dihapus) dan gate secara khusus tidak pernah menawarkan always/sesi/`--allow-all` untuk delete (allow eksplisit per tool/config tetap bisa); `skill_manage import_url` mengambil satu `SKILL.md` lewat http/https (nama dari frontmatter, batas 512 KB, mengikuti redirect) lalu membuat skill seperti `create`.
- **Thinking**: `StreamEvent` ditambah `thinking_delta`/`thinking_end`; blok riwayat baru `{type:"thinking", text, signature?}`. Anthropic: delta mengalir, blok bertanda tangan disimpan dan diputar ulang; tanpa tanda tangan dibuang saat dikirim. OpenAI-compat: `reasoning_content`/`reasoning` mengalir dan disimpan, tidak pernah dikirim balik. Ditampilkan hanya bila diminta: `[ui] show_thinking`, flag `--show-thinking` (chat/run, digambar redup ke stream info), atau config option ACP `thinking` (`agent_thought_chunk`). Mereduksi: trajectory tetap membuang blok thinking; snapshot memori tetap hanya teks jawaban.
- **Gambar**: `Content` ditambah `{type:"image", data, mediaType}`. OpenAI-compat mengirim `image_url` data-URL (form string polos dipertahankan bila tanpa gambar); Anthropic mengirim blok `image` base64. Masuk lewat (a) blok prompt ACP `image` (`promptCapabilities.image: true`; audio tetap ditolak), (b) hasil tool MCP `image`, (c) baris chat `image:<path> [caption]` atau path gambar polos (png/jpg/gif/webp). Replay menyimpan `parts` di entri `user/message` (field opsional, versi log tetap 1).
- **Tool paralel**: `AgentLimits.parallelTools` (config `[limits] parallel_tools`, atau mode `parallel`). Gate tetap ditanya satu-satu berurutan (tidak ada pertanyaan izin yang tumpang tindih); panggilan yang disetujui lalu berjalan bersamaan. Hasil `turn_end` tetap urutan panggilan; pesan `tool` di riwayat mengikuti urutan selesai (sah untuk kedua API karena ber-id). Default `parallel_tools` mati; sejak 2026-12-30 (PERF-08, rekomendasi audit) defaultnya `tool_concurrency = "safe"`: hanya tool read-only yang berurutan dalam satu balasan yang berjalan bersamaan, tool lain tetap sendirian dan di tempatnya; `"serial"` mengembalikan perilaku lama.
- **Steering/follow-up (core)**: `Agent.steer(text)` mengantrekan pesan user yang masuk setelah hasil tool turn berjalan dan sebelum panggilan model berikutnya (termasuk melewati `end_turn` yang seharusnya mengakhiri prompt); `Agent.followUp(text)` mengantrekan prompt siklus baru sesudah prompt berjalan selesai (promise-nya menyelesaikan dengan hasil follow-up itu); keduanya dibersihkan saat abort. Belum ada permukaan chat/ACP untuk mengirim steer (chat memakai readline sinkron) — API-nya yang teruji.
- **Pemindai shell** (`permissions/shell-scan.ts`): temuan `block` — pipe ke interpreter (`curl … | sh`), redirect ke berkas berpola rahasia — ditolak sebagai deny tepat sesudah hard deny, mengalahkan config allow/`--allow-all`/saved/sesi. Temuan `warn` — substitusi perintah, redirect keluar folder, `find -exec/-delete`, `xargs`, sudo, dump env, `eval`, `chmod/chown -R` luas, `rm/mv/cp` keluar folder, unduhan ke berkas — membuat gate tidak menawarkan always/sesi dan menandai ringkasan pertanyaan `[shell scan: <aturan>]`. `block` sengaja mengalahkan allow eksplisit config: itu keputusan v0.4 yang paling jauh dari urutan lama.
- **Mode**: `minimal` = hanya tool `readOnly`; `standard` = seperti sebelumnya; `parallel` = standard + `parallelTools`. Sumber: flag `--mode` (chat/run), `[mode] default`, atau ACP `session/set_mode` (berlaku live lewat `Agent.setTools`/`setParallelTools`).
- **Sub-agent** (`cli/subagent.ts`, wiring di `cli/session.ts`): tool `subagent {prompt}` menjalankan `Agent` anak dengan prompt dari model, tool yang sama kecuali `subagent` itu sendiri (satu tingkat saja), gate yang sama (termasuk observer ACP), `maxTurns` dari `[subagent]` (default 10), model terpisah opsional (`[subagent] model`), log di sink memori (tidak menulis sesi sendiri), dan abort induk merambat. Hasilnya teks akhir anak + kaki `[subagent: N model calls, $x]`. Di ACP, jalannya dilaporkan sebagai `plan_update` (`in_progress` → `completed`/`failed`).
- **Server MCP bersama (PERF-07, 2026-12-31):** `[mcp.servers.<nama>] shared = true` membuat sesi-sesi `karsa serve` memakai satu koneksi (`src/mcp/pool.ts`), berkunci hash perintah/URL, env, folder awal, trust, dan batas waktu; hitungan pemakai, ditutup 60 detik sesudah yang terakhir. Tool, izin, batas teks, dan peringatan tetap per sesi. Bawaan tetap satu per sesi, karena server bisa menyimpan keadaan per koneksi. Provider memori tidak dibagi.
- **ACP dilengkapi**: `authenticate` → `{}`; respons `session/new|load|resume` kini membawa `modes` (availableModes + currentModeId), `models` (availableModels dari model config + kunci `[pricing]`) dan `configOptions` (`mode`, `model`, `thinking`); `session/set_mode`/`set_model` mengirim `current_mode_update`/`current_model_update`; `session/set_config_option` menerapkan salah satu dari ketiganya dan menjawab `configOptions` terbaru; `session/delete` menutup sesi yang terbuka lalu menghapus folder lognya (host `delete` untuk yang tak terbuka, tak dikenal → -32002, tanpa dukungan host → -32601). `additionalDirectories` diteruskan ke gate (read tanpa bertanya) dan ke blok `<environment>`; sesi yang sudah terbuka memakai ulang folder lamanya. `systemPrompt` menggantikan prompt statis (guidance memori tetap ditambahkan). Delegasi klien: bila `initialize` mengiklankan `fs.readTextFile`/`writeTextFile`, tool `read`/`write` lokal diganti wrapper yang memanggil `fs/read_text_file`/`fs/write_text_file` (argumen tetap divalidasi; pemindahan offset/limit dan truncasi tetap di sisi Karsa); bila `terminal: true`, tool `bash` berjalan lewat `terminal/create|wait_for_exit|output|kill|release` dengan timeout dari config bash. `plan_update` hanya bersumber dari subagent (model yang mengeluarkan "rencana" sendiri belum ada di Karsa). `compaction_update` dikirim saat kompaksi otomatis/manual terjadi selama prompt ACP. Kapabilitas yang diiklankan: gambar di prompt, MCP http/sse, `sessionCapabilities.delete`.
- **MCP remote** (`src/mcp/client.ts`): `McpRemoteServer {transport: "http"|"sse", url, headers}`; streamable HTTP lewat `StreamableHTTPClientTransport`, SSE lewat `SSEClientTransport` (keduanya dari entri utama `@modelcontextprotocol/client` v2.5), header statis diteruskan pada semua request (SSE: lewat fetch pembungkus karena transport stream-nya tidak punya opsi header). Penamaan, anotasi, timeout, dan stop sama seperti stdio.
- **Web UI** (`cli/web.ts`, `karsa serve`): satu server `node:http`, satu halaman HTML/JS sebaris (tanpa dependensi baru), API JSON + SSE per sesi. Izin: pertanyaan dikirim sebagai event `permission`, jawaban lewat `POST .../permission`. **(Diperbarui pasca-review:** token (`--token`/`KARSA_WEB_TOKEN`) **wajib** untuk bind non-loopback — server menolak mulai tanpanya; di bind loopback, header `Host` non-loopback dan `Origin` non-loopback ditolak (anti DNS-rebinding/CSRF); query `?token=` hanya untuk halaman dan stream EventSource, API selalu butuh header `x-karsa-token`, dibandingkan timing-safe.) Bind default `127.0.0.1` — bukan untuk diekspos ke jaringan tanpa token dan reverse proxy Anda sendiri.
- **Telegram** (`cli/telegram.ts`, `karsa telegram`): getUpdates long-polling; sesi per chat; izin dijawab dari chat berikutnya (angka atau y/a/s/n) dan tidak pernah masuk antrean pesan biasa; `/cancel` langsung meng-abort; allowlist kosong menolak semua (dengan balasan berisi chat id-nya agar mudah diatur); review latar belakang berjalan dan notifikasinya menjadi pesan. Token hanya dari env var yang dinamai config.

## Risiko dan pertanyaan terbuka

Pertanyaan untuk owner:
1. Lisensi: sudah diputuskan, Apache-2.0.
2. Sudah dijawab: paket PyPI `ingatan` milik owner; setup memakai `uv tool install ingatan`.
3. Provider dan API key mana yang tersedia untuk test pertama, dan apa model default?
4. Sudah dijawab: nama paket npm dan nama perintah adalah `karsa`.

Risiko:
- Parsing keluaran `ingatan doctor` berbasis teks (tidak ada `--json`); format bisa berubah.
- Latensi start Python di Windows: diukur di M7, sekitar 18 detik untuk dua proses `karsa` berurutan yang masing-masing menjalankan server ingatan (provider memori nyata di sandbox); bukan penghalang, tetapi terasa.
- Proses anak Bun di Windows: teruji di M3 dan M7 (Git Bash, kill pohon proses, UTF-8).
- Server model yang menerima koneksi lalu diam: sebelumnya `karsa run` bisa menggantung selamanya (ditemukan lewat proses yang tertinggal dari uji manual). Sekarang kedua adapter punya batas waktu: `llm.connect_timeout_s` (bawaan 180 detik sampai header respons tiba, per percobaan; timeout dihitung error jaringan sehingga ikut retry) dan `llm.idle_timeout_s` (bawaan 300 detik jeda terpanjang antar potongan respons; lewat batas = satu event error, tidak di-retry). `0` mematikan. Batas ini baru teruji dengan timer palsu dan satu e2e melawan server yang diam; nilai bawaannya belum dicoba terhadap provider sungguhan.
- Build `ingatan` terpasang lebih tua daripada sumbernya dengan nomor versi sama; kemampuan harus dideteksi, tidak bisa disimpulkan dari versi.
- Aturan allow berbasis prefiks bisa dikelabui; ini bukan sandbox.
- Kompaksi (v0.4) menggantikan riwayat lama dengan ringkasan deterministik — ia bisa menghilangkan detail yang ternyata masih dibutuhkan; matikan dengan `[compaction] enabled = false` untuk kembali berhenti di 85% window. Ringkasannya dibuat tanpa panggilan model (cepat dan bisa direproduksi saat replay), jadi kualitasnya lebih kasar dari ringkasan model.
- Skill adalah instruksi yang akan diikuti model di sesi berikutnya. Apa pun yang dibaca model selama percakapan (file, keluaran perintah, halaman web yang diambil lewat bash) bisa mengarahkan isi skill/memori yang ditulis review, jadi skill baru diperlakukan seperti kode orang lain: tinjau `~/.karsa/skills` setelah notifikasi `[review: skill_manage ...]`. Skill proyek di `.agents/skills` ikut repositori seperti AGENTS.md: hanya bekerja di repositori yang dipercaya.
- Log sesi di `~/.karsa/sessions` berisi isi file dan keluaran perintah dalam teks biasa; nilai env var dan API key tidak boleh pernah ditulis ke log.
- Perilaku reasoning tiap vendor berbeda.
- ACP: tool MCP dari klien adalah kode orang lain yang dijalankan dengan env Karsa (tanpa variabel API key LLM, tetapi dengan variabel lain seperti token layanan lain di env); karena itu tool-nya selalu bertanya dulu, tetapi proses server itu sendiri dijalankan begitu sesi dibuat. Klien yang tepercaya yang menentukan `mcpServers` (spesifikasi ACP menganjurkan klien meminta persetujuan pengguna atas perintah, argumen dan nama env).
- ACP: yang diberikan klien lewat `cwd` dipercaya sebagai folder kerja sesi; model bisa membaca di dalamnya tanpa pertanyaan (aturan izin yang sama dengan `chat`).
- ACP: review keluar saat stdin berakhir (sampai `review.exit_timeout_s`, bawaan 60 detik) menahan proses keluar; klien yang tidak sabar dan membunuh proses memotongnya. Matikan dengan `[review] enabled = false` atau `on_exit = false`.
- ACP: spesifikasi dan skema ACP bergerak (skema v1 yang dipakai sudah memuat hal baru seperti `messageId`, subagent, notice dan kompaksi); Karsa hanya mengiklankan dan mengirim bagian stabil yang dibutuhkannya. `agent_thought_chunk` hanya dikirim bila diminta eksplisit (config/`thinking` option); `plan_update`/`compaction_update` adalah jenis update v1 standar dan dikirim apa adanya; `notice` tidak pernah dikirim.
- Ketersediaan nama `karsa` di registry npm: dicek 2026-12-11, registry menjawab 404 (nama tampak bebas). Tetap cek sekali lagi tepat sebelum publish pertama; bila sudah terpakai, pakai nama ber-scope dan pertahankan nama perintah `karsa`.
- Cek saat implementasi: nama paket klien MCP, parser TOML, harga model, detail API provider.

Usulan hulu untuk ingatan (tidak memblokir v0.1):
- `ingatan doctor --json`, agar Karsa tidak perlu mem-parse teks.
- Cara membuat file proyek yang hanya berisi `business` (tanpa `agent`), yang akan menghilangkan efek samping pada harness lain.

## Revisi Fase 1–2 audit: loop inti, penjaga, dan pencarian

Status (revisi atas implementasi owner, temuan review #4, #7, #10, #11, #16, #19, #25, #28): F1-03..F1-09, F1-12, F1-14, F1-16, F2-11, F2-14 (ranker dan `history`; `[mcp] deferred` mengikuti temuan #18) dan F2-15 punya test akseptasi. Default yang berlaku: K6 = 0 lanjutan, K7 = stop-gate mati, `history` mati (`[sessions] history_tool`, gate G2), `[search] backend = "builtin"`.

Keputusan yang diambil saat merevisi (supaya reviewer bisa membantahnya):

- **ripgrep hanya pencocok.** Daftar file selalu dari walker bawaan; aturan lewati (rahasia, `.karsa`, `.gitignore`, ukuran, `include`) dan format hasil jadi satu untuk dua backend.
- **Id bingkai konten tak dipercaya** diturunkan dari sumber+isi (bukan acak), supaya loop guard mengenali hasil yang sama; isi tetap tidak bisa menutup bingkai karena setiap tag dan id di dalamnya dinetralkan.
- **`max_total_tokens` menghitung semua token**, termasuk baca/tulis cache; biaya diatur `max_cost_usd`.
- **Reminder stream rule pada jawaban terakhir** disimpan di memori dan ikut prompt berikutnya (tidak menambah turn). Pada `karsa run` sekali jalan reminder itu tidak sampai ke model.


## Revisi akhir: instruksi, redo berkas, fallback, dokumen (2026-12-23)

- **F1-15:** AC1–3 sekarang punya test (`test/prompt/project-instructions.test.ts`, `test/cli/instructions.test.ts`), diuji dengan model palsu di Linux. Default: `[instructions] user = true`, `nested = false`. Diperbaiki: `max_chars` di bawah 2.000, symlink berkas user ke berkas rahasia, dua berkas per folder tanpa batas total, dan sub-agent yang tidak mendapat berkas nested.
- **F2-03 AC4:** `/rewind redo` mengembalikan berkas juga (`test/cli/rewind-redo.test.ts`). Desain: redo ditulis sebagai commit `redo of <commit>` di repo shadow; perencana `/undo` mengabaikan pasangan rewind+redo. Keadaan redo hanya di memori (hilang saat resume), mati oleh prompt baru.
- **F1-20 AC2:** `src/llm/fallback.ts` 156–163 tercakup. `docs/LIVE-CHECKLIST.md` diperbarui; diisi owner (K14: Linux wajib, Windows/macOS sebelum rilis).
- **Belum:** laporan eval F2-13 (AC5). `karsa eval` memakai tool bawaan tanpa `anchors`/`apply_patch`, jadi perbandingannya harus lewat `karsa run` (langkah di checklist).

## Engine eksternal Claude (permintaan owner, 2026-12-23)

Dua engine opt-in di mana pekerjaan sesi dilakukan Claude Code milik pengguna sendiri, tanpa diubah, dan Karsa menjadi kokpit: `claude-cli` (selesai) dan `acp` (selesai: klien ACP di `src/acp`, driver `cli/engine/acp-agent.ts`). Kode: `src/cli/engine/` (driver, penerjemah stream-json murni, `ExternalAgent`, server MCP `karsa`), `cli/session/external-session.ts`, `core/agent-like.ts`. Aturan import baru: `engine` tidak mengimpor folder cli lain; hanya `session` yang membangunnya, dan hanya dimuat saat engine dipilih (dijaga test closure).

Keputusan (supaya reviewer bisa membantahnya):

- **Claude tidak diubah:** tidak ada `--tools`, `--strict-mcp-config`, `--setting-sources`, `--bare`, `--permission-mode`, atau system prompt pengganti; Karsa hanya menambah server MCP dan permission prompt tool. Kredensial Claude tidak pernah dibaca atau diteruskan; marker sesi Claude induk (`CLAUDECODE` dan kawan-kawan) dibuang dari env anak.
- **Riwayat cermin:** hanya lewat `messageFromEntry` dari data yang dicatat, jadi replay eksak. Urutan per turn: assistant, tool/call, permission, tool/result.
- **Izin:** hanya "sekali" atau "tolak" (tanpa grant sesi; di engine `acp` `allow_always` milik agen hanya dipakai bila tidak ada `allow_once`, dengan notice); perintah katastrofik dan `estop resume` ditolak Karsa juga. Tool memori Karsa yang bisa dibatalkan diizinkan tanpa bertanya, seperti di engine Karsa.
- **Engine `acp` (default yang dipakai):** label dari `[engine.acp] name`; resume, lalu load, lalu sesi baru + `engine/rebind`; id sesi dari agen dicatat sebagai `engine/rebind` (header memuat `externalId` kosong); batal = `session/cancel` lalu akhiri pohon proses bila percakapannya bisa dilanjutkan; `doctor` hanya memeriksa `command` (tidak menjalankan `npx`); daftar perintah agen (`available_commands_update`) belum diteruskan ke front end dan `plan` hanya lewat `onPlan` (tidak ada notice di terminal).
- **Redaksi untuk kedua engine** dilakukan di `ExternalAgent` (`cli/engine/engine-redact.ts`), termasuk rahasia yang terpotong di dua delta (`SecretRedactor.heldBack`). `karsa schedule` memaksa engine Karsa.
- **Belum diverifikasi terhadap adapter asli** (semua test memakai `test/support/fake-acp-agent.ts`): nama tool di `_meta.claudeCode.toolName`, bentuk `auth/status`, resume/load, opsi model, `usage_update`/cost, MCP HTTP, dan apa yang adapter lakukan pada `session/cancel`.
- **Belum diverifikasi terhadap `claude` asli** (semua test memakai tiruan `test/support/fake-claude.ts`): nama field input permission prompt tool (`tool_name`, `input`, `tool_use_id`, diambil dari permintaan `can_use_tool` SDK), bentuk baris stream pada versi terpasang, perilaku SIGINT, dan `claude auth status` pada versi lama. Butuh uji langsung oleh owner sebelum dianggap terbukti.

## Pemilih model, `karsa` polos, dan penyegaran launcher (permintaan owner, 2026-12-23)

**Selesai, diuji di Linux dengan model dan provider palsu.** `/model` memberi daftar (picker di TTY chat, daftar bernomor di tempat lain), `karsa` tanpa argumen membuka chat di terminal, dan `karsa update` menulis ulang launcher. Kode: `cli/session/model-catalog.ts`, `cli/session/model-command.ts`, `cli/frontends/chat/chat-model.ts`, `cli/store/provider-models.ts`, `cli/launcher.ts`. Test: `test/cli/model-picker.test.ts`, `launcher.test.ts`, `update.test.ts`, `cli.test.ts`.

Keputusan (supaya reviewer bisa membantahnya):

- Model yang baru dipakai (dari ledger biaya) hanya ditawarkan bila daftar provider tidak diketahui atau memuatnya, supaya model milik provider lama tidak muncul.
- Model yang ada di daftar boleh dipilih tanpa `--force` walau katalog tidak mengenalnya.
- `--shim-only` / `-ShimOnly` tidak pernah mengambil alih `karsa` milik clone lain.
- **Belum diverifikasi:** `install.ps1 -ShimOnly` di Windows (termasuk penulisan ulang `karsa.cmd` yang sedang berjalan), dan daftar model dari provider sungguhan.


## Favorit, bagian per provider, dan pencarian di `/model` (permintaan owner, 2026-12-23)

**Selesai, diuji di Linux dengan provider palsu dan server lokal.** Kode: `cli/session/session-providers.ts` (daftar provider dan perpindahan), `model-view.ts` (bagian), `model-search.ts` (pencarian), `model-catalog.ts`, `model-command.ts`, `cli/store/model-favorites.ts`, `llm/origin.ts`, entri log `model/switch` (`core`). Test: `test/cli/model-providers.test.ts`, `model-search.test.ts`, `model-picker.test.ts`, `test/llm/origin.test.ts`, `test/core/model-switch.test.ts`.

Keputusan (supaya reviewer bisa membantahnya):

- Provider = `provider` + `base_url` + `api_key_env`; id-nya hash, sehingga log, favorit, dan ledger tidak memuat URL atau nama key. Mengubah salah satunya di config membuat favorit dan pilihan lama provider itu tidak terpakai.
- Blok khusus provider (thinking bertanda tangan, opaque, `providerData`) ditandai `origin` dan disaring saat dikirim, bukan dihapus dari riwayat: replay dan rewind tetap sama, dan kembali ke provider asal mengirimnya lagi. Blok tanpa tanda dianggap milik provider utama.
- Model yang disebut config untuk peran (`[models]`, mode, `[subagent]`, `[review]`, `[compaction]`) tetap milik provider utama. Review/compaction/sub-agent tanpa model sendiri ikut provider sesi.
- `/model` kini memulihkan pilihan saat `--resume` (dulu kembali ke model config). Pindah provider ditolak selagi turn berjalan.
- "Satu-satunya yang cocok langsung dipakai" tidak berlaku untuk kecocokan fuzzy pada teks mirip id utuh: hanya disarankan.
- **Belum diverifikasi:** provider sungguhan (termasuk replay riwayat lintas provider, mis. `reasoning_content` DeepSeek setelah giliran model lain), dan TTY sungguhan (Ctrl+F).

## Keyboard mati di `karsa chat` sesudah pertanyaan izin (laporan owner di Windows, 2026-12-23)

**Diperbaiki, diuji di Linux saja (konsol palsu yang tuli sesudah `pause()`, dan pseudo-terminal asli); belum diverifikasi di Windows.** Terminal diambil sekali per `karsa chat` (`cli/ui/tty-input.ts`): raw mode dan satu listener dari awal sampai keluar; pembaca lain memakai stream pengganti stdin, jadi `pause`/`setRawMode` mereka tidak sampai ke terminal. `karsa setup` tidak diubah (masih mengambil dan melepas terminal per pertanyaan). Bila masih macet di Windows: minta owner menjalankan dengan `KARSA_DEBUG_INPUT=1` dan mengirim `<home>/logs/input-debug.log`.

<a id="karsa-desktop"></a>

## Karsa Desktop, aplikasi Mac (permintaan owner, 2026-12-30)

Spesifikasi [`desktop/PRD.md`](desktop/PRD.md), rencana [`desktop/PLAN.md`](desktop/PLAN.md), desain `desktop/design/`.

**Selesai ditulis: mesin (M1, M2), UI (M3, M4), paket DMG, dan dokumentasi. Belum diterima:** pengukuran dan uji dengan orang (Task 22) terpisah.

> **ANGKA PENERIMAAN (PRD §4):** diukur terpisah; hasilnya di [`desktop/ACCEPTANCE.md`](desktop/ACCEPTANCE.md). Bagian ini sengaja tidak memuat angkanya.

Gerbang G1: percobaan awal tidak meloloskan semuanya. Owner memutuskan tetap memakai Blood (2026-12-30): kotak tulis memakai `NSTextView` asli (`macos/composer.m`), G1.1 (RAM/CPU) dan G1.5 (frame saat menggulir) diukur ulang di Task 22.

Keputusan (supaya reviewer bisa membantahnya):

- Token web dikirim lewat environment sesuai rencana, walaupun proses pengguna yang sama bisa membacanya (`ps eww`). Alternatifnya pipe stdin.
- Kartu izin tidak menerima Enter dan angka selama kotak tulis berisi teks atau baru diketik (kurang dari 3 detik), sampai Tab atau klik.
- `--full-diffs` hanya dipakai aplikasi; batas diff CLI, `serve` biasa, Telegram, dan ACP tidak berubah.
- Menyimpan setup menutup sesi yang dibuat dengan config lama dan membukanya lagi di config baru dengan mode kerja, mode izin, plan mode, dan tingkat usaha yang sama. `[[llm.fallback]]` tidak dihapus, hanya diberitahukan.
- Jawaban yang terpotong karena mesin mati tetap tampil dengan keterangan bahwa ia tidak tersimpan.

Menunggu konfirmasi owner: folder yang dipilih di aplikasi tidak dipercaya sebelum `karsa trust` (biarkan, atau tanya di aplikasi); tingkat usaha pilihan tidak ikut ke model lain; PageUp/Down di kotak tulis menggulir percakapan; teks "Jawaban di atas terpotong karena mesin berhenti, dan tidak tersimpan."; dan apakah wordmark di dalam aplikasi ikut memakai logotype baru.

Diuji pada 2026-12-30 dengan model tiruan: `blood check` bersih, `blood test` 301/301, `bun run typecheck` bersih, `bun test` 4571 lulus, 20 dilewati, 1 gagal (`bash output backpressure`, batas waktu; saat diulang sendiri sempat gagal tiga kali lalu lulus, dan `src/tools/bash.ts` tidak berubah, jadi dibaca sebagai beban mesin). Satu alur ujung ke ujung dengan mesin asli (setup, izin, mesin dimatikan lalu menyala lagi, ganti penyedia, keluar) dijalankan sebelum perbaikan review terakhir.

Yang BELUM diverifikasi: lihat "Belum diverifikasi" di [README](../README.md#id-desktop). Perbaikan review terakhir belum dicoba di jendela sungguhan, dan CI tidak membangun atau menguji `blood/karsa_desktop`.

Belum dikerjakan: mode izin, plan mode, dan tingkat usaha tidak tersimpan di log sesi (hilang setelah aplikasi ditutup, juga pada jalur buka ulang lain di web); umur sesi memakai zona waktu hari ini, sehingga bisa meleset sehari di sekitar pergantian DST.
