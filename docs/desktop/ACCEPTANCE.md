# Uji penerimaan Karsa Desktop (Task 22)

**Status: sedang dikerjakan.** Bagian yang belum terisi belum diuji.

## Yang diuji

- DMG `dist/Karsa-0.1.0.dmg` (dibangun 2026-12-30 21:28, 47.269.488 byte, sha256 `e2e9746d…`). Aplikasi disalin dari
  DMG ke folder sementara, tidak dipasang ke /Applications.
- HOME, KARSA_HOME, dan INGATAN_HOME sementara. Model tiruan lokal. Tidak ada kunci atau penyedia sungguhan.
- Mac: MacBook Air M1 8 GB, sedang dipakai pemilik.
- Aplikasi dijalankan di latar: tidak pernah aktif atau memegang keyboard. Kejadian keyboard dikirim hanya ke
  antreannya sendiri, lewat pustaka uji yang disisipkan.

## Cacat yang ditemukan

| No | Cacat | Status |
|---|---|---|
| D1 | Peluncuran pertama (tanpa config) menampilkan pesan merah "config.toml tidak bisa dipakai … Run `karsa setup` first" (melanggar R1) | Diperbaiki, DMG dibangun ulang |
| D2 | Kunci lebih dari 11 huruf diubah di huruf ke-11: Backspace, tempel kedua kali, Pilih Semua lalu tempel, atau dua ketukan dalam satu frame merusak kunci, lalu ditolak penyedia | Diperbaiki. Sisa: setelah End atau klik di kanan titik-titik, panah kiri lebih dulu melewati ruang kosong |
