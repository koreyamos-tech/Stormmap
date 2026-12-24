// Background job (GitHub Actions, started every 15 minutes).
//
// Each run: ranks Today / Tomorrow / Day 3, updates the target scorecard, scans radar velocity for couplets, and saves the
// results to the `data` branch (not main, so saving often doesn't rebuild the website). Then, if RUN_MINUTES is set, it
// stays up and keeps scanning couplets every 4 minutes (about once per radar volume scan) and retries anything that failed,
// so coverage doesn't depend on GitHub starting the schedule on time.
//
// Env: STORE_DIR = checkout of the `data` branch (results are copied there and pushed); RUN_MINUTES = how long to stay up.
import { createRequire } from "node:module";
import { writeFileSync, mkdirSync, readFileSync, copyFileSync, existsSync } from "node:fs";
import { inflateSync } from "node:zlib";
import { execFileSync, execFile } from "node:child_process";
import dns from "node:dns";

dns.setDefaultResultOrder("ipv4first"); // runners have no IPv6 route; don't let it stall connections
const require = createRequire(import.meta.url);
const RankCore = require("../rank-core.js"), Land = require("../land.js");
const { updateScorecard } = await import("./scorecard.mjs");
const { updateCouplets } = await import("./couplets.mjs");
const { updateTimers } = await import("./timers.mjs");
const { updateLearn } = await import("./learn.mjs");
const { updateOffshore } = await import("./offshore.mjs");
const { updateArrivals } = await import("./arrivals.mjs");
const { spotterPositions, crowdOnTarget } = await import("./spotters.mjs");
const { updateEvolve } = await import("./evolve.mjs");
const { updateStreams } = await import("./streams.mjs");
const ScanCore = require("../scan-core.js");

