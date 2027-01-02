#!/usr/bin/env python3
"""CF-Server-Monitor extras sidecar (every 5 min): SMART, systemd failed +
service table, Docker containers, top processes (CPU/RAM), top connections,
per-core CPU, temperatures, memory detail, mounts, network interfaces,
GPU, per-interface network rates, per-device disk IO, ZFS pools, Proxmox
package updates (apt/dnf, cached 6h),
guests (only when detected). Beszel-agent-inspired, sampled at 5-min
cadence (rates from a ~1s in-run window; systemd CPU from the previous
run's persisted counters). Every source is isolated: one failing source
yields an empty value, never a failed report. All lists are top-N capped.
Config via env: CFSM_ID, CFSM_SECRET, CFSM_URL, CFSM_STATE (state file).
SMART needs root on most distros: tries smartctl directly, then `sudo -n`.
`--dry-run` (or CFSM_DRY_RUN=1) prints the payload (secret redacted).

Dual-write: after collecting, the same readings are POSTed to the local
history service (scripts/history-server.py, 127.0.0.1:8799) so dense
history lives on this server instead of D1 — containers every run
(incl. the 30s light run), power whenever a fresh Tuya reading exists
(~3min poll), SMART on full runs (5min). Secret from
~/.cf-probe/history.secret (HISTORY_SECRET_FILE overrides); absent
secret/service = silently skipped, and a local failure never fails
the report to the Worker."""
import json, os, re, shutil, socket, subprocess, sys, time, urllib.parse, urllib.request
from collections import Counter

def safe(fn, default):
    try:
        return fn()
    except Exception:
        return default

def num(v):
    try:
        f = float(str(v).strip().rstrip("%"))
        return f
    except Exception:
        return None

def run(cmd, timeout=20):
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout).stdout
    except Exception:
        return ""

def _lba_bytes(raw):
    if raw is None:
        return None
    return raw * 1073741824 if raw < 1000000 else raw * 512

def smart():
    out = []
    scan = run(["smartctl", "--scan"]) or run(["sudo", "-n", "smartctl", "--scan"])
    devices = [l.split()[0] for l in scan.splitlines() if l.startswith("/dev/")]
    if not devices:
        devices = ["/dev/" + d for d in os.listdir("/dev") if re.fullmatch(r"(sd[a-z]|nvme\d+n\d+)", d)]
    for dev in devices[:16]:
        d = None
        for cmd in (["smartctl", "-j", "-i", "-H", "-A", dev], ["sudo", "-n", "smartctl", "-j", "-i", "-H", "-A", dev]):
            try:
                parsed = json.loads(run(cmd) or "{}")
            except Exception:
                continue
            if parsed.get("model_name") or parsed.get("smart_status"):
                d = parsed
                break
        if not d:
            continue  # permission denied / no SMART: omit instead of empty entry
        table = d.get("ata_smart_attributes", {}).get("table", [])
        attrs = {a.get("id"): (a.get("raw") or {}).get("value") for a in table}
        attributes = [{
            "id": a.get("id"), "name": a.get("name", ""),
            "value": a.get("value"), "worst": a.get("worst"), "thresh": a.get("thresh"),
            "raw": (a.get("raw") or {}).get("value") if isinstance(a.get("raw"), dict) else a.get("raw"),
        } for a in table[:64]]
        nvme = d.get("nvme_smart_health_information_log", {})
        protocol = str((d.get("device") or {}).get("protocol", "")).lower()
        interface = "nvme" if ("nvme" in protocol or dev.startswith("/dev/nvme")) else \
            ("sata" if protocol in ("ata", "sata") else protocol)
        capacity_bytes = (d.get("user_capacity") or {}).get("bytes")
        if not capacity_bytes:  # NVMe: capacity lives under the namespace
            ns = (d.get("nvme_namespaces") or [{}])[0]
            capacity_bytes = ((ns.get("capacity") or {}).get("bytes")
                              or (ns.get("size") or {}).get("bytes"))
        form_factor = d.get("form_factor")
        # NOTE: serial_number is deliberately never read/sent.
        out.append({
            "device": dev,
            "model": d.get("model_name", ""),
            "healthy": bool(d.get("smart_status", {}).get("passed", True)),
            "temp_c": d.get("temperature", {}).get("current") or nvme.get("temperature"),
            "reallocated": attrs.get(5), "pending": attrs.get(197),
            "uncorrectable": attrs.get(187) if attrs.get(187) is not None else attrs.get(198),
            "power_cycles": attrs.get(12) or nvme.get("power_cycles"),
            # TBW/TBR: NVMe data units are 512,000 bytes. ATA 241/242 raw
            # is vendor-scaled: billions = LBAs (512B), thousands = GiB
            # (verified Ramsta: 14707 GiB == Logical Sectors Written*512).
            "tbw_bytes": (nvme["data_units_written"] * 512000 if nvme.get("data_units_written") is not None
                          else _lba_bytes(attrs.get(241))),
            "tbr_bytes": (nvme["data_units_read"] * 512000 if nvme.get("data_units_read") is not None
                          else _lba_bytes(attrs.get(242))),
            "power_on_hours": d.get("power_on_time", {}).get("hours") or nvme.get("power_on_hours"),
            "wear_pct": nvme.get("percentage_used") if nvme else attrs.get(231),
            "crc_errors": attrs.get(199),
            "attributes": attributes,
            "firmware": d.get("firmware_version", ""),
            "capacity_gb": round(capacity_bytes / 1e9, 1) if capacity_bytes else None,
            "interface": interface,
            "rotation_rate": d.get("rotation_rate"),
            "form_factor": form_factor.get("name", "") if isinstance(form_factor, dict) else (form_factor or ""),
            "nvme": {k: nvme.get(k) for k in (
                "available_spare", "media_errors", "unsafe_shutdowns",
                "data_units_written", "data_units_read", "critical_warning")} if nvme else None,
        })
    return out

