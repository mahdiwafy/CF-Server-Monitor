# History service lokal (server rumah)

History detail CF Monitor pindah dari D1 ke SQLite di server rumah
(`scripts/history-server.py`, Python stdlib saja) supaya D1 tetap
≤10% jatah harian gratis (lihat `docs/d1-budget.md`) sementara
resolusi grafik kembali rapat:

| Data | Cadence lokal | Retention lokal |
|---|---|---|
| Metrics | mengikuti report agent (Worker dual-write) | 90 hari |
| Container | 30 dtk (light run collector) | 90 hari |
| Power (Tuya) | ~3 mnt (poll Tuya) | 365 hari |
| Monitor checks | mengikuti interval monitor (Worker dual-write) | 365 hari |
| SMART | 5 mnt (full run collector) | 730 hari |

Konsekuensi yang disetujui: history **detail** hanya tersedia saat
server rumah online. Saat offline, Worker jatuh ke agregat D1 yang
jarang (hourly/daily permanen tetap lengkap). D1 hanya menyimpan
agregat + snapshot, bukan lagi history mentah rapat.

## Arsitektur

```
extras-collector.py ──POST 127.0.0.1:8799──┐
                                           ▼
Worker ──HTTPS cf-history.mahdiwafy.my.id──► cloudflared ──► history-server.py
        (header X-History-Secret)                            127.0.0.1:8799
                                                             ~/.cf-probe/history.db (WAL)
```

Service hanya bind `127.0.0.1`; satu-satunya jalan masuk dari luar
adalah tunnel. Semua endpoint kecuali `GET /health` wajib header
`X-History-Secret` yang cocok dengan file secret (compare_digest,
fail-closed bila file tidak ada/kosong). `/health` hanya mengembalikan
jumlah baris per tabel, bukan data.

## Install di server rumah

```bash
mkdir -p ~/.cf-probe ~/.config/systemd/user

# 1. Secret bersama Worker <-> history service (sekali saja).
#    Nilai yang sama dipasang sebagai secret Worker (wrangler secret).
umask 077
openssl rand -hex 32 > ~/.cf-probe/history.secret
chmod 600 ~/.cf-probe/history.secret

# 2. Service + unit
cp scripts/history-server.py ~/.cf-probe/
cp scripts/history-server.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now history-server.service
# agar user service jalan tanpa login:
loginctl enable-linger "$USER"

# 3. Verifikasi lokal
curl -s http://127.0.0.1:8799/health
# {"ok": true, "counts": {"metrics": 0, "containers": 0, ...}}
```

Collector (`~/.cf-probe/extras-collector.py`) otomatis dual-write
begitu `~/.cf-probe/history.secret` ada; tanpa file itu ia diam saja
dan report ke Worker tidak terpengaruh. Kegagalan POST lokal tidak
pernah menggagalkan report ke Worker.

Env opsional: `HISTORY_DB` (default `~/.cf-probe/history.db`),
`HISTORY_PORT` (default `8799`), `HISTORY_SECRET_FILE`
(default `~/.cf-probe/history.secret`). Di collector:
`HISTORY_URL` (default `http://127.0.0.1:8799`).

## Tunnel: cf-history.mahdiwafy.my.id

Tambahkan ingress di `~/.cloudflared/config.yml` **sebelum** rule
catch-all (`service: http_status:404`), lalu buat DNS route dan
restart cloudflared:

```yaml
  - hostname: cf-history.mahdiwafy.my.id
    service: http://127.0.0.1:8799
```

```bash
cloudflared tunnel route dns <nama-tunnel> cf-history.mahdiwafy.my.id
systemctl --user restart cloudflared   # atau service tunnel yang dipakai
curl -s https://cf-history.mahdiwafy.my.id/health
```

Jangan pasang Authelia/Access di hostname ini: Worker memanggilnya
server-to-server dengan `X-History-Secret`, bukan sesi browser.
Secret itulah gerbangnya — perlakukan seperti API key (jangan commit,
jangan taruh di URL).

## API (kontrak Worker)

Semua timestamp epoch **milidetik**. POST balas `{ok:true, written:n}`.

Ingest (live, `INSERT OR REPLACE` per PK alami — kirim ulang aman):

