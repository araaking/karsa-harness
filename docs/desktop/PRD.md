# PRD: Karsa Desktop (MVP)

Status: draf, menunggu persetujuan owner. Tanggal: 2026-12-30.
Rencana pelaksanaan: [PLAN.md](PLAN.md). Desain: [design/](design/), sumbernya `Karsa Desktop.figcraft`, halaman "Layar dengan sidebar" (layar setup ada di "Layar dengan tab").

## 1. Ringkasan

Aplikasi Mac untuk Karsa. Orang yang tidak pernah membuka terminal bisa memasang Karsa, menghubungkan model, memilih folder, memberi tugas, dan menjawab pertanyaan izin.

Aplikasinya terdiri dari dua proses:

```
Karsa.app
├── UI (Blood, pkg/ui)            jendela, chat, izin, setup
│     │  HTTP + SSE di 127.0.0.1, token acak per peluncuran
└── Mesin Karsa (Bun, executable) `karsa serve`, kode yang sama dengan CLI
```

Mesin tetap TypeScript. Kunci API dan koneksi HTTPS ke penyedia model hanya ada di mesin, tidak pernah lewat TLS milik Blood.

## 2. Masalah

- Pemasangan butuh Bun, `git clone`, dan terminal.
- `karsa setup` hanya bisa dijalankan di terminal. `karsa serve` menolak menyala sebelum config ada.
- Web UI sekarang tidak menampilkan riwayat sesi lama, menampilkan jawaban sebagai teks mentah, dan tidak punya pilihan model.

## 3. Pengguna

| Siapa | Kebutuhan |
|---|---|
| Utama: pemilik usaha atau pekerja kantor yang nyaman dengan Mac tetapi tidak dengan terminal | Memberi tugas pada folder kerja, tahu apa yang akan diubah, bisa menolak |
| Kedua: pengguna Karsa CLI | Melihat beberapa sesi sekaligus tanpa beberapa jendela terminal |

Ini asumsi dari permintaan "biar user gampang pakai". Belum ada wawancara pengguna.

## 4. Tujuan dan ukuran keberhasilan

| Tujuan | Ukuran |
|---|---|
| Bisa dipakai tanpa terminal | 3 dari 3 orang yang belum pernah memakai Karsa mendapat jawaban pertama tanpa dibantu. Kunci API disiapkan lebih dulu |
| Ringan saat diam | RSS seluruh proses ≤ 140 MB, 60 detik setelah dibuka |
| Tidak membengkak | RSS seluruh proses ≤ 300 MB setelah 200 balasan panjang dalam satu sesi |
| Tidak memakan baterai | CPU rata-rata ≤ 1% selama 30 detik saat diam |
| Cepat dibuka | Jendela siap dipakai ≤ 3 detik |
| Ukuran wajar | `Karsa.app` ≤ 150 MB |

Angka RAM saat diam diambil dari percobaan Electrobun di Mac ini (140 sampai 184 MB, tiga kali ukur). Kalau versi Blood tidak lebih ringan dari itu, tidak ada alasan menanggung risikonya.

## 5. Ruang lingkup MVP

### Setup (layar 1, 2)
- **R1** Tanpa config, aplikasi membuka layar setup, bukan pesan error.
- **R2** Penyedia: Anthropic, OpenRouter, OpenAI, DeepSeek, Vercel AI Gateway, Ollama, LM Studio, Lainnya. Ollama dan LM Studio tidak meminta kunci.
- **R3** Kunci diuji dengan meminta daftar model. Hasilnya diterima, ditolak, atau tidak bisa dihubungi, masing-masing dengan pesan sendiri.
- **R4** Kunci disimpan di `~/.karsa/.env` (mode 0600), sama seperti CLI. Config lama dicadangkan ke `config.toml.bak`.

### Sesi (layar 3, 7)
- **R5** Sidebar mengelompokkan sesi per folder, terbaru di atas, dengan waktu terakhir dipakai. Sidebar bisa disembunyikan (⌘B).
- **R6** Status sesi terlihat tanpa membukanya: bekerja, atau menunggu jawaban.
- **R7** Sesi baru dimulai dengan memilih folder: dari folder yang pernah dipakai, atau lewat dialog macOS.
- **R8** Membuka sesi lama menampilkan riwayatnya tanpa menyalakan sesi itu. Sesi menyala saat pesan pertama dikirim.
- **R9** Cari sesi menurut judul dan folder (⌘K).

