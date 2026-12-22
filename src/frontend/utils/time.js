export const normalizeTimestamp = (value, fallback = null) => {
  const ts = Number(value)
  if (Number.isFinite(ts) && ts > 0) {
    return ts < 10000000000 ? ts * 1000 : ts
  }
  const parsed = new Date(value).getTime()
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

export const formatDateTime = (timestamp) => {
  if (!timestamp) return '-'
  const date = new Date(timestamp)
  const pad = (num) => String(num).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

// Format Indonesia untuk status offline: "22 Des 2026, 08.01 WIB" + relatif "3 jam lalu".
export const formatDateTimeId = (timestamp) => {
  const ts = normalizeTimestamp(timestamp)
  if (!ts) return '-'
  return new Intl.DateTimeFormat('id-ID', {
    day: 'numeric', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
  }).format(new Date(ts))
}

export const formatRelativeId = (timestamp, now = Date.now()) => {
  const ts = normalizeTimestamp(timestamp)
  if (!ts) return '-'
  const sec = Math.max(0, Math.floor((now - ts) / 1000))
  if (sec < 45) return 'baru saja'
  const units = [
    [60, 'detik'], [60, 'menit'], [24, 'jam'], [7, 'hari'],
    [4.345, 'minggu'], [12, 'bulan'], [Infinity, 'tahun'],
  ]
  let value = sec
  for (const [divisor, label] of units) {
    if (value < divisor) return `${Math.floor(value)} ${label} lalu`
    value /= divisor
  }
  return `${Math.floor(value)} tahun lalu`
}

// Timestamp laporan terakhir server (sumber yang sama dengan isServerOnline).
export const getLastReportTs = (server) =>
  normalizeTimestamp(server?.report_timestamp ?? server?.last_updated)

export const offlineTextId = (server, now = Date.now()) => {
  const ts = getLastReportTs(server)
  if (!ts) return 'Offline — belum ada data terakhir'
  return `Offline sejak ${formatDateTimeId(ts)} · Data terakhir ${formatRelativeId(ts, now)}`
}
