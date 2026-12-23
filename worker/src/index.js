// Stormline alerts server (Cloudflare Worker + KV).
//
// Phones sign up from the app with their spot and the alerts they want. Every 2 minutes this checks each spot for:
//   - NWS warnings and watches (tornado, severe thunderstorm, flash flood)                      [Beginner, on by default]
//   - every other NWS warning (flood, winter, heat, wind, fire, hurricane...) in plain words      [Beginner, on by default]
//   - confirmed storm reports near the spot: tornado within 25 mi, big hail / wind within 10 mi    [Beginner, on by default]
//   - supercells within 60 miles                                                                   [Advanced, opt-in]
//   - a strong storm heading for the spot (NEXRAD storm tracking), with an arrival time           [only if storm countdowns are off]
//   - high-chance couplets (30%+) or a TVS within 60 miles (from the app's own couplet log)       [Advanced, opt-in]
// and every 15 minutes for SPC upgrades at the spot (today, tomorrow, day 3)                      [Advanced, opt-in]
// On the odd minutes, a separate check reads the live radar along the storm path through each spot (scan-core.js,
// the same engine as the app's timers) for storm countdowns: "storm reaches you in ~10 min", "storm has passed /
// all clear". It runs on its own so it can never slow down or break the warnings check.        [Beginner, on by default]
// Spots past radar's reach in the Gulf (platforms, rigs, boats) get theirs from satellite lightning instead (seaAlerts).
// Each alert goes out once per phone, and each warning once (its updates only when the danger goes up). Nearby-tornado alerts
// are thinned so one storm doesn't set off a string of them (see calmNearby). Phones that uninstall or block notifications are
// dropped automatically.
//
// KV keys: "vapid" (server push identity), "subs" (all sign-ups, read by the crons), "sub:<id>" (each phone's own record, the
// source of truth), "sent" / "sentS" / "sentT" (what each kind of check has sent, 2 days), "hb" (when each check last ran).
import { generateVapid, sendPush } from "./webpush.js";
import ScanCore from "../../scan-core.js";
import L3Core from "../../l3-core.js";
import SeaNext from "../../sea-next.js";

const SITE = "https://koreyamos-tech.github.io/Stormmap/";
const FB_KEY_HASH = "e135817c6109aae8f14bc24218ad9cac8c07d049f62d42a9454dc93dd85abeb3";
const ORIGINS = ["https://koreyamos-tech.github.io"];
const UA = { "User-Agent": "Stormline alerts (github.com/koreyamos-tech/Stormmap)", Accept: "application/geo+json, application/json" };
const DATA = "https://raw.githubusercontent.com/koreyamos-tech/Stormmap/data/data/";
const OUT = "https://www.spc.noaa.gov/products/outlook/";
const MAX_SUBS = 1000; // alert records (a phone can hold up to 7: home, current location, 5 watched places); Workers Paid allows the pushes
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
// Every outside request gives up after 8 seconds: a source that accepts the connection and never answers (IEM, Dec 6 2026)
// must not hold up a whole check. Warnings and storm reports are always read fresh (fresh = true): a 60-second edge cache could
// hold a brand-new tornado warning back for up to a minute. Slower-moving data (outlooks, radar lists, learn.json) keeps it.
async function getJSON(url, headers = UA, { fresh = false, timeout = 8000 } = {}) {
  const r = await fetch(url, { headers, ...(fresh ? { cache: "no-store" } : { cf: { cacheTtl: 60 } }), signal: AbortSignal.timeout(timeout) });
  if (!r.ok) throw new Error(`${new URL(url).host} ${r.status}`); return r.json(); }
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

// ---------- every other kind of warning, in plain words ----------
const MARINE = /Marine|Gale|Small Craft|Hazardous Seas|Freezing Spray|Hurricane Force Wind|^Storm Warning|Brisk Wind|Low Water/i;
const isHazard = ev => !["Tornado Warning", "Severe Thunderstorm Warning", "Flash Flood Warning"].includes(ev) && !MARINE.test(ev)
  && (/Warning$/.test(ev) || /Evacuation|Shelter In Place|Civil (Danger|Emergency)/i.test(ev));
const HAZARD_HELP = [
  [/Hurricane|Tropical Storm|Storm Surge/i, "Follow evacuation orders. Bring in outdoor items, charge phones, and have water, food and medicine for several days.", true],
  [/Tsunami/i, "Move to high ground or inland now.", true],
  [/Evacuation|Shelter In Place|Civil|Nuclear|Hazardous Materials|Radiological/i, "Follow instructions from local officials right away.", true],
  [/Extreme Wind/i, "Take shelter now in a small interior room on the lowest floor, as you would for a tornado.", true],
  [/Flood/i, "Stay away from low spots and creeks, and never drive into water on the road: turn around, don't drown.", false],
  [/Heat/i, "Drink water, stay in air conditioning in the afternoon, check on older neighbors, and never leave kids or pets in a car.", false],
  [/Winter|Ice|Snow|Blizzard|Freez|Frost|Cold|Chill|Sleet/i, "Limit travel, keep a blanket and charger in the car, protect pipes and pets, and dress in layers.", false],
  [/Wind/i, "Secure loose outdoor items and watch for falling branches and downed power lines.", false],
  [/Fire|Red Flag/i, "No outdoor burning. Be ready to leave quickly if a fire starts nearby.", false],
  [/Dust/i, "If you're driving, pull off the road, turn off your lights and keep your foot off the brake until it passes.", false],
];
const hazardHelp = ev => { const h = HAZARD_HELP.find(([re]) => re.test(ev)); return h ? [h[1], h[2]] : ["Follow the instructions from your local officials and check the app for details.", false]; };

// ---------- what to tell one phone ----------
// Each returns [{key, title, body, urgent, ttl, url}]; key makes sure it's sent only once.

// One alert per warning, not per NWS message. The NWS sends a new message (with a new ID) every time it updates a warning, often
// every 15-30 minutes as a storm moves in, so warnings are tracked by their VTEC event (office, type, number), which stays the same
// through every update. An update alerts again only when the danger goes up (level below).
export function vtecKey(a) {
  const all = ((a.parameters || {}).VTEC || []).map(String), live = all.find(v => !/^\/?[A-Z]\.(UPG|CAN|EXP)\./.test(v)) || all[0] || ""; // skip an event this message upgrades, cancels or expires
  const m = /\.([A-Z]{4})\.([A-Z]{2})\.([A-Z])\.(\d{4})\./.exec(live);
  return m ? `${m[1]}.${m[2]}${m[3]}.${m[4]}` : a.id;
}
// 0 = as issued, 1 = tornado confirmed, 2 = "considerable" tornado or flash flood / "destructive" thunderstorm tag,
// 3 = tornado emergency or flash flood emergency. (Headlines aren't used: they carry sender names like "Emergency Management".)
export function dangerLevel(a) {
  const p = a.parameters || {}, tag = k => String((p[k] || [])[0] || "").toUpperCase();
  if (/TORNADO EMERGENCY|FLASH FLOOD EMERGENCY/i.test(a.description || "") || tag("tornadoDamageThreat") === "CATASTROPHIC" || tag("flashFloodDamageThreat") === "CATASTROPHIC") return 3;
  if (tag("tornadoDamageThreat") === "CONSIDERABLE" || tag("thunderstormDamageThreat") === "DESTRUCTIVE" || tag("flashFloodDamageThreat") === "CONSIDERABLE") return 2;
  return tag("tornadoDetection") === "OBSERVED" ? 1 : 0;
}
// The highest level already alerted for this warning on this phone (-1 = none). Also honors alerts sent under the old per-message keys.
// The sent store, grouped by phone once per run (it used to be scanned in full for every alert for every phone).
const SENT_IDX = new WeakMap();
function sentFor(sent, id) {
  if (!sent || typeof sent !== "object") return [];
  let idx = SENT_IDX.get(sent);
  if (!idx) { idx = new Map(); for (const e of Object.entries(sent)) { const sid = e[0].slice(e[0].lastIndexOf(":") + 1); let a = idx.get(sid); if (!a) idx.set(sid, a = []); a.push(e); } SENT_IDX.set(sent, idx); }
  return idx.get(id) || [];
}
function sentLevel(sent, prefix, vk, a, sub) {
  let lv = -1; const old = new Set([a.id, ...(a.references || []).map(r => r.identifier || r["@id"])].filter(Boolean).map(id => `${prefix}${id}:${sub.id}`));
  for (const [k, v] of sentFor(sent, sub.id)) {
    if (v.skip || !v.ok) continue; // held back (quiet hours, cap) or never accepted by the push service: not "already told"
    if (k.startsWith(`${prefix}${vk}:L`)) lv = Math.max(lv, +k.slice(prefix.length + vk.length + 2, prefix.length + vk.length + 3) || 0);
    else if (old.has(k)) lv = Math.max(lv, 0);
  }
  return lv;
}
const TOR_TITLE = ["Tornado Warning for your spot", "Tornado confirmed: Tornado Warning for your spot", "Dangerous tornado: Tornado Warning for your spot", "TORNADO EMERGENCY for your spot"];
export function warningAlerts(alerts, sub, sent = {}) {
  const out = [], p = sub.prefs || {};
  for (const a of alerts) {
    const ev = a.event, until = a.ends || a.expires ? ` until ${clock(Date.parse(a.ends || a.expires), sub.tz)}` : "";
    const vk = vtecKey(a), lv = /Warning$/.test(ev) ? dangerLevel(a) : 0, prev = sentLevel(sent, "w:", vk, a, sub);
    if (prev >= lv) continue; // already told this phone about this warning, and it hasn't gotten more dangerous
    const key = `w:${vk}:L${lv}`, upd = prev >= 0, exp = Date.parse(a.ends || a.expires) || undefined; // exp: an urgent push is retried until then
    const add = m => out.push(exp ? { ...m, exp } : m);
    if (ev === "Tornado Warning" && p.warnings !== false)
      add({ key, urgent: true, ttl: 1800, title: TOR_TITLE[lv],
        body: `${lv >= 1 ? "A tornado is on the ground. " : ""}Take shelter now${until}: lowest floor, interior room, away from windows. Cover your head.` });
    else if (ev === "Severe Thunderstorm Warning" && p.warnings !== false)
      add({ key, urgent: true, ttl: 1800, title: lv >= 2 ? `${upd ? "Upgraded: d" : "D"}estructive Severe Thunderstorm Warning` : "Severe Thunderstorm Warning",
        body: lv >= 2 ? `Destructive wind or very large hail expected at your spot${until}. Get to an interior room away from windows now.` : `Damaging wind and large hail possible at your spot${until}. Get indoors, away from windows.` });
    else if (ev === "Flash Flood Warning" && p.warnings !== false)
      add({ key, urgent: true, ttl: 3600, title: lv >= 3 ? "FLASH FLOOD EMERGENCY" : lv >= 2 ? "Flash Flood Warning: considerable damage threat" : "Flash Flood Warning", body: `Flooding is happening or about to${until}. Never drive into water on the road.` });
    else if (p.hazards !== false && isHazard(ev)) { const [help, urgent] = hazardHelp(ev);
      add({ key, urgent, ttl: 3 * 3600, title: `${ev} for your spot`, body: `${help}${until ? ` In effect${until}.` : ""}` }); }
    else if ((ev === "Tornado Watch" || ev === "Severe Thunderstorm Watch") && p.watches !== false)
      add({ key, urgent: false, ttl: 3 * 3600, title: ev, body: `Conditions are right for ${ev === "Tornado Watch" ? "tornadoes" : "severe storms"} near you${until}. Be ready to act if a warning is issued.` });
  }
  return out;
}

