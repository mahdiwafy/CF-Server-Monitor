#!/usr/bin/env python3
"""CF Monitor local history service (home server, stdlib only).

Detailed history lives here instead of D1 so the Worker stays within
<=10% of the D1 free tier while charts get dense resolution again.
The Worker proxies reads/writes over the Cloudflare Tunnel
(cf-history.mahdiwafy.my.id -> 127.0.0.1:8799) and falls back to the
sparse D1 aggregates when this service is unreachable (server offline).

Config via env:
  HISTORY_DB           SQLite path (default ~/.cf-probe/history.db)
  HISTORY_PORT         bind port on 127.0.0.1 (default 8799)
  HISTORY_SECRET_FILE  shared-secret file (default ~/.cf-probe/history.secret)

Every endpoint except GET /health requires header X-History-Secret
matching the secret file (constant-time compare, fail-closed when the
file is missing/empty). All timestamps are epoch milliseconds.

Retention (pruned hourly + at startup): metrics/containers 90d,
power/checks 365d, smart 730d. WAL mode; one lock-guarded connection.
"""
import hmac
import json
import os
import sqlite3
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

DB_PATH = os.path.expanduser(os.environ.get("HISTORY_DB", "~/.cf-probe/history.db"))
PORT = int(os.environ.get("HISTORY_PORT", "8799"))
SECRET_FILE = os.path.expanduser(
    os.environ.get("HISTORY_SECRET_FILE", "~/.cf-probe/history.secret"))

HOUR_MS = 3600000
DAY_MS = 86400000
RETENTION_DAYS = {"metrics": 90, "containers": 90, "power": 365,
                  "checks": 365, "smart": 730}

# Numeric metric columns, mirroring the Worker's metrics_history table
# (src/utils/historyFields.js) plus load_avg. Unknown numeric fields on
# ingest are kept in an `extras` JSON column and merged back on raw
# (non-downsampled) reads, so a new Worker field never silently drops.
METRIC_FIELDS = [
    "cpu", "load_avg", "net_in_speed", "net_out_speed", "net_rx", "net_tx",
    "net_rx_monthly", "net_tx_monthly", "processes", "tcp_conn", "udp_conn",
    "ping_ct", "ping_cu", "ping_cm", "ping_bd",
    "ping_node_1", "ping_node_2", "ping_node_3", "ping_node_4",
    "loss_ct", "loss_cu", "loss_cm", "loss_bd",
    "loss_node_1", "loss_node_2", "loss_node_3", "loss_node_4",
    "ram_total", "ram_used", "swap_total", "swap_used",
    "disk_total", "disk_used", "cpu_cores",
    "disk_read_bps", "disk_write_bps", "disk_read_iops",
    "disk_write_iops", "disk_await_ms", "disk_util",
    "cpu_max", "net_in_max", "net_out_max",
]
PING_FIELDS = [f for f in METRIC_FIELDS if f.startswith("ping_")]
LOSS_FIELDS = [f for f in METRIC_FIELDS if f.startswith("loss_")]
TOTAL_FIELDS = ["ram_total", "disk_total", "swap_total"]
# Downsample policy for /history/metrics: bucket average, except peaks
# (loss, *_max, capacity totals) which keep MAX like the D1 rollup.
MAX_FIELDS = set(LOSS_FIELDS + TOTAL_FIELDS +
                 ["cpu_max", "net_in_max", "net_out_max"])
# /aggregate/metrics-hourly mirrors historyRollup.js AVG/MAX field sets.
AGG_AVG_FIELDS = [
    "cpu", "ram_used", "swap_used", "disk_used", "net_in_speed",
    "net_out_speed", "processes", "tcp_conn", "udp_conn",
    "disk_read_bps", "disk_write_bps", "disk_read_iops",
    "disk_write_iops", "disk_await_ms", "disk_util",
] + PING_FIELDS

_lock = threading.Lock()
_conn = None


