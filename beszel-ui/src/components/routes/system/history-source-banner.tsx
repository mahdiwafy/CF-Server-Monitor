import { useStore } from "@nanostores/react"
import { $historySources, fallbackKinds, type HistoryKind } from "@/lib/history-source"

// Honest label for D1 aggregate fallback: when the home server is offline
// the Worker serves history summaries instead of detail. Shown only while
// a history kind last reported d1-fallback; realtime updates never touch
// the store, so this cannot flicker. Copy is hardcoded Indonesian like the
// surrounding system-page category labels.
const KIND_LABELS: Record<HistoryKind, string> = {
	system: "sistem",
	container: "container",
	monitor: "monitor",
	power: "daya",
	smart: "SMART",
}

export default function HistorySourceBanner() {
	const sources = useStore($historySources)
	const fallback = fallbackKinds(sources)
	if (!fallback.length) return null
	const lastHomeAt = Math.max(0, ...fallback.map((kind) => sources[kind]?.lastHomeAt ?? 0))
	const hhmm = (ts: number) => new Date(ts).toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit" })
	return (
		<div
			className="flex max-w-full items-start gap-x-2 rounded-3xl bg-[var(--m3e-tertiary-container)] px-4 py-2.5 text-xs font-bold leading-snug text-[var(--m3e-on-tertiary-container)]"
			role="status"
		>
			<span className="mt-1 size-2 shrink-0 rounded-full bg-current" aria-hidden="true" />
			<span className="min-w-0">
				History detail offline — menampilkan ringkasan ({fallback.map((kind) => KIND_LABELS[kind]).join(", ")})
				{lastHomeAt > 0 && <> · detail terakhir tersedia {hhmm(lastHomeAt)}</>}
			</span>
		</div>
	)
}
