// Scorecard: an honest track record for the target board.
//
// 1) Freeze: the Day 1 board is frozen once each morning, from the first ranking built on SPC's 1300Z outlook (about
//    7 AM Central), between 13Z and 17Z. Only those beginning-of-the-day picks are graded: the board's top 5 (its best
//    picks, spread at least 75 mi apart) plus the realistic #1. Frozen picks never change. (Day 2 picks are no longer graded.)
// 2) Verify: at 7:00 AM Central the morning after (the convective day ends at 12Z), count NWS storm reports within 25 mi
//    of each frozen pick. Re-checked on every run to catch late reports, then marked final at +30 hours.
// 3) Baseline: the same check on every grid point in the risk area the board scanned, so a hit rate can be
//    compared with "a random spot in the same SPC risk area".
import { readFileSync, writeFileSync } from "node:fs";
import { truth, CONF_WT, tallyOf } from "./truth.mjs";

const FILE = "data/scorecard.json";
const RADIUS_KM = 40.2; // 25 miles
const GRADE_MIN = 0.5;  // couplets are graded only when the app gave them more than a 50% tornado chance
// A storm also counts as flagged when the scan found rotation inside an NWS tornado warning or a severe thunderstorm warning
// tagged "tornado possible" (tr.warn): the app shows it as a flag, with its own low chance and the warning beside it.
const isFlag = tr => !!tr.warn || (tr.pmax > FLAG_MIN && (tr.path?.length || 0) >= 2); // what the app shows up front (index.html cplSolid): one-scan finds outside a warning aren't
const FLAG_MIN = 0.15;  // ...but anything over 15% is shown in Advanced as a flag (for its potential), so it still counts as "we had it flagged"
const H = 3600e3;
const MIN_TIMERS = 10; // a day's Safety grade needs at least this many graded timers (Dec 18, 2026 had 1, when the job barely ran)

const read = f => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };
const dateOf = iso => iso.slice(0, 10); // convective day = UTC date of its 12Z start

function picksFrom(t, RankCore, now) {
  const cands = (t.cands || []).map(p => RankCore.finalize({ ...p }, now));
  const slim = (p, rank) => ({ rank, place: p.place, county: p.county, lat: +p.lat.toFixed(2), lon: +p.lon.toFixed(2),
    time: p.time, time0: p.time0 || p.time, overall: +p.chase.toFixed(1), real: p.real ? p.real.chase : null, by: "chase", tor: p.tor ? p.tor.any : null, ef2: p.tor ? p.tor.sig2 : null, src: p.src || "hrrr" });
  // Graded on weather alone: the top 5 by chase score (what Advanced shows). Photo scores play no part.
  const top = RankCore.pickBy(cands, "chase").map((p, i) => slim(p, i + 1));
  const realTop = RankCore.pickBy(cands, "realChase")[0];
  // Everything the ranking saw for its 12 candidates, kept so the app can learn from how the day really went.
  const feat = cands.map(p => ({ lat: +p.lat.toFixed(2), lon: +p.lon.toFixed(2), tor: p.tor ? p.tor.any : null, mul: p.tor?.mul ?? 1, ...(p.torP != null ? { f: 2 } : {}), chase: +p.chase.toFixed(2), base: +(p.base ?? p.score).toFixed(2), mode: p.radar?.mode || null }));
  return { issue: t.issue, frozenAt: new Date(now).toISOString(), window: t.window, top, real1: realTop ? slim(realTop, 1) : null, grid: t.grid || [], feat, gridF: t.gridF || [], f: t.f || 1 };
}

const DMG_RE = /roof|home|house|building|structure|barn|mobile|overturn|destroy|collaps/i;
function isSevere(p) {
  const t = p.typetext, m = p.magf;
  if (t === "TORNADO") return true;
  if (t === "HAIL") return m >= 1;
  if (t === "TSTM WND DMG") return true;
  if (t === "TSTM WND GST") return (p.unit || "").toUpperCase().startsWith("K") ? m >= 50 : m >= 58;
  return false;
}

