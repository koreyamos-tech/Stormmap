/* Storm timers for spots radar can't reach (platforms, rigs, boats in the deepwater Gulf), shared by the app and the alerts server.
   data/gulf-next.json (scripts/sea.py, every ~4 minutes) holds, for boxes about 5.5 miles across: minutes since the last lightning within 10
   miles, and the chance that lightning comes within 10 miles (or, if it's there now, that it ends) by several times ahead, plus the chance of a
   strong storm by radar's measure. Fitted on 90 past stretches of 4 hours and tested on storm days it hadn't seen (CLAUDE.md, "Offshore timers"). */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.SeaNext = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";
  const MIN = 60e3, OLD = 25 * MIN, NEAR = 10, CLEAR = 30; // minutes: "here now" = a flash in the last 10; all clear = 30 without one
  const un = (z, n) => { const b = atob(z), v = new Uint8Array(n); let k = 0; for (let i = 0; i + 1 < b.length; i += 2) { const c = b.charCodeAt(i + 1); v.fill(b.charCodeAt(i), k, k + c); k += c; } if (k !== n) throw new Error("offshore file cut short"); return v; };
  function decode(j) { const n = j.ny * j.nx, u = z => un(z, n); return { ...j, ok: u(j.ok), ago: u(j.ago), c: j.c.map(u), s0: u(j.s0), s: j.s.map(u) }; }
  const box = (g, la, lo) => { const y = Math.round((la - g.la0) / g.d), x = Math.round((lo - g.lo0) / g.d); return y < 0 || x < 0 || y >= g.ny || x >= g.nx ? -1 : y * g.nx + x; };
  const covers = (g, la, lo) => { const q = box(g, la, lo); return q >= 0 && !!g.ok[q]; };
  // The chance curve (0 at the start, straight lines between the times ahead), and when it reaches a share of its full height.
  const at = (H, P, m) => { let a = 0, p = 0; for (let i = 0; i < H.length; i++) { if (m <= H[i]) return p + (P[i] - p) * (m - a) / (H[i] - a); a = H[i]; p = P[i]; } return p; };
  const when = (H, P, q) => { let a = 0, p = 0; for (let i = 0; i < H.length; i++) { if (P[i] >= q) return P[i] > p ? a + (H[i] - a) * (q - p) / (P[i] - p) : a; a = H[i]; p = P[i]; } return H[H.length - 1]; };
  // Earliest and latest likely time: on held-back days 12 to 15% of storms that came were earlier than this window and about 20% later.
  function window_(H, P, t, now) { const F = P[P.length - 1], a = t + when(H, P, 0.15 * F) * MIN, b = t + when(H, P, 0.8 * F) * MIN; return [Math.max(now + MIN, a), Math.max(now + 5 * MIN, b)]; }
  // The chance within the next m minutes from now, given it hasn't happened in the minutes since the file was made.
  const ahead = (H, P, el, m) => { const a = at(H, P, el), b = at(H, P, Math.min(el + m, H[H.length - 1])); return a >= 0.98 ? 1 : Math.max(0, (b - a) / (1 - a)); };
  // Everything about one spot: null = not covered or no fresh file (unknown, never "clear").
  function look(g, la, lo, now = Date.now()) {
    if (!g || now - g.t > OLD || now < g.t - 5 * MIN) return null; const q = box(g, la, lo); if (q < 0 || !g.ok[q]) return null;
    const el = Math.max(0, (now - g.t) / MIN), ago = g.ago[q], P = g.c.map(v => v[q] / 50), S = g.s.map(v => v[q] / 50), here = ago <= NEAR, last = ago < 60 ? g.t - ago * MIN : null;
    const r = { t: g.t, ago: ago < 60 ? ago + el : null, here, last, clearAt: last && last + CLEAR * MIN > now ? last + CLEAR * MIN : null, s0: g.s0[q] / 50, mv: motion(g.mv, la, lo), start: null, end: null, strong: null, p30: 0, p60: 0, p90: 0 };
    if (here) { const F = P[P.length - 1], w = window_(g.he, P, g.t, now); r.end = { p: F, from: w[0], to: w[1], open: F < 0.6 }; } // open: may go on past what can be called
    else { r.p30 = ahead(g.hl, P, el, 30); r.p60 = ahead(g.hl, P, el, 60); r.p90 = ahead(g.hl, P, el, 90); const w = window_(g.hl, P, g.t, now); r.start = { p: r.p60, from: w[0], to: w[1] }; }
    { const w = window_(g.hs, S, g.t, now); r.strong = { p: ahead(g.hs, S, el, 60), from: w[0], to: w[1] }; }
    return r;
  }
  function motion(m, la, lo) { if (!m) return null; const y = Math.max(0, Math.min(m.u.length - 1.001, (la - m.la0) / m.d)), x = Math.max(0, Math.min(m.u[0].length - 1.001, (lo - m.lo0) / m.d)), j = y | 0, i = x | 0, b = y - j, a = x - i;
    const f = A => (A[j][i] * (1 - a) + A[j][i + 1] * a) * (1 - b) + (A[j + 1][i] * (1 - a) + A[j + 1][i + 1] * a) * b, u = f(m.u), v = f(m.v), kmh = Math.hypot(u, v); return kmh < 8 ? null : { u, v, kmh, to: (Math.atan2(u, v) * 180 / Math.PI + 360) % 360 }; }
  // "7 in 10": chances are said in tenths, and never as a sure thing either way.
  const tenths = p => p < 0.1 ? "less than 1 in 10" : `${Math.max(1, Math.min(9, Math.round(p * 10)))} in 10`;
  // What to call it. now: lightning within 10 miles; wait: it has been there in the last 30 minutes; likely / could: on the way; rain: a strong
  // storm without lightning over the spot; rainsoon; some: a small chance; quiet.
  function level(r) { return !r ? "unknown" : r.here ? "now" : r.p60 >= 0.55 ? "likely" : r.clearAt ? "wait" : r.p60 >= 0.3 ? "could" : r.s0 >= 0.5 ? "rain" : r.strong.p >= 0.5 ? "rainsoon" : r.p90 >= 0.1 || r.strong.p >= 0.2 ? "some" : "quiet"; }
  return { decode, covers, look, level, tenths, motion, OLD, CLEAR, NEAR };
});
