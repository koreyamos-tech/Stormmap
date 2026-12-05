// Crowd signal: a large group of spotters and chasers on the move toward a storm that is already going.
//
// Only rotation finds on storms in motion are looked at (the couplet scan), and only people who moved closer to that storm
// since the previous fetch count. Chasers parked and waiting in the morning, or sitting still, never count. This never
// feeds the target board or anything else that ranks places. It is read in two places: next to a radar rotation find (logged),
// and as a "look here" cue that makes sure the radar covering a storm with a large group closing in gets scanned.
//
// Logging only for now. The counts are saved next to each couplet sighting and nothing changes a chance until the app has
// learned from verified storms whether a converging crowd really means more tornadoes (the same rule as every other
// correction: it has to beat the current scan on held-back days before it is switched on).
//
// Needs SN_FEED_URL: the private positions feed URL from a Spotter Network account, set as a GitHub Actions secret (never in
// the code, since the repo is public). Without it this does nothing. Only counts are kept: never who, never positions.

import { createHash } from "node:crypto";

export const CROWD_MIN = 5; // "a large group": this many or more closing in within 25 mi
let cache = { at: 0, pts: null }, prev = null; // prev: the fetch before, kept in memory only to see who is moving

// Pull every position out of the feed, whatever its format: a GRLevelX placefile ("Object: lat,lon" then the icon and its
// hover text), Google Maps XML (<marker name="" lat="" lng="">), or JSON (objects with lat and lon/lng). Each position gets
// a key: a one-way hash of the name or id that came with it, so the same chaser can be followed from one fetch to the next
// (a convoy on one road would fool nearest-dot matching). Keys only live in memory for a few minutes and are never saved.
const keyOf = v => v == null || String(v).trim() === "" ? null : createHash("sha256").update(String(v).trim().toLowerCase()).digest("hex").slice(0, 16);
export function parsePositions(txt) {
  const out = [], seen = new Set(), add = (la, lo, id) => { la = +la; lo = +lo;
    if (!isFinite(la) || !isFinite(lo) || la < 18 || la > 55 || lo < -130 || lo > -60) return; // North America only; drops junk
    const k = la.toFixed(4) + "," + lo.toFixed(4); if (!seen.has(k)) { seen.add(k); out.push([la, lo, keyOf(id)]); } };
  const s = String(txt || "").trim();
  if (s.startsWith("{") || s.startsWith("[")) {
    try { const walk = o => { if (Array.isArray(o)) return o.forEach(walk); if (o && typeof o === "object") {
        const la = o.lat ?? o.latitude, lo = o.lon ?? o.lng ?? o.long ?? o.longitude;
        if (la != null && lo != null) add(la, lo, o.id ?? o.callsign ?? o.name ?? o.user ?? o.handle ?? null);
        Object.values(o).forEach(v => { if (v && typeof v === "object") walk(v); }); } }; walk(JSON.parse(s)); return out; } catch { }
  }
  // Placefile: the name is the first line of the first quoted (hover) text in the object's block.
  for (const m of s.matchAll(/^\s*Object:\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)([\s\S]*?)(?=^\s*(?:End:|Object:)|$(?![\s\S]))/gim)) {
    const q = (m[3].match(/"([^"]*)"/) || [])[1]; add(m[1], m[2], q ? q.split(/\\n|\n/)[0] : null); }
  for (const m of s.matchAll(/<[^>]*\blat(?:itude)?\s*=\s*["'](-?\d+(?:\.\d+)?)["'][^>]*?\b(?:lng|lon|long|longitude)\s*=\s*["'](-?\d+(?:\.\d+)?)["'][^>]*>/gi)) {
    const id = (m[0].match(/\b(?:id|name|callsign|title)\s*=\s*["']([^"']*)["']/i) || [])[1]; add(m[1], m[2], id); }
  return out;
}

// Current positions plus the previous fetch (when it is 2 to 7 minutes old), fetched at most every 2 minutes.
// Returns null when no feed is set up or it can't be read.
export async function spotterPositions({ fetchText, now = Date.now() }) {
  const url = process.env.SN_FEED_URL;
  if (!url) return null;
  if (!cache.pts || now - cache.at >= 2 * 60e3) {
    try { const pts = parsePositions(await fetchText(url)); if (cache.pts) prev = cache; cache = { at: now, pts }; console.log(`[spotters] ${pts.length} positions in the feed`); }
    catch (e) { console.log(`[spotters] feed unavailable: ${String(e.message).replace(url, "(feed)")}`); return null; } // never print the private URL
  }
  const p = prev && cache.at - prev.at >= 2 * 60e3 && cache.at - prev.at <= 7 * 60e3 ? prev.pts : null;
  return { pts: cache.pts, prev: p };
}

// [closing in, within 25 mi] for a storm at lat/lon. "Closing in" = within 25 mi, found on the previous fetch (by its key,
// or when the feed has no names, the nearest earlier position within 8 km), moved at least 0.5 km, and got at least 0.4 km
// closer to the storm. Returns null when there is no previous fetch to compare with (movement unknown), so nothing is logged.
export function crowdNear(feed, lat, lon, kmBetween) {
  if (!feed?.prev) return null;
  const byKey = new Map(feed.prev.filter(q => q[2]).map(q => [q[2], q]));
  let closing = 0, n25 = 0;
  for (const c of feed.pts) {
    const dNow = kmBetween([lat, lon], c); if (dNow > 40.2) continue; n25++;
    let o = c[2] ? byKey.get(c[2]) || null : null, od = o ? kmBetween(o, c) : 8;
    if (!c[2]) for (const q of feed.prev) { const d = kmBetween(q, c); if (d < od) { od = d; o = q; } }
    if (o && od >= 0.5 && kmBetween([lat, lon], o) - dNow >= 0.4) closing++;
  }
  return [closing, n25];
}

// For a target spot: the most spotters/chasers closing in on any one strong storm within 50 mi of it. null when no strong storm
// is that close (storms not in motion yet), so a morning crowd waiting at a target never counts. cells: [{lat, lon}] strong cells.
export function crowdOnTarget(feed, cells, lat, lon, kmBetween) {
  if (!feed?.prev || !cells?.length) return null;
  const near = cells.filter(c => kmBetween([lat, lon], [c.lat, c.lon]) <= 80.5);
  if (!near.length) return null;
  return Math.max(...near.map(c => crowdNear(feed, c.lat, c.lon, kmBetween)?.[0] || 0));
}
