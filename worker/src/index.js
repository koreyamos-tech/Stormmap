// Target Board alerts server (Cloudflare Worker + KV).
//
// Phones sign up from the app with their spot and the alerts they want. Every 2 minutes this checks each spot for:
//   - NWS warnings and watches (tornado, severe thunderstorm, flash flood)                      [Beginner, on by default]
//   - a strong storm heading for the spot (NEXRAD storm tracking), with an arrival time           [Beginner, on by default]
//   - high-chance couplets (3/10+) or a TVS within 60 miles (from the app's own couplet log)       [Advanced, opt-in]
// and every 15 minutes for SPC upgrades at the spot (today, tomorrow, day 3)                      [Advanced, opt-in]
// Each alert goes out once per phone. Phones that uninstall or block notifications are dropped automatically.
//
// KV keys: "vapid" (server push identity, made on first use), "subs" (all sign-ups), "sent" (what's been sent, 2 days).
import { generateVapid, sendPush } from "./webpush.js";

const SITE = "https://koreyamos-tech.github.io/Stormmap/";
const ORIGINS = ["https://koreyamos-tech.github.io"];
const UA = { "User-Agent": "Target Board alerts (github.com/koreyamos-tech/Stormmap)", Accept: "application/geo+json, application/json" };
const DATA = "https://raw.githubusercontent.com/koreyamos-tech/Stormmap/data/data/";
const OUT = "https://www.spc.noaa.gov/products/outlook/";
const MAX_SUBS = 2000;
const H = 3600e3;

// ---------- small helpers ----------
const json = (obj, status = 200, origin = "*") => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...cors(origin) } });
const cors = origin => ({ "Access-Control-Allow-Origin": ORIGINS.includes(origin) ? origin : ORIGINS[0], "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type", Vary: "Origin" });
async function idOf(endpoint) { const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint))); return [...h.slice(0, 10)].map(b => b.toString(16).padStart(2, "0")).join(""); }
export function km(a, b) { const R = 6371, t = Math.PI / 180, dLat = (b[0] - a[0]) * t, dLon = (b[1] - a[1]) * t;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * t) * Math.cos(b[0] * t) * Math.sin(dLon / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(h)); }
const DIRS = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
const dirName = d => DIRS[Math.round(((d % 360) + 360) % 360 / 22.5) % 16];
const bearing = (from, to) => (Math.atan2((to[1] - from[1]) * Math.cos(from[0] * Math.PI / 180), to[0] - from[0]) * 180 / Math.PI + 360) % 360;
const clock = (ms, tz) => { try { return new Date(ms).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: tz || "America/Chicago" }); } catch { return new Date(ms).toISOString().slice(11, 16) + " UTC"; } };
async function getJSON(url, headers = UA) { const r = await fetch(url, { headers, cf: { cacheTtl: 60 } }); if (!r.ok) throw new Error(`${new URL(url).host} ${r.status}`); return r.json(); }
function inRing(x, y, ring) { let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) { const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi)) inside = !inside; } return inside; }
function inGeom(lon, lat, g) { if (!g) return false;
  const poly = c => inRing(lon, lat, c[0]) && !c.slice(1).some(h => inRing(lon, lat, h));
  return g.type === "Polygon" ? poly(g.coordinates) : g.type === "MultiPolygon" ? g.coordinates.some(poly) : false; }
const LEVEL = { 3: "Marginal (1 of 5)", 4: "Slight (2 of 5)", 5: "Enhanced (3 of 5)", 6: "Moderate (4 of 5)", 8: "High (5 of 5)" };

async function vapidKeys(env) {
  let v = await env.ALERTS.get("vapid", "json");
  if (!v) { v = await generateVapid(); await env.ALERTS.put("vapid", JSON.stringify(v)); }
  return v;
}

