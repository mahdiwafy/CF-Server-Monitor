import { useEffect, useMemo, useState } from "react"
import { flexRender, getCoreRowModel, useReactTable } from "@tanstack/react-table"
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip as RechartsTooltip, XAxis, YAxis } from "recharts"
import { CheckCircle2Icon, LoaderCircleIcon, XCircleIcon } from "lucide-react"
import { Trans } from "@lingui/react/macro"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Separator } from "@/components/ui/separator"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { pb } from "@/lib/api"
import type { SmartAttribute, SmartDeviceRecord } from "@/types"
import { smartColumns, formatCapacity } from "./smart-columns"

function SmartSparkline({ history }: { history?: { ts: number; temp_c?: number; wear_pct?: number }[] }) {
	const pts = (history || []).filter((h) => h.temp_c != null)
	if (pts.length < 2) return null
	const line = (get: (h: (typeof pts)[number]) => number) => {
		const vals = pts.map(get)
		const min = Math.min(...vals)
		const max = Math.max(...vals)
		const range = max - min || 1
		return vals.map((v, i) => `${(i / (vals.length - 1)) * 100},${28 - ((v - min) / range) * 24}`).join(" ")
	}
	return (
		<div className="rounded-3xl border p-4 shrink-0">
			<div className="text-sm font-medium mb-1">Temperature / Wear history</div>
			<svg viewBox="0 0 100 32" className="w-full h-10" preserveAspectRatio="none">
				<polyline points={line((h) => h.temp_c ?? 0)} fill="none" stroke="var(--chart-3)" strokeWidth="2" vectorEffect="non-scaling-stroke" />
				<polyline points={line((h) => h.wear_pct ?? 0)} fill="none" stroke="var(--chart-4)" strokeWidth="2" vectorEffect="non-scaling-stroke" />
			</svg>
			<div className="text-xs text-muted-foreground tabular-nums">
				{pts.at(-1)?.temp_c}°C · wear {pts.at(-1)?.wear_pct ?? 0}% · {pts.length} points
			</div>
		</div>
	)
}

const IMPORTANT_ATTRS: Record<number, { label: string; explain: string }> = {
	5: { label: "Reallocated sectors", explain: "Sektor rusak yang sudah dipindah ke cadangan. Di atas 0 = disk mulai aus, pantau kenaikannya." },
	187: { label: "Uncorrectable errors", explain: "Error baca yang tidak bisa diperbaiki. Di atas 0 = tanda bahaya data." },
	197: { label: "Pending sectors", explain: "Sektor yang menunggu dipindah karena gagal dibaca. Di atas 0 = waspada." },
	198: { label: "Offline uncorrectable", explain: "Sektor rusak terdeteksi saat self-test offline. Di atas 0 = tanda bahaya." },
	199: { label: "CRC errors", explain: "Error transfer data, biasanya kabel/konektor SATA, bukan disknya." },
	231: { label: "Wear / life left", explain: "Persentase umur SSD terpakai (raw) / sisa umur (value). Makin tinggi wear, makin dekat akhir umur." },
	233: { label: "Media wearout", explain: "Indikator keausan media SSD dari pabrikan." },
	241: { label: "Total LBAs written", explain: "Total data ditulis sepanjang umur disk (dasar TBW)." },
	242: { label: "Total LBAs read", explain: "Total data dibaca sepanjang umur disk (dasar TBR)." },
}

function fmtTB(bytes?: number | null) {
	if (bytes == null || !Number.isFinite(bytes)) return "—"
	return `${(bytes / 1e12).toFixed(2)} TB`
}


