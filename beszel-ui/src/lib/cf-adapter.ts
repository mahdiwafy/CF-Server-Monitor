// CF-Server-Monitor adapter: presents the PocketBase-shaped API the Beszel
// frontend expects, backed by the fork's Workers API (/api/servers,
// /api/history/all, /api/container-history, /api/extras, /api/monitors,
// /api/alerts/*, /api/user-settings, /api/notification-channels,
// /api/api-tokens, /api/ws, /admin/api).
// Beszel frontend © henrygd, MIT (see LICENSE.beszel).
import { recordHistoryResponse } from "./history-source"

const MB = 1024 * 1024
const token = () => localStorage.getItem("jwt_token") || ""
async function req(path: string, opts: RequestInit = {}): Promise<any> {
  const res = await fetch(path, {
    ...opts,
    headers: { "Content-Type": "application/json", ...(token() ? { Authorization: `Bearer ${token()}` } : {}), ...(opts.headers || {}) },
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw Object.assign(new Error(data?.error || data?.message || res.statusText), { status: res.status, data })
  // History responses are labelled home|d1-fallback (header, plus a source
  // field on non-array JSON); record it so the UI can label aggregates.
  // A source flip drops other cached history so it re-checks promptly
  // instead of hiding the change until its TTL runs out.
  if (recordHistoryResponse(path, res.headers.get("X-History-Source"), data)) invalidateHistoryCaches()
  return data
}
const cache = new Map<string, { at: number; p: Promise<any> }>()
const HISTORY_CACHE_PREFIXES = ["hist:", "chist:", "mhist:"]
function invalidateHistoryCaches() {
  for (const key of [...cache.keys()])
    if (key === "extras" || HISTORY_CACHE_PREFIXES.some((prefix) => key.startsWith(prefix))) cache.delete(key)
}
function cached(key: string, ttl: number, fn: () => Promise<any>) {
  // Cap history TTL so a home<->fallback switch surfaces within seconds on
  // the next fetch; the source store itself persists across cache hits, so
  // the banner never flickers while cached data is shown.
  if (HISTORY_CACHE_PREFIXES.some((prefix) => key.startsWith(prefix))) ttl = Math.min(ttl, 15_000)
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < ttl) return hit.p
  const p = fn().catch((e) => { cache.delete(key); throw e })
  cache.set(key, { at: Date.now(), p })
  return p
}
const servers = () => cached("servers", 10_000, async () => (await req("/api/servers")).servers || [])
const extras = () => cached("extras", 60_000, async () => (await req("/api/extras")).servers || [])
const config = () => cached("config", 60_000, () => req("/api/config"))
const num = (v: any) => (Number.isFinite(+v) ? +v : 0)
const loadAvg = (s: any): [number, number, number] => {
  if (Array.isArray(s)) return [num(s[0]), num(s[1]), num(s[2])]
  const p = String(s || "").trim().split(/\s+/).map(Number)
  return [p[0] || 0, p[1] || 0, p[2] || 0]
}
const isUp = (s: any) => Date.now() - num(s.last_updated) < 5 * 60_000
const osEnum = (os: string) => (/windows/i.test(os) ? 1 : /darwin|mac/i.test(os) ? 2 : /freebsd/i.test(os) ? 3 : 0)
const adminApi = (body: any) => req("/admin/api", { method: "POST", body: JSON.stringify(body) })

function packageCount(ex: any): number | undefined {
  const pu = ex?.package_updates
  if (!pu) return undefined
  if (typeof pu.count === "number") return pu.count
  return Array.isArray(pu.packages) ? pu.packages.length : undefined
}

function toSystem(s: any, ex?: any) {
  const memPct = s.ram_total ? (num(s.ram_used) / num(s.ram_total)) * 100 : 0
  const diskPct = s.disk_total ? (num(s.disk_used) / num(s.disk_total)) * 100 : 0
  const temps = ex?.temperatures || []
  const pu = packageCount(ex)
  return {
    id: s.id, name: s.name, host: ex?.hostname || s.name, port: "45876",
    status: s.paused ? "paused" : isUp(s) ? "up" : "down",
    tags: [s.server_group, ...(String(s.tags || "").split(",").map((t: string) => t.trim()).filter(Boolean))]
      .filter((t) => t && t !== "Default"),
    updated: new Date(num(s.last_updated) || Date.now()).toISOString(),
    info: {
      h: ex?.hostname || s.name, k: s.kernel_version, cpu: num(s.cpu), t: num(s.cpu_cores),
      c: num(s.cpu_cores), m: s.cpu_info || "", la: loadAvg(s.load_avg), o: s.os,
      u: ex?.uptime_s ?? Math.max(0, (Date.now() - num(s.boot_time)) / 1000),
      mp: memPct, dp: diskPct, b: (num(s.net_in_speed) + num(s.net_out_speed)) / MB,
      bb: num(s.net_in_speed) + num(s.net_out_speed), v: String(s.agent_version || "").replace(/^v/, "") || "0.21.0",
      os: osEnum(s.os || ""), ls: Math.floor(num(s.last_updated) / 1000),
      pu: pu === undefined ? undefined : [pu],
      dt: (() => { const pref = temps.find((t: any) => /package|cpu/i.test(t.sensor) && !/aux/i.test(t.sensor))
        || temps.filter((t: any) => !/aux/i.test(t.sensor)).sort((a: any, b: any) => num(b.temp_c) - num(a.temp_c))[0]
        return pref ? num(pref.temp_c) : undefined })(),
      cn: ex?.containers ? [ex.containers.filter((c: any) => /^Up/.test(c.status || "")).length,
        ex.containers.filter((c: any) => /unhealthy|Exited \([1-9]/.test(`${c.health} ${c.status}`)).length] : undefined,
      pw: ex?.power?.power_w ?? undefined, pvolt: ex?.power?.voltage_v ?? undefined,
      ponline: ex?.power?.online ?? undefined, pswitch: ex?.power?.switch_on ?? undefined,
      sv: ex?.systemd_summary ? [num(ex.systemd_summary.running) + num(ex.systemd_summary.failed), num(ex.systemd_summary.failed)] : undefined,
    },
  }
}
async function systemRecords() {
  const [list, ex] = await Promise.all([servers(), extras().catch(() => [])])
  const byId = new Map(ex.map((e: any) => [e.id, e]))
  return list.filter((s: any) => s.is_hidden !== "1").map((s: any) => toSystem(s, byId.get(s.id)))
}
function toStats(h: any, ex?: any) {
  const memTotal = num(h.ram_total) * MB, memUsed = num(h.ram_used) * MB
  const cacheMb = ex?.mem_mb ? num(ex.mem_mb.Buffers) + num(ex.mem_mb.Cached) : 0
  return {
    cpu: num(h.cpu), la: loadAvg(h.load_avg),
    mem: [memTotal, memUsed, cacheMb * MB, 0], swap: [num(h.swap_total) * MB, num(h.swap_used) * MB],
    mp: h.ram_total ? (num(h.ram_used) / num(h.ram_total)) * 100 : 0,
    d: num(h.disk_total) / 1024, du: num(h.disk_used) / 1024,
    dp: h.disk_total ? (num(h.disk_used) / num(h.disk_total)) * 100 : 0,
    dio: [num(h.disk_read_bps ?? h.disk?.read_bps), num(h.disk_write_bps ?? h.disk?.write_bps)],
    dios: [0, 0, num(h.disk_util ?? h.disk?.util), num(h.disk_await_ms ?? h.disk?.await_ms), 0, 0],
    ns: num(h.net_out_speed) / MB, nr: num(h.net_in_speed) / MB,
    b: [num(h.net_out_speed), num(h.net_in_speed)],
    tcp: [num(h.tcp_conn), 0, num(h.tcp_conn) + num(h.udp_conn)],
    t: ex?.temperatures ? Object.fromEntries(ex.temperatures.map((t: any) => [t.sensor, num(t.temp_c)])) : undefined,
    cpus: ex?.cpu_cores_pct?.length ? ex.cpu_cores_pct.map((v: any) => Math.round(num(v))) : undefined,
    ni: ex?.interfaces_detail
      ? Object.fromEntries(ex.interfaces_detail.map((i: any) => [i.name, [num(i.tx_bps), num(i.rx_bps), num(i.tx_gb) * 1e9, num(i.rx_gb) * 1e9]]))
      : undefined,
    nie: ex?.interfaces_detail
      ? Object.fromEntries(ex.interfaces_detail.map((i: any) => [i.name, [num(i.tx_errors), num(i.rx_errors), num(i.tx_dropped), num(i.rx_dropped)]]))
      : undefined,
    g: parseGpu(h.gpu_info),
  }
}
function parseGpu(raw: any) {
  try {
    const list = Array.isArray(raw) ? raw : JSON.parse(raw || "[]")
    if (!Array.isArray(list) || !list.length) return undefined
    return Object.fromEntries(list.map((g: any, i: number) => [String(g.id ?? i), {
      n: g.name || `GPU ${i}`, u: num(g.info), mu: g.mem_used != null ? num(g.mem_used) : undefined,
      mt: g.mem_total != null ? num(g.mem_total) : undefined, p: g.power != null ? num(g.power) : undefined,
    }]))
  } catch { return undefined }
}
const parseFilter = (f?: string) => {
  const out: Record<string, string> = {}
  if (!f) return out
  for (const m of f.matchAll(/(\w+)\s*(=|!=|>)\s*'?([^'&|)]+)'?/g)) if (!(m[1] in out)) out[m[1]] = m[3].trim()
  return out
}
const parseFilterAll = (f: string | undefined, field: string) =>
  f ? [...f.matchAll(new RegExp(`${field}\\s*=\\s*'([^']+)'`, "g"))].map((m) => m[1]) : []
// Beszel chart "type" = aggregation interval; map to the history window (hours)
const TYPE_HOURS: Record<string, number> = {
  "1m": 1, "10m": 12, "20m": 24, "120m": 168, "480m": 720,
  "1440m": 2160, "2160m": 2160, "10080m": 8760, "8760m": 8760,
}
const TYPE_STEP_MS: Record<string, number> = {
  "1m": 60_000, "10m": 600_000, "20m": 1_200_000, "120m": 7_200_000, "480m": 28_800_000,
  "1440m": 86_400_000, "2160m": 86_400_000, "10080m": 604_800_000, "8760m": 604_800_000,
}
const hoursForType = (type?: string, created?: string) => {
  if (created) {
    const createdMs = /^\d+$/.test(created) ? num(created) : new Date(created.replace(" ", "T") + "Z").getTime()
    const since = Date.now() - createdMs
    if (Number.isFinite(since) && since > 0) return Math.min(24 * 365, Math.max(0.02, since / 3600_000 + 0.05))
  }
  return TYPE_HOURS[type || "1m"] || 1
}
const snapHours = (want: number) =>
  [0.167, 0.5, 1, 6, 12, 24, 48, 96, 168, 720, 2160, 8760].find((h) => h >= want) || 8760
// container-history / monitors-history only accept this whitelist (max 90d)
const snapWhitelistHours = (want: number) =>
  [1, 6, 12, 24, 168, 720, 2160].find((h) => h >= want) || 2160

async function containerStatsRecords(filter?: string) {
  const f = parseFilter(filter)
  if (!f.system) return []
  const hours = snapWhitelistHours(hoursForType(f.type, f.created))
  const data = await cached(`chist:${f.system}:${Math.round(hours * 10)}`, 30_000,
    () => req(`/api/container-history?server_id=${encodeURIComponent(f.system)}&hours=${hours}`))
  const points: any[] = (data.points || []).slice().sort((a: any, b: any) => num(a.ts) - num(b.ts))
  const stepMs = TYPE_STEP_MS[f.type || "1m"] || 60_000
  const createdMs = f.created ? (/^\d+$/.test(f.created) ? num(f.created) : new Date(f.created.replace(" ", "T") + "Z").getTime()) : 0
  // net_rx/net_tx are cumulative bytes; derive per-second rates from deltas
  const prev = new Map<string, any>()
  const buckets = new Map<number, Map<string, any>>()
  for (const p of points) {
    const ts = num(p.ts) < 1e12 ? num(p.ts) * 1000 : num(p.ts)
    const before = prev.get(p.name)
    prev.set(p.name, { ts, rx: num(p.net_rx), tx: num(p.net_tx) })
    if (createdMs && ts <= createdMs) continue
    const dt = before ? (ts - before.ts) / 1000 : 0
    const rxRate = before && dt > 0 && num(p.net_rx) >= before.rx ? (num(p.net_rx) - before.rx) / dt : 0
    const txRate = before && dt > 0 && num(p.net_tx) >= before.tx ? (num(p.net_tx) - before.tx) / dt : 0
    const bucketTs = Math.floor(ts / stepMs) * stepMs
    if (!buckets.has(bucketTs)) buckets.set(bucketTs, new Map())
    const byName = buckets.get(bucketTs)!
    const agg = byName.get(p.name) || { n: p.name, c: 0, m: 0, tx: 0, rx: 0, count: 0 }
    const up = p.status_up === undefined || p.status_up === true || p.status_up === 1 || p.status_up === "1"
    agg.c += up ? num(p.cpu_pct) : 0
    agg.m += up ? num(p.mem_mb) : 0
    agg.tx += txRate; agg.rx += rxRate; agg.count++
    byName.set(p.name, agg)
  }
  const rows = [...buckets.entries()].sort(([a], [b]) => a - b).map(([ts, byName]) => ({
    id: `${f.system}-c-${ts}`, system: f.system, created: new Date(ts).toISOString(),
    stats: [...byName.values()].map((a) => ({
      n: a.n, c: a.c / a.count, m: a.m / a.count,
      ns: a.tx / a.count / MB, nr: a.rx / a.count / MB,
      b: [a.tx / a.count, a.rx / a.count],
    })),
  }))
  // extras cadence is 5m but 1h charts step 1m: forward-fill short gaps so
  // container charts don't break between snapshots (real outages >10m stay gaps)
  const filled: any[] = []
  for (let i = 0; i < rows.length; i++) {
    filled.push(rows[i])
    const cur = new Date(rows[i].created).getTime()
    const next = rows[i + 1] ? new Date(rows[i + 1].created).getTime() : 0
    for (let t = cur + stepMs; next && t < next && next - cur <= Math.max(stepMs * 10, 600_000); t += stepMs)
      filled.push({ ...rows[i], id: `${rows[i].id}-f${t}`, created: new Date(t).toISOString() })
  }
  return filled
}

async function statsRecords(collection: string, filter?: string) {
  const f = parseFilter(filter)
  if (!f.system) return []
  if (collection === "container_stats") return containerStatsRecords(filter)
  if (collection === "pve_stats") return [] // no Proxmox guests in this backend
  const hours = snapHours(hoursForType(f.type, f.created))
  const [hist, ex] = await Promise.all([
    cached(`hist:${f.system}:${Math.round(hours * 10)}`, 30_000,
      () => req(`/api/history/all?id=${encodeURIComponent(f.system)}&hours=${hours}`)),
    extras().catch(() => []),
  ])
  const exOne = ex.find((e: any) => e.id === f.system)
  const rows = (Array.isArray(hist) ? hist : []).map((h: any, i: number) => ({
    id: `${f.system}-${h.timestamp}-${i}`, system: f.system,
    created: new Date(num(h.timestamp)).toISOString(), stats: toStats(h, exOne),
  }))
  const filtered = f.created ? rows.filter((r: any) => r.created > f.created!.replace(" ", "T")) : rows
  const stepMs = TYPE_STEP_MS[f.type || "1m"] || 60_000
  if (filtered.length < 2) return filtered
  const out: any[] = []
  const lerp = (a: any, b: any, k: number): any => {
    if (typeof a === "number" && typeof b === "number") return a + (b - a) * k
    if (Array.isArray(a) && Array.isArray(b)) return a.map((v, i) => lerp(v, b[i], k))
    if (a && b && typeof a === "object" && typeof b === "object")
      return Object.fromEntries(Object.keys(a).map((key) => [key, lerp(a[key], b[key], k)]))
    return k < 0.5 ? a : b
  }
  for (let i = 0; i < filtered.length; i++) {
    out.push(filtered[i])
    const cur = new Date(filtered[i].created).getTime()
    const next = filtered[i + 1] ? new Date(filtered[i + 1].created).getTime() : 0
    for (let t = cur + stepMs; next && t < next && next - cur <= stepMs * 10; t += stepMs) {
      out.push({ ...filtered[i], id: `${filtered[i].id}-i${t}`,
        created: new Date(t).toISOString(),
        stats: lerp(filtered[i].stats, filtered[i + 1].stats, (t - cur) / (next - cur)) })
    }
  }
  return out
}
const parseMem = (mem: string) => {
  const m = /([\d.]+)\s*(KiB|MiB|GiB|B)/.exec(mem || "")
  if (!m) return 0
  return num(m[1]) * ({ B: 1 / MB, KiB: 1 / 1024, MiB: 1, GiB: 1024 } as any)[m[2]]
}
async function containerRecords(filter?: string) {
  const f = parseFilter(filter)
  const ex = await extras().catch(() => [])
  return ex.filter((e: any) => !f.system || e.id === f.system).flatMap((e: any) =>
    (e.containers || []).map((c: any) => ({
      id: `${e.id}:${c.name}`, system: e.id, name: c.name, image: c.image || "", ports: c.ports || "",
      stack: c.stack || "", cpu: num(c.cpu_pct),
      memory: c.mem_mb != null ? num(c.mem_mb) : parseMem(c.mem),
      memLimit: c.mem_limit_mb != null ? num(c.mem_limit_mb) : undefined,
      net: (num(c.net_rx) + num(c.net_tx)) / MB,
      health: /unhealthy/i.test(c.health || "") ? 2 : /healthy/i.test(c.health || c.status || "") ? 1 : 0,
      status: c.status || "", state: c.state || "", startedAt: c.started_at || "",
      pids: c.pids, blockRead: c.block_read, blockWrite: c.block_write,
      updated: Math.floor(num(e.containers_sampled_at || e.updated_at) / 1000),
    })))
}
async function smartRecords(filter?: string) {
  const f = parseFilter(filter)
  const ex = await extras().catch(() => [])
  return ex.filter((e: any) => !f.system || e.id === f.system).flatMap((e: any) =>
    (e.smart || []).map((d: any) => ({
      id: `${e.id}:${d.device}`, system: e.id, name: d.device, model: d.model || "",
      state: d.healthy === false ? "FAILED" : "PASSED",
      capacity: num(d.capacity_gb) * 1e9, temp: num(d.temp_c),
      firmware: d.firmware || "", serial: d.serial || "", type: d.type || "",
      hours: num(d.power_on_hours), cycles: num(d.power_cycles),
      attributes: (d.attributes || []).map((a: any) => ({
        id: a.id, n: a.name, v: a.value, w: a.worst, t: a.thresh, rv: a.raw,
        wf: a.when_failed || "",
      })),
      history: d.history || e.smart_history?.[d.device] || [], wear: num(d.wear_pct),
      daily: e.smart_daily?.[d.device] || [],
      reallocated: d.reallocated, pending: d.pending, uncorrectable: d.uncorrectable,
      crcErrors: d.crc_errors, tbwBytes: d.tbw_bytes, tbrBytes: d.tbr_bytes,
      interface: d.interface || "", formFactor: d.form_factor || "",
      rotationRate: d.rotation_rate, nvme: d.nvme || null,
      updated: new Date(num(e.updated_at) || Date.now()).toISOString(),
    })))
}
async function systemdRecords(filter?: string) {
  const f = parseFilter(filter)
  const ex = await extras().catch(() => [])
  return ex.filter((e: any) => !f.system || e.id === f.system).flatMap((e: any) =>
    (e.systemd_services || []).map((s: any) => ({
      id: `${e.id}:${s.name}`, system: e.id, name: s.name,
      state: s.state === "active" ? 0 : s.state === "failed" ? 3 : 1,
      sub: s.sub === "running" ? 0 : 1, cpu: num(s.cpu_pct), cpuPeak: num(s.cpu_pct),
      memory: num(s.mem_mb) * MB, memPeak: num(s.mem_peak_mb) * MB,
      updated: Math.floor(num(e.updated_at) / 1000),
    })))
}
const rawMonitors = () => cached("monitors", 15_000, async () => {
  const data = await req("/api/monitors")
  return data.monitors || data.items || (Array.isArray(data) ? data : [])
})
async function monitorRecords(filter?: string) {
  const f = parseFilter(filter)
  const [list, sys] = await Promise.all([rawMonitors().catch(() => []), systemRecords().catch(() => [])])
  return list.map((m: any) => {
    const latencyUs = num(m.latency ?? m.latency_ms) * 1000 // Beszel res fields are microseconds
    const loss = m.uptime_30d != null ? Math.max(0, 100 - num(m.uptime_30d)) : num(m.loss)
    return {
      id: String(m.id), system: m.server_id || sys[0]?.id || "", name: m.name || "",
      target: m.url || m.target || m.host || "",
      protocol: m.type === "push" ? "http" : (m.type || "http"),
      port: num(m.config?.port), server: "", skipTlsVerify: false, ipVersion: 0,
      statusCodes: m.config?.expected_status || "",
      // Uptime-Kuma extras ride along for the table/dialog.
      type: m.type || "http", tags: m.tags || "", group_name: m.group_name || "",
      retries: num(m.retries), timeout_s: num(m.timeout_s) || 15,
      uptime_24h: m.uptime_24h, uptime_7d: m.uptime_7d, uptime_90d: m.uptime_90d,
      cert_expiry: m.cert_expiry, config: m.config || {}, daily: m.daily || [],
      res: m.status === "down" ? 0 : latencyUs, resMin1h: latencyUs, resMax1h: latencyUs, resAvg1h: latencyUs,
      loss, loss1h: loss, interval: num(m.interval_s || (m.interval_min ? m.interval_min * 60 : 300)),
      enabled: m.enabled !== false && m.enabled !== 0,
      updated: new Date(num(m.last_checked) || num(m.updated_at) || Date.now()).toISOString(),
    }
  }).filter((m: any) => !f.system || m.system === f.system)
}
async function monitorStatsRecords(filter?: string) {
  const f = parseFilter(filter)
  const ids = parseFilterAll(filter, "monitor")
  if (!ids.length) return []
  const hours = snapWhitelistHours(hoursForType(f.type, f.created))
  const stepMs = TYPE_STEP_MS[f.type || "1m"] || 60_000
  const createdMs = f.created ? num(f.created) : 0
  const perMonitor = await Promise.all(ids.map(async (id) => {
    const data = await cached(`mhist:${id}:${Math.round(hours * 10)}`, 30_000,
      () => req(`/api/monitors/history?id=${encodeURIComponent(id)}&hours=${hours}`)).catch(() => ({ points: [] }))
    return { id, points: data.points || [] }
  }))
  const out: any[] = []
  for (const { id, points } of perMonitor) {
    const buckets = new Map<number, any>()
    for (const p of points) {
      const ts = num(p.ts) < 1e12 ? num(p.ts) * 1000 : num(p.ts)
      if (createdMs && ts <= createdMs) continue
      const bucketTs = Math.floor(ts / stepMs) * stepMs
      const agg = buckets.get(bucketTs) || { total: 0, ok: 0, sum: 0, min: Infinity, max: 0 }
      const ok = p.ok === true || p.ok === 1 || p.ok === "1"
      agg.total++
      if (ok) {
        const us = num(p.latency_ms) * 1000
        agg.ok++; agg.sum += us; agg.min = Math.min(agg.min, us); agg.max = Math.max(agg.max, us)
      }
      buckets.set(bucketTs, agg)
    }
    for (const [ts, agg] of buckets) out.push({
      id: `${id}-${ts}`, monitor: id, type: f.type || "1m", created: ts,
      res_min: agg.ok ? agg.min : 0, res_max: agg.ok ? agg.max : 0,
      total_count: agg.total, success_count: agg.ok, res_sum: agg.sum,
    })
  }
  return out.sort((a, b) => a.created - b.created)
}

// ---- alerts: Beszel name/value/min <-> backend metric/threshold/duration_min
const ALERT_TO_METRIC: Record<string, string> = {
  CPU: "cpu", Memory: "ram", Disk: "disk", Bandwidth: "network_total",
  Status: "offline", ContainerHealth: "container", SystemdFailed: "systemd",
}
const METRIC_TO_ALERT: Record<string, string> = {
  cpu: "CPU", ram: "Memory", disk: "Disk", network_total: "Bandwidth",
  network_in: "Bandwidth", network_out: "Bandwidth", offline: "Status",
  container: "ContainerHealth", systemd: "SystemdFailed", smart: "Smart",
}
function alertRulePayload(systemId: string, name: string, value: number, min: number) {
  const metric = ALERT_TO_METRIC[name]
  if (!metric) throw new Error(`Alert "${name}" is not supported by this backend`)
  // Bandwidth: Beszel value is MB/s, backend threshold is Mbps
  // Status: Beszel min is minutes down, backend offline threshold is minutes without a report
  // ContainerHealth/SystemdFailed: no threshold in Beszel, fire at >= 1
  const threshold = name === "Bandwidth" ? num(value) * 8
    : name === "Status" ? Math.max(1, num(min) || 1)
    : metric === "container" || metric === "systemd" ? 1 : num(value)
  const duration = name === "Status" || name === "SystemdFailed" ? 0 : num(min)
  return { server_id: systemId, name, metric, operator: ">=", threshold, duration_min: duration, enabled: true }
}
const rawAlertRules = () => req("/api/alerts/rules").then((d) => d.rules || (Array.isArray(d) ? d : []))
async function alertRecords() {
  const list = await rawAlertRules().catch(() => [])
  return list.map((r: any) => {
    const name = METRIC_TO_ALERT[r.metric] || r.name || r.metric || ""
    return {
      id: String(r.id), system: r.server_id || "", name,
      triggered: r.state === "firing" || !!r.triggered,
      value: name === "Bandwidth" ? num(r.threshold) / 8 : name === "Status" || name === "ContainerHealth" || name === "SystemdFailed" ? 0 : num(r.threshold),
      min: name === "Status" ? num(r.threshold) : num(r.duration_min),
      updated: new Date(num(r.updated_at) || Date.now()).toISOString(),
    }
  })
}
async function upsertAlert(name: string, value: number, min: number, systemIds: string[]) {
  const existing = await rawAlertRules()
  for (const systemId of systemIds) {
    const payload = alertRulePayload(systemId, name, value, min)
    const found = existing.find((r: any) => r.server_id === systemId && r.metric === payload.metric)
    if (found) await req(`/api/alerts/rules/${encodeURIComponent(found.id)}`, { method: "PUT", body: JSON.stringify(payload) })
    else await req("/api/alerts/rules", { method: "POST", body: JSON.stringify(payload) })
  }
  return { success: true }
}
async function deleteAlerts(name: string, systemIds: string[]) {
  const metric = ALERT_TO_METRIC[name]
  if (!metric) throw new Error(`Alert "${name}" is not supported by this backend`)
  const existing = await rawAlertRules()
  for (const r of existing.filter((r: any) => systemIds.includes(r.server_id) && r.metric === metric))
    await req(`/api/alerts/rules/${encodeURIComponent(r.id)}`, { method: "DELETE" })
  return { success: true }
}

// ---- user settings: /api/user-settings, localStorage fallback when public/401
const settingsKey = "cfsm-beszel-settings"
const loadLocalSettings = () => { try { return JSON.parse(localStorage.getItem(settingsKey) || "{}") } catch { return {} } }
async function fetchUserSettings(): Promise<any> {
  try {
    const d = await req("/api/user-settings")
    const settings = d.settings || {}
    localStorage.setItem(settingsKey, JSON.stringify(settings))
    return settings
  } catch (e: any) {
    if (e.status === 401 || e.status === 403 || e.status === 404) return loadLocalSettings()
    throw e
  }
}
async function saveUserSettingsRemote(settings: any) {
  localStorage.setItem(settingsKey, JSON.stringify(settings))
  try {
    const d = await req("/api/user-settings", { method: "PUT", body: JSON.stringify({ settings }) })
    return d.settings || settings
  } catch (e: any) {
    if (e.status === 401 || e.status === 403 || e.status === 404) return settings // public mode: local only
    throw e
  }
}
// Beszel notification webhooks (http/https URLs) become real notification
// channels so alerts actually deliver; shoutrrr-style URLs and email
// recipients have no backend equivalent and stay in user settings only.
const hash8 = (s: string) => { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0; return h.toString(16) }
async function syncWebhookChannels(webhooks: string[]) {
  const urls = (webhooks || []).filter((u) => /^https?:\/\//.test(u || ""))
  const d = await req("/api/notification-channels")
  const channels = d.channels || []
  const desired = new Map(urls.map((u) => [`beszel-ui-webhook-${hash8(u)}`, u]))
  for (const [name, url] of desired)
    if (!channels.some((c: any) => c.name === name))
      await req("/api/notification-channels", { method: "POST", body: JSON.stringify({ name, type: "webhook", config: { url }, enabled: true }) })
  for (const c of channels)
    if (String(c.name).startsWith("beszel-ui-webhook-") && !desired.has(c.name))
      await req(`/api/notification-channels/${encodeURIComponent(c.id)}`, { method: "DELETE" })
}
async function testNotification(url?: string) {
  if (url && /^https?:\/\//.test(url)) {
    await syncWebhookChannels([url])
    const d = await req("/api/notification-channels")
    const ch = (d.channels || []).find((c: any) => c.name === `beszel-ui-webhook-${hash8(url)}`)
    if (!ch) return { err: "webhook channel could not be created" }
    const res = await req(`/api/notification-channels/${encodeURIComponent(ch.id)}/test`, { method: "POST", body: "{}" })
      .catch((e: any) => ({ ok: false, error: e.data?.error || e.message }))
    return { err: res.ok || res.sent ? false : (res.error || "test notification failed") }
  }
  if (url) return { err: "Only http(s) webhook URLs are supported by this backend; configure other channels in the admin panel" }
  const res = await req("/api/alerts/test", { method: "POST", body: "{}" })
    .catch((e: any) => ({ ok: false, error: e.data?.error || e.message }))
  return { err: res.ok || res.sent ? false : (res.error || "test notification failed") }
}

// ---- quiet hours: stored in user settings; one-time windows also snooze
// matching alert rules so they actually suppress notifications
async function quietHoursList(): Promise<any[]> {
  const settings = await fetchUserSettings()
  const sys = await systemRecords().catch(() => [])
  const nameOf = new Map(sys.map((s: any) => [s.id, s.name]))
  return (settings.quietHours || []).map((q: any) => ({
    ...q, expand: q.system ? { system: { name: nameOf.get(q.system) || q.system } } : undefined,
  }))
}
async function saveQuietHours(list: any[]) {
  const settings = await fetchUserSettings()
  await saveUserSettingsRemote({ ...settings, quietHours: list.map(({ expand, ...q }: any) => q) })
}
async function snoozeForQuietHours(q: any, clear = false) {
  if (q.type !== "one-time") return
  const end = new Date(q.end || q.start).getTime()
  const minutes = clear ? 0 : Math.min(10080, Math.max(0, Math.round((end - Date.now()) / 60000)))
  if (!clear && !minutes) return
  const rules = await rawAlertRules().catch(() => [])
  for (const r of rules.filter((r: any) => !q.system || r.server_id === q.system))
    await req(`/api/alerts/rules/${encodeURIComponent(r.id)}/snooze`, { method: "POST", body: JSON.stringify({ minutes }) }).catch(() => {})
}

// ---- API tokens / fingerprints / universal token
const rawTokens = () => req("/api/api-tokens").then((d) => d.tokens || [])
async function fingerprintRecords() {
  const tokens = await rawTokens().catch(() => [])
  return tokens.filter((t: any) => !t.revoked).map((t: any) => ({
    id: String(t.id), system: "", user: "cf",
    token: t.prefix ? `${t.prefix}…` : "", fingerprint: t.prefix || "",
    expand: { system: { name: t.name || "API token" } },
  }))
}
const UNIVERSAL_NAME = "universal-token"
async function universalToken(body: any) {
  const enable = body?.enable ?? -1
  const permanent = body?.permanent ?? -1
  const tokens = await rawTokens().catch(() => [])
  const existing = tokens.find((t: any) => t.name === UNIVERSAL_NAME && !t.revoked)
  if (enable === 0) {
    if (existing) await req(`/api/api-tokens/${encodeURIComponent(existing.id)}`, { method: "DELETE" })
    localStorage.removeItem("cf_universal_token")
    return { token: "", active: false, permanent: false }
  }
  if (enable === 1 && !existing) {
    const created = await req("/api/api-tokens", {
      method: "POST",
      body: JSON.stringify({ name: UNIVERSAL_NAME, expires_days: permanent === 1 ? 0 : 1 }),
    })
    if (created.token) localStorage.setItem("cf_universal_token", created.token)
    localStorage.setItem("cf_universal_permanent", permanent === 1 ? "1" : "0")
    return { token: created.token || "", active: true, permanent: permanent === 1 }
  }
  if (enable === 1 && existing && permanent !== -1)
    localStorage.setItem("cf_universal_permanent", permanent === 1 ? "1" : "0")
  return {
    token: existing ? (localStorage.getItem("cf_universal_token") || `${existing.prefix || ""}…`) : "",
    active: !!existing,
    permanent: localStorage.getItem("cf_universal_permanent") === "1",
  }
}

// ---- realtime: WebSocket /api/ws?subscribe=all, 30s polling only as fallback
type Listener = (e: { action: string; record: any }) => void
const pollers = new Map<string, ReturnType<typeof setInterval>>()
function subscribePoll(key: string, ms: number, fn: () => Promise<void>) {
  if (!pollers.has(key)) pollers.set(key, setInterval(() => fn().catch(() => {}), ms))
  return () => { const t = pollers.get(key); if (t) clearInterval(t); pollers.delete(key) }
}
// Generic diff-polling subscription for collections without a WS feed
function subscribeDiff(key: string, ms: number, fetchAll: () => Promise<any[]>, cb: Listener) {
  let prev = new Map<string, string>()
  let first = true
  const tick = async () => {
    const records = await fetchAll()
    const seen = new Set<string>()
    for (const r of records) {
      seen.add(r.id)
      const sig = JSON.stringify(r)
      if (prev.get(r.id) !== sig) {
        const isNew = !prev.has(r.id)
        prev.set(r.id, sig)
        if (!first) cb({ action: isNew ? "create" : "update", record: r })
      }
    }
    for (const id of [...prev.keys()]) if (!seen.has(id)) {
      prev.delete(id)
      if (!first) cb({ action: "delete", record: { id } })
    }
    first = false
  }
  tick().catch(() => {})
  return subscribePoll(key, ms, tick)
}

interface WsHandler { (update: { serverId: string; samples: any[] }): void }
const wsHandlers = new Set<WsHandler>()
let ws: WebSocket | null = null
let wsConnected = false
let wsBackoff = 1000
let wsReconnectTimer: ReturnType<typeof setTimeout> | null = null
let wsFallbackStop: (() => void) | null = null
const rawServerById = new Map<string, any>()
const extrasById = new Map<string, any>()

async function primeRealtimeBase() {
  const [list, ex] = await Promise.all([servers().catch(() => []), extras().catch(() => [])])
  for (const s of list) {
    const cur = rawServerById.get(s.id)
    if (!cur || num(s.last_updated) >= num(cur.last_updated)) rawServerById.set(s.id, { ...cur, ...s })
  }
  for (const e of ex) extrasById.set(e.id, e)
}
function startFallbackPolling() {
  if (wsFallbackStop) return
  // WS is down: refresh the base records every 30s and emit diffs via handlers
  const tick = async () => {
    cache.delete("servers"); cache.delete("extras")
    const before = new Map([...rawServerById].map(([id, s]) => [id, JSON.stringify(toSystem(s, extrasById.get(id)))]))
    await primeRealtimeBase()
    for (const [id, s] of rawServerById) {
      const record = toSystem(s, extrasById.get(id))
      if (before.get(id) !== JSON.stringify(record))
        for (const h of wsHandlers) h({ serverId: id, samples: [{ ts: Date.now(), payload: s, __record: record }] })
    }
  }
  wsFallbackStop = subscribePoll("ws-fallback", 30_000, tick)
}
function stopFallbackPolling() { wsFallbackStop?.(); wsFallbackStop = null }
function connectWs() {
  if (ws || !wsHandlers.size) return
  const proto = location.protocol === "https:" ? "wss:" : "ws:"
  const t = token()
  const url = `${proto}//${location.host}/api/ws?subscribe=all${t ? `&token=${encodeURIComponent(t)}` : ""}`
  try { ws = new WebSocket(url) } catch { scheduleReconnect(); return }
  ws.onopen = () => {
    wsConnected = true; wsBackoff = 1000; stopFallbackPolling()
    primeRealtimeBase().then(() => {
      try { ws?.send(JSON.stringify({ type: "subscribe", scope: "all", serverIds: [...rawServerById.keys()] })) } catch { /* socket closing */ }
    }).catch(() => {})
  }
  ws.onmessage = (ev) => {
    let msg: any
    try { msg = JSON.parse(ev.data) } catch { return }
    if (msg.type === "ping") { ws?.send(JSON.stringify({ type: "pong" })); return }
    if (msg.type === "hello" || msg.type === "subscribed") { wsConnected = true; stopFallbackPolling(); return }
    if (msg.type !== "batchUpdate" || !Array.isArray(msg.updates)) return
    for (const update of msg.updates) {
      if (!update?.serverId || !Array.isArray(update.samples) || !update.samples.length) continue
      const last = update.samples[update.samples.length - 1]
      const payload = last.payload || last.data || last.metrics || {}
      const base = rawServerById.get(update.serverId) || { id: update.serverId }
      rawServerById.set(update.serverId, { ...base, ...payload, id: update.serverId, last_updated: payload.last_updated || last.ts || msg.ts || Date.now() })
      for (const h of wsHandlers) h(update)
    }
  }
  const onDown = () => {
    ws = null; wsConnected = false
    if (wsHandlers.size) { startFallbackPolling(); scheduleReconnect() }
  }
  ws.onclose = onDown
  ws.onerror = () => { try { ws?.close() } catch { onDown() } }
}
function scheduleReconnect() {
  if (wsReconnectTimer || !wsHandlers.size) return
  wsReconnectTimer = setTimeout(() => {
    wsReconnectTimer = null
    wsBackoff = Math.min(30_000, wsBackoff * 2)
    connectWs()
  }, wsBackoff)
}
let extrasRefreshStop: (() => void) | null = null
function addWsHandler(handler: WsHandler) {
  wsHandlers.add(handler)
  primeRealtimeBase().catch(() => {})
  if (!extrasRefreshStop) extrasRefreshStop = subscribePoll("extras-refresh", 60_000, async () => {
    cache.delete("extras")
    const before = new Map([...rawServerById].map(([id, s]) => [id, JSON.stringify(toSystem(s, extrasById.get(id)))]))
    for (const e of await extras()) extrasById.set(e.id, e)
    // emit diffs so extras-only values (power chip, containers) refresh even
    // when no WebSocket sample arrives (e.g. server down, plug alive)
    for (const [id, s] of rawServerById) {
      const record = toSystem(s, extrasById.get(id))
      if (before.get(id) !== JSON.stringify(record))
        for (const h of wsHandlers) h({ serverId: id, samples: [{ ts: Date.now(), payload: s, __record: record }] })
    }
  })
  connectWs()
  // if the socket never opens, polling fallback kicks in via onclose/onerror;
  // also arm it after a grace period for half-open connections
  const grace = setTimeout(() => { if (!wsConnected && wsHandlers.size) startFallbackPolling() }, 10_000)
  return () => {
    clearTimeout(grace)
    wsHandlers.delete(handler)
    if (!wsHandlers.size) {
      stopFallbackPolling()
      extrasRefreshStop?.(); extrasRefreshStop = null
      if (wsReconnectTimer) { clearTimeout(wsReconnectTimer); wsReconnectTimer = null }
      try { ws?.close() } catch { /* already closed */ }
      ws = null; wsConnected = false; wsBackoff = 1000
    }
  }
}
function recordFromUpdate(update: { serverId: string; samples: any[] }) {
  const last = update.samples[update.samples.length - 1]
  if (last?.__record) return last.__record
  const raw = rawServerById.get(update.serverId)
  if (!raw?.name) return null // unknown system: caller refetches the list
  return toSystem(raw, extrasById.get(update.serverId))
}

// ---- extras commands (container/systemd logs, info, start/stop/restart)
async function extrasCommand(serverId: string, kind: string, target: string, action: string): Promise<any> {
  if (!serverId || !target) throw new Error("Missing system or target for agent command")
  const created = await req("/api/extras/command", {
    method: "POST", body: JSON.stringify({ server_id: serverId, kind, target, action }),
  })
  const id = created.id || created.command_id
  if (!id) throw new Error(created.error || "Agent command was not accepted")
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1500))
    const res = await req(`/api/extras/command?id=${encodeURIComponent(id)}`)
    const status = String(res.status || "").toLowerCase()
    if (["done", "completed", "complete", "success", "ok", "finished"].includes(status)) return res.result ?? res
    if (["error", "failed", "failure", "timeout", "rejected", "expired"].includes(status))
      throw new Error(typeof res.result === "string" ? res.result : res.result?.error || res.error || `Agent command ${status}`)
  }
  throw new Error("Agent did not respond within 60s (offline or extras agent not running)")
}
const resultText = (result: any): string => {
  if (typeof result === "string") return result
  if (!result || typeof result !== "object") return ""
  return result.logs || result.output || result.info || result.text || JSON.stringify(result, null, 2)
}

