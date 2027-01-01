import * as React from "react"

/**
 * Radix dropdown/select triggers open on pointerdown (dropdown) or click
 * (select, touch), so a scroll that starts on a trigger pops the menu open
 * before the page moves. On touch, swallow the pointerdown and only replay
 * it (as a mouse pointerdown, which Radix handles the same) when the gesture
 * ends as a deliberate tap: small movement, short press. Scroll gestures
 * never open the menu, and the trailing click of a non-tap is suppressed so
 * a select cannot open from it either. Mouse/keyboard are unaffected.
 */
export function useTouchTapGuard<T extends HTMLElement>() {
	const start = React.useRef<{ x: number; y: number; time: number } | null>(null)
	const suppressClickUntil = React.useRef(0)

	return {
		onPointerDownCapture: (e: React.PointerEvent<T>) => {
			if (e.pointerType !== "touch") return
			start.current = { x: e.clientX, y: e.clientY, time: Date.now() }
			e.stopPropagation()
		},
		onPointerUpCapture: (e: React.PointerEvent<T>) => {
			if (e.pointerType !== "touch") return
			const s = start.current
			start.current = null
			if (!s) return
			const moved = Math.hypot(e.clientX - s.x, e.clientY - s.y)
			if (moved < 12 && Date.now() - s.time < 500) {
				e.currentTarget.dispatchEvent(
					new PointerEvent("pointerdown", {
						bubbles: true,
						cancelable: true,
						pointerType: "mouse",
						button: 0,
						buttons: 1,
						clientX: e.clientX,
						clientY: e.clientY,
					})
				)
			} else {
				suppressClickUntil.current = Date.now() + 700
			}
		},
		onPointerCancelCapture: (e: React.PointerEvent<T>) => {
			if (e.pointerType !== "touch") return
			start.current = null
			suppressClickUntil.current = Date.now() + 700
		},
		onClickCapture: (e: React.MouseEvent<T>) => {
			if (Date.now() < suppressClickUntil.current) {
				suppressClickUntil.current = 0
				e.preventDefault()
				e.stopPropagation()
			}
		},
	}
}