// Nearby-tornado alerts (tornado warnings that don't cover the spot, tornado reports within 50 mi) are usually about one storm
// seen several ways, so they're thinned out: none while the spot has its own Tornado Warning (the phone was already told to take
// shelter), and after one goes out, nothing for 30 minutes unless a new one is less than half as far away, or a tornado is
// confirmed within 25 mi. Everything else passes through untouched.
export function calmNearby(msgs, sub, sent, mine, now = Date.now()) {
  const underTor = (sub.prefs || {}).warnings !== false && (mine || []).some(a => a.event === "Tornado Warning"); // only if this phone gets warning alerts
  const recent = sentFor(sent, sub.id).filter(([, v]) => v.ok && !v.skip && v.d != null && now - v.at < 45 * 60e3).map(([, v]) => ({ d: v.d, cf: !!v.cf })); // 45 min: as long as a report can alert
  const out = [];
  for (const m of [...msgs].sort((a, b) => (a.near ? a.d : -1) - (b.near ? b.d : -1))) {
    if (!m.near) { out.push(m); continue; }
    if (underTor) continue;
    const closest = Math.min(Infinity, ...recent.map(r => r.d)), firstConfirmed = m.confirmed && m.d <= 40.2 && !recent.some(r => r.cf);
    if (m.d < closest / 2 || firstConfirmed) { out.push(m); recent.push({ d: m.d, cf: !!m.confirmed }); }
  }
  return out;
}

// A strong storm (50+ dBZ) whose track passes within ~8 miles of the spot in the next 10-45 minutes.
export function approachAlerts(cells, sub, now = Date.now()) {
  const pr = sub.prefs || {}; if (pr.approach === false || pr.timers !== false) return [];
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

// Confirmed storm reports near the spot (NWS Local Storm Reports, last 45 min): a tornado within 25 mi (any source),
// or hail 1.75"+ / 70+ mph wind / wind damage within 10 mi from spotters, officials or instruments.     [Beginner, on by default]
export function reportAlerts(lsrs, sub, now = Date.now()) {
  if ((sub.prefs || {}).reports === false || !lsrs?.length) return [];
  const out = [];
  for (const r of lsrs) {
    const t = Date.parse(r.valid); if (!(now - t < 45 * 60e3)) continue;
    const d = km(sub.spot, [r.lat, r.lon]), src = ScanCore.reportSource(r.source), mag = +r.magf || 0, kt = /kt|knot/i.test(r.unit || "") ? mag : mag / 1.15;
    const tor = r.typetext === "TORNADO" && d <= 80.5; // any tornado report within 50 miles
    const big = src.confirmed && d <= 16.1 && ((r.typetext === "HAIL" && mag >= 1.75) || (r.typetext === "TSTM WND GST" && kt >= 61) || r.typetext === "TSTM WND DMG");
    if (!tor && !big) continue;
    const what = r.typetext === "TORNADO" ? "Tornado" : r.typetext === "HAIL" ? `${mag}" hail` : r.typetext === "TSTM WND GST" ? `${Math.round(kt * 1.15)} mph wind gust` : "Wind damage";
    const where = `${Math.round(d * 0.621)} mi ${dirName(bearing(sub.spot, [r.lat, r.lon]))} of you`;
    out.push({ key: `rp:${String(r.product_id || "").slice(0, 12)}:${(+r.lat).toFixed(2)},${(+r.lon).toFixed(2)}:${r.typetext.slice(0, 4)}`, urgent: tor, ttl: 1800, ...(tor ? { near: true, d, confirmed: true, exp: t + 45 * 60e3 } : {}),
      title: `${what} reported ${where}`, body: `${src.label}${src.confirmed ? " ✓" : ""} · ${clock(t, sub.tz)} · ${String(r.city || "").replace(/^(\d+(?:\.\d+)?) ([NSEW]{1,3}) (.+)$/, "$1 mi $2 of $3")}, ${r.state}.${r.remark ? " " + String(r.remark).slice(0, 110) : ""}${tor ? " Be ready to take shelter." : ""}` });
  }
  return out.slice(0, 2);
}
// Chasers: a supercell (strong rotating core, see scan-core.js) within 60 mi. One alert per storm.   [Advanced, opt-in]
export function supercellAlerts(cells, sub, sent, now = Date.now()) {
  if (!(sub.prefs || {}).supercells) return [];
  const out = [], seen = Object.entries(sent).filter(([k, v]) => k.startsWith("sc:") && k.endsWith(":" + sub.id) && now - v.at < 45 * 60e3 && v.pos).map(([, v]) => v.pos);
  for (const c of cells) {
    if (!ScanCore.isSupercell(c)) continue;
    const d = km(sub.spot, [c.lat, c.lon]); if (d > 97) continue;
    if (seen.some(p => km(p, [c.lat, c.lon]) < 15)) continue; // already alerted for this storm (its radar ID can change)
    const meso = parseInt(c.meso) || 0, tvs = c.tvs && c.tvs !== "NONE";
    out.push({ key: `sc:${c.nexrad}${c.storm_id}:${Math.floor(now / (3 * H))}`, urgent: false, ttl: 1800, pos: [+c.lat.toFixed(3), +c.lon.toFixed(3)],
      title: `Supercell ${Math.round(d * 0.621)} mi ${dirName(bearing(sub.spot, [c.lat, c.lon]))} of you`,
      body: `${tvs ? "Tornado vortex signature, " : ""}rotation strength ${meso} in a ${c.max_dbz} dBZ core (K${c.nexrad})${c.max_size >= 0.75 ? `, hail to ${c.max_size}"` : ""}, moving ${dirName((c.drct + 180) % 360)} at ${Math.round(c.sknt * 1.15)} mph.` });
  }
  return out.slice(0, 2);
}

// A tornado warning within 50 miles that does NOT cover the spot (the ones that do are handled by warningAlerts). Always urgent.
function nearKm(spot, g) { if (!g) return Infinity; if (inGeom(spot[1], spot[0], g)) return 0;
  const polys = g.type === "Polygon" ? [g.coordinates] : g.type === "MultiPolygon" ? g.coordinates : []; let best = Infinity, at = null;
  for (const P of polys) { const r = P[0]; for (let i = 0; i < r.length; i++) { const a = r[i], b = r[(i + 1) % r.length];
    for (const f of [0, 0.5]) { const q = [a[1] + (b[1] - a[1]) * f, a[0] + (b[0] - a[0]) * f], d = km(spot, q); if (d < best) { best = d; at = q; } } } }
  return { d: best, at }; }
export function nearTornadoAlerts(torWarns, sub, mine, sent = {}, now = Date.now()) {
  if ((sub.prefs || {}).warnings === false || !torWarns?.length) return [];
  const out = [], mineIds = new Set((mine || []).map(a => vtecKey(a)));
  for (const f of torWarns) { const a = f.properties || {}, vk = vtecKey(a); if (a.event !== "Tornado Warning" || mineIds.has(vk) || Date.parse(a.ends || a.expires) < now) continue;
    if (sentLevel(sent, "w:", vk, a, sub) >= 0) continue; // this phone was already told to take shelter for this warning (its polygon has since been trimmed past the spot)
    const n = nearKm(sub.spot, f.geometry); if (!n || n === Infinity || !(n.d > 0) || n.d > 80.5) continue;
    const obs = dangerLevel(a) >= 1, lv = obs ? 1 : 0;
    if (sentLevel(sent, "tn:", vk, a, sub) >= lv) continue; // one alert per warning; again only if a tornado gets confirmed
    out.push({ key: `tn:${vk}:L${lv}`, urgent: true, ttl: 1800, exp: Date.parse(a.ends || a.expires) || undefined, near: true, d: n.d, confirmed: obs, title: `${obs ? "Confirmed tornado" : "Tornado warning"} ${Math.round(n.d * 0.621)} mi ${dirName(bearing(sub.spot, n.at))} of you`,
      body: `Not for your spot yet. ${a.areaDesc ? `Covers ${String(a.areaDesc).slice(0, 70)}` : "Nearby"} until ${clock(Date.parse(a.ends || a.expires), sub.tz)}. Know where you'd shelter and watch for a warning of your own.` }); }
  return out.slice(0, 2);
}

// Advanced: couplets the app logged with a 30%+ tornado chance (last seen within 12 min), or a TVS, within 60 miles.
export function coupletAlerts(couplets, cells, sub, now = Date.now(), sent = {}) {
  if (!(sub.prefs || {}).couplets) return [];
  const out = [], add = (d, m) => { if (!sent[`${m.key}:${sub.id}`]?.ok) out.push({ d, m }); }; // already told about this one: it must not take a new one's place
  for (const tr of couplets?.recent || []) {
    if (tr.pmax < 0.3 || now - Date.parse(tr.last) > 12 * 60e3) continue;
    const d = km(sub.spot, [tr.lat, tr.lon]); if (d > 97) continue;
    add(d, { key: `c:${tr.id}`, urgent: false, ttl: 1200, title: `Couplet: ~${Math.round(tr.pmax * 100)}% tornado chance`,
      body: `Near ${tr.place}, ${Math.round(d * 0.621)} mi ${dirName(bearing(sub.spot, [tr.lat, tr.lon]))} of your spot. ${tr.vrotMax} kt rotation.` });
  }
  for (const c of cells) {
    if (!c.tvs || c.tvs === "NONE") continue;
    const d = km(sub.spot, [c.lat, c.lon]); if (d > 97) continue;
    add(d, { key: `t:${c.nexrad}${c.storm_id}:${new Date(c.valid).toISOString().slice(0, 13)}`, urgent: false, ttl: 1200, title: "TVS on radar",
      body: `Tornado vortex signature ${Math.round(d * 0.621)} mi ${dirName(bearing(sub.spot, [c.lat, c.lon]))} of your spot (K${c.nexrad}), moving ${dirName((c.drct + 180) % 360)} at ${Math.round(c.sknt * 1.15)} mph.` });
  }
  return out.sort((a, b) => a.d - b.d).slice(0, 2).map(o => o.m); // nearest first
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

// Storm countdowns from the radar timeline (scan-core.js): a storm ~10 minutes out, and when one has just passed.
const dur = ms => { const m = Math.round(ms / 60e3); return m >= 90 ? `${Math.round(m / 60)} hr` : m >= 60 ? `1 hr ${m - 60} min` : `${Math.max(1, m)} min`; };
// warnings: the NWS alerts at the spot right now (array), or null if they couldn't be checked. Only needed for the "passed" message.
export function timerAlerts(res, sub, cells, sent, now = Date.now(), warnings = []) {
  if (!res || res.slow || res.error || (sub.prefs || {}).timers === false) return []; // never alert off a failed or stale radar read
  const out = [], tz = sub.tz;
  const last = prefix => Object.entries(sent).filter(([k]) => k.startsWith(prefix) && k.endsWith(":" + sub.id)).map(([, v]) => v).sort((a, b) => b.at - a.at)[0];
  const say = sg => { const d = ScanCore.dangers(sg, res.kmh, cells); return d[0][0] >= 45 ? d[0][2] : d.some(x => x[1] === "rain") ? "Heavy rain and lightning" : "Lightning"; };
  if (!res.over && res.next && res.next.maxDbz >= 45) {
    const m = (res.next.arrive - now) / 60e3, d = ScanCore.dangers(res.next, res.kmh, cells), prev = last("tm:a:");
    // one alert per storm: a new one only if it's a different storm (arrives 20+ min after the last one alerted) or a more dangerous one
    const fresh = !prev || now - prev.at > 25 * 60e3 || Math.abs(res.next.arrive - (prev.arrive || 0)) > 20 * 60e3 || d[0][0] > (prev.rank || 0) + 10;
    if (m >= 3 && m <= 13 && fresh)
      out.push({ key: `tm:a:${Math.round(res.next.arrive / 900e3)}`, urgent: d[0][0] >= 65, ttl: 900, exp: Math.round(res.next.arrive), arrive: Math.round(res.next.arrive), rank: d[0][0], title: `Storm reaches you in ~${Math.max(1, Math.round(m))} min`,
        body: `${say(res.next)}. Around ${clock(res.next.arrive, tz)}, lasting about ${dur(res.next.dur)}${res.next.open ? "+" : ""}. Head inside before it gets there.` });
  }
  const ago = res.passed ? now - res.passed.at : null, prevP = last("tm:p:");
  if (res.passed && res.passed.maxDbz >= 45 && ago >= 60e3 && ago <= 10 * 60e3 && !(prevP && now - prevP.at < 25 * 60e3)) {
    const nx = res.next && res.next.arrive - now < 3 * H ? res.next : null, key = `tm:p:${Math.round(res.passed.at / 900e3)}`;
    const warn = (warnings || []).find(a => /Warning$/.test(a.event) && !/Marine|Gale|Small Craft/i.test(a.event));
    // receipt: what the arrival alert said vs when the radar first had it overhead
    const arr = last("tm:a:"), hit = last("tm:h:"), receipt = arr && arr.arrive && hit && hit.actual && Math.abs(hit.actual - arr.arrive) < 60 * 60e3 && now - arr.at < 3 * H
      ? ` We said it would arrive ${clock(arr.arrive, tz)}; it got here ${clock(hit.actual, tz)}.` : "";
    let title, body;
    if (warn) { title = "Storm has passed"; body = `A ${warn.event} is still in effect${warn.ends || warn.expires ? ` until ${clock(Date.parse(warn.ends || warn.expires), tz)}` : ""}, so stay alert.${receipt}`; }
    else if (nx) { title = "Storm has passed"; body = `Next storm in ~${dur(nx.arrive - now)} (about ${clock(nx.arrive, tz)}): ${say(nx).toLowerCase()}.${receipt}`; }
    else if (warnings == null) { title = "Storm has passed"; body = `Radar shows nothing else lined up toward you right now, but warnings couldn't be checked, so stay alert.${receipt}`; }
    else { title = "All clear"; body = `The storm has passed and no warnings are in effect. Radar shows nothing else lined up toward you right now.${receipt}`; }
    out.push({ key, urgent: false, ttl: 1800, title, body });
  }
  return out;
}
// Offshore, where no radar reaches. r = SeaNext.look(...) for the spot, null when the satellite data is missing or old.
//   sea:l  lightning is likely within 10 miles soon          sea:a  it's here (once per storm)
//   sea:c  all clear: 30 minutes seen without any            sea:x  the data stopped while a storm was here: no all clear can be called
// "sea:s" remembers the last flash seen near the spot, so a new storm (30+ quiet minutes later) always gets its own alert, whatever happened to
// the alerts before it. Only delivered alerts count as told: a failed or held-back one is made again on the next check.
const seaSaid = (sent, id, k) => Object.entries(sent).filter(([q, v]) => q.startsWith(k) && q.endsWith(":" + id) && v.ok && !v.skip).map(([, v]) => v).sort((a, b) => b.at - a.at)[0] || null;
export function seaAlerts(r, sub, sent, now = Date.now()) {
  if ((sub.prefs || {}).timers === false) return [];
  const M = 60e3, tz = sub.tz, slot = Math.round(now / 900e3), F = 5 * M, said = k => seaSaid(sent, sub.id, k), told = said("sea:a:"), clear = said("sea:c:"), seen = sent["sea:s:" + sub.id]?.last || 0;
  const open = told && now - told.at < 12 * H && !(clear && clear.at > told.at) ? told : null; // told about a storm, all clear not given yet
  const m = (k, title, body, ttl = 900) => [{ key: `sea:${k}:${slot}`, urgent: false, nocap: true, ttl, title, body }];
  if (!r) { const x = said("sea:x:"); return open && now - Math.max(seen, open.at) < 3 * H && !(x && x.at > open.at) ? m("x", "Offshore storm data has stopped", `The last lightning check near you was a while ago, so the app can't call the all clear. Go by the weather watch where you are until it's back.`, 1800) : []; }
  if (r.here) { if (open && r.last - Math.max(seen, open.at) < SeaNext.CLEAR * M) return []; // the same storm, still going
    return m("a", "Lightning within 10 miles of you", `${r.end.open ? "It could go on for more than an hour." : `Most likely moving off between ${clock(Math.floor(r.end.from / F) * F, tz)} and ${clock(Math.ceil(r.end.to / F) * F, tz)}.`} Head inside, and wait for 30 minutes without lightning.`); }
  if (open && !r.clearAt) return m("c", "All clear: 30 minutes without lightning", `${r.last || seen ? `The last lightning within 10 miles was around ${clock(r.last || seen, tz)}. ` : ""}About ${SeaNext.tenths(Math.max(0.2, r.p60))} times, more comes within the hour.`, 1800);
  const likely = said("sea:l:");
  if (!open && !r.clearAt && r.p30 >= 0.5 && !(likely && now - likely.at < 60 * M)) return m("l", "Storm likely reaching you soon", `About a ${SeaNext.tenths(r.p30)} chance of lightning within 10 miles in the next 30 minutes${r.start.from - now > 4 * M ? `, as early as ${clock(Math.floor(r.start.from / F) * F, tz)}` : ""}. Start wrapping up outside.`);
  return [];
}
// Remember the newest flash near the spot (after the alerts are decided). Saved only when it has moved on by 5 minutes or more.
export function seaSeen(r, sub, sent, now = Date.now()) { const k = "sea:s:" + sub.id, was = sent[k]?.last || 0; if (!r || !r.last || r.last - was < 5 * 60e3) return false; sent[k] = { at: now, ok: true, last: r.last }; return true; }
// The satellite's storm chances (data/gulf-next.json), only when someone has a spot out there. An old file still says which spots are offshore.
async function seaFile(run, list, now) {
  if (!list.some(s => s.spot[0] >= 18 && s.spot[0] <= 31.5 && s.spot[1] >= -98.5 && s.spot[1] <= -79)) return null;
  try { const g = SeaNext.decode(await run.json(DATA + "gulf-next.json?t=" + Math.floor(now / 60e3), {})); if (now - g.t > SeaNext.OLD) run.fail("offshore chances", `${Math.round((now - g.t) / 60e3)} min old`); return g; } catch (e) { run.fail("offshore chances", e); return null; }
}
let LUT = null;
const fetchBytes = async (url, range) => { const r = await fetch(url, { headers: { "User-Agent": UA["User-Agent"], ...(range ? { Range: range } : {}) }, cf: { cacheTtl: 60 }, signal: AbortSignal.timeout(10000) });
  if (!r.ok && r.status !== 206) throw new Error(`radar ${r.status}`); return new Uint8Array(await r.arrayBuffer()); };
const inflate = async b => new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream("deflate"))).arrayBuffer());
async function radarReader(run, now) { if (!LUT) { run.n++; LUT = ScanCore.paletteLUT(await fetchBytes(ScanCore.PALETTE, "bytes=0-4095")); }
  return ScanCore.radarReader({ fetchBytes: u => { run.n++; return fetchBytes(u); }, inflate, lut: LUT, z: 8, stamp: Math.floor(now / 300000) }); }
// The radar picture's own time, or null if it can't be read or is more than 12 minutes old (stale radar = unknown, never "clear").
const radarTime = async (run, now) => { try { const t = Date.parse((await run.json("https://mesonet.agron.iastate.edu/data/gis/images/4326/USCOMP/n0q_0.json", {})).meta.valid);
  return t && now - t < 12 * 60e3 ? Math.min(t, now) : null; } catch { return null; } };
// IEM can answer with an empty or frozen storm list while looking healthy (Dec 6, 2026): unless its newest storm is under 20
// minutes old, it counts as down and the caller uses the backup radar files.
const loadCells = async run => { const c = (await run.json("https://mesonet.agron.iastate.edu/geojson/nexrad_attr.geojson?t=" + Math.floor(Date.now() / 60e3))).features.map(f => ({ ...f.properties, lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0] }));
  if (!c.some(x => Date.now() - Date.parse(x.valid) < 20 * 60e3)) throw new Error("storm cells stale or empty"); return c; };

