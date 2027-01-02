# Uptime-Kuma-style features in CF Monitor

Implemented (feasible in a Cloudflare Worker):

- Monitor types: HTTP(S), TCP port (`cloudflare:sockets`), DNS (DoH,
  record type + expected value), Push/heartbeat
  (`GET|POST /api/monitors/push/<token>?status=up|down&msg=&ping=`,
  alert when heartbeat is overdue).
- HTTP options: method, custom headers/body, expected status codes
  (`200`, `200-299,401`), keyword, inverted keyword, JSON path +
  expected value.
- Per monitor: interval, retries before down, timeout, tags, status
  page group.
- Maintenance windows (`/api/maintenance`): checks/alerts paused,
  shown on the status page.
- Status page (`/status`): groups, 90-day uptime bars, uptime
  24h/7d/30d/90d, announcements (`/api/status/announcements`),
  title/description/accent/logo + monitor message template
  (`/api/status/settings`, template vars `{name} {status} {url}
  {error} {latency} {type}`).
- TLS certificate expiry warning (daily via crt.sh, thresholds
  30/14/7/3/1 days within the configured warn window).
- Notification channels: Telegram, generic webhook (method/format/
  headers/body template), email, WhatsApp, Discord, Slack; test send
  and recovery notifications already existed.
- Response-time history chart and ping stats already existed
  (`/api/monitors/history`).

Not feasible in a Worker, deliberately not faked: ICMP ping, MQTT,
Steam/game-server queries, direct database queries, Docker container
monitoring from outside, ignoring TLS errors (fetch always verifies
certificates). Use TCP/DNS/HTTP/Push instead.

D1 budget: raw checks 30 days, daily aggregates 90 days; status page
reads aggregates only (cached 60 s).