### Percakapan (layar 4)
- **R10** Jawaban muncul bertahap, dengan markdown: judul, tebal, miring, kode sebaris, blok kode, daftar, tautan, tabel.
- **R11** Setiap pemakaian tool tampil satu baris: aksi, target, hasil. Perubahan file tampil sebagai diff.
- **R12** Pesan yang dikirim selagi Karsa bekerja menjadi arahan tambahan. Esc dan tombol berhenti menghentikan tugas.
- **R13** Jawaban, blok kode, dan perintah bisa disalin.
- **R14** Kalau tugas berhenti karena error atau batas, alasannya tampil di percakapan.

### Izin dan pertanyaan (layar 5)
- **R15** Pertanyaan izin menggantikan kotak tulis dan menampilkan perintah atau diff secara lengkap. Pilihannya: izinkan sekali, selalu di proyek ini, selama sesi ini, tolak dengan alasan. Pilihan yang tidak ditawarkan mesin tidak ditampilkan.
- **R16** Semua pilihan bisa dijawab dari keyboard: Enter, angka, Esc.
- **R17** Pertanyaan `ask_user` memakai bentuk yang sama, termasuk jawaban bebas.
- **R18** Pertanyaan di sesi yang sedang tidak dibuka tidak batal sendiri selama aplikasi hidup.

### Model (layar 6)
- **R19** Ganti model, tingkat usaha, dan mode izin dari kotak tulis. Daftar model bisa dicari, dan favorit ada di atas.

### Hidup dan mati (layar 8)
- **R20** Keluar saat ada tugas berjalan meminta konfirmasi. Saat tidak ada tugas, langsung keluar.
- **R21** Mesin selalu ikut mati, juga saat aplikasi crash atau dimatikan paksa.
- **R22** Kalau mesin mati, aplikasi mengatakannya dan menawarkan menyalakan ulang. Percakapan yang sudah tersimpan tetap ada.

## 6. Di luar MVP

- Windows dan Linux, Mac Intel, update otomatis, notarization.
- Sesi disematkan dan daftar "Terakhir diubah Karsa". Keduanya ada di desain, tetapi belum ada di Karsa.
- Layar Pengaturan penuh. MVP hanya memberi jalan kembali ke layar setup.
- Lampiran gambar, MCP, skills, checkpoint dan undo, jadwal, tema terang, bahasa selain Indonesia.
- `ingatan` dibungkus di aplikasi. Config yang sudah memakainya tetap jalan. Config baru dari aplikasi memakai memori `none`.

## 7. Syarat lain

- **Keamanan:** bind hanya ke `127.0.0.1`. Token acak dibuat aplikasi tiap peluncuran dan dikirim lewat environment, bukan argumen. Token dan kunci API tidak pernah masuk log, URL, atau pesan error.
- **Privasi:** tidak ada telemetri.
- **Aksesibilitas:** semua tindakan bisa lewat keyboard, kontras teks minimal 4,5:1, kontrol punya nama untuk VoiceOver.
- **Kompatibilitas:** `~/.karsa` dipakai bersama CLI. Aplikasi tidak mengubah format log atau config.
- **Bahasa:** semua teks buatan aplikasi berbahasa Indonesia. Teks dari mesin dan model tampil apa adanya.
- **Platform:** macOS 15 ke atas, Apple Silicon.

## 8. Pendekatan

| Pilihan | Untung | Rugi |
|---|---|---|
| **UI Blood, mesin Karsa apa adanya (dipilih owner)** | Tanpa mesin browser, berpeluang paling ringan, sejalan dengan `blood/*` yang sudah ada | Blood masih pre-alpha, UI ditulis dari nol, beberapa hal dasar belum ada (bagian 9) |
| UI web dalam Electrobun | Sudah dicoba di Mac ini dan jalan | Tetap memakai WebKit, dan Electrobun cepat berubah |
| Seluruh mesin ditulis ulang dalam Blood | Satu bahasa | Sekitar 60 ribu baris, dan TLS Blood belum diaudit untuk membawa kunci API |