// ---------- delivery ----------
// Workers Paid allows 10,000 outside requests per run and 6 open connections at a time. Lookups and pushes are counted apart,
// so lookups can never use up the room for pushes (until Dec 2026 they shared a 45-request budget sized for the free plan, and
// a busy run could hold every push back). Urgent pushes (warnings for the spot, tornado reports, dangerous-storm countdowns)
// are never held back short of the platform's own limit. Other pushes get up to PUSH_BUDGET a run; the rest go out on the next
// run (2 min), most urgent first.
export const SUBREQ_LIMIT = 9000; // under Cloudflare's 10,000, with room for KV reads and writes
export const PUSH_BUDGET = 1500;  // non-urgent pushes per run
const PARALLEL = 5;               // pushes in flight at once
const io = () => { const run = { n: 0, pushes: 0, errs: [] };
  run.json = (url, headers = UA, opt) => { run.n++; return getJSON(url, headers, opt); };
  run.fail = (what, e) => { if (run.errs.length < 8) run.errs.push(`${what}: ${String(e?.message || e).slice(0, 90)}`); };
  return run; };
// A push counts as sent only when the push service accepts it. A failed urgent push is tried again every run until what it
// warns about is over (the warning ends, the report is 45 minutes old, the storm arrives), for at most 3 hours. Until Dec 2026
// it gave up after 3 tries and counted the warning as delivered. Other pushes still get 3 tries.
const URGENT_RETRY_MAX = 3 * H;
export function canSend(rec, m, now) {
  if (!rec) return true;
  if (rec.ok || rec.tries === undefined) return false; // sent, or recorded the old way
  if (m.urgent) return now < Math.min(m.exp || rec.at + (m.ttl || 1800) * 1000, rec.at + URGENT_RETRY_MAX);
  return rec.tries < 3;
}
export function inQuiet(s, now) {
  const q = s.prefs && s.prefs.quiet; if (!Array.isArray(q)) return false;
  let h; try { h = parseInt(new Date(now).toLocaleString("en-US", { hour: "numeric", hour12: false, timeZone: s.tz || "America/Chicago" })) % 24; } catch { return false; }
  return q[0] === q[1] ? false : q[0] < q[1] ? h >= q[0] && h < q[1] : h >= q[0] || h < q[1];
}
async function pool(items, n, fn) { const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const j = i++; out[j] = await fn(items[j]); } }));
  return out; }
