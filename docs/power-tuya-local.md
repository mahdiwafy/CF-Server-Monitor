# Tuya power: local LAN path

Cloud polling (end-user API) is rate-limited hard (code 1199) and can
return frozen values. The plug also speaks the Tuya LAN protocol
(TCP 6668, versions 3.3/3.4/3.5), which has no quota. The agent tries
local first and falls back to throttled cloud polling (3 min, backoff).

## Blocker: local_key

LAN reads are AES-encrypted with the per-device `local_key`, assigned
at pairing and only available from Tuya's cloud. It cannot be derived
on the LAN. The legitimate source is Wafy's own Tuya IoT Platform
project linked to his Smart Life account:

1. iot.tuya.com → Cloud → Create project (data center matching the
   Smart Life account region, Western America for this account).
2. Authorize API groups: IoT Core / Smart Home Basic / Device Status.
3. Devices → Link App Account → scan QR with Smart Life.
4. `python3 -m tinytuya wizard` with the project Access ID/Secret
   prints each device's id, local_key, and DP map.

Reverse-engineering the Smart Life app's private API is not used:
it risks the account (ToS, anti-abuse bans) and still goes through
the same cloud, so it does not fix quota/frozen values.

## Config (server only, never in repo)

`~/.cf-probe/tuya-local.json`, chmod 600:

```json
{"ip": "192.168.31.x", "device_id": "...", "local_key": "...",
 "version": 3.3,
 "dps": {"switch": "1", "current": "18", "power": "19", "voltage": "20"}}
```

DP ids above are the common plug mapping; confirm from the wizard DP
map. Power/voltage raw are /10 (W, V), current is mA, matching cloud.

tinytuya lives in `~/.cf-probe/pylib` on the home server
(`pip3 install --target ~/.cf-probe/pylib tinytuya`); the collector
adds that path only when the config exists. Source label in the UI
becomes `tuya-local`. Monitor-only: the collector never toggles.

## LAN presence check 2027-01-02

From the home server (192.168.31.45): UDP discovery 6666/6667 silent,
no host on 192.168.31.0/24 answered TCP 6668. Either the plug is on
another SSID/subnet, its Wi-Fi link is down (consistent with frozen
cloud values), or it is protocol 3.5 with discovery on UDP 7000.
Re-scan after the plug is confirmed online in Smart Life; give it a
DHCP reservation so the IP in the config stays valid.
