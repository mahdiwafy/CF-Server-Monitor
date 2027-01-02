// Fork-only sections (power, top processes, connections, Docker control)
// rendered with Beszel's own Card/Table components so they match the shell.
// Split into per-category exports so the system page can place each section
// in its navigation category; the default export keeps the all-in-one layout.
import { memo, useEffect, useState } from "react"
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { normalizeHistorySource, recordHistoryResponse, recordHistorySource } from "@/lib/history-source"

// One shared extras fetch for every section on the page (30s cadence).
const extrasCache = new Map<string, { at: number; data: any; p?: Promise<any> }>()
function loadExtras(systemId: string): Promise<any> {
  const hit = extrasCache.get(systemId)
  if (hit?.p) return hit.p
  if (hit && Date.now() - hit.at < 15_000) return Promise.resolve(hit.data)
  const p = fetch(`/api/extras?server_id=${encodeURIComponent(systemId)}`)
    .then(async (r) => {
      const d = await r.json()
      // SMART history rides in extras; record its home/fallback label.
      if (r.ok) recordHistoryResponse("/api/extras", r.headers.get("X-History-Source"), d)
      return d
    })
    .then((d) => (d.servers || []).find((s: any) => s.id === systemId) ?? null)
    .then((data) => { extrasCache.set(systemId, { at: Date.now(), data }); return data })
    .catch(() => { extrasCache.delete(systemId); return hit?.data ?? null })
  extrasCache.set(systemId, { at: hit?.at ?? 0, data: hit?.data ?? null, p })
  return p
}

function useExtras(systemId: string) {
  const [ex, setEx] = useState<any>(() => extrasCache.get(systemId)?.data ?? null)
  useEffect(() => {
    let cancelled = false
    const load = () => loadExtras(systemId).then((next) => {
      if (!cancelled && next) setEx((prev: any) => (prev && JSON.stringify(prev) === JSON.stringify(next) ? prev : next))
    })
    load()
    const t = setInterval(load, 60_000)
    return () => { cancelled = true; clearInterval(t) }
  }, [systemId])
  return ex
}

export default function CfExtras({ systemId }: { systemId: string }) {
  const ex = useExtras(systemId)
  if (!ex) return <div className="m3e-skeleton min-h-64" aria-hidden="true" />
  return (
    <>
      <PowerCard systemId={systemId} power={ex.power} />
      <ProcessesCard ex={ex} />
      <ConnectionsCard ex={ex} />
      <DockerControlCard systemId={systemId} ex={ex} />
    </>
  )
}

export function ProcessesSection({ systemId }: { systemId: string }) {
  const ex = useExtras(systemId)
  if (!ex) return <div className="m3e-skeleton min-h-64" aria-hidden="true" />
  return <ProcessesCard ex={ex} />
}

export function ConnectionsSection({ systemId }: { systemId: string }) {
  const ex = useExtras(systemId)
  if (!ex?.connections) return null
  return <ConnectionsCard ex={ex} />
}

export function DockerControlSection({ systemId }: { systemId: string }) {
  const ex = useExtras(systemId)
  if (!ex) return null
  return <DockerControlCard systemId={systemId} ex={ex} />
}

