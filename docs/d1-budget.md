# Anggaran D1 — maks 10% jatah harian gratis

Target Wafy (2027-01-02): pemakaian D1 CF Monitor maksimal **10% jatah
harian gratis** dalam pemakaian normal, termasuk tab detail terbuka.

| | Jatah gratis/hari | Target (10%) |
|---|---:|---:|
| Rows read | 5.000.000 | **≤ 500.000** |
| Rows written | 100.000 | **≤ 10.000** |

## Arsitektur sekarang: detail history di server rumah

Data berat (history detail) pindah ke service history di server rumah
(`HISTORY_URL`, default `https://cf-history.mahdiwafy.my.id`, auth
`HISTORY_SECRET` via header `X-History-Secret`). Cloudflare/D1 hanya
menyimpan yang harus tetap hidup saat rumah mati: dashboard/status,
snapshot latest per server, agregat permanen hourly/daily, state
monitor/incident, dan agregat harian (power/smart/service checks).

Karena itu **resolusi rapat dikembalikan** tanpa membebani D1:

- Metrics persist **1 menit** lagi (DO floor 60 dtk, throttle ~50 dtk):
  titik agregat 1-menit di-forward ke rumah `POST /ingest/metrics`,
  bukan insert `metrics_history` D1.
- Monitor interval kembali ke konfigurasi (**min 1 menit, default 5**):
  hasil check di-forward `POST /ingest/check`; D1 hanya state +
  `service_checks_daily` inkremental per check.
- Container/power/SMART detail tidak lagi insert ke D1
  (`container_history`/`power_history`/`smart_history` berhenti;
  collector dual-write lokal di rumah, power juga di-forward Worker
  ke `POST /ingest/power`).
- Baca history detail (`/api/history/all` <168 jam, container-history,
  power/history, monitors/history, SMART di `/api/extras`) di-proxy ke
  rumah (timeout ~3 dtk). Gagal → fallback D1 (raw lama/agregat) dengan
  header `X-History-Source: home|d1-fallback` dan field `source`.
  Range ≥168 jam tetap agregat hourly/daily D1.
- Rollup hourly menarik `GET /aggregate/metrics-hourly` dari rumah
  sejak watermark (backfill otomatis setelah rumah sempat mati), lalu
  upsert `metrics_hourly`; `rollupDaily` tetap dari hourly. Raw D1 lama
  tetap di-rollup sebagai fallback transisi.
- Latest per server: tabel snapshot 1 baris/server
  (`latest_metrics_snapshot`), upsert maks tiap ~5 menit. Dashboard,
  offline detection, dan alert membaca snapshot ini, jadi tetap jalan
  saat rumah mati (ambang online/offline diberi slack satu interval
  snapshot).

Catatan hitung Cloudflare: rows written termasuk baris index, DELETE
dihitung per baris terhapus.

Asumsi: 3 server, extras collector hanya di server rumah (38 container,
2 disk SMART, 1 plug power), 5 monitor uptime interval 5 menit, alert
rule aktif sedikit.

## Anggaran tulis (steady-state, per hari)

| Jalur | Cadence | Rows/hari |
|---|---|---:|
| Latest snapshot (1 baris/server) | 5 mnt × 3 server | 864 |
| Rollup hourly dari rumah + daily + watermark | 1 jam × 3 server | ~240 |
| Extras snapshot (full 5 mnt; light 30 dtk hanya persist bila ≥5 mnt) | 5 mnt | 288 |
| Power latest (berubah/heartbeat 5 mnt) + power_daily | 5 mnt | ~576 |
| Monitor (state update + daily inkremental, tanpa raw/index) | 5 mnt × 5 | 2.880 |
| SMART daily | 1 jam × 2 disk | ~48 |
| Alert rules (transisi + heartbeat 1 jam/rule) | — | ~24/rule |
| Auth/settings/push/manual | — | ~0 |
| **Total** | | **≈ 4.900** |

Jauh di bawah target 10.000/hari, padahal resolusi kembali rapat
(metrics 1 menit, monitor sesuai konfigurasi, container/power/SMART
detail penuh di rumah). Sebelumnya (semua di D1, cadence diperlambat)
total ≈ 8.400/hari dengan grafik 5-menitan dan monitor efektif 15
menit; sebelum pengetatan itu ≈ 59 ribu/hari.

## Anggaran baca (per hari)

Idle (tanpa tab): cron per menit (offline/resource/alert/monitor) +
collector report. Query cron semuanya index/PK/snapshot 1 baris dan
settings ter-cache; orde **puluhan ribu** rows/hari.

Satu tab detail terbuka 24 jam: history detail dibaca dari rumah
(0 D1), extras list ter-cache 110 dtk, power summary dari agregat
harian, monitors ter-cache 10 mnt, realtime lewat WebSocket.
Orde **≤100 ribu** rows/hari termasuk cron.

Status page publik: monitors + announcements dari cache yang sama
(10 mnt), jadi polling publik tidak mengalikan baca D1.

Angka pasti hanya bisa dibuktikan dari dashboard Cloudflare D1
(rows read/written per hari) setelah 1–2 hari berjalan; tabel di atas
adalah anggaran dari kode, bukan metrik live.

## Trade-off: rumah offline

- Dashboard/status/realtime/alert tetap jalan dari D1 (snapshot +
  agregat). Yang hilang hanya **detail history** selama rumah mati:
  endpoint history fallback ke raw D1 lama/agregat (makin lama makin
  kasar), header `X-History-Source: d1-fallback` menandainya.
- Titik metrics/check/power yang di-forward saat rumah mati **hilang**
  (tidak ada antrean di Worker); agregat hourly untuk jam itu akan
  kekurangan sampel. Rollup menarik sejak watermark begitu rumah
  kembali, jadi jam-jam berikutnya lengkap lagi.
- Snapshot latest bisa telat sampai ~5 menit; deteksi offline diberi
  slack sebesar itu.

## Migrasi raw lama

Raw lama di D1 (`metrics_history`/`_old`, container/power/checks/smart)
adalah sumber migrasi ke rumah lewat endpoint admin
`GET /api/history/export?kind=...&from=&to=&limit=&cursor=`
(auth `API_SECRET`, chunk maks 1.000 baris). **Retention raw lama tidak
menghapus apa pun** sampai migrasi terverifikasi dan flag
`HISTORY_RAW_PRUNE_ENABLED=true` diset eksplisit di Worker.

## Aturan untuk fitur baru

1. History detail baru → rumah, bukan D1. D1 hanya state/snapshot/agregat.
2. Jangan tulis baris yang tidak berubah (bandingkan dulu / throttle).
3. Index baru = pajak tulis permanen; buktikan query-nya memang panas.
4. Polling UI harus lebih lambat dari TTL cache server-nya, kalau tidak
   cache tidak pernah menahan.
5. Agregat harian/jam-an untuk ringkasan; jangan scan tabel mentah di
   jalur polling.