function WearChart({ daily }: { daily: any[] }) {
	const data = (daily || [])
		.filter((d) => d.wear_pct != null)
		.map((d) => ({
			ts: d.day_ts,
			date: `${new Date(d.day_ts).getDate()}/${new Date(d.day_ts).getMonth() + 1}`,
			fullDate: new Date(d.day_ts).toLocaleDateString("id-ID", { day: "numeric", month: "short", year: "numeric" }),
			wear: d.wear_pct,
			tbw: d.tbw_bytes,
			tbr: d.tbr_bytes,
		}))
	if (!data.length) return null
	const vals = data.map((d) => d.wear)
	const lo = Math.max(0, Math.floor(Math.min(...vals)) - 2)
	const hi = Math.min(100, Math.ceil(Math.max(...vals)) + 2)
	return (
		<div className="min-w-0">
			<div className="text-sm font-medium mb-1">Wear per hari</div>
			<div className="h-40 w-full min-w-0">
				<ResponsiveContainer width="100%" height="100%">
					<AreaChart data={data} margin={{ top: 6, right: 6, bottom: 0, left: -18 }}>
						<CartesianGrid vertical={false} strokeDasharray="3 3" />
						<XAxis dataKey="date" tick={{ fontSize: 12 }} tickLine={false} axisLine={false} minTickGap={24} />
						<YAxis domain={[lo, hi]} tick={{ fontSize: 12 }} tickLine={false} axisLine={false} tickFormatter={(v: number) => `${v}%`} width={52} />
						<RechartsTooltip
							content={({ active, payload }: any) => {
								if (!active || !payload?.length) return null
								const d = payload[0].payload
								return (
									<div className="rounded-[12.8px] border bg-background px-3 py-2 text-xs shadow-md tabular-nums">
										<div className="font-medium mb-1">{d.fullDate}</div>
										<div><span style={{ color: "var(--chart-4)" }}>■</span> Wear {d.wear}%</div>
										<div className="text-muted-foreground">TBW {fmtTB(d.tbw)} · TBR {fmtTB(d.tbr)}</div>
									</div>
								)
							}}
						/>
						<Area type="monotoneX" dataKey="wear" name="Wear" stroke="var(--chart-4)" fill="var(--chart-4)" fillOpacity={0.32} strokeWidth={2} isAnimationActive={false} dot={data.length <= 31 ? { r: 2.5 } : false} activeDot={{ r: 4 }} />
					</AreaChart>
				</ResponsiveContainer>
			</div>
			<div className="text-xs text-muted-foreground tabular-nums">
				{data.length} hari data · terakhir {data[data.length - 1].wear}% ({data[data.length - 1].fullDate})
			</div>
		</div>
	)
}

function SmartSummary({ disk }: { disk: any }) {
	if (!disk) return null
	const wear = disk.wear ?? null
	const remaining = wear != null ? Math.max(0, 100 - wear) : null
	const daily: any[] = disk.daily || []
	// write rate from daily TBW deltas (last up-to-7 day span with data)
	let writePerDay: number | null = null
	const withTbw = daily.filter((d) => d.tbw_bytes != null)
	if (withTbw.length >= 2) {
		const first = withTbw[Math.max(0, withTbw.length - 8)]
		const last = withTbw[withTbw.length - 1]
		const days = (last.day_ts - first.day_ts) / 86400000
		if (days > 0 && last.tbw_bytes >= first.tbw_bytes) writePerDay = (last.tbw_bytes - first.tbw_bytes) / days
	}
	const warn =
		disk.state !== "PASSED" || (disk.reallocated ?? 0) > 0 || (disk.pending ?? 0) > 0 ||
		(disk.uncorrectable ?? 0) > 0 || (wear ?? 0) >= 90 || (disk.temp ?? 0) >= 60
	const stats: [string, string][] = [
		["Status", warn ? "⚠️ Peringatan" : "✅ Sehat"],
		["Suhu", disk.temp ? `${disk.temp}°C` : "—"],
		["Wear terpakai", wear != null ? `${wear}%` : "—"],
		["Sisa umur", remaining != null ? `${remaining}%` : "—"],
		["Power-on", disk.hours ? `${disk.hours.toLocaleString()} jam (${(disk.hours / 24 / 365).toFixed(1)} thn)` : "—"],
		["Power cycles", disk.cycles ? disk.cycles.toLocaleString() : "—"],
		["TBW (total ditulis)", fmtTB(disk.tbwBytes)],
		["TBR (total dibaca)", fmtTB(disk.tbrBytes)],
		["Laju tulis", writePerDay != null ? `${(writePerDay / 1e9).toFixed(1)} GB/hari` : "data belum cukup"],
		["Interface", [disk.interface, disk.formFactor].filter(Boolean).join(" · ") || "—"],
	]
	const important = (disk.attributes || []).filter((a: any) => IMPORTANT_ATTRS[a.id])
	return (
		<div className="rounded-3xl border p-4 shrink-0 space-y-3 min-w-0">
			<div className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-2">
				{stats.map(([k, v]) => (
					<div key={k}>
						<div className="text-xs text-muted-foreground">{k}</div>
						<div className="text-sm font-medium tabular-nums break-words">{v}</div>
					</div>
				))}
			</div>
			{important.length > 0 && (
				<div className="space-y-1.5">
					<div className="text-sm font-medium">Atribut penting</div>
					{important.map((a: any) => {
						const info = IMPORTANT_ATTRS[a.id]
						const bad = [5, 187, 197, 198].includes(a.id) && Number(a.rv) > 0
						return (
							<div key={a.id} className={`text-xs leading-relaxed ${bad ? "text-red-600 dark:text-red-400" : ""}`}>
								<span className="font-medium">{info.label}: {a.rv}</span>
								<span className="text-muted-foreground"> — {info.explain}</span>
							</div>
						)
					})}
				</div>
			)}
			<WearChart daily={daily} />
		</div>
	)
}

