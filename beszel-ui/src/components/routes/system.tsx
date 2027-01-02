import { memo, useState } from "react"
import { compareSemVer, parseSemVer, supportsNetworkMonitors } from "@/lib/utils"
import { SystemStatus } from "@/lib/enums"
import type { GPUData } from "@/types"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import InfoBar from "./system/info-bar"
import { useSystemData } from "./system/use-system-data"
import { CpuChart, ContainerCpuChart } from "./system/charts/cpu-charts"
import { MemoryChart, ContainerMemoryChart, SwapChart } from "./system/charts/memory-charts"
import { RootDiskCharts, ExtraFsCharts } from "./system/charts/disk-charts"
import { ZfsCharts } from "./system/charts/storage-pool-charts"
import { BandwidthChart, ContainerNetworkChart } from "./system/charts/network-charts"
import { TemperatureChart, FanChart, BatteryChart } from "./system/charts/sensor-charts"
import { NetworkErrorsChart } from "./system/charts/network-errors-chart"
import { WiFiChart } from "./system/charts/wifi-chart"
import { TcpConnectionsChart } from "./system/charts/tcp-connections-chart"
import { GpuPowerChart, GpuCharts } from "./system/charts/gpu-charts"
import { ProxmoxCharts } from "./system/charts/proxmox-charts"
import {
	LazyContainersTable,
	LazyNetworkMonitorsTable,
	LazyPackageUpdatesTable,
	LazyProxmoxTable,
	LazySmartTable,
	LazySystemdTable,
	LazyZfsTable,
	ProxmoxTable,
	SystemdTable,
} from "./system/lazy-tables"
import { LoadAverageChart } from "./system/charts/load-average-chart"
import { AppWindowIcon, ContainerIcon, HardDriveIcon, LayoutDashboardIcon, ListTreeIcon, NetworkIcon, PackageIcon, TerminalSquareIcon } from "lucide-react"
import { GpuIcon, ProxmoxIcon } from "../ui/icons"
import ContainersTable from "../containers-table/containers-table"
import CfExtras, { ConnectionsSection, DockerControlSection, PowerSection, ProcessesSection } from "./system/cf-extras"
import HistorySourceBanner from "./system/history-source-banner"
import { cn } from "@/lib/utils"

const SEMVER_0_14_0 = parseSemVer("0.14.0")
const SEMVER_0_15_0 = parseSemVer("0.15.0")

