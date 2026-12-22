#!/usr/bin/env python3
"""CF-Server-Monitor command agent (daemon).

Polls the monitor for admin-queued commands and executes them locally
without a shell, then posts the result back:
  kind=docker:  start/stop/restart, logs (docker logs --tail 200),
                info (docker inspect, summarized JSON)
  kind=systemd: start/stop/restart, logs (journalctl -u <unit> -n 200),
                info (systemctl status)
After a mutating action it runs extras-collector.py next to this script
so the dashboard status is fresh. Target names are strictly validated.

Config via env (same as extras-collector.py): CFSM_ID, CFSM_SECRET, CFSM_URL.
Run under systemd/nohup on the monitored server; needs docker CLI access
(and systemctl/journalctl rights for systemd commands).
"""
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

POLL_INTERVAL_S = 15
MAX_BACKOFF_S = 300
DOCKER_TIMEOUT_S = 120
ACTIONS = {"start", "stop", "restart", "logs", "info"}
MUTATING = {"start", "stop", "restart"}
MAX_RESULT = 20000  # backend cap; logs/info payloads
NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$")
UNIT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.@-]{0,127}$")

BASE_URL = os.environ.get("CFSM_URL", "https://monitor.mahdiwafy.my.id").rstrip("/")
SERVER_ID = os.environ.get("CFSM_ID", "")
SECRET = os.environ.get("CFSM_SECRET", "")


def log(msg):
    print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {msg}", flush=True)


def post_json(path, payload, timeout=30):
    req = urllib.request.Request(
        BASE_URL + path,
        data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json", "User-Agent": "cfsm-docker-agent/1.0"},
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode() or "{}")


def docker_container_names():
    """Names of all containers (running or not), or None if docker failed."""
    try:
        proc = subprocess.run(
            ["docker", "ps", "-a", "--format", "{{.Names}}"],
            capture_output=True, text=True, timeout=30,
        )
    except Exception as e:
        log(f"docker ps gagal: {e}")
        return None
    if proc.returncode != 0:
        log(f"docker ps exit {proc.returncode}: {proc.stderr.strip()[:200]}")
        return None
    return {line.strip() for line in proc.stdout.splitlines() if line.strip()}


