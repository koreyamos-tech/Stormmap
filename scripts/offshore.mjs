// Offshore lightning: storm tracking for spots beyond good radar range (deepwater Gulf, nearby Atlantic and Caribbean).
//
// Coastal radars only see well out to about 150 miles, so past that the app's radar timers go blind. The GOES-East
// satellite's lightning mapper (GLM) sees every flash over the whole Gulf. NOAA publishes one small file every 20 seconds
// to a public archive. Each pass this reads the last 15 minutes of flashes in the box below, groups them into storm
// clusters, works out each cluster's motion from where its lightning was 10 minutes ago versus now, and saves
// data/offshore.json. The app reads that file to tell an offshore spot how far the lightning is and when it arrives.
// These timers are NOT graded: there is no radar out there to check them against.
import { writeFileSync, readFileSync, unlinkSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FILE = "data/offshore.json";
const BUCKET = "https://noaa-goes19.s3.amazonaws.com/"; // GOES-East
export const BOX = { s: 17, n: 31.5, w: -98.5, e: -79 };
const WINDOW = 15 * 60e3, SHOW = 10 * 60e3, CELL = 0.1, MAX_PTS = 2500;
const UA = { "User-Agent": "TargetBoard/1.0 (github.com/koreyamos-tech/Stormmap)" };

const seen = new Map(); // file key -> { t, pts: [[lat, lon], ...] } for files already read during this run
let h5 = null;
async function reader() {
  if (h5) return h5;
  const m = (await import("h5wasm/node")).default; await m.ready; return (h5 = m);
}
// "…_s20263381400200_e…": year, day of year, hour, minute, second (+tenths)
const keyTime = k => { const m = k.match(/_s(\d{4})(\d{3})(\d{2})(\d{2})(\d{2})/); return m ? Date.UTC(+m[1], 0, +m[2], +m[3], +m[4], +m[5]) : NaN; };
const prefix = ms => { const d = new Date(ms), doy = Math.floor((Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - Date.UTC(d.getUTCFullYear(), 0, 0)) / 864e5);
  return `GLM-L2-LCFA/${d.getUTCFullYear()}/${String(doy).padStart(3, "0")}/${String(d.getUTCHours()).padStart(2, "0")}/`; };
async function list(pfx) {
  const r = await fetch(`${BUCKET}?list-type=2&prefix=${pfx}`, { headers: UA, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`lightning archive returned ${r.status}`);
  return [...(await r.text()).matchAll(/<Key>([^<]+)<\/Key>/g)].map(m => m[1]);
}
// Flash positions from one GLM file (netCDF-4, which is HDF5 underneath).
export async function readFlashes(path) {
  const H = await reader(), f = new H.File(path, "r");
  try {
    const col = name => { const d = f.get(name); if (!d) return null; let v = d.value; const a = d.attrs || {}, sc = a.scale_factor?.value, off = a.add_offset?.value;
      if (sc != null || off != null) v = Array.from(v, x => Number(x) * (Number(sc) || 1) + (Number(off) || 0)); return v; };
    const la = col("flash_lat"), lo = col("flash_lon"), out = [];
    if (!la || !lo) return out;
    for (let i = 0; i < la.length; i++) { const a = Number(la[i]), o = Number(lo[i]); if (a >= BOX.s && a <= BOX.n && o >= BOX.w && o <= BOX.e) out.push([+a.toFixed(3), +o.toFixed(3)]); }
    return out;
  } finally { f.close(); }
}

const kmE = (dLon, lat) => dLon * 111.2 * Math.cos(lat * Math.PI / 180), kmN = dLat => dLat * 111.2;
// Group flashes ([lat, lon, t]) into storms: flashes in touching 0.1° boxes belong to the same storm.
export function clusters(fl, now, prev = []) {
  const key = (a, o) => Math.floor(a / CELL) + "," + Math.floor(o / CELL), grid = new Map();
  fl.forEach((p, i) => { const k = key(p[0], p[1]); (grid.get(k) || grid.set(k, []).get(k)).push(i); });
  const tag = new Map(), groups = [];
  for (const k0 of grid.keys()) { if (tag.has(k0)) continue; const g = [], stack = [k0]; tag.set(k0, groups.length);
    while (stack.length) { const k = stack.pop(), [y, x] = k.split(",").map(Number); g.push(...grid.get(k));
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const q = (y + dy) + "," + (x + dx); if (grid.has(q) && !tag.has(q)) { tag.set(q, groups.length); stack.push(q); } } }
    groups.push(g); }
  const mean = (ix, j) => ix.reduce((s, i) => s + fl[i][j], 0) / ix.length, cells = [], owner = new Array(fl.length).fill(-1);
  for (const g of groups) {
    if (g.length < 3) continue; // a stray flash or two is usually glint or noise, not a storm
    const recent = g.filter(i => now - fl[i][2] <= 6 * 60e3), use = recent.length >= 3 ? recent : g, lat = mean(use, 0), lon = mean(use, 1);
    const dist = use.map(i => Math.hypot(kmE(fl[i][1] - lon, lat), kmN(fl[i][0] - lat))).sort((a, b) => a - b), r = Math.min(80, Math.max(5, dist[Math.floor(dist.length * 0.9)] || 5));
    // Motion: where the storm's lightning was 8+ minutes ago against where it has been in the last 5.
    const early = g.filter(i => now - fl[i][2] >= 8 * 60e3), late = g.filter(i => now - fl[i][2] <= 5 * 60e3); let mv = null;
    if (early.length >= 6 && late.length >= 6) { const h = (mean(late, 2) - mean(early, 2)) / 3600e3, la = mean(late, 0), lb = mean(early, 0);
      if (h > 0.08) { const e = kmE(mean(late, 1) - mean(early, 1), (la + lb) / 2) / h, n = kmN(la - lb) / h; if (Math.hypot(e, n) <= 90) mv = [e, n]; } }
    // Steady it with the last pass's answer for the same storm (lightning centers jump around more than rain cores do).
    // Each pass only nudges the running answer: 40% new, 60% what earlier passes found.
    const old = prev.filter(c => c.mv && !c.est).map(c => [c, Math.hypot(kmE(c.lon - lon, lat), kmN(c.lat - lat))]).filter(x => x[1] < 25).sort((a, b) => a[1] - b[1])[0]?.[0];
    if (old) mv = mv ? [0.4 * mv[0] + 0.6 * old.mv[0], 0.4 * mv[1] + 0.6 * old.mv[1]] : old.mv;
    const id = cells.length; g.forEach(i => { owner[i] = id; });
    cells.push({ lat: +lat.toFixed(3), lon: +lon.toFixed(3), n: g.length, rate: +(recent.length / 6).toFixed(1), r: Math.round(r), mv: mv ? mv.map(v => +v.toFixed(1)) : null, last: new Date(Math.max(...g.map(i => fl[i][2]))).toISOString() });
  }
  // Storms in the same part of the Gulf ride the same winds. A storm whose own track disagrees wildly with its neighbors
  // (or that is too new or too sparse to track) takes the neighbors' typical motion instead, marked est so the app can say so.
  const own = cells.map(c => c.mv), med = a => { const b = [...a].sort((x, y) => x - y); return b[Math.floor(b.length / 2)]; };
  cells.forEach((c, i) => { const nb = cells.map((d, j) => j !== i && own[j] && Math.hypot(kmE(d.lon - c.lon, c.lat), kmN(d.lat - c.lat)) < 400 ? own[j] : null).filter(Boolean);
    if (nb.length < 2) return; const m = [med(nb.map(v => v[0])), med(nb.map(v => v[1]))];
    if (!own[i] || Math.hypot(own[i][0] - m[0], own[i][1] - m[1]) > 35) { c.mv = m.map(v => +v.toFixed(1)); c.est = true; } });
  return { cells, owner };
}

export async function updateOffshore({ fetchBytes, now = Date.now() }) {
  const keys = [...new Set([...(await list(prefix(now - 3600e3)).catch(() => [])), ...(await list(prefix(now)))])]
    .map(k => [k, keyTime(k)]).filter(x => x[1] > now - WINDOW - 20e3).sort((a, b) => a[1] - b[1]);
  for (const k of [...seen.keys()]) if (!(seen.get(k).t > now - WINDOW - 60e3)) seen.delete(k);
  const todo = keys.filter(([k]) => !seen.has(k)); let failed = 0;
  for (let i = 0; i < todo.length; i += 8) await Promise.all(todo.slice(i, i + 8).map(async ([k, t], j) => {
    const tmp = join(tmpdir(), `glm-${process.pid}-${i + j}.nc`);
    try { writeFileSync(tmp, await fetchBytes(BUCKET + k)); seen.set(k, { t, pts: await readFlashes(tmp) }); }
    catch (e) { failed++; if (failed === 1) console.log(`[offshore] ${k.split("/").pop()}: ${e.message}`); }
    finally { try { unlinkSync(tmp); } catch { } } }));
  if (!seen.size) throw new Error(keys.length ? "couldn't read any lightning files" : "no recent lightning files in the archive");
  const valid = Math.max(...[...seen.values()].map(v => v.t)) + 20e3, fl = [];
  for (const { t, pts } of seen.values()) if (t > valid - WINDOW) for (const p of pts) fl.push([p[0], p[1], t + 10e3]);
  let prev = []; try { const o = JSON.parse(readFileSync(FILE, "utf8")); if (valid - Date.parse(o.valid) < 12 * 60e3) prev = o.cells || []; } catch { }
  const { cells, owner } = clusters(fl, valid, prev);
  // Recent flashes for the map and for timing at a spot: [lat, lon, minutes old, which storm]. Newest kept if there are too many.
  const pts = fl.map((p, i) => [p, owner[i]]).filter(([p, c]) => c >= 0 && valid - p[2] <= SHOW).sort((a, b) => b[0][2] - a[0][2]).slice(0, MAX_PTS)
    .map(([p, c]) => [+p[0].toFixed(2), +p[1].toFixed(2), Math.round((valid - p[2]) / 60e3), c]);
  writeFileSync(FILE, JSON.stringify({ updated: new Date(now).toISOString(), valid: new Date(valid).toISOString(), windowMin: WINDOW / 60e3, box: BOX, files: seen.size, flashes: fl.length, cells, pts }));
  return { files: seen.size, read: todo.length - failed, failed, flashes: fl.length, storms: cells.length, moving: cells.filter(c => c.mv).length };
}
