// Couplet scorecard: does the app's couplet tornado chance match what actually happens?
//
// Every run (about every 15 minutes) this scans the storm-relative velocity of the radars that have strong storms,
// with the exact same detector the app uses (RankCore.scanCouplets), and logs every cyclonic couplet the app would show
// (tornado chance 8%+). Sightings of the same storm over time are joined into one track (projected along the storm's
// motion). A couple of hours after a track ends, it's checked against NWS tornado reports: a hit if a tornado was reported
// within 10 miles of the storm's projected position, from 15 minutes before the first sighting to 45 minutes after the last.
// Re-checked a day later to catch late reports, then final. The summary groups tracks by the chance we gave, so the app can
// show "when we said ~30%, a tornado followed X% of the time".
import { crowdNear, CROWD_MIN } from "./spotters.mjs";
import { latestN0S, tileSource, motionOf, bundledSites, nwsWarnings, compareSources, scanD } from "./l3scan.mjs";
import { readFileSync, writeFileSync } from "node:fs";

const FILE = "data/couplets.json";
// Shadow log: every couplet the live detector ("A") and the super-res shadow detector ("D", see scanD) find on the same radar
// scans, graded against tornado reports a day later and folded into running counts. Nothing here is shown or alerted on.
const SHADOW = "data/couplet-shadow.json";
const H = 3600e3, MIN = 60e3;
const HIT_KM = 16.1;      // 10 miles
const MAX_RADARS = 8;
// Only couplets the app gave MORE than a 50% tornado chance are graded (weaker ones are still logged for alerts and tracking).
const GRADE_MIN = 0.5;
const BUCKETS = [[GRADE_MIN, 0.70, "51–69%"], [0.70, 1.01, "70%+"]];

const read = f => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };
// IEM gets a short leash here: when it's down, the scan moves to the backups (NOAA radar files, NWS warnings) instead of
// spending a minute per request waiting.
const quick = (p, ms = 12000) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error(`no answer in ${ms / 1000} s`)), ms))]);
const iso = ms => new Date(ms).toISOString();

// Radars that must be scanned no matter how busy the rest of the country is: the one or two nearest every active tornado
// warning, then every severe thunderstorm warning tagged "tornado possible". Without this, a tornado-warned storm on a radar
// with few strong cells could lose its place to busier radars elsewhere and never get scanned.
export function warnedRadars(sbw, sites, kmBetween) {
  const out = [], add = id => { if (!out.includes(id)) out.push(id); };
  const feats = (sbw?.features || []).filter(f => f.properties?.significance === "W" && (f.properties.phenomena === "TO" || (f.properties.phenomena === "SV" && /POSSIBLE/i.test(f.properties.tornadotag || ""))))
    .sort((a, b) => (a.properties.phenomena === "TO" ? 0 : 1) - (b.properties.phenomena === "TO" ? 0 : 1));
  for (const f of feats) {
    const g = f.geometry, ring = g?.type === "MultiPolygon" ? g.coordinates?.[0]?.[0] : g?.type === "Polygon" ? g.coordinates?.[0] : null; if (!ring?.length) continue;
    const lat = ring.reduce((t, c) => t + c[1], 0) / ring.length, lon = ring.reduce((t, c) => t + c[0], 0) / ring.length;
    const near = [...sites.values()].map(r => [r, kmBetween([lat, lon], [r.lat, r.lon])]).sort((a, b) => a[1] - b[1]);
    if (near[0] && near[0][1] <= 230) add(near[0][0].id);
    if (f.properties.phenomena === "TO" && near[1] && near[1][1] <= 120) add(near[1][0].id); // a second look from the next radar when it's close
  }
  return out;
}

