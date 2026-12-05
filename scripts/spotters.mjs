// Crowd signal: how many Spotter Network spotters and chasers are near each rotation find.
//
// Logging only for now. The counts are saved next to each couplet sighting and nothing changes a chance until the app has
// learned from verified storms whether a crowd on a storm really means more tornadoes (the same rule as every other
// correction: it has to beat the current scan on held-back days before it is switched on).
//
// Needs SN_FEED_URL: the private positions feed URL from a Spotter Network account, set as a GitHub Actions secret (never in
// the code, since the repo is public). Without it this does nothing. Only counts are kept: never who, never exact positions.

let cache = { at: 0, pts: null };

// Pull every lat/lon pair out of the feed, whatever its format: a GRLevelX placefile ("Object: lat,lon"), Google Maps XML
// (lat="" lng=""), or JSON (objects with lat and lon/lng).
export function parsePositions(txt) {
  const out = [], seen = new Set(), add = (la, lo) => { la = +la; lo = +lo;
    if (!isFinite(la) || !isFinite(lo) || la < 18 || la > 55 || lo < -130 || lo > -60) return; // North America only; drops junk
    const k = la.toFixed(4) + "," + lo.toFixed(4); if (!seen.has(k)) { seen.add(k); out.push([la, lo]); } };
  const s = String(txt || "").trim();
  if (s.startsWith("{") || s.startsWith("[")) {
    try { const walk = o => { if (Array.isArray(o)) return o.forEach(walk); if (o && typeof o === "object") {
        const la = o.lat ?? o.latitude, lo = o.lon ?? o.lng ?? o.long ?? o.longitude; if (la != null && lo != null) add(la, lo);
        Object.values(o).forEach(v => { if (v && typeof v === "object") walk(v); }); } }; walk(JSON.parse(s)); return out; } catch { }
  }
  for (const m of s.matchAll(/^\s*Object:\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/gim)) add(m[1], m[2]);
  for (const m of s.matchAll(/\blat(?:itude)?\s*=\s*["'](-?\d+(?:\.\d+)?)["'][^>]*?\b(?:lng|lon|long|longitude)\s*=\s*["'](-?\d+(?:\.\d+)?)["']/gi)) add(m[1], m[2]);
  return out;
}

// Current positions, fetched at most every 2 minutes. Returns null when no feed is set up or it can't be read.
export async function spotterPositions({ fetchText, now = Date.now() }) {
  const url = process.env.SN_FEED_URL;
  if (!url) return null;
  if (cache.pts && now - cache.at < 2 * 60e3) return cache.pts;
  try { const pts = parsePositions(await fetchText(url)); cache = { at: now, pts }; console.log(`[spotters] ${pts.length} positions in the feed`); return pts; }
  catch (e) { console.log(`[spotters] feed unavailable: ${String(e.message).replace(url, "(feed)")}`); return null; } // never print the private URL
}

// [within 10 mi, within 25 mi] of a point.
export function crowdNear(pts, lat, lon, kmBetween) {
  let n10 = 0, n25 = 0;
  for (const p of pts) { const d = kmBetween([lat, lon], p); if (d <= 40.2) { n25++; if (d <= 16.1) n10++; } }
  return [n10, n25];
}
