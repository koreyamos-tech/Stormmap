// Replay: run the rotation (couplet) scan over a past stretch of one radar, to find out why a tornado was or wasn't flagged.
// Started by hand from the "Rank targets" workflow with a replay request in the form
//   SITE START END [lat,lon;lat,lon;...] [plain] [any]      e.g.  DGX 2026-12-04T15:50Z 2026-12-04T16:25Z 32.20,-89.84;32.22,-89.77
// It changes nothing: it only prints what the scan saw on each radar picture, and what the velocity data looked like near each
// listed point (the places tornadoes were reported).
import { createRequire } from "node:module";
import { inflateSync } from "node:zlib";
const require = createRequire(import.meta.url), RankCore = require("../rank-core.js");
const UA = { "User-Agent": "Stormline replay (github.com/koreyamos-tech/Stormmap)" };
const getJSON = async u => { const r = await fetch(u, { headers: UA, signal: AbortSignal.timeout(60000) }); if (!r.ok) throw new Error(`${new URL(u).host} returned ${r.status}`); return r.json(); };
const fetchBytes = async u => { const r = await fetch(u, { headers: UA, signal: AbortSignal.timeout(30000) }); if (!r.ok) throw new Error(`${r.status}`); return new Uint8Array(await r.arrayBuffer()); };
const io = { inflate: b => new Uint8Array(inflateSync(b)) };

const EMB = !/\bplain\b/.test(process.env.REPLAY || process.argv.join(" ")); // add the word "plain" to replay the scan without the buried-in-a-line search
const [siteId, start, end, ptsArg = ""] = (process.env.REPLAY || process.argv.slice(2).join(" ")).trim().split(/\s+/);
if (!/^[A-Z]{3}$/.test(siteId || "") || !Date.parse(start) || !Date.parse(end)) { console.log("Replay request must look like: DGX 2026-12-04T15:50Z 2026-12-04T16:25Z 32.20,-89.84;32.22,-89.77"); process.exit(1); }
const pts = ptsArg.split(";").map(s => s.split(",").map(Number)).filter(p => p.length === 2 && p.every(Number.isFinite));
const net = await getJSON("https://mesonet.agron.iastate.edu/geojson/network.py?network=NEXRAD");
const sf = net.features.find(f => f.id === siteId); if (!sf) { console.log(`No radar called ${siteId}`); process.exit(1); }
const site = { id: siteId, lat: sf.geometry.coordinates[1], lon: sf.geometry.coordinates[0] };
const f16 = t => new Date(t).toISOString().slice(0, 16) + "Z";
const scans = ((await getJSON(`https://mesonet.agron.iastate.edu/json/radar.py?operation=list&radar=${siteId}&product=N0S&start=${f16(Date.parse(start))}&end=${f16(Date.parse(end))}`)).scans || []).map(x => x.ts);
console.log(`K${siteId} at ${site.lat.toFixed(2)},${site.lon.toFixed(2)}: ${scans.length} velocity pictures between ${start} and ${end}`);
for (const p of pts) console.log(`  point ${p.join(",")} is ${RankCore.kmBetween([site.lat, site.lon], p).toFixed(0)} km from the radar`);
// The SPC Day 1 tornado outlook that was in force at each radar picture, from SPC's archive (issued 0100, 0600, 1300, 1630
// and 2000 UTC), so the scan is judged on what it really knew then, not today's outlook. Falls back to today's, and says so.
const ISSUES = ["2000", "1630", "1300", "0600", "0100"], outCache = new Map();
async function outlookAt(ts) {
  const t = Date.parse(ts);
  for (const back of [0, 1]) { const d = new Date(t - back * 864e5), ymd = d.toISOString().slice(0, 10).replace(/-/g, "");
    for (const hm of ISSUES) { const at = Date.parse(`${d.toISOString().slice(0, 10)}T${hm.slice(0, 2)}:${hm.slice(2)}:00Z`); if (at > t) continue;
      const key = `${ymd}_${hm}`; if (!outCache.has(key)) { let g = null; try { g = await getJSON(`https://www.spc.noaa.gov/products/outlook/archive/${ymd.slice(0, 4)}/day1otlk_${key}_torn.nolyr.geojson`); } catch { } outCache.set(key, g); }
      if (outCache.get(key)) return { torn: outCache.get(key), label: `${key.replace("_", " ")}Z outlook` }; } }
  let g = null; try { g = await getJSON("https://www.spc.noaa.gov/products/outlook/day1otlk_torn.nolyr.geojson"); } catch { }
  return { torn: g, label: "TODAY's outlook (archive not found; may differ from that day's)" };
}
const first = await outlookAt(scans[0] || start);
for (const p of pts) { let tp = null; try { tp = RankCore.torProbAt(first.torn, p[0], p[1]); } catch { } console.log(`  SPC tornado chance at ${p.join(",")} (${first.label}): ${tp}`); }

