// Beszel-port UI binding: alert rules/events, notification channels, API
// tokens, pause/resume, backup export/import, users foundation.
// Auth: same admin JWT as Admin/Services (http util injects it from
// localStorage); autoRedirect:false everywhere so 401 renders as a login
// hint instead of bouncing the page.
import { http } from './http.js'
import { getApiBases } from './config.js'
import { STORAGE } from './constants.js'

const opts = { autoRedirect: false }

export const fetchAlertRules = () => http.get('/api/alerts/rules', opts)
export const fetchAlertEvents = (limit = 100) =>
  http.get(`/api/alerts/events?limit=${limit}`, opts)
export const createAlertRule = (payload) => http.post('/api/alerts/rules', payload, opts)
export const updateAlertRule = (id, payload) =>
  http.put(`/api/alerts/rules/${encodeURIComponent(id)}`, payload, opts)
export const deleteAlertRule = (id) =>
  http.delete(`/api/alerts/rules/${encodeURIComponent(id)}`, opts)
export const ackAlertRule = (id) =>
  http.post(`/api/alerts/rules/${encodeURIComponent(id)}/ack`, {}, opts)
export const snoozeAlertRule = (id, minutes) =>
  http.post(`/api/alerts/rules/${encodeURIComponent(id)}/snooze`, { minutes }, opts)
export const ackAlertEvent = (id) =>
  http.post(`/api/alerts/events/${encodeURIComponent(id)}/ack`, {}, opts)
export const snoozeAlertEvent = (id, minutes) =>
  http.post(`/api/alerts/events/${encodeURIComponent(id)}/snooze`, { minutes }, opts)

export const fetchChannels = () => http.get('/api/notification-channels', opts)
export const createChannel = (payload) => http.post('/api/notification-channels', payload, opts)
export const updateChannel = (id, payload) =>
  http.put(`/api/notification-channels/${encodeURIComponent(id)}`, payload, opts)
export const deleteChannel = (id) =>
  http.delete(`/api/notification-channels/${encodeURIComponent(id)}`, opts)
export const testChannel = (id) =>
  http.post(`/api/notification-channels/${encodeURIComponent(id)}/test`, {}, opts)

export const fetchApiTokens = () => http.get('/api/api-tokens', opts)
export const createApiToken = (payload) => http.post('/api/api-tokens', payload, opts)
export const revokeApiToken = (id) =>
  http.delete(`/api/api-tokens/${encodeURIComponent(id)}`, opts)

export const fetchPausedServers = () => http.get('/api/servers/paused', opts)
export const pauseServer = (id, minutes = 0, reason = '') =>
  http.post(`/api/servers/${encodeURIComponent(id)}/pause`, { minutes, reason }, opts)
export const resumeServer = (id) =>
  http.post(`/api/servers/${encodeURIComponent(id)}/resume`, {}, opts)

export const fetchUsers = () => http.get('/api/users', opts)
export const createUser = (payload) => http.post('/api/users', payload, opts)
export const updateUser = (id, payload) =>
  http.put(`/api/users/${encodeURIComponent(id)}`, payload, opts)
export const deleteUser = (id) => http.delete(`/api/users/${encodeURIComponent(id)}`, opts)

export const importBackup = (config) => http.post('/api/admin/import', config, opts)

// Export streams JSON with Content-Disposition; needs the JWT header, so a
// plain <a href> cannot be used — fetch as blob and save locally.
export async function downloadBackup(historyDays = 30) {
  const token = localStorage.getItem(STORAGE.JWT_TOKEN)
  const res = await fetch(
    `${getApiBases()[0]}/api/admin/export?history_days=${historyDays}`,
    { headers: token ? { Authorization: `Bearer ${token}` } : {}, credentials: 'include' })
  if (res.status === 401) return { error: 'unauthorized', status: 401 }
  if (!res.ok) return { error: `export gagal (HTTP ${res.status})`, status: res.status }
  const blob = await res.blob()
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = 'cfsm-backup.json'
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 5000)
  return { ok: true, status: res.status }
}