const UA = { "User-Agent": "Stormline (github.com/koreyamos-tech/Stormmap)" };
async function getJSON(url) {
  const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(60000) });
  if (!r.ok) { const e = new Error(`${new URL(url).host} returned ${r.status}`); e.status = r.status; throw e; }
  return r.json();
}
async function fetchBytes(url, range) {
  const r = await fetch(url, { headers: range ? { ...UA, Range: range } : UA, signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`${new URL(url).host} returned ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}
async function fetchText(url) {
  const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`${new URL(url).host} returned ${r.status}`);
  return r.text();
}
const inflate = b => new Uint8Array(inflateSync(b));
const radarIO = { fetchBytes, inflate };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (tag, s) => console.log(`${new Date().toISOString().slice(11, 19)} [${tag}] ${s}`);

const towns = JSON.parse(readFileSync("data/towns.json", "utf8"));
mkdirSync("data", { recursive: true });

// ---------- saved state lives on the `data` branch ----------
const STORE = process.env.STORE_DIR || null;
const FILES = ["targets.json", "targets-day2.json", "targets-day3.json", "scorecard.json", "couplets.json", "couplet-shadow.json", "timers.json", "learn.json", "learn-grid.json", "report.json", "offshore.json", "arrivals.json", "evolve.json", "streams.json", "timer-study.json", "storms.json", "gulf.json", "gulf-next.json"];
if (STORE) for (const f of FILES) if (existsSync(`${STORE}/data/${f}`)) copyFileSync(`${STORE}/data/${f}`, `data/${f}`);
// What past storm days taught the app: applied to every ranking, couplet chance and timer this job makes.
function useLearn() { try { const l = JSON.parse(readFileSync("data/learn.json", "utf8")); RankCore.setLearn(l); ScanCore.setLearn(l); } catch { } }
useLearn();
function learn() { try { log("learn", (updateLearn({ RankCore }).notes || []).join(" | ")); useLearn(); } catch (e) { log("learn", `failed: ${e.message}`); }
  try { const r = updateEvolve(); if (!r.skipped) log("evolve", JSON.stringify(r)); } catch (e) { log("evolve", `failed: ${e.message}`); } } // the day's public "how the app is evolving" note
function publish(msg) {
  if (!STORE) return;
  mkdirSync(`${STORE}/data`, { recursive: true });
  for (const f of FILES) if (existsSync(`data/${f}`)) copyFileSync(`data/${f}`, `${STORE}/data/${f}`);
  const git = (...a) => execFileSync("git", ["-C", STORE, ...a], { stdio: "pipe" }).toString();
  git("add", "data");
  if (!git("status", "--porcelain").trim()) return log("save", "no change");
  git("commit", "-q", "-m", msg);
  for (let a = 0; a < 3; a++) {
    try { git("push", "-q", "origin", "HEAD:data"); return log("save", msg); }
    catch (e) { log("save", `push failed (${String(e.message).split("\n")[0]}), retrying`); try { git("pull", "-q", "--rebase", "origin", "data"); } catch { } }
  }
}

// The HRRR's simulated storms for the pick formula (data/storms.json), whenever a newer run is out. Needs Python; without it (or if NOAA's archive
// doesn't answer) the last file is used for up to 7 hours, then rankings go back to the old formula.
let stormsTry = 0;
function storms() {
  if (Date.now() - stormsTry > 9 * 60e3) { stormsTry = Date.now(); try { log("storms", execFileSync("python3", ["scripts/storms.py"], { stdio: "pipe", timeout: 45e3 }).toString().trim().replace("[storms] ", "")); } catch (e) { log("storms", `skipped: ${(String(e.stderr || "").trim() || e.message).split("\n").pop()}`); } }
  try { return JSON.parse(readFileSync("data/storms.json", "utf8")); } catch { return null; }
}

// The offshore storm picture and what comes next there (data/gulf.json, data/gulf-next.json, scripts/sea.py), once a pass. It runs beside everything else, so a slow satellite archive never holds
// up the couplet scan or the timers; whatever is ready is saved with the pass.
let seaRun = null;
function sea() {
  if (!seaRun) seaRun = new Promise(done => execFile("python3", ["scripts/sea.py"], { timeout: 90e3 }, (e, out, err) => { log("sea", String(e ? "skipped: " + (String(err || "").trim() || e.message).split("\n").pop() : out).trim().replace(/\[sea\] /g, "").replace(/\n/g, " | ")); done(); })).finally(() => { seaRun = null; });
  return seaRun;
}

// ---------- rankings ----------
const OUT = "https://www.spc.noaa.gov/products/outlook/";
let lastBuild = 0; // when the model server was last asked for a whole ranking
async function build(day, opts) {
  lastBuild = Date.now();
  const c = opts.cat, issue = c.features[0]?.properties?.ISSUE_ISO || null, file = day === 1 ? "data/targets.json" : `data/targets-day${day}.json`;
  const result = await RankCore.computeTargets({ ...opts, towns, onLand: (la, lo) => Land.near(la, lo, 4), getJSON, day, onStatus: s => log(`day ${day}`, s) });
  // Live Day 1 board only: chasers closing in on storms already going near each target (null when no strong storm is near).
  // Applied by finalize only once learned (learn.mjs, fitCrowdTargets); until then it is logged for the scorecard to verify.
  if (day === 1 && opts.crowd) for (const p of result.cands || []) { const n = opts.crowd(p.lat, p.lon); if (n != null) { p.crowd = n; RankCore.finalize(p); } }
  const out = { generated: new Date().toISOString(), day, issue, window: result.window || (day === 1 ? [c.features[0]?.properties?.VALID_ISO, c.features[0]?.properties?.EXPIRE_ISO] : null),
    scanned: result.scanned, none: !!result.none, grid: result.grid || [], gridF: result.gridF || [], cands: result.cands || [], f: result.f || 1, stormRun: result.stormRun || null };
  writeFileSync(file, JSON.stringify(out)); lastBuild = Date.now();
  log(`day ${day}`, `wrote ${out.cands.length} candidates (scanned ${out.scanned}, outlook ${issue}${out.f === 2 ? `, simulated storms from ${out.stormRun}` : ""})`);
}
const age = f => { try { const j = JSON.parse(readFileSync(f, "utf8")); return { ms: Date.now() - Date.parse(j.generated), issue: j.issue }; } catch { return { ms: Infinity, issue: null }; } };

// Today: refresh when 14+ minutes old (radar and HRRR change fast).
async function today() {
  if (age("data/targets.json").ms < 14 * 60e3) return true;
  try {
    const [cat, torn, watchGj] = await Promise.all([getJSON(`${OUT}day1otlk_cat.nolyr.geojson`), getJSON(`${OUT}day1otlk_torn.nolyr.geojson`),
      getJSON("https://mesonet.agron.iastate.edu/json/spcwatch.py").catch(() => ({ features: [] }))]);
    const watches = watchGj.features.filter(f => new Date(f.properties.expire) > new Date());
    let crowd = null; // chasers converging on storms near each target
    try { const feed = await spotterPositions({ fetchText });
      if (feed?.prev) { const gj = await getJSON("https://mesonet.agron.iastate.edu/geojson/nexrad_attr.geojson");
        const cells = gj.features.map(f => ({ ...f.properties, lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0] })).filter(c => c.max_dbz >= 50 || (parseInt(c.meso) || 0) >= 3 || (c.tvs && c.tvs !== "NONE"));
        crowd = (lat, lon) => crowdOnTarget(feed, cells, lat, lon, RankCore.kmBetween); } } catch (e) { log("day 1", `crowd check skipped: ${e.message}`); }
    await build(1, { cat, torn, watches, radarIO, crowd, storms: storms() });
    return true;
  } catch (e) { log("day 1", `failed: ${e.message} (will retry)`); return false; }
}
// Tomorrow and Day 3: hourly, or right away when SPC issues a new outlook.
async function later(day) {
  try {
    const dcat = await getJSON(`${OUT}day${day}otlk_cat.nolyr.geojson`), issue = dcat.features[0]?.properties?.ISSUE_ISO || null, a = age(`data/targets-day${day}.json`);
    if (a.issue === issue && a.ms < 55 * 60e3) return true;
    const dtorn = day === 2 ? await getJSON(`${OUT}day2otlk_torn.nolyr.geojson`) : null;
    const dprob = day === 3 ? await getJSON(`${OUT}day3otlk_prob.nolyr.geojson`) : null;
    await build(day, { cat: dcat, torn: dtorn, prob: dprob });
    return true;
  } catch (e) { log(`day ${day}`, `failed: ${e.message} (will retry)`); return false; }
}
async function rankings() {
  const ok = [await today()];
  for (const d of [2, 3]) { await sleep(2000); ok.push(await later(d)); }
  // Second chance in the same pass for anything that failed (Open-Meteo hiccups are usually brief).
  if (ok.includes(false)) { await sleep(20000); if (!ok[0]) ok[0] = await today(); for (const d of [2, 3]) if (!ok[d - 1]) ok[d - 1] = await later(d); }
  return ok;
}
async function scorecard() { try { await updateScorecard({ RankCore, getJSON, modelFree: Date.now() - lastBuild > 65e3 }); } catch (e) { log("scorecard", `failed: ${e.message}`); } }
async function couplets() { try { const spotters = await spotterPositions({ fetchText }); await updateCouplets({ RankCore, getJSON, fetchBytes, inflate, towns, spotters }); } catch (e) { log("couplets", `failed: ${e.message}`); } }
async function timers() { try { log("timers", JSON.stringify(await updateTimers({ RankCore, getJSON, fetchBytes, inflate, towns }))); } catch (e) { log("timers", `failed: ${e.message}`); } }

// Lightning beyond radar range (deepwater Gulf): never allowed to hold up or break the rest of the job.
async function offshore() { try { log("offshore", JSON.stringify(await Promise.race([updateOffshore({ fetchBytes, getJSON }), new Promise((_, no) => setTimeout(() => no(new Error("took too long")), 90e3))]))); } catch (e) { log("offshore", `failed: ${e.message}`); } }

// "It just started here" taps from people, pulled from the alerts server. Never allowed to break the rest of the job.
// YouTube live streams for active tornado warnings (only with a YT_API_KEY). Never allowed to break the rest of the job.
async function streams() { try { const r = await updateStreams({ getJSON, towns, RankCore }); if (!r.skipped) log("streams", JSON.stringify(r)); } catch (e) { log("streams", `failed: ${e.message}`); } }
async function arrivals() { try { log("arrivals", JSON.stringify(await updateArrivals({ getJSON }))); } catch (e) { log("arrivals", `failed: ${e.message}`); } }

// ---------- one full pass, then keep scanning couplets ----------
const t0 = Date.now(), RUN = (+process.env.RUN_MINUTES || 0) * 60e3, EVERY = 4 * 60e3;
sea(); await rankings(); await scorecard(); let lastScan = Date.now(); await couplets(); await streams(); await timers(); await arrivals(); learn(); await offshore();
publish("Update targets, scorecard, couplets and timer grades");
for (let k = 1; RUN && t0 + k * EVERY + 60e3 < t0 + RUN; k++) {
  const next = Math.max(t0 + k * EVERY, lastScan + 3 * 60e3); // keep scans at least 3 min apart even if a pass ran long
  if (next + 60e3 > t0 + RUN) break;
  await sleep(Math.max(0, next - Date.now()));
  sea(); lastScan = Date.now(); await couplets(); await streams(); await timers();
  await rankings(); // only rebuilds what's stale or failed
  await scorecard(); await arrivals(); learn(); await offshore();
  publish("Update couplets and any stale rankings");
}
log("done", `ran ${Math.round((Date.now() - t0) / 60e3)} min`);
