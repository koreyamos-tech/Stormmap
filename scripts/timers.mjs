// Grades the storm timers: predict, then watch what really happens.
//
// Every few minutes this picks spots just ahead of strong storms anywhere in the US and predicts when the storm will
// arrive there, with the same engine the app's timers and the lock-screen alerts use (scan-core.js). It then keeps
// checking the radar at those spots: when the storm really arrives, it saves that time and the "passes in" prediction
// the app would show at that moment, then saves when the storm really passed.
// Results (last 30 days) go to data/timers.json: how often arrival and pass times landed within 5 and 10 minutes,
// the typical miss, and whether storms tend to come early or late compared with the prediction.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const L3Core = require("../l3-core.js");
const ScanCore = require("../scan-core.js");
import { listL3, getL3, bundledSites } from "./l3scan.mjs";
import { truth, timerDay, emptyTally, addTally } from "./truth.mjs";

const L3_PER_RUN = 10, NS_PER_RUN = 4; // NS_PER_RUN: no-show double-checks per run (below), on their own budget so arrival reads aren't crowded out // radar-scan arrival reads per run (each up to 15 s); grading and learning now lean on these (scripts/truth.mjs)
const FILE = "data/timers.json", DAYS = 30, MAX_OPEN = 24, NEW_PER_RUN = 6, GAP = 12 * 60e3, MIN = 60e3;
const VALID = "https://mesonet.agron.iastate.edu/data/gis/images/4326/USCOMP/n0q_0.json";

const km = (a, b) => { const k = Math.cos(a[0] * Math.PI / 180); return Math.hypot((b[1] - a[1]) * 111.2 * k, (b[0] - a[0]) * 111.2); };
const stats = errs => {
  if (!errs.length) return { n: 0 };
  const abs = errs.map(Math.abs).sort((a, b) => a - b);
  return { n: errs.length, within5: errs.filter(e => Math.abs(e) <= 5).length, within10: errs.filter(e => Math.abs(e) <= 10).length,
    medianMiss: +abs[Math.floor(abs.length / 2)].toFixed(1), bias: +(errs.reduce((s, e) => s + e, 0) / errs.length).toFixed(1) };
};

// Why a storm never arrived. "Over the spot" already means a core within about 4 km of it (scanLine reads an 8 km wide strip),
// so this looks farther out: while a timer waits (20 minutes either side of the predicted arrival), the closest storm core
// (40+ dBZ) in rings of 5 to 24 km around the spot. At a no-show: "close" = a core came within 9 km (about 5 mi) and slid past,
// "passed" = within 24 km (15 mi), "faded" = no core within 15 mi at all (it fell apart, or turned well away).
const RING = [5, 7, 9, 11, 13, 15, 17, 19, 21, 24]; // km; points about 2.5 km apart on each ring, so a small core can't slip between them
export async function nearestCore(dbzAt, lat, lon) {
  const k = Math.cos(lat * Math.PI / 180);
  for (const r of RING) { const n = Math.ceil(2 * Math.PI * r / 2.5);
    const v = await Promise.all(Array.from({ length: n }, (_, b) => { const a = b * 2 * Math.PI / n; return dbzAt(lat + r * Math.cos(a) / 111.2, lon + r * Math.sin(a) / (111.2 * k)); }));
    if (v.some(x => x == null)) return undefined; // radar unreadable: unknown, not "nothing there"
    if (v.some(x => x >= ScanCore.STORM)) return r;
  }
  return null;
}
const noshowWhy = p => p.near == null ? (p.nearSeen ? "faded" : null) : p.near <= 9 ? "close" : "passed";

