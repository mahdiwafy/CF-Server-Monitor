import { t } from "@lingui/core/macro"
import {
	type ColumnDef,
	type ColumnFiltersState,
	type Row,
	type Table as TableType,
	flexRender,
	getCoreRowModel,
	getFilteredRowModel,
	getPaginationRowModel,
	getSortedRowModel,
	useReactTable,
} from "@tanstack/react-table"
import {
	Activity,
	Box,
	Clock,
	HardDrive,
	BinaryIcon,
	RotateCwIcon,
	LoaderCircleIcon,
	CheckCircle2Icon,
	XCircleIcon,
	ArrowLeftRightIcon,
	MoreHorizontalIcon,
	RefreshCwIcon,
	ServerIcon,
	Trash2Icon,
} from "lucide-react"
import { Card, CardHeader, CardTitle, CardDescription } from "@/components/ui/card"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { DataTablePagination, usePagination } from "@/components/ui/data-table-pagination"
import {
	sortableHeader,
	TableFilterInput,
	TableSettingsMenu,
	useTableSettings,
} from "@/components/ui/data-table-settings"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { isReadOnlyUser, pb } from "@/lib/api"
import type { SmartDeviceRecord, SmartAttribute } from "@/types"
import {
	formatBytes,
	toFixedFloat,
	formatTemperature,
	cn,
	secondsToString,
	hourWithSeconds,
	formatShortDate,
	formatNumber,
	matchesTableFilter,
} from "@/lib/utils"
import { Trans } from "@lingui/react/macro"
import { useStore } from "@nanostores/react"
import { $allSystemsById } from "@/lib/stores"
import { ThermometerIcon } from "@/components/ui/icons"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Separator } from "@/components/ui/separator"
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { memo, useCallback, useMemo, useEffect, useState } from "react"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"

// Column definition for S.M.A.R.T. attributes table
export const smartColumns: ColumnDef<SmartAttribute>[] = [
	{
		accessorKey: "id",
		header: "ID",
	},
	{
		accessorFn: (row) => row.n,
		header: "Name",
	},
	{
		accessorFn: (row) => {
			if (!row.rs && (row.n === "DataUnitsWritten" || row.n === "DataUnitsRead")) {
				return formatDataUnits(Number(row.rv ?? 0))
			}
			return row.rs || row.rv?.toString()
		},
		header: "Value",
	},
	{
		accessorKey: "v",
		header: "Normalized",
	},
	{
		accessorKey: "w",
		header: "Worst",
	},
	{
		accessorKey: "t",
		header: "Threshold",
	},
	{
		// accessorFn: (row) => row.wf,
		accessorKey: "wf",
		header: "Failing",
	},
]

// Function to format capacity display
function formatCapacity(bytes: number): string {
	const { value, unit } = formatBytes(bytes)
	return `${toFixedFloat(value, value >= 10 ? 1 : 2)} ${unit}`
}

// Function to format NVMe data units
// (1 unit = 1000 * 512 bytes) as a human-readable size
function formatDataUnits(units: number): string {
	return formatCapacity(units * 1000 * 512)
}

const SMART_DEVICE_FIELDS = "id,system,name,model,state,capacity,temp,type,hours,cycles,updated"

