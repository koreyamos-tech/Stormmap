// Offline end-to-end checks: sign-up, the warnings check and its backups, with a fake KV store and fake outside servers.
// node worker/test/flow.test.mjs
import assert from "node:assert/strict";
const W = (await import("../src/index.js")).default;
let pass = 0; const t = async (name, fn) => { await fn(); pass++; console.log("ok", name); };

const kv = () => { const m = new Map(); return { m,
  get: async (k, type) => { const v = m.get(k); return v == null ? null : type === "json" ? JSON.parse(v) : v; },
  put: async (k, v) => { m.set(k, v); }, delete: async k => { m.delete(k); },
  list: async ({ prefix }) => ({ keys: [...m.keys()].filter(k => k.startsWith(prefix)).map(name => ({ name })) }) }; };
const b64u = b => Buffer.from(b).toString("base64url");
const keys = async () => { const k = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  return { p256dh: b64u(await crypto.subtle.exportKey("raw", k.publicKey)), auth: b64u(crypto.getRandomValues(new Uint8Array(16))) }; };

// fake outside world
let nws = "ok", iem = "ok", pushes = [], calls = [];
const now = Date.now(), iso = ms => new Date(ms).toISOString();
const square = [[[-98, 34], [-96, 34], [-96, 36], [-98, 36], [-98, 34]]];
const torNws = { type: "Feature", geometry: { type: "Polygon", coordinates: square }, properties: { id: "nws1", event: "Tornado Warning", ends: iso(now + 3600e3), expires: iso(now + 3600e3), parameters: { VTEC: ["/O.NEW.KOUN.TO.W.0042.000000T0000Z-000000T0000Z/"] } } };
const watchNws = { type: "Feature", geometry: null, properties: { id: "nws2", event: "Tornado Watch", ends: iso(now + 3 * 3600e3), geocode: { UGC: ["OKC109"] }, parameters: { VTEC: ["/O.NEW.KWNS.TO.A.0100.000000T0000Z-000000T0000Z/"] } } };
const ok = j => new Response(JSON.stringify(j), { status: 200, headers: { "Content-Type": "application/json" } });
globalThis.fetch = async (url, opt = {}) => { url = String(url); calls.push({ url, opt });
  if (url.includes("push") || url.includes("fcm.googleapis")) { pushes.push(url); return new Response("", { status: 201 }); }
  if (url.startsWith("https://api.weather.gov/points/")) return ok({ properties: { forecastZone: "https://x/OKZ025", county: "https://x/OKC109", fireWeatherZone: "https://x/OKZ025", relativeLocation: { properties: { state: "OK" } } } });
  if (url.startsWith("https://api.weather.gov/alerts/active")) {
    if (nws === "down" || (nws === "national-down" && url.includes("status=actual"))) return new Response("", { status: 503 });
    if (url.includes("event=Tornado")) return ok({ features: [torNws] });
    return ok({ features: [torNws, watchNws] }); }
  if (url.includes("sbw.py")) { if (iem === "down") return new Response("", { status: 500 });
    return ok({ features: [{ geometry: torNws.geometry, properties: { wfo: "OUN", phenomena: "TO", significance: "W", eventid: 42, status: "CON", expire: iso(now + 3600e3), tornadotag: "RADAR INDICATED", damagetag: "" } }] }); }
  if (url.includes("lsr.py")) return ok({ features: [] });
  return new Response("", { status: 404 }); };

const env = { ALERTS: kv() }, ctx = { waitUntil: p => p };
const post = (path, body, ip = "1.2.3.4") => W.fetch(new Request("https://w.example" + path, { method: "POST", headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip, Origin: "https://koreyamos-tech.github.io" }, body: JSON.stringify(body) }), env, ctx).then(r => r.json().then(j => ({ status: r.status, j })));
const fast = async () => { let p; await W.scheduled({ cron: "*/2 * * * *" }, env, { waitUntil: x => { p = x; } }); await p; };
const hb = () => JSON.parse(env.ALERTS.m.get("hb") || "{}");