def db():
    global _conn
    if _conn is None:
        os.makedirs(os.path.dirname(DB_PATH) or ".", exist_ok=True)
        _conn = sqlite3.connect(DB_PATH, check_same_thread=False)
        _conn.row_factory = sqlite3.Row
        _conn.execute("PRAGMA journal_mode=WAL")
        _conn.execute("PRAGMA synchronous=NORMAL")
        cols = ", ".join(f"{f} REAL" for f in METRIC_FIELDS)
        _conn.executescript(f"""
        CREATE TABLE IF NOT EXISTS metrics (
          server_id TEXT NOT NULL, ts INTEGER NOT NULL, {cols},
          extras TEXT, PRIMARY KEY (server_id, ts));
        CREATE INDEX IF NOT EXISTS idx_metrics_ts ON metrics(ts);
        CREATE TABLE IF NOT EXISTS containers (
          server_id TEXT NOT NULL, name TEXT NOT NULL, ts INTEGER NOT NULL,
          cpu_pct REAL, mem_mb REAL, net_rx REAL, net_tx REAL,
          status_up INTEGER, PRIMARY KEY (server_id, name, ts));
        CREATE INDEX IF NOT EXISTS idx_containers_server_ts
          ON containers(server_id, ts);
        CREATE INDEX IF NOT EXISTS idx_containers_ts ON containers(ts);
        CREATE TABLE IF NOT EXISTS power (
          server_id TEXT NOT NULL, ts INTEGER NOT NULL, power_w REAL,
          voltage_v REAL, current_ma REAL, switch_on INTEGER,
          online INTEGER, PRIMARY KEY (server_id, ts));
        CREATE INDEX IF NOT EXISTS idx_power_ts ON power(ts);
        CREATE TABLE IF NOT EXISTS checks (
          monitor_id TEXT NOT NULL, ts INTEGER NOT NULL, ok INTEGER,
          latency_ms REAL, error TEXT, PRIMARY KEY (monitor_id, ts));
        CREATE INDEX IF NOT EXISTS idx_checks_ts ON checks(ts);
        CREATE TABLE IF NOT EXISTS smart (
          server_id TEXT NOT NULL, device TEXT NOT NULL, ts INTEGER NOT NULL,
          temp_c REAL, wear_pct REAL, tbw_bytes REAL, tbr_bytes REAL,
          power_on_hours REAL, PRIMARY KEY (server_id, device, ts));
        CREATE INDEX IF NOT EXISTS idx_smart_server_ts ON smart(server_id, ts);
        CREATE INDEX IF NOT EXISTS idx_smart_ts ON smart(ts);
        """)
        _conn.commit()
    return _conn


def prune(now_ms=None):
    now_ms = now_ms or int(time.time() * 1000)
    with _lock:
        c = db()
        for table, days in RETENTION_DAYS.items():
            c.execute(f"DELETE FROM {table} WHERE ts < ?",
                      (now_ms - days * DAY_MS,))
        c.commit()


def _prune_loop():
    while True:
        time.sleep(3600)
        try:
            prune()
        except Exception as e:  # never kill the service over retention
            print(f"[history] prune failed: {e}", flush=True)


_secret_cache = {"mtime": None, "value": ""}


def secret():
    try:
        mtime = os.stat(SECRET_FILE).st_mtime
    except OSError:
        return ""
    if _secret_cache["mtime"] != mtime:
        try:
            with open(SECRET_FILE) as f:
                _secret_cache["value"] = f.read().strip()
            _secret_cache["mtime"] = mtime
        except OSError:
            return ""
    return _secret_cache["value"]


def num(v):
    if isinstance(v, bool) or v is None:
        return None
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if f == f and abs(f) != float("inf") else None


def flag(v):
    return None if v is None else (1 if v else 0)


def valid_id(v):
    return isinstance(v, str) and 0 < len(v) <= 128


def valid_ts(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) \
        and 0 < v < 4102444800000  # before 2100


# --- ingest / import row writers (shared; `replace` for live ingest so a
# re-sent point corrects itself, `ignore` for migration imports so old
# D1 rows never overwrite newer live data) ------------------------------

