// Study (changes nothing live): would a finer-grained couplet detector separate tornadic storms from non-tornadic ones better?
//
// The live detector reads storm-relative velocity (N0S: 1 km x 1 degree gates) as zoom-8 pictures and needs 4 pixels at a
// speed in each 3 km box. Close to the radar a single gate is only 1-2 pixels, so the tightest, strongest rotation can be thrown
// away (the Moore EF5 couplet, a -64 kt gate beside a +64 kt gate, rated 30 kt). Variants scored on the same radar scans:
//   A  today: N0S, 4-pixel rule
//   B  N0S, one-gate rule (a box needs only the pixels one gate covers at that range)
//   C  super-res base velocity (N0G, 250 m x 0.5 deg) made storm-relative with the radar's storm motion, read in the same 10-kt
//      bins as A (capped at 55 kt), with the one-gate rule
//   D  as C, but with the real speeds (no bins, no cap)
// Cases: every NWS tornado report on the graded days (scans from 16 min before to 3 min after the report, within 12 km of it),
// against a sample of couplet tracks the app logged that had no tornado within 40 miles (the scan nearest their strongest
// sighting, within 8 km of it). A good detector gives the tornado cases higher rotation than the null cases: AUC (the chance a
// random tornado case outscores a random null case; 0.5 = no skill) is reported for rotation speed and for the research chance.
//
// Run by the "Rank targets" workflow with the input study=yes. Needs seek-bzip (N0G files are bzip2-compressed).
// Writes $STORE_DIR/data/couplet-study.json and prints a summary.
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import { listL3, getL3, tileSource, srmTileSource, motionOf, bundledSites } from "./l3scan.mjs";
const require = createRequire(import.meta.url);
const RankCore = require("../rank-core.js");

const STORE = process.env.STORE_DIR || "store", MIN = 60e3;
const sc = JSON.parse(readFileSync(`${STORE}/data/scorecard.json`, "utf8")), cp = JSON.parse(readFileSync(`${STORE}/data/couplets.json`, "utf8"));
const sites = [...bundledSites().values()].filter(r => r.lat > 24 && r.lat < 50 && r.lon > -125 && r.lon < -66);
const nearestSite = (lat, lon) => sites.map(r => [r, RankCore.kmBetween([lat, lon], [r.lat, r.lon])]).sort((a, b) => a[1] - b[1])[0];
const toLL = (site, f) => [site.lat + f.y / 111.2, site.lon + f.x / (111.2 * Math.cos(site.lat * Math.PI / 180))];

// ---- cases
const tor = [];
for (const [day, d] of Object.entries(sc.days || {})) for (const r of d.torInfo || []) tor.push({ kind: "tor", day, lat: r.lat, lon: r.lon, t: r.t, where: `${r.city}, ${r.st}` });
const nullPool = (cp.tracks || []).filter(tr => tr.checked && tr.hit === false && (tr.nearTorMi == null || tr.nearTorMi > 40) && tr.path?.length)
  .sort((a, b) => a.id < b.id ? -1 : 1);
const NULL_N = +(process.env.STUDY_NULLS || 150), step = Math.max(1, Math.floor(nullPool.length / NULL_N));
const nul = nullPool.filter((_, i) => i % step === 0).slice(0, NULL_N).map(tr => { const d = tr.path.reduce((a, b) => b.p > a.p ? b : a);
  return { kind: "null", day: d.t.slice(0, 10), lat: d.lat, lon: d.lon, t: Date.parse(d.t), site: d.site, where: tr.place }; });
console.log(`[study] ${tor.length} tornado reports, ${nul.length} null cases (of ${nullPool.length})`);

