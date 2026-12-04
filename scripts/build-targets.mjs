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
const result = await RankCore.computeTargets({ cat, torn, watches, towns, getJSON, radarIO, onStatus: s => console.log(s) });
const out = {
  generated: new Date().toISOString(),
  issue,
  scanned: result.scanned,
  none: !!result.none,
  cands: result.cands || []
};
mkdirSync("data", { recursive: true });
writeFileSync("data/targets.json", JSON.stringify(out));
console.log(`Wrote ${out.cands.length} candidates (scanned ${out.scanned}, outlook ${issue})`);