def systemd_failed():
    out = run(["systemctl", "--failed", "--no-legend", "--plain"])
    return [l.split()[0] for l in out.splitlines() if l.strip()][:64]

_SIZE_MULT = {"b": 1, "kb": 1000, "mb": 1000**2, "gb": 1000**3, "tb": 1000**4,
              "kib": 1024, "mib": 1024**2, "gib": 1024**3, "tib": 1024**4}

def parse_size_bytes(v):
    """Docker size string ('123.4MiB', '1.2MB', '456kB') -> bytes or None."""
    m = re.match(r"^([\d.]+)\s*([A-Za-z]{1,3})$", str(v or "").strip())
    if not m:
        return None
    mult = _SIZE_MULT.get(m.group(2).lower())
    return round(float(m.group(1)) * mult) if mult else None

def _pair_bytes(v):
    """'used / limit' pair -> (used_bytes, limit_bytes)."""
    a, _, b = str(v or "").partition("/")
    return parse_size_bytes(a), parse_size_bytes(b)

def containers():
    raw = run(["docker", "ps", "-a", "--format",
               "{{.ID}}\t{{.Names}}\t{{.Status}}\t{{.Image}}\t{{.Ports}}\t{{.Label \"com.docker.compose.project\"}}"])
    if not raw.strip():
        return []
    # Two samples ~1s apart, keep the second: a single --no-stream sample
    # computes CPU% against a stale/zero precpu snapshot and is often 0 or
    # wildly off vs interactive `docker stats`.
    stats = {}
    for attempt in range(2):
        if attempt:
            time.sleep(1)
        for l in run(["docker", "stats", "--no-stream", "--format",
                      "{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.NetIO}}\t{{.BlockIO}}\t{{.PIDs}}"]).splitlines():
            p = l.split("\t")
            if len(p) == 6:
                stats[p[0]] = (p[1].rstrip("%"), p[2], p[3], p[4], p[5])
    # State/started-at in one inspect call for accurate status/uptime.
    states = {}
    ids = [l.split("\t")[0] for l in raw.splitlines() if l.strip()]
    names = [l.split("\t")[1] if len(l.split("\t")) > 1 else "" for l in raw.splitlines() if l.strip()]
    if ids:
        fmt = "{{.Name}}\t{{.State.Status}}\t{{.State.StartedAt}}\t{{if .State.Health}}{{.State.Health.Status}}{{end}}"
        for l in run(["docker", "inspect", "--format", fmt] + ids, timeout=30).splitlines():
            p = l.split("\t")
            if len(p) >= 3:
                states[p[0].lstrip("/")] = {"state": p[1], "started_at": p[2],
                                           "health": p[3] if len(p) > 3 else ""}
    out = []
    for l in raw.splitlines():
        parts = l.split("\t")
        while len(parts) < 6:
            parts.append("")
        _cid, name, status, image, ports, labels = parts[:6]
        health = states.get(name, {}).get("health") or ("unhealthy" if "(unhealthy)" in status else ("healthy" if "(healthy)" in status else ""))
        cpu, mem, netio, blockio, pids = stats.get(name, (None, "", "", "", ""))
        try: cpu = float(cpu)
        except Exception: cpu = None
        mem_used, mem_limit = _pair_bytes(mem)
        net_rx, net_tx = _pair_bytes(netio)
        stack = labels.strip()[:128]
        out.append({"name": name, "status": status, "health": health, "cpu_pct": cpu,
                    "mem": mem, "image": image[:256], "ports": ports[:512], "stack": stack,
                    "mem_mb": round(mem_used / 1048576, 1) if mem_used is not None else None,
                    "mem_limit_mb": round(mem_limit / 1048576, 1) if mem_limit is not None else None,
                    "net_rx": net_rx, "net_tx": net_tx,
                    "block_read": _pair_bytes(blockio)[0], "block_write": _pair_bytes(blockio)[1],
                    "pids": int(pids) if str(pids).isdigit() else None,
                    "state": states.get(name, {}).get("state", ""),
                    "started_at": states.get(name, {}).get("started_at", "")})
    return out[:128]

