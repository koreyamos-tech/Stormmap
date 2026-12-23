"""Offshore storm picture, live: reads the newest GOES-East pictures and lightning and adds one frame to data/gulf.json (model and grid: sea_core.py).
Then, every pass, what comes next at each spot radar can't reach: data/gulf-next.json (lightning within 10 miles, when it ends, strong storms).
Prints a line for each. Any trouble: says why and leaves that file alone (the app stops showing it when it gets old).
Usage: python3 scripts/sea.py [out] [now, ISO time]"""
import sys, os, re, io, json, base64, time, tempfile, datetime as dt, concurrent.futures as cf
import numpy as np, requests, h5py; from scipy import ndimage
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import sea_core as sc

OUT = sys.argv[1] if len(sys.argv) > 1 else "data/gulf.json"; UTC = dt.timezone.utc
now = dt.datetime.fromisoformat(sys.argv[2]) if len(sys.argv) > 2 else dt.datetime.now(UTC).replace(tzinfo=None)
G, KEEP, SLOT, MODEL = "https://noaa-goes19.s3.amazonaws.com/", 85, 10, os.path.join(os.path.dirname(os.path.abspath(__file__)), "sea-model.npz"); NEXT = MODEL.replace("sea-model", "sea-next"); NEXTOUT = os.path.join(os.path.dirname(OUT), "gulf-next.json")
M = lambda n: dt.timedelta(minutes=n); ms = lambda t: int(t.replace(tzinfo=UTC).timestamp() * 1000)
S = requests.Session(); S.headers["User-Agent"] = "Stormline (github.com/koreyamos-tech/Stormmap)"; S.mount("https://", requests.adapters.HTTPAdapter(pool_maxsize=12))
def get(u, **k):
    for a in range(2):
        try:
            r = S.get(u, timeout=(5, 15), **k)
            if r.ok: return r
        except requests.RequestException: pass
        time.sleep(1)
    raise RuntimeError("no answer: " + u.split("/")[-1][:60])
ls = lambda p: re.findall(r"<Key>([^<]+)", get(G, params={"list-type": "2", "prefix": p}).text)
def T(k): s = re.search(r"_s(\d{4})(\d{3})(\d\d)(\d\d)(\d\d)", k).groups(); return dt.datetime(int(s[0]), 1, 1) + dt.timedelta(days=int(s[1]) - 1, hours=int(s[2]), minutes=int(s[3]), seconds=int(s[4]))
def pics(ch, a, b):  # pictures of one band that started between a and b, oldest first
    k = sum((ls(f"ABI-L2-CMIPC/{h:%Y/%j/%H}/OR_ABI-L2-CMIPC-M") for h in sorted({a.replace(minute=0, second=0, microsecond=0), b.replace(minute=0, second=0, microsecond=0)})), [])
    return sorted((q for q in set(k) if re.search(rf"-M\dC{ch:02d}_", q) and a <= T(q) <= b), key=T)  # any scan mode
at = lambda d, n: float(np.ravel(d.attrs[n])[0])
def band(key):
    f = h5py.File(io.BytesIO(get(G + key).content), "r"); y, x = sc.scan(at(f["goes_imager_projection"], "longitude_of_projection_origin"))
    ax = lambda n: f[n][:] * at(f[n], "scale_factor") + at(f[n], "add_offset"); xs, ys = ax("x"), ax("y")
    i, j = np.rint((x - xs[0]) / (xs[1] - xs[0])).astype(int), np.rint((y - ys[0]) / (ys[1] - ys[0])).astype(int); ok = (i >= 0) & (i < len(xs)) & (j >= 0) & (j < len(ys))
    d = f["CMI"]; v = d[:].astype(float); v[v == at(d, "_FillValue")] = np.nan; v = v * at(d, "scale_factor") + at(d, "add_offset"); v = v[np.clip(j, 0, len(ys) - 1), np.clip(i, 0, len(xs) - 1)]; v[~ok] = np.nan
    if np.isnan(v).mean() > 0.02: raise RuntimeError("part of the picture is missing")
    return np.where(np.isnan(v), 290.0, v)
