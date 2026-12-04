// Arrival reports from people: taps on "Rain started", "Wind hit", "Heavy rain" and "It missed me" in the app.
//
// Radar only shows a storm every few minutes, so radar-graded arrival times are blurry by about 3 minutes, and radar can't
// say what reached someone first (the gust front, the first rain or the heavy core). A tap is exact to the minute and says
// which. This pulls the taps from the alerts server, compares each with the arrival time the app had been showing, and saves
// a summary to data/arrivals.json. Places are kept only to the nearest tenth of a degree; there are no names or phone IDs.
import { readFileSync, writeFileSync } from "node:fs";

const FILE = "data/arrivals.json", DAYS = 30, MIN = 60e3;
const read = f => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };
const med = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };

export function summarize(items, now = Date.now()) {
  const it = items.filter(i => i && now - i.at < DAYS * 86400e3), out = { updated: new Date(now).toISOString(), n: it.length, missed: it.filter(i => i.kind === "missed").length, by: {} };
  for (const what of ["rain", "wind", "core"]) {
    const g = it.filter(i => i.kind === "start" && i.what === what && i.pred), err = g.map(i => (i.at - i.pred) / MIN); // minutes: negative = it came before the time the app showed
    out.by[what] = { n: it.filter(i => i.kind === "start" && i.what === what).length, compared: g.length, medianMin: err.length ? +med(err).toFixed(1) : null, within5: err.filter(e => Math.abs(e) <= 5).length,
      inWindow: g.filter(i => i.win).length ? g.filter(i => i.win && i.at >= i.win[0] && i.at <= i.win[1]).length + " of " + g.filter(i => i.win).length : null };
  }
  out.recent = [...it].sort((a, b) => b.at - a.at).slice(0, 40);
  return out;
}

export async function updateArrivals({ getJSON, now = Date.now() }) {
  const worker = (read(`${process.env.STORE_DIR || "."}/data/alerts.json`) || read("data/alerts.json"))?.worker; // the alerts server's address, saved on the data branch by its own deploy job if (!worker) return { skipped: "no alerts server address yet" };
  const j = await getJSON(worker.replace(/\/$/, "") + "/arrivals"), out = summarize(j.items || [], now);
  writeFileSync(FILE, JSON.stringify(out));
  return { reports: out.n, missed: out.missed, rain: out.by.rain.n, wind: out.by.wind.n, core: out.by.core.n };
}