// Sharper arrival times, in shadow for now: the mosaic is a new picture every 5 minutes, so an arrival is only known to within
// those 5 minutes (the midpoint is used). The nearest radar's own low-level scans (Level III N0B, 0.5 degrees, 250 m) come every
// 1.5 to 5 minutes (more often during severe weather). When the mosaic shows a storm arriving, those scans around the same
// stretch are read at the spot, and the arrival is placed between the last scan without a core and the first with one. Saved as
// l3Arrive beside the mosaic time. Grading and learning use it as the real arrival (scripts/truth.mjs); timers without it use the
// mosaic time less the mosaic's usual delay, measured on the timers that have both.
let SITES = null;
// max: how many scans to read (the last ones in the range); foot: also read points this many km N, S, E and W of the spot and take
// the strongest, to match the 8 km wide strip the mosaic check uses (the no-show double-check below), instead of the spot alone.
export async function radarArrival(p, from, to, max = 12, foot = 0) {
  SITES ||= (() => { try { return [...bundledSites().values()]; } catch { return []; } })();
  const k = Math.cos(p.lat * Math.PI / 180), dist = s => Math.hypot((s.lon - p.lon) * 111.2 * k, (s.lat - p.lat) * 111.2);
  const site = SITES.map(s => ({ s, d: dist(s) })).filter(x => x.d >= 15 && x.d <= 200).sort((a, b) => a.d - b.d)[0]; // inside 15 km the low beam overshoots little but the cone of silence is near
  if (!site) return null;
  const files = await listL3(site.s.id, "N0B", from, to); if (files.length < 2) return { site: site.s.id, n: files.length };
  const prods = await Promise.all(files.slice(-max).map(f => getL3(f.key).then(prod => ({ f, prod })).catch(() => null)));
  const pts = foot ? [[0, 0], [foot, 0], [-foot, 0], [0, foot], [0, -foot]].map(([n, e]) => [p.lat + n / 111.2, p.lon + e / (111.2 * k)]) : [[p.lat, p.lon]];
  const at = prod => { let m = null; for (const [la, lo] of pts) { const v = spotDbz(prod, la, lo); if (v != null && (m == null || v > m)) m = v; } return m; };
  const vals = prods.filter(x => x && x.prod.code === 153).map(({ f, prod }) => [prod.time || f.t, at(prod)]).filter(v => v[1] != null).sort((a, b) => a[0] - b[0]);
  return { site: site.s.id, ...arrivalFrom(vals) };
}
// dBZ at a spot from one N0B file: the strongest gate within about 0.5 km (close to a mosaic pixel); null = beyond its range.
export function spotDbz(prod, lat, lon) {
  const dx = (lon - prod.lon) * 111.32 * Math.cos(prod.lat * Math.PI / 180), dy = (lat - prod.lat) * 110.574, r = Math.hypot(dx, dy);
  if (r > prod.firstKm + prod.nBins * prod.gateKm - 1) return null;
  const az = (Math.atan2(dx, dy) * 180 / Math.PI + 360) % 360; let m = 0;
  for (const da of [-0.25, 0, 0.25]) for (const dr of [-0.5, -0.25, 0, 0.25, 0.5]) { const v = L3Core.at(prod, az + da, r + dr); if (v != null && v > m) m = v; }
  return m;
}
// [[time, dBZ], ...] in time order -> the arrival: halfway between the last scan without a core and the first with one.
export function arrivalFrom(vals) {
  for (let i = 1; i < vals.length; i++) if (vals[i][1] >= ScanCore.STORM && vals[i - 1][1] < ScanCore.STORM)
    return { n: vals.length, t: Math.round((vals[i - 1][0] + vals[i][0]) / 2), gap: Math.round((vals[i][0] - vals[i - 1][0]) / 1e3) };
  return { n: vals.length, none: vals.length < 2 ? "few" : vals[0][1] >= ScanCore.STORM ? "already" : "never" };
}