export const createColumns = (): ColumnDef<SmartDeviceRecord>[] => [
	{
		id: "system",
		meta: { label: () => t`System`, Icon: ServerIcon },
		accessorFn: (record) => record.system,
		sortingFn: (a, b) => {
			const allSystems = $allSystemsById.get()
			const systemNameA = allSystems[a.original.system]?.name ?? ""
			const systemNameB = allSystems[b.original.system]?.name ?? ""
			return systemNameA.localeCompare(systemNameB)
		},
		header: sortableHeader,
		cell: ({ getValue }) => {
			const allSystems = useStore($allSystemsById)
			return <div className="ms-1.5 max-w-44 truncate">{allSystems[getValue() as string]?.name ?? ""}</div>
		},
	},
	{
		accessorKey: "name",
		meta: { label: () => t`Device`, Icon: HardDrive },
		enableHiding: false,
		sortingFn: (a, b) => a.original.name.localeCompare(b.original.name),
		header: sortableHeader,
		cell: ({ getValue }) => (
			<div className="font-medium ms-1 max-w-44 truncate" title={getValue() as string}>
				{getValue() as string}
			</div>
		),
	},
	{
		accessorKey: "model",
		meta: { label: () => t({ message: "Model", comment: "Device model" }), Icon: Box },
		sortingFn: (a, b) => a.original.model.localeCompare(b.original.model),
		header: sortableHeader,
		cell: ({ getValue }) => (
			<div className="ms-1 max-w-44 truncate" title={getValue() as string}>
				{getValue() as string}
			</div>
		),
	},
	{
		accessorKey: "capacity",
		meta: { label: () => t`Capacity`, Icon: BinaryIcon },
		invertSorting: true,
		header: sortableHeader,
		cell: ({ getValue }) => <span className="ms-1">{formatCapacity(getValue() as number)}</span>,
	},
	{
		accessorKey: "state",
		meta: { label: () => t`Status`, Icon: Activity },
		header: sortableHeader,
		cell: ({ getValue }) => {
			const status = getValue() as string
			return (
				<Badge className="ms-1" variant={status === "PASSED" ? "success" : status === "FAILED" ? "danger" : "warning"}>
					{status}
				</Badge>
			)
		},
	},
	{
		accessorKey: "type",
		meta: { label: () => t`Type`, Icon: ArrowLeftRightIcon },
		sortingFn: (a, b) => a.original.type.localeCompare(b.original.type),
		header: sortableHeader,
		cell: ({ getValue }) => (
			<Badge variant="outline" className="ms-1 uppercase">
				{getValue() as string}
			</Badge>
		),
	},
	{
		accessorKey: "hours",
		meta: { label: () => t({ message: "Power On", comment: "Power On Time" }), Icon: Clock },
		invertSorting: true,
		header: sortableHeader,
		cell: ({ getValue }) => {
			const hours = getValue() as number | undefined
			// hours is stored as 0 when the device doesn't report it (e.g. eMMC, mdraid)
			if (!hours) {
				return <div className="text-sm text-muted-foreground ms-1">N/A</div>
			}
			const seconds = hours * 3600
			return (
				<div className="text-sm ms-1">
					<div>{secondsToString(seconds, "hour")}</div>
					<div className="text-muted-foreground text-xs">{secondsToString(seconds, "day")}</div>
				</div>
			)
		},
	},
	{
		accessorKey: "cycles",
		meta: { label: () => t({ message: "Cycles", comment: "Power Cycles" }), Icon: RotateCwIcon },
		invertSorting: true,
		header: sortableHeader,
		cell: ({ getValue }) => {
			const cycles = getValue() as number | undefined
			if (!cycles) {
				return <div className="text-muted-foreground ms-1">N/A</div>
			}
			return <span className="ms-1">{formatNumber(cycles)}</span>
		},
	},
	{
		accessorKey: "temp",
		meta: { label: () => t`Temp`, Icon: ThermometerIcon },
		invertSorting: true,
		header: sortableHeader,
		cell: ({ getValue }) => {
			const temp = getValue() as number | null | undefined
			if (!temp) {
				return <div className="text-muted-foreground ms-1">N/A</div>
			}
			const { value, unit } = formatTemperature(temp)
			return <span className="ms-1">{`${value} ${unit}`}</span>
		},
	},
	// {
	// 	accessorKey: "serial",
	// 	sortingFn: (a, b) => a.original.serial.localeCompare(b.original.serial),
	// 	header: ({ column }) => <HeaderButton column={column} name={t`Serial Number`} Icon={HashIcon} />,
	// 	cell: ({ getValue }) => <span className="ms-1.5">{getValue() as string}</span>,
	// },
	// {
	// 	accessorKey: "firmware",
	// 	sortingFn: (a, b) => a.original.firmware.localeCompare(b.original.firmware),
	// 	header: ({ column }) => <HeaderButton column={column} name={t`Firmware`} Icon={CpuIcon} />,
	// 	cell: ({ getValue }) => <span className="ms-1.5">{getValue() as string}</span>,
	// },
	{
		id: "updated",
		meta: { label: () => t`Updated`, Icon: Clock },
		invertSorting: true,
		accessorFn: (record) => record.updated,
		header: sortableHeader,
		cell: ({ getValue }) => {
			const timestamp = getValue() as string
			// if today, use hourWithSeconds, otherwise use formatShortDate
			const formatter =
				new Date(timestamp).toDateString() === new Date().toDateString() ? hourWithSeconds : formatShortDate
			return <span className="ms-1 tabular-nums">{formatter(timestamp)}</span>
		},
	},
]


