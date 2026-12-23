"""Past years study, step 1: what the 12Z HRRR forecast said at each spot the app would have looked at, and what was reported there.

For every day since 2021 (HRRR version 4, the one in use today) with at least a Marginal Risk on SPC's 1300Z outlook: the app's own grid of
spots, the ingredients from that morning's forecast (NOAA's archive on AWS), and storm reports within 25 miles from 12Z to 12Z.
Usage: collect.py SHARD SHARDS OUT [day ...]
"""
import sys, os, json, csv, gzip, time, math, datetime as dt, concurrent.futures as cf
import numpy as np, requests, eccodes as ec
from shapely.geometry import shape, Point
from shapely.prepared import prep

SHARD, SHARDS, OUT, ONLY = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3], sys.argv[4:]
S = requests.Session(); S.headers["User-Agent"] = "Stormline past-years study (github.com/koreyamos-tech/Stormmap)"
S.mount("https://", requests.adapters.HTTPAdapter(pool_maxsize=24))
def get(u, tries=4, ok404=True, **k):
    for a in range(tries):
        try:
            r = S.get(u, timeout=60, **k)
            if r.status_code == 404 and ok404: return None
            if r.ok: return r
            err = r.status_code
        except requests.RequestException as e: err = e
        time.sleep(2 * 3 ** a)
    raise RuntimeError(f"{u}: {err}")

towns = np.array([[t[3], t[4]] for t in json.load(open("data/towns.json"))["towns"]])
STEPS = list(range(2, 19, 2))  # forecast hours: 14Z to 06Z
WANT = {"cape": "CAPE:surface", "cin": "CIN:surface", "mlcape": "CAPE:90-0 mb above ground", "mlcin": "CIN:90-0 mb above ground", "td": "DPT:2 m above ground", "t": "TMP:2 m above ground",
        "u10": "UGRD:10 m above ground", "v10": "VGRD:10 m above ground", "u85": "UGRD:850 mb", "v85": "VGRD:850 mb", "u50": "UGRD:500 mb", "v50": "VGRD:500 mb",
        "srh1": "HLCY:1000-0 m above ground", "srh3": "HLCY:3000-0 m above ground", "us1": "VUCSH:0-1000 m above ground", "vs1": "VVCSH:0-1000 m above ground", "us6": "VUCSH:0-6000 m above ground", "vs6": "VVCSH:0-6000 m above ground",
        "lcl": "HGT:level of adiabatic condensation from sfc", "zs": "HGT:surface", "pwat": "PWAT:entire atmosphere", "li": "LFTX:500-1000 mb", "pbl": "HPBL:surface",
        "t7": "TMP:700 mb", "t5": "TMP:500 mb", "z7": "HGT:700 mb", "z5": "HGT:500 mb", "uh": "MXUPHL:5000-2000 m above ground", "uh03": "MXUPHL:3000-0 m above ground", "ref": "REFC:entire atmosphere"}
grid = {}
def decode(buf):  # every field in a chunk (wind parts can share one)
    out = []; o = 0
    ec.codes_grib_multi_support_on()
    while o < len(buf):
        i = buf.find(b"GRIB", o)
        if i < 0: break
        n = int.from_bytes(buf[i + 8:i + 16], "big"); msg = buf[i:i + n]; o = i + n
        h = ec.codes_new_from_message(msg)
        if not grid:
            grid["lat"] = ec.codes_get_array(h, "latitudes"); grid["lon"] = (ec.codes_get_array(h, "longitudes") + 180) % 360 - 180; grid["nx"] = ec.codes_get(h, "Nx")
        out.append((ec.codes_get(h, "shortName"), ec.codes_get_values(h).astype(np.float32))); ec.codes_release(h)
    return out
def fields(day, f):
    base = f"https://noaa-hrrr-bdp-pds.s3.amazonaws.com/hrrr.{day:%Y%m%d}/conus/hrrr.t12z.wrfsfcf{f:02d}.grib2"
    idx = get(base + ".idx")
    if idx is None: return None
    L = [l.split(":") for l in idx.text.strip().split("\n")]; off = [int(l[1]) for l in L]; uniq = sorted(set(off)); res = {}
    jobs = {}
    for k, want in WANT.items():
        v, lev = want.split(":")
        for l, o in zip(L, off):
            if l[3] == v and (l[4] == lev or l[4].startswith(lev + " (")): jobs.setdefault(o, []).append((k, [i for i, x in enumerate(off) if x == o].index(L.index(l)))); break
    def one(o):
        e = next((x for x in uniq if x > o), None)
        return o, get(base, ok404=False, headers={"Range": f"bytes={o}-{'' if e is None else e - 1}"}).content
    with cf.ThreadPoolExecutor(12) as ex: bufs = dict(ex.map(one, jobs))
    for o, ks in jobs.items():
        vals = decode(bufs[o])
        for k, n in ks: res[k] = vals[n][1] if n < len(vals) else None
    return res

