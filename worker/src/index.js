// Target Board alerts server (Cloudflare Worker + KV).
//
// Phones sign up from the app with their spot and the alerts they want. Every 2 minutes this checks each spot for:
//   - NWS warnings and watches (tornado, severe thunderstorm, flash flood)                      [Beginner, on by default]
//   - every other NWS warning (flood, winter, heat, wind, fire, hurricane...) in plain words      [Beginner, on by default]
//   - a strong storm heading for the spot (NEXRAD storm tracking), with an arrival time           [only if storm countdowns are off]
//   - high-chance couplets (3/10+) or a TVS within 60 miles (from the app's own couplet log)       [Advanced, opt-in]
// and every 15 minutes for SPC upgrades at the spot (today, tomorrow, day 3)                      [Advanced, opt-in]
// On the odd minutes, a separate check reads the live radar along the storm path through each spot (scan-core.js,
// the same engine as the app's timers) for storm countdowns: "storm reaches you in ~10 min", "storm has passed /
// all clear". It runs on its own so it can never slow down or break the warnings check.        [Beginner, on by default]
// Each alert goes out once per phone. Phones that uninstall or block notifications are dropped automatically.
//
// KV keys: "vapid" (server push identity, made on first use), "subs" (all sign-ups), "sent" (what's been sent, 2 days).
import { generateVapid, sendPush } from "./webpush.js";
import ScanCore from "../../scan-core.js";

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
    else if (p.hazards !== false && isHazard(ev)) { const [help, urgent] = hazardHelp(ev);
      out.push({ key: `w:${a.id}`, urgent, ttl: 3 * 3600, title: `${ev} for your spot`, body: `${help}${until ? ` In effect${until}.` : ""}` }); }
    else if ((ev === "Tornado Watch" || ev === "Severe Thunderstorm Watch") && p.watches !== false)
      out.push({ key: `w:${a.id}`, urgent: false, ttl: 3 * 3600, title: ev, body: `Conditions are right for ${ev === "Tornado Watch" ? "tornadoes" : "severe storms"} near you${until}. Be ready to act if a warning is issued.` });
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

// Storm countdowns from the radar timeline (scan-core.js): a storm ~10 minutes out, and when one has just passed.
const dur = ms => { const m = Math.round(ms / 60e3); return m >= 90 ? `${Math.round(m / 60)} hr` : m >= 60 ? `1 hr ${m - 60} min` : `${Math.max(1, m)} min`; };
export function timerAlerts(res, sub, cells, sent, now = Date.now()) {
  if (!res || res.slow || res.error || (sub.prefs || {}).timers === false) return []; // never alert off a failed radar read
  const out = [], tz = sub.tz;
  const recent = (prefix, win) => Object.entries(sent).some(([k, v]) => k.startsWith(prefix) && k.endsWith(":" + sub.id) && now - v.at < win);
  const say = sg => { const d = ScanCore.dangers(sg, res.kmh, cells); return d[0][0] >= 45 ? d[0][2] : d.some(x => x[1] === "rain") ? "Heavy rain and lightning" : "Lightning"; };
  if (!res.over && res.next && res.next.maxDbz >= 45) {
    const m = (res.next.arrive - now) / 60e3;
    if (m >= 3 && m <= 13 && !recent("tm:a:", 25 * 60e3)) {
      const d = ScanCore.dangers(res.next, res.kmh, cells);
      out.push({ key: `tm:a:${Math.round(res.next.arrive / 900e3)}`, urgent: d[0][0] >= 65, ttl: 900, title: `Storm reaches you in ~${Math.max(1, Math.round(m))} min`,
        body: `${say(res.next)}. Around ${clock(res.next.arrive, tz)}, lasting about ${dur(res.next.dur)}${res.next.open ? "+" : ""}. Head inside before it gets there.` });
    }
  }
  const ago = res.passed ? now - res.passed.at : null;
  if (res.passed && res.passed.maxDbz >= 45 && ago >= 60e3 && ago <= 10 * 60e3 && !recent("tm:p:", 25 * 60e3)) {
    const nx = res.next && res.next.arrive - now < 3 * H ? res.next : null, key = `tm:p:${Math.round(res.passed.at / 900e3)}`;
    out.push(nx ? { key, urgent: false, ttl: 1800, title: "Storm has passed", body: `Next storm in ~${dur(nx.arrive - now)} (about ${clock(nx.arrive, tz)}): ${say(nx).toLowerCase()}.` }
      : { key, urgent: false, ttl: 1800, title: "All clear", body: `The storm has passed. Radar shows nothing else headed your way for the next ${Math.max(1, Math.round(res.horizon / H))} hours.` });
  }
  return out;
}
let LUT = null;
const fetchBytes = async (url, range) => { const r = await fetch(url, { headers: { "User-Agent": UA["User-Agent"], ...(range ? { Range: range } : {}) }, cf: { cacheTtl: 60 } });
  if (!r.ok && r.status !== 206) throw new Error(`radar ${r.status}`); return new Uint8Array(await r.arrayBuffer()); };
const inflate = async b => new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream("deflate"))).arrayBuffer());
async function radarReader(now) { if (!LUT) LUT = ScanCore.paletteLUT(await fetchBytes(ScanCore.PALETTE, "bytes=0-4095"));
  return ScanCore.radarReader({ fetchBytes: u => fetchBytes(u), inflate, lut: LUT, z: 8, stamp: Math.floor(now / 300000) }); }
const radarTime = async now => { try { return Date.parse((await getJSON("https://mesonet.agron.iastate.edu/data/gis/images/4326/USCOMP/n0q_0.json", {})).meta.valid) || now; } catch { return now; } };
const loadCells = async () => (await getJSON("https://mesonet.agron.iastate.edu/geojson/nexrad_attr.geojson")).features.map(f => ({ ...f.properties, lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0] }));

