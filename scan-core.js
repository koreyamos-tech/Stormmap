/* Storm timeline engine, shared by the app (browser), the alerts server (Cloudflare Worker) and the
   background job (Node): reads the live NEXRAD mosaic along the storm-motion line through a spot and
   works out what's overhead now, when it passes, when the next storm arrives and when it's all clear.

   Radar: IEM's n0q mosaic tiles (web-mercator). Every color is an exact 0.5 dBZ step in IEM's palette,
   so pixels map back to dBZ through a lookup table built from that palette. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.ScanCore = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";
  const TILE = "https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/nexrad-n0q-900913";
  const PALETTE = "https://mesonet.agron.iastate.edu/data/gis/images/4326/USCOMP/n0q_0.png"; // first 4 KB hold the palette
  const Z = 7;              // zoom 7: about 1 km per pixel, so a 200 km scan crosses only 1 to 2 tiles
  const STORM = 40, END = 35; // dBZ: a thunderstorm core starts at 40; a storm has passed once it drops under 35

  function chunks(b) {
    const out = []; let o = 8;
    while (o + 8 <= b.length) {
      const len = ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
      out.push({ type: String.fromCharCode(b[o + 4], b[o + 5], b[o + 6], b[o + 7]), data: b.subarray(o + 8, o + 8 + len) });
      o += 12 + len;
    }
    return out;
  }
  // Lookup from RGB color to IEM palette index (dBZ = index * 0.5 - 32), from the reference palette bytes.
  function paletteLUT(bytes) {
    const pl = chunks(bytes).find(c => c.type === "PLTE"); if (!pl) throw new Error("no radar palette");
    const lut = new Map();
    for (let i = 0; i < pl.data.length / 3; i++) { const k = (pl.data[i * 3] << 16) | (pl.data[i * 3 + 1] << 8) | pl.data[i * 3 + 2]; if (!lut.has(k)) lut.set(k, i); }
    return lut;
  }
  // Decode one radar tile to dBZ (Float32Array, 0 = nothing). Lean path for palette PNGs (what IEM serves):
  // unfilter the 1-byte indexes, then map the tile's own palette through the lookup once (256 entries, not 65,536 pixels).
  async function decodeTile(bytes, inflate, lut) {
    const ch = chunks(bytes), hd = ch.find(c => c.type === "IHDR").data;
    const W = ((hd[0] << 24) | (hd[1] << 16) | (hd[2] << 8) | hd[3]) >>> 0, H = ((hd[4] << 24) | (hd[5] << 16) | (hd[6] << 8) | hd[7]) >>> 0;
    const depth = hd[8], ctype = hd[9];
    if (depth !== 8 || hd[12] || ctype === 0 || ctype === 4) throw new Error("unsupported png"); // never read an odd tile as "clear"
    const bpp = ctype === 6 ? 4 : ctype === 2 ? 3 : ctype === 4 ? 2 : 1;
    const idat = ch.filter(c => c.type === "IDAT"), n = idat.reduce((s, c) => s + c.data.length, 0), z = new Uint8Array(n);
    let o = 0; for (const c of idat) { z.set(c.data, o); o += c.data.length; }
    const raw = await inflate(z), stride = W * bpp, px = new Uint8Array(W * H * bpp);
    for (let y = 0; y < H; y++) {
      const f = raw[y * (stride + 1)], src = y * (stride + 1) + 1, row = y * stride;
      if (f === 0) { px.set(raw.subarray(src, src + stride), row); continue; }
      for (let x = 0; x < stride; x++) {
        const a = x >= bpp ? px[row + x - bpp] : 0, up = y ? px[row - stride + x] : 0;
        let v = raw[src + x];
        if (f === 1) v += a; else if (f === 2) v += up; else if (f === 3) v += (a + up) >> 1;
        else { const c = (x >= bpp && y) ? px[row - stride + x - bpp] : 0, pp = a + up - c, pa = Math.abs(pp - a), pb = Math.abs(pp - up), pc = Math.abs(pp - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? up : c; }
        px[row + x] = v & 255;
      }
    }
    const out = new Float32Array(W * H), trns = ch.find(c => c.type === "tRNS")?.data;
    const toDbz = (r, g, b) => { const i = lut.get((r << 16) | (g << 8) | b); if (i == null) return 0; const d = i * 0.5 - 32; return d >= 5 ? d : 0; };
    if (ctype === 3) {
      const pal = ch.find(c => c.type === "PLTE").data, map = new Float32Array(256);
      for (let k = 0; k < pal.length / 3; k++) map[k] = trns && k < trns.length && trns[k] < 16 ? 0 : toDbz(pal[k * 3], pal[k * 3 + 1], pal[k * 3 + 2]);
      for (let i = 0; i < W * H; i++) out[i] = map[px[i]];
    } else if (ctype === 6 || ctype === 2) {
      for (let i = 0; i < W * H; i++) { const p = i * bpp; if (ctype === 6 && px[p + 3] < 16) continue; out[i] = toDbz(px[p], px[p + 1], px[p + 2]); }
    }
    return { W, H, dbz: out };
  }
  // Web-mercator pixel position of a point at zoom z.
  function pixelOf(lat, lon, z = Z) {
    const n = 256 * 2 ** z, s = Math.sin(lat * Math.PI / 180);
    return [(lon + 180) / 360 * n, (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n];
  }
  // A dBZ reader with its own tile cache. fetchBytes(url) -> Uint8Array; inflate(Uint8Array) -> Uint8Array (zlib "deflate").
  // layer: "" for the newest radar picture, "-m10m" for the one from 10 minutes earlier (IEM keeps the last hour in 5-minute steps).
  function radarReader({ fetchBytes, inflate, lut, stamp = Math.floor(Date.now() / 300000), z = Z, layer = "" }) {
    const cache = new Map();
    const tile = (x, y) => { const k = x + "/" + y;
      if (!cache.has(k)) cache.set(k, fetchBytes(`${TILE}${layer}/${z}/${x}/${y}.png?_=${stamp}`).then(b => decodeTile(b, inflate, lut))
        .catch(() => { setTimeout(() => cache.delete(k), 15000); return null; })); // a failed tile is retried on the next scan
      return cache.get(k); };
    return async (lat, lon) => {
      const [px, py] = pixelOf(lat, lon, z), t = await tile(Math.floor(px / 256), Math.floor(py / 256));
      if (!t) return null;
      return t.dbz[(Math.floor(py) & 255) * t.W + (Math.floor(px) & 255)];
    };
  }

  // Storm motion from the nearest tracked cells (NEXRAD storm attributes: drct = direction it comes FROM, sknt = knots).
  function motionAt(lat, lon, cells) {
    const k = Math.cos(lat * Math.PI / 180);
    const near = cells.filter(c => c.sknt > 0).map(c => ({ c, d: Math.hypot((c.lon - lon) * 111.2 * k, (c.lat - lat) * 111.2) }))
      .filter(o => o.d < 150).sort((a, b) => a.d - b.d).slice(0, 6);
    if (!near.length) return null;
    let ve = 0, vn = 0, ws = 0;
    for (const { c, d } of near) { const w = 1 / (d + 15), a = ((c.drct + 180) % 360) * Math.PI / 180, sp = c.sknt * 1.852; ve += w * sp * Math.sin(a); vn += w * sp * Math.cos(a); ws += w; }
    ve /= ws; vn /= ws;
    return { ve, vn, kmh: Math.hypot(ve, vn) };
  }

  // Walk upstream from the spot along the storm motion, sampling a strip every km (8 km wide at the spot, wider farther out).
  // now: the radar picture's own time (it runs a few minutes behind the clock), so arrival times aren't late.
  // Returns {kmh, from, horizon, over, next, clear} or null (no tracked storms within 150 km), {slow: true}, or
  // {error: "radar"} when a radar tile couldn't be read: that means UNKNOWN, never "clear".
  //   over:  {leave, open, maxDbz, core}   storm overhead now; open = it reaches past the scan
  //   next:  {arrive, dur, open, maxDbz, core}
  //   clear: {at, open}                    when the last storm in view has passed
  // Learned from graded timers (scripts/learn.mjs): storms arrive / take this much longer or shorter than first predicted.
  let LEARN = null;
  function setLearn(l) { LEARN = l && l.v === 1 ? l : null; }
  const inCoverage = (lat, lon) => lat > 24.5 && lat < 49.5 && lon > -125 && lon < -66.5; // the mosaic covers the lower 48 only
  // dbzAtPrev (optional): a reader for the radar picture from prevMin minutes earlier. With it, the storm's closing speed is
  // MEASURED from how far its leading edge moved between the two pictures, instead of trusting radar storm-tracking motion alone.
  async function scanLine({ lat, lon, cells, dbzAt, now = Date.now(), dbzAtPrev = null, prevMin = 10 }) {
    if (!inCoverage(lat, lon)) return { error: "coverage" };
    const mv = motionAt(lat, lon, cells); if (!mv) return null;
    const { ve, vn, kmh } = mv; if (kmh < 10) return { slow: true, kmh };
    const k = Math.cos(lat * Math.PI / 180), ue = ve / kmh, un = vn / kmh, MAX = Math.min(200, Math.round(kmh * 3));
    const pt = (s, x = 0) => [lat + (-un * s - ue * x) / 111.2, lon + (-ue * s + un * x) / (111.2 * k)];
    const prof = [], lanes = []; // lanes: the dBZ in each of the strip's 5 lanes (left edge to right edge, facing the way the storm moves)
    const GAP = Math.max(3, Math.min(8, Math.round(kmh / 10))); // a storm has passed only after about 6 minutes' worth of quiet radar behind it (3 to 8 km)
    for (let s = 0; s <= MAX + GAP + 1; s++) { let m = 0;
      const half = 4 + 0.08 * s; // the strip widens with distance: a small error in storm direction adds up far out
      const row = [];
      for (const f of [-1, -0.5, 0, 0.5, 1]) { const v = await dbzAt(...pt(s, f * half)); if (v == null) return { error: "radar" }; if (v > m) m = v; row.push(v); }
      prof.push(m); lanes.push(row); }
    const ms = km => km / kmh * 3600e3;
    const gapFrom = i => { for (let j = i; j <= MAX; j++) { let q = true; for (let g = 0; g < GAP; g++) if (!(prof[j + g] < END)) { q = false; break; } if (q) return j; } return null; };
    const seg = (a, b) => { let mx = 0, at = a; for (let j = a; j < Math.max(b, a + 1); j++) if (prof[j] > mx) { mx = prof[j]; at = j; } return { maxDbz: mx, core: pt(at), coreAt: now + ms(at) }; }; // coreAt: when the heaviest part reaches the spot
    const startFrom = i => { for (let j = i; j < MAX; j++) if (prof[j] >= STORM && prof[j + 1] >= STORM) return j; return -1; };
    const res = { kmh, from: (Math.atan2(-ue, -un) * 180 / Math.PI + 360) % 360, horizon: ms(MAX), over: null, next: null, clear: null, nowDbz: Math.max(prof[0], prof[1]) }; // nowDbz: what's over the spot right now
    let i = 0, last = null;
    if (Math.max(prof[0], prof[1]) >= STORM) { const e = gapFrom(0), end = e == null ? MAX : e; res.over = { leave: now + ms(end), open: e == null, ...seg(0, end) }; i = end; last = { end, open: e == null }; }
    const st = startFrom(i);
    if (st >= 0) { const e = gapFrom(st), end = e == null ? MAX : e; res.next = { arrive: now + ms(st), track: now + ms(st), dur: ms(end - st), open: e == null, ...seg(st, end) }; last = { end, open: e == null }; i = end;
      // Where across the strip the storm's front 8 km is (saved with graded timers to study storms that slide past; changes no
      // times): ctr = the middle lane, straight at the spot, has a core; lanes = which of the 5 lanes do ("01100" = left of
      // centre); off = the average sideways distance of those lanes in km (+ = to the right of the storm's motion).
      { const L = [-1, -0.5, 0, 0.5, 1], hit = L.map((_, j) => { for (let r = st; r < Math.min(end, st + 8) + 1 && r < lanes.length; r++) if (lanes[r][j] >= STORM) return 1; return 0; }), hw = 4 + 0.08 * st, nh = hit.reduce((a, b) => a + b, 0);
        res.next.path = { ctr: hit[2], lanes: hit.join(""), off: nh ? +(L.reduce((a, f, j) => a + (hit[j] ? f * hw : 0), 0) / nh).toFixed(1) : null, half: +hw.toFixed(1) }; }
      while (!last.open) { const s2 = startFrom(i); if (s2 < 0) break; const e2 = gapFrom(s2); last = { end: e2 == null ? MAX : e2, open: e2 == null }; i = last.end; } }
    if (last) res.clear = { at: now + ms(last.end), open: last.open };
    // Just passed: the spot is clear, and a storm sits just downstream (its back edge went by a few minutes ago).
    if (!res.over && prof[0] < END && prof[1] < END && prof[2] < END) {
      let s0 = -1, mx = 0;
      for (let s = 1; s <= 15; s++) { let m = 0;
        for (const x of [-4, -2, 0, 2, 4]) { const v = await dbzAt(...pt(-s, x)); if (v == null) { m = 0; break; } if (v > m) m = v; }
        if (s0 < 0 && m >= STORM) s0 = s; if (s0 > 0) mx = Math.max(mx, m); }
      if (s0 > 0) res.passed = { at: now - ms(s0), maxDbz: mx }; // when its back edge went by
    }
    // Measured closing speed: where was this storm's leading edge on the earlier radar picture?
    res.method = 1;
    if (dbzAtPrev && res.next && st > 2) {
      const reach = Math.min(MAX + GAP, st + Math.ceil(kmh * 2.2 * prevMin / 60) + 6); let prev = [], ok = true;
      for (let s = 0; s <= reach + 1 && ok; s++) { let m = 0; const half = 4 + 0.08 * s;
        for (const f2 of [-1, -0.5, 0, 0.5, 1]) { const v = await dbzAtPrev(...pt(s, f2 * half)); if (v == null) { ok = false; break; } if (v > m) m = v; } prev.push(m); }
      if (ok) { let sp = -1; for (let j = 0; j < reach; j++) if (prev[j] >= STORM && prev[j + 1] >= STORM) { sp = j; break; }
        res.method = 2;
        if (sp < 0) res.next.fresh = true;                     // nothing there 10 minutes ago: it just developed (or just moved into view)
        else { const obs = (sp - st) / (prevMin / 60);          // km/h the leading edge really closed at
          res.next.obsKmh = Math.round(obs); res.next.oc = kmh > 0 ? obs / kmh : null; // measured closing speed against tracked speed
          if (obs < 0.25 * kmh) res.next.stalled = true;        // not closing in: don't trust the countdown
          else { const v = Math.max(0.6 * kmh, Math.min(2.2 * kmh, 0.65 * obs + 0.35 * kmh)); res.next.arrive = now + st / v * 3600e3; } } }
    }
    // Is this storm solid enough to tell someone it's coming? It must have a real core (45+ dBZ), be more than a sliver
    // (4+ minutes long, or a 55+ dBZ core), and, when the earlier radar picture was read, already have been there and be closing in.
    if (res.next) { const n = res.next; n.solid = n.maxDbz >= 45 && (n.open || n.dur >= 4 * 60e3 || n.maxDbz >= 55) && !(res.method === 2 && (n.stalled || n.fresh)); }
    const T = LEARN && LEARN.timer, A = T && (res.method === 2 ? T.arrive2 : T.arrive), B = res.method === 2 && A && A.bySpeed && A.bySpeed.active && res.next && res.next.oc != null ? A.bySpeed : null,
      f = B ? (res.next.oc < B.cut ? B.slow : B.fast) : A && A.active ? A.f : 1, g = T && T.pass && T.pass.active ? T.pass.f : 1;
    res.raw = { arrive: res.next ? res.next.arrive : null, leave: res.over ? res.over.leave : null };
    if (f !== 1 || g !== 1) {
      const onlyOver = res.over && !res.next;
      if (res.over) res.over.leave = now + (res.over.leave - now) * g;
      if (res.next) { res.next.arrive = now + (res.next.arrive - now) * f; res.next.dur *= g; }
      if (res.clear) res.clear.at = onlyOver ? res.over.leave : now + (res.clear.at - now) * f;
      res.learned = { f, g };
    }
    // What people feel first is the wind: the gust front runs ahead of the heavy rain. Radar can't see it, so it is placed a few
    // minutes ahead of the rain edge: a starting guess of 4, replaced by what people's "Wind hit" taps show (scripts/learn.mjs).
    if (res.next) { const WL = LEARN && LEARN.timer && LEARN.timer.windLead, lead = WL && WL.active ? WL.min : 4; res.next.windLead = lead; res.next.wind = Math.max(now, res.next.arrive - lead * 60e3); }
    return res;
  }

  // Only a solid storm gets announced with a countdown. Anything less is moved to res.maybe ("watching") and no arrival is promised.
  function firm(res) {
    if (!res || res.error || res.slow || !res.next || res.next.solid) return res;
    res.maybe = res.next; res.next = null; res.clear = res.over ? { at: res.over.leave, open: res.over.open } : null;
    return res;
  }
  // How sure the arrival time is, stated when the prediction is made and graded later (scripts/timers.mjs).
  // p = the chance we expect it to land within 10 minutes. Close, strong, wide storms are easier to time than far, weak, narrow ones.
  // What the learned confidence looks at, as numbers: [1, lead time (0 at 15 min, +1 per 10 min more, capped), weak core (under 50 dBZ), fast (40+ mph)].
  function confX(leadMin, maxDbz, kmh) { return [1, Math.max(-1, Math.min(3, (leadMin - 15) / 10)), maxDbz < 50 ? 1 : 0, kmh >= 64 ? 1 : 0]; }
  function confidence(res, now = Date.now()) {
    const n = res && res.next; if (!n) return null;
    const lead = ((res.raw && res.raw.arrive) || n.arrive) - now, min = lead / 60e3, why = []; let p = 0.8;
    if (min > 45) { p -= 0.25; why.push("still far away"); } else if (min > 25) { p -= 0.12; why.push("a fair way out"); } else if (min < 12) { p += 0.05; why.push("close"); }
    if (n.maxDbz < 45) { p -= 0.15; why.push("weak, could fall apart"); } else if (n.maxDbz >= 55) { p += 0.05; why.push("strong core"); }
    if (!n.open && n.dur < 8 * 60e3) { p -= 0.15; why.push("narrow, could slip past"); }
    if (res.kmh > 90) { p -= 0.05; why.push("moving very fast"); }
    if (n.stalled) { p -= 0.3; why.push("not closing in right now"); } else if (n.fresh) { p -= 0.1; why.push("it just developed"); } else if (n.obsKmh != null) { p += 0.05; why.push("speed measured on two radar pictures"); }
    p = Math.max(0.3, Math.min(0.95, p));
    const raw = +p.toFixed(2), T = LEARN && LEARN.timer, M = T && T.conf2 && T.conf2.active ? T.conf2 : null, C = T && T.conf;
    let cut = [0.55, 0.72], model = false;
    if (M) {
      // Learned confidence (scripts/learn.mjs fitConf2): the measured chance that a call like this lands within 10 minutes,
      // from how far out it is, how strong the core is and how fast the storm is moving. Replaces the rules of thumb above.
      const x = confX(min, n.maxDbz, res.kmh); let z = 0; for (let i = 0; i < x.length; i++) z += (M.w[i] || 0) * x[i];
      p = 1 / (1 + Math.exp(-z)); if (n.stalled) p *= 0.5; else if (n.fresh) p *= 0.8;
      cut = M.levels || [0.65, 0.85]; model = true; why.length = 0;
      if (min > 26) why.push("still a long way out"); else if (min > 20) why.push("a fair way out"); else why.push("close");
      if (n.maxDbz < 50) why.push("weak core, could fall apart"); else if (n.maxDbz >= 55) why.push("strong core");
      if (res.kmh >= 64) why.push("moving fast");
      if (n.stalled) why.push("not closing in right now"); else if (n.fresh) why.push("it just developed");
    } else if (C && C.active && C.map && C.map.length) { const m = C.map; let q = m[m.length - 1][1]; // older fallback: the stated chance re-fit to what graded timers did
      if (p <= m[0][0]) q = m[0][1]; else for (let i = 1; i < m.length; i++) if (p <= m[i][0]) { const a = m[i - 1], b = m[i]; q = b[0] > a[0] ? a[1] + (b[1] - a[1]) * (p - a[0]) / (b[0] - a[0]) : b[1]; break; }
      if (q < p - 0.08) why.push("calls like this have missed more than expected"); p = q; }
    // Learned from where storms sit across their path (scripts/learn.mjs fitEdge, on only once it proves itself on held-back storm
    // days): a storm whose front only reaches the edge of the spot's strip slides past more often than one headed straight at it,
    // so its chance is scaled down by how often edge-only storms really arrived (never up). pre = the chance before this, saved so learning isn't circular.
    const pre = p, E = T && T.edge && T.edge.active ? T.edge : null;
    if (E && n.path && E.all < 0.95) { const ns = n.path.ctr ? E.center : E.edge; p = Math.max(0.05, Math.min(p, p * (1 - ns) / (1 - E.all))); // only ever lowered: "high" has to be earned (scripts/learn.mjs fitConf2)
      if (!n.path.ctr) why.push("headed for the edge of this spot, could slide just past"); }
    const level = p >= cut[1] ? "high" : p >= cut[0] ? "medium" : "low";
    // Anything short of high confidence gets a window, earliest to latest likely arrival, learned from how far off calls at that
    // level have really been (scripts/learn.mjs fitWindow). Only a high-confidence call is shown as a single time.
    let window = null;
    if (level !== "high" && !n.stalled && n.arrive > now) { const W = T && T.window, DEF = { medium: [0.6, 1.3], low: [0.4, 1.4] }, fr = W && W[level] && W[level].active && W[level].r ? W[level].r : DEF[level], left = n.arrive - now;
      let a = now + left * fr[0], b = now + left * fr[1];
      // A call 30+ minutes out is the least reliable about how soon: storms there have come as early as 0.4 of the countdown (Dec 19,
      // 2026 review). Its window starts now, so the countdown never promises time that may not be there.
      if (left >= 30 * 60e3) a = now; if (b - a < 6 * 60e3) { a = Math.min(a, n.arrive - 3 * 60e3); b = Math.max(b, n.arrive + 3 * 60e3); }
      window = [Math.round(Math.max(now, a)), Math.round(b)]; }
    return { p: +p.toFixed(2), raw, level, why, window, model, pre: +pre.toFixed(2) };
  }
  // A window as people see it: rounded out to 5-minute marks (so it reads "4:15 to 4:40"), starting no sooner than a minute from
  // now. The app shows this, and the timer grader saves and grades exactly this, so the grade is about what people were told.
  function roundWindow(w, now = Date.now()) { if (!w) return null; const F = 5 * 60e3; return [Math.max(now + 60e3, Math.floor(w[0] / F) * F), Math.ceil(w[1] / F) * F]; }
  // Biggest dangers of one storm, most serious first, as [rank, icon, text].
  // warn: the NWS warning for the spot (its parameters carry hail size, wind gust, tornado tag); ffw: flash flood warning.
  const HAILN = [[4, "softball"], [3, "teacup"], [2.75, "baseball"], [2.5, "tennis ball"], [2, "egg"], [1.75, "golf ball"], [1.5, "ping pong ball"], [1.25, "half dollar"], [1, "quarter"], [0.88, "nickel"], [0.75, "penny"]];
  const hailName = v => (HAILN.find(([h]) => v >= h - 0.01) || [0, "small"])[1];
  function cellNear(ll, cells, km = 25) {
    const k = Math.cos(ll[0] * Math.PI / 180); let best = null, bd = km;
    for (const c of cells) { const d = Math.hypot((c.lon - ll[1]) * 111.2 * k, (c.lat - ll[0]) * 111.2); if (d < bd) { bd = d; best = c; } }
    return best;
  }
  function dangers(sg, kmh, cells, warn = null, ffw = false) {
    const c = cellNear(sg.core, cells), P = (warn && warn.parameters) || {}, out = [];
    if (warn && warn.event === "Tornado Warning") out.push([100, "tornado", /OBSERVED/i.test((P.tornadoDetection || [])[0] || "") ? "Tornado confirmed" : "Tornado possible"]);
    else if (c && c.tvs && c.tvs !== "NONE") out.push([90, "tornado", "Strong rotation: tornado possible"]);
    else if (c && isSupercell(c)) out.push([65, "tornado", "Supercell (rotating storm)"]);
    else if (c && (parseInt(c.meso) || 0) >= 5) out.push([65, "tornado", "Rotating storm"]);
    const hail = Math.max(parseFloat((P.maxHailSize || [])[0]) || 0, c ? +c.max_size || 0 : 0);
    if (hail >= 0.75) out.push([hail >= 1.75 ? 86 : hail >= 1 ? 76 : 55, "hail", `Hail up to ${hail}" (${hailName(hail)})`]);
    else if (c && c.posh >= 30) out.push([50, "hail", "Hail possible"]);
    const gust = parseInt((P.maxWindGust || [])[0]) || 0;
    if (gust) out.push([gust >= 70 ? 88 : 74, "wind", `Wind gusts to ${gust} mph`]);
    else if (kmh >= 65 || sg.maxDbz >= 58) out.push([45, "wind", "Strong gusts"]);
    if (ffw) out.push([80, "flood", "Flash flooding"]);
    else if (sg.maxDbz >= 50) out.push([40, "rain", "Heavy rain"]);
    out.push([35, "thunder", "Lightning"]);
    return out.sort((a, b) => b[0] - a[0]);
  }

  // A supercell: NEXRAD storm tracking rates the storm's mesocyclone (rotation) at strength 5+ inside a 50+ dBZ core, or
  // shows a TVS in a 45+ dBZ core, within 230 km of the radar (rotation detection gets unreliable farther out).
  function isSupercell(c) {
    const meso = parseInt(c.meso) || 0, tvs = c.tvs && c.tvs !== "NONE";
    return (c.range == null || c.range <= 230) && ((meso >= 5 && c.max_dbz >= 50) || (tvs && c.max_dbz >= 45));
  }
  // Who confirmed a storm report (NWS Local Storm Reports carry the source): spotters, officials, instruments or the public.
  function reportSource(src) {
    const s = String(src || "").trim(), l = s.toLowerCase();
    if (/trained spotter|storm chaser|amateur radio|skywarn/.test(l)) return { label: /chaser/.test(l) ? "Storm chaser" : /amateur/.test(l) ? "Ham radio spotter" : "Trained spotter", kind: "spotter", confirmed: true };
    if (/emergency|law enf|fire|nws|official|911|park|highway|federal|dept|department|county|state|utility/.test(l)) return { label: s.replace(/Mngr/i, "manager").replace(/Hig$/, "Highways"), kind: "official", confirmed: true };
    if (/mesonet|asos|awos|cocorahs|co-?op|buoy|gauge|c-man|wxcoder/.test(l)) return { label: s, kind: "instrument", confirmed: true };
    if (/broadcast|media|social/.test(l)) return { label: s, kind: "media", confirmed: false };
    return { label: s ? (/public/.test(l) ? "Public report" : s) : "Report", kind: "public", confirmed: false };
  }
  return { setLearn, confidence, confX, roundWindow, firm, TILE, PALETTE, Z, STORM, END, inCoverage, isSupercell, reportSource, chunks, paletteLUT, decodeTile, pixelOf, radarReader, motionAt, scanLine, dangers, hailName, cellNear };
});