Karena UI hanya bicara lewat HTTP, pembungkusnya bisa diganti tanpa mengubah mesin. Itu yang membuat jalan cadangan di bagian 10 murah.

## 9. Risiko

| Risiko | Bukti | Penanganan |
|---|---|---|
| Teks campuran (tebal, kode sebaris) dalam satu paragraf belum didukung | [blood#3273](https://github.com/anomalyco/blood/issues/3273) dan [#6568](https://github.com/anomalyco/blood/issues/6568) masih terbuka | Dibuktikan di gerbang G1 |
| Pilih teks dengan mouse belum ada di kolom isian satu baris, dan belum ditemukan untuk teks biasa | [blood#3124](https://github.com/anomalyco/blood/issues/3124) masih terbuka | G1. Tombol "Salin" menjadi pengganti minimum untuk teks chat |
| Keyboard mati setelah jendela ditutup lalu dibuka | [blood#6240](https://github.com/anomalyco/blood/issues/6240), terakhir dilihat terbuka 26 Desember | MVP satu jendela, diuji di G1 |
| Blood sering merusak kode lama | v0.0.19 sampai v0.0.27 terbit dalam 9 hari | Versi dikunci di `package.blood`, dan naik versi menjadi pekerjaan tersendiri |
| Mesin versi executable kehilangan modul WASM | Sudah terbukti: modul pencarian dan izin tidak termuat setelah `bun build --compile`, lalu diam-diam memakai TypeScript | PLAN Task 1 |
| Regex khusus JavaScript di `grep` gagal di executable | `grep-regex.ts` menjalankan `process.execPath` dengan berkas `.ts`, padahal di executable `execPath` adalah Karsa sendiri. Dibaca dari kode, belum dicoba | PLAN Task 2 |
| macOS memblokir aplikasi tanpa notarization | Belum ada identitas penandatangan di Mac ini | Uji terbatas dengan petunjuk buka manual. Akun Apple Developer diputuskan sebelum rilis umum |

## 10. Gerbang G1: Blood lanjut atau tidak

Diputuskan dari percobaan kecil sebelum UI sungguhan dibangun. **Semua** syarat wajib harus lolos, diukur di Mac ini (M1, 8 GB).

| No | Syarat | Wajib |
|---|---|---|
| G1.1 | RAM dan CPU memenuhi angka di bagian 4, termasuk setelah 200 balasan panjang | ya |
| G1.2 | Satu paragraf berisi teks biasa, tebal, dan kode sebaris membungkus baris dengan benar | ya |
| G1.3 | Kotak tulis beberapa baris: Shift+Enter, tempel, undo, pilih dengan keyboard, huruf beraksen lewat dead key | ya |
| G1.4 | Tombol salin menaruh teks yang benar di clipboard | ya |
| G1.5 | Menggulir 500 pesan tanpa frame di atas 33 ms, selagi teks baru masuk | ya |
| G1.6 | Aplikasi dimatikan dengan `kill -9`, mesin mati dalam 2 detik | ya |
| G1.7 | Memilih teks dengan mouse di kotak tulis | tidak, tetapi dicatat |
| G1.8 | Memilih teks jawaban dengan mouse | tidak, tetapi dicatat |

**Kalau gagal:** UI dibuat dengan Electrobun memakai desain, API, dan mesin yang sama. Keputusannya di tangan owner setelah membaca hasil ukur.

## 11. Keputusan yang perlu dikonfirmasi owner

| No | Keputusan | Usulan |
|---|---|---|
| D1 | Bahasa antarmuka MVP | Indonesia saja |
| D2 | Memori untuk config baru dari aplikasi | `none`, karena `ingatan` butuh `uv` |
| D3 | Cara membagikan MVP | DMG tanpa notarization, untuk penguji yang dikenal |
| D4 | Kalau G1.7 atau G1.8 gagal | Tetap lanjut, dicatat sebagai batasan |
| D5 | Layar Pengaturan | Setelah MVP |
