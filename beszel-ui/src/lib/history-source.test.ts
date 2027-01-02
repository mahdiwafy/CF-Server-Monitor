import { expect, test } from "bun:test"
import {
	$historySources,
	fallbackKinds,
	historyKindForPath,
	normalizeHistorySource,
	recordHistoryResponse,
	recordHistorySource,
} from "./history-source"

test("normalizeHistorySource accepts only known labels", () => {
	expect(normalizeHistorySource("home")).toBe("home")
	expect(normalizeHistorySource(" D1-Fallback ")).toBe("d1-fallback")
	expect(normalizeHistorySource("d1")).toBe("d1-fallback")
	expect(normalizeHistorySource("")).toBeNull()
	expect(normalizeHistorySource(undefined)).toBeNull()
	expect(normalizeHistorySource(42)).toBeNull()
})

test("historyKindForPath maps history endpoints, ignores realtime", () => {
	expect(historyKindForPath("/api/history/all?id=x&hours=24")).toBe("system")
	expect(historyKindForPath("/api/container-history?server_id=x")).toBe("container")
	expect(historyKindForPath("/api/monitors/history?id=1")).toBe("monitor")
	expect(historyKindForPath("/api/power/history?server_id=x")).toBe("power")
	expect(historyKindForPath("/api/extras?server_id=x")).toBe("smart")
	expect(historyKindForPath("/api/servers")).toBeNull()
	expect(historyKindForPath("/api/monitors")).toBeNull()
})

test("record tracks source, lastHomeAt, and flips", () => {
	$historySources.set({})
	expect(recordHistorySource("system", "home", 1_000)).toBe(false) // first sighting
	expect($historySources.get().system).toEqual({ source: "home", updatedAt: 1_000, lastHomeAt: 1_000 })
	expect(recordHistorySource("system", "d1-fallback", 2_000)).toBe(true) // flip
	expect($historySources.get().system).toEqual({ source: "d1-fallback", updatedAt: 2_000, lastHomeAt: 1_000 })
	expect(recordHistorySource("system", "d1-fallback", 3_000)).toBe(false) // same, throttled write
	expect($historySources.get().system?.updatedAt).toBe(2_000)
	expect(recordHistorySource("system", "bogus", 4_000)).toBe(false) // ignored
	expect($historySources.get().system?.source).toBe("d1-fallback")
	expect(fallbackKinds($historySources.get())).toEqual(["system"])
})

test("recordHistoryResponse prefers header, falls back to source field", () => {
	$historySources.set({})
	// array JSON (system history): header only
	expect(recordHistoryResponse("/api/history/all?id=x", "d1-fallback", [])).toBe(false)
	expect($historySources.get().system?.source).toBe("d1-fallback")
	// non-array JSON without header: source field
	recordHistoryResponse("/api/container-history?server_id=x", null, { points: [], source: "home" })
	expect($historySources.get().container?.source).toBe("home")
	// header wins over field
	recordHistoryResponse("/api/monitors/history?id=1", "home", { points: [], source: "d1-fallback" })
	expect($historySources.get().monitor?.source).toBe("home")
	// unlabelled / non-history: untouched
	recordHistoryResponse("/api/power/history?server_id=x", null, { points: [] })
	recordHistoryResponse("/api/servers", "d1-fallback", { servers: [] })
	expect($historySources.get().power).toBeUndefined()
	expect(fallbackKinds($historySources.get())).toEqual(["system"])
})
