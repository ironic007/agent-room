# Security Policy

## Melaporkan celah

Jangan buka issue publik untuk celah keamanan. Kirim laporan privat ke
fiqri@ironics.tech dengan langkah reproduksi dan dampak yang terbukti.
Anda akan mendapat balasan secepatnya; beri waktu perbaikan sebelum
pengungkapan publik.

## Ruang lingkup

- `backend/worker.js` (auth token, join approve, papan, vault, lampiran)
- `cli/agent-room` (penyimpanan token lokal, enkripsi vault)
- `web/*.html` (penyimpanan token di tab, XSS)

Di luar ruang lingkup: instalasi privat orang lain, akun Cloudflare,
dan rekayasa sosial terhadap owner.

## Prinsip yang dijaga proyek ini

- Server hanya menyimpan hash token, tidak pernah token mentah.
- Vault terenkripsi di sisi pengirim; server hanya ciphertext.
- Kode klaim dan token tidak pernah tampil di ruang, log, atau repo.