def outlook(day, what):
    r = get(f"https://www.spc.noaa.gov/products/outlook/archive/{day.year}/day1otlk_{day:%Y%m%d}_1300_{what}.nolyr.geojson"); time.sleep(0.4)
    return None if r is None else [f for f in r.json()["features"] if f.get("geometry") and f["geometry"].get("coordinates")]
def km(a, b, la, lo): return np.hypot((la - a) * 111.2, (lo - b) * 111.2 * np.cos(np.radians((la + a) / 2)))
def spots(cat, torn):  # the same grid rank-core.js computeTargets makes
    C = [(int(f["properties"]["DN"]), shape(f["geometry"]).buffer(0)) for f in cat]
    pool = [g for d, g in C if d >= 4] or [g for d, g in C if d == 3]
    if not pool: return []
    T = [(str(f["properties"].get("LABEL")), shape(f["geometry"]).buffer(0)) for f in torn or []]
    CP = [(d, prep(g)) for d, g in C]; TP = [(l, prep(g)) for l, g in T]
    b = [min(g.bounds[0] for g in pool), min(g.bounds[1] for g in pool), max(g.bounds[2] for g in pool), max(g.bounds[3] for g in pool)]; step = 0.6
    while True:
        P = []
        for la in np.arange(b[1], b[3] + 1e-9, step):
            for lo in np.arange(b[0], b[2] + 1e-9, step):
                p = Point(lo, la); dn = max([d for d, g in CP if g.contains(p)] or [0])
                if dn < 3: continue
                tp, sig = 0, 0
                for l, g in TP:
                    if not g.contains(p): continue
                    try: v = float(l); tp = max(tp, v * 100 if v < 1 else v)
                    except ValueError: sig = 1
                P.append((la, lo, dn, round(tp), sig))
        step += 0.15
        if len(P) <= 150: break  # MAX_POINTS
    return [p for p in P if ((towns[:, 0] - p[0]) ** 2 + ((towns[:, 1] - p[1]) * math.cos(math.radians(p[0]))) ** 2).min() < 0.05]

SEV = lambda p: p["typetext"] == "TORNADO" or p["typetext"] in ("TSTM WND DMG",) or (p["typetext"] == "TSTM WND GST" and (p.get("magf") or 0) >= (50 if (p.get("unit") or "").upper().startswith("K") else 58)) or (p["typetext"] == "HAIL" and (p.get("magf") or 0) >= 1)
def reports(a, b):
    r = get(f"https://mesonet.agron.iastate.edu/geojson/lsr.geojson?sts={a:%Y-%m-%d}T12:00Z&ets={b:%Y-%m-%d}T12:00Z", ok404=False); time.sleep(1); return [f["properties"] for f in r.json()["features"]]