// ---------- what to tell one phone ----------
// Each returns [{key, title, body, urgent, ttl, url}]; key makes sure it's sent only once.
export function warningAlerts(alerts, sub) {
  const out = [], p = sub.prefs || {};
  for (const a of alerts) {
    const ev = a.event, until = a.ends || a.expires ? ` until ${clock(Date.parse(a.ends || a.expires), sub.tz)}` : "";
    const emergency = /TORNADO EMERGENCY/i.test(a.description || "") || /emergency/i.test(a.headline || "");
    if (ev === "Tornado Warning" && p.warnings !== false)
      out.push({ key: `w:${a.id}`, urgent: true, ttl: 1800, title: emergency ? "TORNADO EMERGENCY for your spot" : "Tornado Warning for your spot",
        body: `Take shelter now${until}: lowest floor, interior room, away from windows. Cover your head.` });
    else if (ev === "Severe Thunderstorm Warning" && p.warnings !== false)
      out.push({ key: `w:${a.id}`, urgent: true, ttl: 1800, title: "Severe Thunderstorm Warning",
        body: `Damaging wind and large hail possible at your spot${until}. Get indoors, away from windows.` });
    else if (ev === "Flash Flood Warning" && p.warnings !== false)
      out.push({ key: `w:${a.id}`, urgent: true, ttl: 3600, title: "Flash Flood Warning", body: `Flooding is happening or about to${until}. Never drive into water on the road.` });
    else if ((ev === "Tornado Watch" || ev === "Severe Thunderstorm Watch") && p.watches !== false)
      out.push({ key: `w:${a.id}`, urgent: false, ttl: 3 * 3600, title: ev, body: `Conditions are right for ${ev === "Tornado Watch" ? "tornadoes" : "severe storms"} near you${until}. Be ready to act if a warning is issued.` });
  }
  return out;
}

// A strong storm (50+ dBZ) whose track passes within ~8 miles of the spot in the next 10-45 minutes.
export function approachAlerts(cells, sub, now = Date.now()) {
  if ((sub.prefs || {}).approach === false) return [];
  const [lat, lon] = sub.spot, k = Math.cos(lat * Math.PI / 180), out = [];
  for (const c of cells) {
    if (c.max_dbz < 50 || !(c.sknt > 5)) continue;
    const p = [(c.lon - lon) * 111.2 * k, (c.lat - lat) * 111.2], d = Math.hypot(...p); if (d > 120) continue;
    const dir = ((c.drct + 180) % 360) * Math.PI / 180, spd = c.sknt * 1.852, v = [spd * Math.sin(dir), spd * Math.cos(dir)];
    const age = Math.max(0, (now - Date.parse(c.valid)) / H), t = -(p[0] * v[0] + p[1] * v[1]) / (spd * spd) - age; // hours until closest pass
    const close = Math.hypot(p[0] + v[0] * (t + age), p[1] + v[1] * (t + age));
    if (t < 1 / 6 || t > 0.75 || close > 13) continue;
    const extra = [c.tvs && c.tvs !== "NONE" ? "it shows strong rotation" : (parseInt(c.meso) || 0) >= 5 ? "it's rotating" : "", c.max_size >= 1 ? `hail up to ${c.max_size}" possible` : ""].filter(Boolean).join("; ");
    out.push({ key: `s:${c.nexrad}${c.storm_id}:${new Date(c.valid).toISOString().slice(0, 13)}`, urgent: false, ttl: 1800,
      title: "Strong storm headed your way", body: `${Math.round(d * 0.621)} mi to your ${dirName(bearing(sub.spot, [c.lat, c.lon]))}, moving ${dirName((c.drct + 180) % 360)} at ${Math.round(c.sknt * 1.15)} mph. Arrives around ${clock(now + t * H, sub.tz)} (about ${Math.max(10, Math.round(t * 60 / 5) * 5)} min).${extra ? " " + extra[0].toUpperCase() + extra.slice(1) + "." : ""}` });
  }
  return out.slice(0, 1);
}

// Advanced: couplets the app logged with a 3/10+ tornado chance (last seen within 12 min), or a TVS, within 60 miles.
export function coupletAlerts(couplets, cells, sub, now = Date.now()) {
  if (!(sub.prefs || {}).couplets) return [];
  const out = [];
  for (const tr of couplets?.recent || []) {
    if (tr.pmax < 0.3 || now - Date.parse(tr.last) > 12 * 60e3) continue;
    const d = km(sub.spot, [tr.lat, tr.lon]); if (d > 97) continue;
    out.push({ key: `c:${tr.id}`, urgent: false, ttl: 1200, title: `Couplet: ~${Math.round(tr.pmax * 100) / 10}/10 tornado chance`,
      body: `Near ${tr.place}, ${Math.round(d * 0.621)} mi ${dirName(bearing(sub.spot, [tr.lat, tr.lon]))} of your spot. ${tr.vrotMax} kt rotation.` });
  }
  for (const c of cells) {
    if (!c.tvs || c.tvs === "NONE") continue;
    const d = km(sub.spot, [c.lat, c.lon]); if (d > 97) continue;
    out.push({ key: `t:${c.nexrad}${c.storm_id}:${new Date(c.valid).toISOString().slice(0, 13)}`, urgent: false, ttl: 1200, title: "TVS on radar",
      body: `Tornado vortex signature ${Math.round(d * 0.621)} mi ${dirName(bearing(sub.spot, [c.lat, c.lon]))} of your spot (K${c.nexrad}), moving ${dirName((c.drct + 180) % 360)} at ${Math.round(c.sknt * 1.15)} mph.` });
  }
  return out.slice(0, 2);
}