def run_cmd(argv, timeout=DOCKER_TIMEOUT_S, ok_codes=(0,)):
    """Returns (ok, result_text). No shell; argv already validated."""
    try:
        proc = subprocess.run(argv, capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        return False, f"timeout {timeout}s menjalankan {' '.join(argv)}"
    except Exception as e:
        return False, f"gagal menjalankan {argv[0]}: {e}"
    output = (proc.stdout + proc.stderr).strip()
    ok = proc.returncode in ok_codes
    text = output if output else f"exit {proc.returncode}"
    if not ok and output:
        text = f"exit {proc.returncode}: {output}"
    return ok, text[:MAX_RESULT]


def docker_info(name):
    """docker inspect summarized to the fields a dashboard needs."""
    ok, text = run_cmd(["docker", "inspect", name], timeout=30)
    if not ok:
        return False, text
    try:
        d = json.loads(text)[0]
    except Exception:
        return False, "docker inspect: output bukan JSON valid"
    state = d.get("State") or {}
    summary = {
        "id": str(d.get("Id", ""))[:12],
        "name": str(d.get("Name", "")).lstrip("/"),
        "image": (d.get("Config") or {}).get("Image", ""),
        "image_id": str(d.get("Image", ""))[:19],
        "created": d.get("Created", ""),
        "state": {
            "status": state.get("Status", ""),
            "running": bool(state.get("Running")),
            "health": (state.get("Health") or {}).get("Status", ""),
            "started_at": state.get("StartedAt", ""),
            "finished_at": state.get("FinishedAt", ""),
            "exit_code": state.get("ExitCode"),
            "restart_count": d.get("RestartCount"),
        },
        "restart_policy": ((d.get("HostConfig") or {}).get("RestartPolicy") or {}).get("Name", ""),
        "ports": (d.get("NetworkSettings") or {}).get("Ports") or {},
        "mounts": [{"source": m.get("Source", ""), "destination": m.get("Destination", ""),
                    "rw": bool(m.get("RW"))} for m in (d.get("Mounts") or [])][:32],
        "labels": {k: v for k, v in ((d.get("Config") or {}).get("Labels") or {}).items()
                   if k.startswith("com.docker.compose.")},
    }
    return True, json.dumps(summary, ensure_ascii=False)[:MAX_RESULT]


def run_docker(action, name):
    if action == "logs":
        return run_cmd(["docker", "logs", "--tail", "200", name], timeout=60)
    if action == "info":
        return docker_info(name)
    return run_cmd(["docker", action, name])


def run_systemd(action, unit):
    if action == "logs":
        return run_cmd(["journalctl", "-u", unit, "-n", "200", "--no-pager",
                        "-o", "short-iso"], timeout=60)
    if action == "info":
        # systemctl status exits 3 for inactive/failed units: still info.
        return run_cmd(["systemctl", "status", unit, "--no-pager", "-l"],
                       timeout=30, ok_codes=(0, 3))
    return run_cmd(["systemctl", action, unit], timeout=120)


def post_result(command_id, ok, result):
    # A lost result leaves the command stuck 'running' server-side, so retry
    # a few times before giving up (the audit row keeps the final state).
    for attempt in range(3):
        try:
            post_json("/api/extras/commands/result", {
                "id": SERVER_ID, "secret": SECRET,
                "command_id": command_id, "ok": ok, "result": result[:MAX_RESULT],
            })
            return True
        except Exception as e:
            log(f"post result {command_id} gagal (percobaan {attempt + 1}/3): {e}")
            if attempt < 2:
                time.sleep(5)
    return False


def refresh_collector():
    collector = Path(__file__).resolve().parent / "extras-collector.py"
    if not collector.exists():
        log(f"collector tidak ditemukan di {collector}, lewati refresh")
        return
    try:
        proc = subprocess.run(
            [sys.executable, str(collector)],
            capture_output=True, text=True, timeout=180, env=os.environ.copy(),
        )
        log(f"extras-collector exit {proc.returncode}: "
            f"{(proc.stdout + proc.stderr).strip()[:200]}")
    except Exception as e:
        log(f"extras-collector gagal: {e}")


def handle_command(cmd):
    command_id = cmd.get("id", "")
    kind = str(cmd.get("kind") or "docker")
    target = str(cmd.get("target") or cmd.get("container", ""))
    action = str(cmd.get("action", ""))
    log(f"perintah {command_id}: {kind} {action} {target}")
    if action not in ACTIONS:
        post_result(command_id, False, f"action tidak diizinkan: {action}")
        return
    if kind == "docker":
        if not NAME_RE.match(target):
            post_result(command_id, False, f"nama container tidak valid: {target}")
            return
        names = docker_container_names()
        if names is None:
            post_result(command_id, False, "docker ps gagal di server")
            return
        if target not in names:
            post_result(command_id, False, f"container {target} tidak ada")
            return
        ok, result = run_docker(action, target)
    elif kind == "systemd":
        if not UNIT_RE.match(target) or ".." in target:
            post_result(command_id, False, f"nama unit tidak valid: {target}")
            return
        unit = target if target.endswith(".service") else target + ".service"
        ok, result = run_systemd(action, unit)
    else:
        post_result(command_id, False, f"kind tidak diizinkan: {kind}")
        return
    log(f"hasil {command_id}: ok={ok} {result[:200]}")
    post_result(command_id, ok, result)
    if action in MUTATING:
        refresh_collector()


def main():
    if not SERVER_ID or not SECRET:
        log("CFSM_ID/CFSM_SECRET wajib di-set")
        return 2
    log(f"docker-command-agent mulai: server={SERVER_ID} url={BASE_URL} poll={POLL_INTERVAL_S}s")
    backoff = POLL_INTERVAL_S
    while True:
        try:
            resp = post_json("/api/extras/commands/poll",
                             {"id": SERVER_ID, "secret": SECRET})
            backoff = POLL_INTERVAL_S
            for cmd in resp.get("commands") or []:
                try:
                    handle_command(cmd)
                except Exception as e:  # one bad command must not kill the daemon
                    log(f"error menangani perintah {cmd.get('id')}: {e}")
        except urllib.error.HTTPError as e:
            log(f"poll HTTP {e.code}: {e.reason}")
            backoff = min(MAX_BACKOFF_S, backoff * 2)
        except Exception as e:  # network down etc: back off, never crash
            log(f"poll gagal: {e} (retry {backoff}s)")
            backoff = min(MAX_BACKOFF_S, backoff * 2)
        time.sleep(backoff)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        log("berhenti (KeyboardInterrupt)")
