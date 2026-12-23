// Offline checks for the alerts server's delivery and warnings logic: node worker/test/alerts.test.mjs
// No network: every outside call is faked.
import assert from "node:assert/strict";
const W = await import("../src/index.js");
const H = 3600e3, now = Date.parse("2026-12-11T20:00:00Z");
let pass = 0; const t = async (name, fn) => { await fn(); pass++; console.log("ok", name); };

const sub = (id, prefs = {}) => ({ id, sub: { endpoint: "https://fcm.googleapis.com/x/" + id, keys: {} }, spot: [35, -97], prefs, tz: "America/Chicago" });
const run = () => { const r = { n: 0, pushes: 0, errs: [] }; r.fail = (w, e) => r.errs.push(w + ": " + e); return r; };
const tor = (id, extra = {}) => ({ key: "w:KOUN.TOW.0" + id + ":L0", urgent: true, ttl: 1800, title: "Tornado Warning", body: "x", exp: now + 30 * 60e3, ...extra });

await t("no cap on urgent pushes: 300 phones under a tornado warning all get it in one run", async () => {
  const queue = Array.from({ length: 300 }, (_, i) => [sub("p" + i), tor(1)]), sent = {}, r = run();
  const res = await W.sendAll(r, queue, sent, {}, now, async () => 201);
  assert.equal(res.pushed, 300); assert.equal(res.deferred, 0);
});
await t("lookups don't use up room for pushes", async () => {
  const r = run(); r.n = 200; // a run that already made 200 lookups (the old limit was 45 for both)
  const res = await W.sendAll(r, [[sub("a"), tor(1)], [sub("b"), tor(1)]], {}, {}, now, async () => 201);
  assert.equal(res.pushed, 2);
});
await t("a failed urgent push is tried again on later runs until the warning ends, and isn't counted as sent", async () => {
  const sent = {}, q = [[sub("a"), tor(2)]];
  for (let i = 0; i < 5; i++) { const res = await W.sendAll(run(), q, sent, {}, now + i * 120e3, async () => 503); assert.equal(res.pushed, 0); }
  const rec = sent["w:KOUN.TOW.02:L0:a"]; assert.ok(!rec.ok); assert.ok(rec.tries >= 5);
  const later = await W.sendAll(run(), q, sent, {}, now + 600e3, async () => 201); assert.equal(later.pushed, 1);
  assert.ok(sent["w:KOUN.TOW.02:L0:a"].ok);
  // once the warning has ended, no more tries
  const s2 = { "w:KOUN.TOW.03:L0:a": { at: now, tries: 9 } };
  const gone = await W.sendAll(run(), [[sub("a"), tor(3)]], s2, {}, now + 31 * 60e3, async () => 201); assert.equal(gone.pushed, 0);
});
await t("a failed urgent push gets one quick second try in the same run", async () => {
  let calls = 0; const res = await W.sendAll(run(), [[sub("a"), tor(4)]], {}, {}, now, async () => (++calls === 1 ? 0 : 201));
  assert.equal(calls, 2); assert.equal(res.pushed, 1);
});
await t("404/410 still removes the phone", async () => {
  const res = await W.sendAll(run(), [[sub("a"), tor(5)]], {}, {}, now, async () => 410); assert.deepEqual(res.gone, ["a"]);
});
await t("non-urgent pushes keep 3 tries and the 3-in-12-hours cap", async () => {
  const m = i => ({ key: "o:" + i, urgent: false, ttl: 3600, title: "Outlook", body: "x" }), sent = {};
  const res = await W.sendAll(run(), [1, 2, 3, 4].map(i => [sub("a"), m(i)]), sent, {}, now, async () => 201);
  assert.equal(res.pushed, 3); assert.equal(sent["o:4:a"].skip, "cap");
  assert.equal(W.canSend({ at: now, tries: 3 }, m(9), now), false); assert.equal(W.canSend({ at: now, tries: 2 }, m(9), now), true);
});
await t("canSend: a warning recorded the old way (tries without a record of success) isn't resent", async () => {
  assert.equal(W.canSend({ at: now, ok: true }, tor(1), now), false);
});

await t("warnings on by default: an alert record with no warnings setting still gets tornado warnings", async () => {
  const a = { event: "Tornado Warning", ends: new Date(now + H).toISOString(), parameters: { VTEC: ["/O.NEW.KOUN.TO.W.0042.261211T2000Z-261211T2100Z/"] } };
  assert.equal(W.warningAlerts([a], sub("a", {})).length, 1);
  assert.equal(W.warningAlerts([a], sub("a", { warnings: false })).length, 0);
});