def _package_updates_uncached():
    """Upgradable packages via apt (preferred) or dnf; empty when neither.
    apt list is slowish, so callers cache the result for 6 hours."""
    if shutil.which("apt"):
        out = run(["apt", "list", "--upgradable"], timeout=60)
        pkgs = []
        for l in out.splitlines():
            # pkg/suite version arch [upgradable from: ...]; skip header/warnings
            m = re.match(r"^([A-Za-z0-9][A-Za-z0-9+._-]*)/\S+\s", l)
            if m:
                pkgs.append(m.group(1)[:128])
        return {"count": len(pkgs), "packages": pkgs[:100]}
    if shutil.which("dnf"):
        # dnf check-update exits 100 when updates exist; run() keeps stdout.
        out = run(["dnf", "-q", "check-update"], timeout=60)
        pkgs = []
        for l in out.splitlines():
            p = l.split()
            if len(p) >= 3 and "." in p[0] and not l.startswith(" "):
                pkgs.append(p[0].rsplit(".", 1)[0][:128])
        return {"count": len(pkgs), "packages": pkgs[:100]}
    return {"count": 0, "packages": []}

def package_updates(state):
    """Cached (6h, in the state file) so the 5-min report stays light."""
    cache = state.get("package_updates") or {}
    if cache.get("data") is not None and time.time() - (cache.get("ts") or 0) < 6 * 3600:
        return cache["data"]
    data = _package_updates_uncached()
    state["package_updates"] = {"ts": time.time(), "data": data}
    return data

def top_processes():
    # pid, %cpu (lifetime avg from ps), %mem, rss KB, comm
    rows = []
    for l in run(["ps", "-eo", "pid=,pcpu=,pmem=,rss=,comm=", "--no-headers"]).splitlines():
        p = l.split(None, 4)
        if len(p) < 5:
            continue
        try:
            rows.append({"pid": int(p[0]), "cpu_pct": float(p[1]), "mem_pct": float(p[2]),
                         "rss_mb": round(int(p[3]) / 1024, 1), "name": p[4][:64]})
        except Exception:
            continue
    return {
        "top_cpu": sorted(rows, key=lambda r: -r["cpu_pct"])[:8],
        "top_mem": sorted(rows, key=lambda r: -r["rss_mb"])[:8],
        "process_count": len(rows),
    }

def top_connections():
    # ss without -p works unprivileged for states/remotes; -p adds process when allowed.
    raw = run(["ss", "-tanp"]) or run(["ss", "-tan"])
    states, remotes, procs = Counter(), Counter(), Counter()
    total = 0
    for l in raw.splitlines()[1:]:
        p = l.split()
        if len(p) < 5:
            continue
        total += 1
        states[p[0]] += 1
        remote = p[4].rsplit(":", 1)[0].strip("[]")
        if remote and remote not in ("*", "0.0.0.0", "::"):
            remotes[remote] += 1
        m = re.search(r'users:\(\("([^"]+)"', l)
        if m:
            procs[m.group(1)] += 1
    return {
        "total": total,
        "states": dict(states.most_common(8)),
        "top_remote": [{"remote": k, "count": v} for k, v in remotes.most_common(8)],
        "top_process": [{"name": k, "count": v} for k, v in procs.most_common(8)],
    }

def cpu_per_core():
    def snap():
        cores = {}
        try:
            for l in open("/proc/stat"):
                if re.match(r"cpu\d+ ", l):
                    v = [int(x) for x in l.split()[1:]]
                    cores[l.split()[0]] = (sum(v), v[3] + v[4])  # total, idle+iowait
        except Exception:
            pass
        return cores
    a = snap(); time.sleep(1); b = snap()
    out = []
    for name in sorted(b, key=lambda n: int(n[3:])):
        if name not in a:
            continue
        dt, di = b[name][0] - a[name][0], b[name][1] - a[name][1]
        out.append(round(100 * (1 - di / dt), 1) if dt > 0 else 0)
    return out[:64]

def temperatures():
    out = []
    base = "/sys/class/hwmon"
    try:
        for hw in sorted(os.listdir(base)):
            name = ""
            try: name = open(f"{base}/{hw}/name").read().strip()
            except Exception: pass
            for f in sorted(os.listdir(f"{base}/{hw}")):
                if re.fullmatch(r"temp\d+_input", f):
                    try:
                        val = int(open(f"{base}/{hw}/{f}").read()) / 1000
                        label = ""
                        try: label = open(f"{base}/{hw}/{f.replace('_input','_label')}").read().strip()
                        except Exception: pass
                        if 0 < val < 150:
                            out.append({"sensor": f"{name} {label}".strip()[:64], "temp_c": round(val, 1)})
                    except Exception:
                        pass
    except Exception:
        pass
    return out[:16]