function TbChart({ history }: { history?: any[] }) {
	const pts = (history || []).filter((h) => h.tbw_bytes != null || h.tbr_bytes != null)
	if (pts.length < 2) {
		return (
			<div className="rounded-md border p-3 shrink-0 text-xs text-muted-foreground">
				Grafik TBW/TBR per jam: data mulai terkumpul (titik pertama tersimpan per jam).
			</div>
		)
	}
	// Delta GB per hour between consecutive hourly points (rate is readable;
	// cumulative TBW line would look flat).
	const deltas = pts.slice(1).map((h, i) => {
		const prev = pts[i]
		const dtH = Math.max((h.ts - prev.ts) / 3600000, 0.01)
		return {
			ts: h.ts,
			write: h.tbw_bytes != null && prev.tbw_bytes != null && h.tbw_bytes >= prev.tbw_bytes ? (h.tbw_bytes - prev.tbw_bytes) / 1e9 / dtH : 0,
			read: h.tbr_bytes != null && prev.tbr_bytes != null && h.tbr_bytes >= prev.tbr_bytes ? (h.tbr_bytes - prev.tbr_bytes) / 1e9 / dtH : 0,
		}
	}).slice(-48)
	const max = Math.max(...deltas.flatMap((d) => [d.write, d.read]), 0.001)
	const line = (get: (d: (typeof deltas)[number]) => number) =>
		deltas.map((d, i) => `${(i / Math.max(deltas.length - 1, 1)) * 100},${30 - (get(d) / max) * 26}`).join(" ")
	const last = deltas[deltas.length - 1]
	return (
		<div className="rounded-3xl border p-4 shrink-0">
			<div className="text-sm font-medium mb-1">TBW / TBR per jam (GB/jam)</div>
			<svg viewBox="0 0 100 32" className="w-full h-14" preserveAspectRatio="none">
				<polyline points={line((d) => d.write)} fill="none" stroke="var(--chart-4)" strokeWidth="2" vectorEffect="non-scaling-stroke" />
				<polyline points={line((d) => d.read)} fill="none" stroke="var(--chart-1)" strokeWidth="2" vectorEffect="non-scaling-stroke" />
			</svg>
			<div className="text-xs text-muted-foreground tabular-nums">
				<span style={{ color: "var(--chart-4)" }}>■</span> tulis {last.write.toFixed(2)} GB/jam ·{" "}
				<span className="text-[#2662d9]">■</span> baca {last.read.toFixed(2)} GB/jam · {deltas.length} titik jam terakhir
			</div>
		</div>
	)
}