def write_metrics(c, rows, replace):
    cols = ["server_id", "ts"] + METRIC_FIELDS + ["extras"]
    if replace:
        # Merge, don't clobber: a partial re-send keeps fields it omits.
        updates = ", ".join(
            f"{f}=COALESCE(excluded.{f}, metrics.{f})"
            for f in METRIC_FIELDS + ["extras"])
        sql = (f"INSERT INTO metrics ({','.join(cols)})"
               f" VALUES ({','.join('?' * len(cols))})"
               f" ON CONFLICT(server_id, ts) DO UPDATE SET {updates}")
    else:
        sql = (f"INSERT OR IGNORE INTO metrics ({','.join(cols)})"
               f" VALUES ({','.join('?' * len(cols))})")
    n = 0
    for r in rows:
        if not isinstance(r, dict):
            continue
        server_id = r.get("server_id")
        ts = r.get("ts", r.get("timestamp"))
        metrics = r.get("metrics") if isinstance(r.get("metrics"), dict) else r
        if not valid_id(server_id) or not valid_ts(ts):
            continue
        values = [server_id, int(ts)]
        extras = {}
        for f in METRIC_FIELDS:
            values.append(num(metrics.get(f)))
        for k, v in metrics.items():
            if k not in METRIC_FIELDS and k not in ("server_id", "ts", "timestamp"):
                nv = num(v)
                if nv is not None:
                    extras[k] = nv
        values.append(json.dumps(extras) if extras else None)
        before = c.total_changes
        c.execute(sql, values)
        n += c.total_changes - before
    return n


def write_containers(c, rows, replace):
    verb = "INSERT OR REPLACE" if replace else "INSERT OR IGNORE"
    sql = (f"{verb} INTO containers (server_id,name,ts,cpu_pct,mem_mb,"
           "net_rx,net_tx,status_up) VALUES (?,?,?,?,?,?,?,?)")
    n = 0
    for r in rows:
        if not isinstance(r, dict):
            continue
        # Live ingest nests the list under `containers`; import rows are flat.
        items = r.get("containers") if isinstance(r.get("containers"), list) else [r]
        for it in items:
            if not isinstance(it, dict):
                continue
            server_id = it.get("server_id", r.get("server_id"))
            ts = it.get("ts", r.get("ts", r.get("timestamp")))
            name = it.get("name")
            if not valid_id(server_id) or not valid_ts(ts) \
                    or not isinstance(name, str) or not name:
                continue
            up = it.get("status_up")
            if up is None and it.get("status") is not None:
                up = 1 if str(it["status"]).startswith("Up") else 0
            before = c.total_changes
            c.execute(sql, (server_id, name[:256], int(ts), num(it.get("cpu_pct")),
                            num(it.get("mem_mb")), num(it.get("net_rx")),
                            num(it.get("net_tx")), flag(up)))
            n += c.total_changes - before
    return n


def write_power(c, rows, replace):
    verb = "INSERT OR REPLACE" if replace else "INSERT OR IGNORE"
    sql = (f"{verb} INTO power (server_id,ts,power_w,voltage_v,current_ma,"
           "switch_on,online) VALUES (?,?,?,?,?,?,?)")
    n = 0
    for r in rows:
        if not isinstance(r, dict):
            continue
        server_id, ts = r.get("server_id"), r.get("ts", r.get("timestamp"))
        if not valid_id(server_id) or not valid_ts(ts):
            continue
        before = c.total_changes
        c.execute(sql, (server_id, int(ts), num(r.get("power_w")),
                        num(r.get("voltage_v")), num(r.get("current_ma")),
                        flag(r.get("switch_on")), flag(r.get("online"))))
        n += c.total_changes - before
    return n


def write_checks(c, rows, replace):
    verb = "INSERT OR REPLACE" if replace else "INSERT OR IGNORE"
    sql = (f"{verb} INTO checks (monitor_id,ts,ok,latency_ms,error)"
           " VALUES (?,?,?,?,?)")
    n = 0
    for r in rows:
        if not isinstance(r, dict):
            continue
        monitor_id = r.get("monitor_id", r.get("id"))
        ts = r.get("ts", r.get("timestamp"))
        if not valid_id(monitor_id) or not valid_ts(ts):
            continue
        latency = r.get("latency_ms", r.get("latency"))
        err = r.get("error")
        before = c.total_changes
        c.execute(sql, (monitor_id, int(ts), flag(r.get("ok")), num(latency),
                        str(err)[:512] if err else None))
        n += c.total_changes - before
    return n