def system_detail():
    mem = {}
    try:
        for l in open("/proc/meminfo"):
            k, _, v = l.partition(":")
            if k in ("MemTotal", "MemAvailable", "Cached", "Buffers", "SwapTotal", "SwapFree", "Dirty"):
                mem[k] = round(int(v.split()[0]) / 1024)  # MB
    except Exception:
        pass
    mounts = []
    for l in run(["df", "-P", "-x", "tmpfs", "-x", "devtmpfs", "-x", "overlay", "-x", "squashfs"]).splitlines()[1:]:
        p = l.split()
        if len(p) >= 6:
            try:
                mounts.append({"mount": p[5][:64], "size_gb": round(int(p[1]) / 1048576, 1),
                               "used_pct": int(p[4].rstrip("%"))})
            except Exception:
                pass
    ifaces = []
    try:
        for l in open("/proc/net/dev").readlines()[2:]:
            name, _, rest = l.partition(":")
            v = rest.split()
            if name.strip() != "lo" and len(v) >= 16:
                ifaces.append({"name": name.strip()[:32], "rx_gb": round(int(v[0]) / 1e9, 2),
                               "tx_gb": round(int(v[8]) / 1e9, 2)})
    except Exception:
        pass
    uptime = 0
    try: uptime = int(float(open("/proc/uptime").read().split()[0]))
    except Exception: pass
    return {"mem_mb": mem, "mounts": mounts[:16], "interfaces": ifaces[:16], "uptime_s": uptime}

# --- Beszel-style additions (additive fields) -----------------------------

def _state_path():
    return os.environ.get("CFSM_STATE") or os.path.expanduser("~/.cache/cfsm-extras-state.json")

def _load_state():
    try:
        with open(_state_path()) as f:
            return json.load(f)
    except Exception:
        return {}

def _save_state(state):
    try:
        path = _state_path()
        os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
        tmp = path + ".tmp"
        with open(tmp, "w") as f:
            json.dump(state, f)
        os.replace(tmp, path)
    except Exception:
        pass

def systemd_services(state):
    """Running+failed services (Beszel systemd table): state/sub, memory
    current/peak, CPU% averaged since the previous run (CPUUsageNSec
    delta persisted in the state file; null on first run/restart)."""
    raw = run(["systemctl", "list-units", "--type=service",
               "--state=running,failed", "--no-legend", "--plain", "--no-pager"])
    units = []
    for l in raw.splitlines():
        p = l.split(None, 4)
        if len(p) >= 4 and p[0].endswith(".service"):
            units.append({"name": p[0][:-8][:96], "unit": p[0],
                          "state": p[2][:24], "sub": p[3][:24],
                          "desc": (p[4] if len(p) > 4 else "")[:80]})
    summary = {"running": sum(1 for u in units if u["state"] == "active"),
               "failed": sum(1 for u in units if u["state"] == "failed")}
    if not units:
        return [], summary
    # One batched `systemctl show` for all units (cheap, no per-unit forks).
    props = {}
    out = run(["systemctl", "show", "--no-pager",
               "-p", "Id", "-p", "CPUUsageNSec", "-p", "MemoryCurrent",
               "-p", "MemoryPeak", "-p", "NRestarts"]
              + [u["unit"] for u in units[:256]], timeout=30)
    cur = {}
    for l in out.splitlines() + [""]:
        if not l.strip():
            if cur.get("Id"):
                props[cur["Id"]] = cur
            cur = {}
        elif "=" in l:
            k, _, v = l.partition("=")
            cur[k] = v
    now = time.time()
    prev = state.get("systemd_cpu") or {}
    prev_ts = prev.get("_ts") or 0
    cores = os.cpu_count() or 1
    new_prev = {"_ts": now}
    for u in units:
        p = props.get(u.pop("unit"), {})
        mem = num(p.get("MemoryCurrent"))
        peak = num(p.get("MemoryPeak"))
        cpu_ns = num(p.get("CPUUsageNSec"))
        u["mem_mb"] = round(mem / 1048576, 1) if mem else None
        u["mem_peak_mb"] = round(peak / 1048576, 1) if peak else None
        u["restarts"] = int(num(p.get("NRestarts")) or 0)
        u["cpu_pct"] = None
        if cpu_ns is not None:
            new_prev[u["name"]] = cpu_ns
            old = prev.get(u["name"])
            dt = now - prev_ts
            # Beszel normalizes by core count; cap sane, skip counter resets.
            if old is not None and cpu_ns >= old and 10 <= dt <= 3600:
                u["cpu_pct"] = round(min(100.0, 100 * (cpu_ns - old) / 1e9 / dt / cores), 2)
    state["systemd_cpu"] = new_prev
    # Failed first, then heaviest memory; top-40 keeps payload lean.
    units.sort(key=lambda u: (u["state"] != "failed", -(u["mem_mb"] or 0)))
    return units[:40], summary

def _gpu_nvidia():
    if not shutil.which("nvidia-smi"):
        return []
    out = run(["nvidia-smi",
               "--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw",
               "--format=csv,noheader,nounits"], timeout=15)
    gpus = []
    for l in out.splitlines():
        p = [x.strip() for x in l.split(",")]
        if len(p) >= 6 and p[0]:
            gpus.append({"vendor": "nvidia", "name": p[0][:64],
                         "util_pct": num(p[1]), "mem_used_mb": num(p[2]),
                         "mem_total_mb": num(p[3]), "temp_c": num(p[4]),
                         "power_w": num(p[5])})
    return gpus

