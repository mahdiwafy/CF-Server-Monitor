#!/usr/bin/env python3
"""CF-Server-Monitor extras sidecar: SMART + systemd failed + Docker containers.
Config via env: CFSM_ID, CFSM_SECRET, CFSM_URL (default https://monitor.mahdiwafy.my.id)
Run every 5 min via systemd timer/cron. Graceful when smartctl/docker absent."""
import json, os, re, socket, subprocess, urllib.request

def run(cmd, timeout=20):
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout).stdout
    except Exception:
        return ""

def smart():
    out = []
    scan = run(["smartctl", "--scan"])
    devices = [l.split()[0] for l in scan.splitlines() if l.startswith("/dev/")]
    if not devices:
        devices = ["/dev/" + d for d in os.listdir("/dev") if re.fullmatch(r"(sd[a-z]|nvme\d+n\d+)", d)]
    for dev in devices[:16]:
        raw = run(["smartctl", "-j", "-H", "-A", dev])
        try:
            d = json.loads(raw)
        except Exception:
            continue
        attrs = {a.get("id"): a.get("raw", {}).get("value") for a in d.get("ata_smart_attributes", {}).get("table", [])}
        nvme = d.get("nvme_smart_health_information_log", {})
        out.append({
            "device": dev,
            "model": d.get("model_name", ""),
            "healthy": bool(d.get("smart_status", {}).get("passed", True)),
            "temp_c": d.get("temperature", {}).get("current") or nvme.get("temperature"),
            "reallocated": attrs.get(5), "pending": attrs.get(197),
            "power_on_hours": d.get("power_on_time", {}).get("hours") or nvme.get("power_on_hours"),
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

def main():
    payload = {
        "id": os.environ["CFSM_ID"], "secret": os.environ["CFSM_SECRET"],
        "hostname": socket.gethostname(),
        "smart": smart(), "systemd_failed": systemd_failed(), "containers": containers(),
    }
    url = os.environ.get("CFSM_URL", "https://monitor.mahdiwafy.my.id") + "/api/extras/report"
    req = urllib.request.Request(url, data=json.dumps(payload).encode(),
                                 headers={"Content-Type": "application/json", "User-Agent": "cfsm-extras/1.0"})
    with urllib.request.urlopen(req, timeout=30) as r:
        print(r.status, r.read().decode()[:200])

if __name__ == "__main__":
    main()