const okStatus = st => st >= 200 && st < 300;
async function pushOne(run, s, m, vapid, send = sendPush) {
  const go = () => send(s.sub, { title: m.title, body: (s.tag ? `${s.tag}${s.place ? ` (${s.place})` : ""}: ` : "") + m.body, tag: m.key.slice(0, 60), urgent: m.urgent, url: SITE + (m.urgent ? "?view=home" : "") }, vapid, SITE,
    { ttl: m.ttl, urgency: m.urgent ? "high" : "normal", topic: m.urgent ? undefined : m.key }).catch(() => 0); // 0 = couldn't reach the push service
  let st = await go();
  // An urgent push that didn't go through gets one quick second try in this run (a push service hiccup), not just on the next run.
  if (m.urgent && !okStatus(st) && st !== 404 && st !== 410 && (st === 0 || st === 429 || st >= 500) && run.n < SUBREQ_LIMIT) {
    await new Promise(r => setTimeout(r, 1000)); run.n++; st = await go(); }
  return st;
}
export async function sendAll(run, queue, sent, vapid, now, send = sendPush) {
  SENT_IDX.delete(sent); // records change below: the per-phone index is rebuilt if anything reads it again
  queue.sort((a, b) => (b[1].urgent ? 1 : 0) - (a[1].urgent ? 1 : 0));
  let pushed = 0, changed = false, deferred = 0, failed = 0; const gone = new Set(), jobs = [], planned = new Set(), nuRun = new Map();
  // 1) decide what goes out this run (in order, so the cap counts this run's pushes too)
  for (const [s, m] of queue) {
    const k = `${m.key}:${s.id}`, rec = sent[k]; if (planned.has(k)) continue;
    const heldForQuiet = rec && rec.skip === "quiet" && !inQuiet(s, now); // held back overnight and still in effect: send it now
    if (rec && !heldForQuiet && !canSend(rec, m, now)) continue;
    // Alert fatigue guard: non-urgent alerts are dropped during the phone's quiet hours and capped at 3 per check type per 12 hours.
    // Tornado, severe thunderstorm and flash flood warnings, tornado reports, dangerous-storm countdowns and tornado watches always go out.
    if (!m.urgent && m.title !== "Tornado Watch") { // (offshore lightning alerts keep quiet hours but have no cap: a platform can get several storms a day)
      const why = inQuiet(s, now) ? "quiet" : m.nocap ? null : Object.entries(sent).filter(([kk, v]) => v.nu && kk.endsWith(":" + s.id) && now - v.at < 12 * H).length + (nuRun.get(s.id) || 0) >= 3 ? "cap" : null;
      if (why) { sent[k] = { at: now, ok: true, skip: why }; changed = true; continue; }
    }
    if (run.n >= SUBREQ_LIMIT || (!m.urgent && run.pushes >= PUSH_BUDGET)) { deferred++; continue; }
    run.n++; run.pushes++; planned.add(k); if (!m.urgent && !m.nocap) nuRun.set(s.id, (nuRun.get(s.id) || 0) + 1);
    jobs.push([s, m, k, rec]);
  }
  // 2) send, a few at a time, urgent first
  const res = await pool(jobs, PARALLEL, ([s, m]) => pushOne(run, s, m, vapid, send));
  // 3) record what happened
  jobs.forEach(([s, m, k, rec], j) => { const st = res[j]; changed = true;
    if (st === 404 || st === 410) { gone.add(s.id); return; }
    if (okStatus(st)) { pushed++; sent[k] = { at: now, ok: true, ...(m.urgent || m.nocap ? {} : { nu: 1 }), ...(m.arrive ? { arrive: m.arrive, rank: m.rank } : {}), ...(m.pos ? { pos: m.pos } : {}), ...(m.near ? { d: Math.round(m.d * 10) / 10, ...(m.confirmed ? { cf: 1 } : {}) } : {}) }; }
    else { failed++; sent[k] = { at: rec?.at || now, tries: (rec?.tries || 0) + 1, st }; } });
  if (failed) run.fail("push", `${failed} of ${jobs.length} not accepted`);
  if (deferred) run.fail("push", `${deferred} held for the next run`);
  return { pushed, changed, deferred, failed, gone: [...gone] };
}
// Each kind of check keeps its own "sent" list, so two checks never overwrite each other's record.
const SENT = { fast: "sent", slow: "sentS", timer: "sentT" };
async function saveSent(env, kind, sent, now) {
  for (const [k, v] of Object.entries(sent)) if (now - v.at > (k.startsWith("r:") ? 96 : 48) * H) delete sent[k];
  await env.ALERTS.put(SENT[kind], JSON.stringify(sent));
}
// Phones whose push subscription is gone: removed from the list (re-read just before writing) and their own record deleted.
async function dropSubs(env, ids) {
  if (!ids.length) return;
  const fresh = (await env.ALERTS.get("subs", "json")) || {}; for (const id of ids) delete fresh[id];
  await env.ALERTS.put("subs", JSON.stringify(fresh)); for (const id of ids) await env.ALERTS.delete("sub:" + id);
}
// Heartbeat: when each check last finished (read by GET / and the app). Written at most every 10 min (fast) or 30 min (others),
// and at once when the warnings check changes state. The fast check also says how its warnings lookup went (warn): "ok" (NWS),
// "backup" (NWS down, Iowa State's warnings used) or "failing" (some phones' warnings couldn't be read from either), and warnOk
// is the last time every phone's warnings were read. Until Dec 2026 a failed lookup was silent and still counted as a check.
export function nextBeat(hb, kind, now, err, health) {
  hb = { ...hb };
  if (err) { hb.err = { kind, at: now, msg: String(err).slice(0, 200) }; return hb; }
  const state = health ? (health.missing ? "failing" : health.src === "backup" ? "backup" : "ok") : null;
  const due = now - (hb[kind] || 0) >= (kind === "fast" ? 10 : 30) * 60e3, flip = state && state !== hb.warn;
  if (!due && !flip) return null;
  hb[kind] = now;
  if (state) { hb.warn = state; if (state !== "failing") hb.warnOk = now;
    if (health.errs?.length) hb.probs = { at: now, msg: health.errs.join("; ").slice(0, 300) }; else if (state === "ok") delete hb.probs; }
  return hb;
}
async function beat(env, kind, now, err, health) {
  const hb = nextBeat((await env.ALERTS.get("hb", "json")) || {}, kind, now, err, health);
  if (hb) await env.ALERTS.put("hb", JSON.stringify(hb));
}

// ---------- NWS alerts for every phone ----------
// One lookup of every active alert in the states the phones are in, matched to each phone here (warning polygons by point,
// everything else by the phone's NWS zones). Not the whole country: on a busy day that list can run to tens of megabytes, more
// than a Worker's memory comfortably holds. If that lookup fails, one lookup per state (the old way). Phones signed up before zones were saved get a
// lookup at their point, and so does a check of only a few phones (the countdown check), which is cheaper than the whole list.
// If the NWS can't be reached for a phone, the fast check (backup: true) falls back to Iowa State's storm-based warnings feed,
// which carries the warnings that matter most (tornado, severe thunderstorm, flash flood, extreme wind, snow squall, dust storm).
// Returns a Map of phone id -> its alerts, or null if they couldn't be checked from any source. The map also carries
// .feed (the combined list, when it was read), .src ("nws" | "backup") and .missing (phones nothing could be read for).
const pkey = spot => spot.map(x => x.toFixed(2)).join(",");
const covers = (f, s) => f.geometry ? inGeom(s.spot[1], s.spot[0], f.geometry) : (f.properties.geocode?.UGC || []).some(u => (s.zones || []).includes(u));
const NWS_ACTIVE = "https://api.weather.gov/alerts/active";
async function alertsFor(run, list, { backup = false } = {}) {
  const out = new Map(), few = list.length <= 3, zoned = few ? [] : list.filter(s => stateOf(s) && s.zones?.length), zonedIds = new Set(zoned.map(s => s.id));
  let feed = null, byState = null; const byPoint = new Map();
  if (zoned.length) {
    const states = [...new Set(zoned.map(stateOf))].sort();
    try { feed = (await run.json(`${NWS_ACTIVE}?status=actual&area=${states.join(",")}`, UA, { fresh: true, timeout: 12000 })).features || []; } catch (e) { run.fail("NWS alerts for all phones' states", e); }
    if (!feed) { byState = new Map(zoned.map(s => [stateOf(s), null]));
      await Promise.all([...byState.keys()].map(async st => { try { byState.set(st, (await run.json(`${NWS_ACTIVE}?area=${st}`, UA, { fresh: true })).features); } catch (e) { run.fail(`NWS alerts for ${st}`, e); } })); }
  }
  for (const s of list) if (!zonedIds.has(s.id)) byPoint.set(pkey(s.spot), null);
  await Promise.all([...byPoint.keys()].map(async k => { try { byPoint.set(k, (await run.json(`${NWS_ACTIVE}?point=${k}`, UA, { fresh: true })).features.map(f => f.properties)); } catch (e) { run.fail("NWS alerts at a spot", e); } }));
  for (const s of list) {
    if (zonedIds.has(s.id)) { const f = feed || byState.get(stateOf(s)); out.set(s.id, f == null ? null : f.filter(x => covers(x, s)).map(x => x.properties)); }
    else out.set(s.id, byPoint.get(pkey(s.spot)) ?? null);
  }
  out.feed = feed; out.src = "nws";
  let missing = list.filter(s => out.get(s.id) == null);
  if (missing.length && backup) { const bk = await backupWarnings(run);
    if (bk) { out.src = "backup"; for (const s of missing) out.set(s.id, bk.filter(f => covers(f, s)).map(f => f.properties)); missing = []; } }
  out.missing = missing.length;
  return out;
}
// Backup warnings: Iowa State's storm-based warnings (the same feed the app's map uses), shaped like NWS alerts so a warning
// keeps the same key (office, type, number) whichever source it came from and is never sent twice. Read at most once a run.
const SBW_EVENT = { TO: "Tornado Warning", SV: "Severe Thunderstorm Warning", FF: "Flash Flood Warning", EW: "Extreme Wind Warning", SQ: "Snow Squall Warning", DS: "Dust Storm Warning" };
const WFO4 = { AFC: "PAFC", AFG: "PAFG", AJK: "PAJK", HFO: "PHFO", GUM: "PGUM", SJU: "TJSJ" }; // offices whose 4-letter ID doesn't start with K
export function sbwToAlerts(gj, now = Date.now()) {
  const out = [];
  for (const f of gj?.features || []) { const p = f.properties || {}, ev = SBW_EVENT[p.phenomena];
    if (!ev || p.significance !== "W" || !f.geometry || ["CAN", "EXP"].includes(p.status)) continue;
    const ends = p.polygon_end || p.expire; if (!(Date.parse(ends) > now)) continue;
    const wfo = String(p.wfo || "").toUpperCase(), off = WFO4[wfo] || (wfo.length === 3 ? "K" + wfo : wfo), num = +p.eventid;
    if (!/^[A-Z]{4}$/.test(off) || !(num > 0)) continue;
    const id = String(num).padStart(4, "0"), dmg = String(p.damagetag || "").toUpperCase(), tag = v => v ? [v] : [];
    const threat = { TO: "tornadoDamageThreat", SV: "thunderstormDamageThreat", FF: "flashFloodDamageThreat" }[p.phenomena];
    out.push({ type: "Feature", geometry: f.geometry, properties: { id: `iem:${off}.${p.phenomena}.${id}`, event: ev, ends, expires: p.expire || ends, areaDesc: "", src: "iem",
      description: p.is_emergency ? (p.phenomena === "FF" ? "FLASH FLOOD EMERGENCY" : p.phenomena === "TO" ? "TORNADO EMERGENCY" : "") : "",
      parameters: { VTEC: [`/O.CON.${off}.${p.phenomena}.W.${id}.000000T0000Z-000000T0000Z/`], tornadoDetection: tag(String(p.tornadotag || "").toUpperCase()), ...(threat ? { [threat]: tag(dmg) } : {}) } } });
  }
  return out;
}
async function backupWarnings(run) {
  if (run.sbw !== undefined) return run.sbw;
  try { run.sbw = sbwToAlerts(await run.json("https://mesonet.agron.iastate.edu/geojson/sbw.py?t=" + Math.floor(Date.now() / 60e3), { "User-Agent": UA["User-Agent"] }, { fresh: true }), Date.now()); }
  catch (e) { run.fail("backup warnings (Iowa State)", e); run.sbw = null; }
  return run.sbw;
}
// The phone's NWS zones and state (saved at sign-up; filled in later for older sign-ups).
// The spot's state, from its own NWS zone codes ("LAC073" -> LA). The saved state came from the nearest city, which can be across a state line.
const stateOf = s => ((s.zones || []).find(z => /^[A-Z]{2}[CZ]\d{3}$/.test(z)) || "").slice(0, 2) || s.state || null;
async function zonesOf(getJ, spot) {
  try { const p = (await getJ(`https://api.weather.gov/points/${spot[0].toFixed(4)},${spot[1].toFixed(4)}`)).properties;
    return { zones: [p.forecastZone, p.county, p.fireWeatherZone].filter(Boolean).map(u => String(u).split("/").pop()), state: p.relativeLocation?.properties?.state || null };
  } catch { return { zones: null, state: null }; }
}