const k1 = await keys(), ep1 = "https://fcm.googleapis.com/fcm/send/phone1";
await t("sign-up with no warnings setting: warnings are on", async () => {
  const r = await post("/subscribe", { subscription: { endpoint: ep1, keys: k1 }, spot: [35, -97], prefs: {} });
  assert.equal(r.status, 200); const rec = JSON.parse(env.ALERTS.m.get("sub:" + r.j.id)); assert.equal(rec.prefs.warnings, true); assert.equal(rec.v, 2);
});
for (let i = 2; i <= 4; i++) await post("/subscribe", { subscription: { endpoint: ep1 + "-" + i, keys: k1 }, spot: [35, -97], prefs: { watches: true } }, "2.2.2." + i);
await t("the app's test push proves the phone real", async () => {
  const r = await post("/test", { endpoint: ep1 }); assert.equal(r.j.ok, true);
  assert.ok(Object.values(JSON.parse(env.ALERTS.m.get("subs"))).filter(s => s.sub.endpoint === ep1).every(s => s.seen));
});
await t("one NWS lookup for all phones' states plus the country's tornado warnings, not cached, and the warning goes out", async () => {
  calls = []; pushes = []; await fast();
  const nwsCalls = calls.filter(c => c.url.includes("api.weather.gov/alerts"));
  assert.equal(nwsCalls.length, 2); assert.match(nwsCalls[0].url, /status=actual&area=OK$/); assert.match(nwsCalls[1].url, /event=Tornado/);
  for (const c of nwsCalls) { assert.equal(c.opt.cache, "no-store"); assert.equal(c.opt.cf, undefined); }
  assert.equal(pushes.length, 7); // the tornado warning to 4 phones, the tornado watch to the 3 that asked for watches
  assert.equal(hb().warn, "ok");
});
await t("NWS combined lookup down: falls back to one lookup per state", async () => {
  env.ALERTS.m.delete("sent"); nws = "national-down"; calls = []; pushes = []; await fast();
  assert.ok(calls.some(c => c.url.includes("area=OK"))); assert.equal(pushes.length, 7); assert.equal(hb().warn, "ok"); nws = "ok";
});
await t("NWS down: Iowa State's warnings are used, the warning still goes out once, and status says backup", async () => {
  env.ALERTS.m.delete("sent"); nws = "down"; pushes = []; await fast();
  assert.equal(pushes.length, 4); assert.equal(hb().warn, "backup"); assert.match(hb().probs.msg, /NWS/);
  // NWS back: the same warning (same office, type and number) isn't sent again; only the watch is new
  nws = "ok"; pushes = []; await fast(); assert.equal(pushes.length, 3); assert.equal(hb().warn, "ok");
});
await t("both down: status shows failing, and the warnings age stops at the last good read", async () => {
  nws = "down"; iem = "down"; const before = hb().warnOk; await fast();
  assert.equal(hb().warn, "failing"); assert.equal(hb().warnOk, before);
  const st = await W.fetch(new Request("https://w.example/"), env, ctx).then(r => r.json()); assert.equal(st.warnings, "failing"); assert.ok(st.lastProblem);
  nws = "ok"; iem = "ok";
});
await t("sign-up limits: 7 records per phone, 20 new records per network a day", async () => {
  const k = await keys(), ep = "https://fcm.googleapis.com/fcm/send/phone2"; let last;
  for (let i = 0; i < 8; i++) last = await post("/subscribe", { subscription: { endpoint: ep, keys: k }, slot: i ? "p" + i : "", spot: [35, -97], prefs: {} }, "5.6.7.8");
  assert.equal(last.status, 429);
  let r; for (let i = 0; i < 21; i++) r = await post("/subscribe", { subscription: { endpoint: "https://fcm.googleapis.com/fcm/send/x" + i, keys: k }, spot: [35, -97], prefs: {} }, "9.9.9.9");
  assert.equal(r.status, 429); // the 21st new record from one network in a day is refused
  const again = await post("/subscribe", { subscription: { endpoint: ep, keys: k }, spot: [35.1, -97], prefs: {} }, "5.6.7.8"); assert.equal(again.status, 200); // updating an existing record is never limited
});
console.log(`\n${pass} checks passed`);