def _gpu_rocm():
    if not shutil.which("rocm-smi"):
        return []
    try:
        data = json.loads(run(["rocm-smi", "--showuse", "--showmeminfo", "vram",
                               "--showtemp", "--showpower", "--json"], timeout=20) or "{}")
    except Exception:
        return []
    gpus = []
    for card in sorted(data):
        d = data[card] or {}
        def pick(*keys):
            for k in keys:
                for dk, dv in d.items():
                    if k.lower() in dk.lower():
                        return num(dv)
            return None
        used, total = pick("vram total used"), pick("vram total memory")
        gpus.append({"vendor": "amd", "name": str(d.get("Card series") or card)[:64],
                     "util_pct": pick("gpu use"),
                     "mem_used_mb": round(used / 1048576) if used else None,
                     "mem_total_mb": round(total / 1048576) if total else None,
                     "temp_c": pick("temperature (sensor edge)", "temperature"),
                     "power_w": pick("average graphics package power", "current socket")})
    return gpus

def _gpu_amdgpu_sysfs():
    gpus = []
    base = "/sys/class/drm"
    try:
        cards = sorted(c for c in os.listdir(base) if re.fullmatch(r"card\d+", c))
    except Exception:
        return []
    for card in cards:
        dev = f"{base}/{card}/device"
        try:
            if open(f"{dev}/vendor").read().strip() != "0x1002":  # AMD only
                continue
        except Exception:
            continue
        def read(path, scale=1):
            try:
                return round(int(open(path).read()) / scale, 1)
            except Exception:
                return None
        temp = power = None
        try:
            for hw in sorted(os.listdir(f"{dev}/hwmon")):
                temp = read(f"{dev}/hwmon/{hw}/temp1_input", 1000)
                power = read(f"{dev}/hwmon/{hw}/power1_average", 1e6)
                if temp is not None:
                    break
        except Exception:
            pass
        name = ""
        try:
            name = open(f"{dev}/product_name").read().strip()
        except Exception:
            pass
        gpus.append({"vendor": "amd", "name": (name or f"amdgpu {card}")[:64],
                     "util_pct": read(f"{dev}/gpu_busy_percent"),
                     "mem_used_mb": read(f"{dev}/mem_info_vram_used", 1048576),
                     "mem_total_mb": read(f"{dev}/mem_info_vram_total", 1048576),
                     "temp_c": temp, "power_w": power})
    return gpus

def gpus():
    # First source that yields data wins (avoid double-counting AMD via
    # both rocm-smi and sysfs). Empty list when no GPU/tooling present.
    for src in (_gpu_nvidia, _gpu_rocm, _gpu_amdgpu_sysfs):
        found = safe(src, [])
        if found:
            return found[:8]
    return []

def _net_snapshot():
    snap = {}
    try:
        for l in open("/proc/net/dev").readlines()[2:]:
            name, _, rest = l.partition(":")
            name, v = name.strip(), rest.split()
            if name != "lo" and not name.startswith("veth") and len(v) >= 16:
                snap[name] = [int(x) for x in v]
    except Exception:
        pass
    return snap

def _disk_snapshot():
    snap = {}
    try:
        for l in open("/proc/diskstats"):
            p = l.split()
            if len(p) < 14:
                continue
            dev = p[2]
            # Whole devices only: no partitions, loop, ram, zram.
            if re.fullmatch(r"(sd[a-z]+|vd[a-z]+|xvd[a-z]+|nvme\d+n\d+|mmcblk\d+)", dev):
                snap[dev] = [int(x) for x in p[3:14]]
    except Exception:
        pass
    return snap

def net_disk_detail(window_s=1.0):
    """Per-interface rates/errors and per-device disk IO from one shared
    sampling window (Beszel network/disk-IO style, 5-min cadence)."""
    net_a, disk_a = _net_snapshot(), _disk_snapshot()
    t0 = time.time()
    time.sleep(window_s)
    net_b, disk_b = _net_snapshot(), _disk_snapshot()
    dt = max(time.time() - t0, 0.001)
    ifaces = []
    for name, b in net_b.items():
        a = net_a.get(name)
        if not a:
            continue
        # /proc/net/dev: rx bytes,pkts,errs,drop,... tx bytes,pkts,errs,drop
        entry = {"name": name[:32],
                 "rx_bps": round(max(0, b[0] - a[0]) / dt),
                 "tx_bps": round(max(0, b[8] - a[8]) / dt),
                 "rx_gb": round(b[0] / 1e9, 2), "tx_gb": round(b[8] / 1e9, 2),
                 "rx_errors": b[2], "tx_errors": b[10],
                 "rx_dropped": b[3], "tx_dropped": b[11]}
        try:
            entry["operstate"] = open(f"/sys/class/net/{name}/operstate").read().strip()[:16]
            speed = int(open(f"/sys/class/net/{name}/speed").read())
            entry["speed_mbps"] = speed if speed > 0 else None
        except Exception:
            pass
        ifaces.append(entry)
    ifaces.sort(key=lambda i: -(i["rx_bps"] + i["tx_bps"]))
    disks = []
    for dev, b in disk_b.items():
        a = disk_a.get(dev)
        if not a:
            continue
        # diskstats fields (after name): reads_done, reads_merged,
        # sectors_read, ms_reading, writes_done, writes_merged,
        # sectors_written, ms_writing, in_flight, ms_io, ms_weighted
        d = [max(0, b[i] - a[i]) for i in range(11)]
        ops = d[0] + d[4]
        disks.append({"device": dev[:32],
                      "read_bps": round(d[2] * 512 / dt),
                      "write_bps": round(d[6] * 512 / dt),
                      "read_iops": round(d[0] / dt, 1),
                      "write_iops": round(d[4] / dt, 1),
                      "await_ms": round((d[3] + d[7]) / ops, 2) if ops else None,
                      "util_pct": round(min(100.0, 100 * d[9] / (dt * 1000)), 1),
                      "in_flight": b[8]})
    disks.sort(key=lambda x: -(x["read_bps"] + x["write_bps"]))
    return ifaces[:16], disks[:16]

