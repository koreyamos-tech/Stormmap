// Target ranking shared by the web page and the GitHub Actions job (scripts/build-targets.mjs).
// No DOM here: everything comes in through arguments.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.RankCore = factory();
})(typeof self !== "undefined" ? self : this, function () {
  const METEO = "https://api.open-meteo.com/v1/forecast";
  const CAT_SCORE = {2: 0.5, 3: 2, 4: 4, 5: 6, 6: 8, 8: 10};
  const HRLY = ["cape","convective_inhibition","dew_point_2m","wind_speed_10m","wind_direction_10m","wind_speed_850hPa","wind_direction_850hPa","wind_speed_500hPa","wind_direction_500hPa"];
  const MAX_POINTS = 150, CHUNK = 75, HOURS = 12;

  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  function inRing(x, y, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i], [xj, yj] = ring[j];
      if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi)) inside = !inside;
    }
    return inside;
  }
  function inPoly(x, y, c) { if (!inRing(x, y, c[0])) return false; for (let k = 1; k < c.length; k++) if (inRing(x, y, c[k])) return false; return true; }
  function inGeom(x, y, g) {
    if (!g) return false;
    if (g.type === "Polygon") return inPoly(x, y, g.coordinates);
    if (g.type === "MultiPolygon") return g.coordinates.some(p => inPoly(x, y, p));
    return false;
  }
  function bbox(features) {
    const b = [180, 90, -180, -90];
    const walk = c => { if (typeof c[0] === "number") { b[0] = Math.min(b[0], c[0]); b[1] = Math.min(b[1], c[1]); b[2] = Math.max(b[2], c[0]); b[3] = Math.max(b[3], c[1]); } else c.forEach(walk); };
    features.forEach(f => walk(f.geometry.coordinates));
    return b;
  }
  function kmBetween(a, b) {
    const R = 6371, t = Math.PI / 180, dLat = (b[0] - a[0]) * t, dLon = (b[1] - a[1]) * t;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * t) * Math.cos(b[0] * t) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }
  const uv = (s, d) => [-s * Math.sin(d * Math.PI / 180), -s * Math.cos(d * Math.PI / 180)];
  const COMPASS = ["N","NNE","NE","ENE","E","ESE","SE","SSE","S","SSW","SW","WSW","W","WNW","NW","NNW"];
  const toward = (u, v) => COMPASS[Math.round(((Math.atan2(u, v) * 180 / Math.PI) + 360) % 360 / 22.5) % 16];

  // Nearest town from the bundled US places list (data/towns.json), e.g. "8 mi SW of Winnfield, LA" + "Winn Parish".
  function bearing(a, b) {
    const t = Math.PI / 180, y = Math.sin((b[1] - a[1]) * t) * Math.cos(b[0] * t);
    const x = Math.cos(a[0] * t) * Math.sin(b[0] * t) - Math.sin(a[0] * t) * Math.cos(b[0] * t) * Math.cos((b[1] - a[1]) * t);
    return (Math.atan2(y, x) / t + 360) % 360;
  }
  function countyLabel(name, st) {
    if (!name) return "";
    if (/(County|Parish|Borough)$/i.test(name)) return name;
    return name + (st === "LA" ? " Parish" : " County");
  }
  function describePlace(towns, lat, lon) {
    if (!towns || !towns.towns) return {place: `${lat.toFixed(2)}, ${lon.toFixed(2)}`, county: ""};
    let best = null, bd = Infinity;
    for (const t of towns.towns) {
      const dLat = t[3] - lat, dLon = (t[4] - lon) * Math.cos(lat * Math.PI / 180), d = dLat * dLat + dLon * dLon;
      if (d < bd) { bd = d; best = t; }
    }
    const km = kmBetween([best[3], best[4]], [lat, lon]), mi = Math.round(km * 0.621);
    const dir = COMPASS[Math.round(bearing([best[3], best[4]], [lat, lon]) / 22.5) % 16];
    const place = mi < 3 ? `${best[0]}, ${best[1]}` : `${mi} mi ${dir} of ${best[0]}, ${best[1]}`;
    return {place, county: `${countyLabel(towns.counties[best[2]], best[1])}, ${best[1]}`};
  }

  // Day 3 has no tornado lines, only "any severe" odds: estimate tornado odds as ~20% of that (5→1, 15→3, 30→6).
  function spcAt(cat, torn, lon, lat, prob) {
    let dn = 0, tp = 0, sig = false;
    for (const f of cat.features) if (f.properties.DN > dn && inGeom(lon, lat, f.geometry)) dn = f.properties.DN;
    if (!torn && prob) {
      let sv = 0;
      for (const f of prob.features) { if (!inGeom(lon, lat, f.geometry)) continue;
        if (f.properties.LABEL === "SIGN") sig = true; else { const v = parseFloat(f.properties.LABEL); if (!isNaN(v)) sv = Math.max(sv, v < 1 ? v * 100 : v); } }
      return {dn, tp: Math.round(sv * 0.2), sig, sevP: Math.round(sv), tpEst: true};
    }
    for (const f of (torn ? torn.features : [])) {
      if (!inGeom(lon, lat, f.geometry)) continue;
      if (f.properties.LABEL === "SIGN") sig = true;
      else { const v = parseFloat(f.properties.LABEL); if (!isNaN(v)) tp = Math.max(tp, v < 1 ? v * 100 : v); }
    }
    return {dn, tp: Math.round(tp), sig};
  }

  // ---------- the pick formula from past years ----------
  // Fitted on 1,538 days with a severe risk (Jan 2021 - Dec 2026, 125,687 spots; branch past-years-study): SPC's risk level, SPC's tornado odds,
  // the environment score above, and how strongly the HRRR's own simulated storms rotate low down (0-3 km) within 25 miles. Tested on years it
  // hadn't seen, its #1 pick had a tornado within 25 miles on 9% of days (6% for the old formula) and severe weather on 39% (34%).
  // tor and sev: chance of a tornado / any severe report within 25 miles, as [start, risk level, ln(1 + SPC tornado %), environment, ln(1 + rotation)].
  // map turns the mix of the two into the 0-10 score people know, so an 8 is as rare as it always was. oldOdds: over the same days, tornadoes
  // came about twice as often near the old formula's picks as its odds said, so where that formula is still used its odds are raised.
  const PAST = { days: 1538, tor: [-6.3984, 0.0468, 1.2976, 0.0401, 0.382], sev: [-3.6055, 0.5044, -0.1688, 0.0135, 0.3081], wt: 0.7, oldOdds: 1.6,
    map: [[-5.19, 0.5], [-4.88, 1], [-4.42, 1.8], [-4.07, 2.52], [-3.66, 3.41], [-3.02, 4.36], [-2.58, 5.09], [-1.99, 6.04], [-1.55, 6.77], [-0.94, 7.93], [-0.35, 9.11], [0.22, 9.67], [1.39, 9.9]] };
  function pastScore(p, uh) {
    const x = [1, CAT_SCORE[p.dn] || 0, Math.log1p(p.tp || 0), p.env || 0, Math.log1p(Math.max(0, uh))], dot = w => w.reduce((s, v, i) => s + v * x[i], 0), t = dot(PAST.tor);
    return { score: lerp(PAST.map.map(m => m[0]), PAST.map.map(m => m[1]), PAST.wt * t + (1 - PAST.wt) * dot(PAST.sev)), torP: 1 / (1 + Math.exp(-t)) };
  }
  // Simulated rotation (m2/s2) at a spot from data/storms.json (scripts/storms.py), or null outside it. stormsOK: complete, and recent enough to use.
  const grid = S => { if (!S._b) { let b = null; try { b = Uint8Array.from(atob(S.uh), c => c.charCodeAt(0)); } catch { } if (!b || !(b.length > 0) || b.length !== S.ny * S.nx || !(S.d > 0) || !isFinite(S.la0) || !isFinite(S.lo0)) b = []; Object.defineProperty(S, "_b", { value: b, enumerable: false }); } return S._b; };
  const stormsOK = (S, now) => !!(S && S.uh && now - Date.parse(S.made) < 7 * 3600e3 && now - Date.parse(S.made) > -3600e3 && now - Date.parse(S.run) < 15 * 3600e3 && grid(S).length);
  function stormAt(S, lat, lon) {
    const b = grid(S), y = Math.round((lat - S.la0) / S.d), x = Math.round((lon - S.lo0) / S.d);
    return y < 0 || x < 0 || y >= S.ny || x >= S.nx ? null : Math.exp(b[y * S.nx + x] / 40) - 1;
  }

  // ---------- learning: corrections fitted from verified storm days (scripts/learn.mjs -> data/learn.json) ----------
  let LEARN = null;
  function setLearn(l) { LEARN = l && l.v === 1 ? l : null; }
  const getLearn = () => LEARN;
  // The raw ingredients the ranking learns from, for a candidate or a saved grid row.
  function learnFeats(p) { return { cat: CAT_SCORE[p.dn] || 0, tp: p.tp || 0, env: p.env || 0, lsh: p.lsh || 0, dsh: p.dsh || 0, cape: Math.min(p.cape || 0, 4000), watch: p.inTorWatch ? 1 : 0 }; }
  // Score points to add or take away, by ingredient. Zero until the fit beats the original formula on held-out storm days.
  function learnDelta(p) {
    const r = LEARN && LEARN.rank; if (!r || !r.active || (r.f || 1) !== (p.torP != null ? 2 : 1)) return { d: 0, parts: [] }; // fitted on the same formula only
    const x = learnFeats(p), parts = [];
    for (const f of r.feats) { const d = f.w * (x[f.k] - f.mean) / f.sd / Math.max(r.b, 0.15) * r.trust; if (Math.abs(d) >= 0.05) parts.push({ name: f.name, d: +d.toFixed(2) }); }
    const d = clamp(parts.reduce((s, q) => s + q.d, 0), -r.cap, r.cap);
    return { d: +d.toFixed(2), parts: parts.sort((a, b) => Math.abs(b.d) - Math.abs(a.d)) };
  }
  // Couplet tornado chance corrected by how often tornadoes really followed couplets like it.
  function calCouplet(p) {
    const c = LEARN && LEARN.couplet; if (!c || !c.active || !c.map || c.map.length < 2) return p;
    const m = c.map; if (p <= m[0][0]) return m[0][1];
    for (let i = 1; i < m.length; i++) if (p <= m[i][0]) return m[i - 1][1] + (m[i][1] - m[i - 1][1]) * (p - m[i - 1][0]) / (m[i][0] - m[i - 1][0]);
    return m[m.length - 1][1];
  }

  function evalHour(h, i) {
    const cape = h.cape[i], cin = Math.abs(h.convective_inhibition[i] ?? 0), td = h.dew_point_2m[i];
    if ([cape, td, h.wind_speed_10m[i], h.wind_speed_850hPa[i], h.wind_speed_500hPa[i]].some(v => v == null)) return null;
    const s = uv(h.wind_speed_10m[i], h.wind_direction_10m[i]), m = uv(h.wind_speed_850hPa[i], h.wind_direction_850hPa[i]), u = uv(h.wind_speed_500hPa[i], h.wind_direction_500hPa[i]);
    const dsh = Math.hypot(u[0] - s[0], u[1] - s[1]), lsh = Math.hypot(m[0] - s[0], m[1] - s[1]);
    const tdF = td * 9 / 5 + 32;
    const capeT = clamp(cape / 1500, 0, 2), dshT = dsh < 20 ? 0 : clamp((dsh - 10) / 30, 0, 1.5), lshT = clamp(lsh / 25, 0, 1.5);
    const moistT = clamp((tdF - 55) / 10, 0, 1), cinT = cin > 200 ? 0.1 : cin > 100 ? 0.5 : cin > 50 ? 0.8 : 1;
    const comp = capeT * dshT * (0.5 + 0.5 * lshT) * moistT * cinT;
    // Bunkers-style right mover: mean of sfc/850/500 wind + 15 kt right of the shear vector
    const mean = [(s[0] + m[0] + u[0]) / 3, (s[1] + m[1] + u[1]) / 3], sv = [u[0] - s[0], u[1] - s[1]], sl = Math.hypot(...sv) || 1;
    const rm = [mean[0] + 15 * sv[1] / sl, mean[1] - 15 * sv[0] / sl];
    return {cape, cin, tdF, dsh, lsh, comp, env: 10 * (1 - Math.exp(-comp)), rmSpd: Math.hypot(...rm), rmDir: toward(rm[0], rm[1])};
  }

  // Notes carry times as {t:ISO} tokens so each viewer sees them in their own time zone.
  function photoScore(p, d) {
    const h = d.hourly, peak = new Date(p.time).getTime();
    const k = h.time.findIndex(t => new Date(t + "Z").getTime() === peak); if (k < 0) return null;
    const T = h.temperature_2m[k], Td = h.dew_point_2m[k], low = h.cloud_cover_low[k] ?? 0, vis = h.visibility[k];
    const sunsets = (d.daily?.sunset || []).map(x => new Date(x + "Z"));
    const ss = sunsets.sort((a, b) => Math.abs(a - peak) - Math.abs(b - peak))[0];
    const mins = ss ? (ss - peak) / 60000 : 300, at = ss ? `{t:${ss.toISOString()}}` : "";
    const notes = []; let light, mode = "day";
    if (mins >= 0 && mins <= 90) { light = 10; mode = "golden"; notes.push(`Golden-hour light: storms peak about ${Math.round(mins)} min before sunset (${at})`); }
    else if (mins > 90 && mins <= 180) { light = 8; notes.push(`Late-day light, sunset at ${at}`); }
    else if (mins > 180) { light = 6.5; notes.push("Midday light: flat and harsh, so go for structure over color"); }
    else if (mins >= -45) { light = 8; mode = "blue"; notes.push(`Blue hour: just after sunset (${at}), so bring a tripod`); }
    else { mode = "night"; light = clamp(p.cape / 400, 2, 9); notes.push(p.cape >= 1500 ? "After dark: strong instability means good lightning shots" : "After dark: expect limited lightning, so shoot only from a safe spot"); }
    const lcl = 125 * (T - Td); let struct;
    if (lcl < 500) { struct = 3; notes.push(`Very low bases (~${Math.round(lcl)} m): rain-wrapped, hard to see`); }
    else if (lcl < 900) { struct = 5.5; notes.push(`Low bases (~${Math.round(lcl)} m): good for tornadoes, but structure gets murky`); }
    else if (lcl <= 1800) { struct = 9; notes.push(`Bases near ${Math.round(lcl)} m: structure should be visible and photogenic`); }
    else if (lcl <= 2500) { struct = 7.5; notes.push(`High bases (~${Math.round(lcl)} m): stacked-plate structure likely, fewer tornadoes`); }
    else { struct = 5; notes.push(`Very high bases (~${Math.round(lcl)} m): dusty outflow, not much to frame`); }
    const clouds = clamp(10 - low / 11, 2, 10);
    if (low >= 60) notes.push(`${Math.round(low)}% low cloud: scud and stratus may hide the storm`);
    else if (low <= 20) notes.push("Clear low levels: open view to the storm");
    const speed = p.rmSpd <= 20 ? 10 : p.rmSpd <= 30 ? 8 : p.rmSpd <= 40 ? 6 : 4;
    if (p.rmSpd > 35) notes.push(`Fast storms (${Math.round(p.rmSpd)} kt): little time to set up a shot`);
    const haze = vis != null && vis < 5000 ? 1.5 : 0;
    if (haze) notes.push(`Hazy (${(vis / 1609).toFixed(1)} mi visibility)`);
    const w = mode === "night" ? [0.55, 0.15, 0.15, 0.15] : [0.35, 0.3, 0.2, 0.15];
    const score = clamp(w[0] * light + w[1] * struct + w[2] * clouds + w[3] * speed - haze, 0, 10);
    const tag = mode === "golden" ? "golden hour" : mode === "blue" ? "blue hour" : mode === "night" ? "lightning" : lcl >= 900 && lcl <= 2500 ? "structure" : "daylight";
    return {score, notes, tag, lcl: Math.round(lcl)};
  }

  // ---------- hodograph from the HRRR wind profile ----------
  const PLEVELS = [1000, 975, 950, 925, 900, 850, 800, 700, 600, 500, 400, 300, 250];
  const PROFILE_VARS = ["wind_speed_10m", "wind_direction_10m", ...PLEVELS.flatMap(l => [`wind_speed_${l}hPa`, `wind_direction_${l}hPa`, `geopotential_height_${l}hPa`])];
  // Returns winds (kt) by height above ground (km), interpolated every 250 m up to 10 km, plus shear, SRH and Bunkers storm motion.
  function hodograph(d, peakMs) {
    const h = d.hourly, k = h.time.findIndex(t => new Date(t + "Z").getTime() === peakMs); if (k < 0) return null;
    const elev = d.elevation || 0, raw = [];
    if (h.wind_speed_10m[k] != null) raw.push([0.01, ...uv(h.wind_speed_10m[k], h.wind_direction_10m[k])]);
    for (const l of PLEVELS) {
      const sp = h[`wind_speed_${l}hPa`]?.[k], dir = h[`wind_direction_${l}hPa`]?.[k], z = h[`geopotential_height_${l}hPa`]?.[k];
      if (sp == null || dir == null || z == null) continue;
      const agl = (z - elev) / 1000; if (agl <= 0.02) continue;
      raw.push([agl, ...uv(sp, dir)]);
    }
    raw.sort((a, b) => a[0] - b[0]);
    if (raw.length < 5 || raw[raw.length - 1][0] < 6) return null;
    const at = z => { for (let i = 1; i < raw.length; i++) if (raw[i][0] >= z) { const a = raw[i - 1], b = raw[i], f = (z - a[0]) / (b[0] - a[0]); return [a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f]; } return raw[raw.length - 1].slice(1); };
    const top = Math.min(10, raw[raw.length - 1][0]), pts = [];
    for (let z = 0; z <= top + 1e-6; z += 0.25) pts.push([+z.toFixed(2), ...at(Math.max(z, 0.01))]);
    const layer = (a, b) => pts.filter(p => p[0] >= a - 1e-6 && p[0] <= b + 1e-6);
    const mean = L => [L.reduce((s, p) => s + p[1], 0) / L.length, L.reduce((s, p) => s + p[2], 0) / L.length];
    const shear = (a, b) => { const A = at(Math.max(a, 0.01)), B = at(b); return Math.hypot(B[0] - A[0], B[1] - A[1]); };
    // Bunkers right mover: 0-6 km mean wind + 7.5 m/s (14.6 kt) right of the 0-0.5 to 5.5-6 km shear vector
    const mw = mean(layer(0, 6)), lo = mean(layer(0, 0.5)), hi = mean(layer(5.5, 6)), sv = [hi[0] - lo[0], hi[1] - lo[1]], sl = Math.hypot(...sv) || 1;
    const rm = [mw[0] + 14.6 * sv[1] / sl, mw[1] - 14.6 * sv[0] / sl], lm = [mw[0] - 14.6 * sv[1] / sl, mw[1] + 14.6 * sv[0] / sl];
    const KT = 0.5144;
    const srh = top => { const L = layer(0, top); let t = 0; for (let i = 0; i < L.length - 1; i++) { const a = L[i], b = L[i + 1];
      t += ((b[1] - rm[0]) * (a[2] - rm[1]) - (a[1] - rm[0]) * (b[2] - rm[1])) * KT * KT; } return t; };
    return {pts: pts.map(p => [p[0], +p[1].toFixed(1), +p[2].toFixed(1)]), rm: rm.map(x => +x.toFixed(1)), lm: lm.map(x => +x.toFixed(1)),
      srh1: Math.round(srh(1)), srh3: Math.round(srh(3)), shr1: Math.round(shear(0, 1)), shr6: Math.round(shear(0, 6)),
      rmSpd: Math.round(Math.hypot(...rm)), rmDir: toward(rm[0], rm[1])};
  }

  // Ingredients the ranking doesn't use yet, at each spot's own peak hour, saved so the learning can test them: storm-relative helicity
  // 0-1 and 0-3 km (m2/s2), shear 0-1 and 0-6 km (kt), cloud base (LCL, m), 700-500 mb lapse rate (C/km), moisture in the whole column
  // (mm), lifted index (C) and boundary layer height (m). pts = [{lat, lon, ms}]; returns one row per point (null = no data).
  const EXTRAS = ["srh1", "srh3", "shr1", "shr6", "lcl", "lr75", "pwat", "li", "pbl"];
  async function profileExtras(pts, getJSON) {
    const out = [], basic = [...PROFILE_VARS, "temperature_2m", "dew_point_2m"]; let vars = [...basic, "temperature_700hPa", "temperature_500hPa", "total_column_integrated_water_vapour", "lifted_index", "boundary_layer_height"];
    // Each spot counts as about 5 of the 600 calls a minute the model server allows, so after every 100 spots wait for the next minute.
    for (let i = 0; i < pts.length; i += 50) { const ch = pts.slice(i, i + 50); if (i && i % 100 === 0) await sleep(62000);
      const ask = () => getJSON(METEO + "?" + new URLSearchParams({latitude: ch.map(p => p.lat.toFixed(2)).join(","), longitude: ch.map(p => p.lon.toFixed(2)).join(","), hourly: vars.join(","), models: "gfs_hrrr", past_days: "1", forecast_days: "2", wind_speed_unit: "kn", timezone: "GMT"}));
      // No retrying a busy or refusing server here (the caller tries again later). A 400 means the server doesn't know one of the extra fields: ask for the winds, cloud base only.
      let js; try { js = await ask(); } catch (e) { if (!e.status) await sleep(5000); /* a dropped connection: once more */ else if (e.status !== 400 || vars === basic) throw e; else vars = basic; js = await ask(); } if (!Array.isArray(js)) js = [js];
      ch.forEach((p, k) => { let r = null; try { const d = js[k], h = d.hourly, j = h.time.findIndex(t => new Date(t + "Z").getTime() === p.ms), hd = hodograph(d, p.ms);
        const g = (n, dp = 0) => { const v = h[n]?.[j]; return v == null ? null : +v.toFixed(dp); }, z7 = h.geopotential_height_700hPa?.[j], z5 = h.geopotential_height_500hPa?.[j], t7 = h.temperature_700hPa?.[j], t5 = h.temperature_500hPa?.[j], T = h.temperature_2m?.[j], Td = h.dew_point_2m?.[j];
        const row = [hd?.srh1 ?? null, hd?.srh3 ?? null, hd?.shr1 ?? null, hd?.shr6 ?? null, T == null || Td == null ? null : Math.round(125 * Math.max(0, T - Td)), [z7, z5, t7, t5].some(v => v == null) || z5 <= z7 ? null : +((t7 - t5) / ((z5 - z7) / 1000)).toFixed(2), g("total_column_integrated_water_vapour", 1), g("lifted_index", 1), g("boundary_layer_height")];
        if (j >= 0 && row.some(v => v != null)) r = row; } catch { /* no data at this spot */ } out.push(r); }); }
    if (!out.some(Boolean)) throw new Error("no profile data");
    return out;
  }

  // getJSON(url) must throw an Error with .status on HTTP errors.
  async function withRetry(getJSON, url, onStatus) {
    for (let a = 0; ; a++) {
      try { return await getJSON(url); }
      catch (e) {
        const busy = e.status === 429, net = !e.status || e.status >= 500; // 429 = rate limit; no status / 5xx = network or server hiccup
        if (!(busy || net) || a >= 3) throw e;
        const wait = busy ? 20000 : [5000, 15000, 30000][a];
        onStatus && onStatus(busy ? "Model server is busy. Retrying in 20 seconds…" : `Connection hiccup. Retrying in ${wait / 1000} seconds…`); await sleep(wait); }
    }
  }

  // day 1 = today (next 12 h of HRRR). day 2/3 = SPC's Day 2/3 window, 10 AM–midnight Central, HRRR where it reaches, GFS after that,
  // and GFS as a second opinion on every target.
  async function computeTargets({cat, torn, prob = null, watches = [], towns = null, onLand = null, getJSON, radarIO = null, onStatus, onProg, now = Date.now(), day = 1, storms = null}) {
    let pool = cat.features.filter(f => f.properties.DN >= 4);
    if (!pool.length) pool = cat.features.filter(f => f.properties.DN === 3);
    if (!pool.length) return {picks: [], scanned: 0, none: true};
    const b = bbox(pool);
    let step = 0.6, pts = [];
    do { pts = [];
      for (let lat = b[1]; lat <= b[3]; lat += step) for (let lon = b[0]; lon <= b[2]; lon += step) { const s = spcAt(cat, torn, lon, lat, prob); if (s.dn >= 3) pts.push({lat, lon, ...s}); }
      step += 0.15;
    } while (pts.length > MAX_POINTS);
    // Skip open water (Gulf, lakes): no town within ~25 km means nowhere to chase from.
    if (towns && towns.towns) pts = pts.filter(p => { const c = Math.cos(p.lat * Math.PI / 180);
      for (const t of towns.towns) { const dy = t[3] - p.lat, dx = (t[4] - p.lon) * c; if (dy * dy + dx * dx < 0.05) return true; } return false; });
    // A coastal town can be 10 miles from a point that is still out in the water (13 mi off Suwannee, FL was a target on Dec 23, 2026), so the point has to be on land too.
    if (onLand) pts = pts.filter(p => onLand(p.lat, p.lon));
    const hourStart = now - (now % 3600000);
    const p0 = cat.features[0]?.properties || {};
    const win = day === 1 ? [hourStart, hourStart + HOURS * 3600000] : [new Date(p0.VALID_ISO).getTime(), new Date(p0.EXPIRE_ISO).getTime()];
    const inWin = ms => ms >= win[0] && ms < win[1] && (day === 1 || (h => h >= 16 || h < 6)(new Date(ms).getUTCHours()));
    const days = day === 1 ? 0 : Math.ceil((win[1] - Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate())) / 864e5);
    onStatus && onStatus(`Scanning ${pts.length} grid points with the ${day === 1 ? "HRRR" : "HRRR and GFS"}…`);
    const chunks = []; for (let i = 0; i < pts.length; i += CHUNK) chunks.push(pts.slice(i, i + CHUNK));
    const models = day === 1 ? ["gfs_hrrr"] : ["gfs_hrrr", "gfs_global"];
    let done = 0;
    const fetchModel = async (ch, model) => {
      const q = new URLSearchParams({latitude: ch.map(p => p.lat.toFixed(2)).join(","), longitude: ch.map(p => p.lon.toFixed(2)).join(","),
        hourly: HRLY.join(","), models: model, wind_speed_unit: "kn", timezone: "GMT"});
      if (day === 1) q.set("forecast_hours", String(HOURS)); else q.set("forecast_days", String(days));
      let js = await withRetry(getJSON, METEO + "?" + q, onStatus); if (!Array.isArray(js)) js = [js];
      return js;
    };
    const parts = await Promise.all(chunks.map(async ch => {
      const res = [];
      for (const m of models) res.push(await fetchModel(ch, m)); // one model at a time keeps the model server happy
      done += ch.length; onProg && onProg(done / pts.length);
      return ch.map((_, i) => ({hrrr: res[0][i], gfs: res[1] ? res[1][i] : null}));
    }));
    const env = parts.flat();
    const watchTor = watches.filter(w => w.properties.type === "TOR"), useStorms = day === 1 && stormsOK(storms, now); // without today's simulated storms, and for later days: the old half-and-half formula
    const scored = pts.map((p, i) => {
      const H = env[i]?.hrrr?.hourly, G = env[i]?.gfs?.hourly; if (!H && !G) return null;
      const gAt = ms => { if (!G) return null; const k = G.time.findIndex(t => new Date(t + "Z").getTime() === ms); return k < 0 ? null : evalHour(G, k); };
      let best = null;
      const scan = (h, src) => h && h.time.forEach((t, k) => { const ms = new Date(t + "Z").getTime(); if (!inWin(ms)) return;
        if (src === "gfs" && H && (() => { const j = H.time.indexOf(t); return j >= 0 && H.cape[j] != null; })()) return; // HRRR wins where it has data
        const e = evalHour(h, k); if (e && (!best || e.comp > best.comp)) best = {...e, src, time: new Date(ms).toISOString()}; });
      scan(H, "hrrr"); if (day > 1) scan(G, "gfs");
      if (!best) return null;
      // Second opinion: GFS at the same hour.
      if (day > 1) { const g = best.src === "gfs" ? null : gAt(new Date(best.time).getTime());
        best.agree = g ? {hrrr: +best.env.toFixed(1), gfs: +g.env.toFixed(1), diff: +Math.abs(best.env - g.env).toFixed(1)} : null; }
      const torBonus = p.tp >= 15 ? 3 : p.tp >= 10 ? 2 : p.tp >= 5 ? 1 : p.tp >= 2 ? 0.5 : 0;
      const spc = Math.min(10, (CAT_SCORE[p.dn] || 0) + torBonus + (p.sig ? 1 : 0));
      const inTorWatch = day === 1 && watchTor.some(w => inGeom(p.lon, p.lat, w.geometry));
      const disagree = best.agree ? Math.min(1.5, best.agree.diff * 0.2) : 0;
      const uh = useStorms ? stormAt(storms, p.lat, p.lon) : null, P = uh == null ? null : pastScore({dn: p.dn, tp: p.tp, env: best.env}, uh);
      const score = clamp((P ? P.score : 0.5 * spc + 0.5 * best.env) + (inTorWatch ? 0.5 : 0) - disagree, 0, 10);
      return {...p, ...best, spc, inTorWatch, score, ...(P ? {uh: Math.round(uh), torP: +P.torP.toFixed(4)} : {})};
    }).filter(Boolean).sort((a, b) => b.score - a.score);
    // Keep the 12 best chase spots (at least 100 km apart), score photo value for all of them,
    // then blend: overall = 65% chase + 35% photo. The page picks the top 5 for whichever mode is selected.
    const cands = [];
    for (const s of scored) { if (cands.length >= 12) break; if (cands.every(p => kmBetween([p.lat, p.lon], [s.lat, s.lon]) > 100)) cands.push(s); }
    if (!cands.length) return {cands, scanned: scored.length};
    const photoQ = new URLSearchParams({latitude: cands.map(p => p.lat.toFixed(2)).join(","), longitude: cands.map(p => p.lon.toFixed(2)).join(","),
      hourly: "temperature_2m,dew_point_2m,cloud_cover_low,visibility", daily: "sunset", models: day === 1 ? "gfs_hrrr" : "gfs_seamless", past_days: "1", forecast_days: String(Math.max(2, days)), timezone: "GMT"});
    try { let js = await withRetry(getJSON, METEO + "?" + photoQ, onStatus); if (!Array.isArray(js)) js = [js];
      cands.forEach((p, i) => { try { p.photo = photoScore(p, js[i]); } catch (e) { /* skip */ } }); }
    catch (e) { /* photo scores are optional */ }
    await addHodos(cands, getJSON, onStatus);
    if (radarIO && day === 1) { onStatus && onStatus("Checking live radar around each target…"); await addRadar(cands, {...radarIO, getJSON}); }
    cands.forEach(p => {
      p.base = p.score; p.day = day;
      finalize(p, now);
      Object.assign(p, describePlace(towns, p.lat, p.lon));
    });
    return {cands, scanned: scored.length, day, f: useStorms ? 2 : 1, stormRun: useStorms ? storms.run : null, window: win.map(x => new Date(x).toISOString()), grid: pts.map(p => [+p.lat.toFixed(2), +p.lon.toFixed(2)]),
      gridF: scored.map(p => [+p.lat.toFixed(2), +p.lon.toFixed(2), p.dn, p.tp || 0, p.sig ? 1 : 0, +p.env.toFixed(2), Math.round(p.cape), +p.dsh.toFixed(1), +p.lsh.toFixed(1), Math.round(p.tdF), Math.round(p.cin), p.inTorWatch ? 1 : 0, +p.score.toFixed(2), Math.round(Date.parse(p.time) / 3600e3), p.uh ?? null])}; // last two: the peak hour (hours since 1970, for profileExtras) and the simulated rotation
  }

  // Fill in hodographs for any candidates missing them (one request for all).
  async function addHodos(cands, getJSON, onStatus) {
    const need = cands.filter(p => !p.hodo); if (!need.length) return false;
    const t0 = new Date(); const today = Date.UTC(t0.getUTCFullYear(), t0.getUTCMonth(), t0.getUTCDate());
    let any = false;
    for (const src of ["hrrr", "gfs"]) {
      const grp = need.filter(p => (p.src || "hrrr") === src); if (!grp.length) continue;
      const fd = Math.max(2, Math.ceil((Math.max(...grp.map(p => new Date(p.time).getTime())) - today) / 864e5) + 1);
      const q = new URLSearchParams({latitude: grp.map(p => p.lat.toFixed(2)).join(","), longitude: grp.map(p => p.lon.toFixed(2)).join(","),
        hourly: PROFILE_VARS.join(","), models: src === "gfs" ? "gfs_global" : "gfs_hrrr", past_days: "1", forecast_days: String(fd), wind_speed_unit: "kn", timezone: "GMT"});
      try { let js = await withRetry(getJSON, METEO + "?" + q, onStatus); if (!Array.isArray(js)) js = [js];
        grp.forEach((p, i) => { try { p.hodo = hodograph(js[i], new Date(p.time).getTime()); } catch (e) { /* skip */ } }); any = true; }
      catch (e) { /* optional */ }
    }
    return any;
  }


  // ---------- live radar (IEM NEXRAD n0q mosaic tiles) ----------
  // radarIO: {fetchBytes(url, range?) -> Uint8Array, inflate(Uint8Array) -> Promise<Uint8Array>|Uint8Array}
  const RTILE = "https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/nexrad-n0q-900913";
  const RZ = 6, MPP0 = 156543.03;
  let radarLUT = null;
  function pngChunks(b) {
    const out = []; let o = 8;
    while (o + 8 <= b.length) { const len = ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
      out.push({type: String.fromCharCode(b[o + 4], b[o + 5], b[o + 6], b[o + 7]), data: b.subarray(o + 8, o + 8 + len)}); o += 12 + len; }
    return out;
  }
  async function radarPalette(io) {
    if (radarLUT) return radarLUT;
    const b = await io.fetchBytes("https://mesonet.agron.iastate.edu/data/gis/images/4326/USCOMP/n0q_0.png", "bytes=0-4095");
    const pl = pngChunks(b).find(c => c.type === "PLTE"); if (!pl) throw new Error("no radar palette");
    const lut = new Map();
    for (let i = 0; i < pl.data.length / 3; i++) { const k = (pl.data[i * 3] << 16) | (pl.data[i * 3 + 1] << 8) | pl.data[i * 3 + 2]; if (!lut.has(k)) lut.set(k, i * 0.5 - 32); }
    return (radarLUT = lut);
  }
  // Decode an 8-bit PNG (palette, RGB or RGBA; not interlaced) to RGBA bytes. No DOM, so it also runs in the Node job.
  async function pngRGBA(b, io) {
    const ch = pngChunks(b), hd = ch.find(c => c.type === "IHDR").data;
    const W = ((hd[0] << 24) | (hd[1] << 16) | (hd[2] << 8) | hd[3]) >>> 0, H = ((hd[4] << 24) | (hd[5] << 16) | (hd[6] << 8) | hd[7]) >>> 0;
    const depth = hd[8], ctype = hd[9]; if (depth !== 8 || hd[12]) throw new Error("unsupported png");
    const bpp = ctype === 6 ? 4 : ctype === 2 ? 3 : ctype === 4 ? 2 : 1;
    const idat = ch.filter(c => c.type === "IDAT"), n = idat.reduce((s, c) => s + c.data.length, 0), z = new Uint8Array(n);
    let o = 0; for (const c of idat) { z.set(c.data, o); o += c.data.length; }
    const raw = await io.inflate(z), stride = W * bpp, px = new Uint8Array(W * H * bpp);
    for (let y = 0; y < H; y++) {
      const f = raw[y * (stride + 1)], src = y * (stride + 1) + 1, row = y * stride;
      for (let x = 0; x < stride; x++) {
        const a = x >= bpp ? px[row + x - bpp] : 0, up = y ? px[row - stride + x] : 0, c = (x >= bpp && y) ? px[row - stride + x - bpp] : 0;
        let v = raw[src + x];
        if (f === 1) v += a; else if (f === 2) v += up; else if (f === 3) v += (a + up) >> 1;
        else if (f === 4) { const pp = a + up - c, pa = Math.abs(pp - a), pb = Math.abs(pp - up), pc = Math.abs(pp - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? up : c; }
        px[row + x] = v & 255;
      }
    }
    const out = new Uint8Array(W * H * 4);
    const pal = ctype === 3 ? ch.find(c => c.type === "PLTE").data : null, trns = ch.find(c => c.type === "tRNS")?.data;
    for (let i = 0; i < W * H; i++) {
      if (ctype === 3) { const k = px[i]; out[i*4] = pal[k*3]; out[i*4+1] = pal[k*3+1]; out[i*4+2] = pal[k*3+2]; out[i*4+3] = trns && k < trns.length ? trns[k] : 255; }
      else if (ctype === 6) { out.set(px.subarray(i * 4, i * 4 + 4), i * 4); }
      else if (ctype === 2) { out[i*4] = px[i*3]; out[i*4+1] = px[i*3+1]; out[i*4+2] = px[i*3+2]; out[i*4+3] = 255; }
      else if (ctype === 0) { out[i*4] = out[i*4+1] = out[i*4+2] = px[i]; out[i*4+3] = 255; }
    }
    return {W, H, rgba: out};
  }
  // Decode a 256x256 tile to a Float32Array of dBZ (NaN = no echo).
  async function decodeTile(b, io, lut) {
    const {W, H, rgba} = await pngRGBA(b, io), out = new Float32Array(W * H).fill(NaN);
    for (let i = 0; i < W * H; i++) { if (rgba[i*4+3] < 16) continue;
      const d = lut.get((rgba[i*4] << 16) | (rgba[i*4+1] << 8) | rgba[i*4+2]); if (d != null && d >= 5) out[i] = d; }
    return out;
  }
  const merc = (lat, lon, zm) => { const n = 256 * 2 ** zm, s = Math.sin(lat * Math.PI / 180);
    return [(lon + 180) / 360 * n, (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n]; };

  // Stats for a circle: strongest echo, share of area at 35+ dBZ, separate 50+ dBZ cores, biggest 40+ dBZ blob (km²).
  async function circleStats(lat, lon, km, getTile) {
    const mpp = MPP0 * Math.cos(lat * Math.PI / 180) / 2 ** RZ, r = km * 1000 / mpp, [cx, cy] = merc(lat, lon, RZ);
    const x0 = Math.floor(cx - r), y0 = Math.floor(cy - r), w = Math.ceil(2 * r) + 1, grid = new Float32Array(w * w).fill(NaN), inside = new Uint8Array(w * w);
    for (let j = 0; j < w; j++) for (let i = 0; i < w; i++) {
      const gx = x0 + i, gy = y0 + j; if ((gx + 0.5 - cx) ** 2 + (gy + 0.5 - cy) ** 2 > r * r) continue;
      inside[j * w + i] = 1;
      const t = await getTile(Math.floor(gx / 256), Math.floor(gy / 256)); if (t) grid[j * w + i] = t[(gy & 255) * 256 + (gx & 255)];
    }
    let total = 0, c35 = 0, max = 0;
    for (let k = 0; k < grid.length; k++) if (inside[k]) { total++; const v = grid[k]; if (v >= 35) c35++; if (v > max) max = v; }
    const blobs = thr => { const seen = new Uint8Array(w * w), sizes = [];
      for (let k = 0; k < grid.length; k++) { if (seen[k] || !(grid[k] >= thr)) continue; let n = 0; const st = [k]; seen[k] = 1;
        while (st.length) { const q = st.pop(), qx = q % w, qy = (q - qx) / w; n++;
          for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const nx = qx + dx, ny = qy + dy; if (nx < 0 || ny < 0 || nx >= w || ny >= w) continue;
            const m = ny * w + nx; if (!seen[m] && grid[m] >= thr) { seen[m] = 1; st.push(m); } } }
        sizes.push(n); } return sizes; };
    const px2 = (mpp / 1000) ** 2;
    return {max: Math.round(max), cov35: total ? c35 / total : 0, cells: blobs(50).filter(n => n >= 2).length, big40: Math.round(Math.max(0, ...blobs(40)) * px2)};
  }

  async function addRadar(cands, io) {
    try {
      const lut = await radarPalette(io), stamp = Math.floor(Date.now() / 300000), cache = new Map();
      let valid = null; try { if (io.getJSON) valid = (await io.getJSON("https://mesonet.agron.iastate.edu/data/gis/images/4326/USCOMP/n0q_0.json")).meta.valid; } catch (e) { /* optional */ }
      const getTile = (x, y) => { const k = x + "/" + y; if (!cache.has(k)) cache.set(k, io.fetchBytes(`${RTILE}/${RZ}/${x}/${y}.png?_=${stamp}`).then(b => decodeTile(b, io, lut)).catch(() => null)); return cache.get(k); };
      for (const p of cands) {
        const near = await circleStats(p.lat, p.lon, 40, getTile);
        let up = null, upDir = null;
        const rm = p.hodo?.rm;
        if (rm && Math.hypot(...rm) > 5) { // 70 km upstream, against the right-mover motion
          const L = Math.hypot(...rm), dN = -rm[1] / L * 70, dE = -rm[0] / L * 70;
          up = await circleStats(p.lat + dN / 111, p.lon + dE / (111 * Math.cos(p.lat * Math.PI / 180)), 40, getTile);
          upDir = COMPASS[Math.round(((Math.atan2(dE, dN) * 180 / Math.PI) + 360) % 360 / 22.5) % 16];
        }
        p.radar = radarScore(near, up, upDir, valid);
      }
      return true;
    } catch (e) { return false; }
  }

  function radarScore(near, up, upDir, at) {
    const cells = near.cells + (up ? up.cells : 0), cov = up ? (near.cov35 + up.cov35) / 2 : near.cov35, max = Math.max(near.max, up ? up.max : 0);
    const big = Math.max(near.big40, up ? up.big40 : 0);
    let mode, score;
    if (cells >= 1 && cov < 0.2 && big < 1500) { mode = "discrete"; score = 7 + Math.min(cells - 1, 2) * 0.75 + (max >= 60 ? 0.5 : 0); }
    else if (cov >= 0.2 || big >= 1500) { mode = "messy"; score = clamp(5 - (cov - 0.2) * 8, 2, 5) + (cells >= 2 ? 1 : 0); }
    else if (max >= 35) { mode = "developing"; score = 4.5; }
    else { mode = "none"; score = null; } // judged against the peak time in finalize()
    return {near, up, upDir, cells, cov: +cov.toFixed(2), max, big, mode, score, at};
  }

  // ---------- velocity couplet scan (shared by the page and the scorecard job) ----------
  // IEM's storm-relative velocity (N0S) uses 13 fixed colors: 6 greens (toward the radar), 6 reds (away), purple = range folded.
  // Each color is a 10-kt bin, so every pixel gives an approximate speed (bin middle, kt; negative = inbound; 999 = range folded).
  const VCOL = new Map([["124,151,123",-5],["6,143,3",-15],["7,172,4",-25],["1,197,1",-35],["1,228,1",-45],["2,252,2",-55],
    ["152,119,119",5],["162,0,0",15],["185,0,0",25],["216,0,0",35],["239,0,0",45],["254,0,0",55],["144,0,160",999]]);
  function velFromRGBA(d, n) { const out = new Float32Array(n).fill(NaN);
    for (let i = 0; i < n; i++) { if (d[i * 4 + 3] < 200) continue; const v = VCOL.get(d[i * 4] + "," + d[i * 4 + 1] + "," + d[i * 4 + 2]); if (v !== undefined) out[i] = v; }
    return out; }
  // Beam height of the 0.5° scan (4/3 earth radius), feet above the radar.
  const beamFt = km => { const Re = 8494, th = 0.5 * Math.PI / 180; return Math.round((Math.sqrt(km * km + Re * Re + 2 * km * Re * Math.sin(th)) - Re) * 3281); };
  // Chance a cyclonic couplet goes on to produce a tornado, from SPC's studies that matched thousands of radar circulations
  // to tornado / no-tornado outcomes (Thompson et al. 2017, Wea. Forecasting; Smith et al. 2015). Anchors: about half of
  // supercells with 50-59 kt Vrot were tornadic and ~71% at 67 kt; at 30-39 kt the chance was 63% / 32% / 10% for circulations
  // <1 / 1-2 / >=2 nmi across; chances drop as the beam gets higher and run higher in the Southeast. Interpolated: rough.
  function torChance(vrot, diamKm, ft, southeast) {
    const V = [20, 30, 35, 45, 55, 67, 75], P = [0.08, 0.20, 0.32, 0.42, 0.50, 0.71, 0.82];
    let p = vrot <= V[0] ? P[0] * vrot / V[0] : P[P.length - 1];
    for (let i = 1; i < V.length; i++) if (vrot <= V[i]) { p = P[i - 1] + (P[i] - P[i - 1]) * (vrot - V[i - 1]) / (V[i] - V[i - 1]); break; }
    let odds = p / (1 - p);
    const nmi = diamKm / 1.852;
    odds *= nmi < 1 ? 3.6 : nmi < 2 ? 1 : 0.24;
    odds *= ft < 3000 ? 1 : ft < 6000 ? 0.75 : ft < 10000 ? 0.5 : 0.35;
    if (southeast && vrot >= 30) odds *= 1.25;
    return Math.min(0.9, odds / (1 + odds));
  }
  // Scan one radar's storm-relative velocity for couplets, divergence and damaging-wind areas.
  // site {id, lat, lon}; ts = scan time (ISO); getTile(url) -> Float32Array(65536) of speeds or null;
  // cellsAll = [[lat, lon], ...] of tracked 40+ dBZ storms (finds outside storms are dropped as clutter).
  // SPC tornado probability (percent) at a point from the Day 1 tornado outlook, or null when there is no outlook to read.
  function torProbAt(torn, lat, lon) { if (!torn || !torn.features) return null; let v = 0;
    for (const f of torn.features) { const x = parseFloat(f.properties.LABEL); if (isNaN(x) || !inGeom(lon, lat, f.geometry)) continue; v = Math.max(v, x < 1 ? x * 100 : x); } return v; }
  // The research odds in torChance() are for hand-analysed supercell mesocyclones. An automatic scan of colour-binned velocity
  // finds many couplets that are not that, and in its first night this app's flags verified far less often than it claimed.
  // So the chance is cut back unless the rest of the evidence agrees. Returns the new chance and the reasons it was lowered.
  //   - always halved: the couplet comes from an automatic scan, not an analyst
  //   - the tornado environment: SPC's tornado probability at that spot (under 2%: x0.3, 2%: x0.5, 5%: x0.8, 10%+: x1)
  //   - corroboration: NEXRAD's own storm tracking sees a mesocyclone (5+) or TVS on that storm (x1), a weak one (x0.7), or nothing (x0.4)
  //   - far from the radar (over 150 km): x0.7
  //   - an NWS warning on that exact storm outranks both of those: inside a tornado warning the environment and corroboration
  //     cuts are dropped (a forecaster has looked at it); inside a severe thunderstorm warning tagged "tornado possible" the
  //     environment cut is capped at x0.5 and the storm counts as weakly corroborated (x0.7). Without this, a storm in a
  //     low-risk outlook area with no tracked mesocyclone could never reach a flag, however strong its rotation: exactly
  //     the squall-line tornadoes near Jackson MS on Dec 4, 2026, which the app missed.
  function temperCouplet(p, { tp = null, meso = 0, tvs = false, rangeKm = 0, warn = null } = {}) {
    const why = []; let m = 0.5;
    if (warn === "tor") { /* a tornado warning covers it: no environment cut */ }
    else if (tp == null) m *= 0.7; else if (tp < 2) { m *= warn === "svr" ? 0.5 : 0.3; why.push("SPC has almost no tornado risk here"); } else if (tp < 5) { m *= 0.5; why.push(`the tornado environment is marginal (SPC ${Math.round(tp)}%)`); } else if (tp < 10) { m *= 0.8; }
    if (tvs || meso >= 5 || warn === "tor") { /* corroborated */ } else if (meso >= 3 || warn === "svr") { m *= 0.7; why.push(warn === "svr" && meso < 3 ? "no tracked mesocyclone, but the NWS warning says a tornado is possible" : "radar storm tracking shows only a weak mesocyclone"); } else { m *= 0.4; why.push("radar storm tracking shows no mesocyclone on this storm"); }
    if (rangeKm > 150) { m *= 0.7; why.push("it is far from the radar"); }
    const odds = p / (1 - p) * m;
    return { p: Math.min(0.9, odds / (1 + odds)), why, mult: +m.toFixed(3) };
  }
  // warns = [{kind: "tor" | "svr", geom: GeoJSON geometry}]: active tornado warnings, and severe thunderstorm warnings tagged
  // "tornado possible". embedded = also look for rotation buried in a line (one-sided: see below).
  // gateRule (optional, off by default): {gateKm, beamDeg} of the velocity product. A box then needs only as many pixels as
  // one radar gate covers at that range (1 to 4) instead of always 4, so a tight couplet close to the radar, where a single
  // gate is just a pixel or two, isn't thrown away. Being studied (scripts/study-couplets.mjs); the live scanner doesn't use it.
  async function scanCouplets({site, ts, getTile, cellsAll = [], envTp = null, warns = [], embedded = false, gateRule = null}) {
    // Tiles at zoom 8 (~0.5 km per pixel) covering 230 km around the radar.
    const Z = 8, N = 256 * 2 ** Z, mx = lon => (lon + 180) / 360 * N, my = lat => { const s = Math.sin(lat * Math.PI / 180); return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * N; };
    const ilon = x => x / N * 360 - 180, ilat = y => { const n = Math.PI - 2 * Math.PI * y / N; return 180 / Math.PI * Math.atan(Math.sinh(n)); };
    const kmPx = 40075 * Math.cos(site.lat * Math.PI / 180) / N, R = Math.ceil(230 / kmPx);
    const cx = mx(site.lon), cy = my(site.lat), tx0 = Math.floor((cx - R) / 256), tx1 = Math.floor((cx + R) / 256), ty0 = Math.floor((cy - R) / 256), ty1 = Math.floor((cy + R) / 256);
    const jobs = []; for(let tx = tx0; tx <= tx1; tx++) for(let ty = ty0; ty <= ty1; ty++)
      jobs.push(getTile(`https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/ridge::${site.id}-N0S-${ts.replace(/[-:TZ]/g, "").slice(0, 12)}/${Z}/${tx}/${ty}.png`).then(t => ({tx, ty, t})));
    const tiles = await Promise.all(jobs);
    // Bucket strong pixels (|v| >= 25 kt) into 3 km boxes; keep inbound and outbound separately.
    const B = 3, bx = new Map(), qual = new Map(), mean = new Map(); // qual: per box, how much data is range folded; mean: per box, sum and count of every good speed
    for(const {tx, ty, t} of tiles){ if(!t) continue;
      for(let j = 0; j < 256; j++) for(let i = 0; i < 256; i++){ const v = t[j * 256 + i]; if(isNaN(v)) continue;
        const px = tx * 256 + i + 0.5, py = ty * 256 + j + 0.5, ex = (px - cx) * kmPx, ny = (cy - py) * kmPx, r = Math.hypot(ex, ny);
        if(r < 15 || r > 230) continue; // skip ground clutter near the radar
        const k = Math.floor(ex / B) + "," + Math.floor(ny / B);
        let q = qual.get(k); if(!q){ q = {all: 0, rf: 0}; qual.set(k, q); } q.all++; if(v === 999){ q.rf++; continue; }
        if(embedded){ let a = mean.get(k); if(!a){ a = [0, 0]; mean.set(k, a); } a[0] += v; a[1]++; }
        if(!(Math.abs(v) >= 25)) continue;
        let b = bx.get(k); if(!b){ b = {in: [], out: []}; bx.set(k, b); }
        (v < 0 ? b.in : b.out).push([ex, ny, v]); } }
    // Share of range-folded data within ~6 km: lots of purple means the velocities there can't be trusted.
    const rfNear = (x, y) => { let a = 0, f = 0; const X = Math.floor(x / B), Y = Math.floor(y / B);
      for(let dx = -2; dx <= 2; dx++) for(let dy = -2; dy <= 2; dy++){ const q = qual.get((X + dx) + "," + (Y + dy)); if(q){ a += q.all; f += q.rf; } } return a ? f / a : 0; };
    // A box counts if it has at least 4 pixels (~1 radar gate) at its strength.
    const need = arr => { if(!gateRule || !arr.length) return 4; const r = Math.hypot(arr[0][0], arr[0][1]), gateArea = gateRule.gateKm * r * gateRule.beamDeg * Math.PI / 180;
      return Math.max(1, Math.min(4, Math.round(gateArea / (kmPx * kmPx)))); };
    const strength = arr => { const k = need(arr); if(arr.length < k) return null; const m = arr.map(p => Math.abs(p[2])).sort((a, b) => b - a)[k - 1];
      const top = arr.filter(p => Math.abs(p[2]) >= m); return {v: m, x: top.reduce((s, p) => s + p[0], 0) / top.length, y: top.reduce((s, p) => s + p[1], 0) / top.length, n: top.length}; };
    const ins = [], outs = [];
    for(const b of bx.values()){ const i = strength(b.in), o = strength(b.out); if(i) ins.push(i); if(o) outs.push(o); }
    const found = [];
    // Rotation buried in a line. In a fast squall line the whole storm is blowing toward (or away from) the radar, so a small
    // circulation doesn't show as red beside green. It shows as a pocket of much stronger wind right beside much weaker wind
    // of the SAME direction, across the beam. So: for every strong box (40+ kt), look at boxes 3 to 6 km away whose average
    // speed differs from it by 50+ kt, lined up across the beam in the cyclonic sense. Half the difference is the rotation.
    if(embedded) for(const [arr, sign] of [[ins, -1], [outs, 1]]) for(const s0 of arr){ if(s0.v < 40 || Math.hypot(s0.x, s0.y) > 100) continue; // within 100 km only: farther out the beam is too wide to trust box averages
      const X = Math.floor(s0.x / B), Y = Math.floor(s0.y / B), vs = sign * s0.v; let best = null;
      for(let dx = -2; dx <= 2; dx++) for(let dy = -2; dy <= 2; dy++){ if(!dx && !dy) continue; const a = mean.get((X + dx) + "," + (Y + dy)); if(!a || a[1] < 12) continue;
        const mw = a[0] / a[1], dv = Math.abs(vs - mw); if(dv < 50 || Math.sign(mw) === -sign && Math.abs(mw) >= 25) continue; // a strong opposite side is an ordinary couplet, handled below
        const wx = (X + dx + 0.5) * B, wy = (Y + dy + 0.5) * B, lo = vs < mw ? [s0.x, s0.y] : [wx, wy], hi = vs < mw ? [wx, wy] : [s0.x, s0.y]; // lo = the side blowing more toward the radar
        const ddx = hi[0] - lo[0], ddy = hi[1] - lo[1], dist = Math.hypot(ddx, ddy); if(dist < 1.5 || dist > 6.5) continue;
        const mxk = (lo[0] + hi[0]) / 2, myk = (lo[1] + hi[1]) / 2, r = Math.hypot(mxk, myk), cross = (mxk / r * ddy - myk / r * ddx) / dist; if(cross > -0.7) continue; // must be across the beam, cyclonic
        if(rfNear(mxk, myk) > 0.15) continue;
        if(!best || dv > best.dv) best = {kind: "cyclonic", emb: true, vrot: dv / 2, dv, inV: Math.abs(Math.min(vs, mw)), outV: Math.max(vs, mw), dist, x: mxk, y: myk, r, lop: false}; }
      if(best) found.push(best); }
    // Couplets: strong inbound and outbound within 7 km of each other.
    for(const i of ins) for(const o of outs){
      const dx = o.x - i.x, dy = o.y - i.y, dist = Math.hypot(dx, dy); if(dist > 7 || dist < 0.3) continue;
      const mxk = (i.x + o.x) / 2, myk = (i.y + o.y) / 2, r = Math.hypot(mxk, myk), ax = mxk / r, ay = myk / r;
      const cross = (ax * dy - ay * dx) / dist, along = (ax * dx + ay * dy) / dist, vrot = (i.v + o.v) / 2;
      const kind = cross < -0.55 ? "cyclonic" : cross > 0.55 ? "anticyclonic" : along > 0.55 ? "divergence" : along < -0.55 ? "convergence" : "shear";
      if(rfNear(mxk, myk) > 0.15) continue; // surrounded by range folding: likely bad data
      found.push({kind, vrot, dv: i.v + o.v, inV: i.v, outV: o.v, dist, x: mxk, y: myk, r, lop: Math.min(i.v, o.v) / Math.max(i.v, o.v) < 0.5});
    }
    // Damaging-wind areas: 50+ kt inbound or outbound covering a decent patch.
    for(const arr of [ins, outs]) for(const b of arr) if(b.v >= 55 && b.n >= 10 && rfNear(b.x, b.y) <= 0.15) found.push({kind: "wind", vrot: 0, dv: b.v, inV: 0, outV: 0, dist: 0, x: b.x, y: b.y, r: Math.hypot(b.x, b.y), wind: b.v});
    // Rank by a research-based tornado chance (see torChance) instead of raw speed.
    for(const f of found) if(f.kind === "cyclonic") f.p = torChance(f.vrot, Math.max(f.dist, 2, f.r * 0.0175), beamFt(f.r), site.lon > -95 && site.lat < 37) * (f.lop ? 0.5 : 1) * (f.emb ? 0.7 : 1); // buried-in-a-line finds are rougher (box averages), so they start lower
    for(const f of found) if(f.kind === "cyclonic"){ const la = site.lat + f.y / 111.2, lo = site.lon + f.x / (111.2 * Math.cos(site.lat * Math.PI / 180));
      const near = cellsAll.map(c => [c, kmBetween([la, lo], [c[0], c[1]])]).filter(x => x[1] < 12).sort((a, b) => ((b[0][5] ? 99 : b[0][4] || 0) - (a[0][5] ? 99 : a[0][4] || 0)))[0];
      let tp = null; try { tp = envTp ? envTp(la, lo) : null; } catch { }
      const wn = warns.filter(w => { try { return inGeom(lo, la, w.geom); } catch { return false; } }), warn = wn.some(w => w.kind === "tor") ? "tor" : wn.length ? "svr" : null; f.warn = warn;
      const t = temperCouplet(f.p, { tp, meso: near ? near[0][4] || 0 : 0, tvs: !!(near && near[0][5]), rangeKm: f.r, warn });
      f.research = f.p; f.lowered = t.why; f.raw = t.p; f.p = calCouplet(t.p); }
    // Rotation always goes first, strongest chance first, so a busy radar full of wind and divergence finds can't push it off
    // the list (only 6 are kept per radar). Then wind, divergence and the rest.
    // Rotation inside an NWS tornado warning, or a severe warning tagged "tornado possible", goes ahead of other rotation.
    const rank = f => f.kind === "cyclonic" ? 100 + f.p * 100 + (f.warn ? 100 : 0) : f.kind === "wind" ? 14 : f.kind === "divergence" ? 12 : f.kind === "anticyclonic" ? 8 : 6;
    found.sort((a, b) => rank(b) - rank(a));
    // Only keep finds inside a storm the radars are tracking (40+ dBZ within ~10 mi); clear-air velocity is usually clutter or birds.
    const ll0 = f => [site.lat + f.y / 111.2, site.lon + f.x / (111.2 * Math.cos(site.lat * Math.PI / 180))];
    const inStorm = f => !cellsAll.length || cellsAll.some(c => kmBetween(ll0(f), [c[0], c[1]]) < 16);
    const keep = [];
    for(const f of found){
      if(!inStorm(f)) continue;
      if(f.kind === "cyclonic"){ if(f.raw < 0.03 && f.vrot < 35 && !f.warn) continue; } // weak rotation with almost no tornado chance isn't worth listing (unless a warning covers it)
      else if(f.kind === "anticyclonic" || f.kind === "shear"){ if(f.vrot < 30) continue; }
      else if(f.kind === "divergence" || f.kind === "convergence"){ if(f.dv < 60) continue; }
      if(f.kind === "cyclonic" && keep.filter(k => k.kind === "cyclonic").length >= 4) continue; // at most 4 rotation finds, leaving room for wind
      if(keep.every(k => Math.hypot(k.x - f.x, k.y - f.y) > 12)) keep.push(f);
      if(keep.length >= 6) break;
    }
    for (const f of keep) { [f.lat, f.lon] = ll0(f); f.ft = beamFt(f.r); }
    return keep;
  }

  // ---------- tornado odds (my estimate, not an official forecast) ----------
  function stpOf(p) {
    const cape = p.cape || 0, lcl = p.photo?.lcl ?? 1000, srh = p.hodo ? p.hodo.srh1 : p.lsh * 6, bwd = (p.hodo ? p.hodo.shr6 : p.dsh) * 0.5144, cin = p.cin || 0;
    const lclT = lcl < 1000 ? 1 : lcl > 2000 ? 0 : (2000 - lcl) / 1000, shrT = bwd < 12.5 ? 0 : Math.min(bwd, 30) / 20, cinT = cin < 50 ? 1 : cin > 200 ? 0 : (200 - cin) / 150;
    return Math.max(0, cape / 1500 * lclT * Math.max(0, srh) / 150 * shrT * cinT);
  }
  const lerp = (xs, ys, x) => { if (x <= xs[0]) return ys[0]; for (let i = 1; i < xs.length; i++) if (x <= xs[i]) return ys[i - 1] + (ys[i] - ys[i - 1]) * (x - xs[i - 1]) / (xs[i] - xs[i - 1]); return ys[ys.length - 1]; };
  function tornadoOdds(p, hrs) {
    const stp = stpOf(p), spc = p.tp || 1;
    const m = stp < 0.5 ? 0.5 : stp < 1 ? 0.8 : stp < 3 ? 1 + (stp - 1) * 0.15 : stp < 6 ? 1.3 + (stp - 3) * 0.1 : 1.8;
    const rd = p.radar;
    const rm = !rd || hrs > 2 ? 1 : rd.mode === "discrete" ? 1.3 : rd.mode === "messy" ? 0.8 : rd.mode === "none" && hrs <= 1 ? 0.6 : 1;
    // New formula: the chance fitted on past years, nudged by live radar and by tornadoes really seen near its own past picks (learn.mjs fitTor).
    const mul = p.torP == null ? PAST.oldOdds : LEARN && LEARN.tor && LEARN.tor.active && LEARN.tor.f === 2 ? LEARN.tor.mul : 1;
    const any = p.torP != null ? clamp(100 * p.torP * rm * mul, 0.5, 60) : clamp(spc * m * rm * mul, 0.5, Math.min(45, spc * 2.2 * Math.max(1, mul)));
    // If a tornado forms: split by STP, in the spirit of SPC's STP climatology for supercell tornadoes.
    const X = [0, 1, 3, 6, 9];
    let weak = lerp(X, [92, 85, 72, 58, 45], stp), violent = lerp(X, [0.5, 1.5, 4, 8, 13], stp);
    if (p.sig) { weak -= 8; violent += 2; }
    if (rd && hrs <= 2 && rd.mode === "messy") { weak += 6; violent = Math.max(0.5, violent - 1.5); }
    weak = clamp(weak, 30, 97); violent = clamp(violent, 0.5, 20);
    const strong = 100 - weak - violent;
    return {mul, stp: +stp.toFixed(1), any: +any.toFixed(1), weak: Math.round(weak), strong: Math.round(strong), violent: +violent.toFixed(1), sig2: +(any * (strong + violent) / 100).toFixed(1)};
  }

  // Chase = HRRR/SPC base blended with live radar (radar counts more as the peak gets closer). Overall = 65% chase + 35% photo.
  function finalize(p, now = Date.now()) {
    // Learned peak-hour shift (scripts/learn.mjs, fitTiming): always applied to the model's own hour (time0), so it never stacks.
    p.time0 ??= p.time instanceof Date ? p.time.toISOString() : p.time;
    const sh = LEARN && LEARN.timing && LEARN.timing.active ? LEARN.timing.shift : 0, t1 = new Date(Date.parse(p.time0) + sh * 3600e3);
    p.time = p.time instanceof Date ? t1 : t1.toISOString(); p.timeShift = sh;
    const base = p.base ?? p.score, hrs = Math.max(0, (new Date(p.time).getTime() - now) / 3600000);
    let chase = base, w = 0;
    if (p.radar) {
      let rs = p.radar.score;
      if (rs == null) rs = hrs >= 3 ? 5 : hrs >= 1 ? 4 : 2;
      p.radar.used = rs;
      w = hrs <= 1 ? 0.3 : hrs <= 3 ? 0.2 : hrs <= 6 ? 0.1 : 0.05;
      chase = (1 - w) * base + w * rs;
    }
    p.radarW = w; p.hrsToPeak = hrs;
    p.learn = learnDelta(p); chase += p.learn.d; // what verified storm days say this formula gets wrong
    // Chaser-crowd hint (live board, storms already going): a learned bonus, at most 1 point either way, applied only once verified
    // days showed targets with a large group closing in on a nearby storm really did better (scripts/learn.mjs, fitCrowdTargets).
    const cT = LEARN && LEARN.crowdT; p.crowdB = cT && cT.active && (p.crowd || 0) >= cT.min ? cT.bonus : 0; chase += p.crowdB;
    p.chase = clamp(chase, 0, 10);
    // Geography (the app adds p.geo from satellite land cover and terrain): open, flat country scores higher for photos.
    if (p.photo) { p.photo.base ??= p.photo.score; p.photo.notes0 ??= p.photo.notes;
      p.photo.score = clamp(p.photo.base + (p.geo ? p.geo.adj : 0), 0, 10); p.photo.notes = p.geo ? [...p.photo.notes0, p.geo.note] : p.photo.notes0; }
    p.overall = p.photo ? 0.65 * p.chase + 0.35 * p.photo.score : p.chase;
    p.tor = tornadoOdds(p, hrs);
    p.real = realistic(p, hrs);
    return p;
  }

  // ---------- realistic score (my take as a chaser) ----------
  // The original score rewards a good environment. This one asks what you'd actually get out there:
  // the odds of a tornado you can see, then cuts for darkness, rain-wrap, storm speed, messy radar and terrain.
  function realistic(p, hrs) {
    const o = p.tor, cuts = [];
    const payoff = 10 * (1 - Math.exp(-(o.any + 2 * o.sig2) / 8));
    let f = 1;
    const cut = (x, why) => { f *= x; cuts.push({why, pct: Math.round((1 - x) * 100)}); };
    const night = p.photo && p.photo.tag === "lightning";
    if (night) cut(0.55, "Peak is after dark: tornadoes are hard to see and the risk to you goes way up");
    const lcl = p.photo?.lcl;
    if (lcl != null && lcl < 500) cut(0.85, `Very low bases (~${lcl} m): expect rain-wrapped, hard-to-see tornadoes`);
    const spd = p.hodo ? p.hodo.rmSpd : p.rmSpd;
    if (spd > 45) cut(0.7, `Storms moving ~${Math.round(spd)} kt: very hard to keep up with`);
    else if (spd > 35) cut(0.85, `Storms moving ~${Math.round(spd)} kt: hard to stay on one`);
    const rd = p.radar;
    if (rd && hrs <= 2 && rd.mode === "messy") cut(0.75, "Live radar shows clustered or linear storms, not clean supercells");
    if (rd && hrs <= 1 && rd.mode === "none") cut(0.7, "Near peak time with no storms on radar yet");
    if (p.geo) { if (p.geo.trees >= 0.5 || p.geo.relief >= 200) cut(p.geo.trees >= 0.7 ? 0.8 : 0.85, `${Math.round(p.geo.trees * 100)}% tree cover and ${p.geo.relief} m of relief nearby: short views and fewer clean escape routes`); }
    else if (p.lon > -95.5 && p.lat < 36.5) cut(0.85, "Trees, hills and a patchy road grid cut views and escape routes");
    if (p.cin > 100) cut(0.8, `Capped (${Math.round(p.cin)} J/kg CIN): storms may not fire`);
    if (p.agree && p.agree.diff >= 3) cut(0.85, `HRRR and GFS disagree (${p.agree.hrrr} vs ${p.agree.gfs}), so the setup could easily shift`);
    if (p.src === "gfs") cut(0.9, "Beyond the HRRR's range: GFS only, which is coarse for storm-scale details");
    f = Math.max(f, 0.3);
    const chase = clamp((0.5 * payoff + 0.5 * p.chase) * f, 0, 10);
    const overall = p.photo ? 0.65 * chase + 0.35 * p.photo.score : chase;
    return {chase: +chase.toFixed(1), overall: +overall.toFixed(1), payoff: +payoff.toFixed(1), factor: +f.toFixed(2), cuts};
  }

  // Top 5 for a mode ("overall" | "chase" | "photo"), at least 120 km apart.
  function pickBy(cands, mode) {
    const key = p => mode === "photo" ? (p.photo ? p.photo.score : -1) : mode === "chase" ? p.chase : mode === "real" ? (p.real ? p.real.overall : p.overall) : mode === "realChase" ? (p.real ? p.real.chase : p.chase) : p.overall;
    const out = [];
    for (const s of [...cands].sort((a, b) => key(b) - key(a))) { if (out.length >= 5) break; if (out.every(p => kmBetween([p.lat, p.lon], [s.lat, s.lon]) > 120)) out.push(s); }
    return out;
  }

  return {torProbAt, temperCouplet, setLearn, getLearn, learnFeats, learnDelta, calCouplet, VCOL, velFromRGBA, beamFt, torChance, scanCouplets, pngRGBA, hodograph, addHodos, profileExtras, EXTRAS, addRadar, finalize, realistic, tornadoOdds, stpOf, CAT_SCORE, clamp, inGeom, kmBetween, spcAt, evalHour, photoScore, describePlace, computeTargets, pickBy, HOURS, PAST, pastScore, stormAt, stormsOK};
});
