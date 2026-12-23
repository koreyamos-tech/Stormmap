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
const hit = (at, ago = 2) => look({ here: true, ago, last: at - ago * M, clearAt: at - ago * M + 30 * M, end: { open: false, from: at + 10 * M, to: at + 40 * M } });
const quiet = (at, ago) => look({ ago: ago < 60 ? ago : null, last: ago < 60 ? at - ago * M : null, clearAt: ago < 30 ? at + (30 - ago) * M : null });
// one phone, checked at the given minutes; returns [minute, kind] of every push delivered
const watch = (id, prefs = {}) => { const s = sub(id, prefs), sent = {}, got = []; return { sent, got, step: async (min, r, status = 201) => { const at = now + min * M, v = typeof r === "function" ? r(at) : r, q = W.seaAlerts(v, s, sent, at).map(m => [s, m]), x = await W.sendAll(run(), q, sent, {}, at, async () => status); W.seaSeen(v, s, sent, at); if (x.pushed) got.push([min, q[0][1].key.slice(4, 5)]); } }; };
await t("offshore: a heads-up, one alert when lightning is here, one all clear, however long it sits there", async () => {
  const w = watch("s1"); await w.step(0, look({ p30: 0.3 })); await w.step(2, look({ p30: 0.6 })); await w.step(4, look({ p30: 0.6 }));
  for (let m = 10; m < 700; m += 2) await w.step(m, at => hit(at)); await w.step(712, at => quiet(at, 14)); await w.step(728, at => quiet(at, 30)); await w.step(732, at => quiet(at, 34));
  assert.deepEqual(w.got, [[2, "l"], [10, "a"], [728, "c"]]);
});
await t("offshore: a false alarm never hides real lightning later", async () => {
  const w = watch("s2"); await w.step(0, look({ p30: 0.7 })); await w.step(60, look({})); await w.step(100, at => hit(at)); assert.deepEqual(w.got, [[0, "l"], [100, "a"]]);
});
await t("offshore: an all clear lost to quiet hours or an outage never hides the next storm", async () => {
  const w = watch("s3"); await w.step(0, at => hit(at)); for (let m = 2; m < 40; m += 2) await w.step(m, at => hit(at)); await w.step(240, at => hit(at)); assert.deepEqual(w.got, [[0, "a"], [240, "a"]]);
  const q = watch("s4", { quiet: [15, 16] }); await q.step(0, at => hit(at)); await q.step(65, at => quiet(at, 63)); await q.step(300, at => hit(at)); assert.deepEqual(q.got, [[0, "a"], [300, "a"]]);
});
await t("offshore: a push that fails is made again, and quiet hours only hold it back", async () => {
  const w = watch("s5"); await w.step(0, at => hit(at), 503); await w.step(2, at => hit(at)); assert.deepEqual(w.got, [[2, "a"]]);
  const q = watch("s6", { quiet: [13, 15] }); await q.step(0, at => hit(at)); await q.step(65, at => hit(at)); await q.step(67, at => hit(at)); assert.deepEqual(q.got, [[65, "a"]]); // 2 PM Central, then 3:05
});
await t("offshore: data stops in a storm: one push says so, no all clear; with no storm, silence", async () => {
  const w = watch("s7"); await w.step(0, at => hit(at)); await w.step(30, null); await w.step(40, null); assert.deepEqual(w.got, [[0, "a"], [30, "x"]]);
  const q = watch("s8"); await q.step(0, null); assert.equal(q.got.length, 0); const off = watch("s9", { timers: false }); await off.step(0, at => hit(at)); assert.equal(off.got.length, 0);
});
const SeaNext = (await import("../../sea-next.js")).default;
await t("offshore: minutes nobody has seen never count as quiet, and chances never fall as the file ages", async () => {
  const rle = a => { const o = []; for (const v of a) o.push(v, 1); return btoa(String.fromCharCode(...o)); }, one = v => rle([v, v, v, v]);
  const file = (ago, c) => SeaNext.decode({ t: now, la0: 27, lo0: -90, d: 0.08, ny: 2, nx: 2, hl: [10, 20, 30, 45, 60, 90], he: [10, 20, 30, 45, 60, 80], hs: [20, 40, 60, 90], ok: one(2), ago: rle(Array(16).fill(ago)), any: 4, anx: 4, step: 2, c: c.map(one), s0: one(0), s: [0, 0, 0, 0].map(one), mv: null });
  const g = file(14, [0, 0, 0, 0, 0, 0]); assert.equal(SeaNext.level(SeaNext.look(g, 27.03, -89.97, now + 4 * M)), "wait"); assert.equal(SeaNext.level(SeaNext.look(g, 27.03, -89.97, now + 24 * M)), "wait"); assert.equal(SeaNext.look(g, 27.03, -89.97, now + 26 * M), null);
  assert.equal(SeaNext.level(SeaNext.look(file(31, [0, 0, 0, 0, 0, 0]), 27, -90, now)), "cleared");
  const h = file(60, [5, 15, 35, 38, 40, 42]); let p = 0; for (let m = 0; m < 25; m++) { const r = SeaNext.look(h, 27, -90, now + m * M); assert.ok(r.p30 >= p - 1e-9 && SeaNext.level(r) === "likely"); p = r.p30; }
});

console.log(`\n${pass} checks passed`);