def zfs_pools():
    if not shutil.which("zpool"):
        return []
    out = run(["zpool", "list", "-H", "-p", "-o",
               "name,size,alloc,free,health,capacity,fragmentation"], timeout=15)
    pools = []
    for l in out.splitlines():
        p = l.split("\t") if "\t" in l else l.split()
        if len(p) < 7:
            continue
        pools.append({"name": p[0][:64],
                      "size_gb": round((num(p[1]) or 0) / 1e9, 1),
                      "alloc_gb": round((num(p[2]) or 0) / 1e9, 1),
                      "free_gb": round((num(p[3]) or 0) / 1e9, 1),
                      "health": p[4][:24], "used_pct": num(p[5]),
                      "frag_pct": num(p[6])})
    if pools:  # scrub/resilver state, best-effort one extra call
        status = run(["zpool", "status"], timeout=15)
        scans = re.findall(r"pool:\s*(\S+).*?scan:\s*([^\n]+)", status, re.S)
        by_name = {n: s.strip()[:96] for n, s in scans}
        for pool in pools:
            if pool["name"] in by_name:
                pool["scan"] = by_name[pool["name"]]
    return pools[:8]

def proxmox():
    """None unless Proxmox VE is detected; guests via pvesh JSON when
    available, else qm/pct list parsing (CPU only from pvesh)."""
    if not (os.path.isdir("/etc/pve") or shutil.which("pvesh")
            or shutil.which("qm") or shutil.which("pct")):
        return None
    guests = []
    if shutil.which("pvesh"):
        try:
            rows = json.loads(run(["pvesh", "get", "/cluster/resources",
                                   "--type", "vm", "--output-format", "json"],
                                  timeout=20) or "[]")
        except Exception:
            rows = []
        for r in rows if isinstance(rows, list) else []:
            guests.append({"vmid": r.get("vmid"), "name": str(r.get("name") or "")[:64],
                           "type": str(r.get("type") or "")[:16],
                           "status": str(r.get("status") or "")[:24],
                           "cpu_pct": round(100 * r["cpu"], 1) if isinstance(r.get("cpu"), (int, float)) else None,
                           "mem_mb": round(r["mem"] / 1048576) if r.get("mem") else None,
                           "max_mem_mb": round(r["maxmem"] / 1048576) if r.get("maxmem") else None,
                           "disk_gb": round(r["disk"] / 1e9, 1) if r.get("disk") else None,
                           "max_disk_gb": round(r["maxdisk"] / 1e9, 1) if r.get("maxdisk") else None})
    if not guests and shutil.which("qm"):
        for l in run(["qm", "list"], timeout=15).splitlines()[1:]:
            p = l.split()
            if len(p) >= 5 and p[0].isdigit():
                guests.append({"vmid": int(p[0]), "name": p[1][:64], "type": "qemu",
                               "status": p[2][:24], "cpu_pct": None,
                               "mem_mb": None, "max_mem_mb": int(num(p[3]) or 0) or None,
                               "disk_gb": None, "max_disk_gb": num(p[4])})
    if shutil.which("pct"):
        seen = {g["vmid"] for g in guests}
        for l in run(["pct", "list"], timeout=15).splitlines()[1:]:
            p = l.split()
            if len(p) >= 3 and p[0].isdigit() and int(p[0]) not in seen:
                guests.append({"vmid": int(p[0]), "name": p[-1][:64], "type": "lxc",
                               "status": p[1][:24], "cpu_pct": None, "mem_mb": None,
                               "max_mem_mb": None, "disk_gb": None, "max_disk_gb": None})
    guests.sort(key=lambda g: (g["status"] != "running", g["vmid"] or 0))
    return {"guests": guests[:64],
            "running": sum(1 for g in guests if g["status"] == "running"),
            "total": len(guests)}

