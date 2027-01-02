# Anggaran D1 — maks 10% jatah harian gratis

Target Wafy (2027-01-02): pemakaian D1 CF Monitor maksimal **10% jatah
harian gratis** dalam pemakaian normal, termasuk tab detail terbuka.

| | Jatah gratis/hari | Target (10%) |
|---|---:|---:|
| Rows read | 5.000.000 | **≤ 500.000** |
| Rows written | 100.000 | **≤ 10.000** |

Catatan hitung Cloudflare: rows written termasuk baris index (insert ke
tabel dengan 2 index = 3 rows written), DELETE dihitung per baris
terhapus. Steady-state, retention menghapus sebanyak laju insert, jadi
yang menentukan anggaran tulis adalah **cadence insert × (1 + index) × 2**
(insert + delete kelak). Memperpendek retention tidak menghemat apa pun.

Asumsi: 3 server, extras collector hanya di server rumah (38 container,
2 disk SMART, 1 plug power), 5 monitor uptime, alert rule aktif sedikit.

## Anggaran tulis (steady-state, per hari)

| Jalur | Cadence | Rows/hari |
|---|---|---:|
| Raw metrics history (insert + prune, tanpa index timestamp; rollup/prune per-partisi via PK) | 5 mnt × 3 server | 1.728 |
| Rollup hourly/daily upsert + watermark | 1 jam | ~240 |
| Container history (insert+index+delete+index) | 2 jam × 38 container | 1.824 |
| Extras snapshot (full 5 mnt; light 30 dtk hanya persist bila ≥5 mnt) | 5 mnt | 288 |
| Power history + daily + latest (latest hanya saat berubah/heartbeat 5 mnt) | 5 mnt | ~1.440 |
| Monitor checks (insert+index, update monitor, retention delete+index, daily recompute per jam) | floor 15 mnt × 5 | ~2.520 |
| SMART history + daily | 1 jam × 2 disk | ~336 |
| Alert rules (transisi + heartbeat 1 jam/rule) | — | ~24/rule |
| Auth/settings/push/manual | — | ~0 |
| **Total** | | **≈ 8.400** |

Sebelum pengetatan ini total steady-state ≈ 59 ribu/hari (container
history 5-menitan + retention-nya saja ±33 ribu; raw metrics 1-menitan
dengan index timestamp ±8,6 ribu prune + insert; monitor 5-menitan
±8,6 ribu; alert rule update tiap menit 1.440/rule).

Trade-off yang disadari:

- Raw history 5 menit (realtime WebSocket tidak berubah; agregat
  hourly/daily permanen tetap lengkap). Grafik rentang 1 jam berisi
  ~12 titik history.
- Container history 2 jam/titik, power history 5 menit/titik.
- Monitor uptime: interval efektif minimum 15 menit walau dikonfigurasi
  5; angka uptime harian dihitung ulang per jam (telat ≤1 jam).
- Snapshot extras/container di UI bisa telat sampai ~5 menit.
- `last_value` alert rule bisa telat sampai 1 jam (state/transisi tetap
  real-time per menit).

## Anggaran baca (per hari)

Idle (tanpa tab): cron per menit (offline/resource/alert/monitor) +
collector report. Query cron semuanya index/PK-range dan settings
ter-cache; orde **puluhan ribu** rows/hari.

Satu tab detail terbuka 24 jam: extras list ter-cache 110 dtk (bagian
SMART 10 mnt), power history ter-cache 5 mnt, monitors ter-cache
10 mnt, realtime lewat WebSocket (0 D1 per update). Orde **≤200 ribu**
rows/hari termasuk cron.

Status page publik: monitors + announcements dari cache yang sama
(10 mnt), jadi polling publik tidak mengalikan baca D1.

Angka pasti hanya bisa dibuktikan dari dashboard Cloudflare D1
(rows read/written per hari) setelah 1–2 hari berjalan; tabel di atas
adalah anggaran dari kode, bukan metrik live.

## Aturan untuk fitur baru

1. Jangan tulis baris yang tidak berubah (bandingkan dulu / throttle).
2. Index baru = pajak tulis permanen; buktikan query-nya memang panas.
3. Polling UI harus lebih lambat dari TTL cache server-nya, kalau tidak
   cache tidak pernah menahan.
4. History per-item (container/monitor) kalikan jumlah item sebelum
   memilih cadence.
5. Agregat harian/jam-an untuk ringkasan; jangan scan tabel mentah di
   jalur polling.
