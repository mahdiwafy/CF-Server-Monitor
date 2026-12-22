#!/usr/bin/env python3
"""CF-Server-Monitor Docker command agent (daemon).

Polls the monitor for admin-queued container commands (start/stop/restart),
executes them locally without a shell, posts the result back, then runs
extras-collector.py next to this script so the dashboard status is fresh.

Config via env (same as extras-collector.py): CFSM_ID, CFSM_SECRET, CFSM_URL.
Run under systemd/nohup on the monitored server; needs docker CLI access.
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
ACTIONS = {"start", "stop", "restart"}
NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]+$")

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


def run_docker(action, name):
    """Returns (ok, result_text). No shell; name already validated."""
    try:
        proc = subprocess.run(
            ["docker", action, name],
            capture_output=True, text=True, timeout=DOCKER_TIMEOUT_S,
        )
    except subprocess.TimeoutExpired:
        return False, f"timeout {DOCKER_TIMEOUT_S}s menjalankan docker {action} {name}"
    except Exception as e:
        return False, f"gagal menjalankan docker: {e}"
    output = (proc.stdout + proc.stderr).strip()
    return proc.returncode == 0, (f"exit {proc.returncode}: {output}" if output
                                  else f"exit {proc.returncode}")[:500]


def post_result(command_id, ok, result):
    # A lost result leaves the command stuck 'running' server-side, so retry
    # a few times before giving up (the audit row keeps the final state).
    for attempt in range(3):
        try:
            post_json("/api/extras/commands/result", {
                "id": SERVER_ID, "secret": SECRET,
                "command_id": command_id, "ok": ok, "result": result[:500],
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
    container = str(cmd.get("container", ""))
    action = str(cmd.get("action", ""))
    log(f"perintah {command_id}: docker {action} {container}")
    if action not in ACTIONS:
        post_result(command_id, False, f"action tidak diizinkan: {action}")
        return
    if not NAME_RE.match(container):
        post_result(command_id, False, f"nama container tidak valid: {container}")
        return
    names = docker_container_names()
    if names is None:
        post_result(command_id, False, "docker ps gagal di server")
        return
    if container not in names:
        post_result(command_id, False, f"container {container} tidak ada")
        return
    ok, result = run_docker(action, container)
    log(f"hasil {command_id}: ok={ok} {result[:200]}")
    post_result(command_id, ok, result)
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
