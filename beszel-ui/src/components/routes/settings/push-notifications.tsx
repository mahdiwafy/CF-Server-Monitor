import { BellIcon, BellOffIcon, LoaderCircleIcon, SendIcon } from "lucide-react"
import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { toast } from "@/components/ui/use-toast"
import { isAdmin } from "@/lib/api"

const authHeaders = () => {
	const t = localStorage.getItem("jwt_token") || ""
	return { "Content-Type": "application/json", ...(t ? { Authorization: `Bearer ${t}` } : {}) }
}
const b64uToBytes = (s: string) => {
	const b64 = s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=")
	return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
}

export function PushNotifications() {
	const [state, setState] = useState<"loading" | "unsupported" | "off" | "on" | "denied">("loading")
	const [count, setCount] = useState<number | null>(null)
	const [busy, setBusy] = useState(false)

	useEffect(() => {
		;(async () => {
			if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
				setState("unsupported")
				return
			}
			try {
				const reg = await navigator.serviceWorker.register("/sw.js")
				const sub = await reg.pushManager.getSubscription()
				setState(Notification.permission === "denied" ? "denied" : sub ? "on" : "off")
				const res = await fetch("/api/push/status", { headers: authHeaders() })
				if (res.ok) setCount((await res.json()).subscriptions ?? null)
			} catch {
				setState("off")
			}
		})()
	}, [])

	if (!isAdmin()) return null

	async function enable() {
		setBusy(true)
		try {
			const permission = await Notification.requestPermission()
			if (permission !== "granted") {
				setState(permission === "denied" ? "denied" : "off")
				return
			}
			const reg = await navigator.serviceWorker.register("/sw.js")
			await navigator.serviceWorker.ready
			const { publicKey } = await (await fetch("/api/push/public-key")).json()
			const sub =
				(await reg.pushManager.getSubscription()) ??
				(await reg.pushManager.subscribe({
					userVisibleOnly: true,
					applicationServerKey: b64uToBytes(publicKey),
				}))
			const res = await fetch("/api/push/subscribe", {
				method: "POST",
				headers: authHeaders(),
				body: JSON.stringify(sub.toJSON()),
			})
			if (!res.ok) throw new Error(`HTTP ${res.status}`)
			setCount((await res.json()).subscriptions ?? null)
			setState("on")
			toast({ title: "Push notification aktif", description: "Alert akan terkirim ke perangkat ini." })
		} catch (e) {
			toast({ title: "Gagal mengaktifkan push", description: String((e as Error)?.message || e), variant: "destructive" })
		} finally {
			setBusy(false)
		}
	}

	async function disable() {
		setBusy(true)
		try {
			const reg = await navigator.serviceWorker.getRegistration("/sw.js")
			const sub = await reg?.pushManager.getSubscription()
			if (sub) {
				await fetch("/api/push/unsubscribe", {
					method: "POST",
					headers: authHeaders(),
					body: JSON.stringify({ endpoint: sub.endpoint }),
				})
				await sub.unsubscribe()
			}
			setState("off")
			toast({ title: "Push notification dimatikan" })
		} finally {
			setBusy(false)
		}
	}

	async function test() {
		setBusy(true)
		try {
			const res = await fetch("/api/push/test", { method: "POST", headers: authHeaders() })
			const data = await res.json().catch(() => ({}))
			toast({
				title: data.sent > 0 ? "Tes push terkirim" : "Tes push gagal",
				description: data.sent > 0 ? `${data.sent} perangkat` : (data.errors || []).join("; ") || "Belum ada subscription",
				variant: data.sent > 0 ? undefined : "destructive",
			})
		} finally {
			setBusy(false)
		}
	}

	return (
		<div className="space-y-3">
			<div>
				<h3 className="mb-1 text-lg font-medium">Push notification (perangkat ini)</h3>
				<p className="text-sm text-muted-foreground leading-relaxed">
					Alert offline/listrik mati, resource, container, dan systemd dikirim sebagai push ke HP/browser ini,
					termasuk saat pulih. {count != null && `${count} perangkat terdaftar.`}
				</p>
			</div>
			{state === "unsupported" && (
				<p className="text-sm text-muted-foreground">Browser ini tidak mendukung Web Push. Di iPhone, tambahkan dulu ke Home Screen.</p>
			)}
			{state === "denied" && (
				<p className="text-sm text-muted-foreground">Izin notifikasi diblokir browser. Aktifkan dari pengaturan situs, lalu muat ulang.</p>
			)}
			<div className="flex flex-wrap gap-2">
				{state === "off" && (
					<Button type="button" className="h-10" onClick={enable} disabled={busy}>
						{busy ? <LoaderCircleIcon className="size-4 animate-spin" /> : <BellIcon className="size-4" />}
						<span className="ms-1.5">Aktifkan push</span>
					</Button>
				)}
				{state === "on" && (
					<>
						<Button type="button" variant="outline" className="h-10" onClick={test} disabled={busy}>
							<SendIcon className="size-4" />
							<span className="ms-1.5">Tes push</span>
						</Button>
						<Button type="button" variant="outline" className="h-10" onClick={disable} disabled={busy}>
							<BellOffIcon className="size-4" />
							<span className="ms-1.5">Matikan push</span>
						</Button>
					</>
				)}
				{state === "loading" && <LoaderCircleIcon className="size-5 animate-spin opacity-60" />}
			</div>
		</div>
	)
}