def tuya_local_power():
    """Local LAN read (TCP 6668) via tinytuya, monitor-only.

    Config ~/.cf-probe/tuya-local.json (chmod 600, outside repo):
    {"ip": "...", "device_id": "...", "local_key": "...", "version": 3.3,
     "dps": {"switch": "1", "current": "18", "power": "19", "voltage": "20"}}
    local_key comes from Wafy's own Tuya IoT Platform project linked to
    his Smart Life account (tinytuya wizard). Absent config/library or
    any failure = None, caller falls back to throttled cloud polling.
    Never toggles the plug."""
    cfg_file = os.path.expanduser(os.environ.get(
        "TUYA_LOCAL_FILE", "~/.cf-probe/tuya-local.json"))
    try:
        cfg = json.load(open(cfg_file))
        sys.path.insert(0, os.path.expanduser("~/.cf-probe/pylib"))
        import tinytuya
        dev = tinytuya.OutletDevice(cfg["device_id"], cfg["ip"], cfg["local_key"])
        dev.set_version(float(cfg.get("version") or 3.3))
        dev.set_socketTimeout(5)
        status = dev.status() or {}
        dps = status.get("dps") or {}
        m = cfg.get("dps") or {}
        def dp(name, default):
            return dps.get(str(m.get(name, default)))
        power, voltage, current = dp("power", "19"), dp("voltage", "20"), dp("current", "18")
        if power is None and voltage is None and current is None:
            return None
        return {"power_w": None if power is None else round(float(power) / 10, 1),
                "voltage_v": None if voltage is None else round(float(voltage) / 10, 1),
                "current_ma": current, "switch_on": dp("switch", "1"),
                "online": True, "relay_status": "",
                "plug_name": cfg.get("name") or "server",
                "source": "tuya-local"}
    except Exception:
        return None


def tuya_power():
    """Smart-plug power via Tuya cloud, read by the server agent itself
    (monitor-only, never toggles). Key lives in a chmod-600 file outside
    the repo: TUYA_KEY_FILE or ~/.cf-probe/tuya.key. Absent key = omit.

    Tuya cloud rate-limits hard (code 1199 "requests are too frequent"
    when polled every 30s, which also froze the reported values), so
    this self-throttles to one poll per TUYA_POLL_INTERVAL_S (default
    180s) regardless of collector cadence, caches the device id to halve
    API calls, and backs off exponentially on 1199 (5min doubling, cap
    30min). Between polls it returns None; the server keeps the last
    reading with its honest timestamp."""
    local = tuya_local_power()
    if local:
        return local
    key_file = os.path.expanduser(os.environ.get("TUYA_KEY_FILE", "~/.cf-probe/tuya.key"))
    try:
        key = open(key_file).read().strip()
    except Exception:
        return None
    if not key:
        return None
    if not key.startswith("sk-"):
        key = "sk-az" + key
    interval = max(120, int(os.environ.get("TUYA_POLL_INTERVAL_S", "180") or 180))
    state_file = os.path.join(os.path.dirname(key_file) or ".", "tuya-state.json")
    try:
        state = json.load(open(state_file))
    except Exception:
        state = {}
    now = time.time()
    if now < float(state.get("next_allowed") or 0):
        return None
    def save():
        try:
            with open(state_file, "w") as f:
                json.dump(state, f)
            os.chmod(state_file, 0o600)
        except Exception:
            pass
    host = "https://openapi.tuyaus.com"  # region az
    def get(path):
        req = urllib.request.Request(host + path, headers={"Authorization": f"Bearer {key}"})
        with urllib.request.urlopen(req, timeout=15) as resp:
            out = json.loads(resp.read().decode())
        if not out.get("success"):
            raise RuntimeError(f"tuya code={out.get('code')}")
        return out.get("result")
    try:
        device_id = state.get("device_id")
        if not device_id:
            listed = get("/v1.0/end-user/devices/all")
            devices = listed if isinstance(listed, list) else (listed or {}).get("devices") or []
            dev = next((d for d in devices if (d.get("name") or "").lower() == "server"), None) \
                or next((d for d in devices if "server" in (d.get("name") or "").lower()), None)
            if not dev or not dev.get("device_id"):
                state["next_allowed"] = now + interval
                save()
                return None
            device_id = str(dev["device_id"])
            state["device_id"] = device_id
        detail = get(f"/v1.0/end-user/devices/{urllib.parse.quote(device_id)}/detail") or {}
    except Exception as e:
        if "code=1199" in str(e):
            fails = int(state.get("rate_limit_fails") or 0) + 1
            state["rate_limit_fails"] = fails
            state["next_allowed"] = now + min(1800, 300 * (2 ** (fails - 1)))
        else:
            state["device_id"] = None  # rediscover next time
            state["next_allowed"] = now + interval
        save()
        return None
    state["rate_limit_fails"] = 0
    state["next_allowed"] = now + interval
    save()
    props = detail.get("properties") or {}
    def scaled(k, div):
        v = props.get(k)
        return None if v is None else round(float(v) / div, 1)
    return {"power_w": scaled("cur_power", 10), "voltage_v": scaled("cur_voltage", 10),
            "current_ma": props.get("cur_current"), "switch_on": props.get("switch_1"),
            "online": detail.get("online"), "relay_status": props.get("relay_status", ""),
            "plug_name": detail.get("name") or "server",
            "source": "tuya-agent"}


