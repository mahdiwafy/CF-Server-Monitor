# Tuya smart-plug power monitoring

Monitor-only integration for the home-server smart plug ("server").
No on/off control is exposed anywhere in CF Monitor.

## Architecture (server agent)

The home-server agent (`scripts/extras-collector.py`, the same collector
that reports SMART/Docker/systemd) reads the plug from Tuya cloud
(region az, `openapi.tuyaus.com`) and includes a `power` object in its
extras report to Cloudflare:

- Full report every 5 min and light report every 30 s both carry power,
  so the latest value refreshes every ~30 s.
- Backend stores latest in `power_latest` and at most one history point
  per minute in `power_history` (pruned after 90 days).
- Source label is `tuya-agent`. There is exactly one source; the old
  Worker-cron collector was removed (it produced 2-minute-spaced,
  repeated-value points and competed with other sources, which looked
  stuck/flickery in the UI).

Trade-off: if the home server is down, power readings stop too (the
plug itself may still be alive). Server offline alerts still fire from
the agent heartbeat, so a dead server is never silent.

## Credential safety

- The Tuya API key lives only on the home server, in
  `~/.cf-probe/tuya.key` (chmod 600, outside the repo), or the path in
  `TUYA_KEY_FILE`. Absent key = power silently omitted.
- The key is never sent to Cloudflare, never in this repo, never logged.
- Ingest auth is the existing collector secret (`API_SECRET`) in the
  extras report body. `POST /api/power/report` remains for
  manual/legacy collectors with the same secret (body or Bearer).

## Setup on the home server

```sh
install -m 600 /dev/null ~/.cf-probe/tuya.key
# paste the sk-... key into that file (editor or stdin), then:
python3 ~/.cf-probe/extras-collector.py --containers-only --dry-run | grep -A9 '"power"'
```

## Data shown

Dashboard chip (watts) + Power card on the system detail page: current
W / V / mA, plug online + switch state, staleness, 24 h power graph,
kWh estimate for 24 h / 30 d (integrated from samples, coverage-capped
so sparse data cannot inflate it) and an estimated cost at
Rp1.445/kWh (labelled as an estimate in the UI).
`GET /api/power/history?server_id=&hours=` accepts hours 1–720 and
bucket-downsamples to ≤~180 points.