export default function DisksTable({ systemId }: { systemId?: string }) {
	const [columnFilters, setColumnFilters] = useState<ColumnFiltersState>([])
	const [rowSelection, setRowSelection] = useState({})
	const [smartDevices, setSmartDevices] = useState<SmartDeviceRecord[] | undefined>(undefined)
	const [activeDiskId, setActiveDiskId] = useState<string | null>(null)
	const [sheetOpen, setSheetOpen] = useState(false)
	const [rowActionState, setRowActionState] = useState<{ type: "refresh" | "delete"; id: string } | null>(null)
	const [globalFilter, setGlobalFilter] = useState("")
	const { pagination, onPaginationChange, resetPageIndex } = usePagination()
	const tableSettings = useTableSettings({
		colsKey: "smartCols",
		sortKey: systemId ? "smartSortModeSystem" : "smartSortMode",
		defaultSort: [{ id: systemId ? "name" : "system", desc: false }],
		onSortingChange: resetPageIndex,
	})

	// duplicate the devices to test with more rows
	// if (
	// 	smartDevices?.length &&
	// 	smartDevices.length < 50 &&
	// 	typeof window !== "undefined" &&
	// 	window.location.hostname === "localhost"
	// ) {
	// 	setSmartDevices([...smartDevices, ...smartDevices, ...smartDevices])
	// }

	const openSheet = (disk: SmartDeviceRecord) => {
		setActiveDiskId(disk.id)
		setSheetOpen(true)
	}

	// Fetch smart devices
	useEffect(() => {
		const controller = new AbortController()

		pb.collection<SmartDeviceRecord>("smart_devices")
			.getFullList({
				filter: systemId ? pb.filter("system = {:system}", { system: systemId }) : undefined,
				fields: SMART_DEVICE_FIELDS,
				signal: controller.signal,
			})
			.then(setSmartDevices)
			.catch((err) => {
				if (!err.isAbort) {
					setSmartDevices([])
				}
			})

		return () => controller.abort()
	}, [systemId])

	// Subscribe to updates
	useEffect(() => {
		let disposed = false
		let unsubscribe: (() => void) | undefined
		const pbOptions = systemId
			? { fields: SMART_DEVICE_FIELDS, filter: pb.filter("system = {:system}", { system: systemId }) }
			: { fields: SMART_DEVICE_FIELDS }

		;(async () => {
			try {
				unsubscribe = await pb.collection("smart_devices").subscribe(
					"*",
					(event) => {
						const record = event.record as SmartDeviceRecord
						setSmartDevices((currentDevices) => {
							const devices = currentDevices ?? []
							const matchesSystemScope = !systemId || record.system === systemId

							if (event.action === "delete") {
								return devices.filter((device) => device.id !== record.id)
							}

							if (!matchesSystemScope) {
								// Record moved out of scope; ensure it disappears locally.
								return devices.filter((device) => device.id !== record.id)
							}

							const existingIndex = devices.findIndex((device) => device.id === record.id)
							if (existingIndex === -1) {
								return [record, ...devices]
							}

							const next = [...devices]
							next[existingIndex] = record
							return next
						})
					},
					pbOptions
				)
				// the component may unmount before subscribe() resolves
				if (disposed) unsubscribe()
			} catch (error) {
				console.error("Failed to subscribe to SMART device updates:", error)
			}
		})()

		return () => {
			disposed = true
			unsubscribe?.()
		}
	}, [systemId])

	const handleRowRefresh = useCallback(async (disk: SmartDeviceRecord) => {
		if (!disk.system) return
		setRowActionState({ type: "refresh", id: disk.id })
		try {
			await pb.send("/api/beszel/smart/refresh", {
				method: "POST",
				query: { system: disk.system },
			})
		} catch (error) {
			console.error("Failed to refresh SMART device:", error)
		} finally {
			setRowActionState((state) => (state?.id === disk.id ? null : state))
		}
	}, [])

	const handleDeleteDevice = useCallback(async (disk: SmartDeviceRecord) => {
		setRowActionState({ type: "delete", id: disk.id })
		try {
			await pb.collection("smart_devices").delete(disk.id)
			// setSmartDevices((current) => current?.filter((device) => device.id !== disk.id))
		} catch (error) {
			console.error("Failed to delete SMART device:", error)
		} finally {
			setRowActionState((state) => (state?.id === disk.id ? null : state))
		}
	}, [])

	const actionColumn = useMemo<ColumnDef<SmartDeviceRecord>>(
		() => ({
			id: "actions",
			enableSorting: false,
			enableHiding: false,
			header: () => (
				<span className="sr-only">
					<Trans>Actions</Trans>
				</span>
			),
			cell: ({ row }) => {
				const disk = row.original
				const isRowRefreshing = rowActionState?.id === disk.id && rowActionState.type === "refresh"
				const isRowDeleting = rowActionState?.id === disk.id && rowActionState.type === "delete"

				return (
					<div className="flex justify-end">
						<DropdownMenu>
							<DropdownMenuTrigger asChild>
								<Button
									variant="ghost"
									size="icon"
									className="size-10"
									onClick={(event) => event.stopPropagation()}
									onMouseDown={(event) => event.stopPropagation()}
								>
									<span className="sr-only">
										<Trans>Open menu</Trans>
									</span>
									<MoreHorizontalIcon className="w-5" />
								</Button>
							</DropdownMenuTrigger>
							<DropdownMenuContent align="end" onClick={(event) => event.stopPropagation()}>
								<DropdownMenuItem
									onClick={(event) => {
										event.stopPropagation()
										handleRowRefresh(disk)
									}}
									disabled={isRowRefreshing || isRowDeleting}
								>
									<RefreshCwIcon className={cn("me-2.5 size-4", isRowRefreshing && "animate-spin")} />
									<Trans>Refresh</Trans>
								</DropdownMenuItem>
								<DropdownMenuSeparator />
								<DropdownMenuItem
									onClick={(event) => {
										event.stopPropagation()
										handleDeleteDevice(disk)
									}}
									disabled={isRowDeleting}
								>
									<Trash2Icon className="me-2.5 size-4" />
									<Trans>Delete</Trans>
								</DropdownMenuItem>
							</DropdownMenuContent>
						</DropdownMenu>
					</div>
				)
			},
		}),
		[handleRowRefresh, handleDeleteDevice, rowActionState]
	)

	// Filter columns based on whether systemId is provided
	const tableColumns = useMemo(() => {
		const columns = createColumns()
		const baseColumns = systemId ? columns.filter((col) => col.id !== "system") : columns
		return isReadOnlyUser() ? baseColumns : [...baseColumns, actionColumn]
	}, [systemId, actionColumn])

	const table = useReactTable({
		data: smartDevices || ([] as SmartDeviceRecord[]),
		columns: tableColumns,
		onSortingChange: tableSettings.onSortingChange,
		onColumnVisibilityChange: tableSettings.onColumnVisibilityChange,
		onColumnFiltersChange: setColumnFilters,
		getCoreRowModel: getCoreRowModel(),
		getSortedRowModel: getSortedRowModel(),
		getFilteredRowModel: getFilteredRowModel(),
		getPaginationRowModel: getPaginationRowModel(),
		autoResetPageIndex: false,
		onPaginationChange,
		onRowSelectionChange: setRowSelection,
		state: {
			sorting: tableSettings.sorting,
			columnVisibility: tableSettings.columnVisibility,
			columnFilters,
			rowSelection,
			globalFilter,
			pagination,
		},
		onGlobalFilterChange: (value) => {
			setGlobalFilter(value)
			resetPageIndex()
		},
		globalFilterFn: (row, _columnId, filterValue) => {
			const disk = row.original
			return matchesTableFilter(
				filterValue,
				$allSystemsById.get()[disk.system]?.name,
				disk.name,
				disk.model,
				disk.state,
				disk.type
			)
		},
	})
	const rows = table.getRowModel().rows
	const visibleColumns = table.getVisibleLeafColumns()

	// Hide the table on system pages if there's no data, but always show on global page
	if (systemId && !smartDevices?.length && !columnFilters.length) {
		return null
	}

	return (
		<div>
			<Card className="@container w-full px-3 py-5 sm:py-6 sm:px-6">
				<CardHeader className="p-0 mb-3 sm:mb-4">
					<div className="grid md:flex gap-x-5 gap-y-3 w-full items-end">
						<div className="px-2 sm:px-1">
							<CardTitle className="mb-2">S.M.A.R.T.</CardTitle>
							<CardDescription className="flex">
								<Trans>Click on a device to view more information.</Trans>
							</CardDescription>
						</div>
						<div className="flex gap-2 ms-auto w-full md:w-auto">
							<TableFilterInput value={globalFilter} onChange={table.setGlobalFilter} />
							<TableSettingsMenu table={table} />
						</div>
					</div>
				</CardHeader>
				<SmartDevicesTable
					table={table}
					rows={rows}
					colLength={visibleColumns.length}
					visibleColumnsKey={visibleColumns.map((column) => column.id).join(",")}
					data={smartDevices}
					openSheet={openSheet}
				/>
				<DataTablePagination table={table} showSelected={false} />
			</Card>
			<DiskSheet diskId={activeDiskId} open={sheetOpen} onOpenChange={setSheetOpen} />
		</div>
	)
}

