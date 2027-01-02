# Tuya smart-plug power monitoring

Monitor-only integration for the home-server smart plug ("server").
No on/off control is exposed anywhere in CF Monitor.

## Why it is light (measured)

| Part | Cost |
| --- | --- |
| Tuya polling | 1 status call / minute (1,440/day), ~400 B payload each |
| Collector CPU | ~0.22 s CPU per run (measured: 0.158 s user + 0.062 s sys, incl. Python startup + Tuya round trip 0.73 s wall); zero between runs, no daemon |
| Monitor ingest | 1 POST / minute, ~200 B |
| D1 writes | 1 history row / minute = 1,440 rows/day, pruned after 90 days (~130k rows steady state) |
| D1 reads | Latest value rides along in `/api/extras`; history chart is bucket-downsampled to ≤180 points per request |
| Frontend | One small card + inline SVG sparkline; no extra chart library, no extra polling (history fetched once per detail-page open) |

## Architecture / credential safety

- The Tuya API key stays in the Muse Secure Vault (`custom.tuya`) and is
  only ever applied as a surrogate by `tuya.py` on the VM. It is never
  sent to Cloudflare and never stored in this repo.
- `scripts/tuya-power-collector.py` runs on the VM once a minute (cron /
  scheduled job), reads the plug via the helper, and POSTs to
  `/api/power/report`. Running it on the VM — not the home server — is
  deliberate: readings keep flowing while the server is down but the plug
  is alive, which is exactly the electricity signal we want.
- Ingest auth is the existing collector secret (`API_SECRET`), accepted
  either in the JSON body or as `Authorization: Bearer …`. Preferred on
  the VM: store that secret in the Secure Vault as `custom.cfsmpower`
  (bearer header, host `monitor.mahdiwafy.my.id`); the collector then
  applies it as a surrogate and never holds the value.
- Alternative path: a full extras report may include a `power` object
  (e.g. if a Tuya key ever lives on the home server); it lands in the
  same tables.

## Collector setup

```sh
CFSM_ID=<monitor server id> python3 scripts/tuya-power-collector.py --dry-run
CFSM_ID=<monitor server id> python3 scripts/tuya-power-collector.py
```

Schedule the second command every 60 seconds. `--dry-run` prints the
payload and posts nothing.

## Data shown

Dashboard chip (watts) + Power card on the system detail page: current
W / V / mA, plug online + switch state, staleness, 24 h power graph,
kWh estimate for 24 h / 30 d (integrated from samples, coverage-capped
so sparse data cannot inflate it) and an estimated cost at
Rp1.445/kWh (labelled as an estimate in the UI).
