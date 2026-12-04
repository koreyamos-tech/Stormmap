// Scorecard: an honest track record for the target board.
//
// 1) Freeze: the Day 1 list is frozen once around midday (first run between 16Z and 20Z, about 10 AM–2 PM Central),
//    and the Day 2 list is frozen the first time it exists before its day starts. Frozen picks never change.
// 2) Verify: after the convective day ends (12Z next morning) plus 6 hours, count NWS storm reports within 25 mi
//    of each frozen pick. Checked again at +30 hours to catch late reports, then marked final.
// 3) Baseline: the same check on every grid point in the risk area the board scanned, so a hit rate can be
//    compared with "a random spot in the same SPC risk area".
import { readFileSync, writeFileSync } from "node:fs";

const FILE = "data/scorecard.json";
const RADIUS_KM = 40.2; // 25 miles
const H = 3600e3;

const read = f => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };
const dateOf = iso => iso.slice(0, 10); // convective day = UTC date of its 12Z start

function picksFrom(t, RankCore, now) {
  const cands = (t.cands || []).map(p => RankCore.finalize({ ...p }, now));
  const slim = (p, rank) => ({ rank, place: p.place, county: p.county, lat: +p.lat.toFixed(2), lon: +p.lon.toFixed(2),
    time: p.time, overall: +p.overall.toFixed(1), real: p.real ? p.real.overall : null, tor: p.tor ? p.tor.any : null, ef2: p.tor ? p.tor.sig2 : null, src: p.src || "hrrr" });
  const top = RankCore.pickBy(cands, "overall").map((p, i) => slim(p, i + 1));
  const realTop = RankCore.pickBy(cands, "real")[0];
  return { issue: t.issue, frozenAt: new Date(now).toISOString(), window: t.window, top, real1: realTop ? slim(realTop, 1) : null, grid: t.grid || [] };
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

  // Freeze Day 1 around midday.
  if (d1 && !d1.none && d1.window?.[0]) {
    const start = new Date(d1.window[0]).getTime(), key = dateOf(d1.window[0]), hr = new Date(now).getUTCHours();
    const day = sc.days[key] ||= {};
    if (!day.d1 && now > start && now < start + 12 * H && hr >= 16 && hr < 20) { day.d1 = picksFrom(d1, RankCore, now); console.log(`[scorecard] froze Day 1 for ${key}`); }
  }
  // Freeze Day 2 before its day starts.
  if (d2 && !d2.none && d2.window?.[0]) {
    const start = new Date(d2.window[0]).getTime(), key = dateOf(d2.window[0]);
    const day = sc.days[key] ||= {};
    if (!day.d2 && now < start) { day.d2 = picksFrom(d2, RankCore, now); console.log(`[scorecard] froze Day 2 for ${key}`); }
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
      reps = gj.features.map(f => f.properties).filter(isSevere).map(p => ({ tor: p.typetext === "TORNADO", lat: p.lat, lon: p.lon }));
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
      if (s.real1) s.real1.hit = check(s.real1.lat, s.real1.lon);
      if (s.grid.length) { const g = s.grid.map(([a, b]) => check(a, b));
        s.baseline = { n: g.length, tor: +(g.filter(x => x.tor).length / g.length).toFixed(3), sev: +(g.filter(x => x.sev).length / g.length).toFixed(3) }; }
    };
    verifySet(day.d1); verifySet(day.d2);
    day.reports = { severe: reps.length, tornado: reps.filter(r => r.tor).length };
    day.verifiedAt = new Date(now).toISOString(); day.final = final;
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
    d1top: tally(s => s.top[0]), d1top3: (() => { // any of the top 3
      const rows = done.map(([, d]) => d.d1).filter(s => s && s.top.length); const n = rows.length; if (!n) return null;
      return { n, tor: +(rows.filter(s => s.top.slice(0, 3).some(p => p.hit.tor)).length / n).toFixed(3), sev: +(rows.filter(s => s.top.slice(0, 3).some(p => p.hit.sev)).length / n).toFixed(3) }; })(),
    d1real: tally(s => s.real1),
    d2top: (() => { const rows = done.map(([, d]) => d.d2).filter(s => s && s.top[0]); const n = rows.length; if (!n) return null;
      return { n, tor: +(rows.filter(s => s.top[0].hit.tor).length / n).toFixed(3), sev: +(rows.filter(s => s.top[0].hit.sev).length / n).toFixed(3) }; })()
  };
  sc.recent = Object.entries(sc.days).sort((a, b) => a[0] < b[0] ? 1 : -1).slice(0, 14).map(([date, d]) => ({
    date, final: !!d.final, verified: !!d.verifiedAt, reports: d.reports || null,
    d1: d.d1 ? { top: d.d1.top.slice(0, 3).map(({ grid, ...p }) => p), real1: d.d1.real1, baseline: d.d1.baseline || null } : null,
    d2: d.d2 ? { top1: d.d2.top[0] || null, baseline: d.d2.baseline || null } : null }));
  writeFileSync(FILE, JSON.stringify(sc));
}