async function rawServerForEdit(id: string) {
  // admin list carries the full row; /api/servers is the fallback. The edit
  // action overwrites omitted fields, so always merge over the current row.
  const fromAdmin = await adminApi({ action: "list" }).catch(() => null)
  const list = fromAdmin?.servers || fromAdmin?.data?.servers || []
  return list.find((s: any) => s.id === id) || (await servers()).find((s: any) => s.id === id) || { id }
}
async function editSystem(id: string, data: any) {
  const cur = await rawServerForEdit(id)
  const tags: string[] = Array.isArray(data.tags) ? data.tags : String(cur.tags || "").split(",").filter(Boolean)
  const group = cur.server_group || "Default"
  const res = await adminApi({
    action: "edit", id,
    name: data.name ?? cur.name ?? "",
    server_group: group,
    region: cur.region || "",
    tags: tags.filter((t) => t !== group).join(","),
    note: cur.note || "", price: cur.price, billing_cycle: cur.billing_cycle,
    auto_renewal: cur.auto_renewal, currency: cur.currency, expire_date: cur.expire_date,
    traffic_limit: cur.traffic_limit, traffic_calc_type: cur.traffic_calc_type,
    interface: cur.interface, reset_day: cur.reset_day,
    collect_interval: cur.collect_interval, report_interval: cur.report_interval,
    wss_report_interval: cur.wss_report_interval, connection_mode: cur.connection_mode,
    ping_mode: cur.ping_mode, auto_update: cur.auto_update,
    custom_ct: cur.custom_ct, custom_cu: cur.custom_cu, custom_cm: cur.custom_cm, custom_bd: cur.custom_bd,
    node_1: cur.node_1, node_2: cur.node_2, node_3: cur.node_3, node_4: cur.node_4,
    rx_correction: cur.rx_correction, tx_correction: cur.tx_correction,
    offline_notify_disabled: cur.offline_notify_disabled, is_hidden: cur.is_hidden,
    traffic_alert_percent: cur.traffic_alert_percent,
  })
  if (res.success === false) throw new Error(res.message || "Failed to update system")
  cache.delete("servers")
  return res
}
function monitorPayload(data: any, existing?: any) {
  const target = String(data.target ?? existing?.url ?? "").trim()
  const protocol = String(data.protocol || existing?.type || "http").toLowerCase()
  if (protocol === "icmp")
    throw new Error("ICMP ping tidak bisa jalan di Cloudflare Worker — pakai TCP, DNS, HTTP, atau Push")
  if (!["http", "tcp", "dns", "push"].includes(protocol))
    throw new Error(`Tipe monitor tidak didukung: ${protocol}`)
  if (protocol === "http" && !/^https?:\/\//.test(target))
    throw new Error(`Monitor HTTP butuh URL http(s) (dapat "${target}")`)
  if (data.skipTlsVerify)
    throw new Error("Abaikan TLS error tidak didukung Worker (sertifikat selalu diverifikasi)")
  const config = { ...(existing?.config || {}), ...(data.config || {}) }
  if (protocol === "tcp" && data.port) config.port = num(data.port)
  if (protocol === "http" && data.statusCodes !== undefined) config.expected_status = data.statusCodes
  return {
    name: String(data.name ?? existing?.name ?? target).slice(0, 80) || target,
    url: target, type: protocol, config,
    keyword: data.keyword ?? existing?.keyword ?? "",
    tags: data.tags ?? existing?.tags ?? "",
    group_name: data.group_name ?? existing?.group_name ?? "",
    retries: data.retries ?? existing?.retries ?? 0,
    timeout_s: data.timeout_s ?? existing?.timeout_s ?? 15,
    interval_min: Math.max(1, Math.round(num(data.interval ?? (existing?.interval_min ? existing.interval_min * 60 : 300)) / 60)),
    enabled: data.enabled !== undefined ? !!data.enabled : existing ? existing.enabled !== 0 : true,
  }
}

class Collection {
  constructor(private name: string) {}
  async getFullList(opts: any = {}): Promise<any[]> {
    switch (this.name) {
      case "systems": return systemRecords()
      case "system_stats": case "container_stats": case "pve_stats": return statsRecords(this.name, opts.filter)
      case "containers": return containerRecords(opts.filter)
      case "smart_devices": return smartRecords(opts.filter)
      case "systemd_services": return systemdRecords(opts.filter)
      case "network_monitors": return monitorRecords(opts.filter)
      case "network_monitor_stats": return monitorStatsRecords(opts.filter)
      case "alerts": return alertRecords()
      case "alerts_history": {
        const d = await req("/api/alerts/events?limit=100").catch(() => ({}))
        const rules = await alertRecords().catch(() => [])
        const nameOf = new Map(rules.map((r: any) => [r.id, r.name]))
        return (d.events || []).map((e: any) => ({
          id: String(e.id), alert: String(e.rule_id || ""), user: "cf", system: e.server_id || "",
          name: nameOf.get(String(e.rule_id)) || METRIC_TO_ALERT[e.metric] || e.metric || "", val: num(e.value),
          created: new Date(num(e.started_at) || num(e.created_at) || Date.now()).toISOString(),
          resolved: e.resolved_at ? new Date(num(e.resolved_at)).toISOString() : null,
        }))
      }
      case "user_settings": return [{ id: "cf-settings", settings: await fetchUserSettings() }]
      case "quiet_hours": return quietHoursList()
      case "users": {
        const d = await req("/api/users").catch(() => ({}))
        return (d.users || []).map((u: any) => ({
          id: String(u.id), email: u.username || u.email || "", username: u.username || "",
          role: u.role || "viewer", enabled: u.enabled !== false,
        }))
      }
      case "fingerprints": return fingerprintRecords()
      case "zfs_pools": {
        const ex = await extras().catch(() => [])
        const f = parseFilter(opts.filter)
        return ex.filter((e: any) => !f.system || e.id === f.system).flatMap((e: any) =>
          (e.zfs_pools || []).map((p: any) => ({
            id: `${e.id}:${p.name}`, system: e.id, name: p.name, health: p.health || "ONLINE",
            size: num(p.size_gb), alloc: num(p.alloc_gb), free: num(p.free_gb),
            scrub: null, vdevs: null, datasets: null,
            details_updated: new Date().toISOString(), updated: new Date().toISOString(),
          })))
      }
      default: return []
    }
  }
  async getList(page = 1, perPage = 30, opts: any = {}) {
    const items = await this.getFullList(opts)
    page = Math.max(1, page)
    return { page, perPage, totalItems: items.length, totalPages: Math.ceil(items.length / perPage) || 1, items: items.slice((page - 1) * perPage, page * perPage) }
  }
  async getOne(id: string) {
    if (this.name === "system_details") {
      const [list, ex] = await Promise.all([servers(), extras().catch(() => [])])
      const s = list.find((x: any) => x.id === id) || {}
      const e = ex.find((x: any) => x.id === id) || {}
      return {
        id, hostname: e.hostname || s.name || "", kernel: s.kernel_version || "",
        cores: num(s.cpu_cores), threads: num(s.cpu_cores), sockets: 1, cpu: s.cpu_info || "",
        os: osEnum(s.os || ""), os_name: s.os || "", arch: s.arch || "",
        memory: num(s.ram_total) * MB, podman: false,
      }
    }
    const items = await this.getFullList()
    const found = items.find((i: any) => i.id === id)
    if (!found) throw Object.assign(new Error("not found"), { status: 404 })
    return found
  }
  async getFirstListItem(filter?: string) {
    if (this.name === "fingerprints") {
      // per-system agent tokens are server-side secrets and never exposed;
      // the edit dialog only displays this value
      return { id: "cf-fingerprint", token: "", system: parseFilter(filter).system || "" }
    }
    const items = await this.getFullList({ filter })
    if (!items.length) throw Object.assign(new Error("not found"), { status: 404 })
    return items[0]
  }
  async create(data: any) {
    switch (this.name) {
      case "user_settings": {
        const settings = data.settings || (await fetchUserSettings().catch(() => ({})))
        return { id: "cf-settings", settings: await saveUserSettingsRemote(settings) }
      }
      case "quiet_hours": {
        const record = { id: `qh-${Date.now()}`, ...data }
        const list = await quietHoursList()
        await saveQuietHours([...list, record])
        await snoozeForQuietHours(record).catch(() => {})
        return record
      }
      case "systems": {
        const tags: string[] = Array.isArray(data.tags) ? data.tags : []
        const res = await adminApi({ action: "add", name: data.name || "New Server", server_group: tags[0] || "Default" })
        if (res.success === false || !res.id) throw new Error(res.message || "Failed to add system")
        cache.delete("servers")
        if (tags.length > 1) await editSystem(res.id, { name: data.name, tags }).catch(() => {})
        return {
          id: res.id, name: data.name || "New Server", host: data.host || "", port: data.port || "45876",
          status: "pending", tags, updated: new Date().toISOString(),
          info: { h: data.name || "", cpu: 0, c: 0, m: "", u: 0, mp: 0, dp: 0, b: 0, v: "0.21.0" },
        }
      }
      case "fingerprints":
        // Beszel agent token from the Add System dialog; this backend
        // registers agents by server id + secret, so nothing to persist
        return { id: `cf-fp-${data.system || Date.now()}`, system: data.system || "", token: data.token || "", fingerprint: "" }
      case "network_monitors": {
        const payload = monitorPayload(data)
        const res = await req("/api/monitors", { method: "POST", body: JSON.stringify(payload) })
        cache.delete("monitors")
        const records = await monitorRecords()
        return records.find((m: any) => m.id === String(res.id)) || { id: String(res.id || ""), ...data, ...payload, target: payload.url }
      }
      case "alerts": {
        if (data.metric) {
          const res = await req("/api/alerts/rules", { method: "POST", body: JSON.stringify(data) })
          return { id: String(res.rule?.id || ""), ...data }
        }
        await upsertAlert(data.name, data.value, data.min, [data.system])
        const records = await alertRecords()
        return records.find((r: any) => r.system === data.system && r.name === data.name) || { ...data }
      }
      case "users": {
        const res = await req("/api/users", {
          method: "POST",
          body: JSON.stringify({ username: data.username || data.email, password: data.password, role: data.role || "viewer", enabled: data.enabled !== false }),
        })
        return { id: String(res.user?.id || ""), email: data.email || data.username || "", role: data.role || "viewer" }
      }
      default:
        throw new Error(`Creating ${this.name} is not supported by this backend`)
    }
  }
  async update(id: string, data: any) {
    switch (this.name) {
      case "user_settings": {
        const settings = data.settings || {}
        const saved = await saveUserSettingsRemote(settings)
        if (Array.isArray(settings.webhooks) && authStore.record?.role === "admin")
          await syncWebhookChannels(settings.webhooks).catch((e) => { throw new Error(`Settings saved, but webhook channels failed: ${e.message}`) })
        return { id, settings: saved }
      }
      case "quiet_hours": {
        const list = await quietHoursList()
        const record = { ...list.find((q: any) => q.id === id), ...data, id }
        await saveQuietHours(list.map((q: any) => (q.id === id ? record : q)))
        await snoozeForQuietHours(record).catch(() => {})
        return record
      }
      case "systems": {
        if (data.status === "paused") await req(`/api/servers/${encodeURIComponent(id)}/pause`, { method: "POST", body: "{}" })
        else if (data.status === "up") await req(`/api/servers/${encodeURIComponent(id)}/resume`, { method: "POST", body: "{}" })
        if (data.name !== undefined || data.tags !== undefined) await editSystem(id, data)
        cache.delete("servers")
        const records = await systemRecords().catch(() => [])
        return records.find((r: any) => r.id === id) || { id, ...data }
      }
      case "alerts": {
        if (data.metric || data.threshold !== undefined)
          return req(`/api/alerts/rules/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(data) })
        const records = await alertRecords()
        const cur = records.find((r: any) => r.id === id)
        if (!cur) throw new Error("Alert not found")
        await upsertAlert(data.name || cur.name, data.value ?? cur.value, data.min ?? cur.min, [data.system || cur.system])
        return { ...cur, ...data }
      }
      case "network_monitors": {
        const existing = (await rawMonitors()).find((m: any) => String(m.id) === id)
        if (!existing) throw new Error("Monitor not found")
        await req("/api/monitors", { method: "PUT", body: JSON.stringify({ id, ...monitorPayload(data, existing) }) })
        cache.delete("monitors")
        const records = await monitorRecords()
        return records.find((m: any) => m.id === id) || { id, ...data }
      }
      case "fingerprints": {
        // rotate = create a replacement API token and revoke the old one;
        // clearing the fingerprint revokes it
        const tokens = await rawTokens()
        const cur = tokens.find((t: any) => String(t.id) === id)
        if (!cur) throw new Error("Token not found")
        if (data.token && cur.prefix && !String(data.token).startsWith(cur.prefix)) {
          const created = await req("/api/api-tokens", { method: "POST", body: JSON.stringify({ name: cur.name, expires_days: 0 }) })
          await req(`/api/api-tokens/${encodeURIComponent(id)}`, { method: "DELETE" })
          return { id: String(created.token_info?.id || id), system: "", token: created.token || "", fingerprint: "", expand: { system: { name: cur.name } } }
        }
        await req(`/api/api-tokens/${encodeURIComponent(id)}`, { method: "DELETE" })
        return { id, system: "", token: data.token || "", fingerprint: "", expand: { system: { name: cur.name } } }
      }
      case "users": {
        const res = await req(`/api/users/${encodeURIComponent(id)}`, {
          method: "PUT",
          body: JSON.stringify({ username: data.username || data.email, password: data.password, role: data.role, enabled: data.enabled }),
        })
        return { id, email: res.user?.username || data.email || "", role: res.user?.role || data.role }
      }
      default:
        throw new Error(`Updating ${this.name} is not supported by this backend`)
    }
  }
  async delete(id: string) {
    switch (this.name) {
      case "systems": {
        const res = await adminApi({ action: "delete", id })
        if (res.success === false) throw new Error(res.message || "Failed to delete system")
        cache.delete("servers"); rawServerById.delete(id)
        return true
      }
      case "alerts":
        await req(`/api/alerts/rules/${encodeURIComponent(id)}`, { method: "DELETE" }); return true
      case "network_monitors":
        await req("/api/monitors", { method: "DELETE", body: JSON.stringify({ id }) })
        cache.delete("monitors"); return true
      case "quiet_hours": {
        const list = await quietHoursList()
        const record = list.find((q: any) => q.id === id)
        await saveQuietHours(list.filter((q: any) => q.id !== id))
        if (record) await snoozeForQuietHours(record, true).catch(() => {})
        return true
      }
      case "fingerprints":
        await req(`/api/api-tokens/${encodeURIComponent(id)}`, { method: "DELETE" }); return true
      case "users":
        await req(`/api/users/${encodeURIComponent(id)}`, { method: "DELETE" }); return true
      case "alerts_history":
        throw new Error("Alert history entries cannot be deleted in this backend")
      case "smart_devices":
        throw new Error("SMART devices are reported by the agent and cannot be deleted here")
      default:
        throw new Error(`Deleting ${this.name} is not supported by this backend`)
    }
  }
  async subscribe(_topic: string, cb: Listener, opts?: any) {
    switch (this.name) {
      case "systems": {
        let refetching = false
        return addWsHandler((update) => {
          const record = recordFromUpdate(update)
          if (record) { cb({ action: "update", record }); return }
          // unknown system (newly added): refetch once and emit it as create
          if (refetching) return
          refetching = true
          cache.delete("servers")
          systemRecords().then((records) => {
            const found = records.find((r: any) => r.id === update.serverId)
            if (found) cb({ action: "create", record: found })
          }).catch(() => {}).finally(() => { refetching = false })
        })
      }
      case "alerts":
        return subscribeDiff("alerts", 30_000, alertRecords, cb)
      case "network_monitors":
        return subscribeDiff("monitors-sub", 30_000, () => monitorRecords(opts?.filter), cb)
      case "network_monitor_stats": {
        const seen = new Set<string>()
        let first = true
        const tick = async () => {
          for (const r of await monitorStatsRecords(opts?.filter)) {
            const key = `${r.monitor}:${r.created}`
            if (!seen.has(key)) {
              seen.add(key)
              if (!first) cb({ action: "create", record: r })
            }
          }
          first = false
        }
        tick().catch(() => {})
        return subscribePoll("monitor-stats-sub", 60_000, tick)
      }
      case "fingerprints":
        return subscribeDiff("fingerprints-sub", 30_000, fingerprintRecords, cb)
      case "smart_devices":
        return subscribeDiff("smart-sub", 30_000, () => smartRecords(opts?.filter), cb)
      case "zfs_pools":
        return subscribeDiff("zfs-sub", 30_000, () => this.getFullList(opts), cb)
      case "alerts_history":
        return subscribeDiff("alerts-history-sub", 60_000, () => this.getFullList(opts), cb)
      case "quiet_hours":
        return subscribeDiff("quiet-hours-sub", 30_000, quietHoursList, cb)
      default:
        return () => {}
    }
  }
  async authWithPassword(identity: string, password: string) {
    const data = await req("/admin/api", { method: "POST", body: JSON.stringify({ action: "login", username: identity, password }) })
    if (!data.token) throw new Error(data.message || "Login failed")
    const role = data.role || data.user?.role || data.record?.role || "admin"
    const email = data.user?.username || data.record?.email || identity
    localStorage.setItem("jwt_token", data.token)
    localStorage.setItem("cf_role", role)
    localStorage.setItem("cf_email", email)
    cache.clear()
    authStore.save(data.token, { id: data.user?.id || "cf-admin", email, role })
    return { token: data.token, record: authStore.record }
  }
  async authRefresh() {
    if (!token()) throw Object.assign(new Error("not authenticated"), { status: 401 })
    const c = await config().catch(() => ({}))
    if (c.is_logged_in === false) throw Object.assign(new Error("session expired"), { status: 401 })
    if (c.role && c.role !== authStore.record?.role) {
      localStorage.setItem("cf_role", c.role)
      authStore.save(token(), { ...authStore.record, role: c.role, email: c.username || authStore.record?.email })
    }
    return { token: token(), record: authStore.record }
  }
  async requestPasswordReset() { throw new Error("Password reset is not supported here; ask an admin to reset it") }
  async confirmPasswordReset() { throw new Error("Password reset is not supported here; ask an admin to reset it") }
  async requestOTP() { throw new Error("OTP login is not supported by this backend") }
  async authWithOTP() { throw new Error("OTP login is not supported by this backend") }
  async listAuthMethods() { return { password: { enabled: true }, oauth2: { enabled: false, providers: [] }, otp: { enabled: false }, mfa: { enabled: false } } }
  async authWithOAuth2() { throw new Error("OAuth login is not supported by this backend") }
  async authWithOAuth2Code() { throw new Error("OAuth login is not supported by this backend") }
}

const authListeners = new Set<() => void>()
export const authStore = {
  token: token() || "cf-public",
  record: (token()
    ? { id: "cf-admin", email: localStorage.getItem("cf_email") || "admin", role: localStorage.getItem("cf_role") || "admin" }
    : { id: "cf-public", email: "", role: "readonly" }) as any,
  get isValid() { return true },
  save(t: string, record: any) {
    this.token = t; this.record = record
    if (t && t !== "cf-public") localStorage.setItem("jwt_token", t)
    authListeners.forEach((f) => f())
  },
  clear() {
    localStorage.removeItem("jwt_token"); localStorage.removeItem("cf_role"); localStorage.removeItem("cf_email")
    this.token = "cf-public"; this.record = { id: "cf-public", email: "", role: "readonly" }
    cache.clear()
    authListeners.forEach((f) => f())
  },
  onChange(cb: () => void) { authListeners.add(cb); return () => authListeners.delete(cb) },
}

const yamlQuote = (v: any) => `"${String(v ?? "").replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`
async function configYaml() {
  const list = await servers()
  const lines = ["systems:"]
  for (const s of list) {
    lines.push(`  - name: ${yamlQuote(s.name)}`)
    lines.push(`    id: ${yamlQuote(s.id)}`)
    if (s.server_group) lines.push(`    group: ${yamlQuote(s.server_group)}`)
    if (s.region) lines.push(`    region: ${yamlQuote(s.region)}`)
    const tags = String(s.tags || "").split(",").map((t: string) => t.trim()).filter(Boolean)
    if (tags.length) lines.push(`    tags: [${tags.map(yamlQuote).join(", ")}]`)
    lines.push(`    host: ${yamlQuote(s.name)}`)
    lines.push(`    port: 45876`)
  }
  return { config: lines.join("\n") + "\n" }
}
async function packageUpdates(systemId: string) {
  const ex = await extras()
  const one = ex.find((e: any) => e.id === systemId)
  const pu = one?.package_updates
  if (!pu) return { packages: null }
  const packages = (pu.packages || []).map((p: any) => typeof p === "string"
    ? { name: p, available: "" }
    : {
        name: p.name || "", current: p.current || p.installed || undefined,
        available: p.available || p.new_version || p.version || "",
        security: p.security != null ? !!p.security : undefined,
        phased: p.phased != null ? !!p.phased : undefined,
      })
  return {
    manager: pu.manager || undefined,
    checkedAt: pu.checked_at ? Math.floor(num(pu.checked_at) / (num(pu.checked_at) > 1e12 ? 1000 : 1)) : undefined,
    securityKnown: packages.some((p: any) => p.security !== undefined),
    packages,
  }
}

import type PocketBase from "pocketbase"
export const pb = {
  authStore,
  collection: (name: string) => new Collection(name),
  filter: (expr: string, params: Record<string, any> = {}) =>
    expr.replace(/\{:(\w+)\}/g, (_, k) => `'${String(params[k] ?? "").replaceAll("'", "")}'`),
  realtime: {
    // Beszel 1m charts subscribe to "rt_metrics" per system; feed them from
    // the same /api/ws batchUpdate stream as the systems subscription
    subscribe: async (_topic: string, cb: (data: any) => void, opts?: any) => {
      const systemId = opts?.query?.system
      let lastExtrasRefresh = 0
      const prevNet = new Map<string, { ts: number; rx: number; tx: number }>()
      const stop = addWsHandler((update) => {
        if (systemId && update.serverId !== systemId) return
        const raw = rawServerById.get(update.serverId)
        if (!raw) return
        if (Date.now() - lastExtrasRefresh > 10_000) {
          lastExtrasRefresh = Date.now()
          cache.delete("extras")
          extras().then((ex) => { for (const e of ex) extrasById.set(e.id, e) }).catch(() => {})
        }
        const ex = extrasById.get(update.serverId)
        const record = toSystem(raw, ex)
        cb({
          info: record.info,
          stats: toStats(raw, ex),
          container: (ex?.containers || []).map((c: any) => {
            // net_rx/net_tx cumulative; rate from delta between extras
            // snapshots (30s light cadence), not the nonexistent *_bps fields.
            const ts = num(ex?.containers_sampled_at || ex?.updated_at) || Date.now()
            const before = prevNet.get(c.name)
            if (!before || before.ts !== ts) prevNet.set(c.name, { ts, rx: num(c.net_rx), tx: num(c.net_tx) })
            const dt = before && ts > before.ts ? (ts - before.ts) / 1000 : 0
            const rxBps = dt > 0 && num(c.net_rx) >= before!.rx ? (num(c.net_rx) - before!.rx) / dt : num(c.net_rx_bps)
            const txBps = dt > 0 && num(c.net_tx) >= before!.tx ? (num(c.net_tx) - before!.tx) / dt : num(c.net_tx_bps)
            return {
              n: c.name, c: num(c.cpu_pct),
              m: c.mem_mb != null ? num(c.mem_mb) : parseMem(c.mem),
              b: [txBps, rxBps], ns: txBps / MB, nr: rxBps / MB,
            }
          }),
          Monitors: {},
        })
      })
      return stop
    },
    unsubscribe: () => {
      pollers.forEach(clearInterval); pollers.clear()
      wsHandlers.clear(); stopFallbackPolling()
      try { ws?.close() } catch { /* already closed */ }
      ws = null; wsConnected = false
    },
  },
  createBatch: () => {
    const ops: Promise<any>[] = []
    return {
      collection: (name: string) => ({
        create: (d: any) => ops.push(new Collection(name).create(d)),
        update: (id: string, d: any) => ops.push(new Collection(name).update(id, d)),
        delete: (id: string) => ops.push(new Collection(name).delete(id)),
      }),
      send: async () => Promise.all(ops),
    }
  },
  async send(path: string, opts: any = {}) {
    const body = typeof opts.body === "string" ? JSON.parse(opts.body || "{}") : (opts.body || {})
    if (path === "/api/beszel/info") {
      const c = await config().catch(() => ({}))
      return { v: c.version || "", key: "", cu: !!c.last_workers_version }
    }
    if (path === "/api/beszel/update") {
      const c = await config().catch(() => ({}))
      const newer = c.last_workers_version && c.version && String(c.last_workers_version) !== String(c.version)
      return { v: newer ? String(c.last_workers_version) : "", url: c.update_url || "" }
    }
    if (path === "/api/beszel/first-run") return { firstRun: false }
    if (path === "/api/beszel/create-user") {
      const res = await req("/api/users", {
        method: "POST",
        body: JSON.stringify({ username: body.email, password: body.password, role: "admin", enabled: true }),
      })
      return { success: true, id: res.user?.id }
    }
    if (path === "/api/beszel/user-alerts") {
      if ((opts.method || "POST").toUpperCase() === "DELETE") return deleteAlerts(body.name, body.systems || [])
      return upsertAlert(body.name, body.value, body.min, body.systems || [])
    }
    const containerAction = /\/containers\/(logs|info|start|stop|restart)$/.exec(path)
    if (containerAction) {
      const systemId = opts.system || body.system || opts.query?.system
      const rawTarget = String(opts.container || body.container || opts.query?.container || "")
      const target = rawTarget.startsWith(`${systemId}:`) ? rawTarget.slice(systemId.length + 1) : rawTarget
      const result = await extrasCommand(systemId, "docker", target, containerAction[1])
      return containerAction[1] === "info" ? { info: resultText(result) }
        : containerAction[1] === "logs" ? { logs: resultText(result) }
        : { success: true, result: resultText(result) }
    }
    const systemdAction = /\/systemd\/(logs|info|start|stop|restart)$/.exec(path)
    if (systemdAction) {
      const systemId = opts.query?.system || opts.system || body.system
      const target = opts.query?.service || opts.service || body.service || ""
      const result = await extrasCommand(systemId, "systemd", target, systemdAction[1])
      if (systemdAction[1] === "info") {
        let details = result?.details || result
        if (typeof details === "string") { try { details = JSON.parse(details) } catch { details = { Description: details } } }
        return { details }
      }
      return systemdAction[1] === "logs" ? { logs: resultText(result) } : { success: true, result: resultText(result) }
    }
    if (path.includes("package-updates")) return packageUpdates(opts.query?.system || body.system || "")
    if (path.includes("heartbeat-status")) {
      const list = await rawMonitors().catch(() => [])
      const first = list[0]
      return first
        ? { enabled: true, configured: true, url: first.url || "", interval: num(first.interval_min || 5) * 60, method: "GET", msg: first.status || "" }
        : { enabled: false, configured: false }
    }
    if (path.includes("test-heartbeat")) {
      const list = await rawMonitors().catch(() => [])
      return list.length
        ? { err: "Monitor checks run on their configured schedule; there is no on-demand heartbeat ping in this backend" }
        : { err: "No monitor configured" }
    }
    if (path.includes("config-yaml")) return configYaml()
    if (path.includes("test-notification")) return testNotification(body.url)
    if (path.includes("universal-token")) return universalToken(body)
    if (path.includes("api-keys/revoke")) {
      for (const t of await rawTokens()) if (!t.revoked)
        await req(`/api/api-tokens/${encodeURIComponent(t.id)}`, { method: "DELETE" })
      localStorage.removeItem("cf_universal_token")
      return { token: token() } // session JWT is unaffected; keep this tab logged in
    }
    if (path.includes("api-keys")) {
      const days = body.noExpiry ? 0 : Math.max(1, Math.round(num(body.duration) / 86400))
      const created = await req("/api/api-tokens", {
        method: "POST", body: JSON.stringify({ name: body.name || "beszel-ui", expires_days: days }),
      })
      const expiresAt = created.token_info?.expires_at
      return { token: created.token || "", expires: expiresAt ? new Date(num(expiresAt)).toISOString() : "" }
    }
    if (path.includes("smart/refresh") || path.includes("zfs/refresh"))
      throw new Error("On-demand refresh is not supported; data updates when the agent next reports extras")
    if (path.includes("proxmox"))
      throw new Error("Proxmox guests are not supported by this backend")
    throw new Error(`Unsupported endpoint: ${path}`)
  },
} as unknown as PocketBase