// ---------- pure helpers (unit-tested) ----------
export const ALERT_METRICS = [
  { value: 'cpu', label: 'CPU', unit: '%' },
  { value: 'ram', label: 'RAM', unit: '%' },
  { value: 'disk', label: 'Disk', unit: '%' },
  { value: 'network_in', label: 'Network masuk', unit: 'Mbps' },
  { value: 'network_out', label: 'Network keluar', unit: 'Mbps' },
  { value: 'network_total', label: 'Network total', unit: 'Mbps' },
  { value: 'offline', label: 'Offline (tanpa report)', unit: 'menit' },
  { value: 'container', label: 'Container bermasalah', unit: 'container' },
  { value: 'systemd', label: 'systemd failed', unit: 'unit' },
  { value: 'smart', label: 'Disk SMART gagal', unit: 'disk' },
]
export const metricMeta = (metric) =>
  ALERT_METRICS.find((m) => m.value === metric) || { value: metric, label: metric, unit: '' }
// Status metrics only support > / >= on the backend.
export const STATUS_METRICS = ['offline', 'container', 'systemd', 'smart']
export const operatorsFor = (metric) =>
  STATUS_METRICS.includes(metric) ? ['>', '>='] : ['>', '>=', '<', '<=']

export const CHANNEL_TYPES = [
  { value: 'telegram', label: 'Telegram', fields: [
    { key: 'bot_token', label: 'Bot token', secret: true, required: true },
    { key: 'chat_id', label: 'Chat ID', required: true },
  ] },
  { value: 'webhook', label: 'Webhook', fields: [
    { key: 'url', label: 'URL webhook', secret: true, required: true, placeholder: 'https://…' },
    { key: 'method', label: 'Method (opsional)', placeholder: 'POST' },
    { key: 'format', label: 'Format (opsional)' },
    { key: 'headers', label: 'Headers JSON (opsional)', secret: true },
    { key: 'body', label: 'Body template (opsional)' },
  ] },
  { value: 'email', label: 'Email (SMTP)', fields: [
    { key: 'smtp_url', label: 'SMTP URL', secret: true, required: true, placeholder: 'smtps://user:pass@host:465/?to=…' },
  ] },
  { value: 'whatsapp', label: 'WhatsApp webhook', fields: [
    { key: 'url', label: 'URL webhook WA', secret: true, required: true, placeholder: 'https://…' },
    { key: 'secret', label: 'Secret', secret: true, required: true },
  ] },
]
export const channelTypeMeta = (type) =>
  CHANNEL_TYPES.find((t) => t.value === type) || CHANNEL_TYPES[0]

export const fmtDateTime = (ts) => {
  if (!ts) return '-'
  const d = new Date(ts)
  return Number.isFinite(d.getTime()) ? d.toLocaleString('id-ID') : '-'
}
export const isFuture = (ts, now = Date.now()) => Number(ts) > now

// systemd table: failed first, then heaviest memory (collector already
// sorts, but never trust payload order for the UI guarantee).
export function sortSystemdServices(list) {
  return [...(Array.isArray(list) ? list : [])]
    .filter((u) => u && (u.name || u.unit))
    .sort((a, b) =>
      ((a.state === 'failed' ? 0 : 1) - (b.state === 'failed' ? 0 : 1)) ||
      ((Number(b.mem_mb) || 0) - (Number(a.mem_mb) || 0)) ||
      String(a.name || '').localeCompare(String(b.name || '')))
}

export function fmtRate(bps) {
  if (bps == null || bps === '') return '-'
  const n = Number(bps)
  if (!Number.isFinite(n)) return '-'
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB/s`
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB/s`
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)} KB/s`
  return `${Math.round(n)} B/s`
}
export function fmtMb(mb) {
  if (mb == null || mb === '') return '-'
  const n = Number(mb)
  if (!Number.isFinite(n)) return '-'
  return n >= 1024 ? `${(n / 1024).toFixed(1)} GB` : `${Math.round(n)} MB`
}