def write_smart(c, rows, replace):
    verb = "INSERT OR REPLACE" if replace else "INSERT OR IGNORE"
    sql = (f"{verb} INTO smart (server_id,device,ts,temp_c,wear_pct,"
           "tbw_bytes,tbr_bytes,power_on_hours) VALUES (?,?,?,?,?,?,?,?)")
    n = 0
    for r in rows:
        if not isinstance(r, dict):
            continue
        items = r.get("disks") if isinstance(r.get("disks"), list) else [r]
        for it in items:
            if not isinstance(it, dict):
                continue
            server_id = it.get("server_id", r.get("server_id"))
            ts = it.get("ts", r.get("ts", r.get("timestamp")))
            device = it.get("device")
            if not valid_id(server_id) or not valid_ts(ts) \
                    or not isinstance(device, str) or not device:
                continue
            before = c.total_changes
            c.execute(sql, (server_id, device[:128], int(ts), num(it.get("temp_c")),
                            num(it.get("wear_pct")), num(it.get("tbw_bytes")),
                            num(it.get("tbr_bytes")), num(it.get("power_on_hours"))))
            n += c.total_changes - before
    return n


WRITERS = {"metrics": write_metrics, "containers": write_containers,
           "power": write_power, "checks": write_checks, "smart": write_smart}
# Live ingest path names differ slightly from table names.
INGEST = {"metrics": "metrics", "containers": "containers", "power": "power",
          "check": "checks", "smart": "smart"}