export default memo(function SystemDetail({ id }: { id: string }) {
	const systemData = useSystemData(id)

	const {
		system,
		systemStats,
		containerData,
		chartData,
		containerChartConfigs,
		pveData,
		details,
		grid,
		setGrid,
		displayMode,
		setDisplayMode,
		chartSync,
		setChartSync,
		activeTab,
		setActiveTab,
		mountedTabs,
		tabsRef,
		maxValues,
		isLongerChart,
		showMax,
		dataEmpty,
		isPodman,
		lastGpus,
		hasGpuData,
		hasGpuEnginesData,
		hasGpuPowerData,
	} = systemData

	// extra margin to add to bottom of page, specifically for temperature chart,
	// where the tooltip can go past the bottom of the page if lots of sensors
	const [pageBottomExtraMargin, setPageBottomExtraMargin] = useState(0)
	// sub-section inside the Aplikasi category (segmented control)
	const [appSegRaw, setAppSeg] = useState<string | null>(null)

	if (!system.id) {
		return null
	}

	// system info hints let tabs and charts render before stats load, avoiding layout shift
	// cn[1] also counts crashed containers, which can be the only ones left
	const hasContainers = !!system.info.cn?.[0] || !!system.info.cn?.[1] || containerData.length > 0
	const maybeHasSmartData = compareSemVer(chartData.agentVersion, SEMVER_0_15_0) >= 0
	const hasContainersTable = hasContainers && compareSemVer(chartData.agentVersion, SEMVER_0_14_0) >= 0
	const hasSystemd = system.info.sv
	const os = details?.os ?? system.info.os
	const hasGpu = system.info.g !== undefined || hasGpuData || hasGpuPowerData
	const hasProxmox = pveData.length > 0 || !!system.info?.pvc
	const hasZfs = Object.keys(systemStats.at(-1)?.stats?.z ?? {}).length > 0
	const hasNetworkMonitors = supportsNetworkMonitors(system)
	// Counts key the table so it refetches the list only after a new check. The last
	// known counts stay visible while the system is offline. pu[2] counts apt packages
	// held back by phasing, which are not in the total.
	const pu = system.info.pu
	const packageUpdates = pu && (pu[0] || pu[2]) ? pu.join(",") : ""

	// Device navigation is grouped into at most five thumb-reachable
	// categories in a floating bottom toolbar:
	//   Ringkasan   core charts + power + update summary
	//   Jaringan    bandwidth/errors/wifi/tcp + monitors + connections
	//   Penyimpanan disk charts + extra fs + ZFS + SMART
	//   Aplikasi    segmented: Containers / Services / Proses / Updates
	//   GPU|Proxmox fifth item only when present; if both exist Proxmox
	//               takes the slot and GPU charts join Ringkasan (compute).
	const fifth = hasProxmox ? "proxmox" : hasGpu ? "gpu" : null
	const gpuInSummary = hasGpu && hasProxmox
	const categories = [
		{ key: "ringkasan", label: "Ringkasan", Icon: LayoutDashboardIcon },
		{ key: "jaringan", label: "Jaringan", Icon: NetworkIcon },
		{ key: "penyimpanan", label: "Penyimpanan", Icon: HardDriveIcon },
		{ key: "aplikasi", label: "Aplikasi", Icon: AppWindowIcon },
		...(fifth === "proxmox"
			? [{ key: "proxmox", label: "Proxmox", Icon: ProxmoxIcon }]
			: fifth === "gpu"
				? [{ key: "gpu", label: "GPU", Icon: GpuIcon }]
				: []),
	]
	// keep tabsRef in sync for keyboard navigation
	tabsRef.current = categories.map((c) => c.key)
	const appSegments = [
		...(hasContainers ? [{ key: "containers", label: "Containers", Icon: ContainerIcon }] : []),
		...(hasSystemd ? [{ key: "services", label: "Services", Icon: TerminalSquareIcon }] : []),
		{ key: "proses", label: "Proses", Icon: ListTreeIcon },
		...(packageUpdates ? [{ key: "updates", label: "Updates", Icon: PackageIcon }] : []),
	]
	const appSeg = appSegments.some((s) => s.key === appSegRaw) ? appSegRaw : appSegments[0].key

	// shared chart props
	const coreProps = { chartData, grid, dataEmpty, showMax, isLongerChart, maxValues }

	function defaultLayout() {
		return (
			<>
				{/* main charts */}
				<div className="grid xl:grid-cols-2 gap-4">
					<CpuChart {...coreProps} />

					{hasContainers && (
						<ContainerCpuChart
							chartData={chartData}
							grid={grid}
							dataEmpty={dataEmpty}
							isPodman={isPodman}
							cpuConfig={containerChartConfigs.cpu}
						/>
					)}

					<div className="grid xl:col-span-2 xl:grid-cols-2 gap-4">
						<MemoryChart {...coreProps} />
						<SwapChart chartData={chartData} grid={grid} dataEmpty={dataEmpty} systemStats={systemStats} />
					</div>

					{hasContainers && (
						<ContainerMemoryChart
							chartData={chartData}
							grid={grid}
							dataEmpty={dataEmpty}
							isPodman={isPodman}
							memoryConfig={containerChartConfigs.memory}
						/>
					)}

					<RootDiskCharts systemData={systemData} />

					<BandwidthChart {...coreProps} systemStats={systemStats} />

					{hasContainers && (
						<ContainerNetworkChart
							chartData={chartData}
							grid={grid}
							dataEmpty={dataEmpty}
							isPodman={isPodman}
							networkConfig={containerChartConfigs.network}
						/>
					)}

					<NetworkErrorsChart chartData={chartData} grid={grid} dataEmpty={dataEmpty} os={os} />

					<TcpConnectionsChart chartData={chartData} grid={grid} dataEmpty={dataEmpty} />

					<LoadAverageChart chartData={chartData} grid={grid} dataEmpty={dataEmpty} />

					<TemperatureChart {...coreProps} />

					<FanChart {...coreProps} />

					<BatteryChart system={system} {...coreProps} />
					<WiFiChart system={system} {...coreProps} />

					{hasGpuPowerData && <GpuPowerChart chartData={chartData} grid={grid} dataEmpty={dataEmpty} />}
				</div>

				{pveData.length > 0 && (
					<div className="grid xl:grid-cols-2 gap-4">
						<ProxmoxCharts systemData={systemData} />
					</div>
				)}

				{hasGpuData && lastGpus && (
					<GpuCharts
						chartData={chartData}
						grid={grid}
						dataEmpty={dataEmpty}
						lastGpus={lastGpus as Record<string, GPUData>}
						hasGpuEnginesData={hasGpuEnginesData}
					/>
				)}

				<ExtraFsCharts systemData={systemData} />

				{hasZfs && <ZfsCharts systemData={systemData} />}

				{hasZfs && <LazyZfsTable systemId={system.id} />}

				{maybeHasSmartData && <LazySmartTable systemId={system.id} />}

				{hasProxmox && <LazyProxmoxTable systemId={system.id} />}

				{hasContainersTable && <LazyContainersTable systemId={system.id} />}

				{hasSystemd && <LazySystemdTable systemId={system.id} />}

				<CfExtras systemId={system.id} />

				{packageUpdates && (
					<LazyPackageUpdatesTable
						systemId={system.id}
						counts={packageUpdates}
						isOnline={system.status === SystemStatus.Up}
					/>
				)}

				{hasNetworkMonitors && <LazyNetworkMonitorsTable systemId={system.id} />}
			</>
		)
	}

	function tabbedLayout() {
		const gpuCharts = (
			<GpuCharts
				chartData={chartData}
				grid={grid}
				dataEmpty={dataEmpty}
				lastGpus={(lastGpus ?? {}) as Record<string, GPUData>}
				hasGpuEnginesData={hasGpuEnginesData}
			>
				{hasGpuPowerData && <GpuPowerChart chartData={chartData} grid={grid} dataEmpty={dataEmpty} />}
			</GpuCharts>
		)
		return (
			<Tabs value={activeTab} onValueChange={setActiveTab} className="contents">
				<TabsContent value="ringkasan" forceMount className={activeTab === "ringkasan" ? "contents" : "hidden"}>
					<div className="grid xl:grid-cols-2 gap-4">
						<CpuChart {...coreProps} />
						<LoadAverageChart chartData={chartData} grid={grid} dataEmpty={dataEmpty} />
						<MemoryChart {...coreProps} />
						<SwapChart chartData={chartData} grid={grid} dataEmpty={dataEmpty} systemStats={systemStats} />
						<TemperatureChart {...coreProps} setPageBottomExtraMargin={setPageBottomExtraMargin} />
						<FanChart {...coreProps} />
						<BatteryChart system={system} {...coreProps} />
						{pageBottomExtraMargin > 0 && <div style={{ marginBottom: pageBottomExtraMargin }}></div>}
					</div>
					<PowerSection systemId={system.id} />
					{packageUpdates && (
						<button
							onClick={() => { setAppSeg("updates"); setActiveTab("aplikasi") }}
							className="flex w-full items-center gap-3 rounded-full px-5 py-3.5 text-left text-sm font-bold shadow-xs transition-colors hover:brightness-[0.98]"
							style={{ background: "var(--m3e-tertiary-container)", color: "var(--m3e-on-tertiary-container)" }}
						>
							<PackageIcon className="size-5 shrink-0" />
							<span className="min-w-0 flex-1 truncate">{pu?.[0] ?? 0} update paket tersedia</span>
							<span aria-hidden="true">→</span>
						</button>
					)}
					{gpuInSummary && gpuCharts}
				</TabsContent>

				<TabsContent value="jaringan" forceMount className={activeTab === "jaringan" ? "contents" : "hidden"}>
					{mountedTabs.has("jaringan") && (
						<>
							<div className="grid xl:grid-cols-2 gap-4">
								<BandwidthChart {...coreProps} systemStats={systemStats} />
								<NetworkErrorsChart chartData={chartData} grid={grid} dataEmpty={dataEmpty} os={os} />
								<WiFiChart system={system} {...coreProps} />
								<TcpConnectionsChart chartData={chartData} grid={grid} dataEmpty={dataEmpty} />
							</div>
							<ConnectionsSection systemId={system.id} />
							{hasNetworkMonitors && <LazyNetworkMonitorsTable systemId={system.id} />}
						</>
					)}
				</TabsContent>

				<TabsContent value="penyimpanan" forceMount className={activeTab === "penyimpanan" ? "contents" : "hidden"}>
					{mountedTabs.has("penyimpanan") && (
						<>
							<div className="grid xl:grid-cols-2 gap-4">
								<RootDiskCharts systemData={systemData} />
							</div>
							<ExtraFsCharts systemData={systemData} />
							{hasZfs && <ZfsCharts systemData={systemData} />}
							{hasZfs && <LazyZfsTable systemId={system.id} />}
							{maybeHasSmartData && <LazySmartTable systemId={system.id} />}
						</>
					)}
				</TabsContent>

				<TabsContent value="aplikasi" forceMount className={activeTab === "aplikasi" ? "contents" : "hidden"}>
					{mountedTabs.has("aplikasi") && (
						<>
							{appSegments.length > 1 && (
								<div className="flex w-full max-w-xl gap-1 rounded-full p-1.5 shadow-xs" style={{ background: "var(--m3e-surface-container)" }} role="group" aria-label="Bagian aplikasi">
									{appSegments.map(({ key, label, Icon }) => (
										<button
											key={key}
											onClick={() => setAppSeg(key)}
											aria-pressed={appSeg === key}
											className={cn(
												"flex min-w-0 flex-1 items-center justify-center gap-1.5 rounded-full px-1 py-2 text-[11px] font-bold transition-colors sm:px-2 sm:text-sm",
												appSeg === key ? "bg-secondary text-secondary-foreground shadow-xs" : "text-muted-foreground active:bg-secondary/60"
											)}
										>
											<Icon className="hidden size-4 shrink-0 min-[480px]:block" strokeWidth={1.8} />
											<span className="truncate">{label}</span>
										</button>
									))}
								</div>
							)}
							{appSeg === "containers" && hasContainers && (
								<>
									<div className="grid xl:grid-cols-2 gap-4">
										<ContainerCpuChart chartData={chartData} grid={grid} dataEmpty={dataEmpty} isPodman={isPodman} cpuConfig={containerChartConfigs.cpu} />
										<ContainerMemoryChart chartData={chartData} grid={grid} dataEmpty={dataEmpty} isPodman={isPodman} memoryConfig={containerChartConfigs.memory} />
										<ContainerNetworkChart chartData={chartData} grid={grid} dataEmpty={dataEmpty} isPodman={isPodman} networkConfig={containerChartConfigs.network} />
									</div>
									{hasContainersTable && <ContainersTable systemId={system.id} />}
									<DockerControlSection systemId={system.id} />
								</>
							)}
							{appSeg === "services" && hasSystemd && <SystemdTable systemId={system.id} />}
							{appSeg === "proses" && <ProcessesSection systemId={system.id} />}
							{appSeg === "updates" && packageUpdates && (
								<LazyPackageUpdatesTable systemId={system.id} counts={packageUpdates} isOnline={system.status === SystemStatus.Up} />
							)}
						</>
					)}
				</TabsContent>

				{fifth === "gpu" && (
					<TabsContent value="gpu" forceMount className={activeTab === "gpu" ? "contents" : "hidden"}>
						{gpuCharts}
					</TabsContent>
				)}

				{fifth === "proxmox" && (
					<TabsContent value="proxmox" forceMount className={activeTab === "proxmox" ? "contents" : "hidden"}>
						{mountedTabs.has("proxmox") && (
							<>
								{pveData.length > 0 && (
									<div className="grid xl:grid-cols-2 gap-4">
										<ProxmoxCharts systemData={systemData} />
									</div>
								)}
								<ProxmoxTable key={system.id} systemId={system.id} />
							</>
						)}
					</TabsContent>
				)}

				{/* floating bottom toolbar: thumb reach, no horizontal scroll */}
				<TabsList
					aria-label="Kategori perangkat"
					className="cf-bottom-toolbar fixed inset-x-1 bottom-[max(0.75rem,env(safe-area-inset-bottom))] z-40 mx-auto flex h-auto w-auto max-w-xl items-stretch gap-0.5 rounded-full p-1 sm:inset-x-2 sm:gap-1 sm:p-1.5 shadow-xl md:inset-x-0"
					style={{ background: "var(--m3e-surface-container-high)" }}
				>
					{categories.map(({ key, label, Icon }) => (
						<TabsTrigger
							key={key}
							value={key}
							style={{ flex: `${label.length > 9 ? 1.3 : label.length <= 3 ? 0.7 : 1} 1 0%` }}
							className={cn("flex min-w-0 flex-col items-center justify-center gap-0.5 rounded-full px-0.5 py-2 font-bold leading-none text-muted-foreground transition-colors data-[state=active]:bg-secondary data-[state=active]:text-secondary-foreground data-[state=active]:shadow-xs", categories.length > 4 ? "text-[10px] sm:text-[11px]" : "text-[11px]")}
						>
							<Icon className="size-5 shrink-0" strokeWidth={1.8} />
							<span className="max-w-full truncate tracking-tight">{label}</span>
						</TabsTrigger>
					))}
				</TabsList>
			</Tabs>
		)
	}
	return (
		<div className={cn("grid gap-4 overflow-x-clip", displayMode === "tabs" ? "mb-28" : "mb-14")}>
			{/* system info */}
			<InfoBar
				system={system}
				chartData={chartData}
				grid={grid}
				setGrid={setGrid}
				displayMode={displayMode}
				setDisplayMode={setDisplayMode}
				chartSync={chartSync}
				setChartSync={setChartSync}
				details={details}
			/>

			<HistorySourceBanner />

			{displayMode === "tabs" ? tabbedLayout() : defaultLayout()}
		</div>
	)
})
