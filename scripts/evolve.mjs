// "How the app is evolving": one short public entry per day saying what the app learned and what changed, without the
// how. It builds trust that the app keeps improving, without handing anyone the methods.
//
// Written once a day, on the first pass after 7 AM Central, covering the time since the last entry. Two sources:
//  1) What the app learned from verified storms (data/learn.json): more storms checked, a correction switched on or off.
//     Counts are fine to share; thresholds, weights and features are not.
//  2) What changed in the app (commits on main): each commit becomes one plain line for its area. A commit whose message
//     has a line starting "Public:" uses that text instead, so the wording can be chosen by hand. A commit with
//     "Public: -" is left out.
// Output: data/evolve.json, read by the app.
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const FILE = "data/evolve.json";
const read = f => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };

// One vague line per area. First match wins, so the more specific areas come first.
const AREAS = [
  [/freez|stuck|loop forever|crash/i, "Reliability: fixed a problem that could delay updates."],
  [/spotter|chaser|crowd/i, "Tornado detection: started collecting a new signal to test alongside radar."],
  [/couplet|rotation|tornado detection|replay|velocity|scan/i, "Tornado detection: sharpened how the radar scan looks for rotation."],
  [/timer|arrival|countdown|confidence|gust front/i, "Storm timers: refined how arrival times and their confidence are worked out."],
  [/grad|score|report card|destination/i, "Grading: made the daily report card fairer to how chasing really works."],
  [/map|tag|key|layer/i, "Map: made the map easier to read."],
  [/target|rank|board|outlook/i, "Targets: adjusted how the morning target board is built."],
  [/lightning|offshore/i, "Lightning: improved tracking of storms beyond radar range."],
  [/hourly|forecast|week/i, "Forecast: made the forecast cards clearer and steadier."],
  [/fix|stale/i, "Reliability: fixed a problem that could delay updates."],
  [/basic|advanced|card|intro|about|look|rename|icon/i, "App: cleaned up the layout and wording."],
];

function commits(sinceMs) {
  try {
    const out = execFileSync("git", ["log", `--since=${new Date(sinceMs).toISOString()}`, "--format=%x1e%s%x1f%b", "origin/main"], { stdio: ["ignore", "pipe", "ignore"] }).toString();
    return out.split("\x1e").filter(Boolean).map(c => { const [subject, body = ""] = c.split("\x1f"); return { subject: subject.trim(), body }; });
  } catch {
    try { // shallow or detached checkout: fall back to HEAD
      const out = execFileSync("git", ["log", `--since=${new Date(sinceMs).toISOString()}`, "--format=%x1e%s%x1f%b"], { stdio: ["ignore", "pipe", "ignore"] }).toString();
      return out.split("\x1e").filter(Boolean).map(c => { const [subject, body = ""] = c.split("\x1f"); return { subject: subject.trim(), body }; });
    } catch { return []; }
  }
}

// The counts and switches worth comparing from one day to the next (nothing that reveals how anything works).
function snapshot(l) {
  if (!l) return null;
  return {
    couplets: l.couplet?.n ?? 0, rankDays: l.rank?.days ?? 0, torPicks: l.tor?.n ?? 0,
    timers: Math.max(l.timer?.arrive?.n ?? 0, l.timer?.arrive2?.n ?? 0),
    on: { rank: !!l.rank?.active, tor: !!l.tor?.active, couplet: !!l.couplet?.active,
      timer: !!(l.timer?.arrive?.active || l.timer?.arrive2?.active || l.timer?.pass?.active), timing: !!l.timing?.active, crowd: !!l.crowd?.active },
    f: { rank: l.rank?.f || 1, tor: l.tor?.f || 1 }, // which formula a correction belongs to: starting over with a new one isn't "stopped beating"
  };
}
const NAMES = { rank: "target rankings", tor: "tornado odds", couplet: "rotation chances", timer: "storm timers", timing: "target timing", crowd: "the chaser-crowd hint" };

export function updateEvolve({ now = Date.now() } = {}) {
  const ev = read(FILE) || { days: [] };
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit", hour: "numeric", hourCycle: "h23" });
  const parts = Object.fromEntries(fmt.formatToParts(new Date(now)).map(p => [p.type, p.value]));
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  const snap = snapshot(read("data/learn.json"));
  if (+parts.hour < 7 || ev.days[0]?.date === date) return { skipped: true };

  const since = ev.at ? Date.parse(ev.at) : now - 24 * 3600e3, lines = [], prev = ev.last;
  // 1) What it learned
  if (snap && prev) {
    const d = k => snap[k] - (prev[k] || 0);
    const learned = [];
    if (d("timers") > 0) learned.push(`${d("timers")} storm arrival time${d("timers") === 1 ? "" : "s"}`);
    if (d("couplets") > 0) learned.push(`${d("couplets")} rotation find${d("couplets") === 1 ? "" : "s"}`);
    if (d("torPicks") > 0) learned.push(`${d("torPicks")} target pick${d("torPicks") === 1 ? "" : "s"}`);
    if (learned.length) lines.push(`Checked ${learned.join(", ")} against what really happened, and folded the results into its corrections.`);
    for (const k of Object.keys(NAMES)) { if ((snap.f[k] || 1) !== (prev.f?.[k] || 1)) continue;
      if (snap.on[k] && !prev.on?.[k]) lines.push(`A new correction for ${NAMES[k]} passed its test on held-back storms and is now on.`);
      if (!snap.on[k] && prev.on?.[k]) lines.push(`A correction for ${NAMES[k]} stopped beating the original on held-back storms, so it was switched off.`);
    }
  }
  // 2) What changed
  const seen = new Set();
  for (const c of commits(since)) {
    const pub = c.body.split("\n").map(x => x.trim()).find(x => /^Public:/i.test(x));
    if (pub) { const txt = pub.replace(/^Public:\s*/i, "").trim(); if (txt && txt !== "-" && !seen.has(txt)) { seen.add(txt); lines.push(txt); } continue; }
    const area = AREAS.find(([re]) => re.test(c.subject));
    if (area && !seen.has(area[1])) { seen.add(area[1]); lines.push(area[1]); }
  }
  if (!lines.length) lines.push("No changes today. It keeps checking its calls against what happened.");

  ev.days = [{ date, lines: lines.slice(0, 6) }, ...ev.days].slice(0, 30);
  ev.at = new Date(now).toISOString(); ev.last = snap || prev || null;
  writeFileSync(FILE, JSON.stringify(ev));
  return { date, lines: lines.length };
}
