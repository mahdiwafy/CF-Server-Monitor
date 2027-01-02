import { useCallback, useEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Separator } from "@/components/ui/separator"
import { Textarea } from "@/components/ui/textarea"
import { toast } from "@/components/ui/use-toast"

// Fork (CF-Server-Monitor) admin settings, ported from the old Vue /admin
// shell so /admin can redirect here without losing any function: site +
// appearance settings (get_settings/save_settings), test notification,
// D1 usage, database update/clear history, server backup export/import,
// and passkey management.
const token = () => localStorage.getItem("jwt_token") || ""
async function req(path: string, opts: RequestInit = {}): Promise<any> {
	const res = await fetch(path, {
		...opts,
		headers: {
			"Content-Type": "application/json",
			...(token() ? { Authorization: `Bearer ${token()}` } : {}),
			...(opts.headers || {}),
		},
	})
	const data = await res.json().catch(() => ({}))
	if (!res.ok || data?.error) {
		throw new Error(data?.error || data?.message || res.statusText)
	}
	return data
}
const adminApi = (body: any) => req("/admin/api", { method: "POST", body: JSON.stringify(body) })

const SECRET_FIELDS = /token|secret|password|key/i
const LONG_FIELDS = /template|body|headers|head|script|bg|rules|options|url/i
const HIDDEN_FIELDS = new Set(["password_configured", "servers_optimized"])