// Timer corrections learned from graded storms (data/learn.json, refreshed every 30 minutes).
let learnAt = 0;
async function useLearn(run, now) { if (now - learnAt < 30 * 60e3) return; learnAt = now; try { ScanCore.setLearn(await run.json(DATA + "learn.json", {})); } catch { } }
// ---------- backup storm picture (when IEM is down or behind) ----------
// Each radar's composite reflectivity file (NCR) from NOAA's public Level III bucket: it carries the radar's own storm table
// (the same one IEM's storm feed is built from) and a 1 km reflectivity picture, and it isn't compressed, so it's cheap to read.
const L3B = "https://unidata-nexrad-level3.s3.amazonaws.com";
let SITES = null; const ncrMem = new Map();
async function radarSites(run) { if (!SITES) SITES = (await run.json(SITE + "data/nexrad.json", {})).sites.map(([id, lat, lon]) => ({ id, lat, lon })); return SITES; }
async function ncrFor(run, site, now) {
  const c = ncrMem.get(site); if (c && now - c.at < 100e3) return c.prod;
  const pre = t => { const d = new Date(t), z = n => String(n).padStart(2, "0"); return `${site}_NCR_${d.getUTCFullYear()}_${z(d.getUTCMonth() + 1)}_${z(d.getUTCDate())}_${z(d.getUTCHours())}`; };
  const keys = [];
  for (const t of new Date(now).getUTCMinutes() < 12 ? [now - 3600e3, now] : [now]) { run.n++; const r = await fetch(`${L3B}/?list-type=2&prefix=${pre(t)}`, { signal: AbortSignal.timeout(8000) }); if (r.ok) keys.push(...[...(await r.text()).matchAll(/<Key>([^<]+)<\/Key>/g)].map(m => m[1])); }
  const key = keys.sort().pop(); if (!key) return null;
  run.n++; const r = await fetch(`${L3B}/${key}`, { signal: AbortSignal.timeout(8000) }); if (!r.ok) return null;
  const prod = L3Core.parse(new Uint8Array(await r.arrayBuffer())); if (prod.code !== 37 || now - prod.time > 15 * 60e3) return null; // the time is the scan's START and the file posts when it ends (4-8 min later): 15+ min = unknown
  ncrMem.set(site, { at: now, prod }); if (ncrMem.size > 12) ncrMem.delete(ncrMem.keys().next().value);
  return prod;
}
// Storm cells, a reflectivity reader and the picture's time for one spot, from its (up to 3) nearest radars within 230 km.
// A point no radar covers reads as unknown (null) within 120 km of the spot, and as nothing beyond that: the backup can time a
// storm that is close, but can't promise what's far upstream.
export async function backupPicture(run, spot, now) {
  const near = (await radarSites(run)).map(r => [r, km(spot, [r.lat, r.lon])]).filter(x => x[1] < 230).sort((a, b) => a[1] - b[1]).slice(0, 3);
  const prods = []; for (const [r] of near) { try { const p = await ncrFor(run, r.id, now); if (p) prods.push({ id: r.id, p }); } catch { } if (prods.length >= 2) break; }
  if (!prods.length) return null;
  const dbzAt = async (la, lo) => { const order = prods.map(x => [x, km([la, lo], [x.p.lat, x.p.lon])]).sort((a, b) => a[1] - b[1]);
    for (const [x] of order) { const v = L3Core.rasterAt(x.p, la, lo); if (v != null) return v; }
    return km(spot, [la, lo]) > 120 ? 0 : null; };
  return { cells: prods.flatMap(x => L3Core.stormCells(x.p, x.id)), dbzAt, at: Math.min(now, Math.max(...prods.map(x => x.p.time))), radars: prods.map(x => x.id) };
}
// Which spots get a radar scan this run. Until Dec 23, 2026 it was 4 a run, taken in turns, sized for the free plan: on a busy day a
// spot could wait several runs, and an arrival alert only goes out 3 to 13 minutes ahead. Workers Paid allows 30 s of computing a run
// (100 spots take about 0.2 s), so up to SCAN_MAX spots are checked, those nearest a real storm first. When there are more, the
// nearest SCAN_NEAR always go and the rest take turns. Each spot's distance to its nearest 40+ dBZ storm is given (null = unknown).
export const SCAN_MAX = 120, SCAN_NEAR = 80, SCAN_BATCH = 40, SCAN_MS = 70e3;
export function pickSpots(list, distOf, now, max = SCAN_MAX, first = SCAN_NEAR) {
  const all = list.map(s => [s, distOf(s)]).sort((a, b) => (a[1] ?? 0) - (b[1] ?? 0)).map(x => x[0]), known = list.some(s => distOf(s) != null);
  if (!known) { const st = Math.floor(now / 120e3) * 13 % (all.length || 1); return [...all.slice(st), ...all.slice(0, st)].slice(0, max); } // backup radar is slower and may run out of time: start further along each run
  if (all.length <= max) return all;
  const keep = first, rest = all.slice(keep), take = max - keep, st = Math.floor(now / 120e3) * take % rest.length;
  return [...all.slice(0, keep), ...rest.slice(st), ...rest.slice(0, st)].slice(0, max);
}
async function timerCheck(env) {
  const run = io(), subs = (await env.ALERTS.get("subs", "json")) || {}, now = Date.now();
  const all = Object.values(subs).filter(s => (s.prefs || {}).timers !== false); if (!all.length) return { timers: 0 };
  // Offshore spots first: they need one small file and no radar. Past radar's reach (2) that's all they get. On open water radar still partly sees (1) they
  // also get radar's arrival alerts, but never its all clear, which can't see the lightning.
  const gulf = await seaFile(run, all, now), where = s => gulf ? SeaNext.covers(gulf, s.spot[0], s.spot[1]) : 0, out = all.filter(s => where(s) > 0), list = all.filter(s => where(s) !== 2); let seaPushed = 0, seaSent = null;
  if (out.length) { const sent = seaSent = (await env.ALERTS.get(SENT.timer, "json")) || {}, q = []; let noted = false;
    for (const s of out) { const r = SeaNext.look(gulf, s.spot[0], s.spot[1], now); for (const m of seaAlerts(r, s, sent, now)) q.push([s, m]); noted = seaSeen(r, s, sent, now) || noted; }
    const x = q.length ? await sendAll(run, q, sent, await vapidKeys(env), now) : { pushed: 0, changed: false, gone: [] }; seaPushed = x.pushed;
    if (x.changed || noted) await saveSent(env, "timer", sent, now); await dropSubs(env, x.gone); }
  if (!list.length) { await beat(env, "timer", now); return { timers: 0, offshore: out.length, pushed: seaPushed }; }
  // Normal: IEM's storm cells and radar mosaic. If either is down or behind, each spot is checked from NOAA's own radar files instead.
  let cells = null, at = null, dbzAt = null, backup = false;
  try { cells = await loadCells(run); } catch { backup = true; }
  // Only spots with a real storm (40+ dBZ) within 150 km need a radar scan, nearest storm first (pickSpots).
  const strong = backup ? [] : cells.filter(c => c.max_dbz >= 40), dist = new Map();
  if (!backup) for (const s of list) { let d = Infinity; for (const c of strong) { const k = km(s.spot, [c.lat, c.lon]); if (k < d) d = k; } dist.set(s, d); }
  let todo = backup ? list : list.filter(s => dist.get(s) < 150);
  if (!todo.length) { await beat(env, "timer", now); return { timers: list.length, scanned: 0 }; }
  const near = todo.length; todo = pickSpots(todo, s => dist.get(s) ?? null, now);
  if (!backup) { at = await radarTime(run, now); if (at) try { dbzAt = await radarReader(run, now); } catch { dbzAt = null; } if (!at || !dbzAt) backup = true; }
  await useLearn(run, now).catch(() => {});
  const sent = seaSent || (await env.ALERTS.get(SENT.timer, "json")) || {}, vapid = await vapidKeys(env); // the same record the offshore part just used: a fresh read could be a minute old and lose what it wrote
  const queue = []; let noted = false, onBackup = 0;
  const iem = { cells, at, dbzAt }, normal = !backup; let scanned = 0;
  // Alerts go out after every batch, not at the end, so the spots nearest a storm (checked first) never wait for the rest.
  const r = { pushed: 0, deferred: 0, changed: false, gone: [] };
  const flush = async () => { const x = await sendAll(run, queue.splice(0), sent, vapid, now); r.pushed += x.pushed; r.deferred += x.deferred; r.changed ||= x.changed; r.gone.push(...x.gone); };
  const flushMid = async () => { await flush(); if (r.changed) await saveSent(env, "timer", sent, now).catch(() => {}); }; // saved right away: a run cut short must not send the same alerts again
  for (const s of todo) {
    if (Date.now() - now > SCAN_MS) { run.fail("timers", `out of time after ${scanned} of ${todo.length} spots`); break; } // never run into the next check
    // A fresh radar reader every SCAN_BATCH spots: each keeps every picture it has read, and the server has 128 MB in all.
    if (scanned && scanned % SCAN_BATCH === 0 && queue.length) await flushMid();
    if (normal && scanned && scanned % SCAN_BATCH === 0) try { iem.dbzAt = await radarReader(run, now); } catch { }
    scanned++;
    if (backup) { const b = await backupPicture(run, s.spot, now).catch(() => null); if (!b) continue;
      if (!b.cells.some(c => c.max_dbz >= 40 && km(s.spot, [c.lat, c.lon]) < 150)) continue;
      cells = b.cells; at = b.at; dbzAt = b.dbzAt; onBackup++; } else ({ cells, at, dbzAt } = iem);
    let res = null; try { res = ScanCore.firm(await ScanCore.scanLine({ lat: s.spot[0], lon: s.spot[1], cells, dbzAt, now: at })); } catch { } // no "storm arriving" alert unless the storm is solid
    if (!backup && (!res || res.error === "radar")) { // IEM's radar picture couldn't be read for this spot: try NOAA's files for it
      const b = await backupPicture(run, s.spot, now).catch(() => null);
      if (b) { cells = b.cells; at = b.at; dbzAt = b.dbzAt; onBackup++; try { res = ScanCore.firm(await ScanCore.scanLine({ lat: s.spot[0], lon: s.spot[1], cells, dbzAt, now: at })); } catch { res = null; } } }
    if (!res || res.error) continue;
    // receipt bookkeeping: the first check with the storm overhead after an arrival alert = when it really got here
    if (res.over) { const a = Object.entries(sent).filter(([k]) => k.startsWith("tm:a:") && k.endsWith(":" + s.id)).map(([, v]) => v).sort((x, y) => y.at - x.at)[0];
      const h = Object.entries(sent).find(([k, v]) => k.startsWith("tm:h:") && k.endsWith(":" + s.id) && now - v.at < 90 * 60e3);
      if (a && a.arrive && now - a.at < 90 * 60e3 && !h) { sent[`tm:h:${Math.round(at / 60e3)}:${s.id}`] = { at: now, actual: at - 60e3 }; noted = true; } }
    // warnings at the spot are only needed when a storm has just passed (to never say "all clear" under a warning)
    let warnings = [];
    if (res.passed && now - res.passed.at <= 10 * 60e3) warnings = (await alertsFor(run, [s])).get(s.id);
    for (const m of timerAlerts(res, s, cells, sent, now, warnings)) if (where(s) !== 1 || m.key.startsWith("tm:a:")) queue.push([s, m]);
  }
  await flush();
  await dropSubs(env, r.gone);
  if (r.changed || noted) await saveSent(env, "timer", sent, now);
  await beat(env, "timer", now);
  return { timers: list.length, scanned, waiting: near - scanned, backup: onBackup, pushed: r.pushed, deferred: r.deferred, fetches: run.n };
}

