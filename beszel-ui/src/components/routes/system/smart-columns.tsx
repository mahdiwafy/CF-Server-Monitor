import type { ColumnDef } from "@tanstack/react-table"
import type { SmartAttribute } from "@/types"
import { formatBytes, toFixedFloat } from "@/lib/utils"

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
export function formatCapacity(bytes: number): string {
	const { value, unit } = formatBytes(bytes)
	return `${toFixedFloat(value, value >= 10 ? 1 : 2)} ${unit}`
}

// Function to format NVMe data units
// (1 unit = 1000 * 512 bytes) as a human-readable size
function formatDataUnits(units: number): string {
	return formatCapacity(units * 1000 * 512)
}