function b64urlToBuf(s: string): ArrayBuffer {
	const b64 = s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=")
	const bin = atob(b64)
	const buf = new Uint8Array(bin.length)
	for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i)
	return buf.buffer
}
function bufToB64url(buf: ArrayBuffer): string {
	const bytes = new Uint8Array(buf)
	let bin = ""
	for (const b of bytes) bin += String.fromCharCode(b)
	return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

export default function ForkAdminSettings() {
	const [settings, setSettings] = useState<Record<string, any> | null>(null)
	const [apiSecret, setApiSecret] = useState("")
	const [busy, setBusy] = useState("")
	const [usage, setUsage] = useState<any>(null)
	const [passkeys, setPasskeys] = useState<any[]>([])
	const [passkeyName, setPasskeyName] = useState("")
	const [passkeyPassword, setPasskeyPassword] = useState("")
	const fileRef = useRef<HTMLInputElement>(null)

	const load = useCallback(async () => {
		const data = await adminApi({ action: "get_settings" })
		setSettings(data.settings || {})
		setApiSecret(data.api_secret || "")
	}, [])
	const loadPasskeys = useCallback(async () => {
		const data = await adminApi({ action: "passkey_list" }).catch(() => null)
		setPasskeys(data?.credentials || [])
	}, [])
	useEffect(() => {
		load().catch((e) => toast({ title: "Gagal memuat pengaturan", description: String(e.message || e), variant: "destructive" }))
		loadPasskeys()
	}, [load, loadPasskeys])

	async function run(name: string, fn: () => Promise<string>) {
		setBusy(name)
		try {
			toast({ title: await fn() })
		} catch (e: any) {
			toast({ title: "Gagal", description: String(e?.message || e), variant: "destructive" })
		} finally {
			setBusy("")
		}
	}

	if (!settings) return <p className="text-sm text-muted-foreground">Memuat pengaturan…</p>
	const fields = Object.keys(settings).filter((k) => !HIDDEN_FIELDS.has(k)).sort()

	return (
		<div className="space-y-6">
			<div>
				<h3 className="text-xl font-medium mb-2">Admin (CF Monitor)</h3>
				<p className="text-sm text-muted-foreground leading-relaxed">
					Pengaturan fork yang dulu ada di shell /admin lama: situs, notifikasi, Turnstile, tema, database, backup, passkey.
				</p>
			</div>
			<Separator />
			<form
				className="space-y-4"
				onSubmit={(e) => {
					e.preventDefault()
					run("save", async () => {
						const payload: Record<string, any> = {}
						for (const k of fields) {
							const v = settings[k]
							// password kosong = tidak diubah
							if (k === "password" && !v) continue
							payload[k] = typeof v === "object" && v !== null ? JSON.stringify(v) : v
						}
						await adminApi({ action: "save_settings", settings: payload })
						await load()
						return "Pengaturan tersimpan"
					})
				}}
			>
				{apiSecret && (
					<div className="grid gap-2">
						<Label>API secret (agent)</Label>
						<Input readOnly value={apiSecret} onFocus={(e) => e.target.select()} />
					</div>
				)}
				<div className="grid gap-4 sm:grid-cols-2">
					{fields.map((k) => {
						const v = settings[k]
						const text = typeof v === "object" && v !== null ? JSON.stringify(v) : String(v ?? "")
						const long = LONG_FIELDS.test(k) || text.length > 80
						return (
							<div key={k} className={`grid gap-2 ${long ? "sm:col-span-2" : ""}`}>
								<Label htmlFor={`fork-${k}`}>{k}</Label>
								{long ? (
									<Textarea
										id={`fork-${k}`}
										rows={3}
										value={text}
										onChange={(e) => setSettings({ ...settings, [k]: e.target.value })}
									/>
								) : (
									<Input
										id={`fork-${k}`}
										type={SECRET_FIELDS.test(k) ? "password" : "text"}
										autoComplete="off"
										value={text}
										onChange={(e) => setSettings({ ...settings, [k]: e.target.value })}
									/>
								)}
							</div>
						)
					})}
					<div className="grid gap-2">
						<Label htmlFor="fork-password">password (kosong = tidak diubah)</Label>
						<Input
							id="fork-password"
							type="password"
							autoComplete="new-password"
							value={settings.password || ""}
							onChange={(e) => setSettings({ ...settings, password: e.target.value })}
						/>
					</div>
				</div>
				<div className="flex flex-wrap gap-2">
					<Button type="submit" disabled={busy === "save"}>Simpan pengaturan</Button>
					<Button
						type="button"
						variant="outline"
						disabled={!!busy}
						onClick={() => run("test", async () => { await adminApi({ action: "send_test_notification" }); return "Notifikasi tes terkirim" })}
					>
						Kirim notifikasi tes
					</Button>
					<Button
						type="button"
						variant="outline"
						disabled={!!busy}
						onClick={() => run("usage", async () => {
							const d = await adminApi({ action: "d1_usage" })
							setUsage(d)
							return "Usage D1 dimuat"
						})}
					>
						Lihat usage D1
					</Button>
				</div>
				{usage && <pre className="text-xs overflow-y-auto whitespace-pre-wrap break-all rounded-md border p-3">{JSON.stringify(usage, null, 2)}</pre>}
			</form>

			<Separator />
			<div className="space-y-3">
				<h4 className="text-lg font-medium">Database & backup</h4>
				<div className="flex flex-wrap gap-2">
					<Button variant="outline" disabled={!!busy} onClick={() => run("db", async () => {
						const d = await req("/updateDatabase", { method: "POST", body: "{}" })
						return `Database diperbarui: ${JSON.stringify(d.data || d).slice(0, 120)}`
					})}>Update database</Button>
					<Button variant="destructive" disabled={!!busy} onClick={() => {
						if (!confirm("Hapus semua history metrics? Agregat lifetime ikut terhapus.")) return
						run("clear", async () => { await req("/clearHistory", { method: "POST", body: "{}" }); return "History dihapus" })
					}}>Clear history</Button>
					<Button variant="outline" disabled={!!busy} onClick={() => run("export", async () => {
						const d = await adminApi({ action: "export_servers" })
						const payload = { format: "cfsm-backup", version: 1, exported_at: new Date().toISOString(), servers: d.servers || [], settings: d.settings || null }
						const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }))
						const a = document.createElement("a")
						a.href = url
						a.download = `cfsm-backup-${new Date().toISOString().slice(0, 10)}.json`
						a.click()
						URL.revokeObjectURL(url)
						return "Backup diekspor"
					})}>Export backup</Button>
					<Button variant="outline" disabled={!!busy} onClick={() => fileRef.current?.click()}>Import backup</Button>
					<input
						ref={fileRef}
						type="file"
						accept="application/json"
						className="hidden"
						onChange={(e) => {
							const file = e.target.files?.[0]
							if (!file) return
							run("import", async () => {
								const parsed = JSON.parse(await file.text())
								const servers = Array.isArray(parsed) ? parsed : parsed.servers || []
								const d = await adminApi({ action: "import_servers", servers, settings: parsed.settings || null })
								return `Import selesai: ${d.imported ?? 0} server masuk`
							})
							e.target.value = ""
						}}
					/>
				</div>
			</div>

			<Separator />
			<div className="space-y-3">
				<h4 className="text-lg font-medium">Passkey</h4>
				{passkeys.length === 0 && <p className="text-sm text-muted-foreground">Belum ada passkey terdaftar.</p>}
				{passkeys.map((k) => (
					<div key={k.id} className="flex items-center justify-between gap-3 border-b pb-2">
						<span className="text-sm">{k.name || "Passkey"}</span>
						<Button size="sm" variant="outline" disabled={!!busy || !passkeyPassword} onClick={() => {
							if (!confirm("Hapus passkey ini?")) return
							run("pkdel", async () => {
								await adminApi({ action: "passkey_delete", id: k.id, password: passkeyPassword })
								setPasskeyPassword("")
								await loadPasskeys()
								return "Passkey dihapus"
							})
						}}>Hapus</Button>
					</div>
				))}
				<div className="grid gap-3 sm:grid-cols-2">
					<Input placeholder="Nama passkey" value={passkeyName} onChange={(e) => setPasskeyName(e.target.value)} />
					<Input type="password" placeholder="Password admin (untuk tambah/hapus)" autoComplete="current-password" value={passkeyPassword} onChange={(e) => setPasskeyPassword(e.target.value)} />
				</div>
				<Button disabled={!!busy || !passkeyPassword} onClick={() => run("pkadd", async () => {
					const d = await adminApi({ action: "passkey_register_options", password: passkeyPassword })
					setPasskeyPassword("")
					const opts = d.options
					if (!opts || !d.challengeId) throw new Error("options tidak valid")
					const publicKey: PublicKeyCredentialCreationOptions = {
						...opts,
						challenge: b64urlToBuf(opts.challenge),
						user: { ...opts.user, id: b64urlToBuf(opts.user.id) },
						excludeCredentials: (opts.excludeCredentials || []).map((c: any) => ({ ...c, id: b64urlToBuf(c.id) })),
					}
					const cred = (await navigator.credentials.create({ publicKey })) as PublicKeyCredential
					const att = cred.response as AuthenticatorAttestationResponse
					await adminApi({
						action: "passkey_register_verify",
						challengeId: d.challengeId,
						name: passkeyName,
						credential: {
							id: cred.id,
							rawId: bufToB64url(cred.rawId),
							type: cred.type,
							response: {
								attestationObject: bufToB64url(att.attestationObject),
								clientDataJSON: bufToB64url(att.clientDataJSON),
								transports: att.getTransports?.() || [],
							},
							clientExtensionResults: cred.getClientExtensionResults(),
						},
					})
					setPasskeyName("")
					await loadPasskeys()
					return "Passkey ditambahkan"
				})}>Tambah passkey</Button>
			</div>
		</div>
	)
}
