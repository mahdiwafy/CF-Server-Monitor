#!/usr/bin/env python3
"""CF-Server-Monitor extras sidecar (every 5 min): SMART, systemd failed,
Docker containers, top processes (CPU/RAM), top connections, per-core CPU,
temperatures, memory detail, mounts, network interfaces.
Config via env: CFSM_ID, CFSM_SECRET, CFSM_URL.
SMART needs root on most distros: tries smartctl directly, then `sudo -n`."""
import json, os, re, socket, subprocess, time, urllib.request
from collections import Counter

def run(cmd, timeout=20):
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout).stdout
    except Exception:
        return ""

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

def containers():
    raw = run(["docker", "ps", "-a", "--format", "{{.Names}}\t{{.Status}}"])
    if not raw.strip():
        return []
    stats = {}
    for l in run(["docker", "stats", "--no-stream", "--format", "{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}"]).splitlines():
        p = l.split("\t")
        if len(p) == 3:
            stats[p[0]] = (p[1].rstrip("%"), p[2])
    out = []
    for l in raw.splitlines():
        name, _, status = l.partition("\t")
        health = "unhealthy" if "(unhealthy)" in status else ("healthy" if "(healthy)" in status else "")
        cpu, mem = stats.get(name, (None, ""))
        try: cpu = float(cpu)
        except Exception: cpu = None
        out.append({"name": name, "status": status, "health": health, "cpu_pct": cpu, "mem": mem})
    return out[:128]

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

def main():
    payload = {
        "id": os.environ["CFSM_ID"], "secret": os.environ["CFSM_SECRET"],
        "hostname": socket.gethostname(),
        "smart": smart(), "systemd_failed": systemd_failed(), "containers": containers(),
        **top_processes(),
        "connections": top_connections(),
        "cpu_cores_pct": cpu_per_core(),
        "temperatures": temperatures(),
        **system_detail(),
    }
    url = os.environ.get("CFSM_URL", "https://monitor.mahdiwafy.my.id") + "/api/extras/report"
    req = urllib.request.Request(url, data=json.dumps(payload).encode(),
                                 headers={"Content-Type": "application/json", "User-Agent": "cfsm-extras/2.0"})
    with urllib.request.urlopen(req, timeout=30) as r:
        print(r.status, r.read().decode()[:200])

if __name__ == "__main__":
    main()