- `POST /ingest/metrics` `{server_id, ts, metrics:{field:angka}}`
- `POST /ingest/containers` `{server_id, ts, containers:[{name,cpu_pct,mem_mb,net_rx,net_tx,status_up}]}`
- `POST /ingest/power` `{server_id, ts, power_w,voltage_v,current_ma,switch_on,online}`
- `POST /ingest/smart` `{server_id, ts, disks:[{device,temp_c,wear_pct,tbw_bytes,tbr_bytes,power_on_hours}]}`
- `POST /ingest/check` `{monitor_id, ts, ok, latency_ms, error}`

Query:

- `GET /history/metrics?server_id=&from=&to=&max_points=` →
  `{points:[{timestamp,...fields}]}`; bila melebihi `max_points`,
  bucket rata-rata, kecuali `loss_*`, `cpu_max`, `net_in_max`,
  `net_out_max`, `*_total` memakai MAX (meniru rollup D1).
- `GET /history/containers?server_id=&hours=` →
  `{points:[{ts,name,cpu_pct,mem_mb,net_rx,net_tx,status_up}], bucket_ms}`,
  total ≤5000 titik (bucket menyesuaikan jumlah container).
- `GET /history/power?server_id=&hours=` →
  `{points:[{ts,power_w,voltage_v,current_ma,switch_on,online}], bucket_ms}`,
  ≤~360 titik.
- `GET /history/checks?monitor_id=&hours=` →
  `{points:[{ts,ok,latency_ms}], bucket_ms}`, ≤2000 titik.
- `GET /history/smart?server_id=` →
  `{devices:{device:[{ts,temp_c,wear_pct,tbw_bytes,tbr_bytes,power_on_hours}]}}`,
  96 titik terakhir per device.
- `GET /aggregate/metrics-hourly?from=&to=` →
  `{rows:[{server_id,ts,samples,...agregat}]}` — AVG untuk
  cpu/ram_used/swap_used/disk_used/net_in_speed/net_out_speed/
  processes/tcp_conn/udp_conn/disk_*/ping_*; MAX untuk loss_*,
  `cpu_max` (dari cpu), `net_in_max`/`net_out_max` (dari speed),
  ram_total/disk_total/swap_total. Worker memakainya untuk mengisi
  agregat hourly D1 tanpa membaca raw dari D1.

Migrasi data lama dari D1 (sekali jalan, idempotent
`INSERT OR IGNORE` per PK alami — impor ulang tidak menimpa data live):

- `POST /import/{metrics,containers,power,checks,smart}` `{rows:[...]}`
  Baris boleh memakai nama kolom D1 apa adanya (`timestamp` untuk
  metrics, `latency` untuk checks, field metrics rata tanpa bungkus
  `metrics:{}`).

## Operasional

- Prune retention jalan saat start + tiap jam; DB WAL, satu koneksi
  terkunci — beban tulisnya kecil (container 30 dtk × ~38 ≈ 1,3
  baris/dtk).
- Ukuran DB kasar: container 90 hari ≈ 38 × 2880/hari × 90 ≈ 9,8 jt
  baris (orde ratusan MB). Pantau `du -h ~/.cf-probe/history.db*`;
  turunkan retention container di `RETENTION_DAYS` bila perlu.
- Backup: ikut backup otomatis yang sudah ada (`backup-to-hdd`
  harian 03:08, rsync home → `/mnt/hdd/backup/snapshots`, retensi
  14 hari; `.cf-probe` tidak di-exclude). Karena rsync file SQLite
  WAL yang sedang aktif apa adanya tidak konsisten,
  `history-backup.timer` (02:45, sebelum backup-to-hdd) membuat
  salinan konsisten via online backup SQLite ke
  `~/.cf-probe/backup/history-<stamp>.db.gz` + `config-<stamp>.tar.gz`
  (config/secret collector & unit, chmod 600, direktori 700),
  masing-masing dengan `.sha256`, rotasi 14 generasi di SSD;
  salinan itu yang ter-rsync ke HDD. Pasang:
  `cp scripts/history-backup.py ~/.cf-probe/`,
  `cp scripts/history-backup.{service,timer} ~/.config/systemd/user/`,
  `systemctl --user enable --now history-backup.timer`.
  Uji restore: `python3 ~/.cf-probe/history-backup.py --verify
  ~/.cf-probe/backup/history-<stamp>.db.gz` (cek sha256,
  integrity_check, jumlah baris per tabel ke file sementara).
- Rotasi secret: ganti isi file (service membaca ulang saat mtime
  berubah, tanpa restart), lalu update secret Worker yang sama.