function ProcessesCard({ ex }: { ex: any }) {
  const procs = [...(ex.top_cpu || [])]
  if (!procs.length) return null
  return (
    <Card className="px-3 py-5 sm:py-6 sm:px-6">
      <CardHeader className="p-0 mb-4">
        <CardTitle>Top Processes</CardTitle>
        <CardDescription>{ex.process_count ?? procs.length} processes</CardDescription>
      </CardHeader>
      <div className="border rounded-md overflow-auto">
        <Table>
          <TableHeader><TableRow>
            <TableHead className="px-2">PID</TableHead><TableHead className="px-2">Name</TableHead>
            <TableHead className="px-2">CPU</TableHead><TableHead className="px-2">Memory</TableHead>
            <TableHead className="px-2">RSS</TableHead>
          </TableRow></TableHeader>
          <TableBody>
            {procs.map((p: any) => (
              <TableRow key={p.pid}>
                <TableCell className="py-0 ps-4.5" style={{ height: 54 }}>{p.pid}</TableCell>
                <TableCell className="py-0 ps-4.5 font-medium">{p.name}</TableCell>
                <TableCell className="py-0 ps-4.5 tabular-nums">{Number(p.cpu_pct).toFixed(1)}%</TableCell>
                <TableCell className="py-0 ps-4.5 tabular-nums">{Number(p.mem_pct).toFixed(1)}%</TableCell>
                <TableCell className="py-0 ps-4.5 tabular-nums">{Number(p.rss_mb).toFixed(1)} MB</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </Card>
  )
}

function ConnectionsCard({ ex }: { ex: any }) {
  if (!ex.connections) return null
  return (
    <details className="group">
      <summary className="cursor-pointer list-none rounded-full bg-muted px-5 py-3 font-bold text-sm">Connections · {ex.connections.total} total</summary>
      <Card className="px-3 py-5 sm:py-6 sm:px-6 mt-3">
        <CardHeader className="p-0 mb-4">
          <CardTitle>Connections</CardTitle>
          <CardDescription>
            {ex.connections.total} total
            {Object.entries(ex.connections.states || {}).map(([k, v]: any) => ` · ${k} ${v}`).join("")}
          </CardDescription>
        </CardHeader>
        <div className="border rounded-md overflow-auto">
          <Table>
            <TableHeader><TableRow>
              <TableHead className="px-2">Remote</TableHead><TableHead className="px-2">Count</TableHead>
            </TableRow></TableHeader>
            <TableBody>
              {(ex.connections.top_remote || []).map((r: any) => (
                <TableRow key={r.remote}>
                  <TableCell className="py-0 ps-4.5 font-medium" style={{ height: 54 }}>{r.remote}</TableCell>
                  <TableCell className="py-0 ps-4.5 tabular-nums">{r.count}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </Card>
    </details>
  )
}

function DockerControlCard({ systemId, ex }: { systemId: string; ex: any }) {
  const [msg, setMsg] = useState("")
  const isAdmin = !!localStorage.getItem("jwt_token")
  if (!isAdmin || !(ex.containers || []).length) return null
  const docker = async (container: string, action: string) => {
    const res = await fetch("/api/extras/docker/command", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${localStorage.getItem("jwt_token")}` },
      body: JSON.stringify({ server_id: systemId, container, action }),
    })
    setMsg(res.ok ? `${action} ${container}: queued` : `${action} ${container}: failed (${res.status})`)
  }
  return (
    <details className="group">
      <summary className="cursor-pointer list-none rounded-full bg-muted px-5 py-3 font-bold text-sm">Docker Control</summary>
      <Card className="px-3 py-5 sm:py-6 sm:px-6 mt-3">
        <CardHeader className="p-0 mb-4">
          <CardTitle>Docker Control</CardTitle>
          <CardDescription>{msg || "Start, stop, or restart containers"}</CardDescription>
        </CardHeader>
        <div className="border rounded-md overflow-auto">
          <Table>
            <TableHeader><TableRow>
              <TableHead className="px-2">Name</TableHead><TableHead className="px-2">Status</TableHead>
              <TableHead className="px-2">Actions</TableHead>
            </TableRow></TableHeader>
            <TableBody>
              {ex.containers.map((c: any) => (
                <TableRow key={c.name}>
                  <TableCell className="py-0 ps-4.5 font-medium" style={{ height: 54 }}>{c.name}</TableCell>
                  <TableCell className="py-0 ps-4.5">{c.status}</TableCell>
                  <TableCell className="py-0 ps-4.5">
                    <div className="flex gap-2">
                      {["start", "stop", "restart"].map((a) => (
                        <Button key={a} variant="outline" size="sm" onClick={() => docker(c.name, a)}>
                          {a[0].toUpperCase() + a.slice(1)}
                        </Button>
                      ))}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </Card>
    </details>
  )
}

// Tuya smart-plug power (monitor-only, reported by the server agent).
//
// Honesty rules: the Tuya cloud can freeze on one value for a long time
// while still answering. So the card shows when the value last CHANGED
// (from per-minute history, hours=3), flags it frozen after 5 minutes
// without a change, and the chart only draws points where the value
// actually changed — the line breaks instead of faking a flat reading.
// No variation is ever invented.
const FROZEN_AFTER_MS = 5 * 60_000
const sameW = (a: number, b: number) => Math.abs(a - b) < 0.05

export const PowerSection = memo(function PowerSection({ systemId }: { systemId: string }) {
  const ex = useExtras(systemId)
  return <PowerCard systemId={systemId} power={ex?.power} />
})

const PowerCard = memo(function PowerCard({ systemId, power }: { systemId: string; power: any }) {
  const [range, setRange] = useState<3 | 24>(3)
  const [hist3, setHist3] = useState<any>(null)
  const [hist24, setHist24] = useState<any>(null)
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    let cancelled = false
    const load = (hours: number, set: (d: any) => void) =>
      fetch(`/api/power/history?server_id=${encodeURIComponent(systemId)}&hours=${hours}`)
        .then(async (r) => {
          if (!r.ok) return null
          const d = await r.json()
          // home detail vs D1 aggregate: header first, then JSON source field
          d.source = normalizeHistorySource(r.headers.get("X-History-Source") ?? d.source) ?? d.source
          recordHistorySource("power", d.source)
          return d
        })
        .then((d) => {
          if (cancelled || !d || !(d.points?.length || d.latest)) return
          set((prev: any) => (prev && prev.source === d.source && JSON.stringify(prev.points) === JSON.stringify(d.points) && prev.latest?.updated_at === d.latest?.updated_at ? prev : d))
        })
        .catch(() => {})
    const loadAll = () => { load(3, setHist3); if (range === 24) load(24, setHist24) }
    loadAll()
    const t = setInterval(loadAll, 60_000)
    const tick = setInterval(() => setNow(Date.now()), 10_000)
    return () => { cancelled = true; clearInterval(t); clearInterval(tick) }
  }, [systemId, range])

  const hist = range === 24 ? hist24 ?? hist3 : hist3
  // newest reading wins: extras prop refreshes every 30s, history every 60s
  const latest = [power, hist3?.latest, hist24?.latest].filter(Boolean)
    .sort((a: any, b: any) => (b.updated_at || 0) - (a.updated_at || 0))[0]
  if (!latest) return null

  // --- when did the value last change? (per-minute points, hours=3) ---
  const pts3 = (hist3?.points || []).filter((p: any) => p.power_w != null)
  let lastChangeTs: number | null = null
  for (let i = pts3.length - 1; i > 0; i--) {
    if (!sameW(pts3[i].power_w, pts3[i - 1].power_w)) { lastChangeTs = pts3[i].ts; break }
  }
  // a newer live reading that differs from history counts as a change now
  const lastPt = pts3.at(-1)
  if (latest.power_w != null && lastPt && !sameW(latest.power_w, lastPt.power_w) && latest.updated_at)
    lastChangeTs = Math.max(lastChangeTs ?? 0, latest.updated_at)
  const frozenForMs = lastChangeTs != null ? now - lastChangeTs : pts3.length ? now - pts3[0].ts : null
  const frozen = frozenForMs != null && frozenForMs > FROZEN_AFTER_MS
  const hhmm = (ts: number) => new Date(ts).toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit" })
  const ago = (ms: number) => {
    const m = Math.floor(ms / 60_000)
    if (m < 1) return "baru saja"
    if (m < 90) return `${m} mnt lalu`
    const h = Math.floor(m / 60)
    return h < 48 ? `${h} jam ${m % 60} mnt lalu` : `${Math.floor(h / 24)} hari lalu`
  }

  const ageS = latest.updated_at ? Math.max(0, Math.round((now - latest.updated_at) / 1000)) : null
  const dataStale = ageS != null && ageS > 150
  const sum = hist?.summary || hist3?.summary || {}
  const fmtIdr = (v: any) => (v == null ? "-" : `Rp${Number(v).toLocaleString("id-ID")}`)

  // --- honest chart: only change points, line breaks over frozen/gap spans ---
  const pts = (hist?.points || []).filter((p: any) => p.power_w != null)
  const bucketMs = hist?.bucket_ms || (range === 3 ? 60_000 : 8 * 60_000)
  const t0 = now - range * 3600_000
  const max = Math.max(50, Math.ceil(Math.max(10, ...pts.map((p: any) => p.power_w)) / 10) * 10)
  const X = (ts: number) => Math.min(100, Math.max(0, ((ts - t0) / (range * 3600_000)) * 100))
  const Y = (w: number) => 36 - (w / max) * 32
  // collapse runs of identical values to their first point
  const changes: { ts: number; w: number }[] = []
  for (const p of pts) {
    const prev = changes.at(-1)
    if (!prev || !sameW(p.power_w, prev.w)) changes.push({ ts: p.ts, w: p.power_w })
  }
  // connect consecutive change points only when the span between them is
  // short enough that the value was really being reported (not frozen/gap)
  const maxSpan = Math.max(FROZEN_AFTER_MS, bucketMs * 3)
  const segments: string[] = []
  const dotIdx = new Set<number>()
  for (let i = 1; i < changes.length; i++) {
    const a = changes[i - 1], b = changes[i]
    if (b.ts - a.ts <= maxSpan) {
      segments.push(`${X(a.ts)},${Y(a.w)} ${X(b.ts)},${Y(b.w)}`)
    } else {
      dotIdx.add(i - 1); dotIdx.add(i)
    }
  }
  if (changes.length) { dotIdx.add(0); dotIdx.add(changes.length - 1) }
  const lastChange = changes.at(-1)

  return (
    <Card className="px-3 py-5 sm:py-6 sm:px-6 min-w-0">
      <CardHeader className="p-0 mb-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <CardTitle>Power · Smart Plug {latest.plug_name || ""}</CardTitle>
            <CardDescription>
              {latest.online === false ? "Plug offline" : latest.switch_on === false ? "Plug mati (switch off)" : "Listrik terhubung"}
              {ageS != null && (
                <span className={dataStale ? "font-bold text-destructive" : ""}>
                  {" · data "}{ago(ageS * 1000)}{dataStale ? " (macet?)" : ""}
                </span>
              )}
              {" · pantau saja, tanpa kontrol on/off"}
            </CardDescription>
            {normalizeHistorySource(hist?.source) === "d1-fallback" && (
              <span
                className="mt-1.5 inline-flex items-center gap-1.5 rounded-full bg-[var(--m3e-tertiary-container)] px-2.5 py-1 text-[11px] font-bold leading-none text-[var(--m3e-on-tertiary-container)]"
                role="status"
              >
                <span className="size-1.5 rounded-full bg-current" aria-hidden="true" />
                History detail offline — menampilkan ringkasan
              </span>
            )}
          </div>
          <div className="flex rounded-full bg-muted p-1 text-xs font-bold" role="group" aria-label="Rentang grafik daya">
            {([3, 24] as const).map((h) => (
              <button
                key={h}
                onClick={() => setRange(h)}
                aria-pressed={range === h}
                className={cn("rounded-full px-3 py-1.5 transition-colors", range === h ? "bg-secondary text-secondary-foreground" : "text-muted-foreground")}
              >
                {h} jam
              </button>
            ))}
          </div>
        </div>
      </CardHeader>
      <div className="flex flex-wrap gap-x-8 gap-y-3 tabular-nums">
        <div>
          <div className={cn("text-3xl font-extrabold", frozen && "opacity-60")}>{latest.power_w ?? "-"} W</div>
          <div className="text-xs opacity-70">Daya sekarang</div>
        </div>
        <div><div className="text-xl font-bold">{latest.voltage_v ?? "-"} V</div><div className="text-xs opacity-70">Tegangan</div></div>
        <div><div className="text-xl font-bold">{latest.current_ma ?? "-"} mA</div><div className="text-xs opacity-70">Arus</div></div>
        <div><div className="text-xl font-bold">{sum.kwh_24h ?? "-"} kWh</div><div className="text-xs opacity-70">Estimasi 24 jam</div></div>
        <div><div className="text-xl font-bold">{sum.kwh_30d ?? "-"} kWh</div><div className="text-xs opacity-70">Estimasi 30 hari · {fmtIdr(sum.cost_30d_idr)}</div></div>
      </div>
      {frozenForMs != null && (
        <div
          className={cn(
            "mt-3 flex max-w-full items-start gap-x-2 rounded-3xl px-3.5 py-2 text-xs font-bold leading-snug",
            frozen ? "bg-[var(--m3e-error-container)] text-destructive" : "bg-[var(--m3e-tertiary-container)] text-[var(--m3e-on-tertiary-container)]"
          )}
          role="status"
        >
          <span className={cn("mt-1 size-2 shrink-0 rounded-full", frozen ? "bg-destructive" : "bg-current")} aria-hidden="true" />
          <span className="min-w-0">
          {lastChangeTs != null
            ? <>Nilai terakhir berubah {ago(frozenForMs)} ({hhmm(lastChangeTs)}){frozen ? " · beku, cloud Tuya tidak mengirim nilai baru" : ""}</>
            : <>Nilai tidak berubah sejak {hhmm(pts3[0].ts)} (≥{ago(frozenForMs).replace(" lalu", "")}){frozen ? " · beku, cloud Tuya tidak mengirim nilai baru" : ""}</>}
          </span>
        </div>
      )}
      {pts.length > 1 && (
        <div className="relative mt-4 h-24 w-full" role="img" aria-label={`Grafik daya ${range} jam, titik hanya saat nilai berubah`}>
          <svg viewBox="0 0 100 40" preserveAspectRatio="none" className="absolute inset-0 h-full w-full" aria-hidden="true">
            {[10, 20, 30].map((y) => (
              <line key={y} x1="0" x2="100" y1={y} y2={y} stroke="var(--border)" strokeWidth="1" strokeDasharray="3 3" vectorEffect="non-scaling-stroke" />
            ))}
            {segments.map((s, i) => (
              <polyline key={i} points={s} fill="none" stroke="var(--chart-3)" strokeWidth="2" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
            ))}
          </svg>
          {changes.filter((_, i) => dotIdx.has(i)).map((c, i) => (
            <span
              key={i}
              aria-hidden="true"
              className="absolute size-[6px] -translate-x-1/2 -translate-y-1/2 rounded-full border-2"
              style={{
                left: `${X(c.ts)}%`,
                top: `${(Y(c.w) / 40) * 100}%`,
                borderColor: "var(--chart-3)",
                background: frozen && c === lastChange ? "var(--card)" : "var(--chart-3)",
              }}
            />
          ))}
        </div>
      )}
      <div className="mt-1 text-xs opacity-70 tabular-nums">
        Daya {range} jam (maks {Math.round(max)} W) · titik = nilai berubah, garis putus saat beku/tidak ada data · biaya estimasi tarif Rp{Number(sum.tariff_idr_per_kwh || 1445).toLocaleString("id-ID")}/kWh
      </div>
    </Card>
  )
})
