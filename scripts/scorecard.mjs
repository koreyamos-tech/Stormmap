// Scorecard: an honest track record for the target board.
//
// 1) Freeze: the Day 1 board is frozen once each morning, from the first ranking built on SPC's 1300Z outlook (about
//    7 AM Central), between 13Z and 17Z. Only those beginning-of-the-day picks are graded: the board's top 5 (its best
//    picks, spread at least 75 mi apart) plus the realistic #1. Frozen picks never change. (Day 2 picks are no longer graded.)
// 2) Verify: after the convective day ends (12Z next morning) plus 6 hours, count NWS storm reports within 25 mi
//    of each frozen pick. Checked again at +30 hours to catch late reports, then marked final.
// 3) Baseline: the same check on every grid point in the risk area the board scanned, so a hit rate can be
//    compared with "a random spot in the same SPC risk area".
import { readFileSync, writeFileSync } from "node:fs";

const FILE = "data/scorecard.json";
const RADIUS_KM = 40.2; // 25 miles
const GRADE_MIN = 0.33; // couplets are graded only when the app gave them more than a 33% tornado chance
const H = 3600e3;

const read = f => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };
const dateOf = iso => iso.slice(0, 10); // convective day = UTC date of its 12Z start

function picksFrom(t, RankCore, now) {
  const cands = (t.cands || []).map(p => RankCore.finalize({ ...p }, now));
  const slim = (p, rank) => ({ rank, place: p.place, county: p.county, lat: +p.lat.toFixed(2), lon: +p.lon.toFixed(2),
    time: p.time, overall: +p.chase.toFixed(1), real: p.real ? p.real.chase : null, by: "chase", tor: p.tor ? p.tor.any : null, ef2: p.tor ? p.tor.sig2 : null, src: p.src || "hrrr" });
  // Graded on weather alone: the top 5 by chase score (what Advanced shows). Photo scores play no part.
  const top = RankCore.pickBy(cands, "chase").map((p, i) => slim(p, i + 1));
  const realTop = RankCore.pickBy(cands, "realChase")[0];
  // Everything the ranking saw for its 12 candidates, kept so the app can learn from how the day really went.
  const feat = cands.map(p => ({ lat: +p.lat.toFixed(2), lon: +p.lon.toFixed(2), tor: p.tor ? p.tor.any : null, mul: p.tor?.mul ?? 1, chase: +p.chase.toFixed(2), base: +(p.base ?? p.score).toFixed(2), mode: p.radar?.mode || null }));
  return { issue: t.issue, frozenAt: new Date(now).toISOString(), window: t.window, top, real1: realTop ? slim(realTop, 1) : null, grid: t.grid || [], feat, gridF: t.gridF || [] };
}

function isSevere(p) {
  const t = p.typetext, m = p.magf;
  if (t === "TORNADO") return true;
  if (t === "HAIL") return m >= 1;
  if (t === "TSTM WND DMG") return true;
  if (t === "TSTM WND GST") return (p.unit || "").toUpperCase().startsWith("K") ? m >= 50 : m >= 58;
  return false;
}

