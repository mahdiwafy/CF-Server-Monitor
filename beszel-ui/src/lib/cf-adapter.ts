// CF-Server-Monitor adapter: presents the PocketBase-shaped API the Beszel
// frontend expects, backed by the fork's Workers API (/api/servers,
// /api/history/all, /api/extras, /api/monitors, /api/alerts/*, /admin/api).
// Beszel frontend © henrygd, MIT (see LICENSE.beszel).
const MB = 1024 * 1024
const token = () => localStorage.getItem("jwt_token") || ""
async function req(path: string, opts: RequestInit = {}): Promise<any> {
  const res = await fetch(path, {
    ...opts,
    headers: { "Content-Type": "application/json", ...(token() ? { Authorization: `Bearer ${token()}` } : {}), ...(opts.headers || {}) },
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw Object.assign(new Error(data?.error || res.statusText), { status: res.status, data })
  return data
}
const cache = new Map<string, { at: number; p: Promise<any> }>()
function cached(key: string, ttl: number, fn: () => Promise<any>) {
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < ttl) return hit.p
  const p = fn().catch((e) => { cache.delete(key); throw e })
  cache.set(key, { at: Date.now(), p })
  return p
}
const servers = () => cached("servers", 10_000, async () => (await req("/api/servers")).servers || [])
const extras = () => cached("extras", 30_000, async () => (await req("/api/extras")).servers || [])
const config = () => cached("config", 60_000, () => req("/api/config"))
const num = (v: any) => (Number.isFinite(+v) ? +v : 0)
const loadAvg = (s: any): [number, number, number] => {
  const p = String(s || "").trim().split(/\s+/).map(Number)
  return [p[0] || 0, p[1] || 0, p[2] || 0]
}
const isUp = (s: any) => Date.now() - num(s.last_updated) < 5 * 60_000
const osEnum = (os: string) => (/windows/i.test(os) ? 1 : /darwin|mac/i.test(os) ? 2 : /freebsd/i.test(os) ? 3 : 0)

function toSystem(s: any, ex?: any) {
  const memPct = s.ram_total ? (num(s.ram_used) / num(s.ram_total)) * 100 : 0
  const diskPct = s.disk_total ? (num(s.disk_used) / num(s.disk_total)) * 100 : 0
  const temps = ex?.temperatures || []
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
      dt: (() => { const pref = temps.find((t: any) => /package|cpu/i.test(t.sensor) && !/aux/i.test(t.sensor))
        || temps.filter((t: any) => !/aux/i.test(t.sensor)).sort((a: any, b: any) => num(b.temp_c) - num(a.temp_c))[0]
        return pref ? num(pref.temp_c) : undefined })(),
      cn: ex?.containers ? [ex.containers.filter((c: any) => /^Up/.test(c.status || "")).length,
        ex.containers.filter((c: any) => /unhealthy|Exited \([1-9]/.test(`${c.health} ${c.status}`)).length] : undefined,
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
  for (const m of f.matchAll(/(\w+)\s*(=|!=|>)\s*'?([^'&]+)'?/g)) out[m[1]] = m[3].trim()
  return out
}
const hoursForType = (type?: string, created?: string) => {
  if (created) {
    const since = Date.now() - new Date(created.replace(" ", "T") + "Z").getTime()
    if (Number.isFinite(since) && since > 0) return Math.min(24 * 365, Math.max(0.02, since / 3600_000 + 0.05))
  }
  return ({ "1m": 1, "10m": 12, "20m": 24, "120m": 168, "480m": 720 } as any)[type || "1m"] || 1
}
async function statsRecords(collection: string, filter?: string) {
  const f = parseFilter(filter)
  if (!f.system) return []
  if (collection === "container_stats") return [] // fork keeps latest containers only (table), no history
  const want = hoursForType(f.type, f.created)
  const hours = [0.167, 0.5, 1, 6, 12, 24, 48, 96, 168, 720, 2160, 8760].find((h) => h >= want) || 8760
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
  const stepMs = ({ "1m": 60_000, "10m": 600_000, "20m": 1_200_000, "120m": 7_200_000, "480m": 28_800_000 } as any)[f.type || "1m"] || 60_000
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
    for (let t = cur + stepMs; next && t < next && next - cur <= stepMs * 4; t += stepMs) {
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
      stack: c.stack || "", cpu: num(c.cpu_pct), memory: parseMem(c.mem), net: 0,
      health: /healthy/i.test(c.health || c.status || "") ? 1 : /unhealthy/i.test(c.health || "") ? 2 : 0,
      status: c.status || "", updated: Math.floor(num(e.updated_at) / 1000),
    })))
}
async function smartRecords(filter?: string) {
  const f = parseFilter(filter)
  const ex = await extras().catch(() => [])
  return ex.filter((e: any) => !f.system || e.id === f.system).flatMap((e: any) =>
    (e.smart || []).map((d: any) => ({
      id: `${e.id}:${d.device}`, system: e.id, name: d.device, model: d.model || "",
      state: d.healthy === false ? "FAILED" : "PASSED", capacity: 0, temp: num(d.temp_c),
      firmware: d.firmware || "", serial: d.serial || "", type: d.type || "",
      hours: num(d.power_on_hours), cycles: num(d.power_cycles),
      attributes: (d.attributes || []).map((a: any) => ({
        id: a.id, name: a.name, value: a.value, worst: a.worst, thresh: a.thresh, raw: a.raw,
      })),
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
async function monitorRecords() {
  const data = await req("/api/monitors").catch(() => ({}))
  const list = data.monitors || data.items || (Array.isArray(data) ? data : [])
  const sys = await systemRecords().catch(() => [])
  return list.map((m: any) => ({
    id: String(m.id), system: m.server_id || sys[0]?.id || "", name: m.name || "",
    target: m.target || m.url || m.host || "", protocol: m.protocol || m.type || (String(m.url||"").startsWith("https") ? "https" : "http"),
    port: num(m.port), server: m.server || "", skipTlsVerify: false, ipVersion: 0, statusCodes: "",
    res: num(m.latency ?? m.latency_ms ?? m.res), resMin1h: num(m.latency), resMax1h: num(m.latency), resAvg1h: num(m.latency ?? m.latency_ms),
    loss: num(m.loss), loss1h: num(m.loss), interval: num(m.interval_s || (m.interval_min ? m.interval_min * 60 : 60)),
    enabled: m.enabled !== false && m.enabled !== 0,
    updated: new Date(num(m.updated_at) || Date.now()).toISOString(),
  }))
}
async function alertRecords() {
  const data = await req("/api/alerts/rules").catch(() => ({}))
  const list = data.rules || (Array.isArray(data) ? data : [])
  return list.map((r: any) => ({
    id: String(r.id), system: r.server_id || "", name: r.metric || r.name || "",
    triggered: !!r.triggered, value: num(r.threshold), min: num(r.duration_min),
    updated: new Date(num(r.updated_at) || Date.now()).toISOString(),
  }))
}
const settingsKey = "cfsm-beszel-settings"
const loadSettings = () => { try { return JSON.parse(localStorage.getItem(settingsKey) || "{}") } catch { return {} } }

type Listener = (e: { action: string; record: any }) => void
const pollers = new Map<string, ReturnType<typeof setInterval>>()
function subscribePoll(key: string, ms: number, fn: () => Promise<void>) {
  if (!pollers.has(key)) pollers.set(key, setInterval(() => fn().catch(() => {}), ms))
  return () => { const t = pollers.get(key); if (t) clearInterval(t); pollers.delete(key) }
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
      case "network_monitors": return monitorRecords()
      case "network_monitor_stats": return []
      case "alerts": return alertRecords()
      case "alerts_history": {
        const d = await req("/api/alerts/events?limit=100").catch(() => ({}))
        return (d.events || []).map((e: any) => ({
          id: String(e.id), alert: String(e.rule_id || ""), user: "cf", system: e.server_id || "",
          name: e.metric || "", val: num(e.value),
          created: new Date(num(e.created_at) || Date.now()).toISOString(), resolved: e.resolved_at ? new Date(num(e.resolved_at)).toISOString() : null,
        }))
      }
      case "user_settings": return [{ id: "cf-settings", settings: loadSettings() }]
      case "users": {
        const d = await req("/api/users").catch(() => ({}))
        return (d.users || []).map((u: any) => ({ id: String(u.id), email: u.username || u.email || "", role: u.role || "admin" }))
      }
      case "fingerprints": {
        const d = await req("/api/api-tokens").catch(() => ({}))
        return (d.tokens || []).map((t: any) => ({ id: String(t.id), token: t.name || "", system: t.server_id || "", user: "cf" }))
      }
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
    return items.find((i: any) => i.id === id) || { id }
  }
  async getFirstListItem() {
    const items = await this.getFullList()
    if (!items.length) throw Object.assign(new Error("not found"), { status: 404 })
    return items[0]
  }
  async create(data: any) {
    if (this.name === "user_settings") { localStorage.setItem(settingsKey, JSON.stringify(data.settings || {})); return { id: "cf-settings", settings: data.settings || {} } }
    if (this.name === "network_monitors") return req("/api/monitors", { method: "POST", body: JSON.stringify(data) })
    if (this.name === "alerts") return req("/api/alerts/rules", { method: "POST", body: JSON.stringify(data) })
    return { id: `cf-${Date.now()}`, ...data }
  }
  async update(id: string, data: any) {
    if (this.name === "user_settings") { localStorage.setItem(settingsKey, JSON.stringify(data.settings || {})); return { id, settings: data.settings } }
    if (this.name === "systems") {
      if (data.status === "paused") await req(`/api/servers/${encodeURIComponent(id)}/pause`, { method: "POST", body: "{}" }).catch(() => {})
      if (data.status === "up") await req(`/api/servers/${encodeURIComponent(id)}/resume`, { method: "POST", body: "{}" }).catch(() => {})
      cache.delete("servers")
      return { id, ...data }
    }
    if (this.name === "alerts") return req(`/api/alerts/rules/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(data) }).catch(() => ({ id, ...data }))
    if (this.name === "network_monitors") return req(`/api/monitors/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(data) }).catch(() => ({ id, ...data }))
    return { id, ...data }
  }
  async delete(id: string) {
    if (this.name === "alerts") await req(`/api/alerts/rules/${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => {})
    if (this.name === "network_monitors") await req(`/api/monitors/${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => {})
    return true
  }
  async subscribe(_topic: string, cb: Listener, _opts?: any) {
    if (this.name === "systems") {
      let prev = new Map<string, string>()
      const tick = async () => {
        cache.delete("servers")
        for (const r of await systemRecords()) {
          const sig = JSON.stringify(r)
          if (prev.get(r.id) !== sig) { prev.set(r.id, sig); cb({ action: "update", record: r }) }
        }
      }
      return subscribePoll("systems", 30_000, tick)
    }
    if (this.name === "alerts") return subscribePoll("alerts", 60_000, async () => {
      for (const r of await alertRecords()) cb({ action: "update", record: r })
    })
    return () => {}
  }
  async authWithPassword(identity: string, password: string) {
    const data = await req("/admin/api", { method: "POST", body: JSON.stringify({ action: "login", username: identity, password }) })
    if (data.token) localStorage.setItem("jwt_token", data.token)
    authStore.save(data.token || "cf", { id: "cf-admin", email: identity, role: "admin" })
    return { token: data.token, record: authStore.record }
  }
  async authRefresh() { return { token: token(), record: authStore.record } }
  async requestPasswordReset() { return true }
  async confirmPasswordReset() { return true }
  async requestOTP() { return { otpId: "cf" } }
  async authWithOTP() { throw new Error("OTP not supported") }
  async listAuthMethods() { return { password: { enabled: true }, oauth2: { enabled: false, providers: [] }, otp: { enabled: false }, mfa: { enabled: false } } }
  async authWithOAuth2() { throw new Error("OAuth not supported") }
}

const authListeners = new Set<() => void>()
export const authStore = {
  token: token() || "cf-public",
  record: (token()
    ? { id: "cf-admin", email: "admin", role: "admin" }
    : { id: "cf-public", email: "", role: "readonly" }) as any,
  get isValid() { return true },
  save(t: string, record: any) { this.token = t; this.record = record; authListeners.forEach((f) => f()) },
  clear() { localStorage.removeItem("jwt_token"); this.token = "cf-public"; this.record = { id: "cf-public", email: "", role: "readonly" }; authListeners.forEach((f) => f()) },
  onChange(cb: () => void) { authListeners.add(cb); return () => authListeners.delete(cb) },
}

import type PocketBase from "pocketbase"
export const pb = {
  authStore,
  collection: (name: string) => new Collection(name),
  filter: (expr: string, params: Record<string, any> = {}) =>
    expr.replace(/\{:(\w+)\}/g, (_, k) => `'${String(params[k] ?? "").replaceAll("'", "")}'`),
  realtime: { unsubscribe: () => { pollers.forEach(clearInterval); pollers.clear() } },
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
    if (path === "/api/beszel/info") {
      const c = await config().catch(() => ({}))
      return { v: c.version || "", key: "", cu: false }
    }
    if (path === "/api/beszel/update") return { v: "", url: "" }
    if (path.includes("containers/logs") || path.includes("containers/info") || path.includes("systemd/logs") || path.includes("systemd/info"))
      return { logs: "", info: "", details: {} }
    if (path.includes("package-updates")) return { packages: null }
    if (path.includes("heartbeat")) return { err: false, configured: false }
    if (path.includes("config-yaml")) return { config: "" }
    if (path.includes("test-notification")) {
      const url = opts.body?.url
      return { err: url ? false : "no url" }
    }
    if (path.includes("universal-token") || path.includes("api-keys")) return { token: "", expires: "" }
    if (path.includes("alerts")) return { success: true }
    return { success: true }
  },
} as unknown as PocketBase
