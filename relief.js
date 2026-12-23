/* Storm relief: draws the live radar (or, offshore, the satellite storm picture) around a spot as a lit landscape, for the top of Basic.
   Pure drawing, no fetching: Relief.field() samples values 0-15 onto a grid, Relief.paint() lights and colors them. Heights and colors come from
   the data; the only thing added is a fine surface grain in the light, never in the colors, so an edge is where the data puts it. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.Relief = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";
  // Radar dBZ to the same 0-15 scale the satellite picture uses: 5 rain (20 dBZ), 10 strong (35), 13 intense (45+).
  const K = [[0, 0], [8, 1.5], [15, 3.6], [20, 5], [35, 10], [45, 13], [60, 15]];
  const level = d => { if (!(d > 0)) return 0; for (let i = 1; i < K.length; i++) if (d <= K[i][0]) { const a = K[i - 1], b = K[i]; return a[1] + (b[1] - a[1]) * (d - a[0]) / (b[0] - a[0]); } return 15; };
  const C = [[0, 6, 9, 20], [2.5, 8, 16, 38], [5, 14, 52, 92], [8, 20, 106, 140], [10, 46, 172, 152], [11.3, 240, 198, 60], [12.6, 255, 112, 34], [13.6, 236, 28, 84], [14.4, 248, 74, 132], [15, 255, 206, 234]];
  const LUT = new Float32Array(301 * 3); for (let k = 0; k <= 300; k++) { const v = k / 20; let i = 1; while (i < C.length - 1 && v > C[i][0]) i++; const a = C[i - 1], b = C[i], f = (v - a[0]) / (b[0] - a[0]); for (let c = 0; c < 3; c++) LUT[k * 3 + c] = a[c + 1] + (b[c + 1] - a[c + 1]) * f; }
  // view: {la, lo} at pixel (cx, cy), km = km per pixel. sample(la, lo) gives 0-15.
  function field(W, H, view, sample) { const v = new Float32Array(W * H), kx = 111.2 * Math.cos(view.la * Math.PI / 180);
    for (let y = 0, q = 0; y < H; y++) { const la = view.la + (view.cy - y) * view.km / 111.2; for (let x = 0; x < W; x++, q++) v[q] = sample(la, view.lo + (x - view.cx) * view.km / kx); } return v; }
  function blur(a, W, H, r, times = 2) { r = Math.max(1, Math.round(r)); let s = Float32Array.from(a), t = new Float32Array(a.length); const n = 2 * r + 1;
    for (let k = 0; k < times; k++) {
      for (let y = 0; y < H; y++) { const o = y * W; let m = 0; for (let x = -r; x <= r; x++) m += s[o + Math.max(0, Math.min(W - 1, x))]; for (let x = 0; x < W; x++) { t[o + x] = m / n; m += s[o + Math.min(W - 1, x + r + 1)] - s[o + Math.max(0, x - r)]; } }
      for (let x = 0; x < W; x++) { let m = 0; for (let y = -r; y <= r; y++) m += t[Math.max(0, Math.min(H - 1, y)) * W + x]; for (let y = 0; y < H; y++) { s[y * W + x] = m / n; m += t[Math.min(H - 1, y + r + 1) * W + x] - t[Math.max(0, y - r) * W + x]; } } }
    return s; }
  const rnd = (x, y) => { let h = (x * 374761393 + y * 668265263) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967295; };
  const noise = (x, y) => { const i = Math.floor(x), j = Math.floor(y), a = x - i, b = y - j, u = a * a * (3 - 2 * a), w = b * b * (3 - 2 * b); return (rnd(i, j) * (1 - u) + rnd(i + 1, j) * u) * (1 - w) + (rnd(i, j + 1) * (1 - u) + rnd(i + 1, j + 1) * u) * w; };
  // soft: screen pixels of smoothing (more for the satellite's 2.7-mile boxes). px: drawing pixels per screen pixel, so the grain and light look the same on every phone.
  function paint(v0, W, H, px = 1, soft = 1.3) {
    const v = blur(v0, W, H, soft * px), h = blur(v, W, H, 2.2 * px, 1), out = new Uint8ClampedArray(W * H * 4), S = 8.5 / px;
    const g = new Float32Array(W * H); for (let y = 0, q = 0; y < H; y++) for (let x = 0; x < W; x++, q++) { const k = h[q]; g[q] = k < 1 ? k : k + (noise(x / 9 / px, y / 9 / px) * .55 + noise(x / 4 / px, y / 4 / px) * .3 + noise(x / 1.9 / px, y / 1.9 / px) * .15 - .5) * 1.5 * Math.min(1, (k - 1) / 5) * 1; }
    const e = blur(g, W, H, .7 * px, 1), L = [-.55, -.62, .56];
    for (let y = 0, q = 0; y < H; y++) for (let x = 0; x < W; x++, q++) { const k = v[q]; if (k < .4) continue;
      const gx = (e[q + (x < W - 1 ? 1 : 0)] - e[q - (x > 0 ? 1 : 0)]) * .5 * S * .32 * px * px, gy = (e[q + (y < H - 1 ? W : 0)] - e[q - (y > 0 ? W : 0)]) * .5 * S * .32 * px * px, n = Math.sqrt(gx * gx + gy * gy + 1);
      const sh = Math.max(0, (-gx * L[0] - gy * L[1] + L[2]) / n), li = .34 + 1.08 * sh, hi = Math.max(0, sh - .82) * 250 * Math.min(1, k / 12), c = Math.min(300, Math.round(k * 20)) * 3, o = q * 4;
      out[o] = LUT[c] * li + hi; out[o + 1] = LUT[c + 1] * li + hi; out[o + 2] = LUT[c + 2] * li + hi; out[o + 3] = 255 * Math.min(1, (k - .4) / 2.4); }
    return out; }
  return { level, field, paint, blur };
});
