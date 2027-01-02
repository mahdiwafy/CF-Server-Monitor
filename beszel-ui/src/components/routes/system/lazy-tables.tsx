import { lazy, useRef } from "react"
import { useIntersectionObserver } from "@/lib/use-intersection-observer"
import { cn } from "@/lib/utils"
import { useNetworkMonitors } from "@/lib/use-network-monitors"

const ContainersTable = lazy(() => import("../../containers-table/containers-table"))

export function LazyContainersTable({ systemId }: { systemId: string }) {
	const { isIntersecting, ref } = useIntersectionObserver({ rootMargin: "800px" })
	return (
		<div ref={ref} className={cn(isIntersecting ? "contents" : "m3e-skeleton min-h-96")} aria-hidden={!isIntersecting}>
			{isIntersecting && <ContainersTable systemId={systemId} />}
		</div>
	)
}

export const ProxmoxTable = lazy(() => import("../../proxmox-table/proxmox-table"))

export function LazyProxmoxTable({ systemId }: { systemId: string }) {
	const { isIntersecting, ref } = useIntersectionObserver({ rootMargin: "800px" })
	return (
		<div ref={ref} className={cn(isIntersecting ? "contents" : "m3e-skeleton min-h-96")} aria-hidden={!isIntersecting}>
			{/* key resets the table when navigating directly between systems */}
			{isIntersecting && <ProxmoxTable key={systemId} systemId={systemId} />}
		</div>
	)
}

const SmartTable = lazy(() => import("./smart-table"))

export function LazySmartTable({ systemId }: { systemId: string }) {
	const { isIntersecting, ref } = useIntersectionObserver({ rootMargin: "800px" })
	return (
		<div ref={ref} className={cn(isIntersecting ? "contents" : "m3e-skeleton min-h-96")} aria-hidden={!isIntersecting}>
			{isIntersecting && <SmartTable systemId={systemId} />}
		</div>
	)
}

const ZfsTable = lazy(() => import("./storage-pools-table"))

export function LazyZfsTable({ systemId }: { systemId: string }) {
	const { isIntersecting, ref } = useIntersectionObserver({ rootMargin: "800px" })
	return (
		<div ref={ref} className={cn(isIntersecting ? "contents" : "m3e-skeleton min-h-96")} aria-hidden={!isIntersecting}>
			{isIntersecting && <ZfsTable systemId={systemId} />}
		</div>
	)
}

export const SystemdTable = lazy(() => import("../../systemd-table/systemd-table"))

export function LazySystemdTable({ systemId }: { systemId: string }) {
	const { isIntersecting, ref } = useIntersectionObserver({ rootMargin: "800px" })
	return (
		<div ref={ref} className={cn(isIntersecting ? "contents" : "m3e-skeleton min-h-96")} aria-hidden={!isIntersecting}>
			{isIntersecting && <SystemdTable systemId={systemId} />}
		</div>
	)
}

const PackageUpdatesTable = lazy(() => import("./package-updates-table"))

export function LazyPackageUpdatesTable({
	systemId,
	counts,
	isOnline,
}: {
	systemId: string
	counts: string
	isOnline: boolean
}) {
	const { isIntersecting, ref } = useIntersectionObserver({ rootMargin: "800px" })
	return (
		<div ref={ref} className={cn(isIntersecting ? "contents" : "m3e-skeleton min-h-96")} aria-hidden={!isIntersecting}>
			{isIntersecting && <PackageUpdatesTable systemId={systemId} counts={counts} isOnline={isOnline} />}
		</div>
	)
}

const NetworkMonitorsTable = lazy(() => import("../../network-monitors-table/network-monitors-table"))

export function LazyNetworkMonitorsTable({ systemId }: { systemId: string }) {
	const { isIntersecting, ref } = useIntersectionObserver({ rootMargin: "800px" })
	return (
		<div ref={ref} className={cn(isIntersecting ? "contents" : "m3e-skeleton min-h-96")} aria-hidden={!isIntersecting}>
			{isIntersecting && <SystemNetworkMonitorsTable systemId={systemId} />}
		</div>
	)
}

function SystemNetworkMonitorsTable({ systemId }: { systemId: string }) {
	const { monitors, isLoading } = useNetworkMonitors({ systemId })
	const seen = useRef(false)
	if (monitors.length) seen.current = true
	// hide the section for systems without monitors (they can be added from the Monitors page);
	// once shown it stays mounted so a refetch cannot collapse the page under the scroll position
	if (!monitors.length && !seen.current) {
		return null
	}
	return <NetworkMonitorsTable systemId={systemId} monitors={monitors} isLoading={isLoading} />
}