// ---- scoring
const VARIANTS = ["A", "B", "C", "D"];
async function scoreScan(site, s, g, at, radiusKm) {
  const ts = new Date(s.time).toISOString(), mv = motionOf(s), out = {};
  const runs = { A: { getTile: tileSource(s) }, B: { getTile: tileSource(s), gateRule: { gateKm: 1, beamDeg: 1 } } };
  if (g) { runs.C = { getTile: srmTileSource(g, mv), gateRule: { gateKm: g.gateKm, beamDeg: 0.5 } }; runs.D = { getTile: srmTileSource(g, mv, { binned: false }), gateRule: { gateKm: g.gateKm, beamDeg: 0.5 } }; }
  for (const [v, args] of Object.entries(runs)) {
    const finds = (await RankCore.scanCouplets({ site, ts, embedded: true, ...args })).filter(f => f.kind === "cyclonic" && RankCore.kmBetween(at, toLL(site, f)) <= radiusKm);
    const best = finds.sort((a, b) => b.vrot - a.vrot)[0];
    out[v] = best ? { vrot: Math.round(best.vrot), p: +best.research.toFixed(3), dist: +best.dist.toFixed(1), r: Math.round(best.r) } : { vrot: 0, p: 0 };
  }
  return out;
}
async function scoreCase(c) {
  const sr = c.site ? [sites.find(r => r.id === c.site) || bundledSites().get(c.site), null] : nearestSite(c.lat, c.lon);
  const site = sr[0]; if (!site) return { ...c, skip: "no radar" };
  if (sr[1] != null && sr[1] > 160) return { ...c, site: site.id, skip: `nearest radar ${Math.round(sr[1])} km away` };
  const from = c.kind === "tor" ? c.t - 16 * MIN : c.t - 3 * MIN, to = c.kind === "tor" ? c.t + 3 * MIN : c.t + 3 * MIN;
  const [sList, gList] = await Promise.all([listL3(site.id, "N0S", from, to), listL3(site.id, "N0G", from - MIN, to + MIN)]);
  let scans = c.kind === "tor" ? sList.slice(-4) : sList.sort((a, b) => Math.abs(a.t - c.t) - Math.abs(b.t - c.t)).slice(0, 1);
  if (!scans.length) return { ...c, site: site.id, skip: "no N0S files" };
  const best = Object.fromEntries(VARIANTS.map(v => [v, null])); let n = 0;
  for (const f of scans) {
    let s, g = null; try { s = await getL3(f.key); } catch (e) { continue; }
    const gk = gList.filter(x => Math.abs(x.t - f.t) <= 90e3).sort((a, b) => Math.abs(a.t - f.t) - Math.abs(b.t - f.t))[0];
    if (gk) try { g = await getL3(gk.key); } catch { g = null; }
    const sv = await scoreScan({ id: site.id, lat: s.lat, lon: s.lon }, s, g, [c.lat, c.lon], c.kind === "tor" ? 12 : 8); n++;
    for (const v of VARIANTS) if (sv[v] && (!best[v] || sv[v].vrot > best[v].vrot)) best[v] = sv[v];
  }
  return n ? { ...c, site: site.id, scans: n, ...best } : { ...c, site: site.id, skip: "files unreadable" };
}

const results = [];
for (const c of [...tor, ...nul]) {
  try { const r = await scoreCase(c); results.push(r);
    console.log(`[study] ${r.kind} ${r.where} ${new Date(r.t).toISOString().slice(0, 16)} K${r.site || "?"}: ${r.skip ? "skipped (" + r.skip + ")" : VARIANTS.map(v => `${v} ${r[v] ? r[v].vrot + "kt/" + Math.round(r[v].p * 100) + "%" : "-"}`).join("  ")}`); }
  catch (e) { console.log(`[study] ${c.kind} ${c.where} failed: ${e.message}`); results.push({ ...c, skip: e.message }); }
}

// ---- summary
const auc = (pos, neg) => { if (!pos.length || !neg.length) return null; let s = 0; for (const a of pos) for (const b of neg) s += a > b ? 1 : a === b ? 0.5 : 0; return +(s / (pos.length * neg.length)).toFixed(3); };
const med = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const summary = {};
for (const v of VARIANTS) {
  const ok = results.filter(r => !r.skip && r[v]), T = ok.filter(r => r.kind === "tor"), N = ok.filter(r => r.kind === "null");
  const tv = T.map(r => r[v].vrot), nv = N.map(r => r[v].vrot), tp = T.map(r => r[v].p), np = N.map(r => r[v].p);
  summary[v] = { aucVrot: auc(tv, nv), aucChance: auc(tp, np),
    tor: { n: T.length, found: tv.filter(x => x > 0).length, medianVrot: med(tv), atLeast50: tv.filter(x => x >= 50).length, chanceOver50: tp.filter(x => x > 0.5).length },
    null: { n: N.length, found: nv.filter(x => x > 0).length, medianVrot: med(nv), atLeast50: nv.filter(x => x >= 50).length, chanceOver50: np.filter(x => x > 0.5).length } };
}
writeFileSync(`${STORE}/data/couplet-study.json`, JSON.stringify({ at: new Date().toISOString(), variants: { A: "N0S, 4-pixel rule (live)", B: "N0S, one-gate rule", C: "N0G storm-relative, 10-kt bins, one-gate rule", D: "N0G storm-relative, real speeds, one-gate rule" }, summary, results }, null, 1));
console.log("[study] summary " + JSON.stringify(summary, null, 1));