export async function updateScorecard({ RankCore, getJSON, now = Date.now() }) {
  const sc = read(FILE) || { started: new Date(now).toISOString(), radiusMi: 25, days: {} };
  const d1 = read("data/targets.json"), d2 = read("data/targets-day2.json");
  const LG = read("data/learn-grid.json") || {}; let lgDirty = false;

  // Freeze Day 1 at the beginning of the day: the first board built on the 1300Z (or later) outlook, 13Z-17Z.
  if (d1 && !d1.none && d1.window?.[0]) {
    const start = new Date(d1.window[0]).getTime(), key = dateOf(d1.window[0]), hr = new Date(now).getUTCHours();
    const morning = !d1.issue || Date.parse(d1.issue) >= start + 50 * 60e3; // built on the 13Z outlook, not the overnight one
    const day = sc.days[key] ||= {};
    if (!day.d1 && now > start && now < start + 6 * H && hr >= 13 && hr < 17 && morning) { day.d1 = picksFrom(d1, RankCore, now);
      if (day.d1.gridF.length) { LG[key] = { rows: day.d1.gridF, hit: null, final: false }; lgDirty = true; } delete day.d1.gridF; /* learning samples live in their own file */ console.log(`[scorecard] froze the morning Day 1 board for ${key}`); }
  }

  // Verify finished days.
  for (const [key, day] of Object.entries(sc.days)) {
    if (!day.d1 && !day.d2) continue;
    if (day.final) continue;
    const start = Date.parse(key + "T12:00:00Z"), end = start + 24 * H;
    if (now < end + 6 * H) continue;
    const final = now >= end + 30 * H;
    let reps;
    try {
      const gj = await getJSON(`https://mesonet.agron.iastate.edu/geojson/lsr.geojson?sts=${key}T12:00Z&ets=${new Date(end).toISOString().slice(0, 16)}Z`);
      reps = gj.features.map(f => f.properties).filter(isSevere).map(p => ({ tor: p.typetext === "TORNADO", lat: p.lat, lon: p.lon, t: Date.parse(p.valid) }));
    } catch (e) { console.log(`[scorecard] reports for ${key} failed: ${e.message}`); continue; }
    const check = (lat, lon) => {
      let tor = 0, sev = 0, near = Infinity;
      for (const r of reps) { const km = RankCore.kmBetween([lat, lon], [r.lat, r.lon]); if (r.tor) near = Math.min(near, km);
        if (km <= RADIUS_KM) { sev++; if (r.tor) tor++; } }
      return { tor, sev, nearTorMi: isFinite(near) ? Math.round(near * 0.621) : null };
    };
    const verifySet = s => {
      if (!s) return;
      s.top.forEach(p => Object.assign(p, { hit: check(p.lat, p.lon) }));
      (s.feat || []).forEach(p => { p.hit = check(p.lat, p.lon); });
      if (s.real1) s.real1.hit = check(s.real1.lat, s.real1.lon);
      if (s.grid.length) { const g = s.grid.map(([a, b]) => check(a, b));
        s.baseline = { n: g.length, tor: +(g.filter(x => x.tor).length / g.length).toFixed(3), sev: +(g.filter(x => x.sev).length / g.length).toFixed(3) }; }
    };
    verifySet(day.d1); verifySet(day.d2);
    day.reports = { severe: reps.length, tornado: reps.filter(r => r.tor).length };
    day.torReps = reps.filter(r => r.tor).map(r => [+r.lat.toFixed(3), +r.lon.toFixed(3), r.t]);
    day.verifiedAt = new Date(now).toISOString(); day.final = final;
    if (LG[key]) { LG[key].hit = LG[key].rows.map(r => { const h = check(r[0], r[1]); return h.tor ? 2 : h.sev ? 1 : 0; }); LG[key].final = final; lgDirty = true; }
    console.log(`[scorecard] verified ${key}${final ? " (final)" : ""}: ${reps.length} severe reports, ${day.reports.tornado} tornadoes`);
  }

  // Summary for the app (the grid stays in the file for re-checks but the page only needs the summary + recent days).
  const done = Object.entries(sc.days).filter(([, d]) => d.verifiedAt).sort((a, b) => a[0] < b[0] ? 1 : -1);
  const tally = (pick, base) => {
    const rows = done.map(([, d]) => d.d1).filter(s => s && pick(s));
    const n = rows.length; if (!n) return null;
    const hits = k => rows.filter(s => pick(s).hit[k] > 0).length;
    const avg = k => rows.reduce((t, s) => t + (s.baseline ? s.baseline[k] : 0), 0) / n;
    return { n, tor: +(hits("tor") / n).toFixed(3), sev: +(hits("sev") / n).toFixed(3), baseTor: +avg("tor").toFixed(3), baseSev: +avg("sev").toFixed(3) };
  };
  sc.summary = {
    updated: new Date(now).toISOString(),
    d1top: tally(s => s.top[0]), d1top5: (() => { // any of the morning top 5
      const rows = done.map(([, d]) => d.d1).filter(s => s && s.top.length && s.top[0].hit); const n = rows.length; if (!n) return null;
      const five = s => s.top.slice(0, 5);
      return { n, tor: +(rows.filter(s => five(s).some(p => p.hit?.tor)).length / n).toFixed(3), sev: +(rows.filter(s => five(s).some(p => p.hit?.sev)).length / n).toFixed(3) }; })(),
    d1picks: (() => { // every graded pick on its own: share of the top-5 picks with a tornado within 25 mi
      const picks = done.map(([, d]) => d.d1).filter(s => s && s.top.length && s.top[0].hit).flatMap(s => s.top.slice(0, 5)); if (!picks.length) return null;
      return { n: picks.length, tor: +(picks.filter(p => p.hit?.tor).length / picks.length).toFixed(3), sev: +(picks.filter(p => p.hit?.sev).length / picks.length).toFixed(3) }; })(),
    d1real: tally(s => s.real1)
  };
  // Daily report card: one grade per finished day from targets, couplet honesty and tornadoes caught.
  const cp = read("data/couplets.json");
  for (const [key, day] of Object.entries(sc.days)) if (day.verifiedAt) day.report = reportCard(key, day, cp, RankCore);
  sc.daily = Object.entries(sc.days).filter(([, d]) => d.report).sort((a, b) => a[0] < b[0] ? 1 : -1).slice(0, 21).map(([date, d]) => ({ date, final: !!d.final, ...d.report }));
  sc.recent = Object.entries(sc.days).sort((a, b) => a[0] < b[0] ? 1 : -1).slice(0, 14).map(([date, d]) => ({
    date, final: !!d.final, verified: !!d.verifiedAt, reports: d.reports || null,
    d1: d.d1 ? { top: d.d1.top.slice(0, 5).map(({ grid, ...p }) => p), real1: d.d1.real1, baseline: d.d1.baseline || null, frozenAt: d.d1.frozenAt } : null,
    d2: d.d2 ? { top1: d.d2.top[0] || null, baseline: d.d2.baseline || null } : null }));
  writeFileSync(FILE, JSON.stringify(sc));
  if (lgDirty) { for (const k of Object.keys(LG).sort().slice(0, -150)) delete LG[k]; writeFileSync("data/learn-grid.json", JSON.stringify(LG)); }
}