const tileCache = new Map();
const getTile = async url => { if (tileCache.has(url)) return tileCache.get(url); let v = null; try { const { W, H, rgba } = await RankCore.pngRGBA(await fetchBytes(url), io); v = RankCore.velFromRGBA(rgba, W * H); } catch { } tileCache.set(url, v); return v; };
// The raw velocity picture near one point: strongest inbound and outbound within 6 km, straight from the tiles the scan reads.
async function near(ts, p) {
  const Z = 8, N = 256 * 2 ** Z, mx = lon => (lon + 180) / 360 * N, my = lat => { const s = Math.sin(lat * Math.PI / 180); return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * N; };
  const kmPx = 40075 * Math.cos(p[0] * Math.PI / 180) / N, px = mx(p[1]), py = my(p[0]), R = Math.ceil(6 / kmPx); let inb = [], out = [], all = 0, rf = 0, nan = 0;
  for (let tx = Math.floor((px - R) / 256); tx <= Math.floor((px + R) / 256); tx++) for (let ty = Math.floor((py - R) / 256); ty <= Math.floor((py + R) / 256); ty++) {
    const t = await getTile(`https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/ridge::${siteId}-N0S-${ts.replace(/[-:TZ]/g, "").slice(0, 12)}/${Z}/${tx}/${ty}.png`); if (!t) { nan += 1e4; continue; }
    for (let j = 0; j < 256; j++) for (let i = 0; i < 256; i++) { const d = Math.hypot(tx * 256 + i + 0.5 - px, ty * 256 + j + 0.5 - py) * kmPx; if (d > 6) continue; const v = t[j * 256 + i]; all++;
      if (isNaN(v)) { nan++; continue; } if (v === 999) { rf++; continue; } (v < 0 ? inb : out).push(Math.abs(v)); } }
  const top = a => a.sort((x, y) => y - x).slice(0, 4).join("/") || "none";
  return `pixels ${all}, no data ${nan}, range folded ${rf}; strongest inbound ${top(inb)} kt (${inb.filter(v => v >= 25).length} at 25+), strongest outbound ${top(out)} kt (${out.filter(v => v >= 25).length} at 25+)`;
}
for (const ts of scans) {
  let cellsAll = [], cellNote = "storm cells: archive not available";
  try { const gj = await getJSON(`https://mesonet.agron.iastate.edu/geojson/nexrad_attr.geojson?valid=${ts.slice(0, 16)}:00Z`); const cells = gj.features.map(f => ({ ...f.properties, lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0] }));
    cellsAll = cells.filter(c => c.max_dbz >= 40).map(c => [c.lat, c.lon, c.drct, c.sknt, parseInt(c.meso) || 0, c.tvs && c.tvs !== "NONE" ? 1 : 0]);
    const score = new Map(); for (const c of cells) { const strong = c.max_dbz >= 50 || (parseInt(c.meso) || 0) >= 3 || (c.tvs && c.tvs !== "NONE"); if (strong) score.set(c.nexrad, (score.get(c.nexrad) || 0) + 1); }
    const order = [...score.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id), rank = order.indexOf(siteId);
    cellNote = `storm cells: ${cells.length} nationwide; K${siteId} had ${score.get(siteId) || 0} strong cells and ranked ${rank < 0 ? "nowhere (not scanned)" : `#${rank + 1} of ${order.length} (${rank < 8 ? "scanned" : "NOT in the 8 scanned"})`}; top 8: ${order.slice(0, 8).join(" ")}`; } catch (e) { cellNote += ` (${e.message})`; }
  // Warnings in force at that moment, from IEM's archive.
  let warns = [], warnNote = "warnings: archive not available";
  try { const sb = await getJSON(`https://mesonet.agron.iastate.edu/geojson/sbw.geojson?ts=${ts.slice(0, 16)}Z`); warns = (sb.features || []).filter(f => f.properties?.significance === "W" && (f.properties.phenomena === "TO" || (f.properties.phenomena === "SV" && /POSSIBLE/i.test(f.properties.tornadotag || "")))).map(f => ({ kind: f.properties.phenomena === "TO" ? "tor" : "svr", geom: f.geometry }));
    warnNote = `warnings in force: ${warns.filter(w => w.kind === "tor").length} tornado, ${warns.filter(w => w.kind === "svr").length} severe with tornado possible; points inside one: ${pts.map(p => (warns.find(w => { try { return RankCore.inGeom(p[1], p[0], w.geom); } catch { return false; } }) || {}).kind || "none").join("/")}`; } catch (e) { warnNote += ` (${e.message})`; }
  const out = await outlookAt(ts), envTp = (lat, lon) => RankCore.torProbAt(out.torn, lat, lon);
  console.log(`   ${ts} ${warnNote}; SPC: ${out.label}`);
  let keep = []; try { keep = await RankCore.scanCouplets({ site, ts, getTile, cellsAll, envTp, warns, embedded: EMB }); } catch (e) { console.log(`${ts} scan failed: ${e.message}`); continue; }
  const kinds = {}; for (const f of keep) kinds[f.kind] = (kinds[f.kind] || 0) + 1;
  console.log(`\n== ${ts}  ${cellNote}\n   scan kept ${keep.length}: ${JSON.stringify(kinds)}`);
  for (const f of keep.filter(f => f.kind === "cyclonic").slice(0, 12)) { const d = pts.map(p => RankCore.kmBetween([f.lat, f.lon], p).toFixed(0)).join("/");
    console.log(`   ${f.emb ? "IN-LINE " : ""}cyclonic${f.warn ? ` [${f.warn} warning]` : ""} at ${f.lat?.toFixed(3)},${f.lon?.toFixed(3)} vrot ${Math.round(f.vrot)} kt, ${f.dist?.toFixed(1)} km across, ${Math.round(f.r ?? 0)} km from radar; research ${(f.research ?? 0).toFixed(2)} -> after cuts ${(f.raw ?? 0).toFixed(3)} -> shown ${(f.p ?? 0).toFixed(3)}${(f.p ?? 0) > 0.15 || f.warn ? " [FLAG: the app would flag this]" : " [not a flag]"}${pts.length ? `; km to points ${d}` : ""}${f.lowered?.length ? `; cut because: ${f.lowered.join("; ")}` : ""}`); }
  for (const p of pts) console.log(`   near ${p.join(",")}: ${await near(ts, p)}`);
}
