// Backup radar source for the couplet scanner: NOAA's own Level III files instead of Iowa State's (IEM) pictures.
//
// The couplet detector (RankCore.scanCouplets) reads IEM's storm-relative velocity tiles (N0S, Web Mercator zoom 8) and turns
// each pixel's color into a speed (RankCore.velFromRGBA). IEM draws those tiles from the radar's N0S product, so when IEM is
// down, this reads the same N0S product straight from NOAA's public Level III bucket (Unidata, on AWS) and builds the same
// tiles, with the same speeds per pixel. The detector, its chances and the tracking stay exactly the same.
//
// Also here: NWS warnings shaped like IEM's storm-based warnings (sbw.geojson), the radar site list the app ships with
// (data/nexrad.json), and a check that compares the two sources whenever both work, so any drift shows up in the logs.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
const require = createRequire(import.meta.url);
const L3Core = require("../l3-core.js");

const BUCKET = "https://unidata-nexrad-level3.s3.amazonaws.com";
const UA = { "User-Agent": "Stormline (github.com/koreyamos-tech/Stormmap)" };

// N0S levels (knots) -> the speed the detector gets from IEM's color for that level. IEM colors N0S with the standard NWS
// storm-relative velocity colors; the detector knows 13 of them, each read as the middle of a 10-kt bin (VCOL in rank-core.js).
// The -10 and +10 levels use two colors the detector doesn't know, so they read as no data there too. Range folded = 999.
// The mapping goes by level NUMBER (1-14), as IEM's coloring does, not by the level's speed: radars in clear-air or winter modes
// send a different speed table, and matching by speed left most of their data blank (cross-check on KCBW and KBOX, Dec 7 2026:
// only 42-53 percent of pixels agreed with IEM, against 85 percent on storm-mode radars). For the standard table the two are identical.
const LEVEL_TO_DET = [NaN, -55, -45, -35, -25, -15, NaN, -5, 5, NaN, 15, 25, 35, 45, 55];
export function detLevels(prod) {
  const T = new Float32Array(256).fill(NaN);
  for (let l = 1; l < 15; l++) T[l] = prod.levels[l] === -9999 ? 999 : LEVEL_TO_DET[l];
  if (prod.levels[15] === -9999) T[15] = 999;
  return T;
}

