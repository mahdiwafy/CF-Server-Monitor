#!/usr/bin/env python3
"""Tuya smart-plug power collector for CF Monitor (monitor-only).

Lightweight by design: one run = one Tuya status call (~400 B payload)
+ one small POST to the monitor. Run it once a minute from a timer/cron;
there is no daemon and no aggressive polling. CPU per run is a few tens
of milliseconds of Python startup; idle cost between runs is zero.

It runs where the Tuya helper works (the Muse VM, where the API key
lives in the Secure Vault as a surrogate) — NOT on the home server, so
readings keep flowing while the server is down and the plug is alive:
that is the electricity signal. The Tuya key never leaves the vault and
is never sent to Cloudflare. This script never toggles the plug.

Env:
  CFSM_ID      monitor server id for the home server
  CFSM_SECRET  monitor collector secret (same as extras collector)
  CFSM_URL     monitor base URL (default https://monitor.mahdiwafy.my.id)
  TUYA_HELPER  path to tuya.py (default ~/workspace/custom-connectors/custom.tuya/bin/tuya.py)
  TUYA_DEVICE  device name/id for the helper (default "server")
  TUYA_REGION  helper region (default "az")
Flags: --dry-run prints the payload (secret redacted), posts nothing.
"""
import json
import os
import subprocess
import sys
import urllib.request

HELPER = os.path.expanduser(os.environ.get(
    "TUYA_HELPER", "~/workspace/custom-connectors/custom.tuya/bin/tuya.py"))
DEVICE = os.environ.get("TUYA_DEVICE", "server")
REGION = os.environ.get("TUYA_REGION", "az")
URL = os.environ.get("CFSM_URL", "https://monitor.mahdiwafy.my.id").rstrip("/")


def read_plug():
    out = subprocess.run(
        [sys.executable, HELPER, "status", DEVICE, "--region", REGION],
        capture_output=True, text=True, timeout=45)
    if out.returncode != 0:
        raise SystemExit(f"tuya helper failed: {out.stderr.strip()[:300]}")
    detail = json.loads(out.stdout)
    result = detail.get("result") or {}
    props = result.get("properties") or {}
    # Scales verified live 2027-01-02 via the thing model:
    # cur_power raw/10 = W, cur_voltage raw/10 = V, cur_current = mA.
    def scaled(key, div):
        v = props.get(key)
        return None if v is None else round(float(v) / div, 1)
    return {
        "power_w": scaled("cur_power", 10),
        "voltage_v": scaled("cur_voltage", 10),
        "current_ma": props.get("cur_current"),
        "switch_on": props.get("switch_1"),
        "online": result.get("online"),
        "relay_status": props.get("relay_status", ""),
        "plug_name": result.get("name", DEVICE),
        "source": "tuya",
    }


def main():
    power = read_plug()
    payload = {"id": os.environ.get("CFSM_ID", ""), "power": power}
    if "--dry-run" in sys.argv or os.environ.get("CFSM_DRY_RUN"):
        print(json.dumps(payload, indent=2))
        return
    if not payload["id"]:
        raise SystemExit("CFSM_ID env required (or use --dry-run)")
    req = urllib.request.Request(
        f"{URL}/api/power/report",
        data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json",
                 "User-Agent": "cfsm-tuya-power-collector/1.0"})
    secret = os.environ.get("CFSM_SECRET", "")
    if secret:
        payload["secret"] = secret
        req.data = json.dumps(payload).encode()
    else:
        # Preferred on the Muse VM: collector secret stays in the Secure
        # Vault (custom.cfsmpower) and is applied as a Bearer surrogate.
        sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
        from dynamic_credentials import add_surrogate_to_request
        from urllib.parse import urlparse
        add_surrogate_to_request(req, "custom.cfsmpower",
                                 allowed_hosts=[urlparse(URL).hostname])
    with urllib.request.urlopen(req, timeout=30) as resp:
        print(resp.status, resp.read().decode()[:200])


if __name__ == "__main__":
    main()