const SmartDevicesTable = memo(function SmartDevicesTable({
	table,
	rows,
	colLength,
	visibleColumnsKey,
	data,
	openSheet,
}: {
	table: TableType<SmartDeviceRecord>
	rows: Row<SmartDeviceRecord>[]
	colLength: number
	visibleColumnsKey: string
	data: SmartDeviceRecord[] | undefined
	openSheet: (disk: SmartDeviceRecord) => void
}) {
	return (
		<div className="max-w-full relative overflow-auto rounded-md border">
			<table className="w-full text-sm text-nowrap">
				<SmartTableHead table={table} />
				<TableBody>
					{rows.length ? (
						rows.map((row) => (
							<SmartDeviceTableRow
								key={row.id}
								row={row}
								openSheet={openSheet}
								visibleColumnsKey={visibleColumnsKey}
							/>
						))
					) : (
						<TableRow>
							<TableCell colSpan={colLength} className="h-37 text-center pointer-events-none">
								{data ? (
									<Trans>No results.</Trans>
								) : (
									<LoaderCircleIcon className="animate-spin size-10 opacity-60 mx-auto" />
								)}
							</TableCell>
						</TableRow>
					)}
				</TableBody>
			</table>
		</div>
	)
})

function SmartTableHead({ table }: { table: TableType<SmartDeviceRecord> }) {
	return (
		<TableHeader className="sticky top-0 z-50 w-full border-b-2">
			{table.getHeaderGroups().map((headerGroup) => (
				<TableRow key={headerGroup.id}>
					{headerGroup.headers.map((header) => (
						<TableHead key={header.id} className="px-2">
							{header.isPlaceholder ? null : flexRender(header.column.columnDef.header, header.getContext())}
						</TableHead>
					))}
				</TableRow>
			))}
		</TableHeader>
	)
}