def collect():
    state = _load_state()
    services, summary = safe(lambda: systemd_services(state), ([], {"running": 0, "failed": 0}))
    ifaces_detail, disk_io = safe(net_disk_detail, ([], []))
    payload = {
        "hostname": socket.gethostname(),
        "smart": safe(smart, []),
        "systemd_failed": safe(systemd_failed, []),
        "systemd_services": services,
        "systemd_summary": summary,
        "containers": safe(containers, []),
        "package_updates": safe(lambda: package_updates(state), {"count": 0, "packages": []}),
        **safe(top_processes, {"top_cpu": [], "top_mem": [], "process_count": 0}),
        "connections": safe(top_connections, None),
        "cpu_cores_pct": safe(cpu_per_core, []),
        "temperatures": safe(temperatures, []),
        **safe(system_detail, {"mem_mb": {}, "mounts": [], "interfaces": [], "uptime_s": 0}),
        "gpus": safe(gpus, []),
        "interfaces_detail": ifaces_detail,
        "disk_io": disk_io,
        "zfs_pools": safe(zfs_pools, []),
        "proxmox": safe(proxmox, None),
        "power": safe(tuya_power, None),
    }
    _save_state(state)
    return payload

def dual_write_local(payload, full):
    """Best-effort POST of container/power/SMART history points to the
    local history service. Every failure is swallowed: the Worker
    report is the primary path and must never depend on this."""
    try:
        secret_file = os.path.expanduser(
            os.environ.get("HISTORY_SECRET_FILE", "~/.cf-probe/history.secret"))
        with open(secret_file) as f:
            secret = f.read().strip()
        server_id = os.environ.get("CFSM_ID", "")
        if not secret or not server_id:
            return
        base = os.environ.get("HISTORY_URL", "http://127.0.0.1:8799")
        ts = int(time.time() * 1000)
        posts = []
        if payload.get("containers"):
            posts.append(("/ingest/containers", {
                "server_id": server_id, "ts": ts,
                "containers": [{
                    "name": c.get("name"), "cpu_pct": c.get("cpu_pct"),
                    "mem_mb": c.get("mem_mb"), "net_rx": c.get("net_rx"),
                    "net_tx": c.get("net_tx"),
                    "status_up": 1 if str(c.get("status") or "").startswith("Up") else 0,
                } for c in payload["containers"] if c.get("name")],
            }))
        power = payload.get("power")
        if power:
            posts.append(("/ingest/power", {
                "server_id": server_id, "ts": ts,
                "power_w": power.get("power_w"),
                "voltage_v": power.get("voltage_v"),
                "current_ma": power.get("current_ma"),
                "switch_on": power.get("switch_on"),
                "online": power.get("online"),
            }))
        if full and payload.get("smart"):
            posts.append(("/ingest/smart", {
                "server_id": server_id, "ts": ts,
                "disks": [{
                    "device": d.get("device"), "temp_c": d.get("temp_c"),
                    "wear_pct": d.get("wear_pct"),
                    "tbw_bytes": d.get("tbw_bytes"),
                    "tbr_bytes": d.get("tbr_bytes"),
                    "power_on_hours": d.get("power_on_hours"),
                } for d in payload["smart"] if d.get("device")],
            }))
        for path, body in posts:
            try:
                req = urllib.request.Request(
                    base + path, data=json.dumps(body).encode(),
                    headers={"Content-Type": "application/json",
                             "X-History-Secret": secret,
                             "User-Agent": "cfsm-extras/3.0"})
                with urllib.request.urlopen(req, timeout=3) as r:
                    r.read()
            except Exception:
                pass  # history service down: Worker path unaffected
    except Exception:
        pass

def main():
    light = "--containers-only" in sys.argv[1:]
    if light:
        # Light 30s cadence: container stats only, server merges into the
        # existing extras snapshot without D1 history writes (the dense
        # container history goes to the local history service instead).
        payload = {"light": True, "containers": safe(containers, []), "power": safe(tuya_power, None)}
    else:
        payload = collect()
    if "--dry-run" in sys.argv[1:] or os.environ.get("CFSM_DRY_RUN") == "1":
        print(json.dumps(payload, indent=1))
        return
    dual_write_local(payload, full=not light)
    payload = {"id": os.environ["CFSM_ID"], "secret": os.environ["CFSM_SECRET"], **payload}
    url = os.environ.get("CFSM_URL", "https://monitor.mahdiwafy.my.id") + "/api/extras/report"
    req = urllib.request.Request(url, data=json.dumps(payload).encode(),
                                 headers={"Content-Type": "application/json", "User-Agent": "cfsm-extras/3.0"})
    with urllib.request.urlopen(req, timeout=30) as r:
        print(r.status, r.read().decode()[:200])

if __name__ == "__main__":
    main()