export async function updateScorecard({ RankCore, getJSON, now = Date.now(), modelFree = true }) {
  const sc = read(FILE) || { started: new Date(now).toISOString(), radiusMi: 25, days: {} };
  const d1 = read("data/targets.json"), d2 = read("data/targets-day2.json");
  const LG = read("data/learn-grid.json") || {}; let lgDirty = false;

  // Freeze Day 1 at the beginning of the day: the first board built on the 1300Z (or later) outlook, 13Z-17Z.
  if (d1 && !d1.none && d1.window?.[0]) {
    // The storm day starts at 12Z. (The board's own window starts at the hour it was built, so it can't be used as the day's start.)
    const hr = new Date(now).getUTCHours(), key = new Date(now).toISOString().slice(0, 10), start = Date.parse(key + "T12:00:00Z");
    // Built on the 13Z outlook, not the overnight one (issued about 06Z). It usually comes out around 12:55Z but can be much earlier:
    // until Dec 23, 2026 this asked for 12:50Z or later, so Dec 14 (12:47Z, 2 tornadoes) and Dec 15 (12:37Z) were never saved or graded.
    const morning = !d1.issue || Date.parse(d1.issue) >= start;
    const fresh = Date.parse(d1.window[0]) >= start && Date.parse(d1.generated || 0) >= start; // today's board, not one left over from before 12Z
    const day = (hr >= 13 && hr < 17 && morning && fresh) ? (sc.days[key] ||= {}) : {};
    if (!day.d1 && hr >= 13 && hr < 17 && morning && fresh) { day.d1 = picksFrom(d1, RankCore, now);
      if (day.d1.gridF.length) { LG[key] = { rows: day.d1.gridF, hit: null, final: false, f: day.d1.f }; lgDirty = true; } delete day.d1.gridF; /* learning samples live in their own file */ console.log(`[scorecard] froze the morning Day 1 board for ${key}`); }
  }

  // Wind profile, cloud base and upper-air ingredients for every saved spot, once a day: the ranking formula doesn't use them yet, but
  // the learning can only test what was saved (scripts/learn.mjs). If the model server doesn't answer: up to 12 tries, 10+ minutes apart
  // (each asks for a lot), and never right after a ranking (modelFree false): that uses up the server's calls for the minute (refused on Dec 23, 2026).
  { const key = new Date(now).toISOString().slice(0, 10), G = LG[key], hr = new Date(now).getUTCHours();
    if (modelFree && G && !G.x && hr >= 13 && hr < 20 && G.rows.some(r => r[13] != null) && (G.xTry || 0) < 12 && now - (G.xAt || 0) >= 10 * 60e3) try {
      G.xTry = (G.xTry || 0) + 1; G.xAt = now; lgDirty = true;
      G.x = await RankCore.profileExtras(G.rows.map(r => ({ lat: r[0], lon: r[1], ms: r[13] * 3600e3 })), getJSON); G.xNames = RankCore.EXTRAS; lgDirty = true;
      console.log(`[scorecard] saved ${G.x.filter(Boolean).length} of ${G.rows.length} wind and moisture profiles for ${key}`);
    } catch (e) { console.log(`[scorecard] profiles for ${key} wait: ${e.message}`); } }
  // Mornings that were built but not saved (data/learn-backfill.json): add them for the learning once, with what was reported that day.
  for (const [key, b] of Object.entries(read("data/learn-backfill.json") || {})) { const kept = Object.keys(LG).sort(), want = sc.days[key]?.reports?.severe ?? 1;
    if (!b.rows || LG[key] || (kept.length >= 150 && key < kept[0])) continue; // already in, or older than what the file keeps
    try { const gj = await getJSON(`https://mesonet.agron.iastate.edu/geojson/lsr.geojson?sts=${key}T12:00Z&ets=${new Date(Date.parse(key + "T12:00:00Z") + 24 * H).toISOString().slice(0, 16)}Z`);
      const reps = gj.features.map(f => f.properties).filter(isSevere), near = (r, tor) => reps.some(p => (!tor || p.typetext === "TORNADO") && RankCore.kmBetween([r[0], r[1]], [p.lat, p.lon]) <= RADIUS_KM);
      if (reps.length < want) throw new Error(`only ${reps.length} of ${want} reports came back`); // an empty answer must not be saved as "nothing happened"
      LG[key] = { rows: b.rows, hit: b.rows.map(r => near(r, true) ? 2 : near(r) ? 1 : 0), final: true, backfill: true }; lgDirty = true;
      console.log(`[scorecard] recovered the ${key} morning board for learning: ${b.rows.length} spots, ${reps.length} severe reports`);
    } catch (e) { console.log(`[scorecard] ${key} recovery waits: ${e.message}`); } }

  // Verify finished days.
  // Chaser-crowd samples from the live Day 1 board: once an hour, each target that had a strong storm within 50 mi, with how many
  // chasers were closing in on it. Verified below (tornado within 50 mi in the next 3 hours) so the app can learn whether a crowd
  // means anything for targets. Nothing is applied until it does.
  if (d1?.cands?.length && Date.now() - Date.parse(d1.generated || 0) < 30 * 60e3) {
    const ck = new Date(now - 12 * H).toISOString().slice(0, 10), hr = new Date(now).toISOString().slice(0, 13), day = (sc.days[ck] ||= {});
    day.crowdT ||= [];
    for (const p of d1.cands) if (p.crowd != null && !day.crowdT.some(x => x.h === hr && Math.abs(x.lat - p.lat) < 0.01 && Math.abs(x.lon - p.lon) < 0.01))
      day.crowdT.push({ h: hr, t: now, lat: +p.lat.toFixed(2), lon: +p.lon.toFixed(2), n: p.crowd, chase: +(p.chase ?? 0).toFixed(2) });
    day.crowdT = day.crowdT.slice(-400);
  }
  // Days with graded storm timers get a report card too (the Safety grade), even with no target board: before Dec 19, 2026 a quiet
  // or winter storm day with timers but no board was never graded, and "yesterday's report" went stale.
  const tmDays = read("data/timers.json")?.days || {};
  for (const k of Object.keys(tmDays)) if (tmDays[k]?.n >= MIN_TIMERS && now >= Date.parse(k + "T12:00:00Z") + 24 * H) sc.days[k] ||= {};
  for (const [key, day] of Object.entries(sc.days)) {
    if (!day.d1 && !day.d2 && !day.crowdT?.length && !(tmDays[key]?.n >= MIN_TIMERS)) continue;
    if (day.final) continue;
    const start = Date.parse(key + "T12:00:00Z"), end = start + 24 * H;
    // The day ends at 12Z (6 AM CST / 7 AM CDT). The first check runs at 7:00 AM Central so the morning report is ready then;
    // it is re-checked on every run until the day goes final, so reports that come in later are added.
    const cHour = +new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", hour: "numeric", hourCycle: "h23" }).format(new Date(now));
    if (now < end || (cHour < 7 && now < end + 2 * H)) continue;
    const final = now >= end + 30 * H;
    let reps;
    try {
      const gj = await getJSON(`https://mesonet.agron.iastate.edu/geojson/lsr.geojson?sts=${key}T12:00Z&ets=${new Date(end).toISOString().slice(0, 16)}Z`);
      reps = gj.features.map(f => f.properties).filter(isSevere).map(p => ({ tor: p.typetext === "TORNADO", lat: p.lat, lon: p.lon, t: Date.parse(p.valid), ...(p.typetext === "TORNADO" ? { city: p.city, st: p.state, src: p.source, remark: String(p.remark || "").slice(0, 220) }
        : { kind: p.typetext === "HAIL" ? "hail" : "wind", mag: p.magf ?? null, city: p.city, st: p.state, remark: String(p.remark || "").slice(0, 160) }) }));
    } catch (e) { console.log(`[scorecard] reports for ${key} failed: ${e.message}`); continue; }
    // For each pick: counts within 25 mi, how far the nearest tornado and nearest severe report were (destination accuracy),
    // and when the nearest one happened (timing accuracy, compared with the pick's predicted peak hour).
    const check = (lat, lon) => {
      let tor = 0, sev = 0, near = Infinity, nearS = Infinity, tT = null, tS = null;
      for (const r of reps) { const km = RankCore.kmBetween([lat, lon], [r.lat, r.lon]); if (r.tor && km < near) { near = km; tT = r.t; } if (km < nearS) { nearS = km; tS = r.t; }
        if (km <= RADIUS_KM) { sev++; if (r.tor) tor++; } }
      return { tor, sev, nearTorMi: isFinite(near) ? Math.round(near * 0.621) : null, nearSevMi: isFinite(nearS) ? Math.round(nearS * 0.621) : null, nearTorT: tT, nearSevT: tS };
    };
    const verifySet = s => {
      if (!s) return;
      s.top.forEach(p => Object.assign(p, { hit: check(p.lat, p.lon) }));
      (s.feat || []).forEach(p => { p.hit = check(p.lat, p.lon); });
      if (s.real1) s.real1.hit = check(s.real1.lat, s.real1.lon);
      if (s.grid.length) { const g = s.grid.map(([a, b]) => check(a, b));
        s.baseline = { n: g.length, tor: +(g.filter(x => x.tor).length / g.length).toFixed(3), sev: +(g.filter(x => x.sev).length / g.length).toFixed(3),
          tor50: +(g.filter(x => x.nearTorMi != null && x.nearTorMi <= 50).length / g.length).toFixed(3), sev50: +(g.filter(x => x.nearSevMi != null && x.nearSevMi <= 50).length / g.length).toFixed(3) }; } // tor50: the on-target radius, to judge picks against chance
    };
    verifySet(day.d1); verifySet(day.d2);
    for (const x of day.crowdT || []) x.hit = reps.some(r => r.tor && r.t >= x.t && r.t <= x.t + 3 * H && RankCore.kmBetween([x.lat, x.lon], [r.lat, r.lon]) <= 80.5);
    day.reports = { severe: reps.length, tornado: reps.filter(r => r.tor).length };
    day.torReps = reps.filter(r => r.tor).map(r => [+r.lat.toFixed(3), +r.lon.toFixed(3), r.t]);
    day.torInfo = reps.filter(r => r.tor).slice(0, 40).map(r => ({ lat: +r.lat.toFixed(3), lon: +r.lon.toFixed(3), t: r.t, city: r.city, st: r.st, src: r.src, remark: r.remark }));
    // The most notable hail and wind reports (biggest hail, strongest gusts, wind damage to buildings), with places, so the storm
    // photo task can look for pictures of them too. Report counts above still use every report.
    const sevScore = r => r.kind === "hail" ? (r.mag || 1) * 30 : r.mag ? r.mag : 55 + (DMG_RE.test(r.remark) ? 25 : 0);
    day.sevInfo = reps.filter(r => !r.tor).map(r => ({ r, s: sevScore(r) })).sort((a, b) => b.s - a.s).slice(0, 25)
      .map(({ r }) => ({ kind: r.kind, mag: r.mag, lat: +r.lat.toFixed(3), lon: +r.lon.toFixed(3), t: r.t, city: r.city, st: r.st, remark: r.remark }));
    day.verifiedAt = new Date(now).toISOString(); day.final = final;
    if (LG[key]) { LG[key].hit = LG[key].rows.map(r => { const h = check(r[0], r[1]); return h.tor ? 2 : h.sev ? 1 : 0; }); LG[key].final = final; lgDirty = true; }
    console.log(`[scorecard] verified ${key}${final ? " (final)" : ""}: ${reps.length} severe reports, ${day.reports.tornado} tornadoes`);
  }

  // Summary for the app (the grid stays in the file for re-checks but the page only needs the summary + recent days).
  const done = Object.entries(sc.days).filter(([, d]) => d.verifiedAt).sort((a, b) => a[0] < b[0] ? 1 : -1);
  // Track-record yardstick: a pick is on target when the nearest tornado (or severe report) was within 50 mi, the same radius the
  // daily grade uses ("close enough to drive to the storm"). The 25 mi counts in hit.tor/hit.sev stay for the learning grid.
  const on50 = (h, k) => { const mi = h?.[k === "tor" ? "nearTorMi" : "nearSevMi"]; return mi != null && mi <= 50; };
  const tally = (pick, base) => {
    const rows = done.map(([, d]) => d.d1).filter(s => s && pick(s));
    const n = rows.length; if (!n) return null;
    const hits = k => rows.filter(s => on50(pick(s).hit, k)).length;
    const avg = k => rows.reduce((t, s) => t + (s.baseline ? s.baseline[k] ?? 0 : 0), 0) / n;
    return { n, mi: 50, tor: +(hits("tor") / n).toFixed(3), sev: +(hits("sev") / n).toFixed(3), baseTor: +avg("tor50").toFixed(3), baseSev: +avg("sev50").toFixed(3) };
  };
  // Running record on tornado days: how often the morning #1, and any of the top 5, had a tornado within 50 mi, next to how often
  // a random spot in the same risk area did (the expected count if the picks had no skill).
  const record = (() => { const rows = done.map(([, d]) => d).filter(d => d.d1?.top?.[0]?.hit && (d.reports?.tornado || 0) > 0); if (!rows.length) return null;
    const on = p => p?.hit?.nearTorMi != null && p.hit.nearTorMi <= 50;
    return { days: rows.length, top1: rows.filter(d => on(d.d1.top[0])).length, top5: rows.filter(d => d.d1.top.slice(0, 5).some(on)).length,
      chance: +rows.reduce((t, d) => t + (d.d1.baseline?.tor50 ?? 0), 0).toFixed(1), withChance: rows.filter(d => d.d1.baseline?.tor50 != null).length }; })();
  sc.summary = {
    updated: new Date(now).toISOString(), record,
    d1top: tally(s => s.top[0]), d1top5: (() => { // any of the morning top 5
      const rows = done.map(([, d]) => d.d1).filter(s => s && s.top.length && s.top[0].hit); const n = rows.length; if (!n) return null;
      const five = s => s.top.slice(0, 5);
      return { n, mi: 50, tor: +(rows.filter(s => five(s).some(p => on50(p.hit, "tor"))).length / n).toFixed(3), sev: +(rows.filter(s => five(s).some(p => on50(p.hit, "sev"))).length / n).toFixed(3) }; })(),
    d1picks: (() => { // every graded pick on its own: share of the top-5 picks with a tornado within 50 mi
      const picks = done.map(([, d]) => d.d1).filter(s => s && s.top.length && s.top[0].hit).flatMap(s => s.top.slice(0, 5)); if (!picks.length) return null;
      return { n: picks.length, mi: 50, tor: +(picks.filter(p => on50(p.hit, "tor")).length / picks.length).toFixed(3), sev: +(picks.filter(p => on50(p.hit, "sev")).length / picks.length).toFixed(3) }; })(),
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
  const next = await sinceReport(sc, getJSON, now).catch(e => { console.log(`[scorecard] reports since the last storm day failed: ${e.message}`); return null; });
  try { dayReport(sc, cp, RankCore, next); } catch (e) { console.log(`[scorecard] day report failed: ${e.message}`); }
  if (lgDirty) { for (const k of Object.keys(LG).sort().slice(0, -150)) delete LG[k]; writeFileSync("data/learn-grid.json", JSON.stringify(LG)); }
}

// What has been reported since the storm day the report covers (report.json next). A storm day ends at 6 AM Central and its report
// starts at 7 AM, so overnight the newest report is a day behind: on Dec 23, 2026 it said "0 tornadoes" (Dec 21) hours after a
// deadly one near Evadale and Buna, TX. The page shows this at the top. Yesterday if its report is still coming, otherwise today so far.
// Counts are reports, not separate tornadoes. Re-read every 10 minutes; if it can't be read, the last counts are kept with their time.
async function sinceReport(sc, getJSON, now) {
  const dayOf = ms => new Date(ms - 12 * H).toISOString().slice(0, 10), done = Object.entries(sc.days).filter(([, d]) => d.verifiedAt).map(([k]) => k).sort().pop(); if (!done) return null;
  // Yesterday only while its own report is still coming; a day too quiet to get one must not hide what is being reported today.
  const today = dayOf(now), yest = dayOf(now - 24 * H), y = sc.days[yest], due = y && !y.verifiedAt && (y.d1 || y.d2 || y.crowdT?.length || (read("data/timers.json")?.days?.[yest]?.n || 0) >= MIN_TIMERS), key = yest > done && due ? yest : today; if (key <= done) return null;
  const old = read("data/report.json")?.next, same = old && old.date === key ? old : null, start = Date.parse(key + "T12:00:00Z"), end = start + 24 * H, ended = now >= end;
  if (same && same.ended === ended && now - Date.parse(same.asOf) < 10 * 60e3) return same;
  try {
    const gj = await getJSON(`https://mesonet.agron.iastate.edu/geojson/lsr.geojson?sts=${key}T12:00Z&ets=${new Date(Math.min(now, end)).toISOString().slice(0, 16)}Z`);
    const reps = gj.features.map(f => f.properties).filter(isSevere), tor = reps.filter(p => p.typetext === "TORNADO").sort((a, b) => Date.parse(b.valid) - Date.parse(a.valid));
    return { date: key, ended, asOf: new Date(now).toISOString(), tornado: tor.length, severe: reps.length - tor.length, tor: tor.slice(0, 5).map(p => ({ city: p.city, st: p.state, t: Date.parse(p.valid) })) };
  } catch (e) { if (same) return { ...same, ended }; throw e; }
}

// The previous storm day, side by side with what the app said: written to data/report.json for the app's "Yesterday" report.
// Covers the newest verified day: the morning's top 5 and what happened near each, every couplet flagged over 33% (graded when over 50%) and whether a
// tornado followed, every reported tornado and whether the app had flagged that storm, and the storm timers graded that day.
function dayReport(sc, cp, RankCore, next = null) {
  const ent = Object.entries(sc.days).filter(([, d]) => d.verifiedAt).sort((a, b) => a[0] < b[0] ? 1 : -1)[0]; if (!ent) return;
  const [key, day] = ent, start = Date.parse(key + "T12:00:00Z"), end = start + 24 * H, inDay = t => t >= start && t < end;
  // `place` names where the storm was first seen; `lat`/`lon` are where it peaked. When those are 10+ mi apart, also name the peak spot
  // (`peakPlace`/`peakCounty`) so the report can show both instead of pairing one town's name with a marker a county or a state away.
  // A track keeps only its last 12 sightings, so the first-seen spot is rebuilt from the name itself ("8 mi N of Sparkman, AR").
  const towns = read("data/towns.json"), DIRS = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
  const spotOf = (place, near) => { const m = /^(?:(\d+) mi ([NSEW]+) of )?(.+), ([A-Z]{2})$/.exec(place || ""); if (!m) return null;
    // some town names repeat within a state: take the one nearest the storm
    const tw = (towns?.towns || []).filter(t => t[0] === m[3] && t[1] === m[4]).sort((a, b) => near ? RankCore.kmBetween([a[3], a[4]], near) - RankCore.kmBetween([b[3], b[4]], near) : 0)[0]; if (!tw) return null;
    const km = (+m[1] || 0) / 0.621, b = DIRS.indexOf(m[2] || "N") * 22.5 * Math.PI / 180;
    return [tw[3] + km * Math.cos(b) / 111.2, tw[4] + km * Math.sin(b) / (111.2 * Math.cos(tw[3] * Math.PI / 180))]; };
  const flagged = (cp?.tracks || []).filter(tr => isFlag(tr) && inDay(Date.parse(tr.first))).map(tr => { const best = (tr.path || []).reduce((a, b) => (b.p > (a?.p ?? -1) ? b : a), null) || {};
    let pk = towns && best.lat != null ? RankCore.describePlace(towns, best.lat, best.lon) : null, at = spotOf(tr.place, best.lat != null ? [best.lat, best.lon] : null);
    if (pk && (at ? RankCore.kmBetween(at, [best.lat, best.lon]) < 16.1 : pk.place === tr.place)) pk = null;
    return { id: tr.id, place: tr.place, county: tr.county, ...(pk ? { peakPlace: pk.place, peakCounty: pk.county } : {}), first: tr.first, last: tr.last, pmax: tr.pmax, vrot: tr.vrotMax, site: best.site || tr.id.split("-")[0], lat: best.lat, lon: best.lon, t: best.t || tr.first, sightings: (tr.path || []).length, graded: tr.pmax > GRADE_MIN, checked: !!tr.checked, hit: !!tr.hit, nearTorMi: tr.nearTorMi ?? null, warn: tr.warn || null }; })
    .sort((a, b) => (b.hit - a.hit) || b.pmax - a.pmax).slice(0, 12);
  const allFlag = (cp?.tracks || []).filter(isFlag);
  // Why each tornado was or wasn't flagged, in plain terms for the report (the app words each kind):
  //   ahead: flagged 1-60 min before; touchdown: rotation flagged only within minutes of touchdown; weak: radar showed rotation
  //   nearby but below the flag line; none: a radar covering it was watched and showed no rotation; unwatched: no radar covering
  //   it was being scanned; fixed: (from a replay review) radar showed it, the app missed it, and the app has since been fixed.
  // A hand review in data/reviews.json (on main, from replaying the radar) overrides the automatic call.
  const near = (tr, r, lo, hi) => (tr.path || []).some(d => { const dt = r.t - Date.parse(d.t); if (dt < lo || dt > hi) return false;
    const m = tr.mv || [0, 0], h = dt / 3600e3; return RankCore.kmBetween([d.lat + m[1] * h / 111.2, d.lon + m[0] * h / (111.2 * Math.cos(d.lat * Math.PI / 180))], [r.lat, r.lon]) <= 16.1; });
  const reviews = (read("data/reviews.json")?.tornadoes || []).filter(v => v.date === key);
  const watchedNear = r => { const W = cp?.watched || {}, S = cp?.sites || {};
    return [r.t - 60 * 60e3, r.t].some(t => (W[new Date(t).toISOString().slice(0, 13)] || []).some(id => S[id] && RankCore.kmBetween(S[id], [r.lat, r.lon]) <= 230)); };
  const tornadoes = (day.torInfo || []).map(r => {
    const caught = allFlag.some(tr => near(tr, r, -10 * 60e3, 60 * 60e3)), ahead = allFlag.some(tr => near(tr, r, 60e3, 60 * 60e3));
    const rv = reviews.find(v => RankCore.kmBetween([v.lat, v.lon], [r.lat, r.lon]) <= 3 && (!v.t || Math.abs(Date.parse(v.t) - r.t) <= 15 * 60e3));
    const why = rv ? rv.kind : ahead ? "ahead" : caught ? "touchdown" : (cp?.tracks || []).some(tr => near(tr, r, -10 * 60e3, 60 * 60e3)) ? "weak" : !cp?.watched ? "none" : watchedNear(r) ? "none" : "unwatched";
    return { ...r, caught, why, ...(rv?.how ? { how: rv.how } : {}) }; });
  const { d: TD, w: TW } = dayTimers(read("data/timers.json"), Date.parse(key + "T12:00:00Z"), Date.parse(key + "T12:00:00Z") + 24 * 3600e3); // every timer of the day (real arrival times)
  const timers = { graded: TD.n, within10: TD.in10, noshow: TD.noshow, ...(TW?.came ? { came: TW.came, warned: TW.warned } : {}) };
  const whyN = k => TD[k] || 0, whyTxt = ["close", "passed", "faded"].some(whyN) ? `: ${[[whyN("close"), "slid past within 5 mi"], [whyN("passed"), "passed within 15 mi"], [whyN("faded"), "faded or turned well away"]].filter(x => x[0]).map(x => `${x[0]} ${x[1]}`).join(", ")}` : "";
  if (whyTxt) timers.why = { close: whyN("close"), passed: whyN("passed"), faded: whyN("faded") };
  const top = day.d1?.top || [], t1 = top[0], R = day.reports || { severe: 0, tornado: 0 }, fChecked = flagged.filter(f => f.checked && f.graded), fh = fChecked.filter(f => f.hit).length, caughtN = tornadoes.filter(t => t.caught).length;
  // Tornadoes between midnight and 6 AM Central belong to the storm day before (6 AM to 6 AM), but people remember them by the calendar
  // date. Carry them on this report so "0 tornadoes" for Wednesday is never read as "nothing happened Wednesday".
  const cDay = t => new Date(t).toLocaleDateString("en-CA", { timeZone: "America/Chicago" }), prevKey = new Date(start - 24 * H).toISOString().slice(0, 10);
  const earlyTor = (sc.days[prevKey]?.torInfo || []).filter(r => r.t < start && cDay(r.t) === key).sort((a, b) => a.t - b.t).map(r => ({ city: r.city, st: r.st, t: r.t, lat: r.lat, lon: r.lon }));
  const early = earlyTor.length ? { date: prevKey, tor: earlyTor } : null;
  const S = [];
  S.push(R.severe ? `${R.tornado} tornado${R.tornado === 1 ? "" : "es"} and ${R.severe} severe report${R.severe === 1 ? "" : "s"} came in across the country.` : "No severe weather was reported anywhere.");
  if (early) { const where = [...new Set(early.tor.map(r => `${String(r.city || "").replace(/^\d+ [NSEW]+ /i, "").replace(/\b([A-Z])([A-Z]+)/g, (m, a, b) => a + b.toLowerCase())}, ${r.st}`))], dn = d => new Date(d + "T18:00:00Z").toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" });
    S.push(`That count starts at 6 AM: ${early.tor.length} tornado report${early.tor.length === 1 ? "" : "s"} from before 6 AM ${dn(key)} (${where.slice(0, 3).join("; ")}${where.length > 3 ? " and more" : ""}) ${early.tor.length === 1 ? "is" : "are"} counted with ${dn(prevKey)}'s storm day.`); }
  const onT = p => p?.hit?.nearTorMi != null && p.hit.nearTorMi <= 50 && R.tornado, onS = p => p?.hit?.nearSevMi != null && p.hit.nearSevMi <= 50; // on target = within 50 mi
  if (t1?.hit) S.push(onT(t1) ? `The morning's #1 target, ${t1.place}, had a tornado within 50 miles (${t1.hit.nearTorMi} mi).` : top.some(onT) ? `A tornado was reported within 50 miles of a top-5 target, but not the #1 pick (${t1.place}).` : onS(t1) ? `The #1 target, ${t1.place}, had severe weather within 50 miles but no tornado.` : R.severe ? `Nothing severe was reported near the #1 target, ${t1.place}.` : `The #1 target was ${t1.place}; with nothing reported, there was nothing to hit.`);
  else S.push("No morning target board was frozen for this day, so targets weren't graded.");
  if (fChecked.length) S.push(`The app gave ${fChecked.length} rotating storm${fChecked.length === 1 ? "" : "s"} over a 50% tornado chance; a tornado followed ${fh}.`);
  if (tornadoes.length) { const n = w => tornadoes.filter(t => t.why === w).length, T = tornadoes.length, pl = (x, one, many) => `${x} ${x === 1 ? one : many}`, P = [];
    if (n("ahead")) P.push(`${n("ahead")} ${n("ahead") === 1 ? "was" : "were"} flagged before touchdown`);
    if (n("fixed")) P.push(`${n("fixed")} showed rotation the app has since learned to flag`);
    if (n("touchdown")) P.push(`${n("touchdown")} showed rotation only as ${n("touchdown") === 1 ? "it" : "they"} touched down`);
    if (n("weak")) P.push(`${n("weak")} showed only weak rotation nearby`);
    if (n("none")) P.push(`${n("none")} showed no rotation on radar beforehand`);
    if (n("unwatched")) P.push(`${n("unwatched")} ${n("unwatched") === 1 ? "was" : "were"} on a radar the app wasn't watching`);
    S.push(`Of ${pl(T, "reported tornado", "reported tornadoes")}, ${P.length > 1 ? P.slice(0, -1).join(", ") + " and " + P[P.length - 1] : P[0]}.`); }
  if (timers.graded) S.push(`Storm arrival times landed within 10 minutes ${timers.within10} of ${timers.graded} times${timers.noshow ? ` (${timers.noshow} storm${timers.noshow === 1 ? "" : "s"} never arrived${whyTxt})` : ""}.${timers.came ? ` Of the ${timers.came} that came, ${timers.warned} waited for the countdown (arrived after it ended, or within 2 minutes of its end).` : ""}`);
  writeFileSync("data/report.json", JSON.stringify({ date: key, next, ...(early ? { early } : {}), final: !!day.final, verifiedAt: day.verifiedAt, card: day.report || null, reports: R, summary: S.join(" "),
    targets: top.slice(0, 5).map(p => ({ rank: p.rank, place: p.place, county: p.county, lat: p.lat, lon: p.lon, score: p.overall, tor: p.tor, time: p.time, hit: p.hit || null, dest: p.dest || null, timing: p.timing || null })), baseline: day.d1?.baseline || null, flagged, tornadoes, severe: day.sevInfo || [], timers }));
}

// Grade one storm day (12Z to 12Z) out of 100, from up to three parts (a part with nothing to judge is left out):
//  - Targets (40): credit when a tornado (or at least severe weather) happened near the morning #1 / top 5; a quiet target costs nothing.
//  - Storm timers (20): arrival times. Warned in time (20): did storms wait for the countdown. Together: the Safety grade.
//    Rotation flags and tornadoes flagged are listed for the record, not graded.
// A 85+, B 70+, C 55+, D 40+, F below.
// How close is close. Each graded item scores from -1 (a clear miss) to +1 (spot on); a miss takes points away.
// A target is a chance, not a promise: a pick with no tornado nearby scores 0 (it costs nothing), and one that verifies earns credit,
// a little more the rarer a tornado was for a random spot in the same risk area.
// Judged as a chaser would: within 50 mi you can still drive to an approaching supercell, so that is on target; 75 mi is close and 100 mi near.
export const ON_TARGET_MI = 50;
const destScore = mi => mi == null ? 0 : mi <= ON_TARGET_MI ? 1 : mi <= 75 ? 0.6 : mi <= 100 ? 0.2 : 0;
const destWord = mi => mi == null ? "quiet" : mi <= ON_TARGET_MI ? "on target" : mi <= 75 ? "close" : mi <= 100 ? "near" : "quiet";
// Credit only: a tornado that forms hours early or late is nature, not a bad call (no one can say exactly when one will form),
// so timing adds points when the peak hour was close and never takes any away.
const timeScore = h => h <= 1 ? 1 : h <= 2 ? 0.5 : h <= 3 ? 0.2 : 0;
// A day's storm timers: the running totals saved as each one was graded (timers.json days, scripts/truth.mjs addTally), or the
// ones still in the list, whichever covers more. The list keeps only the newest 400, so on a busy day most were trimmed by grading time.
function dayTimers(tm, start, end) {
  const T = truth(tm?.done), fromList = tallyOf((tm?.done || []).filter(p => p.made >= start && p.made < end), T), D = tm?.days?.[new Date(start).toISOString().slice(0, 10)];
  // Warned in time needs came/warned, which the running totals only have from Dec 16 2026 on: take whichever source has more arrivals.
  const W = [D, fromList].filter(x => x && x.came != null).sort((a, b) => b.came - a.came)[0];
  return { d: D && D.n >= fromList.n ? D : fromList, w: W, T };
}
// Timer scores (timerScore) and real arrival times (truth) live in scripts/truth.mjs, shared with the learning code.
function reportCard(key, day, cp, RankCore) {
  const start = Date.parse(key + "T12:00:00Z"), end = start + 24 * 3600e3, parts = [], lines = [];
  const t = day.d1, top = t && t.top[0], picks = t ? t.top.slice(0, 5).filter(p => p.hit) : [], W = [1, 1, 1, 1, 1];
  const anyTor = (day.reports?.tornado || 0) > 0, anySev = (day.reports?.severe || 0) > 0, part = (name, avg, max) => parts.push({ name, pts: Math.round(max * avg), max });
  const signed = v => (v > 0 ? "+" : "") + v.toFixed(1);
  const pp = () => { const q = parts[parts.length - 1]; return `${q.pts > 0 ? "+" : q.pts < 0 ? "−" : ""}${Math.abs(q.pts)} of ${q.max} points`; }; // what the part just graded added or took away
  if (picks.length) {
    if (anySev) {
      // Destination: distance from each pick to the nearest tornado (or, on a day with no tornadoes, the nearest severe report).
      const dist = p => anyTor ? p.hit.nearTorMi : p.hit.nearSevMi, best = picks.reduce((a, p) => destScore(dist(p)) > destScore(dist(a)) ? p : a, picks[0]), avg = 0.6 * destScore(dist(top)) + 0.4 * destScore(dist(best)); // 60% the #1 pick, 40% the best of the top 5
      // Judged against chance: a hit counts fully when a random spot in the same risk area rarely had one within 50 mi, and for
      // less when most of the area did (on a big outbreak almost any pick lands near a tornado). chance = that random-spot rate.
      const chance = t.baseline ? (anyTor ? t.baseline.tor50 : t.baseline.sev50) : null, rare = chance == null ? 1 : Math.max(0.4, Math.min(1.25, 1.25 - chance));
      for (const p of picks) { p.dest = { mi: dist(p), score: destScore(dist(p)), word: destWord(dist(p)), of: anyTor ? "tornado" : "severe report" }; }
      const where = `#1 ${top.place} was ${dist(top) == null ? "nowhere near any report" : `${dist(top)} mi from the nearest ${anyTor ? "tornado" : "severe report"}`} (${destWord(dist(top))}, ${signed(destScore(dist(top)))}). ` +
        `Top 5: ${picks.map(p => `#${p.rank} ${p.dest.mi == null ? "none" : p.dest.mi + " mi"}`).join(", ")}.`, base = chance != null ? ` A random spot in the same risk area had a ${Math.round(chance * 100)}% chance of a ${anyTor ? "tornado" : "severe report"} within 50 mi, so a hit ${chance >= 0.5 ? "was likely anyway and counts for less" : chance >= 0.25 ? "counts for a bit less than full" : "was hard to get and counts in full"}.` : "";
      if (avg > 0) { // only counts toward the grade when a pick verified, so a quiet target never pulls the day down
        part("Destination", Math.min(1, avg * rare), 40);
        lines.push(`Destination (${pp()}): ${where} Within 50 mi is on target (+1, close enough to drive to the storm), 75 mi close (+0.6), 100 mi near (+0.2); a pick with nothing nearby scores 0, since a target is a chance, not a promise. The #1 pick is 60% of this part and the best of the top 5 is 40%${best !== top && destScore(dist(best)) > destScore(dist(top)) ? ` (best was #${best.rank}, ${destWord(dist(best))})` : ""}.${base}`);
      } else lines.push(`Destination (not graded): ${where} No ${anyTor ? "tornado" : "severe report"} came within 100 mi of a top-5 pick. That isn't held against the board: a target is a chance, not a promise.${base}`);
      // Timing: for picks that had an event within 50 mi, how far the predicted peak hour was from when it happened.
      const timed = picks.map((p, i) => { const mi = dist(p), tt = anyTor ? p.hit.nearTorT : p.hit.nearSevT; if (mi == null || mi > 50 || !tt || !p.time) return null; const h = Math.abs(tt - Date.parse(p.time)) / 3600e3; p.timing = { hours: +h.toFixed(1), score: timeScore(h) }; return { p, w: W[i], h, mi }; }).filter(Boolean);
      if (timed.length) { const lead = timed.find(x => x.p === top) || timed.reduce((a, x) => x.mi < a.mi ? x : a); // judged on #1 when it had an event nearby, otherwise on the pick that was closest
        const tl = timed.map(x => `#${x.p.rank} peak was ${x.h < 0.25 ? "right on" : `${x.h.toFixed(1)} h off`}`).join(", ");
        if (timeScore(lead.h) > 0) { part("Timing", timeScore(lead.h), 20);
          lines.push(`Timing (${pp()}): ${tl}. Within 1 hour is spot on (+1), 2 hours good (+0.5), 3 hours fair (+0.2).`); }
        else lines.push(`Timing (not graded): ${tl}. Tornadoes can form hours before or after the expected peak, and no one can say exactly when one will, so an early or late one isn't held against the board.`); }
    } else lines.push("Targets: a quiet day everywhere, so destination and timing aren't graded.");
  }
  // Storm timers made that day: arrival time accuracy. A storm that never arrived is a full miss.
  // Graded against the real arrival (scripts/truth.mjs): the radar's own scans where read, else the mosaic time less its usual delay.
  // A call shown as a window (medium or low confidence) is graded on the window people saw; a high-confidence call on its single time.
  // Every timer of the day counts (dayTimers). A grade never drops to fewer timers than it was already given: once a day's timers
  // have left the list (older days, or grades from before the running totals), the grade already given is kept.
  const tm = read("data/timers.json"), { d: TD, w: TW, T } = dayTimers(tm, start, end);
  const prev = day.report?.parts?.find(q => q.name === "Storm timers"), pl = (day.report?.lines || []).find(l => l.startsWith("Storm timers"));
  const prevN = prev ? (prev.n ?? +(pl?.match(/\): (\d+) graded/)?.[1] || 0)) : 0;
  const fresh = !!(TD.n >= MIN_TIMERS && TD.n >= prevN);
  if (fresh) {
    part("Storm timers", TD.sw / TD.w, 20); parts[parts.length - 1].n = TD.n;
    lines.push(`Storm timers (${pp()}): ${TD.n} graded against when storms really arrived (${T.lag.active ? `the radars' own scans, or the mosaic time less its usual ${T.lag.min} min delay` : "the radar mosaic"}); ${TD.on} spot on, ${TD.miss} missed (more than 10 min off, outside the window shown, or the storm never arrived). A single time: within 3 min scores +1, 5 min +0.7, 10 min +0.3, 20 min −0.5, worse −1. ${TD.nw ? `${TD.nw} were shown as a window: inside it scores +1 for a window of 6 min or less, down to +0.25 for one over 30 min wide; within 3 min of an edge 0, within 10 min −0.5, farther −1. ` : ""}A storm that fell apart or turned before arriving −0.5. High-confidence calls count 1.5 times, low-confidence calls half (${TD.high} high, ${TD.medium} medium, ${TD.low} low today).${TD.high ? ` High-confidence calls landed within 10 minutes ${TD.hiIn10} of ${TD.high} times.` : ""}`); }
  else if (prev && prevN >= MIN_TIMERS) { parts.push(prev); if (pl) lines.push(pl); }
  else if (TD.n || prev) lines.push(`Storm timers (not graded): only ${Math.max(TD.n, prevN)} timer${Math.max(TD.n, prevN) === 1 ? " was" : "s were"} graded this day${prev ? " by the time its grade was set (the rest had been trimmed before Dec 16, 2026)" : ""}, too few to grade (${MIN_TIMERS} needed).`);
  // Warned in time (the other half of the Safety grade): of the storms that came, the share that got there no sooner than 2 minutes
  // before the countdown ended, so people had their warning. Precision is graded above; this is whether the warning came first.
  // Storms that never came are left out here (they cost points above). Same rule: never re-graded on fewer storms than before,
  // and only given when the timers above were graded from the day's full set (fresh), so an older day whose timers were trimmed
  // isn't half-graded on a few leftovers.
  const prevW = day.report?.parts?.find(q => q.name === "Warned in time"), plW = (day.report?.lines || []).find(l => l.startsWith("Warned in time"));
  if (fresh && TW?.came && TW.came >= (prevW?.n || 0)) {
    part("Warned in time", TW.warned / TW.came, 20); parts[parts.length - 1].n = TW.came;
    lines.push(`Warned in time (${pp()}): of ${TW.came} storm${TW.came === 1 ? "" : "s"} that came, ${TW.warned} got there after the countdown ended or within 2 minutes of its end, so people had their warning first; ${TW.came - TW.warned} beat it by more. Points are the share warned in time. This grades the warning, not how precise the time was (that's the part above).`); }
  else if (prevW && (prevW.n || 0) >= MIN_TIMERS) { parts.push(prevW); if (plW) lines.push(plW); }
  const tracks = (cp?.tracks || []).filter(tr => tr.checked && tr.pmax > GRADE_MIN && Date.parse(tr.first) >= start && Date.parse(tr.first) < end); // graded couplets only (over 50%)
  // Rotation flags are flags, not graded. A tornado the radar never showed rotation for (Dec 4, 2026: the Georgia tornadoes
  // had no couplet in the velocity data, and Clinton MS had none before its warning) would sink the grade whatever the app
  // did, so flags are reported here for the record but add or take away no points. Their track record still teaches the app.
  if (tracks.length) { const hits = tracks.filter(tr => tr.hit).length, avg = tracks.reduce((s2, tr) => s2 + tr.pmax, 0) / tracks.length;
    lines.push(`Rotation flags (not graded): ${tracks.length} given over 50%, at an average ${Math.round(avg * 100)}% chance; a tornado followed ${hits}.`); }
  const reps = day.torReps || [];
  if (reps.length && cp?.tracks) {
    const flagAt = ([lat, lon, rt], lo, hi) => cp.tracks.filter(isFlag).some(tr => (tr.path || []).some(d => { const dt = rt - Date.parse(d.t); if (dt < lo || dt > hi) return false;
      const m = tr.mv || [0, 0], h = dt / 3600e3, pos = [d.lat + m[1] * h / 111.2, d.lon + m[0] * h / (111.2 * Math.cos(d.lat * Math.PI / 180))];
      return RankCore.kmBetween(pos, [lat, lon]) <= 16.1; }));
    const caught = reps.filter(r => flagAt(r, -10 * 60e3, 60 * 60e3)).length, ahead = reps.filter(r => flagAt(r, 60e3, 60 * 60e3)).length;
    lines.push(`Tornadoes flagged (not graded): ${reps.length} reported; ${caught} had rotation flagged within 10 mi${ahead < caught ? ` (${ahead} of them before touchdown)` : " before touchdown"}. A tornado the radar showed no rotation for can't be flagged, so this is a record, not part of the grade.`);
  }
  // Two grades, because they answer to different people: Chase (targets: destination and timing) for chasers, Safety (storm
  // timers) for people at home. Each runs from its parts' points over their maximum, floored at 0; "–" when it had nothing to grade.
  const gradeOf = ps => { if (!ps.length) return { grade: "–", score: null, parts: ps };
    const score = Math.max(0, Math.round(100 * ps.reduce((s2, p) => s2 + p.pts, 0) / ps.reduce((s2, p) => s2 + p.max, 0)));
    return { grade: score >= 85 ? "A" : score >= 70 ? "B" : score >= 55 ? "C" : score >= 40 ? "D" : "F", score, parts: ps }; };
  const chase = gradeOf(parts.filter(p => p.name === "Destination" || p.name === "Timing")), safety = gradeOf(parts.filter(p => p.name === "Storm timers" || p.name === "Warned in time"));
  if (chase.score != null) lines.push(`Chase grade: ${chase.grade} (${chase.score} of 100), from where and when the morning targets verified.`);
  else lines.push("Chase grade: not graded (no tornado or severe report came near the morning targets, or no board was frozen).");
  if (safety.score != null) lines.push(`Safety grade: ${safety.grade} (${safety.score} of 100), from how close the storm timers were${parts.some(p => p.name === "Warned in time") ? " and whether storms waited for the countdown" : ""}.`);
  // grade/score stay the Chase grade, so anything that shows a single grade shows the one about targets.
  return { grade: chase.grade, score: chase.score, chase, safety, parts, lines, top: top ? top.place : null };
}
