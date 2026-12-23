// Level III radar decoder: reads one NEXRAD Level III product file (as the NWS sends it) into radials of real values.
// Used by the app (with bzip.js loaded first for decompression) and by Node scripts/tests.
//
// Products handled (all "digital radial" products, packet 16):
//   153 N0B super-res reflectivity (dBZ)      154 N0G super-res base velocity (m/s, negative = toward the radar)
//    99 N0U base velocity (m/s)                94 N0Q digital reflectivity (dBZ)
//   161 N0C correlation coefficient (0-1.05)  159 N0X differential reflectivity (dB)
//    56 N0S storm-relative velocity (knots, 16 levels, 1 km x 1 degree; run-length packet AF1F). The radar's average storm
//       motion is in the header (stormMotion: knots, degrees the storms move FROM). The couplet scanner's backup source.
//    37 NCR composite reflectivity (dBZ, 16 levels of 5, 1 km grid out to 232 km; raster packet BA07/BA0F), with the radar's
//       storm table in its graphic block (stormCells: ID, position, TVS, mesocyclone, hail, VIL, max dBZ, top, motion). This is
//       what IEM's storm-tracking feed is made from, so it is the backup for storm cells and for storm timers.
// Format: NWS ICD for the RPG to Class 1 User, 2620001 (message header, product description block, symbology block).
(function (root, factory) {
  // (the bzip2 reader is looked up only when a compressed file is read, and in a way bundlers don't follow: the alerts server
  // bundles this file but only reads uncompressed products)
  if (typeof module === "object" && module.exports) { const req = typeof require === "function" ? require : null; module.exports = factory(() => req("seek-bzip")); }
  else root.L3Core = factory(() => root.L3Bz);
})(typeof self !== "undefined" ? self : this, function (bzip) {
  const KNOWN = new Set([37, 56, 94, 99, 153, 154, 159, 161]);
  const NAMES = { 37: "NCR", 56: "N0S", 94: "N0Q", 99: "N0U", 153: "N0B", 154: "N0G", 159: "N0X", 161: "N0C" };

  // Where the product message starts: files carry a short text (WMO) header first. The message header's first halfword
  // is the product code, and the product description block starts 18 bytes in with a -1 divider.
  function findStart(dv) {
    for (let o = 0; o < Math.min(200, dv.byteLength - 120); o++) {
      const code = dv.getInt16(o); if (KNOWN.has(code) && dv.getInt16(o + 18) === -1 && dv.getInt16(o + 30) === code) return o;
    }
    return -1;
  }

  // level (0-255) -> value, from the product's threshold halfwords. 0 = no signal, 1 = range folded (both null).
  function levelMap(code, dv, h) {
    const T = new Float32Array(256).fill(NaN);
    if (code === 56 || code === 37) { // 16 data-level halfwords: high byte = flags (0x80: special code, 0x01: negative), low byte = value (knots)
      for (let l = 0; l < 16; l++) { const w = dv.getUint16(h + 60 + l * 2), v = w & 0xff;
        T[l] = w & 0x8000 ? (v === 3 ? -9999 : NaN) : (w & 0x0100 ? -v : v); }
      return T;
    }
    if (code === 161 || code === 159) { // scaled float encoding: value = (level - offset) / scale
      const scale = dv.getFloat32(h + 60), offset = dv.getFloat32(h + 64);
      for (let l = 2; l < 256; l++) T[l] = (l - offset) / scale;
    } else { // minimum value, increment (both x10) and number of levels
      const min = dv.getInt16(h + 60) / 10, inc = dv.getInt16(h + 62) / 10, n = dv.getInt16(h + 64);
      for (let l = 2; l < Math.min(256, n + 2); l++) T[l] = min + (l - 2) * inc;
    }
    T[1] = -9999; // range folded: a value no display range includes, so it can be painted purple
    return T;
  }

  function parse(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const h = findStart(dv); if (h < 0) throw new Error("not a supported Level III product");
    const code = dv.getInt16(h + 30);
    const day = dv.getInt16(h + 40), secs = dv.getInt32(h + 42);
    const out = {
      code, name: NAMES[code], lat: dv.getInt32(h + 20) / 1000, lon: dv.getInt32(h + 24) / 1000, heightFt: dv.getInt16(h + 28),
      vcp: dv.getInt16(h + 34), time: Date.UTC(1970, 0, day, 0, 0, secs), // volume scan start (day 1 = 1 Jan 1970)
      elev: dv.getInt16(h + 58) / 10, levels: levelMap(code, dv, h),
    };
    if (code === 56) { out.unit = "kt"; out.stormMotion = { kt: dv.getInt16(h + 100) / 10, dir: dv.getInt16(h + 102) / 10 }; }
    // The symbology block: compressed (bzip2) right after the 120-byte headers when halfword 51 says so.
    const comp = code === 56 || code === 37 ? 0 : dv.getInt16(h + 100); // N0S keeps storm motion in that halfword, and is never compressed
    let sym, so;
    if (comp === 1) { const raw = bzip().decode(u8.subarray(h + 120)); sym = raw instanceof Uint8Array ? raw : new Uint8Array(raw); so = 0; }
    else { sym = u8; so = h + dv.getInt32(h + 108) * 2; }
    const sv = new DataView(sym.buffer, sym.byteOffset, sym.byteLength);
    if (sv.getInt16(so) !== -1) throw new Error("symbology block not found");
    let p = so + 16; // block divider, id, length, layers; layer divider, layer length
    const pk = sv.getUint16(p);
    if (pk === 0xBA0F || pk === 0xBA07) { // raster: rows from the north edge, each run-length coded like the radials below
      const nRows = sv.getInt16(p + 18); let q = p + 22; const rows = [];
      for (let r = 0; r < nRows; r++) { const nb = sv.getInt16(q), row = new Uint8Array(nRows); let b = 0;
        for (let k = 0; k < nb && b < nRows; k++) { const x = sym[q + 2 + k], run = x >> 4, lev = x & 15; for (let n = 0; n < run && b < nRows; n++) row[b++] = lev; }
        rows.push(row); q += 2 + nb; }
      out.raster = { n: nRows, resKm: 1, rows }; out.radials = [];
      // Graphic block: pages of text packets (code 8: color, x, y, characters; code 1: x, y, characters).
      out.text = []; const go = dv.getInt32(h + 112) * 2;
      if (go > 0 && h + go + 10 < dv.byteLength && dv.getInt16(h + go) === -1 && dv.getInt16(h + go + 2) === 2) { let g = h + go + 10; const pages = dv.getInt16(h + go + 8);
        for (let pg = 0; pg < pages && g + 4 <= dv.byteLength; pg++) { const end = g + 4 + dv.getInt16(g + 2); g += 4;
          while (g + 4 <= end && g + 4 <= dv.byteLength) { const code = dv.getUint16(g), len = dv.getUint16(g + 2), skip = code === 8 ? 6 : code === 1 ? 4 : -1;
            if (skip > 0) { let t = ""; for (let k = g + 4 + skip; k < g + 4 + len && k < dv.byteLength; k++) t += String.fromCharCode(dv.getUint8(k)); out.text.push(t); }
            g += 4 + len; }
          g = end; } }
      return out;
    }
    if (pk === 0xAF1F) { // run-length radials (16 levels): each byte = run length (high 4 bits) and level (low 4 bits)
      const firstBin = sv.getInt16(p + 2), nBins = sv.getInt16(p + 4), nRad = sv.getInt16(p + 12);
      out.nBins = nBins; out.rangeScale = sv.getInt16(p + 10); out.gateKm = 1; out.firstKm = firstBin;
      p += 14; const radials = [];
      for (let r = 0; r < nRad; r++) {
        const nh = sv.getInt16(p), az = sv.getInt16(p + 2) / 10, daz = sv.getInt16(p + 4) / 10, data = new Uint8Array(nBins);
        let b = 0; for (let k = 0; k < nh * 2 && b < nBins; k++) { const x = sym[p + 6 + k], run = x >> 4, lev = x & 15; for (let n = 0; n < run && b < nBins; n++) data[b++] = lev; }
        radials.push({ az, daz, data }); p += 6 + nh * 2;
      }
      out.radials = radials;
      return out;
    }
    if (pk !== 16) throw new Error("unsupported packet " + pk);
    const firstBin = sv.getInt16(p + 2), nBins = sv.getInt16(p + 4), scale = sv.getInt16(p + 10), nRad = sv.getInt16(p + 12);
    out.nBins = nBins; out.rangeScale = scale;
    out.gateKm = code === 94 ? 1 : 0.25; // super-res and N0U/N0C: 250 m bins; N0Q: 1 km
    out.firstKm = firstBin * out.gateKm;
    p += 14; const radials = [];
    for (let r = 0; r < nRad; r++) {
      const nb = sv.getInt16(p), az = sv.getInt16(p + 2) / 10, daz = sv.getInt16(p + 4) / 10;
      radials.push({ az, daz, data: sym.subarray(p + 6, p + 6 + nb) });
      p += 6 + nb + (nb & 1);
    }
    out.radials = radials;
    return out;
  }

  // Ground distance (km) along the beam for a slant range at this tilt (4/3 earth radius model; tiny at 0.5 degrees).
  const RE = 6371 * 4 / 3;
  function groundKm(slantKm, elevDeg) {
    const e = elevDeg * Math.PI / 180, hgt = Math.sqrt(slantKm * slantKm + RE * RE + 2 * slantKm * RE * Math.sin(e)) - RE;
    return RE * Math.asin(slantKm * Math.cos(e) / (RE + hgt));
  }

  // Value at a point: azimuth (degrees from north) and ground range (km) from the radar. null = no data.
  function at(prod, azDeg, kmGround) {
    const rad = prod._byAz || (prod._byAz = (() => { const a = new Array(3600); for (const r of prod.radials) { const s = Math.round(r.az * 10), n = Math.max(1, Math.round(r.daz * 10)); for (let k = 0; k < n; k++) a[(s + k) % 3600] = r; } return a; })());
    const k = Math.round(((azDeg % 360) + 360) % 360 * 10) % 3600, r = rad[k] || rad[(k + 1) % 3600] || rad[(k + 3599) % 3600]; if (!r) return null; // radials can leave a 0.1 degree gap between them
    const bin = Math.floor((kmGround - prod.firstKm) / prod.gateKm); if (bin < 0 || bin >= r.data.length) return null;
    const v = prod.levels[r.data[bin]]; return Number.isNaN(v) ? null : v;
  }

  // Composite reflectivity (NCR) at a point: dBZ, 0 = nothing there, null = outside this radar's picture.
  function rasterAt(prod, lat, lon) {
    const R = prod.raster; if (!R) return null;
    const x = (lon - prod.lon) * 111.32 * Math.cos((lat + prod.lat) / 2 * Math.PI / 180), y = (lat - prod.lat) * 110.574;
    if (Math.hypot(x, y) > R.n / 2 * R.resKm - 2) return null;
    const c = Math.floor(x / R.resKm + R.n / 2), r = Math.floor(R.n / 2 - y / R.resKm); if (r < 0 || c < 0 || r >= R.n || c >= R.n) return null;
    const v = prod.levels[R.rows[r][c]]; return Number.isNaN(v) || v < 5 ? 0 : v;
  }
  // The radar's storm table (NCR graphic block) as storm cells, with the same field names as IEM's nexrad_attr feed.
  // Lines look like: "    M0  309/  8 TVS    13   30/ 30/ 0.75    30  65 10.2 >18.1  226/ 16  " (range in nautical miles).
  function stormCells(prod, siteId) {
    const out = [], D = Math.PI / 180, num = x => { const v = parseFloat(String(x).replace(/[<>]/g, "")); return Number.isFinite(v) ? v : 0; };
    for (const raw of prod.text || []) { const line = String(raw).replace(/([<>])\s+/g, "$1"); // "< 2.8" -> "<2.8"
      const m = /^\s*([A-Z]\d)\s+(\d+)\/\s*(\d+)\s+(TVS|ETVS|NONE)\s+(\S+)\s+(?:(\S+?)\/\s*(\S+?)\/\s*(\S+)|UNKNOWN)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(?:(\d+)\/\s*(\d+)|NEW)/.exec(line); if (!m) continue;
      const az = +m[2], km = +m[3] * 1.852, lat = prod.lat + km * Math.cos(az * D) / 110.574, lon = prod.lon + km * Math.sin(az * D) / (111.32 * Math.cos((prod.lat + lat) / 2 * D));
      out.push({ nexrad: siteId, storm_id: m[1], azimuth: az, range: +m[3], tvs: m[4], meso: m[5], posh: num(m[6] || 0), poh: num(m[7] || 0), max_size: num(m[8] || 0), vil: num(m[9]), max_dbz: num(m[10]),
        max_dbz_height: num(m[11]), top: num(m[12]), drct: m[13] ? +m[13] : 0, sknt: m[14] ? +m[14] : 0, lat: +lat.toFixed(4), lon: +lon.toFixed(4), valid: new Date(prod.time).toISOString() });
    }
    return out;
  }

  // ---------- colors ----------
  const hex = h => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
  const ramp = stops => v => { if (v <= stops[0][0]) return stops[0][1]; for (let i = 1; i < stops.length; i++) if (v <= stops[i][0]) { const [a, ca] = stops[i - 1], [b, cb] = stops[i], f = (v - a) / (b - a); return ca.map((c, k) => Math.round(c + (cb[k] - c) * f)); } return stops[stops.length - 1][1]; };
  // Velocity, knots: standard green toward the radar, red away; brighter with speed, gray near zero.
  const VEL = ramp([[-100, hex("#c0fff0")], [-70, hex("#02fc02")], [-40, hex("#06c501")], [-10, hex("#068f03")], [-1, hex("#7c977b")], [1, hex("#987777")], [10, hex("#a20000")], [40, hex("#d80000")], [70, hex("#fe0000")], [100, hex("#ffc0e0")]]);
  // Reflectivity, dBZ: the NWS steps.
  const DBZ = [[5, "#04e9e7"], [10, "#019ff4"], [15, "#0300f4"], [20, "#02fd02"], [25, "#01c501"], [30, "#008e00"], [35, "#fdf802"], [40, "#e5bc00"], [45, "#fd9500"], [50, "#fd0000"], [55, "#d40000"], [60, "#bc0000"], [65, "#f800fd"], [70, "#9854c6"], [75, "#fdfdfd"]].map(([v, c]) => [v, hex(c)]);
  // Correlation coefficient: low values (purple/blue) inside a storm can mean debris; near 1 (pink/white) is plain rain.
  const CC = ramp([[0.2, hex("#16165c")], [0.45, hex("#0b33c4")], [0.65, hex("#00aaff")], [0.75, hex("#33cc33")], [0.85, hex("#ffff00")], [0.9, hex("#ff9900")], [0.95, hex("#ff0000")], [0.97, hex("#bb0055")], [1.0, hex("#ffccff")], [1.05, hex("#ffffff")]]);
  // level byte -> RGBA (packed little-endian Uint32), per product: 0 = transparent.
  // refColor (optional): dBZ -> [r, g, b, a 0-255], the app's own reflectivity colors; without it the NWS steps are used.
  let refColor = null; function setRefColor(fn) { refColor = fn; }
  function lut(prod, minVal = null) {
    const L = new Uint32Array(256), put = (l, [r, g, b], a = 255) => { L[l] = (a << 24 | b << 16 | g << 8 | r) >>> 0; };
    for (let l = 1; l < 256; l++) { const v = prod.levels[l]; if (Number.isNaN(v)) continue;
      if (v === -9999) { if (prod.code === 154 || prod.code === 99) put(l, [119, 0, 125], 200); continue; } // range folded: purple
      if (prod.code === 154 || prod.code === 99) put(l, VEL(v * 1.94384));
      else if (prod.code === 161) { if (v >= 0.2) put(l, CC(v)); }
      else if (prod.code === 153 || prod.code === 94) { if (v >= (minVal ?? 5)) { if (refColor) { const c = refColor(v); if (c[3] > 0) put(l, c, c[3]); } else { let c = DBZ[0][1]; for (const [t, cc] of DBZ) if (v >= t) c = cc; put(l, c); } } }
    }
    return L;
  }

  // Paint the product onto any Web Mercator grid: latRows[j] / lonCols[i] are the latitude of each pixel row and the longitude of
  // each pixel column (in Mercator, rows and columns are independent). Pixels beyond rangeKm, or below minVal for reflectivity,
  // stay transparent. Returns a Uint32Array of packed RGBA, one per pixel. This is what the app calls for the exact area on
  // screen at the screen's own pixel size, so the picture stays sharp at every zoom.
  // smooth: blend the four nearest gates (two radials x two range bins) like other radar apps do, instead of drawing each gate as
  // a hard block. For velocity, gates are only blended when their speeds are close (within maxSpread levels, 0.5 m/s each), so a
  // tight couplet (strong inbound beside strong outbound) stays sharp and is never smeared into gray.
  function renderGrid(prod, latRows, lonCols, { rangeKm = 230, minVal = null, smooth = true } = {}) {
    const D = Math.PI / 180, lat0 = prod.lat, lon0 = prod.lon, kmLat = 110.574, W = lonCols.length, H = latRows.length;
    const byAz = new Array(3600); for (const r of prod.radials) { const s0 = Math.round(r.az * 10), n = Math.max(1, Math.round(r.daz * 10)); for (let k = 0; k < n; k++) byAz[(s0 + k) % 3600] = r; }
    for (let k = 0, last = null; k < 7200; k++) { const q = k % 3600; if (byAz[q]) last = byAz[q]; else if (last) byAz[q] = last; } // close rounding gaps between radials
    const L = lut(prod, minVal), out = new Uint32Array(W * H), g = prod.gateKm, f0 = prod.firstKm, dLon = new Float64Array(W);
    const vel = prod.code === 154 || prod.code === 99, maxSpread = vel ? 24 : 255;
    // radials in azimuth order, each with its center angle, for finding the two radials either side of a pixel
    const ord = [...prod.radials].sort((a, b) => a.az - b.az), cen = ord.map(r => r.az + r.daz / 2), idx = new Map(ord.map((r, k) => [r, k]));
    for (let i = 0; i < W; i++) dLon[i] = lonCols[i] - lon0;
    for (let j = 0; j < H; j++) {
      const lat = latRows[j], ky = (lat - lat0) * kmLat; if (Math.abs(ky) > rangeKm) continue;
      const kx = 111.32 * Math.cos((lat + lat0) / 2 * D), row = j * W;
      for (let i = 0; i < W; i++) {
        const x = dLon[i] * kx, rk = Math.sqrt(x * x + ky * ky); if (rk > rangeKm) continue;
        let az = Math.atan2(x, ky) / D; if (az < 0) az += 360;
        const r = byAz[Math.round(az * 10) % 3600]; if (!r) continue;
        const b = ((rk - f0) / g) | 0; if (b < 0 || b >= r.data.length) continue;
        let lev = r.data[b];
        if (smooth && lev >= 2) {
          const k1 = idx.get(r), n = ord.length; let ka = k1, kb = k1, t;
          let d = az - cen[k1]; if (d > 180) d -= 360; if (d < -180) d += 360;
          if (d >= 0) { kb = (k1 + 1) % n; let span = cen[kb] - cen[k1]; if (span < 0) span += 360; t = span > 0 ? d / span : 0; }
          else { ka = (k1 - 1 + n) % n; let span = cen[k1] - cen[ka]; if (span < 0) span += 360; t = span > 0 ? 1 + d / span : 1; }
          const fb = (rk - f0) / g - 0.5, b0 = Math.max(0, Math.floor(fb)), u = Math.min(1, Math.max(0, fb - b0)), ra = ord[ka].data, rb = ord[kb].data;
          const q00 = ra[b0], q01 = ra[b0 + 1], q10 = rb[b0], q11 = rb[b0 + 1];
          if (q00 >= 2 && q01 >= 2 && q10 >= 2 && q11 >= 2) {
            const mx = Math.max(q00, q01, q10, q11), mn = Math.min(q00, q01, q10, q11);
            if (mx - mn <= maxSpread) lev = Math.round((q00 * (1 - u) + q01 * u) * (1 - t) + (q10 * (1 - u) + q11 * u) * t);
          }
        }
        const c = L[lev]; if (c) out[row + i] = c;
      }
    }
    return out;
  }

  // The whole radar disk as one image (tests, previews): W pixels wide, rows spaced in Web Mercator. Returns {w, h, rgba, bounds}.
  function render(prod, { W = 1600, rangeKm = 230, minVal = null } = {}) {
    const D = Math.PI / 180, lat0 = prod.lat, lon0 = prod.lon, dLat = rangeKm / 110.574, dLon = rangeKm / (111.32 * Math.cos(lat0 * D));
    const merc = la => Math.log(Math.tan(Math.PI / 4 + la * D / 2)), yN = merc(lat0 + dLat), yS = merc(lat0 - dLat), H = Math.round(W * (yN - yS) / (2 * dLon * D));
    const latRows = new Float64Array(H), lonCols = new Float64Array(W);
    for (let j = 0; j < H; j++) latRows[j] = 2 * Math.atan(Math.exp(yN - (j + 0.5) / H * (yN - yS))) / D - 90;
    for (let i = 0; i < W; i++) lonCols[i] = lon0 - dLon + (i + 0.5) / W * 2 * dLon;
    return { w: W, h: H, rgba: new Uint8ClampedArray(renderGrid(prod, latRows, lonCols, { rangeKm, minVal }).buffer), bounds: [[lat0 - dLat, lon0 - dLon], [lat0 + dLat, lon0 + dLon]] };
  }

  return { parse, at, rasterAt, stormCells, groundKm, render, renderGrid, setRefColor, NAMES };
});