CACHE = os.path.join(tempfile.gettempdir(), "stormline-glm.npz"); KEPT = {}  # lightning files already read by an earlier pass of the same run
def flashes(a, b, need):  # [lat, lon, minutes before b] of every flash in the files that started between a and b
    if not KEPT:
        try: KEPT.update(np.load(CACHE))
        except Exception: pass
    hrs, h = [], a.replace(minute=0, second=0, microsecond=0)
    while h <= b: hrs.append(h); h += M(60)
    k = sorted(q for q in set(sum((ls(f"GLM-L2-LCFA/{h:%Y/%j/%H}/") for h in hrs), [])) if a <= T(q) < b); nm = lambda q: re.search(r"_s(\d+)", q).group(1)
    def one(q):
        try: f = h5py.File(io.BytesIO(get(G + q).content), "r")
        except (RuntimeError, OSError): return None  # one lost file is 20 seconds of lightning, not a reason to stop
        col = lambda d: d[:].astype(float) * (at(d, "scale_factor") if "scale_factor" in d.attrs else 1) + (at(d, "add_offset") if "add_offset" in d.attrs else 0); y, x = col(f["flash_lat"]), col(f["flash_lon"])
        i = (y > sc.LA0 - 0.5) & (y < 32) & (x > sc.LO0 - 0.5) & (x < -78.5); return np.stack([y[i], x[i]]).astype(np.float32)
    todo = [q for q in k if nm(q) not in KEPT]
    with cf.ThreadPoolExecutor(12) as ex: KEPT.update({nm(q): v for q, v in zip(todo, ex.map(one, todo)) if v is not None})
    have = [q for q in k if nm(q) in KEPT]
    if len(have) < need: raise RuntimeError(f"only {len(have)} lightning files, {need} needed")
    return np.concatenate([np.c_[KEPT[nm(q)].T, np.full(KEPT[nm(q)].shape[1], (b - T(q)).total_seconds() / 60 - 1 / 6)] for q in have]) if have else np.zeros((0, 3)), [T(q) for q in have]
def count(F, a, b):  # flashes per box, a to b minutes back
    F = F[(F[:, 2] >= a) & (F[:, 2] < b)]; g = np.zeros((sc.NY, sc.NX)); j, i = np.rint((F[:, 0] - sc.LA0) / sc.D).astype(int), np.rint((F[:, 1] - sc.LO0) / sc.D).astype(int)
    ok = (j >= 0) & (j < sc.NY) & (i >= 0) & (i < sc.NX); np.add.at(g, (j[ok], i[ok]), 1); return g
def pack(v): v = np.rint(v).astype(np.uint8); v[v < 2] = 0; return rle(v)
def pack50(p): return rle(np.rint(np.clip(p, 0, 1) * 50))  # chances in steps of 2%
def rle(v):  # rows from the south as (value, run length) byte pairs
    v = np.asarray(v).astype(np.uint8).ravel(); e = np.flatnonzero(np.diff(v)) + 1; a = np.r_[0, e]; n = np.diff(np.r_[a, len(v)]); out = bytearray()
    for x, c in zip(v[a], n):
        while c > 0: q = min(int(c), 255); out += bytes((int(x), q)); c -= q
    return base64.b64encode(bytes(out)).decode()

try: old = json.load(open(OUT)); frames = [f for f in old["frames"] if ms(now) - f["t"] < KEEP * 60e3 and ms(now) >= f["t"]] if [old[k] for k in ("la0", "lo0", "d", "ny", "nx")] == [sc.LA0, sc.LO0, sc.D, sc.NY, sc.NX] else []
except Exception: frames = []
def unpack(z): a = np.frombuffer(base64.b64decode(z), np.uint8).reshape(-1, 2); return np.repeat(a[:, 0], a[:, 1])