// Advanced: SPC raised the risk at your spot to Slight or higher (today, tomorrow or day 3).
export function upgradeAlerts(outlooks, sub, sent) {
  if (!(sub.prefs || {}).upgrades) return [];
  const out = [], [lat, lon] = sub.spot;
  for (const o of outlooks) {
    let dn = 0; for (const f of o.cat.features) if (f.properties.DN > dn && inGeom(lon, lat, f.geometry)) dn = f.properties.DN;
    const k = `r:${o.day}:${o.valid}`, prev = sent[`${k}:${sub.id}`]?.lv ?? null;
    out.push({ track: k, lv: dn });
    if (prev != null && dn > prev && dn >= 4) {
      const name = o.day === 1 ? "Today" : o.day === 2 ? "Tomorrow" : new Date(Date.parse(o.valid) + 6 * H).toLocaleDateString("en-US", { weekday: "long", timeZone: sub.tz || "America/Chicago" });
      out.push({ key: `u:${o.day}:${o.valid}:${dn}`, urgent: false, ttl: 6 * 3600, title: `SPC upgrade: ${name} now ${LEVEL[dn]}`,
        body: `Your spot went from ${LEVEL[prev] || "below Marginal"} to ${LEVEL[dn]}. Open the app for targets and timing.` });
    }
  }
  return out;
}

// ---------- checks ----------
async function check(env, kind) {
  const subs = (await env.ALERTS.get("subs", "json")) || {};
  const list = Object.values(subs); if (!list.length) return { subs: 0 };
  const sent = (await env.ALERTS.get("sent", "json")) || {}, now = Date.now();
  let changed = false, gone = [];
  const vapid = await vapidKeys(env);
  let cells = [], couplets = null, outlooks = [];
  if (kind === "fast") {
    try { cells = (await getJSON("https://mesonet.agron.iastate.edu/geojson/nexrad_attr.geojson")).features.map(f => ({ ...f.properties, lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0] })); } catch { }
    if (list.some(s => s.prefs?.couplets)) try { couplets = await getJSON(DATA + "couplets.json?t=" + Math.floor(now / 60e3), {}); } catch { }
  } else {
    for (const day of [1, 2, 3]) try { const cat = await getJSON(`${OUT}day${day}otlk_cat.nolyr.geojson`, {}); outlooks.push({ day, cat, valid: cat.features[0]?.properties?.VALID_ISO || String(day) }); } catch { }
  }
  // NWS alerts: one lookup per ~1 km spot, shared by phones at the same place.
  const byPoint = new Map();
  if (kind === "fast") for (const s of list) { const k = s.spot.map(x => x.toFixed(2)).join(","); if (!byPoint.has(k)) byPoint.set(k, null); }
  await Promise.all([...byPoint.keys()].map(async k => { try { byPoint.set(k, (await getJSON(`https://api.weather.gov/alerts/active?point=${k}`)).features.map(f => f.properties)); } catch { byPoint.set(k, []); } }));
  let pushed = 0;
  for (const s of list) {
    let msgs = [];
    if (kind === "fast") msgs = [...warningAlerts(byPoint.get(s.spot.map(x => x.toFixed(2)).join(",")) || [], s), ...approachAlerts(cells, s, now), ...coupletAlerts(couplets, cells, s, now)];
    else for (const m of upgradeAlerts(outlooks, s, sent)) {
      if (m.track) { const k = `${m.track}:${s.id}`; if (sent[k]?.lv !== m.lv) { sent[k] = { at: now, lv: m.lv }; changed = true; } } else msgs.push(m);
    }
    for (const m of msgs) {
      const k = `${m.key}:${s.id}`; if (sent[k]) continue;
      sent[k] = { at: now }; changed = true;
      const st = await sendPush(s.sub, { title: m.title, body: m.body, tag: m.key.slice(0, 60), urgent: m.urgent, url: SITE + (m.urgent ? "?view=home" : "") }, vapid, SITE,
        { ttl: m.ttl, urgency: m.urgent ? "high" : "normal", topic: m.urgent ? undefined : m.key }).catch(() => 0);
      if (st === 404 || st === 410) { gone.push(s.id); break; }
      if (st >= 200 && st < 300) pushed++;
    }
  }
  if (gone.length) { for (const id of gone) delete subs[id]; await env.ALERTS.put("subs", JSON.stringify(subs)); }
  if (changed) { for (const [k, v] of Object.entries(sent)) if (now - v.at > (k.startsWith("r:") ? 96 : 48) * H) delete sent[k]; await env.ALERTS.put("sent", JSON.stringify(sent)); }
  return { subs: list.length, pushed, removed: gone.length };
}

