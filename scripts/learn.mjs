// Learning: after each storm event, compare what the app predicted with what verifiably happened, and correct itself.
//
// Four things are learned, each only from finished, verified results, each pulled toward "no change" until there is
// enough evidence, and each capped so one odd day can't swing it:
//  1) Rankings: every grid point the morning board scanned is checked against NWS storm reports within 25 mi. A logistic
//     fit asks which ingredients (SPC risk, SPC tornado area, HRRR environment, shear, CAPE, tornado watch) the score
//     under- or over-weights. It's only switched on if it predicted HELD-OUT storm days better than the original formula.
//  2) Tornado odds: tornadoes really reported near past candidates vs. the odds the app gave them.
//  3) Couplet tornado chance: how often a tornado really followed couplets at each chance level.
//  4) Storm timers: whether storms arrive / pass sooner or later than first predicted.
// Output: data/learn.json, read by the app, this job and the alerts server.
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { truth } from "./truth.mjs";
const ScanCore = createRequire(import.meta.url)("../scan-core.js"); // the timer engine: the learned confidence uses its feature list so the two can never drift apart

const read = f => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const sig = z => 1 / (1 + Math.exp(-z));
// Make a list of bins non-decreasing in .cal by merging neighbours that are out of order into one weighted block (the
// standard pool-adjacent-violators method). Each bin is visited once and blocks only ever merge, so it always finishes.
// (The earlier hand-rolled version could bounce between two neighbours forever; on Dec 5, 2026 it froze the whole
// background job at 7:01 AM and held up the morning report.)
function pav(bins) {
  const st = [];
  for (const b of bins) { st.push({ cal: b.cal, wt: b.wt, items: [b] });
    while (st.length > 1 && st[st.length - 2].cal > st[st.length - 1].cal) { const y = st.pop(), x = st.pop(); st.push({ cal: (x.cal * x.wt + y.cal * y.wt) / (x.wt + y.wt), wt: x.wt + y.wt, items: [...x.items, ...y.items] }); } }
  for (const blk of st) for (const b of blk.items) { b.cal = blk.cal; if (blk.items.length > 1) b.pool = true; }
  return bins;
}
const FEATS = [["cat", "SPC risk level"], ["tp", "SPC tornado area"], ["env", "HRRR storm environment"], ["lsh", "low-level wind shear"], ["dsh", "deep wind shear"], ["cape", "instability (CAPE)"], ["watch", "tornado watch in effect"]];
const CAT = { 2: 0.5, 3: 2, 4: 4, 5: 6, 6: 8, 8: 10 };
const rowX = r => ({ cat: CAT[r[2]] || 0, tp: r[3], env: r[5], lsh: r[8], dsh: r[7], cape: Math.min(r[6], 4000), watch: r[11], score: r[12] });

// Ridge-penalised logistic regression by Newton's method. X rows start with [1, score, ...]; the first `free` columns aren't penalised.
function fit(X, y, w, lam, free = 2) {
  const n = X[0].length, th = new Array(n).fill(0);
  for (let it = 0; it < 25; it++) {
    const g = new Array(n).fill(0), Hm = Array.from({ length: n }, () => new Array(n).fill(0));
    for (let i = 0; i < X.length; i++) { const x = X[i], p = sig(x.reduce((s, v, j) => s + v * th[j], 0)), e = (y[i] - p) * w[i], h = Math.max(p * (1 - p), 1e-6) * w[i];
      for (let j = 0; j < n; j++) { g[j] += e * x[j]; for (let k = 0; k <= j; k++) Hm[j][k] += h * x[j] * x[k]; } }
    for (let j = 0; j < n; j++) { for (let k = 0; k < j; k++) Hm[k][j] = Hm[j][k]; const l = j < free ? 1e-6 : lam; g[j] -= l * th[j]; Hm[j][j] += l; }
    // solve Hm d = g
    const A = Hm.map((r, j) => [...r, g[j]]);
    for (let c = 0; c < n; c++) { let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r; [A[c], A[p]] = [A[p], A[c]];
      if (Math.abs(A[c][c]) < 1e-12) continue; for (let r = 0; r < n; r++) if (r !== c) { const m = A[r][c] / A[c][c]; for (let k = c; k <= n; k++) A[r][k] -= m * A[c][k]; } }
    let step = 0; for (let j = 0; j < n; j++) { const d = Math.abs(A[j][j]) < 1e-12 ? 0 : clamp(A[j][n] / A[j][j], -3, 3); th[j] += d; step = Math.max(step, Math.abs(d)); }
    if (step < 1e-6) break;
  }
  return th;
}
const loss = (X, y, w, th) => { let s = 0, n = 0; for (let i = 0; i < X.length; i++) { const p = clamp(sig(X[i].reduce((a, v, j) => a + v * th[j], 0)), 1e-6, 1 - 1e-6); s -= w[i] * (y[i] * Math.log(p) + (1 - y[i]) * Math.log(1 - p)); n += w[i]; } return [s, n]; };