def picture():
    c13 = pics(13, now - M(35), now)
    if not c13: raise RuntimeError("no satellite picture in the last 35 minutes")
    k = c13[-1]; t = T(k)
    if frames and frames[-1]["t"] >= ms(t): return print(f"[sea] {t:%H:%M}Z is still the newest")
    before = min(pics(13, t - M(24), t - M(8)), key=lambda q: abs(T(q) - (t - M(15))), default=None)
    if before is None: raise RuntimeError("no earlier picture to compare with")
    pick = lambda ch: min(pics(ch, t - M(6), t + M(2)), key=lambda q: abs(T(q) - t), default=None); w, v = pick(9), pick(8)
    if w is None or v is None: raise RuntimeError("a water vapor picture isn't out yet")
    with cf.ThreadPoolExecutor(5) as ex: A = [ex.submit(band, q) for q in (k, before, w, v)]; F = ex.submit(flashes, t - M(10), t, 20); A = [a.result() for a in A]; fl = count(F.result()[0], -1, 11)
    pic = sc.picture(dict(np.load(MODEL)), *A, fl); frames.append({"t": ms(t), "z": pack(pic)})
    slot = {f["t"] // (SLOT * 60000): f for f in frames}  # pictures come every 5 minutes: keep the last one in each 10-minute slot of the clock
    frames[:] = [slot[k] for k in sorted(slot)]
    save(OUT, {"made": ms(now), "la0": sc.LA0, "lo0": sc.LO0, "d": sc.D, "ny": sc.NY, "nx": sc.NX, "frames": frames})
    print(f"[sea] {t:%H:%M}Z picture ({(now - t).total_seconds() / 60:.0f} min old): {int((pic >= 5).sum())} boxes of rain, {int((pic >= 10).sum())} strong, {int((pic >= 13).sum())} intense, {int(fl.sum())} flashes; {len(frames)} frames, {os.path.getsize(OUT) // 1024} KB")
def save(p, j): json.dump(j, open(p + ".new", "w"), separators=(",", ":")); os.replace(p + ".new", p)

HL, HE, HS, STEP = (10, 20, 30, 45, 60, 90), (10, 20, 30, 45, 60, 80), (20, 40, 60, 90), 2  # minutes ahead; every 2nd box (about 5.5 miles)
def coming():
    if not frames: raise RuntimeError("no storm picture yet")
    F, seen = flashes(now - M(46), now, 90); t = seen[-1] + dt.timedelta(seconds=20); F[:, 2] -= (now - t).total_seconds() / 60  # minutes before the newest lightning
    try: np.savez(CACHE, **{k: v for k, v in KEPT.items() if k >= f"{now - M(60):%Y%j%H%M}"})
    except OSError: pass
    Z = [((f["t"] - ms(t)) / 60e3, unpack(f["z"]).reshape(sc.NY, sc.NX).copy()) for f in frames]; [np.putmask(z, z < 4, 0) for _, z in Z]; late = -Z[-1][0]
    if late > 25 or (now - t).total_seconds() > 600: raise RuntimeError(f"the picture is {late:.0f} min older than the lightning, which is {(now - t).total_seconds() / 60:.0f} min old")
    z2 = min((f for f in Z[:-1] if abs(Z[-1][0] - f[0] - 20) <= 7), key=lambda f: abs(Z[-1][0] - f[0] - 20), default=None)
    if z2 is None: raise RuntimeError("no picture from 20 minutes earlier")
    mv = sc.track(Z); f1, f0 = count(F, -1, 10), count(F, 10, 20)
    lit = np.full((sc.NY, sc.NX), -99.0); j, i = np.rint((F[:, 0] - sc.LA0) / sc.D).astype(int), np.rint((F[:, 1] - sc.LO0) / sc.D).astype(int); ok = (j >= 0) & (j < sc.NY) & (i >= 0) & (i < sc.NX); np.maximum.at(lit, (j[ok], i[ok]), -F[ok, 2])
    ago = np.clip(np.ceil(-ndimage.maximum_filter(lit, footprint=sc.disk(sc.R10))), 0, 60)  # minutes since the last flash within 10 miles (60: none lately)
    back = np.array([(t - q).total_seconds() / 60 for q in seen]); hole = [(b, a - b - 1 / 3) for a, b in zip(back[:-1], back[1:]) if a - b > 1]  # stretches with no lightning files: they don't count as quiet
    lost = np.zeros(61); [lost.__setitem__(slice(int(np.ceil(b)), None), lost[int(np.ceil(b)):] + g) for b, g in hole]; ago = np.where(ago < 60, np.maximum(0, np.floor(ago - lost[ago.astype(int)])), 60); full, ago = ago, ago[::STEP, ::STEP]
    sites = [s for s in json.load(open("data/nexrad.json"))["sites"] if 14 < s[1] < 35 and -102 < s[2] < -75]; kx = np.cos(np.radians(sc.la)); m = dict(np.load(NEXT)); sea = np.unpackbits(m["water"])[:sc.NY * sc.NX].reshape(sc.NY, sc.NX)[::STEP, ::STEP] > 0
    km = np.min([np.hypot(sc.la - a, (sc.lo - o) * kx) for _, a, o in sites], 0)[::STEP, ::STEP] * 111.2; far = np.where(km >= 215, 2, np.where((km >= 130) & sea, 1, 0))  # 2: past radar's reach. 1: open water where radar sees only tall storms
    J, I = np.nonzero(far); X = sc.next_feats(Z[-1][1], z2[1], f1, f0, mv, J * STEP, I * STEP, late); near = ago[J, I] <= 10
    def chance(k, who): v = np.zeros(len(J)); v[who] = sc.predict(m, k, X[who]); g = np.zeros(far.shape); g[J, I] = v; return g
    busy = (X[:, 0] < 200) | (X[:, 2] < 130) | near; at_ = lambda fs: np.maximum.accumulate(np.stack(fs), 0); pc = pack50
    c = at_([chance(f"L{a}", busy & ~near) + chance(f"E{b}", near) for a, b in zip(HL, HE)]); s0 = chance("S0", busy); s = at_([chance(f"S{h}", busy) for h in HS])
    save(NEXTOUT, {"made": ms(now), "t": ms(t), "pic": frames[-1]["t"], "la0": sc.LA0, "lo0": sc.LO0, "d": sc.D * STEP, "ny": far.shape[0], "nx": far.shape[1], "hl": HL, "he": HE, "hs": HS, "ok": rle(far), "ago": rle(full), "anx": sc.NX, "any": sc.NY, "step": STEP, "c": [pc(g) for g in c], "s0": pc(s0), "s": [pc(g) for g in s],
                   "mv": {"la0": 18, "lo0": -98.5, "d": 1.5, "u": np.rint(mv[..., 0]).astype(int).tolist(), "v": np.rint(mv[..., 1]).astype(int).tolist()}})
    print(f"[sea] next: lightning up to {t:%H:%M}Z, picture {late:.0f} min older; {int(near.sum())} of {len(J)} spots have lightning within 10 miles, {int((c[4] >= 0.5)[ago > 10].sum())} more are likely to within the hour; {os.path.getsize(NEXTOUT) // 1024} KB")

for step in (picture, coming):
    try: step()
    except (RuntimeError, OSError, KeyError, ValueError, IndexError) as e: print(f"[sea] {'no new picture' if step is picture else 'no chances'}: {str(e)[:160]}")