const SmartDeviceTableRow = memo(function SmartDeviceTableRow({
	row,
	openSheet,
	visibleColumnsKey: _visibleColumnsKey,
}: {
	row: Row<SmartDeviceRecord>
	openSheet: (disk: SmartDeviceRecord) => void
	// Column visibility doesn't change the row object identity, so this prop exists only
	// to force a re-render (and a fresh row.getVisibleCells() read) when columns are toggled.
	visibleColumnsKey: string
}) {
	return (
		<TableRow
			data-state={row.getIsSelected() && "selected"}
			className="cursor-pointer"
			onClick={() => openSheet(row.original)}
		>
			{row.getVisibleCells().map((cell) => (
				<TableCell
					key={cell.id}
					className="md:ps-5 py-0"
					style={{
						height: 65,
					}}
				>
					{flexRender(cell.column.columnDef.cell, cell.getContext())}
				</TableCell>
			))}
		</TableRow>
	)
})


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
		<div className="rounded-md border p-3 shrink-0">
			<div className="text-sm font-medium mb-1">Temperature / Wear history</div>
			<svg viewBox="0 0 100 32" className="w-full h-10" preserveAspectRatio="none">
				<polyline points={line((h) => h.temp_c ?? 0)} fill="none" stroke="#eab308" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
				<polyline points={line((h) => h.wear_pct ?? 0)} fill="none" stroke="#af57db" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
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

