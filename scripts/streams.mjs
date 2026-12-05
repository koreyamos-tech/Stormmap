// Live streams for tornado warnings: for each active tornado warning, ask YouTube for live videos about that place and keep the
// ones whose title or description names the town, county or state, so the app can list them under the warning.
//
// Needs YT_API_KEY (a YouTube Data API v3 key, set as a GitHub Actions secret). Without it this does nothing; the app still
// links each warning to YouTube's live search. A search costs 100 of the free 10,000 daily quota units, so each warning is
// searched at most every 15 minutes, and the whole job stops at 90 searches a day.
// Output: data/streams.json { updated, byWarn: { "WFO-eventid-year": { at, place, streams: [{ id, title, channel, since }] } }, used }
import { readFileSync, writeFileSync } from "node:fs";

const FILE = "data/streams.json", EVERY = 15 * 60e3, DAILY = 90;
const read = f => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };
const STATES = { AL: "Alabama", AR: "Arkansas", AZ: "Arizona", CA: "California", CO: "Colorado", CT: "Connecticut", DE: "Delaware", FL: "Florida", GA: "Georgia", IA: "Iowa", ID: "Idaho", IL: "Illinois", IN: "Indiana", KS: "Kansas", KY: "Kentucky", LA: "Louisiana", MA: "Massachusetts", MD: "Maryland", ME: "Maine", MI: "Michigan", MN: "Minnesota", MO: "Missouri", MS: "Mississippi", MT: "Montana", NC: "North Carolina", ND: "North Dakota", NE: "Nebraska", NH: "New Hampshire", NJ: "New Jersey", NM: "New Mexico", NV: "Nevada", NY: "New York", OH: "Ohio", OK: "Oklahoma", OR: "Oregon", PA: "Pennsylvania", RI: "Rhode Island", SC: "South Carolina", SD: "South Dakota", TN: "Tennessee", TX: "Texas", UT: "Utah", VA: "Virginia", VT: "Vermont", WA: "Washington", WI: "Wisconsin", WV: "West Virginia", WY: "Wyoming" };
export const warnKey = p => `${p.wfo}-${p.eventid}-${p.year || String(p.issue || "").slice(0, 4)}`;

// Does this video talk about this place? Town, county or state name (or ", ST") in its title or description.
export function mentions(text, place) {
  const raw = String(text || ""), t = raw.toLowerCase(), m = String(place.place || "").match(/(?:of )?([^,]+),\s*([A-Z]{2})$/) || [], town = (m[1] || "").replace(/^\d+ mi [NSEW]+ of /i, "").trim().toLowerCase(), st = m[2] || "";
  const county = String(place.county || "").replace(/,\s*[A-Z]{2}$/, "").replace(/ (County|Parish)$/i, "").trim().toLowerCase();
  return (town.length > 2 && t.includes(town)) || (county.length > 2 && t.includes(county + " county")) || (st && (t.includes((STATES[st] || "@@").toLowerCase()) || new RegExp(`(^|[ ,(])${st}\\b`).test(raw))); // the abbreviation only in capitals: "OK", not "ok"
}

export async function updateStreams({ getJSON, towns, RankCore, now = Date.now() }) {
  const key = process.env.YT_API_KEY;
  if (!key) return { skipped: "no YT_API_KEY" };
  const st = read(FILE) || { byWarn: {}, used: { date: "", n: 0 } }, day = new Date(now).toISOString().slice(0, 10);
  if (st.used?.date !== day) st.used = { date: day, n: 0 };
  const sbw = await getJSON("https://mesonet.agron.iastate.edu/geojson/sbw.geojson");
  const tor = (sbw.features || []).filter(f => f.properties?.phenomena === "TO" && f.properties.significance === "W" && !["CAN", "EXP"].includes(f.properties.status) && Date.parse(f.properties.polygon_end || f.properties.expire) > now);
  const live = new Set(); let searched = 0;
  // Highest-impact warnings first (emergency, PDS, observed), then newest, so the daily budget goes where it matters.
  const rank = p => (p.is_emergency ? 8 : 0) + (p.is_pds ? 4 : 0) + (/OBSERVED/i.test(p.tornadotag || "") ? 2 : 0);
  for (const f of tor.sort((a, b) => rank(b.properties) - rank(a.properties) || Date.parse(b.properties.issue) - Date.parse(a.properties.issue))) {
    const p = f.properties, id = warnKey(p); live.add(id);
    const ring = (f.geometry.type === "Polygon" ? f.geometry.coordinates : f.geometry.coordinates[0])[0], c = ring.reduce((a, q) => [a[0] + q[1] / ring.length, a[1] + q[0] / ring.length], [0, 0]);
    const place = RankCore.describePlace(towns, c[0], c[1]), cur = st.byWarn[id];
    if (cur && now - cur.at < EVERY) continue;
    if (st.used.n >= DAILY) break;
    const town = String(place.place || "").replace(/^\d+ mi [NSEW]+ of /i, "");
    const q = new URLSearchParams({ part: "snippet", type: "video", eventType: "live", maxResults: "15", q: `tornado ${town}`, key });
    let items = [];
    try { items = (await getJSON("https://www.googleapis.com/youtube/v3/search?" + q)).items || []; st.used.n++; searched++; }
    catch (e) { console.log(`[streams] search failed: ${String(e.message).replace(key, "(key)")}`); break; } // never print the key
    const streams = items.filter(v => v.id?.videoId && mentions(`${v.snippet?.title} ${v.snippet?.description}`, place)).slice(0, 4)
      .map(v => ({ id: v.id.videoId, title: String(v.snippet.title || "").slice(0, 120), channel: String(v.snippet.channelTitle || "").slice(0, 60), since: v.snippet.publishedAt || null }));
    st.byWarn[id] = { at: now, place: place.place, streams };
  }
  for (const id of Object.keys(st.byWarn)) if (!live.has(id) && now - st.byWarn[id].at > 2 * 3600e3) delete st.byWarn[id]; // drop expired warnings
  st.updated = new Date(now).toISOString();
  writeFileSync(FILE, JSON.stringify(st));
  return { warnings: tor.length, searched, usedToday: st.used.n, withStreams: Object.values(st.byWarn).filter(w => w.streams.length).length };
}
