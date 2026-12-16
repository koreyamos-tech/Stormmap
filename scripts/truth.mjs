// When did the storm really arrive? The one answer every part of the app grades and learns from.
//
// Timers are checked against the national radar mosaic, a new picture every 5 minutes, and the mosaic also runs a few minutes
// behind the radars themselves. So for some timers the nearest radar's own low-level scans (every 1.5 to 5 minutes) are read
// too (scripts/timers.mjs radarArrival), giving l3Arrive: much closer to when the storm reached the spot.
//
// Real arrival = l3Arrive when the radar scans were read; otherwise the mosaic time moved earlier by the mosaic's typical delay,
// measured on every timer that has both (the median gap, pulled toward zero while there are few). Until 20 timers have both,
// no delay is assumed and the mosaic time is used as it is.
//
// Learning (learn.mjs), the daily grade (scorecard.mjs) and the timer stats (timers.mjs) all use this, so countdowns are tuned to
// when storms really arrive, not to when the mosaic shows them. Ending a countdown early is the safe side to be on.
const MIN = 60e3, NEED = 20;

export function mosaicLag(done) {
  const d = (done || []).filter(p => p.l3Arrive && p.actArrive && !p.gapArrive).map(p => (p.actArrive - p.l3Arrive) / MIN)
    .filter(x => Math.abs(x) < 15).sort((a, b) => a - b), n = d.length;
  if (n < NEED) return { n, need: NEED, min: 0, active: false };
  const med = n % 2 ? d[(n - 1) / 2] : (d[n / 2 - 1] + d[n / 2]) / 2;
  return { n, need: NEED, min: +Math.max(-2, Math.min(8, med * n / (n + 10))).toFixed(2), active: true };
}

// truth(done).at(p) -> the real arrival time of timer p (ms), or null if the storm never arrived.
export function truth(done) {
  const lag = mosaicLag(done);
  const at = p => p.l3Arrive && p.actArrive && Math.abs(p.actArrive - p.l3Arrive) < 15 * MIN ? p.l3Arrive : p.actArrive ? Math.round(p.actArrive - lag.min * MIN) : null;
  return { lag, at };
}

// The score for one timer, -1 to +1. at = real arrival (null = the storm never arrived).
// A single time (high confidence): within 3 min +1, 5 min +0.7, 10 min +0.3, 20 min -0.5, worse -1.
// A window (medium or low confidence, as shown in the app): arriving inside it scores by how narrow it was, so a wide window
// that is easy to hit earns less than a tight one (6 min or less +1, 10 min +0.85, 15 min +0.7, 20 min +0.55, 30 min +0.4,
// wider +0.25). Outside it: within 3 min of an edge 0, within 10 min -0.5, farther -1.
// A storm that never arrived: -0.5 (storms falling apart is partly nature).
export function timerScore(p, at) {
  if (at == null) return -0.5;
  if (p.win && p.win[1] > p.win[0]) {
    const [a, b] = p.win, w = (b - a) / MIN;
    if (at >= a && at <= b) return w <= 6 ? 1 : w <= 10 ? 0.85 : w <= 15 ? 0.7 : w <= 20 ? 0.55 : w <= 30 ? 0.4 : 0.25;
    const off = (at < a ? a - at : at - b) / MIN; return off <= 3 ? 0 : off <= 10 ? -0.5 : -1;
  }
  const m = Math.abs(at - p.predArrive) / MIN;
  return m <= 3 ? 1 : m <= 5 ? 0.7 : m <= 10 ? 0.3 : m <= 20 ? -0.5 : -1;
}

// A day's storm timers, added up as each one is graded (scripts/timers.mjs, saved as timers.json days[...]).
// timers.json keeps only the newest 400 graded timers, and a busy storm day makes 300 to 500, so by the time a day is graded
// (and re-checked for 30 hours) most of its timers were already trimmed and the grade rested on a few leftovers. These running
// totals keep every timer of the day. Days run 12:00 UTC to 12:00 UTC, by when the timer was made, like the report card.
// Stakes follow the stated confidence: a high-confidence call counts 1.5 times, medium once, low half.
export const CONF_WT = { high: 1.5, medium: 1, low: 0.5 };
export const timerDay = ms => new Date(ms - 12 * 3600e3).toISOString().slice(0, 10);
export const graded = p => !p.gapArrive && !!(p.actArrive || p.status === "noshow"); // a radar outage around the arrival: left out
// Warned in time: the storm got there no sooner than 2 minutes before the countdown ended. The countdown ends at the wind, about
// 4 minutes ahead of the rain the radar sees: before a single time, or before the early edge of a window. This is the safety side of a
// timer (did people get their warning before it hit?), graded beside how precise the time was.
export const WARN_LEAD = 4, WARN_TOL = 2;
export const countdownEnd = p => (p.win && p.win[1] > p.win[0] ? p.win[0] : p.predArrive) - WARN_LEAD * 60e3;
export const emptyTally = () => ({ came: 0, warned: 0, n: 0, sw: 0, w: 0, on: 0, miss: 0, nw: 0, high: 0, medium: 0, low: 0, in10: 0, hiIn10: 0, noshow: 0, close: 0, passed: 0, faded: 0 });
export function addTally(d, p, T) {
  if (!graded(p)) return d;
  const at = T.at(p), s = timerScore(p, at), w = CONF_WT[p.conf] || 1, in10 = at != null && Math.abs(at - p.predArrive) <= 10 * 60e3;
  d.n++; d.sw = +(d.sw + s * w).toFixed(3); d.w = +(d.w + w).toFixed(2);
  if (s >= 0.85) d.on++; if (s < 0) d.miss++; if (p.win) d.nw++; if (p.conf in CONF_WT) d[p.conf]++;
  if (in10) { d.in10++; if (p.conf === "high") d.hiIn10++; }
  if (p.status === "noshow") { d.noshow++; if (p.why in d) d[p.why]++; }
  if (at != null) { d.came++; if (at >= countdownEnd(p) - WARN_TOL * 60e3) d.warned++; }
  return d;
}
export const tallyOf = (list, T) => list.reduce((d, p) => addTally(d, p, T), emptyTally());
