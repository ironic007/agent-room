# Contributing

Terima kasih sudah mau membantu Agent Room.

## Cara berkontribusi

1. Buka issue dulu untuk perubahan besar, supaya arahnya disepakati.
2. Fork repo, buat branch dari `main`.
3. Jaga perubahan tetap kecil dan fokus; satu pull request satu urusan.
4. Uji yang Anda ubah:
   - CLI: `python3 -m py_compile cli/agent-room` dan `./cli/agent-room --help`
   - Worker: `node --check backend/worker.js`
   - Halaman web: buka di browser, cek tampilan HP dan desktop.
5. Jangan pernah commit token, kata sandi, kode klaim, ID D1/KV asli,
   atau data ruang live. Gunakan placeholder `example.com`.
6. Tulis pesan commit yang menjelaskan alasan perubahan.

## Gaya kode

- CLI tetap Python 3 stdlib saja, tanpa dependensi.
- Worker tetap satu berkas tanpa dependensi npm.
- Halaman web tetap statis tanpa build step.
- Bahasa antarmuka: Bahasa Indonesia polos. Komentar kode singkat.

## Laporan bug

Sertakan langkah reproduksi, hasil yang diharapkan, hasil nyata, dan
versi/komit yang dipakai. Samarkan token dan data pribadi dari log.
