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
	ArrowLeftRightIcon,
	MoreHorizontalIcon,
	RefreshCwIcon,
	ServerIcon,
	Trash2Icon,
} from "lucide-react"
import { Card, CardHeader, CardTitle, CardDescription } from "@/components/ui/card"
import { DataTablePagination, usePagination } from "@/components/ui/data-table-pagination"
import {
	sortableHeader,
	TableFilterInput,
	TableSettingsMenu,
	useTableSettings,
} from "@/components/ui/data-table-settings"
import { TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { isReadOnlyUser, pb } from "@/lib/api"
import type { SmartDeviceRecord } from "@/types"
import {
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
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { memo, useCallback, useMemo, useEffect, useState } from "react"
import { DiskSheet } from "./smart-sheet"
import { formatCapacity } from "./smart-columns"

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
			<table className="w-full text-sm">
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
						<TableHead key={header.id} className="px-2" data-col-id={header.column.id}>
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
					data-col-id={cell.column.id}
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


