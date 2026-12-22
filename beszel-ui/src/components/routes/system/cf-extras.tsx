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
    fetch(`/api/extras?server_id=${encodeURIComponent(systemId)}`)
      .then((r) => r.json())
      .then((d) => { if (!cancelled) setEx((d.servers || []).find((s: any) => s.id === systemId) || d.servers?.[0]) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [systemId])
  if (!ex) return null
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
        <Card className="px-3 py-5 sm:py-6 sm:px-6">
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
      )}
      {isAdmin && (ex.containers || []).length > 0 && (
        <Card className="px-3 py-5 sm:py-6 sm:px-6">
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
      )}
    </>
  )
}
