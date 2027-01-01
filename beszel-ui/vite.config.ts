import { defineConfig } from "vite"
import path from "path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react-swc"
import { lingui } from "@lingui/vite-plugin"

export default defineConfig({
	base: "/",
	plugins: [
		react({
			plugins: [["@lingui/swc-plugin", {}]],
		}),
		lingui(),
		tailwindcss(),
	],
	esbuild: {
		legalComments: "external",
	},
	build: {
		// Vendor chunks cache across deploys; app code stays small.
		rollupOptions: {
			output: {
				manualChunks(id) {
					if (!id.includes("node_modules")) return
					if (/[\\/](react|react-dom|scheduler)[\\/]/.test(id)) return "vendor-react"
					if (id.includes("@radix-ui") || id.includes("cmdk")) return "vendor-ui"
					if (id.includes("@tanstack")) return "vendor-table"
					if (id.includes("lucide-react")) return "vendor-icons"
				},
			},
		},
	},
	resolve: {
		alias: {
			"@": path.resolve(__dirname, "./src"),
		},
	},
})
