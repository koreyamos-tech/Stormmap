// Trial of the new pick formula on live data: prints, saves nothing.
import { createRequire } from 'module'; import { readFileSync } from 'fs'; const R = createRequire(import.meta.url)(process.cwd() + '/rank-core.js');
const getJSON = async u => { const r = await fetch(u, { headers: { 'User-Agent': 'Stormline (github.com/koreyamos-tech/Stormmap)' }, signal: AbortSignal.timeout(60000) }); if (!r.ok) { const e = new Error(new URL(u).host + ' ' + r.status); e.status = r.status; throw e; } return r.json(); };
const O = 'https://www.spc.noaa.gov/products/outlook/', [cat, torn] = await Promise.all([getJSON(O + 'day1otlk_cat.nolyr.geojson'), getJSON(O + 'day1otlk_torn.nolyr.geojson')]);
const storms = JSON.parse(readFileSync('data/storms.json', 'utf8')), towns = JSON.parse(readFileSync('data/towns.json', 'utf8')); console.log('storms', { ...storms, uh: storms.uh.length }, 'risk levels', cat.features.map(f => f.properties.LABEL).join(' '));
for (const s of [null, storms]) { const r = await R.computeTargets({ cat, torn, towns, getJSON, storms: s }); console.log(`\n${s ? 'NEW' : 'OLD'} f=${r.f} scanned ${r.scanned}`);
  for (const p of R.pickBy(r.cands || [], 'chase')) console.log(p.place.padEnd(34), 'chase', p.chase.toFixed(1), 'spc', p.spc, 'env', p.env.toFixed(1), 'tp', p.tp, 'uh', p.uh, 'torP', p.torP, 'any', p.tor.any, 'learn', p.learn.d); if (s) console.log('row', JSON.stringify(r.gridF[0])); }
// a phone opening without the file: same as OLD
