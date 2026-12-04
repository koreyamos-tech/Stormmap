// Service worker: makes the app installable and quick to open, and shows storm alerts sent by the alerts server.
// Caching rules: the page itself is network-first (always the newest version when online, the saved copy when not);
// app files and map libraries are served from cache and refreshed in the background. Weather data, radar and
// map tiles are never cached here: they always come live.
const VERSION = "tb-20261205b";
const SHELL = ["./", "index.html", "manifest.webmanifest", "icons/icon-192.png", "icons/icon-512.png", "icons/apple-touch-icon.png", "data/towns.json?v=1",
  "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css", "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js",
  "https://cdnjs.cloudflare.com/ajax/libs/topojson/3.0.2/topojson.min.js"];
const LIBS = /^https:\/\/(cdnjs\.cloudflare\.com|cdn\.jsdelivr\.net|fonts\.(googleapis|gstatic)\.com)\//;

self.addEventListener("install", e => {
  e.waitUntil(caches.open(VERSION).then(c => Promise.all(SHELL.map(u => c.add(u).catch(() => null)))).then(() => self.skipWaiting()));
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== VERSION && k !== "tb-meta" && k !== "tb-data" && k !== "tb-tiles").map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== "GET") return;
  if (req.mode === "navigate") { // the page: newest when online, saved copy when offline
    // newest page when online; on a weak signal, the saved copy after 6 seconds (or right away if the network fails)
    e.respondWith((async () => {
      const net = fetch(req.url, {cache: "no-store", credentials: "same-origin"}).then(r => { const copy = r.clone(); caches.open(VERSION).then(c => c.put("index.html", copy)); return r; });
      const saved = await caches.match("index.html") || await caches.match("./");
      if (!saved) return net;
      return Promise.race([net, new Promise(res => setTimeout(() => res(saved), 6000))]).catch(() => saved);
    })());
    return;
  }
  const sameApp = url.origin === location.origin && /\.(js|json|png|webmanifest|css)$/.test(url.pathname) && !url.pathname.endsWith("sw.js");
  if (sameApp || LIBS.test(req.url)) { // app files and libraries: cached copy now, refresh in the background
    e.respondWith(caches.open(VERSION).then(async c => {
      const hit = await c.match(req), net = fetch(req).then(r => { if (r.ok) c.put(req, r.clone()); return r; }).catch(() => null);
      return hit || (await net) || Response.error();
    }));
  }
  // Low signal: rankings, SPC outlooks and county lines fall back to the last saved copy (each shows its own time in the app);
  // base-map tiles are kept once seen. Warnings, radar and storm positions are never served from a saved copy.
  const saved = /raw\.githubusercontent\.com\/koreyamos-tech\/Stormmap\/data\/data\/(targets|scorecard|learn)|spc\.noaa\.gov\/products\/outlook\/|us-atlas/.test(req.url);
  if (saved) {
    e.respondWith((async () => { const c = await caches.open("tb-data"), key = req.url.split("?")[0];
      try { const r = await fetch(req, {signal: AbortSignal.timeout(10000)}); if (r.ok) c.put(key, r.clone()); return r; } catch (err) { return (await c.match(key)) || Response.error(); } })());
    return;
  }
  if (/server\.arcgisonline\.com\/ArcGIS\/rest\/services\/.*\/tile\//.test(req.url)) {
    e.respondWith((async () => { const c = await caches.open("tb-tiles"), hit = await c.match(req.url); if (hit) return hit;
      const r = await fetch(req); if (r.ok || r.type === "opaque") { c.put(req.url, r.clone()); if (Math.random() < 0.02) c.keys().then(ks => ks.length > 1500 && ks.slice(0, ks.length - 1200).forEach(k => c.delete(k))); } return r; })());
    return;
  }
  // everything else (weather data, radar, storm positions) goes straight to the network
});

// ---------- alerts ----------
self.addEventListener("push", e => {
  let d = {}; try { d = e.data ? e.data.json() : {}; } catch { d = { title: "Target Board", body: e.data ? e.data.text() : "" }; }
  e.waitUntil(self.registration.showNotification(d.title || "Target Board", {
    body: d.body || "", tag: d.tag || undefined, renotify: !!d.tag, icon: "icons/icon-192.png", badge: "icons/icon-192.png",
    requireInteraction: !!d.urgent, vibrate: d.urgent ? [300, 120, 300, 120, 600] : [200], data: { url: d.url || "./" }, timestamp: Date.now()
  }));
});
self.addEventListener("notificationclick", e => {
  e.notification.close();
  const target = new URL(e.notification.data?.url || "./", self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(cs => {
    for (const c of cs) if (c.url.startsWith(self.registration.scope)) { c.navigate(target).catch(() => {}); return c.focus(); }
    return self.clients.openWindow(target);
  }));
});

// The phone renewed its push subscription (browsers do this now and then): sign the new one up for the same spot and alerts.
const b64ToU8 = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), c => c.charCodeAt(0));
self.addEventListener("pushsubscriptionchange", e => {
  e.waitUntil((async () => {
    const meta = await (await caches.open("tb-meta")).match("/__alerts"); if (!meta) return;
    const m = await meta.json();
    let sub = e.newSubscription;
    if (!sub) { const key = (await (await fetch(m.worker + "/vapid")).json()).publicKey; sub = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToU8(key) }); }
    await fetch(m.worker + "/subscribe", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ subscription: sub.toJSON(), spot: m.spot, prefs: m.prefs, tz: m.tz, place: m.place }) });
  })().catch(() => {}));
});