export async function updateCouplets({ RankCore, getJSON, fetchBytes, inflate, towns, spotters = null, now = Date.now() }) {
  const sc = read(FILE) || { started: iso(now), radiusMi: 10, tracks: [], scans: 0 };
  const SH = read(SHADOW) || { started: iso(now), about: "A = live detector, D = super-res shadow detector, same radar scans. dets: [variant, minute, radar, lat, lon, vrot kt, chance before calibration, motion E, motion N]", dets: [], gradedTo: null, summary: {} };
  const io = { inflate };

  // ---- 1) scan the radars with strong storms
  // Normal: IEM's storm cells pick the radars, and IEM's velocity pictures are scanned. When IEM is down, the radars are picked
  // from active NWS warnings and NOAA's own N0S files are scanned instead (scripts/l3scan.mjs). Without IEM's storm cells, rotation
  // isn't corroborated by a tracked mesocyclone or TVS, so chances come out lower (a warning still corroborates).
  let cellsGj = null, net = null;
  { // the two requests are settled separately: a failed site list alone falls back to the bundled list, not to backup mode
    const [c, n] = await Promise.allSettled([
      quick(getJSON("https://mesonet.agron.iastate.edu/geojson/nexrad_attr.geojson"), 20000),
      quick(getJSON("https://mesonet.agron.iastate.edu/geojson/network.py?network=NEXRAD"))
    ]);
    cellsGj = c.status === "fulfilled" && c.value?.features ? c.value : null;
    // IEM can answer with an empty or frozen storm list while looking healthy (Dec 6, 2026): its newest storm must be under 20 minutes old
    if (cellsGj && !cellsGj.features.some(f => now - Date.parse(f.properties.valid) < 20 * MIN)) { c.reason = new Error("list is empty or frozen"); cellsGj = null; } net = n.status === "fulfilled" && n.value?.features?.length > 100 ? n.value : null;
    if (!cellsGj) console.log(`[couplets] IEM storm cells unavailable (${c.reason?.message || "bad answer"}): backup mode, NOAA radar files and NWS warnings`);
    else if (!net) console.log(`[couplets] IEM radar list unavailable (${n.reason?.message || "bad answer"}): using the bundled list`); }
  const iemDown = !cellsGj;
  {
    const cells = !cellsGj ? [] : cellsGj.features.map(f => ({ ...f.properties, lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0] }));
    const cellsAll = cells.filter(c => c.max_dbz >= 40).map(c => [c.lat, c.lon, c.drct, c.sknt, parseInt(c.meso) || 0, c.tvs && c.tvs !== "NONE" ? 1 : 0]);
    let torn = null; try { torn = await getJSON("https://www.spc.noaa.gov/products/outlook/day1otlk_torn.nolyr.geojson"); } catch { }
    const envTp = (lat, lon) => RankCore.torProbAt(torn, lat, lon);
    const score = new Map();
    for (const c of cells) { const strong = c.max_dbz >= 50 || (parseInt(c.meso) || 0) >= 3 || (c.tvs && c.tvs !== "NONE"); if (strong) score.set(c.nexrad, (score.get(c.nexrad) || 0) + 1); }
    const sites = net ? new Map(net.features.map(f => [f.id, { id: f.id, lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0] }])) : bundledSites();
    let warned = [], warns = [];
    try { // warnings from BOTH the NWS and IEM, every time: IEM alone can be empty while looking healthy
      const [a, b] = await Promise.allSettled([iemDown ? Promise.reject(new Error("IEM down")) : quick(getJSON("https://mesonet.agron.iastate.edu/geojson/sbw.geojson")), nwsWarnings(u => quick(getJSON(u), 20000))]);
      const iemF = a.status === "fulfilled" ? a.value.features || [] : null, nwsF = b.status === "fulfilled" ? b.value.features || [] : null;
      if (!iemF && !nwsF) throw new Error(`IEM: ${a.reason?.message}; NWS: ${b.reason?.message}`);
      const wk = f => `${f.properties?.wfo}.${f.properties?.phenomena}.${+f.properties?.eventid}`, have = new Set((nwsF || []).map(wk)), extra = (iemF || []).filter(f => !have.has(wk(f)));
      const sbw = { type: "FeatureCollection", features: [...(nwsF || []), ...extra] };
      if (!iemF || !nwsF || (nwsF.length && !iemF.length)) console.log(`[couplets] warnings: NWS ${nwsF ? nwsF.length : "failed"}, IEM ${iemF ? iemF.length : "failed"}`);
      // No storm cells: the radars covering active warnings stand in for "radars with strong storms".
      if (!cellsGj) for (const f of sbw.features || []) { if (f.properties?.significance !== "W" || !f.geometry) continue;
        const g = f.geometry, ring = g.type === "MultiPolygon" ? g.coordinates?.[0]?.[0] : g.coordinates?.[0]; if (!ring?.length) continue;
        const lat = ring.reduce((t, c) => t + c[1], 0) / ring.length, lon = ring.reduce((t, c) => t + c[0], 0) / ring.length;
        const n = [...sites.values()].map(r => [r.id, RankCore.kmBetween([lat, lon], [r.lat, r.lon])]).sort((a, b) => a[1] - b[1])[0];
        if (n && n[1] <= 230) score.set(n[0], (score.get(n[0]) || 0) + 1); }
      warned = warnedRadars(sbw, sites, RankCore.kmBetween).slice(0, 12);
      // The warning polygons themselves: rotation found inside one is corroborated by the forecaster who issued it.
      warns = (sbw.features || []).filter(f => f.geometry && f.properties?.significance === "W" && (f.properties.phenomena === "TO" || (f.properties.phenomena === "SV" && /POSSIBLE/i.test(f.properties.tornadotag || "")))).map(f => ({ kind: f.properties.phenomena === "TO" ? "tor" : "svr", geom: f.geometry })); } catch (e) { console.log(`[couplets] warnings unavailable: ${e.message}`); }
    // Warned radars first, then the busiest radars; the busiest list still gets at least 4 places on a big warning day.
    // Lower 48 only: the network list also has radars in Alaska, Hawaii, Guam and Puerto Rico, which the app doesn't cover
    // (their finds were being logged with nonsense place names thousands of miles from the nearest town).
    const lower48 = id => { const r = sites.get(id); return r && r.lat > 24 && r.lat < 50 && r.lon > -125 && r.lon < -66; };
    // Crowd cue ("look here"): when a large group of spotters and chasers is closing in on the same strong storm, make sure the
    // radar covering it is scanned this cycle. It only points the scan; it never raises a chance or touches the targets.
    const cued = [];
    if (spotters?.prev) {
      const strong = cells.filter(c => c.max_dbz >= 50 || (parseInt(c.meso) || 0) >= 3 || (c.tvs && c.tvs !== "NONE")).filter(c => lower48(c.nexrad));
      // Several radars often see the same storm, so storms are merged (within 25 km) and each one cues only the radar nearest it.
      const hot = [];
      for (const c of strong) { const n = crowdNear(spotters, c.lat, c.lon, RankCore.kmBetween)?.[0] || 0; if (n < CROWD_MIN) continue;
        const same = hot.find(h => RankCore.kmBetween([h.lat, h.lon], [c.lat, c.lon]) < 25); if (same) { if (n > same.n) Object.assign(same, { n, lat: c.lat, lon: c.lon }); } else hot.push({ n, lat: c.lat, lon: c.lon }); }
      for (const h of hot.sort((a, b) => b.n - a.n)) {
        const id = [...sites.values()].filter(r => lower48(r.id)).reduce((a, r) => { const d = RankCore.kmBetween([h.lat, h.lon], [r.lat, r.lon]); return d < a.d ? { id: r.id, d } : a; }, { id: null, d: Infinity }).id;
        if (!id || cued.includes(id) || cued.length >= 4) continue; cued.push(id);
        console.log(`[couplets] crowd cue: ${h.n} spotters/chasers closing in on a storm; nearest radar K${id}${warned.includes(id) ? " (already scanned for a warning)" : ""}`); }
    }
    const busyAll = [...score.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id).filter(id => !warned.includes(id) && lower48(id));
    const crowdOnly = cued.filter(id => !warned.includes(id) && !busyAll.slice(0, Math.max(4, MAX_RADARS - warned.length)).includes(id)); // scanned only because of the crowd
    const busy = busyAll.filter(id => !cued.includes(id));
    const radars = [...warned, ...cued.filter(id => !warned.includes(id)), ...busy.slice(0, Math.max(4, MAX_RADARS - warned.length - cued.filter(id => !warned.includes(id)).length))].map(id => sites.get(id)).filter(Boolean);
    const f16 = d => d.toISOString().slice(0, 16) + "Z";
    let found = 0;
    let backupScans = 0, checked = false;
    for (const site of radars) {
      let ts = null, src = "iem", l3 = null;
      if (!iemDown) try { const j = await quick(getJSON(`https://mesonet.agron.iastate.edu/json/radar.py?operation=list&radar=${site.id}&product=N0S&start=${f16(new Date(now - 25 * MIN))}&end=${f16(new Date(now))}`));
        ts = (j.scans || []).map(x => x.ts).pop() || null; } catch { }
      const useL3 = async why => { try { l3 = await latestN0S(site.id, now); } catch (e) { console.log(`[couplets] K${site.id} NOAA radar file unavailable: ${e.message}`); l3 = null; }
        if (!l3) return false; ts = new Date(l3.t).toISOString(); src = "l3"; if (sc.lastL3?.[site.id] !== l3.key) { backupScans++; (sc.lastL3 ||= {})[site.id] = l3.key; } console.log(`[couplets] K${site.id} scanned from NOAA's N0S file (${why})`); return true; };
      if (!ts && !(await useL3(iemDown ? "IEM down" : "no IEM scan"))) continue;
      let iemTiles = 0;
      const getTile = async url => { try { const { W, H: h, rgba } = await RankCore.pngRGBA(await fetchBytes(url), io); iemTiles++; return RankCore.velFromRGBA(rgba, W * h); } catch { return null; } };
      // The scanner asks for ~25 tiles at once; let at most 6 download at a time so IEM isn't hammered.
      let active = 0; const waiters = [];
      const limited = async url => { while (active >= 6) await new Promise(r => waiters.push(r)); active++;
        try { return await getTile(url); } finally { active--; waiters.shift()?.(); } };
      let keep = [];
      try { keep = await RankCore.scanCouplets({ site, ts, getTile: src === "l3" ? tileSource(l3.prod) : limited, cellsAll, envTp, warns, embedded: true }); } catch (e) { console.log(`[couplets] K${site.id} scan failed: ${e.message}`); }
      // IEM listed the scan but served none of its pictures: scan NOAA's file instead.
      if (src === "iem" && iemTiles === 0 && (await useL3("IEM pictures unavailable"))) {
        try { keep = await RankCore.scanCouplets({ site, ts, getTile: tileSource(l3.prod), cellsAll, envTp, warns, embedded: true }); } catch (e) { console.log(`[couplets] K${site.id} backup scan failed: ${e.message}`); } }
      // Keep the backup honest: about once an hour, while IEM works, scan the same radar volume from both sources and log how
      // closely they agree (per pixel and per rotation find). Logging only; nothing found here is kept.
      if (src === "iem" && iemTiles > 0 && !checked && now - (Date.parse(sc.l3check?.last?.at) || 0) > 55 * MIN) { checked = true;
        try { const twin = await latestN0S(site.id, now, { at: Date.parse(ts) });
          if (twin) { const c = await compareSources({ site, ts, iemGetTile: limited, l3GetTile: tileSource(twin.prod), RankCore, scanArgs: { cellsAll, envTp, warns, embedded: true } });
            sc.l3check = { last: { at: iso(now), ...c, levels: Array.from(twin.prod.levels.slice(1, 15)), keyOffsetSec: Math.round((twin.keyT - Date.parse(ts)) / 1000) }, history: [...(sc.l3check?.history || []), { at: iso(now), site: c.site, pixels: c.pixels, same: c.same, within10: c.within10, finds: [c.finds.iem, c.finds.l3, c.finds.matched] }].slice(-72) };
            console.log(`[couplets] backup check K${site.id}: ${c.pixels} pixels, ${Math.round((c.same ?? 0) * 100)}% same speed, ${Math.round((c.within10 ?? 0) * 100)}% within 10 kt; rotation finds IEM ${c.finds.iem} / NOAA ${c.finds.l3} / matched ${c.finds.matched}`); } }
        catch (e) { console.log(`[couplets] backup check skipped: ${e.message}`); } }
      const t = Date.parse(ts);
      if (process.env.SHADOW !== "0") try {
        const m0 = Math.round(t / MIN), seen = SH.dets.some(x => x[1] === m0 && x[2] === site.id); // this radar scan is already in the log (the loop runs more often than radars scan)
        const d = seen ? null : await scanD({ site, ts, n0s: src === "l3" ? l3.prod : null, keyT: src === "l3" ? l3.keyT : null, RankCore, scanArgs: { cellsAll, envTp, warns } });
        if (d) { const m = m0, mv = d.mv || [0, 0], add = (v, f) => SH.dets.push([v, m, site.id, +f.lat.toFixed(3), +f.lon.toFixed(3), Math.round(f.vrot), +(f.raw ?? f.p).toFixed(3), mv[0], mv[1]]);
          for (const f of keep) if (f.kind === "cyclonic" && (f.raw ?? f.p) >= 0.03) add("A", f);
          for (const f of d.finds) if (f.kind === "cyclonic" && (f.raw ?? f.p) >= 0.03) add("D", f); }
      } catch (e) { console.log(`[couplets] K${site.id} shadow scan skipped: ${e.message}`); }
      for (const f of keep) {
        if (f.kind !== "cyclonic" || !((f.raw ?? f.p) >= 0.03 || f.warn)) continue;
        found++;
        // Storm motion from the nearest tracked cell (km/h toward east, north).
        const near = cellsAll.map(c => ({ c, d: RankCore.kmBetween([f.lat, f.lon], [c[0], c[1]]) })).filter(o => o.d < 16).sort((a, b) => a.d - b.d)[0]?.c;
        const mv = near && near[3] > 0 ? (() => { const d = ((near[2] + 180) % 360) * Math.PI / 180, s = near[3] * 1.852; return [+(s * Math.sin(d)).toFixed(1), +(s * Math.cos(d)).toFixed(1)]; })() : src === "l3" ? motionOf(l3.prod) : null; // no tracked cell: the radar's average storm motion
        const det = { t: iso(t), lat: +f.lat.toFixed(3), lon: +f.lon.toFixed(3), p: +f.p.toFixed(3), raw: +(f.raw ?? f.p).toFixed(3), res: +(f.research ?? f.p).toFixed(3), vrot: Math.round(f.vrot), km: +f.dist.toFixed(1), ft: f.ft, site: site.id, ...(f.warn ? { warn: f.warn } : {}), ...(f.emb ? { emb: 1 } : {}), ...(crowdOnly.includes(site.id) ? { cue: 1 } : {}), ...(src === "l3" ? { src: "l3" } : {}), // found on a radar the crowd cue added
          ...(() => { const sn = crowdNear(spotters, f.lat, f.lon, RankCore.kmBetween); return sn ? { sn } : {}; })() }; // spotters/chasers closing in on this storm, and all within 25 mi (counts only)
        // Chaser-crowd hint: once verified storms show that rotation with a large group closing in produces tornadoes more
        // (or less) often than its chance said, that learned factor is applied here (scripts/learn.mjs, fitCrowd). Off until then.
        // p0 keeps the chance before the hint, so the app always learns from the radar-only number and never from its own boost.
        { const cw = RankCore.getLearn()?.crowd; det.p0 = det.p;
          if (cw?.active && det.sn && det.sn[0] >= CROWD_MIN) { const o = det.p / (1 - det.p) * cw.mul; det.p = +Math.min(0.9, o / (1 + o)).toFixed(3); det.crowd = 1; } }
        // Join to an open track whose projected position is within 15 km and last seen in the past 40 minutes.
        let best = null, bd = 15;
        for (const tr of sc.tracks) {
          if (tr.final || t - Date.parse(tr.last) > 40 * MIN || t < Date.parse(tr.last) - 5 * MIN) continue;
          const L = tr.path[tr.path.length - 1], dt = (t - Date.parse(L.t)) / H, m = tr.mv || [0, 0];
          const px = L.lat + m[1] * dt / 111.2, py = L.lon + m[0] * dt / (111.2 * Math.cos(L.lat * Math.PI / 180));
          const d = RankCore.kmBetween([px, py], [det.lat, det.lon]); if (d < bd) { bd = d; best = tr; }
        }
        if (best) {
          if (!best.path.some(x => x.t === det.t)) best.path.push(det);
          best.path = best.path.slice(-12); best.last = det.t; if (mv) best.mv = mv;
          if (det.p > best.pmax) { best.pmax = det.p; best.vrotMax = det.vrot; }
          if (det.warn && best.warn !== "tor") best.warn = det.warn; // rotation seen inside a tornado warning, or a severe warning tagged "tornado possible"
          if (det.raw > (best.rawMax ?? 0)) best.rawMax = det.raw;
          if (det.res > (best.resMax ?? 0)) best.resMax = det.res;
          if (det.sn) best.sn = [Math.max(det.sn[0], best.sn?.[0] ?? 0), Math.max(det.sn[1], best.sn?.[1] ?? 0)];
          if (det.p0 > (best.p0Max ?? 0)) best.p0Max = det.p0;
        } else {
          const pl = RankCore.describePlace(towns, det.lat, det.lon);
          sc.tracks.push({ id: `${site.id}-${t}`, first: det.t, last: det.t, place: pl.place, county: pl.county, pmax: det.p, rawMax: det.raw, resMax: det.res, v: 2, vrotMax: det.vrot, mv, path: [det], ...(det.warn ? { warn: det.warn } : {}), ...(det.sn ? { sn: det.sn } : {}), p0Max: det.p0 }); // v 2: chances tempered by environment and storm-tracking corroboration
        }
      }
    }
    sc.scans = (sc.scans || 0) + 1;
    // Which radars were watched, by UTC hour (kept 36 hours), so the daily report can tell "radar showed nothing" from
    // "the app wasn't watching that radar".
    const hk = iso(now).slice(0, 13); sc.watched ||= {}; sc.watched[hk] = [...new Set([...(sc.watched[hk] || []), ...radars.map(r => r.id)])];
    for (const k of Object.keys(sc.watched)) if (Date.parse(k + ":00:00Z") < now - 36 * H) delete sc.watched[k];
    sc.sites ||= {}; for (const r of radars) sc.sites[r.id] = [+r.lat.toFixed(2), +r.lon.toFixed(2)];
    if (backupScans) { sc.backup ||= {}; sc.backup[iso(now).slice(0, 13)] = (sc.backup[iso(now).slice(0, 13)] || 0) + backupScans; for (const k of Object.keys(sc.backup)) if (Date.parse(k + ":00:00Z") < now - 7 * 24 * H) delete sc.backup[k]; }
    console.log(`[couplets] scanned ${radars.length} radars (${radars.map(r => r.id).join(" ")}; ${warned.length} for warnings${crowdOnly.length ? `, ${crowdOnly.length} added by the crowd cue` : ""}${backupScans ? `, ${backupScans} from NOAA's files` : ""}) of ${score.size} ${iemDown ? "with active warnings (IEM down)" : "with strong storms"}, ${found} couplets logged`);
  }

  // ---- 2) verify finished tracks against NWS tornado reports
  const due = sc.tracks.filter(tr => !tr.final && now - Date.parse(tr.last) >= 2 * H);
  if (due.length) {
    const sts = Math.min(...due.map(tr => Date.parse(tr.first))) - 15 * MIN, ets = Math.min(now, Math.max(...due.map(tr => Date.parse(tr.last))) + 60 * MIN);
    try {
      const tor = [];
      for (let a = sts; a < ets; a += 24 * H) { // the report feed is fetched a day at a time
        const gj = await quick(getJSON(`https://mesonet.agron.iastate.edu/geojson/lsr.geojson?sts=${iso(a).slice(0, 16)}Z&ets=${iso(Math.min(ets, a + 24 * H)).slice(0, 16)}Z`), 30000);
        for (const f of gj.features) if (f.properties.typetext === "TORNADO") tor.push({ t: Date.parse(f.properties.valid), lat: f.properties.lat, lon: f.properties.lon });
      }
      for (const tr of due) {
        const t0 = Date.parse(tr.first) - 15 * MIN, t1 = Date.parse(tr.last) + 45 * MIN;
        let hit = false, nearMi = null;
        for (const r of tor) {
          if (r.t < t0 || r.t > t1) continue;
          // Where was the storm at the report time? Project from the closest sighting along its motion (max 45 min).
          const det = tr.path.reduce((a, b) => Math.abs(Date.parse(b.t) - r.t) < Math.abs(Date.parse(a.t) - r.t) ? b : a);
          const dt = Math.max(-0.75, Math.min(0.75, (r.t - Date.parse(det.t)) / H)), m = tr.mv || [0, 0];
          const pos = [det.lat + m[1] * dt / 111.2, det.lon + m[0] * dt / (111.2 * Math.cos(det.lat * Math.PI / 180))];
          const d = RankCore.kmBetween(pos, [r.lat, r.lon]);
          if (nearMi == null || d * 0.621 < nearMi) nearMi = Math.round(d * 0.621);
          if (d <= HIT_KM) hit = true;
        }
        tr.hit = hit; tr.nearTorMi = nearMi; tr.checked = iso(now);
        if (now - Date.parse(tr.last) >= 26 * H) tr.final = true;
      }
      console.log(`[couplets] checked ${due.length} tracks against ${tor.length} tornado reports`);
    } catch (e) { console.log(`[couplets] tornado reports unavailable: ${e.message}`); }
  }

  // ---- 2b) grade the shadow log (a day later, like final tracks), at most every 30 minutes.
  // Each sighting is graded once: a hit if a tornado was reported within 10 miles of where the storm was (projected along its
  // motion) from 15 min before to 45 min after. It is then kept another hour (marked graded) so each tornado report can be checked
  // against the sightings before it: did each detector have rotation at 30%+ / 50%+ within 10 miles in the 30 minutes before?
  // Every tornado report between the last graded time and now-26h is counted once, whether or not any sighting was near it.
  { const cutoff = now - 26 * H, KEEP = 60 * MIN, due = SH.dets.filter(d => !d[9] && d[1] * MIN < cutoff);
    const from = SH.gradedTo ? Date.parse(SH.gradedTo) : Math.max(Date.parse(SH.started) || cutoff, cutoff - 3 * 24 * H), to = cutoff - 5 * MIN;
    if (to > from && now - (Date.parse(SH.lastGrade) || 0) > 30 * MIN) try {
      const t0 = Math.min(from, ...due.map(d => d[1] * MIN)) - 45 * MIN, t1 = cutoff + 45 * MIN, tor = [];
      for (let a = Math.max(t0, cutoff - 4 * 24 * H); a < t1; a += 24 * H) { const gj = await quick(getJSON(`https://mesonet.agron.iastate.edu/geojson/lsr.geojson?sts=${iso(a).slice(0, 16)}Z&ets=${iso(Math.min(t1, a + 24 * H)).slice(0, 16)}Z`), 30000);
        for (const f of gj.features) if (f.properties.typetext === "TORNADO") tor.push({ t: Date.parse(f.properties.valid), lat: f.properties.lat, lon: f.properties.lon }); }
      const at = (d, t) => { const dt = Math.max(-0.75, Math.min(0.75, (t - d[1] * MIN) / H)); return [d[3] + d[8] * dt / 111.2, d[4] + d[7] * dt / (111.2 * Math.cos(d[3] * Math.PI / 180))]; };
      const S = SH.summary, P = [[0, 0.1, "<10%"], [0.1, 0.3, "10-29%"], [0.3, 0.5, "30-49%"], [0.5, 0.7, "50-69%"], [0.7, 2, "70%+"]], V = [[0, 40, "<40 kt"], [40, 50, "40-49 kt"], [50, 60, "50-59 kt"], [60, 70, "60-69 kt"], [70, 999, "70+ kt"]];
      for (const v of ["A", "D"]) S[v] ||= { sightings: 0, hits: 0, byChance: P.map(b => [b[2], 0, 0]), bySpeed: V.map(b => [b[2], 0, 0]), tornadoes: 0, caught30: 0, caught50: 0 };
      for (const d of due) { const hit = tor.some(r => r.t >= d[1] * MIN - 15 * MIN && r.t <= d[1] * MIN + 45 * MIN && RankCore.kmBetween(at(d, r.t), [r.lat, r.lon]) <= HIT_KM), s = S[d[0]]; d[9] = 1; if (!s) continue;
        s.sightings++; if (hit) s.hits++;
        const bp = P.findIndex(b => d[6] >= b[0] && d[6] < b[1]), bv = V.findIndex(b => d[5] >= b[0] && d[5] < b[1]);
        if (bp >= 0) { s.byChance[bp][1]++; if (hit) s.byChance[bp][2]++; } if (bv >= 0) { s.bySpeed[bv][1]++; if (hit) s.bySpeed[bv][2]++; } }
      for (const r of tor) { if (!(r.t > from && r.t <= to)) continue;
        for (const v of ["A", "D"]) { const lead = SH.dets.filter(d => d[0] === v && d[1] * MIN >= r.t - 30 * MIN && d[1] * MIN <= r.t + 5 * MIN && RankCore.kmBetween(at(d, r.t), [r.lat, r.lon]) <= HIT_KM);
          S[v].tornadoes++; if (lead.some(d => d[6] >= 0.3)) S[v].caught30++; if (lead.some(d => d[6] >= 0.5)) S[v].caught50++; } }
      SH.gradedTo = iso(to); SH.lastGrade = iso(now); SH.summary.updated = iso(now);
      SH.dets = SH.dets.filter(d => !(d[9] && d[1] * MIN < to - KEEP)); // graded sightings stay until every tornado they could have preceded is counted
      console.log(`[couplets] shadow graded ${due.length} sightings; tornadoes caught at 50%+ A ${S.A.caught50}/${S.A.tornadoes} vs D ${S.D.caught50}/${S.D.tornadoes}`);
    } catch (e) { console.log(`[couplets] shadow grading waits: ${e.message}`); }
    if (SH.dets.length > 60000) SH.dets = SH.dets.slice(-60000); } // reports unavailable for days: don't let the log grow without limit
  writeFileSync(SHADOW, JSON.stringify(SH));

  // ---- 3) summary: how often a tornado followed, grouped by the chance we gave
  const graded = sc.tracks.filter(tr => tr.pmax > GRADE_MIN), done = graded.filter(tr => tr.checked);
  sc.summary = {
    updated: iso(now), logged: sc.tracks.length, tracks: graded.length, gradeMin: GRADE_MIN, checked: done.length, hits: done.filter(tr => tr.hit).length,
    buckets: BUCKETS.map(([lo, hi, label]) => { const g = done.filter(tr => tr.pmax > lo && tr.pmax < hi);
      return { label, n: g.length, hits: g.filter(tr => tr.hit).length, avgP: g.length ? +(g.reduce((s, tr) => s + tr.pmax, 0) / g.length).toFixed(3) : null }; })
  };
  // Crowd check (logging only): of the checked rotation finds that had spotter counts, how often a tornado followed when a
  // large group (CROWD_MIN+) was closing in on the storm, versus when not. This is the evidence for switching the signal on later.
  const withSn = sc.tracks.filter(tr => tr.checked && tr.sn), crowd = withSn.filter(tr => tr.sn[0] >= CROWD_MIN), quiet = withSn.filter(tr => tr.sn[0] < CROWD_MIN);
  sc.summary.crowd = { min: CROWD_MIN, crowd: { n: crowd.length, hits: crowd.filter(tr => tr.hit).length }, quiet: { n: quiet.length, hits: quiet.filter(tr => tr.hit).length } };
  // Keep the file small: drop path detail from final tracks older than 30 days.
  for (const tr of sc.tracks) if (tr.final && now - Date.parse(tr.last) > 30 * 24 * H && tr.path.length > 1) tr.path = [tr.path.reduce((a, b) => b.p > a.p ? b : a)];
  // Every rotation find still live (seen in the last 20 minutes), on every radar scanned: the app's "Velocity finds" lists these
  // by radar, so the list isn't limited to the one radar the velocity map is on.
  // Named by where it is now. A track's own `place` stays where it was first seen (the daily report shows both), which can be 100 miles back.
  const isLive = tr => !tr.final && now - Date.parse(tr.last) < 20 * MIN && tr.path?.length, nowAt = tr => { const L = tr.path[tr.path.length - 1], pl = RankCore.describePlace(towns, L.lat, L.lon); return { L, place: pl.place || tr.place, county: pl.county || tr.county }; };
  sc.live = sc.tracks.filter(isLive).map(tr => { const { L, place } = nowAt(tr);
    return { site: L.site, lat: L.lat, lon: L.lon, p: L.p, pmax: tr.pmax, rawMax: tr.rawMax ?? null, vrot: L.vrot, ft: L.ft ?? null, km: L.km, t: L.t, first: tr.first, n: tr.path.length, place, ...(tr.warn ? { warn: tr.warn } : {}) }; })
    .sort((a, b) => b.p - a.p).slice(0, 80);
  // `recent` feeds the flags on Advanced and the couplet push alerts: the newest 15 tracks, plus every one still on radar that is in a
  // warning or over 15%. (Newest-first alone dropped 315 of 433 of those while the radar still saw them.) lat/lon is where it is now.
  const newest = new Set(sc.tracks.slice(-15)), keep = sc.tracks.filter(tr => isLive(tr) && (tr.warn || tr.pmax > 0.15)).sort((a, b) => b.pmax - a.pmax).slice(0, 40); for (const tr of keep) newest.add(tr);
  sc.recent = sc.tracks.filter(tr => newest.has(tr)).reverse().map(tr => { const { path, ...rest } = tr, { L, place, county } = nowAt(tr);
    return { ...rest, place, county, lat: L.lat, lon: L.lon, sightings: path.length, now: { lat: L.lat, lon: L.lon, ft: L.ft ?? null, p: L.p, vrot: L.vrot, km: L.km, site: L.site, t: L.t } }; });
  writeFileSync(FILE, JSON.stringify(sc));
}