// Grade one storm day (12Z to 12Z) out of 100, from up to three parts (a part with nothing to judge is left out):
//  - Targets (50): did a tornado (or at least severe weather) happen within 25 mi of the morning #1 / top 5?
//  - Couplet honesty (25): Brier score of that day's couplet chances vs. what happened (0.25 = no better than a coin flip).
//  - Tornadoes caught (25): share of the day's reported tornadoes that had a flagged couplet within 10 mi in the hour before.
// A 85+, B 70+, C 55+, D 40+, F below.
function reportCard(key, day, cp, RankCore) {
  const start = Date.parse(key + "T12:00:00Z"), end = start + 24 * 3600e3, parts = [], lines = [];
  const t = day.d1, top = t && t.top[0];
  if (top && top.hit) {
    const anyTor = (day.reports?.tornado || 0) > 0, anySev = (day.reports?.severe || 0) > 0;
    let pts = null, why;
    if (top.hit.tor) { pts = 50; why = `#1 ${top.place} had a tornado within 25 mi`; }
    else if (t.top.slice(0, 5).some(p => p.hit?.tor)) { pts = 40; why = `a top-5 target had a tornado within 25 mi (#1 ${top.place} didn't)`; }
    else if (top.hit.sev) { pts = anyTor ? 25 : 35; why = `#1 ${top.place} had ${top.hit.sev} severe report${top.hit.sev > 1 ? "s" : ""} nearby but no tornado`; }
    else if (t.top.slice(0, 5).some(p => p.hit?.sev)) { pts = 15; why = "only a lower-ranked target saw severe weather"; }
    else if (anySev) { pts = 0; why = `no severe weather near the top 5, though ${day.reports.severe} reports came in elsewhere`; }
    else why = "a quiet day everywhere, so the targets aren't graded";
    if (pts != null) parts.push({ name: "Targets", pts, max: 50 });
    lines.push(`Targets: ${why}.` + (t.baseline ? ` A random spot in the same risk area had a ${Math.round(t.baseline.tor * 100)}% chance of a nearby tornado.` : ""));
  }
  const tracks = (cp?.tracks || []).filter(tr => tr.checked && tr.pmax > GRADE_MIN && Date.parse(tr.first) >= start && Date.parse(tr.first) < end); // graded couplets only (over 33%)
  if (tracks.length) {
    const bs = tracks.reduce((s, tr) => s + (tr.pmax - (tr.hit ? 1 : 0)) ** 2, 0) / tracks.length, hits = tracks.filter(tr => tr.hit).length;
    const avg = tracks.reduce((s, tr) => s + tr.pmax, 0) / tracks.length;
    parts.push({ name: "Couplet honesty", pts: Math.round(25 * Math.max(0, 1 - bs / 0.25)), max: 25 });
    lines.push(`Couplets: flagged ${tracks.length}, average chance ${Math.round(avg * 100)}%, and ${hits} (${Math.round(hits / tracks.length * 100)}%) were followed by a tornado.`);
  }
  const reps = day.torReps || [];
  if (reps.length && cp?.tracks) {
    const caught = reps.filter(([lat, lon, rt]) => cp.tracks.filter(tr => tr.pmax > GRADE_MIN).some(tr => (tr.path || []).some(d => { const dt = rt - Date.parse(d.t); if (dt < -10 * 60e3 || dt > 60 * 60e3) return false;
      const m = tr.mv || [0, 0], h = dt / 3600e3, pos = [d.lat + m[1] * h / 111.2, d.lon + m[0] * h / (111.2 * Math.cos(d.lat * Math.PI / 180))];
      return RankCore.kmBetween(pos, [lat, lon]) <= 16.1; }))).length;
    parts.push({ name: "Tornadoes caught", pts: Math.round(25 * caught / reps.length), max: 25 });
    lines.push(`Tornadoes: ${reps.length} reported; ${caught} had a couplet flagged within 10 mi in the hour before.`);
  }
  if (!parts.length) return { grade: "–", score: null, parts, lines: lines.length ? lines : ["Nothing to grade: no targets were frozen and no couplets or tornadoes."] };
  const score = Math.round(100 * parts.reduce((s, p) => s + p.pts, 0) / parts.reduce((s, p) => s + p.max, 0));
  const grade = score >= 85 ? "A" : score >= 70 ? "B" : score >= 55 ? "C" : score >= 40 ? "D" : "F";
  return { grade, score, parts, lines, top: top ? top.place : null };
}