// What kind of storm a timer was made for, saved with it so later the app can test whether some kinds run early or late:
// meso/tvs = rotation strength from NWS storm tracking (a supercell), top = echo top in thousands of feet, nb = other strong
// cells within 40 km (many = a line or cluster, none = a lone storm), dev = how far its motion is turned from the storms around
// it, in degrees (positive = moving to the right of them, the way right-moving supercells do).
function stormType(c, cells) {
  const near = d => cells.filter(o => o !== c && o.sknt > 0 && km([c.lat, c.lon], [o.lat, o.lon]) < d);
  let e = 0, n = 0; for (const o of near(100)) { const a = o.drct * Math.PI / 180; e += Math.sin(a); n += Math.cos(a); }
  const mean = e || n ? (Math.atan2(e, n) * 180 / Math.PI + 360) % 360 : null;
  return { meso: parseInt(c.meso) || 0, tvs: c.tvs && c.tvs !== "NONE" ? 1 : 0, top: Math.round(+c.top || 0), nb: near(40).filter(o => o.max_dbz >= 45).length, dev: mean == null ? null : Math.round(((c.drct - mean + 540) % 360) - 180) };
}

export async function updateTimers({ RankCore, getJSON, fetchBytes, inflate, towns, now = Date.now() }) {
  const db = existsSync(FILE) ? JSON.parse(readFileSync(FILE, "utf8")) : { started: new Date(now).toISOString(), open: [], done: [] };
  const cells = (await getJSON("https://mesonet.agron.iastate.edu/geojson/nexrad_attr.geojson")).features
    .map(f => ({ ...f.properties, lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0] }));
  let at = now; try { at = Date.parse((await getJSON(VALID)).meta.valid) || now; } catch { } // radar picture time
  const lut = ScanCore.paletteLUT(await fetchBytes(ScanCore.PALETTE, "bytes=0-4095"));
  const dbzAt = ScanCore.radarReader({ fetchBytes: u => fetchBytes(u), inflate, lut, z: 8, stamp: Math.floor(at / 60e3) });
  const dbzAtPrev = ScanCore.radarReader({ fetchBytes: u => fetchBytes(u), inflate, lut, z: 8, stamp: Math.floor(at / 60e3), layer: "-m10m" }); // 10 minutes earlier
  const scan = p => ScanCore.scanLine({ lat: p.lat, lon: p.lon, cells, dbzAt, now: at }).catch(() => null); scan.dbzAt = dbzAt;
  const L3_ON = (() => { try { require("seek-bzip"); return true; } catch { return false; } })(); let l3Tries = 0, nsTries = 0; // N0B files are bzip2-compressed          // watching a spot: is the storm over it?
  const predict = p => ScanCore.scanLine({ lat: p.lat, lon: p.lon, cells, dbzAt, dbzAtPrev, now: at }).catch(() => null); // a new prediction, the way the app makes it
  let checked = 0, made = 0;
  // Each day's grade is added up here as its timers close (scripts/truth.mjs addTally), so trimming the list below can't erase it.
  db.days ||= {}; const T0 = truth(db.done);
  // Storm-path study (scripts/learn.mjs fitEdge): one small row per graded timer that saved its path, kept 30 days in its own file
  // (data/timer-study.json), because the list above keeps only the newest 400 and learning needs several storm days.
  // Row: [made, middle lane had the core (1/0), arrived (1/0), landed within 10 min (1/0), stated chance before the path scaling,
  //       how many of the 5 lanes had the core (since Dec 19, 2026; a single-lane front looked likeliest to slide past)].
  const STUDY = "data/timer-study.json", study = (() => { try { return JSON.parse(readFileSync(STUDY, "utf8")); } catch { return { v: 1, rows: [] }; } })(); let studyN = 0;
  const toStudy = p => { if (!p.path || p.gapArrive || !(p.actArrive || p.status === "noshow")) return; const a = T0.at(p);
    study.rows.push([p.made, p.path.ctr ? 1 : 0, p.actArrive ? 1 : 0, a != null && Math.abs(a - p.predArrive) <= 10 * MIN ? 1 : 0, p.confPre ?? p.confP ?? null, (String(p.path.lanes || "").match(/1/g) || []).length]); studyN++; };

  // 1) Watch the open predictions
  const still = [];
  for (const p of db.open) {
    const last = p.obs[p.obs.length - 1];
    if (last && at - last[0] < 60e3) { still.push(p); continue; } // same radar picture as last time
    const r = await scan(p); checked++;
    if (r && (r.error || r.slow)) { still.push(p); continue; } // radar unreadable (or storms stalled): skip this check, don't count it as clear
    const over = r && r.over ? 1 : 0, prev = last || [p.made, 0], gap = at - prev[0] > GAP;
    if (!p.actArrive && !over && Math.abs(at - p.predArrive) <= 20 * MIN) { const n = await nearestCore(scan.dbzAt, p.lat, p.lon).catch(() => undefined);
      if (n !== undefined) { p.nearSeen = 1; if (n != null && (p.near == null || n < p.near)) p.near = n; } }
    p.obs.push([at, over]); if (p.obs.length > 80) p.obs.splice(1, p.obs.length - 80);
    if (!p.actArrive && over) {
      p.actArrive = Math.round((prev[0] + at) / 2); if (gap) p.gapArrive = true;
      if (L3_ON && l3Tries < L3_PER_RUN) { l3Tries++; // the radar's scans from a little before the earlier picture to just after this one (the mosaic can run a few minutes behind)
        try { const q = await Promise.race([radarArrival(p, prev[0] - 8 * MIN, at + 3 * MIN), new Promise((_, no) => setTimeout(() => no(new Error("slow")), 15e3))]);
          if (q) { p.l3 = q.site; if (q.t) { p.l3Arrive = q.t; p.l3Gap = q.gap; } else p.l3None = q.none || "none"; } } catch (e) { p.l3Err = String(e.message).slice(0, 40); } }
      if (r.over && !r.over.open) { p.predLeave = Math.round(r.over.leave); p.rawLeave = Math.round(r.raw?.leave ?? r.over.leave); } // what "Storm passes" would have said at that moment
    } else if (p.actArrive && !p.actLeave) {
      if (!over && prev[1]) { p.pendLeave = Math.round((prev[0] + at) / 2); p.pendGap = gap; }
      else if (!over && p.pendLeave) { p.actLeave = p.pendLeave; if (p.pendGap) p.gapLeave = true; }
      else if (over) { delete p.pendLeave; delete p.pendGap; }
    }
    const status = p.actLeave ? "ok" : !p.actArrive && at > p.predArrive + 60 * MIN ? "noshow" : at - p.made > 4 * 60 * MIN ? "timeout" : null;
    if (status === "noshow") { const w = noshowWhy(p); if (w) p.why = w; }
    // Shadow (changes no grade): a storm core came within about 5 mi but the 5-minute mosaic never showed it over the spot. A small
    // storm can cross between two mosaic pictures, so the nearest radar's own scans (every 1.5 to 5 min) are read at the spot around
    // the predicted time. l3Check.t = when a core reached the spot on those scans (it did arrive); none = "never" (a real no-show),
    // "already" (a core was already there at the first scan read) or "few" (too few scans). Summed as summary.noshowL3.
    if (status === "noshow" && p.why === "close" && L3_ON && nsTries < NS_PER_RUN) { nsTries++;
      try { const q = await Promise.race([radarArrival(p, p.predArrive - 15 * MIN, p.predArrive + 30 * MIN, 24, 4), new Promise((_, no) => setTimeout(() => no(new Error("slow")), 15e3))]);
        if (q) p.l3Check = q.t ? { site: q.site, t: q.t } : { site: q.site, none: q.none || "few" }; } catch (e) { p.l3Check = { err: String(e.message).slice(0, 40) }; } }
    if (status) { p.status = status; p.closed = at; delete p.obs; delete p.pendLeave; delete p.pendGap; db.done.push(p); addTally(db.days[timerDay(p.made)] ||= emptyTally(), p, T0); toStudy(p); }
    else still.push(p);
  }
  db.open = still;

  // 2) New predictions just ahead of strong, moving storms
  const fresh = c => now - Date.parse(c.valid) < 20 * MIN;
  const conus = c => c.lat > 24.5 && c.lat < 49.5 && c.lon > -125 && c.lon < -66.5; // the radar mosaic covers the lower 48
  db.open = db.open.filter(conus);
  const cand = cells.filter(c => conus(c) && c.max_dbz >= 50 && c.sknt >= 15 && fresh(c)).sort((a, b) => b.max_dbz - a.max_dbz);
  for (const c of cand) {
    if (db.open.length >= MAX_OPEN || made >= NEW_PER_RUN) break;
    const dir = ((c.drct + 180) % 360) * Math.PI / 180, d = c.sknt * 1.852 / 3; // about 20 minutes ahead of the cell
    const lat = c.lat + d * Math.cos(dir) / 111.2, lon = c.lon + d * Math.sin(dir) / (111.2 * Math.cos(c.lat * Math.PI / 180));
    if (db.open.some(p => km([p.lat, p.lon], [lat, lon]) < 25)) continue;
    // Skip open water (Gulf, Atlantic, big lakes): no town within ~25 km means nobody is waiting on a storm there.
    if (towns?.towns && !towns.towns.some(t => { const dy = t[3] - lat, dx = (t[4] - lon) * Math.cos(lat * Math.PI / 180); return dy * dy + dx * dx < 0.05; })) continue;
    const r = await predict({ lat, lon }); checked++;
    if (!r || r.slow || r.error || r.over || !r.next || !r.next.solid) continue; // grade what people are actually told: solid storms only
    const lead = (r.next.arrive - at) / MIN; if (lead < 8 || lead > 60) continue;
    const place = RankCore.describePlace(towns, lat, lon).place, cf = ScanCore.confidence(r, at), win = ScanCore.roundWindow(cf?.window, at); // the window the app would show, if any
    db.open.push({ id: `${c.nexrad}${c.storm_id}-${Math.round(at / MIN)}`, lat: +lat.toFixed(3), lon: +lon.toFixed(3), place, made: at,
      predArrive: Math.round(r.next.arrive), rawArrive: Math.round(r.raw?.arrive ?? r.next.arrive), ...(r.next.track ? { trackArrive: Math.round(r.next.track) } : {}), predDur: Math.round(r.next.dur), m: r.method || 1, obsKmh: r.next.obsKmh ?? null, stalled: !!r.next.stalled, fresh: !!r.next.fresh, maxDbz: r.next.maxDbz, conf: cf?.level || null, confP: cf?.p ?? null, ...(cf?.pre != null && cf.pre !== cf.p ? { confPre: cf.pre } : {}), confRaw: cf?.raw ?? null, ...(win ? { win } : {}), mph: Math.round(r.kmh * 0.621), ty: stormType(c, cells), ...(r.next.path ? { path: r.next.path } : {}), obs: [[at, 0]] });
    made++;
  }

  // 3) Scores for the last 30 days
  db.done = db.done.filter(p => now - p.closed < DAYS * 24 * 60 * MIN).slice(-400);
  if (studyN || !existsSync(STUDY)) { study.rows = study.rows.filter(r => now - r[0] < (DAYS + 1) * 24 * 60 * MIN).slice(-6000); writeFileSync(STUDY, JSON.stringify(study)); }
  for (const k of Object.keys(db.days)) if (Date.parse(k + "T12:00:00Z") < now - (DAYS + 1) * 24 * 60 * MIN) delete db.days[k];
  const T = truth(db.done); // real arrival: the radar's own scans, or the mosaic time less its usual delay
  const arr = db.done.filter(p => p.actArrive && !p.gapArrive).map(p => (T.at(p) - p.predArrive) / MIN), arrMosaic = db.done.filter(p => p.actArrive && !p.gapArrive).map(p => (p.actArrive - p.predArrive) / MIN);
  const pas = db.done.filter(p => p.actLeave && p.predLeave && !p.gapLeave).map(p => (p.actLeave - p.predLeave) / MIN);
  const graded = db.done.filter(p => p.status !== "timeout" || p.actArrive);
  // Confidence check: for each confidence level, how often the arrival time really landed within 10 minutes (a no-show counts as a miss).
  const byConf = {}; for (const lv of ["high", "medium", "low"]) { const g = graded.filter(p => p.conf === lv && !p.gapArrive && (p.actArrive || p.status === "noshow"));
    byConf[lv] = { n: g.length, within10: g.filter(p => p.actArrive && Math.abs(T.at(p) - p.predArrive) <= 10 * MIN).length, said: g.length ? +(g.reduce((s, p) => s + (p.confP || 0), 0) / g.length).toFixed(2) : null }; }
  // Why storms never arrived (timers made since this was recorded), and the shadow radar-scan arrival times: how far the mosaic
  // midpoint sits from the radar's own time (positive = the mosaic says later), and how the timers would grade against it.
  const ns = graded.filter(p => p.status === "noshow"), why = { close: 0, passed: 0, faded: 0, unknown: 0 }; for (const p of ns) why[p.why || "unknown"]++;
  const l3 = db.done.filter(p => p.l3Arrive && p.actArrive && !p.gapArrive), off = l3.map(p => (p.actArrive - p.l3Arrive) / MIN).sort((a, b) => a - b);
  const l3sum = { tried: db.done.filter(p => p.l3 || p.l3Err).length, n: l3.length, offset: off.length ? +off[Math.floor(off.length / 2)].toFixed(1) : null,
    gapSec: l3.length ? Math.round(l3.map(p => p.l3Gap).sort((a, b) => a - b)[Math.floor(l3.length / 2)]) : null, arrive: stats(l3.map(p => (p.l3Arrive - p.predArrive) / MIN)), sameMosaic: stats(l3.map(p => (p.actArrive - p.predArrive) / MIN)) };
  // windowed calls: how often the storm arrived inside the window that was shown
  const wd = db.done.filter(p => p.win && p.actArrive && !p.gapArrive), inWin = wd.filter(p => T.at(p) >= p.win[0] && T.at(p) <= p.win[1]).length;
  // Shadow study (changes nothing people see): do storms that only reach the side of the strip slide past more often than storms
  // headed straight at the spot? path.ctr = the strip's middle lane had the storm core (scan-core.js scanLine, next.path).
  const pg = graded.filter(p => p.path && !p.gapArrive && (p.actArrive || p.status === "noshow")), side = f => { const g = pg.filter(f); return { n: g.length, noshow: g.filter(p => p.status === "noshow").length, in10: g.filter(p => p.actArrive && Math.abs(T.at(p) - p.predArrive) <= 10 * MIN).length }; };
  const pathSum = { center: side(p => p.path.ctr), edge: side(p => !p.path.ctr) };
  const nsc = graded.filter(p => p.l3Check && !p.l3Check.err), noshowL3 = { checked: nsc.length, reached: nsc.filter(p => p.l3Check.t || p.l3Check.none === "already").length, never: nsc.filter(p => p.l3Check.none === "never").length };
  db.summary = { path: pathSum, noshowL3, arrive: stats(arr), arriveMosaic: stats(arrMosaic), lag: T.lag, windows: { n: wd.length, inside: inWin }, pass: stats(pas), noshow: ns.length, noshowWhy: why, graded: graded.length, byConf, l3: l3sum };
  db.recent = db.done.slice(-12).reverse().map(p => ({ place: p.place, made: p.made, predArrive: p.predArrive, actArrive: p.actArrive || null,
    predLeave: p.predLeave || null, actLeave: p.actLeave || null, status: p.status, why: p.why || null, mph: p.mph, conf: p.conf || null }));
  db.updated = new Date(now).toISOString(); db.radarAt = new Date(at).toISOString();
  writeFileSync(FILE, JSON.stringify(db));
  return { open: db.open.length, made, checked, graded: db.summary.graded };
}
