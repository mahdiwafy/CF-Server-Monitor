// Wafy fork: SMART/systemd/Docker extras + service monitors, integrated in SPA.
import { http } from './http'

let extrasCache = null
let extrasPromise = null

export async function fetchExtrasMap(force = false) {
  if (!force && extrasCache) return extrasCache
  if (!force && extrasPromise) return extrasPromise
  extrasPromise = (async () => {
    try {
      const res = await http.get('/api/extras', { autoRedirect: false })
      const map = {}
      for (const s of res?.data?.servers || []) map[s.id] = s
      extrasCache = map
      return map
    } catch {
      return {}
    } finally {
      extrasPromise = null
    }
  })()
  return extrasPromise
}

export function extrasBadges(extras) {
  if (!extras) return []
  const badges = []
  const badDisks = (extras.smart || []).filter(d => d && d.healthy === false)
  if (badDisks.length) badges.push({ key: 'smart', label: `SMART ✗${badDisks.length}`, cls: 'badge-extras-bad', title: badDisks.map(d => d.device).join(', ') })
  const failed = extras.systemd_failed || []
  if (failed.length) badges.push({ key: 'systemd', label: `systemd ✗${failed.length}`, cls: 'badge-extras-warn', title: failed.join(', ') })
  const badC = (extras.containers || []).filter(c => c && (c.health === 'unhealthy' || (c.status && !String(c.status).startsWith('Up'))))
  if (badC.length) badges.push({ key: 'docker', label: `Docker ✗${badC.length}`, cls: 'badge-extras-warn', title: badC.map(c => c.name).join(', ') })
  return badges
}

export async function fetchMonitors() {
  const res = await http.get('/api/monitors', { autoRedirect: false })
  return res?.data?.monitors || []
}

// Docker start/stop/restart commands (admin auth token otomatis via http util).
// autoRedirect:false supaya 401 bisa ditampilkan sebagai pesan, bukan redirect.
export async function postDockerCommand(serverId, container, action) {
  return http.post('/api/extras/docker/command',
    { server_id: serverId, container, action },
    { autoRedirect: false })
}

export async function fetchDockerCommands(serverId) {
  const res = await http.get(
    `/api/extras/docker/commands?server_id=${encodeURIComponent(serverId)}`,
    { autoRedirect: false })
  return { ...res, commands: res?.data?.commands || [] }
}

// --- Shared Beszel-style helpers (Containers / S.M.A.R.T. pages, palette) ---
export const EXTRAS_FRESH_MS = 15 * 60 * 1000
export const extrasUpdatedMs = (e) => {
  const v = e?.updated_at
  const n = typeof v === 'number' ? v : Date.parse(v || '')
  return Number.isFinite(n) ? n : 0
}
export const isExtrasStale = (e, now = Date.now()) =>
  !e || !extrasUpdatedMs(e) || now - extrasUpdatedMs(e) > EXTRAS_FRESH_MS
export const isContainerUp = (c) => String(c?.status || '').startsWith('Up')
export const fmtNum = (v) => {
  if (v == null || v === '') return '-'
  const n = parseFloat(String(v).replace(',', '.'))
  if (!Number.isFinite(n)) return String(v)
  return Number.isInteger(n) ? String(n) : n.toFixed(1)
}
export function flattenContainers(map) {
  const rows = []
  for (const e of Object.values(map || {})) {
    for (const c of e?.containers || []) {
      if (!c?.name) continue
      rows.push({ ...c, serverId: e.id, serverName: e.name || e.hostname || e.id,
        stale: isExtrasStale(e), updated_at: e.updated_at })
    }
  }
  return rows.sort((a, b) =>
    (isContainerUp(a) === isContainerUp(b) ? 0 : isContainerUp(a) ? 1 : -1) ||
    String(a.serverName).localeCompare(String(b.serverName)) ||
    String(a.name).localeCompare(String(b.name)))
}
export function flattenDisks(map) {
  const rows = []
  for (const e of Object.values(map || {})) {
    for (const d of e?.smart || []) {
      if (!d?.device) continue
      rows.push({ ...d, serverId: e.id, serverName: e.name || e.hostname || e.id,
        stale: isExtrasStale(e), updated_at: e.updated_at,
        history: e.smart_history?.[d.device] || [] })
    }
  }
  return rows.sort((a, b) =>
    (a.healthy === b.healthy ? 0 : a.healthy ? 1 : -1) ||
    String(a.serverName).localeCompare(String(b.serverName)) ||
    String(a.device).localeCompare(String(b.device)))
}
export const wearOf = (d) => d?.wear_pct ?? d?.wear_level_pct ?? d?.percentage_used ?? null
export function sparkline(rows, key) {
  const vals = (rows || []).map(r => r?.[key])
    .filter(v => v != null && Number.isFinite(Number(v))).map(Number)
  if (vals.length < 2) return null
  const min = Math.min(...vals), max = Math.max(...vals), span = max - min || 1
  return { min, max, last: vals[vals.length - 1],
    points: vals.map((v, i) =>
      `${((i / (vals.length - 1)) * 100).toFixed(1)},${(26 - ((v - min) / span) * 24).toFixed(1)}`).join(' ') }
}
const CMD_DONE = ['done', 'success', 'succeeded', 'completed', 'ok']
const CMD_FAILED = ['failed', 'error', 'timeout', 'expired']
export const cmdStatusLabel = (s) => {
  const v = String(s || '').toLowerCase()
  if (['pending', 'queued', 'waiting'].includes(v)) return 'menunggu'
  if (['running', 'in_progress', 'processing'].includes(v)) return 'dijalankan'
  if (CMD_DONE.includes(v)) return 'selesai'
  if (v === 'expired') return 'kedaluwarsa'
  if (CMD_FAILED.includes(v)) return 'gagal'
  return s || '-'
}
export const cmdClass = (s) => {
  const v = String(s || '').toLowerCase()
  return CMD_DONE.includes(v) ? 'is-ok' : CMD_FAILED.includes(v) ? 'is-bad' : 'is-warn'
}
export const isCmdFinished = (cmd) =>
  CMD_DONE.includes(String(cmd?.status || '').toLowerCase()) ||
  CMD_FAILED.includes(String(cmd?.status || '').toLowerCase())