const keyTime = k => { const m = k.match(/_(\d{4})_(\d\d)_(\d\d)_(\d\d)_(\d\d)_(\d\d)$/); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : 0; };
async function listKeys(site, prod, now) {
  const pre = t => { const d = new Date(t), z = n => String(n).padStart(2, "0"); return `${site}_${prod}_${d.getUTCFullYear()}_${z(d.getUTCMonth() + 1)}_${z(d.getUTCDate())}_${z(d.getUTCHours())}`; };
  const keys = new Set();
  for (const t of [now - 3600e3, now]) {
    const r = await fetch(`${BUCKET}/?list-type=2&prefix=${pre(t)}`, { headers: UA, signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error(`Level III list returned ${r.status}`);
    for (const m of (await r.text()).matchAll(/<Key>([^<]+)<\/Key>/g)) keys.add(m[1]);
  }
  return [...keys].sort().map(key => ({ key, t: keyTime(key) })).filter(x => x.t);
}
// Every file of one product for one radar between two times (studies), and one file by key, parsed.
export async function listL3(site, prod, from, to) {
  const out = new Map();
  for (let t = from - (from % 3600e3); t <= to; t += 3600e3) for (const f of await listKeys(site, prod, t + 3599e3)) if (f.t >= from && f.t <= to) out.set(f.key, f);
  return [...out.values()].sort((a, b) => a.t - b.t);
}
export async function getL3(key) {
  const r = await fetch(`${BUCKET}/${key}`, { headers: UA, signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`Level III file returned ${r.status}`);
  return L3Core.parse(new Uint8Array(await r.arrayBuffer()));
}
// The newest N0S file within maxAgeMin (default 25, like the IEM path), or the one closest to `at` (within 2 min) for checks.
export async function latestN0S(site, now = Date.now(), { maxAgeMin = 25, at = null } = {}) {
  const files = await listKeys(site, "N0S", now); if (!files.length) return null;
  const f = at != null ? files.reduce((a, b) => Math.abs(b.t - at) < Math.abs(a.t - at) ? b : a) : files[files.length - 1];
  if (at != null ? Math.abs(f.t - at) > 120e3 : now - f.t > maxAgeMin * 60e3) return null;
  const r = await fetch(`${BUCKET}/${f.key}`, { headers: UA, signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`Level III file returned ${r.status}`);
  const prod = L3Core.parse(new Uint8Array(await r.arrayBuffer())); if (prod.code !== 56) throw new Error("not an N0S file");
  return { key: f.key, keyT: f.t, t: prod.time || f.t, prod };
}

// The detector's getTile(url): IEM tile URLs (".../{z}/{x}/{y}.png") are answered from the N0S product instead. Each pixel takes
// the gate under its center (no smoothing, like IEM's pictures), as speeds the detector reads from IEM's colors.
export function tileSource(prod, rangeKm = 230) { const T = detLevels(prod); return gridTiles(prod, lev => T[lev], rangeKm); }
// Super-res base velocity (N0G, m/s, 250 m gates) made storm-relative with a storm motion ([km/h east, km/h north], toward), in
// knots. binned: read as the detector reads IEM's colors (10-kt bins, capped at 55); otherwise the real speed. For studies.
export function srmTileSource(prod, motion, { binned = true, rangeKm = 230 } = {}) {
  const [me, mn] = (motion || [0, 0]).map(x => x / 3.6), D = Math.PI / 180;
  return gridTiles(prod, (lev, az) => { const v = prod.levels[lev]; if (Number.isNaN(v)) return NaN; if (v === -9999) return 999;
    const kt = (v - (me * Math.sin(az * D) + mn * Math.cos(az * D))) * 1.94384;
    return binned ? Math.sign(kt || 1) * Math.min(55, Math.floor(Math.abs(kt) / 10) * 10 + 5) : kt; }, rangeKm);
}
function gridTiles(prod, valueOf, rangeKm = 230) {
  const D = Math.PI / 180, lat0 = prod.lat, lon0 = prod.lon, g = prod.gateKm, f0 = prod.firstKm;
  const byAz = new Array(3600);
  for (const r of prod.radials) { const s0 = Math.round(r.az * 10), n = Math.max(1, Math.round(r.daz * 10)); for (let k = 0; k < n; k++) byAz[(s0 + k) % 3600] = r; }
  for (let k = 0, last = null; k < 7200; k++) { const q = k % 3600; if (byAz[q]) last = byAz[q]; else if (last) byAz[q] = last; } // close rounding gaps
  return async url => {
    const m = /\/(\d+)\/(\d+)\/(\d+)\.png/.exec(url); if (!m) return null;
    const z = +m[1], tx = +m[2], ty = +m[3], N = 256 * 2 ** z, out = new Float32Array(256 * 256).fill(NaN);
    for (let j = 0; j < 256; j++) {
      const y = ty * 256 + j + 0.5, lat = 180 / Math.PI * Math.atan(Math.sinh(Math.PI - 2 * Math.PI * y / N)), ky = (lat - lat0) * 110.574;
      if (Math.abs(ky) > rangeKm) continue;
      const kx = 111.32 * Math.cos((lat + lat0) / 2 * D);
      for (let i = 0; i < 256; i++) {
        const lon = (tx * 256 + i + 0.5) / N * 360 - 180, x = (lon - lon0) * kx, rk = Math.sqrt(x * x + ky * ky); if (rk > rangeKm) continue;
        let az = Math.atan2(x, ky) / D; if (az < 0) az += 360;
        const r = byAz[Math.round(az * 10) % 3600]; if (!r) continue;
        const b = Math.floor((rk - f0) / g); if (b < 0 || b >= r.data.length) continue;
        out[j * 256 + i] = valueOf(r.data[b], az);
      }
    }
    return out;
  };
}

// Storm motion as the scanner stores it (km/h toward east, north), from the radar's average storm motion in the N0S header.
export function motionOf(prod) {
  const sm = prod?.stormMotion; if (!sm || !(sm.kt > 0)) return null;
  const d = ((sm.dir + 180) % 360) * Math.PI / 180, s = sm.kt * 1.852;
  return [+(s * Math.sin(d)).toFixed(1), +(s * Math.cos(d)).toFixed(1)];
}

// Radar sites the app ships with (from Py-ART), for when IEM's network list can't be reached.
export function bundledSites(file = new URL("../data/nexrad.json", import.meta.url)) {
  return new Map(JSON.parse(readFileSync(file, "utf8")).sites.map(([id, lat, lon]) => [id, { id, lat, lon }]));
}

// Active tornado and severe thunderstorm warnings from the NWS, with the fields the scanner reads from IEM's sbw.geojson.
export async function nwsWarnings(getJSON) {
  const gj = await getJSON("https://api.weather.gov/alerts/active?event=Tornado%20Warning,Severe%20Thunderstorm%20Warning");
  return { type: "FeatureCollection", features: (gj.features || []).filter(f => f.geometry).map(f => { const a = f.properties || {}, prm = a.parameters || {};
    const to = a.event === "Tornado Warning", m = /\.([A-Z]{4})\.(TO|SV)\.W\.(\d{4})\./.exec(String((prm.VTEC || [])[0] || ""));
    return { type: "Feature", geometry: f.geometry, properties: { phenomena: to ? "TO" : "SV", significance: "W", wfo: m ? m[1].slice(1) : null, eventid: m ? +m[3] : null,
      tornadotag: String((prm.tornadoDetection || [])[0] || "") || null, expire: a.expires, polygon_end: a.ends || a.expires } }; }) };
}

// Compare the two sources on one radar scan: per pixel (IEM tile vs N0S-built tile) and per rotation find. Logged and kept.
export async function compareSources({ site, ts, iemGetTile, l3GetTile, RankCore, scanArgs = {} }) {
  const urls = []; const capture = async url => { urls.push(url); return null; };
  await RankCore.scanCouplets({ site, ts, getTile: capture }); // only to learn which tiles the detector asks for
  let both = 0, same = 0, near = 0, iemOnly = 0, l3Only = 0;
  for (const url of urls) {
    const [a, b] = await Promise.all([iemGetTile(url), l3GetTile(url)]); if (!a || !b) continue;
    for (let k = 0; k < a.length; k++) { const x = a[k], y = b[k], hx = !Number.isNaN(x), hy = !Number.isNaN(y);
      if (hx && hy) { both++; if (x === y) same++; if (Math.abs(x - y) <= 10 || x === y) near++; } else if (hx) iemOnly++; else if (hy) l3Only++; }
  }
  const finds = async getTile => (await RankCore.scanCouplets({ site, ts, getTile, ...scanArgs })).filter(f => f.kind === "cyclonic" && (f.raw ?? f.p) >= 0.03);
  const [fi, fl] = [await finds(iemGetTile), await finds(l3GetTile)];
  const matched = fi.filter(a => fl.some(b => Math.hypot(a.x - b.x, a.y - b.y) <= 5)).length;
  return { site: site.id, ts, pixels: both, same: both ? +(same / both).toFixed(3) : null, within10: both ? +(near / both).toFixed(3) : null, iemOnly, l3Only,
    finds: { iem: fi.length, l3: fl.length, matched, vrot: { iem: fi.map(f => Math.round(f.vrot)), l3: fl.map(f => Math.round(f.vrot)) } } };
}

// Shadow detector "D" (being graded, not shown): the radar's super-res base velocity (N0G, 250 m x 0.5 deg) made storm-relative
// with the radar's own storm motion (from its N0S file), read at real speeds with the one-gate rule. In the Dec 4-6, 2026 study
// (scripts/study-couplets.mjs) it separated tornadic from non-tornadic couplets better than the live detector; the shadow log
// checks that on every storm day before anything switches. Returns null when the radar's N0G or N0S file isn't there.
// keyT: the N0S file's own key time when the caller read it from the bucket (files of one scan share a key time to the minute);
// otherwise the scan time, with a wider tolerance since IEM's times are rounded.
export async function scanD({ site, ts, n0s = null, keyT = null, RankCore, scanArgs = {} }) {
  const t = keyT ?? Date.parse(ts), tol = keyT != null ? 90e3 : 150e3, nearest = list => list.sort((a, b) => Math.abs(a.t - t) - Math.abs(b.t - t))[0];
  const gk = nearest(await listL3(site.id, "N0G", t - tol - 30e3, t + tol + 30e3)); if (!gk || Math.abs(gk.t - t) > tol) return null;
  let s = n0s; if (!s) { const sk = nearest(await listL3(site.id, "N0S", t - tol - 30e3, t + tol + 30e3)); if (!sk || Math.abs(sk.t - t) > tol) return null; s = await getL3(sk.key); }
  const g = await getL3(gk.key), mv = motionOf(s);
  const finds = await RankCore.scanCouplets({ site, ts, getTile: srmTileSource(g, mv, { binned: false }), gateRule: { gateKm: g.gateKm, beamDeg: 0.5 }, embedded: true, ...scanArgs });
  return { finds, mv };
}
