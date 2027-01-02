// Fork-only sections (top processes, connections, Docker control) rendered
// with Beszel's own Card/Table components so they match the shell 1:1.
import { useEffect, useState } from "react"
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Button } from "@/components/ui/button"

export default function CfExtras({ systemId }: { systemId: string }) {
  const [ex, setEx] = useState<any>(null)
  const [msg, setMsg] = useState("")
  const isAdmin = !!localStorage.getItem("jwt_token")
  useEffect(() => {
    let cancelled = false
    const load = () => fetch(`/api/extras?server_id=${encodeURIComponent(systemId)}`)
      .then((r) => r.json())
      .then((d) => { if (!cancelled) setEx((d.servers || []).find((s: any) => s.id === systemId) || d.servers?.[0]) })
      .catch(() => {})
    load()
    const t = setInterval(load, 30_000)
    return () => { cancelled = true; clearInterval(t) }
  }, [systemId])
  if (!ex) return <div className="m3e-skeleton min-h-64" aria-hidden="true" />
  const docker = async (container: string, action: string) => {
    const res = await fetch("/api/extras/docker/command", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${localStorage.getItem("jwt_token")}` },
      body: JSON.stringify({ server_id: systemId, container, action }),
    })
    setMsg(res.ok ? `${action} ${container}: queued` : `${action} ${container}: failed (${res.status})`)
  }
  const procs = [...(ex.top_cpu || [])]
  return (
    <>
      <PowerCard systemId={systemId} power={ex.power} />
      {procs.length > 0 && (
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
      )}
      {ex.connections && (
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
      )}
      {isAdmin && (ex.containers || []).length > 0 && (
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
      )}
    </>
  )
}

// Tuya smart-plug power (monitor-only). Latest value arrives with extras
// (refreshed every 30s by CfExtras); 24h history + kWh estimate poll every
// 60s. Newest reading wins so the card never looks frozen.
function PowerCard({ systemId, power }: { systemId: string; power: any }) {
  const [hist, setHist] = useState<any>(null)
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    let cancelled = false
    const load = () => fetch(`/api/power/history?server_id=${encodeURIComponent(systemId)}&hours=24`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (!cancelled && d) setHist(d) })
      .catch(() => {})
    load()
    const t = setInterval(load, 60_000)
    const tick = setInterval(() => setNow(Date.now()), 5_000)
    return () => { cancelled = true; clearInterval(t); clearInterval(tick) }
  }, [systemId])
  // newest reading wins: extras prop refreshes every 30s, history every 60s
  const latest = [power, hist?.latest].filter(Boolean)
    .sort((a: any, b: any) => (b.updated_at || 0) - (a.updated_at || 0))[0]
  if (!latest) return null
  const pts = (hist?.points || []).filter((p: any) => p.power_w != null)
  const max = Math.max(10, ...pts.map((p: any) => p.power_w))
  const xy = pts.map((p: any, i: number) =>
    `${(i / Math.max(1, pts.length - 1)) * 100},${36 - (p.power_w / max) * 32}`)
  const line = xy.join(" ")
  const area = pts.length > 1 ? `0,40 ${line} 100,40` : ""
  const ageS = latest.updated_at ? Math.max(0, Math.round((now - latest.updated_at) / 1000)) : null
  const fresh = ageS == null ? "" : ageS < 10 ? "baru saja" : ageS < 90 ? `${ageS} dtk lalu` : `${Math.round(ageS / 60)} mnt lalu`
  const stale = ageS != null && ageS > 150
  const sum = hist?.summary || {}
  const fmtIdr = (v: any) => v == null ? "-" : `Rp${Number(v).toLocaleString("id-ID")}`
  return (
    <Card className="px-3 py-5 sm:py-6 sm:px-6 min-w-0">
      <CardHeader className="p-0 mb-4">
        <CardTitle>Power · Smart Plug {latest.plug_name || ""}</CardTitle>
        <CardDescription>
          {latest.online === false ? "Plug offline" : latest.switch_on === false ? "Plug mati (switch off)" : "Listrik terhubung"}
          {fresh && <span className={stale ? "font-bold text-destructive" : ""}> · data {fresh}{stale ? " (macet?)" : ""}</span>}
          {" · pantau saja, tanpa kontrol on/off"}
        </CardDescription>
      </CardHeader>
      <div className="flex flex-wrap gap-x-8 gap-y-3 tabular-nums">
        <div><div className="text-3xl font-extrabold">{latest.power_w ?? "-"} W</div><div className="text-xs opacity-70">Daya sekarang</div></div>
        <div><div className="text-xl font-bold">{latest.voltage_v ?? "-"} V</div><div className="text-xs opacity-70">Tegangan</div></div>
        <div><div className="text-xl font-bold">{latest.current_ma ?? "-"} mA</div><div className="text-xs opacity-70">Arus</div></div>
        <div><div className="text-xl font-bold">{sum.kwh_24h ?? "-"} kWh</div><div className="text-xs opacity-70">Estimasi 24 jam</div></div>
        <div><div className="text-xl font-bold">{sum.kwh_30d ?? "-"} kWh</div><div className="text-xs opacity-70">Estimasi 30 hari · {fmtIdr(sum.cost_30d_idr)}</div></div>
      </div>
      {pts.length > 1 && (
        <svg viewBox="0 0 100 40" preserveAspectRatio="none" className="mt-4 h-24 w-full" role="img" aria-label="Grafik daya 24 jam">
          {[10, 20, 30].map((y) => (
            <line key={y} x1="0" x2="100" y1={y} y2={y} stroke="var(--border)" strokeWidth="1" strokeDasharray="3 3" vectorEffect="non-scaling-stroke" />
          ))}
          <polygon points={area} fill="var(--chart-3)" fillOpacity="0.32" stroke="none" />
          <polyline points={line} fill="none" stroke="var(--chart-3)" strokeWidth="2" vectorEffect="non-scaling-stroke" />
        </svg>
      )}
      <div className="mt-1 text-xs opacity-70 tabular-nums">Daya 24 jam (maks {Math.round(max)} W) · biaya estimasi tarif Rp{Number(sum.tariff_idr_per_kwh || 1445).toLocaleString("id-ID")}/kWh</div>
    </Card>
  )
}
