"""Offshore storm picture, live: reads the newest GOES-East pictures and lightning and adds one frame to data/gulf.json (model and grid: sea_core.py).
Prints one line. Any trouble: exits with a reason and leaves the last file alone (the app stops showing it when it gets old).
Usage: python3 scripts/sea.py [out] [now, ISO time]"""
import sys, os, re, io, json, base64, time, datetime as dt, concurrent.futures as cf
import numpy as np, requests, h5py
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import sea_core as sc

OUT = sys.argv[1] if len(sys.argv) > 1 else "data/gulf.json"; UTC = dt.timezone.utc
now = dt.datetime.fromisoformat(sys.argv[2]) if len(sys.argv) > 2 else dt.datetime.now(UTC).replace(tzinfo=None)
G, KEEP, SLOT, MODEL = "https://noaa-goes19.s3.amazonaws.com/", 85, 10, os.path.join(os.path.dirname(os.path.abspath(__file__)), "sea-model.npz")
M = lambda n: dt.timedelta(minutes=n); ms = lambda t: int(t.replace(tzinfo=UTC).timestamp() * 1000)
S = requests.Session(); S.headers["User-Agent"] = "Stormline (github.com/koreyamos-tech/Stormmap)"; S.mount("https://", requests.adapters.HTTPAdapter(pool_maxsize=12))
def stop(why): raise SystemExit(f"[sea] {why}")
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
def flashes(t):
    k = sum((ls(f"GLM-L2-LCFA/{h:%Y/%j/%H}/") for h in sorted({(t - M(10)).replace(minute=0, second=0, microsecond=0), t.replace(minute=0, second=0, microsecond=0)})), [])
    k = [q for q in set(k) if t - M(10) <= T(q) < t]; g = np.zeros(sc.la.shape)
    if len(k) < 20: raise RuntimeError(f"only {len(k)} of 30 lightning files")
    def one(q):
        f = h5py.File(io.BytesIO(get(G + q).content), "r"); col = lambda d: d[:].astype(float) * (at(d, "scale_factor") if "scale_factor" in d.attrs else 1) + (at(d, "add_offset") if "add_offset" in d.attrs else 0); return col(f["flash_lat"]), col(f["flash_lon"])
    with cf.ThreadPoolExecutor(8) as ex:
        for a, o in ex.map(one, k):
            j, i = np.rint((a - sc.LA0) / sc.D).astype(int), np.rint((o - sc.LO0) / sc.D).astype(int); ok = (j >= 0) & (j < sc.NY) & (i >= 0) & (i < sc.NX); np.add.at(g, (j[ok], i[ok]), 1)
    return g
def pack(v):  # rows from the south, each box 0 to 15, as (value, run length) byte pairs
    v = np.rint(v).astype(np.uint8).ravel(); v[v < 2] = 0; e = np.flatnonzero(np.diff(v)) + 1; a = np.r_[0, e]; n = np.diff(np.r_[a, len(v)]); out = bytearray()
    for x, c in zip(v[a], n):
        while c > 0: q = min(int(c), 255); out += bytes((int(x), q)); c -= q
    return base64.b64encode(bytes(out)).decode()

try: old = json.load(open(OUT)); frames = [f for f in old["frames"] if ms(now) - f["t"] < KEEP * 60e3 and ms(now) >= f["t"]] if [old[k] for k in ("la0", "lo0", "d", "ny", "nx")] == [sc.LA0, sc.LO0, sc.D, sc.NY, sc.NX] else []
except Exception: frames = []
try:
    c13 = pics(13, now - M(35), now)
    if not c13: stop("no satellite picture in the last 35 minutes")
    k = c13[-1]; t = T(k)
    if frames and frames[-1]["t"] >= ms(t): print(f"[sea] {t:%H:%M}Z is still the newest"); sys.exit(0)
    before = min(pics(13, t - M(24), t - M(8)), key=lambda q: abs(T(q) - (t - M(15))), default=None)
    if before is None: stop("no earlier picture to compare with")
    pick = lambda ch: min(pics(ch, t - M(6), t + M(2)), key=lambda q: abs(T(q) - t), default=None); w, v = pick(9), pick(8)
    if w is None or v is None: stop("a water vapor picture isn't out yet")
    with cf.ThreadPoolExecutor(5) as ex: A = [ex.submit(band, q) for q in (k, before, w, v)]; F = ex.submit(flashes, t); A = [a.result() for a in A]; fl = F.result()
except (RuntimeError, OSError, KeyError, ValueError) as e: stop(str(e)[:160])
pic = sc.picture(dict(np.load(MODEL)), *A, fl); frames.append({"t": ms(t), "z": pack(pic)})
slot = {f["t"] // (SLOT * 60000): f for f in frames}  # pictures come every 5 minutes: keep the last one in each 10-minute slot of the clock
thin = [slot[k] for k in sorted(slot)]
json.dump({"made": ms(now), "la0": sc.LA0, "lo0": sc.LO0, "d": sc.D, "ny": sc.NY, "nx": sc.NX, "frames": thin}, open(OUT + ".new", "w")); os.replace(OUT + ".new", OUT)
print(f"[sea] {t:%H:%M}Z picture ({(now - t).total_seconds() / 60:.0f} min old): {int((pic >= 5).sum())} boxes of rain, {int((pic >= 10).sum())} strong, {int((pic >= 13).sum())} intense, {int(fl.sum())} flashes; {len(thin)} frames, {os.path.getsize(OUT) // 1024} KB")