function SmartSummary({ disk }: { disk: any }) {
	if (!disk) return null
	const wear = disk.wear ?? null
	const remaining = wear != null ? Math.max(0, 100 - wear) : null
	const daily: any[] = disk.daily || []
	const lastDays = daily.slice(-14)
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
		<div className="rounded-md border p-3 shrink-0 space-y-3 overflow-y-auto">
			<div className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-2">
				{stats.map(([k, v]) => (
					<div key={k}>
						<div className="text-xs text-muted-foreground">{k}</div>
						<div className="text-sm font-medium tabular-nums">{v}</div>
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
			{lastDays.length > 0 && (
				<div>
					<div className="text-sm font-medium mb-1">Wear per hari</div>
					<div className="flex items-end gap-1 h-14">
						{lastDays.map((d) => (
							<div key={d.day_ts} className="flex-1 flex flex-col items-center gap-1 min-w-0"
								title={`${new Date(d.day_ts).toLocaleDateString()} · wear ${d.wear_pct ?? "—"}% · TBW ${fmtTB(d.tbw_bytes)} · TBR ${fmtTB(d.tbr_bytes)}`}>
								<div className="w-full rounded-sm bg-[#af57db]/70" style={{ height: `${Math.max(4, Math.min(100, d.wear_pct ?? 0)) * 0.4}px` }} />
								<div className="text-[10px] text-muted-foreground tabular-nums">{d.wear_pct ?? "—"}%</div>
								<div className="text-[10px] text-muted-foreground">{new Date(d.day_ts).getDate()}/{new Date(d.day_ts).getMonth() + 1}</div>
							</div>
						))}
					</div>
				</div>
			)}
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
		<div className="rounded-md border p-3 shrink-0">
			<div className="text-sm font-medium mb-1">TBW / TBR per jam (GB/jam)</div>
			<svg viewBox="0 0 100 32" className="w-full h-14" preserveAspectRatio="none">
				<polyline points={line((d) => d.write)} fill="none" stroke="#af57db" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
				<polyline points={line((d) => d.read)} fill="none" stroke="#2662d9" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
			</svg>
			<div className="text-xs text-muted-foreground tabular-nums">
				<span className="text-[#af57db]">■</span> tulis {last.write.toFixed(2)} GB/jam ·{" "}
				<span className="text-[#2662d9]">■</span> baca {last.read.toFixed(2)} GB/jam · {deltas.length} titik jam terakhir
			</div>
		</div>
	)
}

function DiskSheet({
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
			<SheetContent className="w-full sm:max-w-220 gap-0">
				<SheetHeader className="mb-0 border-b">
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
				<div className="flex-1 overflow-hidden p-4 flex flex-col gap-4">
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
								<div className="rounded-md border min-h-0 flex flex-col">
									<Table>
										<TableHeader className="sticky top-0 z-10">
											{table.getHeaderGroups().map((headerGroup) => (
												<TableRow key={headerGroup.id}>
													{headerGroup.headers.map((header) => (
														<TableHead key={header.id}>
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
															<TableCell key={cell.id}>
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