// ---------- web endpoints (called by the app) ----------
async function handle(req, env) {
  const url = new URL(req.url), origin = req.headers.get("Origin") || "";
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(origin) });
  if (url.pathname === "/vapid") return json({ publicKey: (await vapidKeys(env)).publicKey }, 200, origin);
  if (url.pathname === "/" && req.method === "GET") { const subs = (await env.ALERTS.get("subs", "json")) || {}; return json({ ok: true, phones: Object.keys(subs).length }, 200, origin); }
  if (req.method !== "POST") return json({ error: "not found" }, 404, origin);
  let b; try { b = await req.json(); } catch { return json({ error: "bad json" }, 400, origin); }
  const sub = b.subscription, endpoint = sub?.endpoint || b.endpoint;
  if (!endpoint || !/^https:\/\//.test(endpoint)) return json({ error: "missing subscription" }, 400, origin);
  const id = await idOf(endpoint), subs = (await env.ALERTS.get("subs", "json")) || {};
  if (url.pathname === "/subscribe") {
    const spot = Array.isArray(b.spot) && b.spot.length === 2 && b.spot.every(Number.isFinite) && Math.abs(b.spot[0]) <= 90 && Math.abs(b.spot[1]) <= 180 ? b.spot.map(x => +(+x).toFixed(4)) : null;
    if (!spot || !sub?.keys?.p256dh || !sub?.keys?.auth) return json({ error: "need subscription keys and a spot" }, 400, origin);
    if (!subs[id] && Object.keys(subs).length >= MAX_SUBS) return json({ error: "full" }, 503, origin);
    const prefs = {}; for (const k of ["warnings", "watches", "approach", "upgrades", "couplets"]) prefs[k] = !!(b.prefs || {})[k];
    subs[id] = { id, sub: { endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } }, spot, prefs, tz: String(b.tz || "America/Chicago").slice(0, 40), place: String(b.place || "").slice(0, 80), updated: Date.now(), created: subs[id]?.created || Date.now() };
    await env.ALERTS.put("subs", JSON.stringify(subs));
    return json({ ok: true, id }, 200, origin);
  }
  if (url.pathname === "/unsubscribe") { if (subs[id]) { delete subs[id]; await env.ALERTS.put("subs", JSON.stringify(subs)); } return json({ ok: true }, 200, origin); }
  if (url.pathname === "/test") {
    const s = subs[id]; if (!s) return json({ error: "not signed up" }, 404, origin);
    const st = await sendPush(s.sub, { title: "Alerts are on", body: `You'll get storm alerts for ${s.place || "your spot"}. This is a test.`, tag: "test" }, await vapidKeys(env), SITE, { ttl: 600 });
    return json({ ok: st >= 200 && st < 300, status: st }, 200, origin);
  }
  return json({ error: "not found" }, 404, origin);
}

export default {
  fetch: (req, env) => handle(req, env).catch(e => json({ error: String(e.message || e) }, 500)),
  scheduled: (event, env, ctx) => ctx.waitUntil(check(env, event.cron === "*/15 * * * *" ? "slow" : "fast").then(r => console.log(event.cron, JSON.stringify(r)))),
};
