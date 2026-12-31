// CF Server Monitor service worker: Web Push display + click routing.
// No fetch caching: the dashboard must always show live data.
self.addEventListener("install", () => self.skipWaiting())
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()))

self.addEventListener("push", (event) => {
	let data = {}
	try {
		data = event.data ? event.data.json() : {}
	} catch {
		data = { body: event.data ? event.data.text() : "" }
	}
	const title = data.title || "CF Server Monitor"
	event.waitUntil(
		self.registration.showNotification(title, {
			body: data.body || "",
			icon: "/static/icon.png",
			badge: "/static/icon.png",
			tag: data.tag || "cfsm-alert",
			data: { url: data.url || "/" },
		})
	)
})

self.addEventListener("notificationclick", (event) => {
	event.notification.close()
	const url = (event.notification.data && event.notification.data.url) || "/"
	event.waitUntil(
		self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
			for (const client of clients) {
				if (new URL(client.url).origin === self.location.origin && "focus" in client) {
					client.navigate(url)
					return client.focus()
				}
			}
			return self.clients.openWindow(url)
		})
	)
})