// Only mornings ranked with the formula from past years (f 2, since Dec 23, 2026), and at least 10 of them with severe weather: replayed on 1,538
// past days, a correction learned from 9 mornings made no difference.
export function fitRank(LG) {
  const days = Object.entries(LG || {}).filter(([, d]) => d.f === 2 && d.final && d.hit && d.rows.length >= 5);
  const S = []; // {day, x, y, w}
  for (const [key, d] of days) { const w = Math.min(1, 40 / d.rows.length); d.rows.forEach((r, i) => S.push({ day: key, x: rowX(r), y: d.hit[i] === 2 ? 1 : d.hit[i] === 1 ? 0.5 : 0, w })); }
  const eventDays = days.filter(([, d]) => d.hit.some(h => h > 0)).length, pos = S.filter(s => s.y > 0).length;
  const out = { f: 2, active: false, days: days.length, eventDays, n: S.length, pos, cap: 1.5, need: { eventDays: 10, pos: 15, n: 150 } };
  if (eventDays < 10 || pos < 15 || S.length < 150) return out;
  const W = S.reduce((s, q) => s + q.w, 0);
  const stats = FEATS.map(([k, name]) => { const mean = S.reduce((s, q) => s + q.w * q.x[k], 0) / W, sd = Math.sqrt(S.reduce((s, q) => s + q.w * (q.x[k] - mean) ** 2, 0) / W); return { k, name, mean, sd }; }).filter(f => f.sd > 1e-6);
  const row = (q, full) => [1, q.x.score, ...(full ? stats.map(f => (q.x[f.k] - f.mean) / f.sd) : [])];
  const mk = (set, full) => [set.map(q => row(q, full)), set.map(q => q.y), set.map(q => q.w)];
  const LAM = 20;
  // Honest test: for each storm day, fit on all the other days and score that day. Corrections must beat the plain score.
  let cvM = 0, cvB = 0, cvN = 0;
  for (const [key] of days) { const tr = S.filter(q => q.day !== key), te = S.filter(q => q.day === key); if (!tr.some(q => q.y > 0)) continue;
    const thM = fit(...mk(tr, true), LAM), thB = fit(...mk(tr, false), LAM);
    const [a, n] = loss(...mk(te, true), thM), [b] = loss(...mk(te, false), thB); cvM += a; cvB += b; cvN += n; }
  const th = fit(...mk(S, true), LAM), skill = cvB > 0 ? 1 - cvM / cvB : 0;
  Object.assign(out, { a: +th[0].toFixed(4), b: +th[1].toFixed(4), trust: +(W / (W + 300)).toFixed(3), skill: +skill.toFixed(4),
    feats: stats.map((f, j) => ({ k: f.k, name: f.name, mean: +f.mean.toFixed(4), sd: +f.sd.toFixed(4), w: +th[j + 2].toFixed(4) })) });
  out.active = skill > 0.005 && th[1] > 0; // only when it really predicted unseen days better, and the base score still points the right way
  return out;
}
// Ingredients saved but not used by the ranking yet (learn-grid.json x, RankCore.profileExtras). For each: on days with severe weather,
// how often a spot that got it had a higher value than one that didn't (0.5 = no help, 1 = always; under 0.5 = lower is better),
// averaged over the days, beside the same number for today's score. Reported only; adding one to the score needs its own test.
const EXTRA_NAMES = { srh1: "low-level spin (0-1 km helicity)", srh3: "0-3 km helicity", shr1: "0-1 km shear", shr6: "0-6 km shear", lcl: "cloud base", lr75: "mid-level lapse rate", pwat: "moisture in the column", li: "lifted index", pbl: "mixed layer depth" };
export function fitExtras(LG, need = 10) {
  const days = Object.values(LG || {}).filter(d => d.final && d.hit && d.x && d.hit.some(h => h > 0) && d.hit.some(h => !h)), out = { days: days.length, need, feats: [] };
  const auc = (d, val) => { const a = [], b = []; d.rows.forEach((r, i) => { const v = val(r, i); if (v != null) (d.hit[i] ? a : b).push(v); }); if (!a.length || !b.length) return null;
    let s = 0; for (const x of a) for (const y of b) s += x > y ? 1 : x === y ? 0.5 : 0; return s / a.length / b.length; };
  const avg = val => { const v = days.map(d => auc(d, val)).filter(x => x != null); return v.length ? +(v.reduce((s, x) => s + x, 0) / v.length).toFixed(3) : null; };
  if (!days.length) return out;
  out.score = avg(r => r[12]); const names = [...new Set(days.flatMap(d => d.xNames || []))]; for (const k of names) out.feats.push({ k, name: EXTRA_NAMES[k] || k });
  for (const f of out.feats) { const v = days.map(d => auc(d, (r, i) => d.x[i]?.[(d.xNames || []).indexOf(f.k)])).filter(x => x != null); f.auc = v.length ? +(v.reduce((s, x) => s + x, 0) / v.length).toFixed(3) : null; }
  return out;
}
export function fitTor(sc) {
  const picks = Object.values(sc?.days || {}).filter(d => d.final && d.d1?.feat).flatMap(d => d.d1.feat).filter(p => p.f === 2 && p.hit && p.tor != null); // picks made with the formula from past years
  const E = picks.reduce((s, p) => s + p.tor / (p.mul || 1) / 100, 0), Hh = picks.filter(p => p.hit.tor > 0).length;
  const mul = clamp((Hh + 3) / (E + 3), 0.6, 1.6);
  return { f: 2, n: picks.length, expected: +E.toFixed(2), hits: Hh, mul: +mul.toFixed(3), active: picks.length >= 30 && Math.abs(mul - 1) >= 0.05, need: 30 };
}
// Target timing: how far the morning board's peak hour was from when the nearest tornado (or, on a day with none, the
// nearest severe report) really happened, for picks that had one within 50 mi. Learned as one shift in hours, pulled toward
// zero until there is evidence, rounded to whole hours, capped at 3, and switched on only if it would have put the peak closer on storm days
// held back one at a time. Measured from the raw model hour (time0), so the shift never feeds on itself.
export function fitTiming(sc, wasActive = false) {
  const med = a => { const x = [...a].sort((p, q) => p - q), n = x.length; return n ? (n % 2 ? x[(n - 1) / 2] : (x[n / 2 - 1] + x[n / 2]) / 2) : 0; };
  const byDay = Object.entries(sc?.days || {}).filter(([, d]) => d.verifiedAt && d.d1?.top?.length && d.reports?.severe).map(([key, d]) => {
    const anyTor = (d.reports?.tornado || 0) > 0;
    return { key, off: d.d1.top.map(p => { const h = p.hit; if (!h) return null; const mi = anyTor ? h.nearTorMi : h.nearSevMi, t = anyTor ? h.nearTorT : h.nearSevT, t0 = Date.parse(p.time0 || p.time);
      if (mi == null || mi > 50 || !t || !isFinite(t0)) return null; return clamp((t - t0) / 3600e3, -8, 8); }).filter(x => x != null) }; }).filter(d => d.off.length);
  const shiftOf = days => { const all = days.flatMap(d => d.off), n = all.length; return Math.round(clamp(med(all) * n / (n + 8), -3, 3)) || 0; }; // whole hours, like the model's own
  const all = byDay.flatMap(d => d.off), shift = shiftOf(byDay);
  let errNo = 0, errSh = 0;
  for (const d of byDay) { const s = shiftOf(byDay.filter(x => x !== d)); for (const o of d.off) { errNo += Math.abs(o); errSh += Math.abs(o - s); } }
  const need = { days: 4, n: 10 }, enough = byDay.length >= need.days && all.length >= need.n;
  const gain = errNo ? (errNo - errSh) / errNo : 0; // share of the hours-off removed on held-back days
  return { n: all.length, days: byDay.length, need, shift, gain: +gain.toFixed(3), mae: all.length ? +(errNo / all.length).toFixed(2) : null,
    active: enough && shift !== 0 && gain > (wasActive ? 0 : 0.05) };
}
// Chaser-crowd hint: among verified rotation tracks where a large group of spotters and chasers was closing in (sn[0] >= min),
// did tornadoes follow more or less often than the radar-only chance said? Learned as one odds factor, pulled toward 1 until there
// is evidence, capped, and switched on only if it would have scored better (log loss) on storm days held back one at a time.
// Uses p0Max (the chance before any crowd hint), so the hint never feeds on itself. It never touches the target board.
export function fitCrowd(cp, wasActive = false, min = 5) {
  const tr = (cp?.tracks || []).filter(t => t.final && typeof t.hit === "boolean" && t.sn), P = t => clamp(t.p0Max ?? t.pmax, 0.01, 0.95);
  const isC = t => t.sn[0] >= min, crowd = tr.filter(isC);
  const mulOf = g => { const H = g.filter(t => t.hit).length, E = g.reduce((s, t) => s + P(t), 0); return clamp((H + 2) / (E + 2), 0.6, 3); };
  const ll = (p, y) => -(y ? Math.log(p) : Math.log(1 - p));
  const days = [...new Set(crowd.map(t => t.first.slice(0, 10)))];
  let base = 0, adj = 0;
  for (const d of days) { const m = mulOf(crowd.filter(t => t.first.slice(0, 10) !== d));
    for (const t of crowd.filter(t => t.first.slice(0, 10) === d)) { const p = P(t), o = p / (1 - p) * m, q = clamp(o / (1 + o), 0.01, 0.95); base += ll(p, t.hit); adj += ll(q, t.hit); } }
  const mul = mulOf(crowd), gain = base ? (base - adj) / base : 0, need = { tracks: 20, days: 4 };
  return { n: tr.length, crowd: crowd.length, days: days.length, hits: crowd.filter(t => t.hit).length, expected: +crowd.reduce((s, t) => s + P(t), 0).toFixed(2), min, need,
    mul: +mul.toFixed(3), gain: +gain.toFixed(3), active: crowd.length >= need.tracks && days.length >= need.days && Math.abs(mul - 1) >= 0.1 && gain > (wasActive ? 0 : 0.02) };
}
// Chaser-crowd hint for targets: among verified live-board samples (a target with a strong storm within 50 mi), did a tornado
// follow within 50 mi in the next 3 hours more often when 5+ chasers were closing in on a nearby storm? Learned as a bonus on the
// 0-10 chase score, at most 1 point either way, sized by how much more (or less) often, pulled toward 0 until there is evidence,
// and switched on only if the crowd split predicts better (Brier score) on storm days held back one at a time.
export function fitCrowdTargets(sc, wasActive = false, min = 5) {
  const S = Object.entries(sc?.days || {}).filter(([, d]) => d.final).flatMap(([k, d]) => (d.crowdT || []).filter(x => typeof x.hit === "boolean").map(x => ({ ...x, day: k })));
  const rate = g => (g.filter(x => x.hit).length + 1) / (g.length + 2), isC = x => x.n >= min;
  const days = [...new Set(S.map(x => x.day))];
  let base = 0, split = 0;
  for (const d of days) { const tr = S.filter(x => x.day !== d), te = S.filter(x => x.day === d), all = rate(tr), rc = rate(tr.filter(isC)), rq = rate(tr.filter(x => !isC(x)));
    for (const x of te) { base += (all - +x.hit) ** 2; split += ((isC(x) ? rc : rq) - +x.hit) ** 2; } }
  const C = S.filter(isC), Q = S.filter(x => !isC(x)), lift = rate(C) / rate(Q), n = C.length;
  const bonus = +clamp(Math.log2(lift) * n / (n + 30), -1, 1).toFixed(2), gain = base ? (base - split) / base : 0, need = { crowd: 30, days: 4 };
  return { n: S.length, crowd: n, days: days.length, min, need, hitCrowd: C.filter(x => x.hit).length, hitQuiet: Q.filter(x => x.hit).length, quiet: Q.length,
    lift: +lift.toFixed(2), bonus, gain: +gain.toFixed(3), active: n >= need.crowd && days.length >= need.days && Math.abs(bonus) >= 0.1 && gain > (wasActive ? 0 : 0.02) };
}
export function fitCouplet(cp) {
  const tr = (cp?.tracks || []).filter(t => t.v === 2 && t.final && typeof t.hit === "boolean"), M = 25; // only couplets scored with the current (tempered) formula
  const EDG = [0.03, 0.08, 0.15, 0.25, 0.33, 0.5, 0.7, 1.01];
  // How far a bin may be pulled down: half at most while it has few couplets, down to a tenth once it has hundreds. Until Dec 19,
  // 2026 it was half at most, so the 3–8% bin (5 tornadoes from 2,502 couplets, 0.2%) still showed about 2.3%.
  const lowF = n => n >= 300 ? 0.1 : n >= 100 ? 0.25 : 0.5;
  const build = list => { const bins = []; for (let i = 0; i + 1 < EDG.length; i++) { const g = list.filter(t => { const r = t.rawMax ?? t.pmax; return r >= EDG[i] && r < EDG[i + 1]; }); if (!g.length) continue;
      const avg = g.reduce((s, t) => s + (t.rawMax ?? t.pmax), 0) / g.length, hits = g.filter(t => t.hit).length;
      bins.push({ lo: EDG[i], hi: Math.min(1, EDG[i + 1]), n: g.length, hits, avg, cal: clamp((hits + M * avg) / (g.length + M), avg * lowF(g.length), Math.min(0.9, avg * 1.5)), wt: g.length + M }); }
    pav(bins); // a higher raw chance must never map to a lower corrected chance: pool neighbours that disagree
    const map = [[0, 0], ...bins.map(b => [+b.avg.toFixed(3), +b.cal.toFixed(3)])];
    const last = map[map.length - 1]; if (last[0] < 0.9) map.push([0.9, +clamp(0.9 * (last[0] ? last[1] / last[0] : 1), last[1], 0.9).toFixed(3)]);
    return { bins, map }; };
  const { bins, map } = build(tr);
  // Tested on whole storm days held back from the fit (4 folds, by the day the couplet was first seen): the map only switches on if
  // its chances predict "a tornado followed" better (Brier score) than the raw chances do.
  const ip = (m, x) => { if (x <= m[0][0]) return m[0][1]; for (let i = 1; i < m.length; i++) if (x <= m[i][0]) { const [x0, y0] = m[i - 1], [x1, y1] = m[i]; return x1 > x0 ? y0 + (y1 - y0) * (x - x0) / (x1 - x0) : y1; } return m[m.length - 1][1]; };
  const dayOf = t => new Date(Date.parse(t.first) - 12 * 3600e3).toISOString().slice(0, 10), days = [...new Set(tr.filter(t => t.first).map(dayOf))].sort(), fold = Object.fromEntries(days.map((d, i) => [d, i % 4]));
  let raw = 0, cal = 0, m = 0;
  if (days.length >= 4) for (let k = 0; k < 4; k++) { const fit = build(tr.filter(t => t.first && fold[dayOf(t)] !== k)).map;
    for (const t of tr.filter(t => t.first && fold[dayOf(t)] === k)) { const r = t.rawMax ?? t.pmax, y = t.hit ? 1 : 0; raw += (r - y) ** 2; cal += (ip(fit, r) - y) ** 2; m++; } }
  const cv = m ? { raw: +(raw / m).toFixed(5), cal: +(cal / m).toFixed(5), n: m, days: days.length } : null;
  return { n: tr.length, hits: tr.filter(t => t.hit).length, need: 40, map, cv, bins: bins.map(b => ({ label: `${Math.round(b.lo * 100)}–${Math.round(b.hi * 100)}%`, n: b.n, hits: b.hits, said: +b.avg.toFixed(3), now: +b.cal.toFixed(3) })),
    active: tr.length >= 40 && bins.some(b => Math.abs(b.cal - b.avg) >= 0.02) && (!cv || cv.cal <= cv.raw) };
}
// was: the timer section of the last saved learn.json, so a correction that is already on only switches off when it stops
// winning outright, and one that is off needs a clear margin to switch on. Otherwise a result near the line would flicker.
export function fitTimer(tm, was = null) {
  const done = tm?.done || [], T = truth(done), at = T.at, med = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : 1; };
  const one = (ratios, need) => { const r = ratios.filter(x => isFinite(x) && x > 0.3 && x < 3), n = r.length, f = clamp(1 + (med(r) - 1) * n / (n + 6), 0.6, 2.2); // misses were large on the first night, so corrections may be large too
    return { n, f: +f.toFixed(3), need, active: n >= need && Math.abs(f - 1) >= 0.02 }; };
  const arrOf = m => done.filter(p => (p.m || 1) === m && p.actArrive && !p.gapArrive).map(p => { const raw = p.rawArrive ?? p.predArrive, lead = raw - p.made; return lead > 5 * 60e3 ? (at(p) - p.made) / lead : NaN; }); // against the real arrival (scripts/truth.mjs)
  const pas = done.filter(p => p.actLeave && p.actArrive && (p.rawLeave ?? p.predLeave) && !p.gapLeave).map(p => { const d = (p.rawLeave ?? p.predLeave) - p.actArrive; return d > 3 * 60e3 ? (p.actLeave - p.actArrive) / d : NaN; });
  // arrive: for predictions made from storm-tracking motion alone (the alerts server); arrive2: for predictions that measured the closing speed (the app)
  // arrive (the alerts server's correction): the alerts server times storms from radar storm-tracking motion alone, but the timers
  // graded here measure the closing speed, so arrOf(1) almost never filled (1 of 8 by Dec 19, 2026) and push alerts ran uncorrected:
  // storms came at about 0.6 of the stated time. Now it is fit on every graded timer, against the time tracking motion alone would
  // have said (trackArrive, saved since Dec 19; older timers worked back from the measured speed the way scan-core applies it).
  const trackOf = p => { if (p.trackArrive) return p.trackArrive; const raw = p.rawArrive ?? p.predArrive; if ((p.m || 1) === 1 || p.stalled || p.fresh) return raw; // stalled or fresh: scan-core left the tracked time as it was
    if (p.obsKmh == null || !p.mph) return null; const k = p.mph * 1.609, v = Math.max(0.6 * k, Math.min(2.2 * k, 0.65 * p.obsKmh + 0.35 * k)); return p.made + (raw - p.made) * v / k; };
  const arrTrack = done.filter(p => p.actArrive && !p.gapArrive).map(p => { const t = trackOf(p), lead = t - p.made; return t && lead > 5 * 60e3 ? (at(p) - p.made) / lead : NaN; });
  const out = { arrive: one(arrTrack, 8), arrive2: one(arrOf(2), 8), pass: one(pas, 6), lag: T.lag };
  out.arrive2.bySpeed = fitBySpeed(done, 0.9, !!was?.arrive2?.bySpeed?.active, at);
  out.conf = fitConf(done, !!was?.conf?.active, at);
  out.conf2 = fitConf2(done, !!was?.conf2?.active, undefined, at);
  out.window = fitWindow(done, out.conf, at);
  out.edge = fitEdge(read("data/timer-study.json")?.rows || [], !!was?.edge?.active);
  return out;
}
// Storms that slide past. Since Dec 16, 2026 every graded timer adds a row to data/timer-study.json with where across the spot's strip the storm's front was when the call was
// made (scan-core.js next.path; ctr = the middle lane, straight at the spot). If storms that only reach the edge never arrive more
// often than storms headed straight in, a timer's stated chance is scaled by how often each kind really arrived (scan-core.js
// confidence): lower for edge-only storms (a lower level, so a wider window). Never raised, since "high" has to be earned.
// Tested on whole storm days held back from the fit (4 folds): it switches on only if the scaled chances predict "landed within
// 10 minutes" better (Brier score) than the unscaled ones, with a margin so it doesn't flicker, and only once there are enough:
// 150 timers with the path saved, 40 of each kind, from at least 3 storm days.
// study: rows of data/timer-study.json, [made, ctr, arrived, landed within 10 min, stated chance before the path scaling].
export function fitEdge(study, wasOn = false) {
  const day = ms => new Date(ms - 12 * 3600e3).toISOString().slice(0, 10);
  const rows = study.filter(r => r[4] != null).map(([m, ctr, arr, y, q]) => ({ d: day(m), ctr, ns: arr ? 0 : 1, y, q }));
  const rate = (g, k) => { const x = g.filter(r => r.ctr === k); return { n: x.length, ns: x.reduce((t, r) => t + r.ns, 0) }; };
  const fitR = g => { const c = rate(g, 1), e = rate(g, 0), all = (c.ns + e.ns + 1) / (g.length + 2); // a little pull toward the overall rate when a group is small
    return { center: (c.ns + 10 * all) / (c.n + 10), edge: (e.ns + 10 * all) / (e.n + 10), all }; };
  const scale = (R, r) => Math.max(0.05, Math.min(r.q, r.q * (1 - (r.ctr ? R.center : R.edge)) / (1 - R.all))); // only ever lowered, as in scan-core
  const days = [...new Set(rows.map(r => r.d))].sort(), counts = { center: rate(rows, 1), edge: rate(rows, 0) };
  // center / edge / all: never-arrived rates that scan-core reads (numbers); counts: how many of each kind, and how many never came
  const res = { n: rows.length, need: 150, days: days.length, counts, active: false };
  if (rows.length < res.need || counts.center.n < 40 || counts.edge.n < 40 || days.length < 3) return res;
  const R = fitR(rows); Object.assign(res, { center: +R.center.toFixed(3), edge: +R.edge.toFixed(3), all: +R.all.toFixed(3) });
  let raw = 0, adj = 0, m = 0; const fold = Object.fromEntries(days.map((d, i) => [d, i % 4]));
  for (let k = 0; k < 4; k++) { const tr = rows.filter(r => fold[r.d] !== k), te = rows.filter(r => fold[r.d] === k); if (!tr.length || !te.length) continue; const Rk = fitR(tr);
    for (const r of te) { raw += (r.q - r.y) ** 2; adj += (scale(Rk, r) - r.y) ** 2; m++; } }
  res.cv = { raw: +(raw / m).toFixed(4), scaled: +(adj / m).toFixed(4), n: m };
  res.active = res.cv.scaled <= res.cv.raw - (wasOn ? 0 : 0.002) && R.edge > R.center;
  return res;
}
// Learned confidence: the measured chance that a timer lands within 10 minutes, from the three things that have separated good
// calls from bad ones: how far out the storm is, whether its core is weak, and whether it is moving fast. A small logistic
// model is fit to every graded timer (a storm that never arrived is a miss). It only switches on when, on timers held back
// from the fit (4 rotating folds), it scores better than both "every call is average" and the old rule-of-thumb confidence.
// Levels: high = 85% or better, medium = 65 to 85%, low = under 65%.
export function fitConf2(done, wasOn = false, LEVELS = [0.65, 0.85], at = p => p.actArrive) {
  const rows = done.filter(p => !p.gapArrive && p.predArrive && (p.actArrive || p.status === "noshow") && p.maxDbz != null && p.mph != null)
    .map(p => ({ made: p.made, x: ScanCore.confX(((p.rawArrive ?? p.predArrive) - p.made) / 60e3, p.maxDbz, p.mph * 1.609), y: p.actArrive && Math.abs(at(p) - p.predArrive) <= 10 * 60e3 ? 1 : 0, old: p.confRaw ?? p.confP,
      day: new Date(p.made - 12 * 3600e3).toISOString().slice(0, 10), came: !!p.actArrive, early: !!p.actArrive && at(p) < p.predArrive - 6 * 60e3 })).sort((a, b) => a.made - b.made); // early: 2+ min before a single time's countdown would end (4 min ahead of the rain)
  const sig = z => 1 / (1 + Math.exp(-z)), dot = (w, x) => w.reduce((t, v, i) => t + v * x[i], 0);
  const fit = xs => { const k = xs[0].x.length, w = new Array(k).fill(0), n = xs.length;
    for (let it = 0; it < 1500; it++) { const g = new Array(k).fill(0); for (const r of xs) { const e = sig(dot(w, r.x)) - r.y; for (let j = 0; j < k; j++) g[j] += e * r.x[j]; }
      for (let j = 0; j < k; j++) w[j] -= 0.08 * (g[j] + (j ? 0.5 * w[j] : 0)) / n; } // a little shrinkage on everything but the baseline
    return w; };
  const res = { n: rows.length, need: 100, levels: LEVELS, highOk: false, active: false }; if (rows.length < res.need) return res;
  res.w = fit(rows).map(v => +v.toFixed(3));
  let bm = 0, bc = 0, bo = 0; const lv = { high: [0, 0], medium: [0, 0], low: [0, 0] }, held = [];
  for (let k = 0; k < 4; k++) { const tr = rows.filter((_, i) => i % 4 !== k), w = fit(tr), base = tr.reduce((t, r) => t + r.y, 0) / tr.length;
    for (const r of rows.filter((_, i) => i % 4 === k)) { const q = sig(dot(w, r.x)); held.push([q, r.y, r]);
      bm += (q - r.y) ** 2; bc += (base - r.y) ** 2; bo += ((r.old ?? base) - r.y) ** 2; } }
  // "High" has to earn its name: on held-back timers, calls at or above the high line must land within 10 minutes at least 85%
  // of the time (checked on 10 or more), on at least 3 storm days, and no more than 5% of the storms that came may beat the
  // countdown by 2+ minutes: a high call is shown as one time, with no early edge to protect people. Otherwise nothing is called
  // high (a line of 1.01 can't be reached) and every call is shown as a window. On Dec 22, 2026 "high" switched on from that one
  // day's timers (the list holds the newest 400, all from that day): 92 of 99 landed within 10 minutes, but 21 beat the countdown.
  let hiCut = 1.01;
  for (const c of [0.85, 0.87, 0.89, 0.91, 0.93, 0.95].filter(c => c >= LEVELS[1])) { const g = held.filter(([q]) => q >= c), came = g.filter(([, , r]) => r.came);
    if (g.length >= 10 && g.filter(([, y]) => y).length / g.length >= 0.85 && new Set(g.map(([, , r]) => r.day)).size >= 3 && came.filter(([, , r]) => r.early).length <= 0.05 * came.length) { hiCut = c; res.highOk = true; break; } }
  res.levels = [LEVELS[0], hiCut];
  for (const [q, y] of held) { const L = q >= hiCut ? "high" : q >= LEVELS[0] ? "medium" : "low"; lv[L][0]++; lv[L][1] += y; }
  res.cv = { model: +(bm / rows.length).toFixed(4), constant: +(bc / rows.length).toFixed(4), old: +(bo / rows.length).toFixed(4) };
  res.held = Object.fromEntries(Object.entries(lv).map(([k, [n, h]]) => [k, { n, hits: h }]));
  res.active = res.cv.model <= res.cv.constant - (wasOn ? 0 : 0.005) && res.cv.model <= res.cv.old;
  return res;
}
// Arrival windows for calls that aren't high confidence. For each level, how early and how late storms really came compared
// with the countdown, as a share of the time that was left (from the earliest 10% to the latest 15% of graded timers). The app shows that span as a
// window, such as "4:15 to 4:40", in place of a single minute. Few graded timers at a level pull the window toward a default.
export function fitWindow(done, conf, at = p => p.actArrive) {
  const DEF = { medium: [0.6, 1.3], low: [0.4, 1.4] }, m = conf && conf.active ? conf.map : null;
  const cal = x => { if (!m || !m.length) return x; if (x <= m[0][0]) return m[0][1]; for (let i = 1; i < m.length; i++) if (x <= m[i][0]) { const a = m[i - 1], b = m[i]; return b[0] > a[0] ? a[1] + (b[1] - a[1]) * (x - a[0]) / (b[0] - a[0]) : b[1]; } return m[m.length - 1][1]; };
  const lvl = q => q >= 0.72 ? "high" : q >= 0.55 ? "medium" : "low", out = {};
  for (const L of ["medium", "low"]) {
    // grouped by the level the timer was given when it was made (older timers without one: from their stated chance)
    const r = done.filter(p => p.actArrive && !p.gapArrive && p.predArrive - p.made > 4 * 60e3 && (p.conf ? p.conf === L : (p.confRaw ?? p.confP) != null && lvl(cal(p.confRaw ?? p.confP)) === L))
      .map(p => (at(p) - p.made) / (p.predArrive - p.made)).sort((a, b) => a - b), n = r.length, w = n / (n + 10), q = f => r[Math.min(n - 1, Math.floor(f * n))];
    // early edge from the earliest 10% (15% until Dec 19, 2026: on held-back storm days 10% halved storms coming 2+ min before it,
    // 2.8% to 1.3%, and storms beating the countdown went 5 to 2 of 1,319, with the timer grade unchanged)
    const lo = n ? DEF[L][0] + (q(0.10) - DEF[L][0]) * w : DEF[L][0], hi = n ? DEF[L][1] + (q(0.85) - DEF[L][1]) * w : DEF[L][1];
    out[L] = { n, r: [+clamp(lo, 0.2, 0.95).toFixed(2), +clamp(hi, 1.05, 2).toFixed(2)], active: n >= 12 };
  }
  return out;
}
// Is the stated confidence honest? Each timer says how likely it is to land within 10 minutes. This compares what was said
// with what happened (a storm that never arrived counts as a miss) and builds a map from the stated chance to the real one.
// A higher stated chance never maps to a lower real one. The map only switches on if it scores better (Brier score) on
// timers held back from the fit.
export function fitConf(done, wasOn = false, arrAt = p => p.actArrive) {
  const rows = done.filter(p => !p.gapArrive && p.predArrive && (p.actArrive || p.status === "noshow") && (p.confRaw ?? p.confP) != null)
    .map(p => ({ made: p.made, x: p.confRaw ?? p.confP, y: p.actArrive && Math.abs(arrAt(p) - p.predArrive) <= 10 * 60e3 ? 1 : 0 })).sort((a, b) => a.made - b.made);
  const EDG = [0, 0.62, 0.72, 0.76, 0.82, 0.88, 0.93, 1.01], M = 4;
  const build = xs => { let bins = [];
    for (let i = 0; i + 1 < EDG.length; i++) { const g = xs.filter(r => r.x >= EDG[i] && r.x < EDG[i + 1]); if (!g.length) continue;
      const avg = g.reduce((t, r) => t + r.x, 0) / g.length, hits = g.reduce((t, r) => t + r.y, 0); bins.push({ n: g.length, hits, avg, cal: (hits + M * avg) / (g.length + M), wt: g.length + M }); }
    pav(bins);
    return bins; };
  const at = (map, x) => { if (!map.length) return x; if (x <= map[0][0]) return map[0][1]; for (let i = 1; i < map.length; i++) if (x <= map[i][0]) { const [x0, y0] = map[i - 1], [x1, y1] = map[i]; return x1 > x0 ? y0 + (y1 - y0) * (x - x0) / (x1 - x0) : y1; } return map[map.length - 1][1]; };
  const toMap = bins => bins.map(b => [+b.avg.toFixed(3), +clamp(b.cal, 0.1, 0.97).toFixed(3)]);
  const bins = build(rows), res = { n: rows.length, need: 60, map: toMap(bins), bins: bins.map(b => ({ n: b.n, hits: b.hits, said: +b.avg.toFixed(2), now: +clamp(b.cal, 0.1, 0.97).toFixed(2) })), active: false };
  if (rows.length < res.need) return res;
  let raw = 0, cal = 0; for (let k = 0; k < 4; k++) { const m = toMap(build(rows.filter((_, i) => i % 4 !== k))); for (const r of rows.filter((_, i) => i % 4 === k)) { raw += (r.x - r.y) ** 2; cal += (at(m, r.x) - r.y) ** 2; } }
  res.cv = { raw: +(raw / rows.length).toFixed(4), cal: +(cal / rows.length).toFixed(4) };
  res.active = res.cv.cal <= res.cv.raw - (wasOn ? 0 : 0.003) && res.bins.some(b => Math.abs(b.now - b.said) >= 0.05);
  return res;
}
// A second-level correction for measured-speed timers. When the leading edge was measured closing slower than the storm's
// tracked speed (ratio under 0.9), storms have been beating the countdown by much more than when the two speeds agree. So the
// correction is split in two at that line. It only switches on if, on timers held back from the fit (4 rotating folds), the
// split puts at least 2 points more timers within 5 minutes than the single correction does.
export function fitBySpeed(done, CUT = 0.9, wasOn = false, at = p => p.actArrive) {
  const med = a => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
  const rows = done.filter(p => (p.m || 1) === 2 && p.actArrive && !p.gapArrive && p.obsKmh && p.mph).map(p => { const raw = p.rawArrive ?? p.predArrive, lead = raw - p.made;
    return { made: p.made, lead, act: at(p) - p.made, r: (at(p) - p.made) / lead, oc: p.obsKmh / (p.mph * 1.609) }; }).filter(x => x.lead > 5 * 60e3 && x.r > 0.3 && x.r < 3).sort((a, b) => a.made - b.made);
  const shr = rs => rs.length ? clamp(1 + (med(rs) - 1) * rs.length / (rs.length + 6), 0.5, 2.2) : 1;
  const fit = xs => ({ flat: shr(xs.map(x => x.r)), slow: shr(xs.filter(x => x.oc < CUT).map(x => x.r)), fast: shr(xs.filter(x => x.oc >= CUT).map(x => x.r)) });
  const nS = rows.filter(x => x.oc < CUT).length, nF = rows.length - nS, all = fit(rows), res = { cut: CUT, slow: +all.slow.toFixed(3), fast: +all.fast.toFixed(3), n: [nS, nF], need: [20, 20], active: false };
  if (nS < 20 || nF < 20) return res;
  let hitFlat = 0, hitSplit = 0; const in5 = (x, f) => Math.abs(x.act - x.lead * f) <= 5 * 60e3 ? 1 : 0;
  for (let k = 0; k < 4; k++) { const f = fit(rows.filter((_, i) => i % 4 !== k)); for (const x of rows.filter((_, i) => i % 4 === k)) { hitFlat += in5(x, f.flat); hitSplit += in5(x, x.oc < CUT ? f.slow : f.fast); } }
  res.cv = { flat: +(hitFlat / rows.length).toFixed(3), split: +(hitSplit / rows.length).toFixed(3) };
  res.active = res.cv.split >= res.cv.flat + (wasOn ? 0 : 0.02);
  return res;
}
const pct = f => `${Math.round(Math.abs(f - 1) * 100)}%`;
export function updateLearn({ now = Date.now() } = {}) {
  const out = { v: 1, updated: new Date(now).toISOString(), rank: fitRank(read("data/learn-grid.json")), extras: fitExtras(read("data/learn-grid.json")), tor: fitTor(read("data/scorecard.json")), couplet: fitCouplet(read("data/couplets.json")), timer: fitTimer(read("data/timers.json"), read("data/learn.json")?.timer), timing: fitTiming(read("data/scorecard.json"), !!read("data/learn.json")?.timing?.active), crowd: fitCrowd(read("data/couplets.json"), !!read("data/learn.json")?.crowd?.active), crowdT: fitCrowdTargets(read("data/scorecard.json"), !!read("data/learn.json")?.crowdT?.active) };
  const N = [], r = out.rank, t = out.tor, c = out.couplet, a = out.timer.arrive2.n >= out.timer.arrive2.need ? out.timer.arrive2 : out.timer.arrive, p = out.timer.pass;
  if (read("data/targets.json")?.f === 2) N.push("Picks: today's targets use a formula fitted on 1,538 storm-risk days since 2021. New in it: how strongly the HRRR forecast model's own simulated storms rotate near each spot. Tested on years it hadn't seen, the #1 pick had a tornado within 25 miles on 9% of days (6% with the old formula) and severe weather on 39% (34%).");
  if (r.active) { const top = [...r.feats].sort((x, y) => Math.abs(y.w) - Math.abs(x.w)).slice(0, 3).filter(f => Math.abs(f.w) > 0.02);
    N.push(`Fine-tuning picks: adjusted from ${r.days} verified storm days (${r.n} checked spots). ${top.map(f => `${f.name} counts ${f.w > 0 ? "more" : "less"}`).join("; ")}. On days it hadn't seen, this beat the formula by ${(r.skill * 100).toFixed(1)}%.`); }
  else N.push(r.feats ? `Fine-tuning picks: ${r.days} verified storm days studied, but the corrections didn't beat the formula on days held back for testing, so rankings are unchanged.`
    : `Fine-tuning picks from this app's own days: collecting. ${r.eventDays} of ${r.need.eventDays} storm days with severe weather verified so far (${r.n} checked spots, ${r.pos} with severe weather nearby).`);
  { const x = out.extras, best = [...x.feats].filter(f => f.auc != null).sort((p, q) => Math.abs(q.auc - 0.5) - Math.abs(p.auc - 0.5)).slice(0, 3);
    N.push(x.days < x.need ? `New ingredients (low-level spin, cloud base, lapse rates, moisture): collecting (${x.days} of ${x.need} storm days with severe weather).`
      : `New ingredients: over ${x.days} storm days spots that got severe weather most often stood out by ${best.map(f => `${f.auc >= 0.5 ? "higher" : "lower"} ${f.name} (${Math.round(Math.max(f.auc, 1 - f.auc) * 100)}% of the time)`).join(", ")}; today's score manages ${Math.round((x.score ?? 0.5) * 100)}%. Best of ${x.feats.length} tried, so partly luck. Not used in picks yet.`); }
  N.push(t.active ? `Tornado odds: ${t.hits} tornadoes were reported near ${t.n} past picks where the odds given added up to ${t.expected}, so odds are now ${t.mul > 1 ? "raised" : "lowered"} ${pct(t.mul)}.`
    : `Tornado odds: ${t.n < t.need ? `collecting (${t.n} of ${t.need} verified picks)` : "matching what happened, no change"}.`);
  N.push(c.active ? `Couplet tornado chances: corrected from ${c.n} verified couplets (${c.hits} followed by a tornado). ${c.bins.filter(b => Math.abs(b.now - b.said) >= 0.02).map(b => `~${Math.round(b.said * 100)}% now shows ~${Math.round(b.now * 100)}%`).join("; ")}.`
    : `Couplet tornado chances: ${c.n < c.need ? `collecting (${c.n} of ${c.need} fully verified couplets)` : "matching what happened, no change"}.`);
  const lg = out.timer.lag;
  N.push(lg.active ? `Real arrival times: the radar mosaic shows storms arriving about ${lg.min} min after the radars' own scans do (${lg.n} timers checked both ways), so timers are graded and tuned to the radar scans, or to the mosaic time moved ${lg.min} min earlier where the scans weren't read.`
    : `Real arrival times: collecting (${lg.n} of ${lg.need} timers checked against the radars' own scans). Until then timers are graded against the radar mosaic.`);
  N.push(a.active ? `Storm arrival timers: storms have been arriving ${a.f > 1 ? "later" : "sooner"} than first predicted, so countdowns now run ${pct(a.f)} ${a.f > 1 ? "longer" : "shorter"} (${a.n} graded storms).`
    : `Storm arrival timers: ${a.n < a.need ? `collecting (${a.n} of ${a.need} graded storms)` : "on target, no change"}.`);
  const a1 = out.timer.arrive; // push alerts (the alerts server times storms from storm-tracking motion alone)
  N.push(a1.active ? `Push alert countdowns: storms have been arriving at about ${Math.round(a1.f * 100)}% of the time storm-tracking motion alone gives, so "storm reaches you" alerts now count down ${pct(a1.f)} ${a1.f > 1 ? "longer" : "shorter"} (${a1.n} graded storms).`
    : `Push alert countdowns: ${a1.n < a1.need ? `collecting (${a1.n} of ${a1.need} graded storms)` : "on target, no change"}.`);
  const bs = out.timer.arrive2.bySpeed;
  if (bs && a === out.timer.arrive2) N.push(bs.active ? `Storm arrival timers, second correction: when a storm's leading edge is measured closing slower than its tracked speed, countdowns now run ${pct(bs.slow)} ${bs.slow > 1 ? "longer" : "shorter"}; when the two agree, ${pct(bs.fast)} ${bs.fast > 1 ? "longer" : "shorter"}. On timers held back for testing (storms that did arrive) this put ${Math.round(bs.cv.split * 100)}% within 5 minutes, against ${Math.round(bs.cv.flat * 100)}% with one correction (${bs.n[0] + bs.n[1]} graded storms).`
    : bs.cv ? `Storm arrival timers, second correction: a split by measured closing speed was tested but didn't beat the single correction on held-back timers (${Math.round(bs.cv.split * 100)}% against ${Math.round(bs.cv.flat * 100)}% within 5 minutes), so it stays off.`
    : `Storm arrival timers, second correction: collecting (${bs.n[0]} and ${bs.n[1]} of 20 graded storms in each group).`);
  const cf = out.timer.conf, worst = cf && [...cf.bins].filter(b => b.n >= 5).sort((x, y) => Math.abs(y.now - y.said) - Math.abs(x.now - x.said))[0];
  const c2 = out.timer.conf2, hb = c2?.held, sh = L => hb[L].n ? `${L} ${hb[L].hits} of ${hb[L].n}` : `${L} none`;
  if (c2) N.push(c2.active ? `Timer confidence: now the measured chance that a call lands within 10 minutes, worked out from how far away the storm is, how strong its core is and how fast it is moving (${c2.n} graded timers). ${c2.levels?.[1] > 0.93 ? "No kind of call has yet proven, over 3 or more storm days, that it lands within 10 minutes 85% of the time without storms beating the countdown, so nothing is called high and every countdown is shown as a window" : `High means ${Math.round((c2.levels?.[1] ?? 0.85) * 100)}% or better`}, medium 65% and up, low under 65%. On timers held back for testing, calls landed within 10 minutes: ${["high", "medium", "low"].map(sh).join(", ")}.`
    : c2.cv ? `Timer confidence: a learned version was tested on ${c2.n} graded timers but didn't beat the current labels on held-back timers, so the current labels stay.`
    : `Timer confidence: collecting (${c2.n} of ${c2.need} graded timers before a learned version is tested).`);
  if (cf && !(c2 && c2.active)) N.push(cf.active && worst ? `Timer confidence: timers that said about ${Math.round(worst.said * 100)}% sure landed within 10 minutes ${worst.hits} of ${worst.n} times, so that level is now stated as about ${Math.round(worst.now * 100)}%. Every level was re-fit to what really happened (${cf.n} graded timers), and the re-fit scored better on timers held back for testing.`
    : cf.cv ? `Timer confidence: the stated confidence levels were checked against ${cf.n} graded timers and re-fitting them didn't score better on held-back timers, so they are unchanged.`
    : `Timer confidence: collecting (${cf.n} of ${cf.need} graded timers).`);
  const wn = out.timer.window; // medium- and low-confidence calls are shown as a window; only high-confidence calls get a single time
  if (wn) for (const L of ["medium", "low"]) N.push(wn[L].active ? `Arrival windows (${L} confidence): shown as a window, not a single minute. From ${wn[L].n} graded ${L}-confidence timers, those storms have come anywhere from ${Math.round(wn[L].r[0] * 100)}% to ${Math.round(wn[L].r[1] * 100)}% of the countdown, so that is the window shown.`
    : `Arrival windows (${L} confidence): shown as a window. Its width is a starting guess until 12 of those timers are graded (${wn[L].n} so far).`);
  const ed = out.timer.edge; // storms that slide past: does it matter whether the storm is headed straight at the spot?
  if (ed) { const C = ed.counts || { center: { n: 0, ns: 0 }, edge: { n: 0, ns: 0 } }, pc2 = (a, n) => n ? Math.round(a / n * 100) + "%" : "–";
    N.push(ed.active ? `Storms that slide past: of storms only reaching the edge of a spot when the timer was made, ${pc2(C.edge.ns, C.edge.n)} never arrived, against ${pc2(C.center.ns, C.center.n)} of storms headed straight at it (${ed.n} graded timers, ${ed.days} storm days). Timers now take this into account: lower confidence (a wider window) when the storm is only headed for the edge, and it scored better on storm days held back for testing.`
      : ed.cv ? `Storms that slide past: storms only reaching the edge of a spot never arrived ${pc2(C.edge.ns, C.edge.n)} of the time, against ${pc2(C.center.ns, C.center.n)} for storms headed straight at it (${ed.n} graded timers). Taking this into account didn't score better on held-back storm days, so timers don't use it yet.`
      : `Storms that slide past: collecting where each storm was headed across the spot (${ed.n} of ${ed.need} graded timers, ${ed.days} storm day${ed.days === 1 ? "" : "s"}${ed.days < 3 ? " of 3" : ""}${ed.n ? `; so far ${pc2(C.edge.ns, C.edge.n)} of edge-only storms never arrived, against ${pc2(C.center.ns, C.center.n)} headed straight in` : ""}).`); }
  const ar = read("data/arrivals.json");
  // How far ahead of the rain the wind arrives: from people's "Wind hit" taps once there are 8 that can be compared, else a starting guess.
  { const w = ar?.by?.wind, ok = w && w.compared >= 8 && w.medianMin != null; out.timer.windLead = { min: ok ? +clamp(-w.medianMin, 0, 15).toFixed(1) : 4, n: w?.compared || 0, need: 8, active: !!ok };
    N.push(ok ? `Wind before rain: from ${w.compared} "Wind hit" taps, the wind has been arriving about ${out.timer.windLead.min} min ahead of the heavy rain, so countdowns end that much earlier.`
      : `Wind before rain: countdowns now end when the wind should hit, set 4 minutes ahead of the heavy rain as a starting guess. It becomes a measured number after 8 "Wind hit" taps (${w?.compared || 0} so far).`); }
  if (ar) { const parts = [["rain", "first rain"], ["wind", "the wind"], ["core", "the heavy rain"]].filter(([k]) => ar.by?.[k]?.compared >= 3).map(([k, nm]) => `${nm} came ${Math.abs(ar.by[k].medianMin) < 1 ? "right at" : `${Math.abs(ar.by[k].medianMin)} min ${ar.by[k].medianMin < 0 ? "before" : "after"}`} the time shown (${ar.by[k].compared} reports)`);
    N.push(ar.n ? `Reports from people: ${ar.n} "it just started here" or "it missed me" taps in the last 30 days${ar.missed ? `, ${ar.missed} of them misses` : ""}.${parts.length ? ` Typically ${parts.join("; ")}.` : " Not enough yet to compare with the timers."}`
      : `Reports from people: none yet. Tapping "Rain started", "Wind hit" or "Heavy rain" when a storm reaches you gives the app arrival times exact to the minute.`); }
  N.push(p.active ? `Storm passing timers: storms have been taking ${p.f > 1 ? "longer" : "less time"} to pass than predicted, so they now run ${pct(p.f)} ${p.f > 1 ? "longer" : "shorter"} (${p.n} graded storms).`
    : `Storm passing timers: ${p.n < p.need ? `collecting (${p.n} of ${p.need} graded storms)` : "on target, no change"}.`);
  const tg = out.timing;
  N.push(tg.active ? `Target timing: the morning board's peak hour has been ${tg.shift > 0 ? "early" : "late"}, so it is now set ${Math.abs(tg.shift)} h ${tg.shift > 0 ? "later" : "earlier"} (${tg.n} picks over ${tg.days} storm days; on days held back for testing this cut the hours off by ${Math.round(tg.gain * 100)}%).`
    : tg.days >= tg.need.days && tg.n >= tg.need.n ? `Target timing: ${tg.n} picks checked over ${tg.days} storm days; shifting the peak hour didn't help on days held back for testing, so it is unchanged.`
    : `Target timing: collecting (${tg.days} of ${tg.need.days} storm days, ${tg.n} of ${tg.need.n} picks with a report within 50 mi).`);
  const cw = out.crowd;
  N.push(cw.active ? `Chaser crowds: rotation with a large group of chasers closing in has been followed by a tornado ${cw.mul > 1 ? "more" : "less"} often than its chance said, so those chances are now ${cw.mul > 1 ? "raised" : "lowered"} (${cw.crowd} verified storms; it scored better on storm days held back for testing).`
    : cw.crowd >= cw.need.tracks && cw.days >= cw.need.days ? `Chaser crowds: ${cw.crowd} verified storms with a crowd closing in; adjusting for them didn't help on held-back days, so chances are unchanged.`
    : `Chaser crowds: collecting (${cw.crowd} of ${cw.need.tracks} verified storms with a crowd closing in, over ${cw.days} of ${cw.need.days} days).`);
  const ct = out.crowdT;
  N.push(ct.active ? `Chaser crowds and targets: targets with a large group of chasers closing in on a nearby storm had a tornado follow ${ct.lift > 1 ? "more" : "less"} often, so the live board now ${ct.bonus > 0 ? "adds" : "takes off"} ${Math.abs(ct.bonus)} point${Math.abs(ct.bonus) === 1 ? "" : "s"} for them (${ct.crowd} verified samples).`
    : ct.crowd >= ct.need.crowd && ct.days >= ct.need.days ? `Chaser crowds and targets: ${ct.crowd} verified samples with a crowd; it didn't help on held-back days, so targets are unchanged.`
    : `Chaser crowds and targets: collecting (${ct.crowd} of ${ct.need.crowd} verified samples with a crowd closing in, over ${ct.days} of ${ct.need.days} days).`);
  out.notes = N;
  writeFileSync("data/learn.json", JSON.stringify(out));
  return out;
}
