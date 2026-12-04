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

  function spcAt(cat, torn, lon, lat) {
    let dn = 0, tp = 0, sig = false;
    for (const f of cat.features) if (f.properties.DN > dn && inGeom(lon, lat, f.geometry)) dn = f.properties.DN;
    for (const f of torn.features) {
      if (!inGeom(lon, lat, f.geometry)) continue;
      if (f.properties.LABEL === "SIGN") sig = true;
      else { const v = parseFloat(f.properties.LABEL); if (!isNaN(v)) tp = Math.max(tp, v < 1 ? v * 100 : v); }
    }
    return {dn, tp: Math.round(tp), sig};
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
    return {score, notes, tag};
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

  // getJSON(url) must throw an Error with .status on HTTP errors.
  async function withRetry(getJSON, url, onStatus) {
    for (let a = 0; ; a++) {
      try { return await getJSON(url); }
      catch (e) { if (e.status !== 429 || a >= 2) throw e; onStatus && onStatus("Model server is busy. Retrying in 20 seconds…"); await sleep(20000); }
    }
  }

  async function computeTargets({cat, torn, watches = [], towns = null, getJSON, onStatus, onProg, now = Date.now()}) {
    let pool = cat.features.filter(f => f.properties.DN >= 4);
    if (!pool.length) pool = cat.features.filter(f => f.properties.DN === 3);
    if (!pool.length) return {picks: [], scanned: 0, none: true};
    const b = bbox(pool);
    let step = 0.6, pts = [];
    do { pts = [];
      for (let lat = b[1]; lat <= b[3]; lat += step) for (let lon = b[0]; lon <= b[2]; lon += step) { const s = spcAt(cat, torn, lon, lat); if (s.dn >= 3) pts.push({lat, lon, ...s}); }
      step += 0.15;
    } while (pts.length > MAX_POINTS);
    onStatus && onStatus(`Scanning ${pts.length} grid points with the HRRR…`);
    const chunks = []; for (let i = 0; i < pts.length; i += CHUNK) chunks.push(pts.slice(i, i + CHUNK));
    let done = 0;
    const parts = await Promise.all(chunks.map(async ch => {
      const q = new URLSearchParams({latitude: ch.map(p => p.lat.toFixed(2)).join(","), longitude: ch.map(p => p.lon.toFixed(2)).join(","),
        hourly: HRLY.join(","), models: "gfs_hrrr", forecast_hours: String(HOURS), wind_speed_unit: "kn", timezone: "GMT"});
      let js = await withRetry(getJSON, METEO + "?" + q, onStatus); if (!Array.isArray(js)) js = [js];
      done += ch.length; onProg && onProg(done / pts.length);
      return js;
    }));
    const env = parts.flat();
    const hourStart = now - (now % 3600000);
    const watchTor = watches.filter(w => w.properties.type === "TOR");
    const scored = pts.map((p, i) => {
      const h = env[i]?.hourly; if (!h) return null;
      let best = null;
      h.time.forEach((t, k) => { const ms = new Date(t + "Z").getTime(); if (ms < hourStart) return; const e = evalHour(h, k); if (e && (!best || e.comp > best.comp)) best = {...e, time: new Date(ms).toISOString()}; });
      if (!best) return null;
      const torBonus = p.tp >= 15 ? 3 : p.tp >= 10 ? 2 : p.tp >= 5 ? 1 : p.tp >= 2 ? 0.5 : 0;
      const spc = Math.min(10, (CAT_SCORE[p.dn] || 0) + torBonus + (p.sig ? 1 : 0));
      const inTorWatch = watchTor.some(w => inGeom(p.lon, p.lat, w.geometry));
      const score = clamp(0.5 * spc + 0.5 * best.env + (inTorWatch ? 0.5 : 0), 0, 10);
      return {...p, ...best, spc, inTorWatch, score};
    }).filter(Boolean).sort((a, b) => b.score - a.score);
    // Keep the 12 best chase spots (at least 100 km apart), score photo value for all of them,
    // then blend: overall = 65% chase + 35% photo. The page picks the top 5 for whichever mode is selected.
    const cands = [];
    for (const s of scored) { if (cands.length >= 12) break; if (cands.every(p => kmBetween([p.lat, p.lon], [s.lat, s.lon]) > 100)) cands.push(s); }
    if (!cands.length) return {cands, scanned: scored.length};
    const photoQ = new URLSearchParams({latitude: cands.map(p => p.lat.toFixed(2)).join(","), longitude: cands.map(p => p.lon.toFixed(2)).join(","),
      hourly: "temperature_2m,dew_point_2m,cloud_cover_low,visibility", daily: "sunset", models: "gfs_hrrr", past_days: "1", forecast_days: "2", timezone: "GMT"});
    try { let js = await withRetry(getJSON, METEO + "?" + photoQ, onStatus); if (!Array.isArray(js)) js = [js];
      cands.forEach((p, i) => { try { p.photo = photoScore(p, js[i]); } catch (e) { /* skip */ } }); }
    catch (e) { /* photo scores are optional */ }
    await addHodos(cands, getJSON, onStatus);
    cands.forEach(p => {
      p.chase = p.score;
      p.overall = p.photo ? 0.65 * p.score + 0.35 * p.photo.score : p.score;
      Object.assign(p, describePlace(towns, p.lat, p.lon));
    });
    return {cands, scanned: scored.length};
  }

  // Fill in hodographs for any candidates missing them (one request for all).
  async function addHodos(cands, getJSON, onStatus) {
    const need = cands.filter(p => !p.hodo); if (!need.length) return false;
    const q = new URLSearchParams({latitude: need.map(p => p.lat.toFixed(2)).join(","), longitude: need.map(p => p.lon.toFixed(2)).join(","),
      hourly: PROFILE_VARS.join(","), models: "gfs_hrrr", past_days: "1", forecast_days: "2", wind_speed_unit: "kn", timezone: "GMT"});
    try { let js = await withRetry(getJSON, METEO + "?" + q, onStatus); if (!Array.isArray(js)) js = [js];
      need.forEach((p, i) => { try { p.hodo = hodograph(js[i], new Date(p.time).getTime()); } catch (e) { /* skip */ } }); return true; }
    catch (e) { return false; }
  }

  // Top 5 for a mode ("overall" | "chase" | "photo"), at least 120 km apart.
  function pickBy(cands, mode) {
    const key = p => mode === "photo" ? (p.photo ? p.photo.score : -1) : mode === "chase" ? p.chase : p.overall;
    const out = [];
    for (const s of [...cands].sort((a, b) => key(b) - key(a))) { if (out.length >= 5) break; if (out.every(p => kmBetween([p.lat, p.lon], [s.lat, s.lon]) > 120)) out.push(s); }
    return out;
  }

  return {hodograph, addHodos, CAT_SCORE, clamp, inGeom, kmBetween, spcAt, evalHour, photoScore, describePlace, computeTargets, pickBy, HOURS};
});
