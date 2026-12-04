// Service worker: makes the app installable and quick to open, and shows storm alerts sent by the alerts server.
// Caching rules: the page itself is network-first (always the newest version when online, the saved copy when not);
// app files and map libraries are served from cache and refreshed in the background. Weather data, radar and
// map tiles are never cached here: they always come live.
const VERSION = "tb-20261204b";
const SHELL = ["./", "index.html", "manifest.webmanifest", "icons/icon-192.png", "icons/icon-512.png", "icons/apple-touch-icon.png", "data/towns.json?v=1",
  "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css", "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js",
  "https://cdnjs.cloudflare.com/ajax/libs/topojson/3.0.2/topojson.min.js"];
const LIBS = /^https:\/\/(cdnjs\.cloudflare\.com|cdn\.jsdelivr\.net|fonts\.(googleapis|gstatic)\.com)\//;

self.addEventListener("install", e => {
  e.waitUntil(caches.open(VERSION).then(c => Promise.all(SHELL.map(u => c.add(u).catch(() => null)))).then(() => self.skipWaiting()));
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== VERSION).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== "GET") return;
  if (req.mode === "navigate") { // the page: newest when online, saved copy when offline
    e.respondWith(fetch(req.url, {cache: "no-store", credentials: "same-origin"}).then(r => { const copy = r.clone(); caches.open(VERSION).then(c => c.put("index.html", copy)); return r; })
      .catch(() => caches.match("index.html").then(r => r || caches.match("./"))));
    return;
  }
  const sameApp = url.origin === location.origin && /\.(js|json|png|webmanifest|css)$/.test(url.pathname) && !url.pathname.endsWith("sw.js");
  if (sameApp || LIBS.test(req.url)) { // app files and libraries: cached copy now, refresh in the background
    e.respondWith(caches.open(VERSION).then(async c => {
      const hit = await c.match(req), net = fetch(req).then(r => { if (r.ok) c.put(req, r.clone()); return r; }).catch(() => null);
      return hit || (await net) || Response.error();
    }));
  }
  // everything else (weather data, radar, map tiles) goes straight to the network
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
