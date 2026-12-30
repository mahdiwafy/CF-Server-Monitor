import { useStore } from "@nanostores/react"
import { HistoryIcon } from "lucide-react"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { $chartTime, setChartTimeFromUser } from "@/lib/stores"
import { chartTimeData, cn } from "@/lib/utils"
import type { ChartTimes, SemVer } from "@/types"
import { memo } from "react"

export default memo(function ChartTimeSelect({
	className,
	agentVersion: _agentVersion,
	chartTimeStore = $chartTime,
	allowRealtime = true,
}: {
	className?: string
	agentVersion: SemVer
	chartTimeStore?: typeof $chartTime
	allowRealtime?: boolean
}) {
	const chartTime = useStore(chartTimeStore)

	// remove chart times that are not supported by the system agent version
	// CF agent reports realtime regardless of its version string, so the
	// Beszel minVersion gate does not apply here; 1m is always selectable.
	const availableChartTimes = Object.entries(chartTimeData).filter(([value]) => {
		if (value === "1m" && !allowRealtime) {
			return false
		}
		return true
	})

	return (
		<Select defaultValue="1m" value={chartTime} onValueChange={(value: ChartTimes) => (chartTimeStore === $chartTime ? setChartTimeFromUser(value) : chartTimeStore.set(value))}>
			<SelectTrigger className={cn(className, "relative ps-10 pe-5")}>
				<HistoryIcon className="h-4 w-4 absolute start-4 top-1/2 -translate-y-1/2 opacity-85" />
				<SelectValue />
			</SelectTrigger>
			<SelectContent>
				{availableChartTimes.map(([value, { label }]) => (
					<SelectItem key={value} value={value}>
						{label()}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	)
})
