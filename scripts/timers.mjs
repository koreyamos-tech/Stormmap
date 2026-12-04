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
const ScanCore = require("../scan-core.js");

const FILE = "data/timers.json", DAYS = 30, MAX_OPEN = 24, NEW_PER_RUN = 6, GAP = 12 * 60e3, MIN = 60e3;
const VALID = "https://mesonet.agron.iastate.edu/data/gis/images/4326/USCOMP/n0q_0.json";

const km = (a, b) => { const k = Math.cos(a[0] * Math.PI / 180); return Math.hypot((b[1] - a[1]) * 111.2 * k, (b[0] - a[0]) * 111.2); };
const stats = errs => {
  if (!errs.length) return { n: 0 };
  const abs = errs.map(Math.abs).sort((a, b) => a - b);
  return { n: errs.length, within5: errs.filter(e => Math.abs(e) <= 5).length, within10: errs.filter(e => Math.abs(e) <= 10).length,
    medianMiss: +abs[Math.floor(abs.length / 2)].toFixed(1), bias: +(errs.reduce((s, e) => s + e, 0) / errs.length).toFixed(1) };
};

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
  const scan = p => ScanCore.scanLine({ lat: p.lat, lon: p.lon, cells, dbzAt, now: at }).catch(() => null);          // watching a spot: is the storm over it?
  const predict = p => ScanCore.scanLine({ lat: p.lat, lon: p.lon, cells, dbzAt, dbzAtPrev, now: at }).catch(() => null); // a new prediction, the way the app makes it
  let checked = 0, made = 0;

  // 1) Watch the open predictions
  const still = [];
  for (const p of db.open) {
    const last = p.obs[p.obs.length - 1];
    if (last && at - last[0] < 60e3) { still.push(p); continue; } // same radar picture as last time
    const r = await scan(p); checked++;
    if (r && (r.error || r.slow)) { still.push(p); continue; } // radar unreadable (or storms stalled): skip this check, don't count it as clear
    const over = r && r.over ? 1 : 0, prev = last || [p.made, 0], gap = at - prev[0] > GAP;
    p.obs.push([at, over]); if (p.obs.length > 80) p.obs.splice(1, p.obs.length - 80);
    if (!p.actArrive && over) {
      p.actArrive = Math.round((prev[0] + at) / 2); if (gap) p.gapArrive = true;
      if (r.over && !r.over.open) { p.predLeave = Math.round(r.over.leave); p.rawLeave = Math.round(r.raw?.leave ?? r.over.leave); } // what "Storm passes" would have said at that moment
    } else if (p.actArrive && !p.actLeave) {
      if (!over && prev[1]) { p.pendLeave = Math.round((prev[0] + at) / 2); p.pendGap = gap; }
      else if (!over && p.pendLeave) { p.actLeave = p.pendLeave; if (p.pendGap) p.gapLeave = true; }
      else if (over) { delete p.pendLeave; delete p.pendGap; }
    }
    const status = p.actLeave ? "ok" : !p.actArrive && at > p.predArrive + 60 * MIN ? "noshow" : at - p.made > 4 * 60 * MIN ? "timeout" : null;
    if (status) { p.status = status; p.closed = at; delete p.obs; delete p.pendLeave; delete p.pendGap; db.done.push(p); }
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
    const place = RankCore.describePlace(towns, lat, lon).place;
    db.open.push({ id: `${c.nexrad}${c.storm_id}-${Math.round(at / MIN)}`, lat: +lat.toFixed(3), lon: +lon.toFixed(3), place, made: at,
      predArrive: Math.round(r.next.arrive), rawArrive: Math.round(r.raw?.arrive ?? r.next.arrive), predDur: Math.round(r.next.dur), m: r.method || 1, obsKmh: r.next.obsKmh ?? null, stalled: !!r.next.stalled, fresh: !!r.next.fresh, maxDbz: r.next.maxDbz, conf: ScanCore.confidence(r, at)?.level || null, confP: ScanCore.confidence(r, at)?.p ?? null, confRaw: ScanCore.confidence(r, at)?.raw ?? null, mph: Math.round(r.kmh * 0.621), ty: stormType(c, cells), obs: [[at, 0]] });
    made++;
  }

  // 3) Scores for the last 30 days
  db.done = db.done.filter(p => now - p.closed < DAYS * 24 * 60 * MIN).slice(-400);
  const arr = db.done.filter(p => p.actArrive && !p.gapArrive).map(p => (p.actArrive - p.predArrive) / MIN);
  const pas = db.done.filter(p => p.actLeave && p.predLeave && !p.gapLeave).map(p => (p.actLeave - p.predLeave) / MIN);
  const graded = db.done.filter(p => p.status !== "timeout" || p.actArrive);
  // Confidence check: for each confidence level, how often the arrival time really landed within 10 minutes (a no-show counts as a miss).
  const byConf = {}; for (const lv of ["high", "medium", "low"]) { const g = graded.filter(p => p.conf === lv && !p.gapArrive && (p.actArrive || p.status === "noshow"));
    byConf[lv] = { n: g.length, within10: g.filter(p => p.actArrive && Math.abs(p.actArrive - p.predArrive) <= 10 * MIN).length, said: g.length ? +(g.reduce((s, p) => s + (p.confP || 0), 0) / g.length).toFixed(2) : null }; }
  db.summary = { arrive: stats(arr), pass: stats(pas), noshow: graded.filter(p => p.status === "noshow").length, graded: graded.length, byConf };
  db.recent = db.done.slice(-12).reverse().map(p => ({ place: p.place, made: p.made, predArrive: p.predArrive, actArrive: p.actArrive || null,
    predLeave: p.predLeave || null, actLeave: p.actLeave || null, status: p.status, mph: p.mph, conf: p.conf || null }));
  db.updated = new Date(now).toISOString(); db.radarAt = new Date(at).toISOString();
  writeFileSync(FILE, JSON.stringify(db));
  return { open: db.open.length, made, checked, graded: db.summary.graded };
}