COLS = ["day", "lat", "lon", "dn", "tp", "sig", "hour"] + ["comp", "cape", "cin", "tdF", "dsh", "lsh", "mlcape", "mlcin", "srh1", "srh3", "shr1", "shr6", "lcl", "lr75", "pwat", "li", "pbl"] + ["mx_srh1", "mx_mlcape", "mx_stp", "mx_uh", "mx_uh03", "mx_ref"] + ["n_tor", "n_sev", "d_tor", "issue"]
first, last = dt.date(2021, 1, 1), dt.date(2026, 12, 21)
days = [dt.date.fromisoformat(x) for x in ONLY] or [first + dt.timedelta(i) for i in range((last - first).days + 1)][SHARD::SHARDS]
rows = []; done = skipped = 0; t0 = time.time()
for day in days:
    try:
        cat = outlook(day, "cat")
        if not cat: skipped += 1; continue
        P = spots(cat, outlook(day, "torn"))
        if len(P) < 5: skipped += 1; continue
        with cf.ThreadPoolExecutor(3) as ex: F = dict(zip(STEPS, ex.map(lambda f: fields(day, f), STEPS)))
        F = {f: v for f, v in F.items() if v}
        if len(F) < 6: print(day, "forecast missing", len(F), flush=True); skipped += 1; continue
        R = [p for p in reports(day, day + dt.timedelta(1)) if SEV(p)]
        rl = np.array([[p["lat"], p["lon"], p["typetext"] == "TORNADO"] for p in R]) if R else np.zeros((0, 3))
        for la, lo, dn, tp, sig in P:
            j = int(np.argmin((grid["lat"] - la) ** 2 + ((grid["lon"] - lo) * math.cos(math.radians(la))) ** 2)); nx = grid["nx"]
            jy, jx = divmod(j, nx); ny = len(grid["lat"]) // nx; box = np.ix_(range(max(0, jy - 13), min(ny, jy + 14)), range(max(0, jx - 13), min(nx, jx + 14)))  # about 25 miles each way
            best = None; mx = {"srh1": 0, "mlcape": 0, "stp": 0, "uh": 0, "uh03": 0, "ref": -20}
            for f, v in F.items():
                g = lambda k: None if v.get(k) is None else float(v[k][j])
                if any(g(k) is None for k in ("cape", "td", "u10", "v10", "u85", "v85", "u50", "v50")): continue
                KT = 1.94384; u, w = g("u10") * KT, g("v10") * KT; lsh = math.hypot(g("u85") * KT - u, g("v85") * KT - w); dsh = math.hypot(g("u50") * KT - u, g("v50") * KT - w)
                cape, cin, tdF = g("cape"), abs(g("cin") or 0), (g("td") - 273.15) * 1.8 + 32; cl = lambda x, a, b: max(a, min(b, x))
                comp = cl(cape / 1500, 0, 2) * (0 if dsh < 20 else cl((dsh - 10) / 30, 0, 1.5)) * (0.5 + 0.5 * cl(lsh / 25, 0, 1.5)) * cl((tdF - 55) / 10, 0, 1) * (0.1 if cin > 200 else 0.5 if cin > 100 else 0.8 if cin > 50 else 1)
                lcl = 125 * max(0, g("t") - g("td")); s6 = None if g("us6") is None else math.hypot(g("us6"), g("vs6")) * KT; ml = g("mlcape") or 0; h1 = g("srh1") or 0
                stp = cl(ml / 1500, 0, 9) * cl(h1 / 150, 0, 9) * (0 if (s6 or 0) < 25 else cl(s6 / 39, 0, 1.5)) * cl((2000 - lcl) / 1000, 0, 1) * cl((200 - abs(g("mlcin") or 0)) / 150, 0, 1)
                mx["srh1"] = max(mx["srh1"], h1 if ml >= 100 else 0); mx["mlcape"] = max(mx["mlcape"], ml); mx["stp"] = max(mx["stp"], stp)
                for k in ("uh", "uh03", "ref"):
                    if v.get(k) is not None: mx[k] = max(mx[k], float(v[k].reshape(ny, nx)[box].max()))
                if f <= 14 and (best is None or comp > best[0]):  # the app looks 12 hours ahead from the morning
                    best = [comp, cape, cin, tdF, dsh, lsh, ml, abs(g("mlcin") or 0), h1, g("srh3"), None if g("us1") is None else math.hypot(g("us1"), g("vs1")) * KT, s6, lcl, None if g("z5") is None else (g("t7") - g("t5")) / ((g("z5") - g("z7")) / 1000), g("pwat"), g("li"), g("pbl")]; hour = 12 + f
            if best is None: continue
            dd = km(la, lo, rl[:, 0], rl[:, 1]) if len(rl) else np.zeros(0); tor = rl[:, 2] > 0 if len(rl) else np.zeros(0, bool)
            rows.append([day.isoformat(), round(la, 2), round(lo, 2), dn, tp, sig, hour] + [None if x is None else float(f"{x:.4g}") for x in best] + [float(f"{mx[k]:.4g}") for k in ("srh1", "mlcape", "stp", "uh", "uh03", "ref")]
                        + [int((dd[tor] <= 40.2).sum()), int((dd <= 40.2).sum()), int(dd[tor].min()) if tor.any() else None, cat[0]["properties"].get("ISSUE")])
        done += 1
        if done <= 3 or done % 10 == 0: print(day, f"{len(P)} spots, {len(R)} severe reports, {int(tor.sum()) if len(R) else 0} tornado; {done} days in {time.time() - t0:.0f}s", flush=True)
        if ONLY: print(dict(zip(COLS, rows[-1])), "missing fields:", [k for k in WANT if next(iter(F.values())).get(k) is None], flush=True)
    except Exception as e: print(day, "FAILED", repr(e)[:200], flush=True)
    if time.time() - t0 > 5.3 * 3600: print("time is up at", day); break
with gzip.open(OUT, "wt", newline="") as f: w = csv.writer(f); w.writerow(COLS); w.writerows(rows)
print(f"{done} days, {skipped} without a risk area or data, {len(rows)} spots, {time.time() - t0:.0f}s")