async function deliver(s, m, sent, vapid, now) {
  const k = `${m.key}:${s.id}`; if (sent[k]) return 0;
  sent[k] = { at: now };
  return sendPush(s.sub, { title: m.title, body: m.body, tag: m.key.slice(0, 60), urgent: m.urgent, url: SITE + (m.urgent ? "?view=home" : "") }, vapid, SITE,
    { ttl: m.ttl, urgency: m.urgent ? "high" : "normal", topic: m.urgent ? undefined : m.key.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) }).catch(() => 0);
}
async function timerCheck(env) {
  const subs = (await env.ALERTS.get("subs", "json")) || {}, now = Date.now();
  const list = Object.values(subs).filter(s => (s.prefs || {}).timers !== false); if (!list.length) return { timers: 0 };
  let cells; try { cells = await loadCells(); } catch { return { timers: list.length, error: "storm data" }; }
  // Only spots with a real storm (40+ dBZ) within 150 km need a radar scan. At most 4 a run (rotating) to fit the free plan's CPU budget.
  let todo = list.filter(s => cells.some(c => c.max_dbz >= 40 && km(s.spot, [c.lat, c.lon]) < 150));
  if (!todo.length) return { timers: list.length, scanned: 0 };
  if (todo.length > 4) { const st = Math.floor(now / 120e3) * 4 % todo.length; todo = todo.slice(st).concat(todo.slice(0, st)).slice(0, 4); }
  const sent = (await env.ALERTS.get("sent", "json")) || {}, vapid = await vapidKeys(env), dbzAt = await radarReader(now), at = await radarTime(now);
  let pushed = 0, changed = false; const gone = [];
  for (const s of todo) {
    let res = null; try { res = await ScanCore.scanLine({ lat: s.spot[0], lon: s.spot[1], cells, dbzAt, now: at }); } catch { }
    for (const m of timerAlerts(res, s, cells, sent, now)) {
      const st = await deliver(s, m, sent, vapid, now); changed = true;
      if (st === 404 || st === 410) { gone.push(s.id); break; }
      if (st >= 200 && st < 300) pushed++;
    }
  }
  if (gone.length) { const fresh = (await env.ALERTS.get("subs", "json")) || {}; for (const id of gone) delete fresh[id]; await env.ALERTS.put("subs", JSON.stringify(fresh)); }
  if (changed) { const fresh = (await env.ALERTS.get("sent", "json")) || {}; for (const [k, v] of Object.entries(sent)) if (k.startsWith("tm:")) fresh[k] = v; await env.ALERTS.put("sent", JSON.stringify(fresh)); }
  return { timers: list.length, scanned: todo.length, pushed };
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
      if (sent[`${m.key}:${s.id}`]) continue;
      const st = await deliver(s, m, sent, vapid, now); changed = true;
      if (st === 404 || st === 410) { gone.push(s.id); break; }
      if (st >= 200 && st < 300) pushed++;
    }
  }
  if (gone.length) { for (const id of gone) delete subs[id]; await env.ALERTS.put("subs", JSON.stringify(subs)); }
  if (changed) { const fresh = (await env.ALERTS.get("sent", "json")) || {}; for (const [k, v] of Object.entries(fresh)) if (k.startsWith("tm:") && !sent[k]) sent[k] = v;
    for (const [k, v] of Object.entries(sent)) if (now - v.at > (k.startsWith("r:") ? 96 : 48) * H) delete sent[k]; await env.ALERTS.put("sent", JSON.stringify(sent)); }
  return { subs: list.length, pushed, removed: gone.length };
}

// ---------- web endpoints (called by the app) ----------
async function handle(req, env) {
  const url = new URL(req.url), origin = req.headers.get("Origin") || "";
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(origin) });
  if (url.pathname === "/vapid") return json({ publicKey: (await vapidKeys(env)).publicKey }, 200, origin);
  if (url.pathname === "/scan" && req.method === "GET") {
    const lat = +(+url.searchParams.get("lat")).toFixed(2), lon = +(+url.searchParams.get("lon")).toFixed(2), now = Date.now();
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return json({ error: "lat and lon please" }, 400, origin);
    const cells = await loadCells(), at = await radarTime(now), res = await ScanCore.scanLine({ lat, lon, cells, dbzAt: await radarReader(now), now: at });
    const m = t => t == null ? null : Math.round((t - now) / 6e3) / 10;
    return json(res && !res.slow && !res.error ? { mph: Math.round(res.kmh * 0.621), from: Math.round(res.from), overMin: m(res.over?.leave), nextMin: m(res.next?.arrive), nextDurMin: res.next ? Math.round(res.next.dur / 6e3) / 10 : null,
      clearMin: m(res.clear?.at), passedAgoMin: res.passed ? Math.round((now - res.passed.at) / 6e3) / 10 : null, radarAgeMin: Math.round((now - at) / 6e3) / 10 } : { res }, 200, origin);
  }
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
    const prefs = {}, bp = b.prefs || {}; for (const k of ["warnings", "watches", "approach", "upgrades", "couplets"]) prefs[k] = !!bp[k];
    for (const k of ["timers", "hazards"]) prefs[k] = bp[k] !== false;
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
  scheduled: (event, env, ctx) => ctx.waitUntil((event.cron === "1-59/2 * * * *" ? timerCheck(env) : check(env, event.cron === "*/15 * * * *" ? "slow" : "fast"))
    .then(r => console.log(event.cron, JSON.stringify(r)))),
};
