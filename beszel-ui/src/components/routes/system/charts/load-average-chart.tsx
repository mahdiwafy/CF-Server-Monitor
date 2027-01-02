import { t } from "@lingui/core/macro"
import type { ChartData } from "@/types"
import { ChartCard } from "../chart-card"
import LineChartDefault from "@/components/charts/line-chart"
import { decimalString, toFixedFloat } from "@/lib/utils"

export function LoadAverageChart({
	chartData,
	grid,
	dataEmpty,
}: {
	chartData: ChartData
	grid: boolean
	dataEmpty: boolean
}) {
	const { major, minor } = chartData.agentVersion
	if (major === 0 && minor <= 12) {
		return null
	}
	return (
		<ChartCard empty={dataEmpty} grid={grid} title={t`Load Average`} description={t`System load averages over time`}>
			<LineChartDefault
				chartData={chartData}
				contentFormatter={(item) => decimalString(item.value)}
				tickFormatter={(value) => {
					return String(toFixedFloat(value, 2))
				}}
				dataPoints={[
					{
						label: t({ message: `1 min`, comment: "Load average" }),
						color: "var(--chart-4)",
						dataKey: ({ stats }) => stats?.la?.[0],
					},
					{
						label: t({ message: `5 min`, comment: "Load average" }),
						color: "var(--chart-1)",
						dataKey: ({ stats }) => stats?.la?.[1],
					},
					{
						label: t({ message: `15 min`, comment: "Load average" }),
						color: "var(--chart-3)",
						dataKey: ({ stats }) => stats?.la?.[2],
					},
				]}
			></LineChartDefault>
		</ChartCard>
	)
}
