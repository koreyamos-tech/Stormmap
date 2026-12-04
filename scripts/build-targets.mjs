// Runs in GitHub Actions every 15 minutes: ranks today's targets and writes data/targets.json,
// so the app can show rankings instantly instead of scanning the HRRR on the phone.
import { createRequire } from "node:module";
import { writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";

const require = createRequire(import.meta.url);
const RankCore = require("../rank-core.js");

const UA = { "User-Agent": "Stormmap target board (github.com/koreyamos-tech/Stormmap)" };
async function getJSON(url) {
  const r = await fetch(url, { headers: UA });
  if (!r.ok) { const e = new Error(`${new URL(url).host} returned ${r.status}`); e.status = r.status; throw e; }
  return r.json();
}

const [cat, torn, watchGj] = await Promise.all([
  getJSON("https://www.spc.noaa.gov/products/outlook/day1otlk_cat.nolyr.geojson"),
  getJSON("https://www.spc.noaa.gov/products/outlook/day1otlk_torn.nolyr.geojson"),
  getJSON("https://mesonet.agron.iastate.edu/json/spcwatch.py").catch(() => ({ features: [] }))
]);
const watches = watchGj.features.filter(f => new Date(f.properties.expire) > new Date());
const issue = cat.features[0]?.properties?.ISSUE_ISO || null;

async function fetchBytes(url, range) {
  const r = await fetch(url, { headers: range ? { ...UA, Range: range } : UA });
  if (!r.ok) throw new Error(`${new URL(url).host} returned ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}
const radarIO = { fetchBytes, inflate: b => new Uint8Array(inflateSync(b)) };

const towns = JSON.parse(readFileSync("data/towns.json", "utf8"));
mkdirSync("data", { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function build(day, file, opts) {
  const c = opts.cat;
  const issue = c.features[0]?.properties?.ISSUE_ISO || null;
  const result = await RankCore.computeTargets({ ...opts, towns, getJSON, day, onStatus: s => console.log(`[day ${day}] ${s}`) });
  const out = { generated: new Date().toISOString(), day, issue, window: result.window || (day === 1 ? [c.features[0]?.properties?.VALID_ISO, c.features[0]?.properties?.EXPIRE_ISO] : null), scanned: result.scanned, none: !!result.none, grid: result.grid || [], cands: result.cands || [] };
  writeFileSync(file, JSON.stringify(out));
  console.log(`[day ${day}] wrote ${out.cands.length} candidates (scanned ${out.scanned}, outlook ${issue})`);
}

// Today: every run (live radar, 15-minute refresh).
try { await build(1, "data/targets.json", { cat, torn, watches, radarIO }); }
catch (e) { console.log(`[day 1] failed: ${e.message}`); process.exitCode = 0; }

// Tomorrow and Day 3: once an hour, or right away when SPC issues a new outlook.
const OUT = "https://www.spc.noaa.gov/products/outlook/";
for (const day of [2, 3]) {
  const file = `data/targets-day${day}.json`;
  try {
    const dcat = await getJSON(`${OUT}day${day}otlk_cat.nolyr.geojson`);
    const issue = dcat.features[0]?.properties?.ISSUE_ISO || null;
    let old = null; try { old = JSON.parse(readFileSync(file, "utf8")); } catch {}
    const fresh = old && old.issue === issue && Date.now() - new Date(old.generated).getTime() < 55 * 60 * 1000;
    if (fresh) { console.log(`[day ${day}] still fresh, skipping`); continue; }
    const dtorn = day === 2 ? await getJSON(`${OUT}day2otlk_torn.nolyr.geojson`) : null;
    const dprob = day === 3 ? await getJSON(`${OUT}day3otlk_prob.nolyr.geojson`) : null;
    await sleep(3000);
    await build(day, file, { cat: dcat, torn: dtorn, prob: dprob });
  } catch (e) { console.log(`[day ${day}] failed: ${e.message}`); }
}

// Track record: freeze forecasts, then check them against storm reports.
try { const { updateScorecard } = await import("./scorecard.mjs"); await updateScorecard({ RankCore, getJSON }); }
catch (e) { console.log(`[scorecard] failed: ${e.message}`); }

// Couplet track record: log the couplets the app would show and check them against tornado reports.
try { const { updateCouplets } = await import("./couplets.mjs"); await updateCouplets({ RankCore, getJSON, fetchBytes, inflate: b => new Uint8Array(inflateSync(b)), towns }); }
catch (e) { console.log(`[couplets] failed: ${e.message}`); }