const sbw = { features: [
  { geometry: { type: "Polygon", coordinates: [[[-98, 34], [-96, 34], [-96, 36], [-98, 36], [-98, 34]]] }, properties: { wfo: "OUN", phenomena: "TO", significance: "W", eventid: 42, status: "NEW", expire: new Date(now + H).toISOString(), polygon_end: new Date(now + 40 * 60e3).toISOString(), tornadotag: "OBSERVED", damagetag: "CONSIDERABLE", is_emergency: false } },
  { geometry: { type: "Polygon", coordinates: [[[-98, 34], [-96, 34], [-96, 36], [-98, 36], [-98, 34]]] }, properties: { wfo: "OUN", phenomena: "SV", significance: "W", eventid: 7, status: "CAN", expire: new Date(now + H).toISOString() } },
  { geometry: { type: "Polygon", coordinates: [[[-98, 34], [-96, 34], [-96, 36], [-98, 36], [-98, 34]]] }, properties: { wfo: "SJU", phenomena: "FF", significance: "W", eventid: 3, status: "CON", expire: new Date(now - 60e3).toISOString() } },
  { geometry: { type: "Polygon", coordinates: [[[-98, 34], [-96, 34], [-96, 36], [-98, 36], [-98, 34]]] }, properties: { wfo: "OUN", phenomena: "MA", significance: "W", eventid: 1, status: "NEW", expire: new Date(now + H).toISOString() } },
] };
await t("backup warnings from Iowa State keep the NWS warning's key and danger level", async () => {
  const al = W.sbwToAlerts(sbw, now);
  assert.equal(al.length, 1); // cancelled, expired and marine warnings are skipped
  const a = al[0].properties; assert.equal(a.event, "Tornado Warning"); assert.equal(W.vtecKey(a), "KOUN.TOW.0042");
  assert.equal(W.dangerLevel(a), 2);
  // the same warning from the NWS has the same key, so it is never sent twice when the source switches
  assert.equal(W.vtecKey({ parameters: { VTEC: ["/O.CON.KOUN.TO.W.0042.000000T0000Z-261211T2100Z/"] } }), "KOUN.TOW.0042");
  assert.equal(W.warningAlerts([a], sub("a", {})).length, 1);
});
await t("offices outside the lower 48 get the right 4-letter ID", async () => {
  const g = { features: [{ ...sbw.features[0], properties: { ...sbw.features[0].properties, wfo: "SJU", phenomena: "FF", damagetag: "" } }] };
  assert.equal(W.vtecKey(W.sbwToAlerts(g, now)[0].properties), "TJSJ.FFW.0042");
});

await t("heartbeat: a failed warnings lookup shows up right away and the warnings age keeps growing", async () => {
  let hb = W.nextBeat({}, "fast", now, null, { src: "nws", missing: 0, errs: [] });
  assert.equal(hb.warn, "ok"); assert.equal(hb.warnOk, now);
  assert.equal(W.nextBeat(hb, "fast", now + 120e3, null, { src: "nws", missing: 0, errs: [] }), null); // nothing new: no write
  const bad = W.nextBeat(hb, "fast", now + 240e3, null, { src: "nws", missing: 4, errs: ["NWS national alerts: api.weather.gov 503"] });
  assert.equal(bad.warn, "failing"); assert.equal(bad.warnOk, now); assert.match(bad.probs.msg, /503/);
  const bk = W.nextBeat(bad, "fast", now + 360e3, null, { src: "backup", missing: 0, errs: ["x"] });
  assert.equal(bk.warn, "backup"); assert.equal(bk.warnOk, now + 360e3);
  const err = W.nextBeat(bk, "fast", now + 400e3, "boom"); assert.equal(err.err.msg, "boom"); assert.equal(err.warnOk, now + 360e3);
});

await t("made-up sign-ups: removed after 3 days if no push was ever accepted; real and older records kept", async () => {
  const mk = (id, ep, extra) => ({ id, sub: { endpoint: ep }, created: now - 4 * 86400e3, ...extra });
  const subs = { old: mk("old", "e0"), fake: mk("fake", "e1", { v: 2 }), real: mk("real", "e2", { v: 2, seen: now }), slot2: mk("slot2", "e2", { v: 2 }),
    young: mk("young", "e3", { v: 2, created: now - 86400e3 }), alerted: mk("alerted", "e4", { v: 2 }) };
  const { drop, prove } = W.unproven(subs, [{ "w:KOUN.TOW.0001:L0:alerted": { at: now, ok: true } }, null, {}], now);
  assert.deepEqual(drop, ["fake"]); assert.deepEqual(prove.sort(), ["alerted", "slot2"]);
});

