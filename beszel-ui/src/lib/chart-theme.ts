// One chart language for the whole dashboard (M3E): semantic series colors
// from the --chart-* tokens, one stroke width, one area fill, one grid style.
// Custom sparklines (power, SMART) use these same values instead of hex.
export const CHART = {
	primary: "var(--chart-1)",
	success: "var(--chart-2)",
	warning: "var(--chart-3)",
	purple: "var(--chart-4)",
	danger: "var(--chart-5)",
	strokeWidth: 2,
	fillOpacity: 0.32,
} as const
