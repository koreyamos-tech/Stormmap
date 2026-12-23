// Why don't the wind and moisture profiles save? Prints only.
import { createRequire } from 'module'; const R = createRequire(import.meta.url)(process.cwd() + '/rank-core.js');
const g = (await (await fetch('https://raw.githubusercontent.com/koreyamos-tech/Stormmap/data/data/learn-grid.json')).json())['2026-12-23'], pts = g.rows.map(r => ({ lat: r[0], lon: r[1], ms: r[13] * 3600e3 }));
let n = 0; const getJSON = async u => { const t = Date.now(); try { const r = await fetch(u, { signal: AbortSignal.timeout(60000) }), b = await r.text(); console.log(`call ${++n}: ${r.status} ${Date.now() - t} ms, url ${u.length}, body ${b.length}`, r.ok ? '' : b.slice(0, 400)); if (!r.ok) { const e = new Error('open-meteo ' + r.status); e.status = r.status; throw e; } return JSON.parse(b); } catch (e) { console.log('  error', Date.now() - t, 'ms', e.name, e.message, e.cause?.code || ''); throw e; } };
pts.push(...pts.slice(0, 43)); console.log(pts.length, 'spots (the most a day can have)');
try { const x = await R.profileExtras(pts, getJSON); console.log('saved', x.filter(Boolean).length, x[0], x[60]); } catch (e) { console.log('FAILED', e.message); }