await t("arrival timers: every spot near a storm is checked, nearest storm first; the overflow takes turns", async () => {
  const L = n => Array.from({ length: n }, (_, i) => ({ id: "s" + i })), d = s => 150 - +s.id.slice(1) % 150;
  const few = W.pickSpots(L(90), d, now); assert.equal(few.length, 90); assert.equal(few[0].id, "s89"); // the old limit was 4
  const many = L(400), D = s => +s.id.slice(1) / 3, seen = new Set();
  for (let r = 0; r < 12; r++) { const p = W.pickSpots(many, D, now + r * 120e3); assert.equal(p.length, W.SCAN_MAX); assert.equal(new Set(p).size, W.SCAN_MAX);
    for (let i = 0; i < W.SCAN_NEAR; i++) assert.equal(p[i].id, "s" + i); p.forEach(x => seen.add(x.id)); }
  assert.equal(seen.size, 400); // nobody is left out for long
  const all = new Set(); for (let r = 0; r < 31; r++) W.pickSpots(many, () => null, now + r * 120e3).forEach(x => all.add(x.id)); // backup radar: distances unknown
  assert.equal(all.size, 400);
});
await t("couplet alerts: nearest first, from where the rotation is now, and ones already sent don't block a new one", async () => {
  const c = (id, dLat) => ({ id, pmax: 0.4, last: new Date(now - 3 * 60e3).toISOString(), lat: 35 + dLat, lon: -97, place: id, vrotMax: 50 }), s = { ...sub("a"), prefs: { couplets: true } }, cp = { recent: [c("far", 0.7), c("mid", 0.4), c("near", 0.1)] };
  const first = W.coupletAlerts(cp, [], s, now, {}); assert.deepEqual(first.map(m => m.key), ["c:near", "c:mid"]); assert.match(first[0].body, /^Near near, 7 mi N of your spot/);
  const sent = {}; await W.sendAll(run(), first.map(m => [s, m]), sent, {}, now, async () => 201);
  assert.deepEqual(W.coupletAlerts(cp, [], s, now, sent).map(m => m.key), ["c:far"]);
});
// ---- offshore (satellite lightning) ----
const M = 60e3, look = o => ({ here: false, ago: null, last: null, clearAt: null, p30: 0, p60: 0, p90: 0, start: { from: now + 12 * M, to: now + 40 * M }, end: null, s0: 0, strong: { p: 0 }, ...o });
const hit = (at, ago) => look({ here: true, ago, last: at - ago * M, clearAt: at - ago * M + 30 * M, end: { open: false, from: at + 10 * M, to: at + 40 * M } });
await t("offshore: one alert per storm, then one all clear", async () => {
  const s = sub("sea"), sent = {}, titles = [];
  const step = async (min, r) => { const at = now + min * M, q = W.seaAlerts(r(at), s, sent, at).map(m => [s, m]); titles.push(...q.map(x => x[1].title.slice(0, 9))); await W.sendAll(run(), q, sent, {}, at, async () => 201); };
  await step(0, () => look({ p30: 0.3 })); assert.equal(titles.length, 0);
  await step(2, () => look({ p30: 0.6 })); assert.deepEqual(titles, ["Storm lik"]);
  for (let m = 4; m < 160; m += 4) await step(m, at => hit(at, 3)); assert.equal(titles.length, 1); // the storm sits there for hours: no repeats
  await step(170, at => look({ ago: 14, last: at - 14 * M, clearAt: at + 16 * M, p30: 0.6 })); assert.equal(titles.length, 1);
  await step(190, at => look({ ago: 33, last: at - 33 * M })); assert.deepEqual(titles, ["Storm lik", "All clear"]);
  await step(194, at => look({ ago: 37, last: at - 37 * M })); assert.equal(titles.length, 2);
  await step(230, at => hit(at, 2)); assert.deepEqual(titles.slice(2), ["Lightning"]); // a new storm
});
await t("offshore: a storm that never came gets no all clear, and the setting turns it all off", async () => {
  const s = sub("sea2"), sent = {}; await W.sendAll(run(), W.seaAlerts(look({ p30: 0.7 }), s, sent, now).map(m => [s, m]), sent, {}, now, async () => 201);
  assert.equal(W.seaAlerts(look({}), s, sent, now + 60 * M).length, 0);
  assert.equal(W.seaAlerts(hit(now, 1), sub("x", { timers: false }), {}, now).length, 0); assert.equal(W.seaAlerts(null, s, {}, now).length, 0);
});
await t("offshore: quiet hours hold it back, and it goes out after they end if lightning is still there; no 3-a-day cap", async () => {
  const s = sub("sea3", { quiet: [13, 15] }), sent = {}; let n = 0; const go = async at => { const q = W.seaAlerts(hit(at, 1), s, sent, at).map(m => [s, m]); n += (await W.sendAll(run(), q, sent, {}, at, async () => 201)).pushed; };
  await go(now); assert.equal(n, 0); await go(now + 65 * M); assert.equal(n, 1); await go(now + 69 * M); assert.equal(n, 1);
  const r = sub("sea4"), se = {}; let k = 0; for (let i = 0; i < 5; i++) { const at = now + i * 120 * M; for (const x of [hit(at, 1), look({ ago: 32, last: at + 8 * M })]) { const a2 = x.here ? at : at + 40 * M; k += (await W.sendAll(run(), W.seaAlerts(x, r, se, a2).map(m => [r, m]), se, {}, a2, async () => 201)).pushed; } }
  assert.equal(k, 10);
});

console.log(`\n${pass} checks passed`);
