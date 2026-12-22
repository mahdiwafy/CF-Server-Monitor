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