// Backup for report alerts: tornado reports from SPC's preliminary list for the storm day, shaped like IEM's reports.
// (SPC's list doesn't say who made each report, so hail and wind reports, which need a confirmed source, aren't taken from it.)
export function parseSpcTornadoes(csv, now) {
  const d0 = new Date(now - 12 * H), day = Date.UTC(d0.getUTCFullYear(), d0.getUTCMonth(), d0.getUTCDate()), out = []; let tor = false;
  if (now - (day + 12 * H) < 30 * 60e3) return out; // just after the 12Z rollover the list can still hold yesterday's rows, which would read as new
  for (const line of String(csv).split(/\r?\n/)) { if (/^Time,/.test(line)) { tor = /F_Scale/i.test(line); continue; } if (!tor || !line.trim()) continue;
    const c = line.split(","), hh = +c[0].slice(0, 2), mm = +c[0].slice(2, 4), lat = +c[5], lon = +c[6]; if (c.length < 8 || isNaN(hh) || !isFinite(lat) || !isFinite(lon)) continue;
    const valid = day + ((hh < 12 ? 24 : 0) + hh) * H + mm * 60e3; if (valid > now + 10 * 60e3) continue;
    out.push({ typetext: "TORNADO", valid: new Date(valid).toISOString(), lat, lon, city: c[2], state: c[4], source: "SPC preliminary report", magf: 0, unit: "", product_id: `SPC${c[0]}`, remark: c.slice(7).join(",").replace(/\s*\([A-Z]{3}\)\s*$/, "") }); }
  return out;
}
async function spcTornadoReports(run, now) { run.n++; const r = await fetch("https://www.spc.noaa.gov/climo/reports/today.csv", { headers: { "User-Agent": UA["User-Agent"] }, signal: AbortSignal.timeout(8000) }); if (!r.ok) throw new Error("spc " + r.status); return parseSpcTornadoes(await r.text(), now); }

// ---------- checks ----------
async function check(env, kind) {
  const run = io(), now = Date.now(), subs = (await env.ALERTS.get("subs", "json")) || {};
  let list = Object.values(subs);
  if (kind === "slow") list = await repairSubs(env, run, subs);
  if (!list.length) { await beat(env, kind, now); return { subs: 0 }; }
  const sent = (await env.ALERTS.get(SENT[kind], "json")) || {}, vapid = await vapidKeys(env);
  let cells = [], couplets = null, outlooks = [], lsrs = [], torWarns = [];
  // Warnings first: every phone's own alerts (NWS, or Iowa State's warnings if the NWS can't be reached), and every tornado
  // warning in the country (for "tornado warning nearby", which can be across a state line).
  const alerts = kind === "fast" ? await alertsFor(run, list, { backup: true }) : new Map();
  if (kind === "fast") {
    try { torWarns = (await run.json("https://api.weather.gov/alerts/active?event=Tornado%20Warning", UA, { fresh: true })).features || []; }
    catch (e) { run.fail("NWS tornado warnings", e); const bk = await backupWarnings(run); torWarns = (bk || []).filter(f => f.properties.event === "Tornado Warning"); }
    // storm cells only when someone needs them (couplet/TVS or supercell alerts, or approach alerts with countdowns off)
    if (list.some(s => s.prefs?.couplets || s.prefs?.supercells || (s.prefs?.timers === false && s.prefs?.approach !== false))) try { cells = await loadCells(run); } catch { }
    if (list.some(s => s.prefs?.reports !== false)) try { lsrs = (await run.json("https://mesonet.agron.iastate.edu/geojson/lsr.py?hours=1", {}, { fresh: true })).features.map(f => f.properties); }
      catch (e) { run.fail("storm reports (Iowa State)", e); try { lsrs = await spcTornadoReports(run, now); } catch (e2) { run.fail("storm reports (SPC)", e2); } } // IEM down: tornado reports from SPC's list
    if (list.some(s => s.prefs?.couplets)) try { couplets = await run.json(DATA + "couplets.json?t=" + Math.floor(now / 60e3), {}); } catch { }
  } else {
    for (const day of [1, 2, 3]) try { const cat = await run.json(`${OUT}day${day}otlk_cat.nolyr.geojson`, {}); outlooks.push({ day, cat, valid: cat.features[0]?.properties?.VALID_ISO || String(day) }); } catch { }
  }
  const queue = []; let changed = false;
  for (const s of list) {
    if (kind === "fast") { // if this phone's alert lookup failed, a tornado warning polygon that contains the spot still counts as its own warning
      const mine = alerts.get(s.id) || torWarns.filter(f => { try { return f.geometry && inGeom(s.spot[1], s.spot[0], f.geometry); } catch { return false; } }).map(f => f.properties);
      for (const m of [...warningAlerts(mine, s, sent), ...calmNearby([...nearTornadoAlerts(torWarns, s, mine, sent, now), ...reportAlerts(lsrs, s, now)], s, sent, mine, now), ...approachAlerts(cells, s, now), ...coupletAlerts(couplets, cells, s, now, sent), ...supercellAlerts(cells, s, sent, now)]) queue.push([s, m]); }
    else for (const m of upgradeAlerts(outlooks, s, sent)) {
      if (m.track) { const k = `${m.track}:${s.id}`; if (sent[k]?.lv !== m.lv) { sent[k] = { at: now, lv: m.lv }; changed = true; } } else queue.push([s, m]);
    }
  }
  const r = await sendAll(run, queue, sent, vapid, now);
  await dropSubs(env, r.gone);
  if (r.changed || changed) await saveSent(env, kind, sent, now);
  const health = kind === "fast" ? { src: alerts.src, missing: alerts.missing, errs: run.errs } : null;
  await beat(env, kind, now, null, health);
  return { subs: list.length, pushed: r.pushed, deferred: r.deferred, failed: r.failed, removed: r.gone.length, fetches: run.n, warnings: health ? `${alerts.src}${alerts.missing ? `, ${alerts.missing} phones unread` : ""}` : undefined, errors: run.errs.length ? run.errs : undefined };
}
// Every 15 min: put back any phone whose own record exists but fell out of the shared list (a lost write), and fill in
// NWS zones for older sign-ups (a few per run).
async function repairSubs(env, run, subs) {
  let dirty = false;
  try { const ls = await env.ALERTS.list({ prefix: "sub:" });
    for (const k of ls.keys) { const id = k.name.slice(4); if (!subs[id]) { const rec = await env.ALERTS.get(k.name, "json"); if (rec) { subs[id] = rec; dirty = true; } } } } catch { }
  for (const s of Object.values(subs).filter(s => !s.zones).slice(0, 3)) { const z = await zonesOf(run.json, s.spot); if (z.zones) { Object.assign(s, z); dirty = true; await env.ALERTS.put("sub:" + s.id, JSON.stringify(s)); } }
  if (Object.values(subs).some(r => r.v && !r.seen)) { // made-up sign-ups: see unproven()
    const { drop, prove } = unproven(subs, await Promise.all(Object.values(SENT).map(k => env.ALERTS.get(k, "json"))));
    for (const id of prove) { subs[id].seen = Date.now(); dirty = true; await env.ALERTS.put("sub:" + id, JSON.stringify(subs[id])); }
    if (drop.length) { if (dirty) await env.ALERTS.put("subs", JSON.stringify(subs)); dirty = false; await dropSubs(env, drop); for (const id of drop) delete subs[id]; console.log("removed unproven sign-ups", drop.length); }
  }
  if (dirty) await env.ALERTS.put("subs", JSON.stringify(subs));
  return Object.values(subs);
}

// Sign-up limits. A phone holds at most PER_PHONE records (home, current location, 5 watched places), and one network (IP
// address, kept only as a short hash) can add at most NEW_PER_IP new records a day.
const PER_PHONE = 7, NEW_PER_IP = 20;
async function newSubAllowed(env, req, now = Date.now()) {
  const ip = req.headers.get("CF-Connecting-IP") || ""; if (!ip) return true;
  const key = `rl:${(await idOf("ip|" + ip)).slice(0, 12)}:${new Date(now).toISOString().slice(0, 10)}`, n = +((await env.ALERTS.get(key)) || 0);
  if (n >= NEW_PER_IP) return false;
  await env.ALERTS.put(key, String(n + 1), { expirationTtl: 2 * 86400 }).catch(() => {}); return true;
}
// A record is proven real once its push service accepts a push for it (the test push the app sends at sign-up, or any alert).
async function markSeen(env, endpoint) {
  const subs = (await env.ALERTS.get("subs", "json")) || {}, now = Date.now(); let dirty = false;
  for (const r of Object.values(subs)) if (r.sub?.endpoint === endpoint && r.v && !r.seen) { r.seen = now; dirty = true; await env.ALERTS.put("sub:" + r.id, JSON.stringify(r)); }
  if (dirty) await env.ALERTS.put("subs", JSON.stringify(subs));
}
// Records made since Dec 2026 (v: 2) that no push service has ever accepted a push for, 3 days after sign-up, are made-up
// sign-ups and are removed. Records from before then are left alone. Returns the ids to remove and the records newly proven.
export const UNPROVEN_MAX = 3 * 86400e3;
export function unproven(subs, sentAll, now = Date.now()) {
  const okIds = new Set(); for (const st of sentAll) for (const [k, v] of Object.entries(st || {})) if (v.ok && !v.skip) okIds.add(k.slice(k.lastIndexOf(":") + 1));
  const okEp = new Set(Object.values(subs).filter(r => r.seen || !r.v || okIds.has(r.id)).map(r => r.sub?.endpoint));
  const drop = [], prove = [];
  for (const r of Object.values(subs)) { if (!r.v || r.seen) continue;
    if (okEp.has(r.sub?.endpoint)) prove.push(r.id); else if (now - (r.created || 0) > UNPROVEN_MAX) drop.push(r.id); }
  return { drop, prove };
}

