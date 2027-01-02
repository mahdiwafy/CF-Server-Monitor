import { map } from "nanostores"

// Where detailed history came from. The Worker proxies history detail from
// the home server and falls back to D1 aggregates when home is offline,
// labelling every history response with `X-History-Source: home|d1-fallback`
// (plus a `source` field on non-array JSON). This store records the last
// known source per history kind so the UI can honestly label aggregates
// instead of presenting them as detail. Realtime feeds never write here,
// so the fallback banner cannot flicker on realtime updates.
//
// Kept separate from lib/stores.ts: stores -> api -> cf-adapter would make
// cf-adapter importing stores a cycle.

export type HistoryKind = "system" | "container" | "monitor" | "power" | "smart"
export type HistorySource = "home" | "d1-fallback"

export interface HistorySourceState {
	source: HistorySource
	/** When this source was last reported by a history response (ms epoch). */
	updatedAt: number
	/** When home last served this kind successfully (ms epoch), if ever. */
	lastHomeAt: number | null
}

export const $historySources = map<Partial<Record<HistoryKind, HistorySourceState>>>({})

export function normalizeHistorySource(raw: unknown): HistorySource | null {
	if (typeof raw !== "string") return null
	const value = raw.trim().toLowerCase()
	if (value === "home") return "home"
	if (value === "d1-fallback" || value === "fallback" || value === "d1") return "d1-fallback"
	return null
}

/** Which history kind a request path belongs to, or null for non-history. */
export function historyKindForPath(path: string): HistoryKind | null {
	const pathname = path.split("?")[0]
	if (pathname === "/api/history/all") return "system"
	if (pathname === "/api/container-history") return "container"
	if (pathname === "/api/monitors/history") return "monitor"
	if (pathname === "/api/power/history") return "power"
	// SMART history/daily ride along in the extras payload; a dedicated
	// smart history endpoint would land here too.
	if (pathname === "/api/extras" || pathname.includes("smart")) return "smart"
	return null
}

/**
 * Record a reported source for one kind. Returns true only when a known
 * source flipped, so callers can drop cached history that may still hold
 * data from the other source (first sighting needs no invalidation: every
 * fetch records its own source, so cached kinds are already known).
 */
export function recordHistorySource(kind: HistoryKind, raw: unknown, now = Date.now()): boolean {
	const source = normalizeHistorySource(raw)
	if (!source) return false
	const prev = $historySources.get()[kind]
	const changed = !!prev && prev.source !== source
	// Same source re-reported constantly (extras/power polls): refresh the
	// timestamps at most every 10s so subscribers don't churn.
	if (!changed && prev && now - prev.updatedAt < 10_000) return false
	$historySources.setKey(kind, {
		source,
		updatedAt: now,
		lastHomeAt: source === "home" ? now : (prev?.lastHomeAt ?? null),
	})
	return changed
}

/**
 * Record the source of a history response: header first, then the `source`
 * field on non-array JSON. Non-history paths and unlabelled responses are
 * ignored, leaving the last known source in place.
 */
export function recordHistoryResponse(path: string, header: string | null, data: unknown): boolean {
	const kind = historyKindForPath(path)
	if (!kind) return false
	const field = data && !Array.isArray(data) && typeof data === "object" ? (data as { source?: unknown }).source : undefined
	return recordHistorySource(kind, header ?? field)
}

/** Kinds currently served from the D1 fallback, in display order. */
export function fallbackKinds(state: Partial<Record<HistoryKind, HistorySourceState>>): HistoryKind[] {
	const order: HistoryKind[] = ["system", "container", "monitor", "power", "smart"]
	return order.filter((kind) => state[kind]?.source === "d1-fallback")
}