export function DiskSheet({
	diskId,
	open,
	onOpenChange,
}: {
	diskId: string | null
	open: boolean
	onOpenChange: (open: boolean) => void
}) {
	const [disk, setDisk] = useState<SmartDeviceRecord | null>(null)
	const [isLoading, setIsLoading] = useState(false)

	// Fetch full device record (including attributes) when sheet opens
	useEffect(() => {
		if (!diskId) {
			setDisk(null)
			return
		}
		// Only fetch when opening, not when closing (keeps data visible during close animation)
		if (!open) return
		setIsLoading(true)
		pb.collection<SmartDeviceRecord>("smart_devices")
			.getOne(diskId)
			.then(setDisk)
			.catch(() => setDisk(null))
			.finally(() => setIsLoading(false))
	}, [open, diskId])

	const smartAttributes = disk?.attributes || []

	// Find all attributes where when failed is not empty
	const failedAttributes = smartAttributes.filter((attr) => attr.wf && attr.wf.trim() !== "")

	// Filter columns to only show those that have values in at least one row
	const visibleColumns = useMemo(() => {
		return smartColumns.filter((column) => {
			const accessorKey = "accessorKey" in column ? (column.accessorKey as keyof SmartAttribute | undefined) : undefined
			if (!accessorKey) {
				return true
			}
			// Check if any row has a non-empty value for this column
			return smartAttributes.some((attr) => {
				return attr[accessorKey] !== undefined
			})
		})
	}, [smartAttributes])

	const table = useReactTable({
		data: smartAttributes,
		columns: visibleColumns,
		getCoreRowModel: getCoreRowModel(),
	})

	const unknown = "Unknown"
	const deviceName = disk?.name || unknown
	const model = disk?.model || unknown
	const capacity = disk?.capacity ? formatCapacity(disk.capacity) : unknown
	const serialNumber = disk?.serial
	const firmwareVersion = disk?.firmware
	const status = disk?.state || unknown

	return (
		<Sheet open={open} onOpenChange={onOpenChange}>
			<SheetContent className="w-full max-w-full h-dvh sm:max-w-220 gap-0">
				<SheetHeader className="mb-0 border-b pe-12 shrink-0">
					<SheetTitle>
						<Trans>S.M.A.R.T. Details</Trans> - {deviceName}
					</SheetTitle>
					<SheetDescription className="flex flex-wrap items-center gap-x-2 gap-y-1">
						{model}
						<Separator orientation="vertical" className="h-2.5 bg-muted-foreground opacity-70" />
						{capacity}
						{serialNumber && (
							<>
								<Separator orientation="vertical" className="h-2.5 bg-muted-foreground opacity-70" />
								<Tooltip>
									<TooltipTrigger asChild>
										<span>{serialNumber}</span>
									</TooltipTrigger>
									<TooltipContent>
										<Trans>Serial Number</Trans>
									</TooltipContent>
								</Tooltip>
							</>
						)}
						{firmwareVersion && (
							<>
								<Separator orientation="vertical" className="h-2.5 bg-muted-foreground opacity-70" />
								<Tooltip>
									<TooltipTrigger asChild>
										<span>{firmwareVersion}</span>
									</TooltipTrigger>
									<TooltipContent>
										<Trans>Firmware</Trans>
									</TooltipContent>
								</Tooltip>
							</>
						)}
					</SheetDescription>
				</SheetHeader>
				<div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden p-3 sm:p-4 flex flex-col gap-3 sm:gap-4">
					{isLoading ? (
						<div className="flex justify-center py-8">
							<LoaderCircleIcon className="animate-spin size-10 opacity-60" />
						</div>
					) : (
						<>
							<Alert className="pb-3 shrink-0">
								{status === "PASSED" ? <CheckCircle2Icon className="size-4" /> : <XCircleIcon className="size-4" />}
								<AlertTitle>
									<Trans>S.M.A.R.T. Self-Test</Trans>: {status}
								</AlertTitle>
								{failedAttributes.length > 0 && (
									<AlertDescription>
										<Trans>Failed Attributes:</Trans> {failedAttributes.map((attr) => attr.n).join(", ")}
									</AlertDescription>
								)}
							</Alert>
							<SmartSummary disk={disk} />
							<TbChart history={(disk as any)?.history} />
							<SmartSparkline history={(disk as { history?: { ts: number; temp_c?: number; wear_pct?: number }[] } | null)?.history} />
							{smartAttributes.length > 0 ? (
								<div className="rounded-md border shrink-0 overflow-hidden">
									<Table>
										<TableHeader className="sticky top-0 z-10">
											{table.getHeaderGroups().map((headerGroup) => (
												<TableRow key={headerGroup.id}>
													{headerGroup.headers.map((header) => (
														<TableHead key={header.id} className={`px-2 sm:px-4 ${["v","w","t","wf"].includes(header.column.id) ? "hidden sm:table-cell" : ""}`}>
															{header.isPlaceholder
																? null
																: flexRender(header.column.columnDef.header, header.getContext())}
														</TableHead>
													))}
												</TableRow>
											))}
										</TableHeader>
										<TableBody>
											{table.getRowModel().rows.map((row) => {
												// Check if the attribute is failed
												const isFailedAttribute = row.original.wf && row.original.wf.trim() !== ""

												return (
													<TableRow key={row.id} className={isFailedAttribute ? "text-red-600 dark:text-red-400" : ""}>
														{row.getVisibleCells().map((cell) => (
															<TableCell key={cell.id} className={`px-2 py-2.5 sm:p-4 break-words ${["v","w","t","wf"].includes(cell.column.id) ? "hidden sm:table-cell" : ""} ${cell.column.id === "n" ? "whitespace-normal" : "tabular-nums"}`}>
																{flexRender(cell.column.columnDef.cell, cell.getContext())}
															</TableCell>
														))}
													</TableRow>
												)
											})}
										</TableBody>
									</Table>
								</div>
							) : (
								<div className="text-center py-8 text-muted-foreground">
									<Trans>No S.M.A.R.T. attributes available for this device.</Trans>
								</div>
							)}
						</>
					)}
				</div>
			</SheetContent>
		</Sheet>
	)
}