// ---------- web endpoints (called by the app) ----------
// Only real browser push services (Google, Mozilla, Apple, Microsoft) can be signed up.
const PUSH_HOSTS = /(^|\.)(fcm\.googleapis\.com|android\.googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$/;
const ageMin = t => t ? Math.round((Date.now() - t) / 60e3) : null;
async function handle(req, env, ctx) {
  const url = new URL(req.url), origin = req.headers.get("Origin") || "";
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(origin) });
  // The owner's private reading page: /feedback?key=... (only the key's SHA-256 is stored here, so the code can stay public).
  if (url.pathname === "/feedback" && req.method === "GET") {
    const key = url.searchParams.get("key") || "", hex = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)))].map(x => x.toString(16).padStart(2, "0")).join("");
    if (hex !== FB_KEY_HASH) return new Response("Not found", { status: 404 });
    const fb = (await env.ALERTS.get("fb", "json")) || { items: [] }, e = t => String(t).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
    const rows = [...fb.items].reverse().map(i => `<div class="i"><small>${new Date(i.at).toLocaleString("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })} · ${e(i.page || "?")} page · ${e(i.device || "")}${i.contact ? ` · reply to: ${e(i.contact)}` : ""}</small><p>${e(i.text)}</p></div>`).join("");
    return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Stormline feedback</title><style>body{font:16px/1.5 system-ui,sans-serif;background:#0b1020;color:#eef3ff;margin:0;padding:18px;max-width:720px}h1{font-size:22px}.i{border:1px solid #233150;border-radius:12px;padding:10px 14px;margin:10px 0;background:#141e34}.i p{margin:6px 0 0;white-space:pre-wrap;overflow-wrap:anywhere}small{color:#94a3c4}</style><h1>Target Board feedback (${fb.items.length})</h1>${rows || "<p>Nothing yet.</p>"}`, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
  }
  if (url.pathname === "/vapid") return json({ publicKey: (await vapidKeys(env)).publicKey }, 200, origin);
  // Real-time radar: the newest NEXRAD Level III files for one radar, from the public NOAA/Unidata archive on AWS (files are
  // posted about a minute after each scan). /l3/list?site=SRX&p=N0G -> the newest keys (cached 15 s at the edge);
  // /l3/f/<key> -> that file (never changes, cached a day). Only radar product keys are accepted, so this is no open proxy.
  // Health check: are the two warning sources the app uses (IEM's storm-based warnings, the NWS's own alerts) both live, and do
  // they agree right now? Lists any active tornado / severe thunderstorm / flash flood warning one has and the other doesn't.
  if (url.pathname === "/diag/warnings" && req.method === "GET") {
    const now = Date.now(), t0 = Date.now(), grab = async (u, h) => { const t = Date.now(); try { const r = await fetch(u, { headers: h, signal: AbortSignal.timeout(12000) }); return { ok: r.ok, status: r.status, ms: Date.now() - t, j: r.ok ? await r.json() : null }; } catch (e) { return { ok: false, error: String(e.message || e), ms: Date.now() - t }; } };
    const [iem, nws] = await Promise.all([grab("https://mesonet.agron.iastate.edu/geojson/sbw.py?t=" + now, { "User-Agent": UA["User-Agent"] }), grab("https://api.weather.gov/alerts/active?event=Tornado%20Warning,Severe%20Thunderstorm%20Warning,Flash%20Flood%20Warning", UA)]);
    const PH = { "Tornado Warning": "TO", "Severe Thunderstorm Warning": "SV", "Flash Flood Warning": "FF" };
    const I = new Map(), N = new Map();
    for (const f of iem.j?.features || []) { const p = f.properties || {}; if (!["TO", "SV", "FF"].includes(p.phenomena) || p.significance !== "W" || ["CAN", "EXP"].includes(p.status) || !(Date.parse(p.polygon_end || p.expire) > now)) continue; I.set(`${p.wfo}.${p.phenomena}.${+p.eventid}`, { until: p.polygon_end || p.expire, status: p.status }); }
    for (const f of nws.j?.features || []) { const a = f.properties || {}, v = ((a.parameters || {}).VTEC || []).map(String).find(x => !/^\/?[A-Z]\.(UPG|CAN|EXP)\./.test(x)) || "", m = /\.([A-Z]{4})\.([A-Z]{2})\.W\.(\d{4})\./.exec(v); if (!m || !(Date.parse(a.ends || a.expires) > now)) continue;
      N.set(`${m[1].slice(1)}.${m[2]}.${+m[3]}`, { until: a.ends || a.expires, polygon: !!f.geometry, sent: a.sent }); }
    const cellsR = await grab("https://mesonet.agron.iastate.edu/geojson/nexrad_attr.geojson?t=" + now, { "User-Agent": UA["User-Agent"] }), cv = (cellsR.j?.features || []).map(f => Date.parse(f.properties.valid)).filter(Boolean);
    const allIem = (iem.j?.features || []).map(f => f.properties || {}), newestIssue = allIem.map(p => p.issue).filter(Boolean).sort().pop() || null;
    const gen = iem.j?.generation_time || iem.j?.generated_at || iem.j?.valid_at || null, count = (M, ph) => [...M.keys()].filter(k => k.split(".")[1] === ph).length;
    return json({ at: new Date(now).toISOString(), tookMs: Date.now() - t0,
      iem: { ok: iem.ok, status: iem.status || null, error: iem.error || null, ms: iem.ms, generated: gen, ageMin: gen ? +((now - Date.parse(gen)) / 60e3).toFixed(1) : null, TO: count(I, "TO"), SV: count(I, "SV"), FF: count(I, "FF"), allFeatures: allIem.length, newestIssue,
        stormCells: { ok: cellsR.ok, ms: cellsR.ms, n: cv.length, newestAgeMin: cv.length ? +((now - Math.max(...cv)) / 60e3).toFixed(1) : null } },
      nws: { ok: nws.ok, status: nws.status || null, error: nws.error || null, ms: nws.ms, TO: count(N, "TO"), SV: count(N, "SV"), FF: count(N, "FF"), withoutPolygon: [...N.values()].filter(x => !x.polygon).length },
      onlyInNws: [...N.keys()].filter(k => !I.has(k)).map(k => ({ k, ...N.get(k) })), onlyInIem: [...I.keys()].filter(k => !N.has(k)).map(k => ({ k, ...I.get(k) })) }, 200, origin);
  }
  // Backup feeds for the app when Iowa State's server is down: fetched here (these sources don't allow browsers to read them
  // directly) and passed through unchanged. Fixed list only; cached 60 s.
  if (url.pathname.startsWith("/px/") && req.method === "GET") {
    const name = url.pathname.slice(4), px = { __proto__: null, spcreports: ["https://www.spc.noaa.gov/climo/reports/today.csv", "text/csv"], spcreports_y: ["https://www.spc.noaa.gov/climo/reports/yesterday.csv", "text/csv"],
      mds: ["https://mapservices.weather.noaa.gov/vector/rest/services/outlooks/spc_mesoscale_discussion/MapServer/0/query?where=1%3D1&outFields=*&f=geojson", "application/json"] }[name];
    if (!px) return json({ error: "not found" }, 404, origin);
    const ck = new Request(`https://px.cache/${name}`), hit = await caches.default.match(ck);
    if (hit) return new Response(hit.body, { headers: { "Content-Type": px[1], ...cors(origin) } });
    let body; try { const r = await fetch(px[0], { headers: { "User-Agent": UA["User-Agent"] }, signal: AbortSignal.timeout(15000) }); if (!r.ok) return json({ error: "source returned " + r.status }, 502, origin); body = await r.text(); }
    catch (e) { return json({ error: "source didn't answer" }, 502, origin); }
    ctx.waitUntil(caches.default.put(ck, new Response(body, { headers: { "Content-Type": px[1], "Cache-Control": "max-age=60" } })));
    return new Response(body, { headers: { "Content-Type": px[1], ...cors(origin) } });
  }
  if (url.pathname === "/l3/list" && req.method === "GET") {
    const site = url.searchParams.get("site") || "", p = url.searchParams.get("p") || "";
    if (!/^[A-Z]{3}$/.test(site) || !/^[A-Z0-9]{3}$/.test(p)) return json({ error: "site and p please" }, 400, origin);
    const ck = new Request(`https://l3.cache/list/${site}/${p}`), hit = await caches.default.match(ck);
    if (hit) return new Response(hit.body, { headers: { "Content-Type": "application/json", ...cors(origin) } });
    const now = Date.now(), pre = t => { const d = new Date(t), z = n => String(n).padStart(2, "0"); return `${site}_${p}_${d.getUTCFullYear()}_${z(d.getUTCMonth() + 1)}_${z(d.getUTCDate())}_${z(d.getUTCHours())}`; };
    const keys = [];
    for (const t of [now - 3600e3, now]) { try { const r = await fetch(`https://unidata-nexrad-level3.s3.amazonaws.com/?list-type=2&prefix=${pre(t)}`); if (r.ok) keys.push(...[...(await r.text()).matchAll(/<Key>([^<]+)<\/Key>/g)].map(m => m[1])); } catch { } }
    const toT = k => { const m = k.match(/_(\d{4})_(\d\d)_(\d\d)_(\d\d)_(\d\d)_(\d\d)$/); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : 0; };
    const out = { site, p, files: [...new Set(keys)].sort().slice(-20).map(k => ({ key: k, t: toT(k) })), at: now };
    ctx.waitUntil(caches.default.put(ck, new Response(JSON.stringify(out), { headers: { "Content-Type": "application/json", "Cache-Control": "max-age=15" } })));
    return json(out, 200, origin);
  }
  if (url.pathname.startsWith("/l3/f/") && req.method === "GET") {
    const key = url.pathname.slice(6);
    if (!/^[A-Z]{3}_[A-Z0-9]{3}_\d{4}(_\d\d){5}$/.test(key)) return new Response("Not found", { status: 404, headers: cors(origin) });
    const ck = new Request(`https://l3.cache/f/${key}`); let r = await caches.default.match(ck);
    if (!r) { const up = await fetch(`https://unidata-nexrad-level3.s3.amazonaws.com/${key}`); if (!up.ok) return new Response("Not found", { status: 404, headers: cors(origin) });
      r = new Response(await up.arrayBuffer(), { headers: { "Content-Type": "application/octet-stream", "Cache-Control": "public, max-age=86400, immutable" } }); ctx.waitUntil(caches.default.put(ck, r.clone())); }
    return new Response(r.body, { headers: { "Content-Type": "application/octet-stream", "Cache-Control": "public, max-age=86400, immutable", ...cors(origin) } });
  }
  if (url.pathname === "/scan" && req.method === "GET") { // diagnostics: the radar timeline for any spot (no personal data); cached 60 s
    const lat = +(+url.searchParams.get("lat")).toFixed(2), lon = +(+url.searchParams.get("lon")).toFixed(2), now = Date.now();
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return json({ error: "lat and lon please" }, 400, origin);
    const ck = new Request(`https://scan.cache/${lat},${lon}`), hit = await caches.default.match(ck); if (hit) return new Response(hit.body, { headers: { "Content-Type": "application/json", ...cors(origin) } });
    const run = io(), at = await radarTime(run, now);
    await useLearn(run, now);
    const res = at ? await ScanCore.scanLine({ lat, lon, cells: await loadCells(run), dbzAt: await radarReader(run, now), now: at }) : { error: "radar stale or unreachable" };
    const m = t => t == null ? null : Math.round((t - now) / 6e3) / 10;
    const out = res && !res.slow && !res.error ? { mph: Math.round(res.kmh * 0.621), from: Math.round(res.from), overMin: m(res.over?.leave), nextMin: m(res.next?.arrive), nextDurMin: res.next ? Math.round(res.next.dur / 6e3) / 10 : null,
      clearMin: m(res.clear?.at), passedAgoMin: res.passed ? Math.round((now - res.passed.at) / 6e3) / 10 : null, radarAgeMin: Math.round((now - at) / 6e3) / 10 } : { res };
    const resp = json(out, 200, origin); ctx.waitUntil(caches.default.put(ck, new Response(JSON.stringify(out), { headers: { "Content-Type": "application/json", "Cache-Control": "max-age=60" } })));
    return resp;
  }
  if (url.pathname === "/" && req.method === "GET") { const subs = (await env.ALERTS.get("subs", "json")) || {}, hb = (await env.ALERTS.get("hb", "json")) || {};
    // warningsMin: how long since every phone's warnings were last read (not just since the check ran); warnings: "ok", "backup" or "failing".
    return json({ ok: true, phones: Object.keys(subs).length, lastChecks: { warningsMin: ageMin(hb.warnOk ?? hb.fast), checkRanMin: ageMin(hb.fast), countdownsMin: ageMin(hb.timer), outlooksMin: ageMin(hb.slow) },
      warnings: hb.warn || null, lastProblem: hb.probs ? { min: ageMin(hb.probs.at), what: hb.probs.msg } : null, lastError: hb.err ? { kind: hb.err.kind, min: ageMin(hb.err.at) } : null }, 200, origin); }
  // What people told us: "it just started here" and "it missed me" taps, for the grading job to learn from. No names, no
  // phone IDs; the place is kept only to the nearest tenth of a degree (about 7 miles).
  if (url.pathname === "/arrivals" && req.method === "GET") { const ar = (await env.ALERTS.get("arr", "json")) || { items: [] }; return json({ ok: true, items: ar.items }, 200, origin); }
  if (req.method !== "POST") return json({ error: "not found" }, 404, origin);
  let b; try { b = await req.json(); } catch { return json({ error: "bad json" }, 400, origin); }
  // Feedback from testers: saved in one KV record (newest 300), at most 100 a day so it can never crowd out the alert records.
  if (url.pathname === "/feedback") {
    const text = String(b.text || "").trim().slice(0, 2000); if (text.length < 3) return json({ error: "empty" }, 400, origin);
    const fb = (await env.ALERTS.get("fb", "json")) || { day: "", n: 0, items: [] }, day = new Date().toISOString().slice(0, 10);
    if (fb.day !== day) { fb.day = day; fb.n = 0; }
    if (fb.n >= 100) return json({ error: "full" }, 429, origin);
    fb.n++; fb.items.push({ at: Date.now(), text, page: String(b.page || "").slice(0, 12), device: String(b.device || "").slice(0, 60), contact: String(b.contact || "").trim().slice(0, 120) });
    fb.items = fb.items.slice(-300); await env.ALERTS.put("fb", JSON.stringify(fb));
    return json({ ok: true }, 200, origin);
  }
  // A tap from the app: what just started where the person is (rain, wind or the heavy core), or that the storm missed them,
  // with the arrival time the app had been showing so the two can be compared. Newest 600 kept, at most 300 a day.
  if (url.pathname === "/arrived") {
    const kind = b.kind === "missed" ? "missed" : "start", what = ["rain", "wind", "core"].includes(b.what) ? b.what : null, lat = +b.lat, lon = +b.lon, now = Date.now();
    const at = Number.isFinite(+b.at) && Math.abs(+b.at - now) < 20 * 60e3 ? Math.round(+b.at) : now, pred = Number.isFinite(+b.pred) && Math.abs(+b.pred - now) < 6 * 3600e3 ? Math.round(+b.pred) : null, made = Number.isFinite(+b.made) && +b.made < now && now - +b.made < 6 * 3600e3 ? Math.round(+b.made) : null;
    if (!(lat > 24.5 && lat < 49.5 && lon > -125 && lon < -66.5) || (kind === "start" && !what)) return json({ error: "bad report" }, 400, origin);
    const ar = (await env.ALERTS.get("arr", "json")) || { day: "", n: 0, items: [] }, day = new Date().toISOString().slice(0, 10);
    if (ar.day !== day) { ar.day = day; ar.n = 0; }
    if (ar.n >= 300) return json({ error: "full" }, 429, origin);
    ar.n++; ar.items.push({ at, kind, what, lat: +lat.toFixed(1), lon: +lon.toFixed(1), pred, made, conf: ["high", "medium", "low"].includes(b.conf) ? b.conf : null, win: Array.isArray(b.win) && b.win.length === 2 && b.win.every(x => Number.isFinite(+x)) ? b.win.map(x => Math.round(+x)) : null });
    ar.items = ar.items.slice(-600); await env.ALERTS.put("arr", JSON.stringify(ar));
    return json({ ok: true }, 200, origin);
  }
  const sub = b.subscription, endpoint = sub?.endpoint || b.endpoint;
  let host = ""; try { host = new URL(endpoint).hostname; } catch { }
  if (!endpoint || !/^https:\/\//.test(endpoint) || !PUSH_HOSTS.test(host)) return json({ error: "missing or unsupported subscription" }, 400, origin);
  // One phone can hold several alert records: its home (the default slot), its current location (slot "here") and up to five
  // watched places (slots "p" + a short id the app makes), each switched on or off on its own.
  const slot = b.slot === "here" || /^p[a-z0-9]{1,8}$/.test(String(b.slot || "")) ? String(b.slot) : "";
  const id = await idOf(endpoint + (slot ? "|" + slot : ""));
  if (url.pathname === "/status") { // does the server still have this phone, and for which spot/settings?
    const s = await env.ALERTS.get("sub:" + id, "json"), hb = (await env.ALERTS.get("hb", "json")) || {};
    const w = { warningsCheckedMin: ageMin(hb.warnOk ?? hb.fast), warnings: hb.warn || null }; // the app warns when warningsCheckedMin passes 15
    return json(s ? { on: true, spot: s.spot, prefs: s.prefs, ...w } : { on: false, ...w }, 200, origin);
  }
  const subs = (await env.ALERTS.get("subs", "json")) || {};
  if (url.pathname === "/subscribe") {
    const spot = Array.isArray(b.spot) && b.spot.length === 2 && b.spot.every(Number.isFinite) && Math.abs(b.spot[0]) <= 90 && Math.abs(b.spot[1]) <= 180 ? b.spot.map(x => +(+x).toFixed(4)) : null;
    if (!spot || !sub?.keys?.p256dh || !sub?.keys?.auth) return json({ error: "need subscription keys and a spot" }, 400, origin);
    const old = subs[id] || (await env.ALERTS.get("sub:" + id, "json"));
    if (!old && Object.keys(subs).length >= MAX_SUBS) return json({ error: "full" }, 503, origin);
    const same = Object.values(subs).filter(r => r.sub?.endpoint === endpoint);
    if (!old) { // limits on new records (until Dec 2026 anyone could fill all 1,000 slots in a minute)
      if (same.length >= PER_PHONE) return json({ error: "too many places for one phone" }, 429, origin);
      const lim = await newSubAllowed(env, req); if (!lim) return json({ error: "too many sign-ups from this network today, try again tomorrow" }, 429, origin); }
    // Warnings for the spot are on unless the app says off (until Dec 2026 a missing value meant off).
    const prefs = {}, bp = b.prefs || {}; for (const k of ["watches", "approach", "upgrades", "couplets", "supercells"]) prefs[k] = !!bp[k];
    for (const k of ["warnings", "timers", "hazards", "reports"]) prefs[k] = bp[k] !== false;
    prefs.quiet = Array.isArray(bp.quiet) && bp.quiet.length === 2 && bp.quiet.every(h => Number.isInteger(h) && h >= 0 && h < 24) ? bp.quiet : null;
    const z = old?.zones && km(old.spot, spot) < 1 ? { zones: old.zones, state: old.state } : await zonesOf(getJSON, spot);
    const rec = { id, sub: { endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } }, spot, prefs, ...z, tz: String(b.tz || "America/Chicago").slice(0, 40), place: String(b.place || "").slice(0, 80), tag: String(b.tag || "").replace(/[^A-Za-z ]/g, "").slice(0, 24), updated: Date.now(), created: old?.created || Date.now(),
      ...(old ? { ...(old.v ? { v: old.v } : {}), ...(old.seen ? { seen: old.seen } : {}) } : { v: 2, ...(same.find(r => r.seen || !r.v) ? { seen: Date.now() } : {}) }) };
    await env.ALERTS.put("sub:" + id, JSON.stringify(rec));
    const fresh = (await env.ALERTS.get("subs", "json")) || {}; fresh[id] = rec; await env.ALERTS.put("subs", JSON.stringify(fresh));
    return json({ ok: true, id, zones: !!z.zones }, 200, origin);
  }
  if (url.pathname === "/unsubscribe") { const fresh = (await env.ALERTS.get("subs", "json")) || {}; if (fresh[id]) { delete fresh[id]; await env.ALERTS.put("subs", JSON.stringify(fresh)); } await env.ALERTS.delete("sub:" + id); return json({ ok: true }, 200, origin); }
  if (url.pathname === "/test") {
    const s = subs[id] || (await env.ALERTS.get("sub:" + id, "json")) || Object.values(subs).find(r => r.sub?.endpoint === endpoint); if (!s) return json({ error: "not signed up" }, 404, origin);
    const st = await sendPush(s.sub, { title: "Alerts are on", body: `You'll get storm alerts for ${s.tag ? s.tag.toLowerCase() + ": " : ""}${s.place || "your spot"}. This is a test.`, tag: "test" }, await vapidKeys(env), SITE, { ttl: 600 }).catch(() => 0);
    if (okStatus(st)) await markSeen(env, endpoint); // the push service took it: this is a real phone
    return json({ ok: st >= 200 && st < 300, status: st }, 200, origin);
  }
  return json({ error: "not found" }, 404, origin);
}

export default {
  fetch: (req, env, ctx) => handle(req, env, ctx).catch(e => json({ error: String(e.message || e) }, 500)),
  scheduled: (event, env, ctx) => {
    const kind = event.cron === "1-59/2 * * * *" ? "timer" : event.cron === "*/15 * * * *" ? "slow" : "fast";
    ctx.waitUntil((kind === "timer" ? timerCheck(env) : check(env, kind)).then(r => console.log(kind, JSON.stringify(r)))
      .catch(async e => { console.error(kind, e); try { await beat(env, kind, Date.now(), e.message || e); } catch { } }));
  },
};
