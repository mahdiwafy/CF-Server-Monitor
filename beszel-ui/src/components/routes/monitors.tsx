import { useLingui } from "@lingui/react/macro"
import { memo, useEffect } from "react"
import NetworkMonitorsTableNew from "@/components/network-monitors-table/network-monitors-table"
import { FooterRepoLink } from "@/components/footer-repo-link"
import { M3ePageHero } from "@/components/m3e-page-hero"
import { useNetworkMonitors } from "@/lib/use-network-monitors"
import { $allSystemsById } from "@/lib/stores"
import { supportsNetworkMonitors } from "@/lib/utils"
import { useStore } from "@nanostores/react"

export default memo(() => {
	const { t } = useLingui()
	const { monitors, isLoading } = useNetworkMonitors({})
	const systems = useStore($allSystemsById)
	const visibleMonitors = monitors.filter((monitor) => {
		const system = systems[monitor.system]
		return !system || supportsNetworkMonitors(system)
	})

	useEffect(() => {
		document.title = `${t`Network Monitors`} / CF Monitor`
	}, [t])

	return (
		<>
			<M3ePageHero title={t`Network Monitors`} subtitle={t`Uptime, latency and service health at a glance`} />
			<NetworkMonitorsTableNew monitors={visibleMonitors} isLoading={isLoading} />
			<FooterRepoLink />
		</>
	)
})