def nice_bucket(raw_ms, steps):
    for s in steps:
        if raw_ms <= s:
            return s
    return steps[-1]


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # path only; never headers/body
        print(f"[history] {self.command} {urlparse(self.path).path}", flush=True)

    def send_json(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def authed(self):
        expected = secret()
        given = self.headers.get("X-History-Secret") or ""
        return bool(expected) and hmac.compare_digest(
            given.encode(), expected.encode())

    def read_body(self, limit):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0 or length > limit:
            return None
        try:
            return json.loads(self.rfile.read(length).decode())
        except Exception:
            return None

    # -- GET ------------------------------------------------------------
    def do_GET(self):
        parsed = urlparse(self.path)
        path, q = parsed.path.rstrip("/") or "/", parse_qs(parsed.query)
        if path == "/health":
            with _lock:
                c = db()
                counts = {t: c.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0]
                          for t in RETENTION_DAYS}
            return self.send_json(200, {"ok": True, "counts": counts})
        if not self.authed():
            return self.send_json(401, {"error": "unauthorized"})
        try:
            handler = {
                "/history/metrics": self.history_metrics,
                "/history/containers": self.history_containers,
                "/history/power": self.history_power,
                "/history/checks": self.history_checks,
                "/history/smart": self.history_smart,
                "/aggregate/metrics-hourly": self.aggregate_hourly,
            }.get(path)
            if not handler:
                return self.send_json(404, {"error": "not found"})
            handler(q)
        except Exception as e:
            print(f"[history] GET {path} failed: {e}", flush=True)
            self.send_json(500, {"error": "internal"})

    @staticmethod
    def param(q, name, default=None):
        v = q.get(name, [default])[0]
        return v

    def hours_param(self, q, default=24, maximum=2160):
        try:
            hours = float(self.param(q, "hours", default))
        except (TypeError, ValueError):
            return None
        return hours if 0 < hours <= maximum else None

    def history_metrics(self, q):
        server_id = self.param(q, "server_id", "")
        try:
            frm = int(float(self.param(q, "from", 0)))
            to = int(float(self.param(q, "to", int(time.time() * 1000))))
            max_points = int(float(self.param(q, "max_points", 1000)))
        except (TypeError, ValueError):
            return self.send_json(400, {"error": "from/to/max_points harus angka"})
        if not server_id or to <= frm:
            return self.send_json(400, {"error": "server_id dan from<to wajib"})
        max_points = max(10, min(max_points, 10000))
        with _lock:
            c = db()
            count = c.execute(
                "SELECT COUNT(*) FROM metrics WHERE server_id=? AND ts>=? AND ts<?",
                (server_id, frm, to)).fetchone()[0]
            if count <= max_points:
                rows = c.execute(
                    f"SELECT ts,{','.join(METRIC_FIELDS)},extras FROM metrics"
                    " WHERE server_id=? AND ts>=? AND ts<? ORDER BY ts ASC",
                    (server_id, frm, to)).fetchall()
                points = []
                for r in rows:
                    p = {"timestamp": r["ts"]}
                    for f in METRIC_FIELDS:
                        if r[f] is not None:
                            p[f] = r[f]
                    if r["extras"]:
                        p.update(json.loads(r["extras"]))
                    points.append(p)
                return self.send_json(200, {"points": points})
            bucket = max(1000, -(-(to - frm) // max_points))  # ceil
            exprs = ", ".join(
                f"{'MAX' if f in MAX_FIELDS else 'AVG'}({f}) AS {f}"
                for f in METRIC_FIELDS)
            rows = c.execute(
                f"SELECT CAST(ts/? AS INTEGER)*? AS timestamp, {exprs}"
                " FROM metrics WHERE server_id=? AND ts>=? AND ts<?"
                " GROUP BY CAST(ts/? AS INTEGER) ORDER BY timestamp ASC",
                (bucket, bucket, server_id, frm, to, bucket)).fetchall()
            points = [{k: r[k] for k in r.keys() if r[k] is not None}
                      for r in rows]
            self.send_json(200, {"points": points, "bucket_ms": bucket})

    def history_containers(self, q):
        server_id = self.param(q, "server_id", "")
        hours = self.hours_param(q)
        if not server_id or hours is None:
            return self.send_json(400, {"error": "server_id wajib, hours 0-2160"})
        since = int(time.time() * 1000 - hours * HOUR_MS)
        with _lock:
            c = db()
            names = c.execute(
                "SELECT COUNT(DISTINCT name) FROM containers"
                " WHERE server_id=? AND ts>=?", (server_id, since)).fetchone()[0]
            # Bucket like the Worker endpoint (AVG cpu/mem, MAX net counters,
            # majority status_up) but sized so the total stays <=5000 points
            # at the dense 30s cadence instead of truncating the newest data.
            per_name = max(1, 5000 // max(1, names))
            raw_bucket = hours * HOUR_MS / per_name
            bucket = nice_bucket(raw_bucket, [30000, 60000, 120000, 180000,
                                              300000, 600000, 900000, 1800000,
                                              3600000, 7200000, 10800000,
                                              21600000, 43200000, 86400000])
            rows = c.execute(
                "SELECT CAST(ts/? AS INTEGER)*? AS ts, name,"
                " AVG(cpu_pct) AS cpu_pct, AVG(mem_mb) AS mem_mb,"
                " MAX(net_rx) AS net_rx, MAX(net_tx) AS net_tx,"
                " CAST(ROUND(AVG(status_up)) AS INTEGER) AS status_up"
                " FROM containers WHERE server_id=? AND ts>=?"
                " GROUP BY name, CAST(ts/? AS INTEGER)"
                " ORDER BY ts ASC, name ASC LIMIT 5000",
                (bucket, bucket, server_id, since, bucket)).fetchall()
            self.send_json(200, {"points": [dict(r) for r in rows],
                                 "bucket_ms": bucket})

    def history_power(self, q):
        server_id = self.param(q, "server_id", "")
        hours = self.hours_param(q, maximum=8760)
        if not server_id or hours is None:
            return self.send_json(400, {"error": "server_id wajib, hours 0-8760"})
        since = int(time.time() * 1000 - hours * HOUR_MS)
        # <=~360 points; AVG readings, MIN switch/online (Worker semantics:
        # any offline/off sample in the bucket shows).
        bucket = max(60000, int(-(-hours * HOUR_MS // 360 // 60000)) * 60000)
        with _lock:
            rows = db().execute(
                "SELECT CAST(ts/? AS INTEGER)*? AS ts, AVG(power_w) AS power_w,"
                " AVG(voltage_v) AS voltage_v, AVG(current_ma) AS current_ma,"
                " MIN(switch_on) AS switch_on, MIN(online) AS online"
                " FROM power WHERE server_id=? AND ts>=?"
                " GROUP BY CAST(ts/? AS INTEGER) ORDER BY ts ASC LIMIT 500",
                (bucket, bucket, server_id, since, bucket)).fetchall()
            self.send_json(200, {"points": [dict(r) for r in rows],
                                 "bucket_ms": bucket})

    def history_checks(self, q):
        monitor_id = self.param(q, "monitor_id", self.param(q, "id", ""))
        hours = self.hours_param(q, maximum=8760)
        if not monitor_id or hours is None:
            return self.send_json(400, {"error": "monitor_id wajib, hours 0-8760"})
        since = int(time.time() * 1000 - hours * HOUR_MS)
        bucket = max(60000, int(-(-hours * HOUR_MS // 2000 // 60000)) * 60000)
        with _lock:
            rows = db().execute(
                "SELECT CAST(ts/? AS INTEGER)*? AS ts,"
                " CAST(ROUND(AVG(ok)) AS INTEGER) AS ok,"
                " AVG(latency_ms) AS latency_ms"
                " FROM checks WHERE monitor_id=? AND ts>=?"
                " GROUP BY CAST(ts/? AS INTEGER) ORDER BY ts ASC LIMIT 2000",
                (bucket, bucket, monitor_id, since, bucket)).fetchall()
            self.send_json(200, {"points": [dict(r) for r in rows],
                                 "bucket_ms": bucket})

    def history_smart(self, q):
        server_id = self.param(q, "server_id", "")
        if not server_id:
            return self.send_json(400, {"error": "server_id wajib"})
        with _lock:
            rows = db().execute(
                "SELECT device,ts,temp_c,wear_pct,tbw_bytes,tbr_bytes,"
                "power_on_hours FROM ("
                " SELECT *, ROW_NUMBER() OVER"
                " (PARTITION BY device ORDER BY ts DESC) AS rn"
                " FROM smart WHERE server_id=?)"
                " WHERE rn<=96 ORDER BY device ASC, ts ASC",
                (server_id,)).fetchall()
            devices = {}
            for r in rows:
                d = dict(r)
                devices.setdefault(d.pop("device"), []).append(d)
            self.send_json(200, {"devices": devices})

    def aggregate_hourly(self, q):
        try:
            frm = int(float(self.param(q, "from", 0)))
            to = int(float(self.param(q, "to", int(time.time() * 1000))))
        except (TypeError, ValueError):
            return self.send_json(400, {"error": "from/to harus angka"})
        if to <= frm:
            return self.send_json(400, {"error": "from<to wajib"})
        avg = ", ".join(f"AVG({f}) AS {f}" for f in AGG_AVG_FIELDS)
        mx = ", ".join(f"MAX({f}) AS {f}" for f in LOSS_FIELDS + TOTAL_FIELDS)
        with _lock:
            rows = db().execute(
                f"SELECT server_id, CAST(ts/{HOUR_MS} AS INTEGER)*{HOUR_MS} AS ts,"
                f" COUNT(*) AS samples, {avg}, {mx},"
                " MAX(cpu) AS cpu_max, MAX(net_in_speed) AS net_in_max,"
                " MAX(net_out_speed) AS net_out_max"
                " FROM metrics WHERE ts>=? AND ts<?"
                " GROUP BY server_id, CAST(ts/? AS INTEGER)"
                " ORDER BY ts ASC, server_id ASC",
                (frm, to, HOUR_MS)).fetchall()
            self.send_json(200, {"rows": [dict(r) for r in rows]})

    # -- POST -----------------------------------------------------------
    def do_POST(self):
        path = urlparse(self.path).path.rstrip("/") or "/"
        if not self.authed():
            return self.send_json(401, {"error": "unauthorized"})
        parts = [p for p in path.split("/") if p]
        if len(parts) != 2 or parts[0] not in ("ingest", "import"):
            return self.send_json(404, {"error": "not found"})
        kind, name = parts
        table = INGEST.get(name) if kind == "ingest" else \
            (name if name in WRITERS else None)
        if not table:
            return self.send_json(404, {"error": "not found"})
        body = self.read_body(32 * 1024 * 1024 if kind == "import"
                              else 2 * 1024 * 1024)
        if body is None or not isinstance(body, dict):
            return self.send_json(400, {"error": "invalid json / body terlalu besar"})
        if kind == "import":
            rows = body.get("rows")
            if not isinstance(rows, list):
                return self.send_json(400, {"error": "rows[] wajib"})
        else:
            rows = [body]
        try:
            with _lock:
                c = db()
                written = WRITERS[table](c, rows, replace=(kind == "ingest"))
                c.commit()
        except Exception as e:
            print(f"[history] POST {path} failed: {e}", flush=True)
            return self.send_json(500, {"error": "internal"})
        self.send_json(200, {"ok": True, "written": written})


def main():
    db()
    try:
        prune()
    except Exception as e:
        print(f"[history] startup prune failed: {e}", flush=True)
    threading.Thread(target=_prune_loop, daemon=True).start()
    if not secret():
        print("[history] WARNING: secret file missing/empty;"
              " all non-health endpoints will 401", flush=True)
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"[history] listening on 127.0.0.1:{PORT}, db={DB_PATH}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
