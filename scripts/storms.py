"""The HRRR's own simulated storms: how strongly they rotate low down (0-3 km updraft helicity), for the pick formula (rank-core.js pastScore).

Reads the newest HRRR run from NOAA's public archive on AWS, takes the strongest value within about 25 miles over forecast hours 1 to 17 (every
other hour, as in the past years study it was fitted on), and writes data/storms.json: a 0.2 degree grid, one byte per spot
(value = exp(byte / 40) - 1, in m2/s2). Only downloads when a newer run is out. Usage: python3 scripts/storms.py [out] [now, ISO time]
"""
import sys, json, base64, time, datetime as dt, concurrent.futures as cf
import numpy as np, requests, eccodes as ec

OUT = sys.argv[1] if len(sys.argv) > 1 else "data/storms.json"
now = dt.datetime.fromisoformat(sys.argv[2]) if len(sys.argv) > 2 else dt.datetime.now(dt.timezone.utc).replace(tzinfo=None)
STEPS, WANT = list(range(1, 18, 2)), ("MXUPHL", "3000-0 m above ground")
LA0, LO0, D, NY, NX = 24.0, -125.0, 0.2, 131, 291
S = requests.Session(); S.headers["User-Agent"] = "Stormline (github.com/koreyamos-tech/Stormmap)"
def get(u, **k):
    for a in range(3):
        try:
            r = S.get(u, timeout=25, **k)
            if r.status_code == 404: return None
            if r.ok: return r
        except requests.RequestException: pass
        time.sleep(1 + 2 * a)
    raise SystemExit(f"[storms] no answer: {u}")
url = lambda run, f: f"https://noaa-hrrr-bdp-pds.s3.amazonaws.com/hrrr.{run:%Y%m%d}/conus/hrrr.t{run:%H}z.wrfsfcf{f:02d}.grib2"
try: have = json.load(open(OUT))["run"]
except Exception: have = ""
top = now.replace(minute=0, second=0, microsecond=0); run = None
for back in range(1, 7):  # a run is complete about 1 to 1.5 hours after its hour
    r = top - dt.timedelta(hours=back)
    if have and r.isoformat() + "Z" <= have: print(f"[storms] {have} is still the newest"); sys.exit(0)
    if get(url(r, STEPS[-1]) + ".idx") is not None: run = r; break
if run is None: raise SystemExit("[storms] no complete HRRR run in the last 6 hours")
# From 12Z on, stop at the end of the storm day (12Z), so tomorrow's storms don't count toward today's picks.
end = (now + dt.timedelta(days=now.hour >= 12)).replace(hour=12, minute=0, second=0, microsecond=0) if now.hour >= 12 or now.hour < 6 else run + dt.timedelta(hours=18)
steps = [f for f in STEPS if run + dt.timedelta(hours=f) <= end]
def field(f):
    idx = get(url(run, f) + ".idx")
    if idx is None: return None
    L = [l.split(":") for l in idx.text.strip().split("\n")]
    i = next((i for i, l in enumerate(L) if l[3] == WANT[0] and l[4] == WANT[1]), None)
    if i is None: return None
    a = int(L[i][1]); b = next((int(l[1]) - 1 for l in L[i + 1:] if int(l[1]) > a), "")
    r = get(url(run, f), headers={"Range": f"bytes={a}-{b}"}); return None if r is None else r.content
with cf.ThreadPoolExecutor(5) as ex: bufs = [b for b in ex.map(field, steps) if b]
if len(bufs) < max(1, len(steps) - 1): raise SystemExit(f"[storms] only {len(bufs)} of {len(steps)} hours came back")
mx = None
for b in bufs:
    h = ec.codes_new_from_message(b); v = ec.codes_get_values(h); v = np.where(np.abs(v) > 5000, 0, v)
    if mx is None: la, lo, nx = ec.codes_get_array(h, "latitudes"), (ec.codes_get_array(h, "longitudes") + 180) % 360 - 180, ec.codes_get(h, "Nx"); mx = v
    else: mx = np.maximum(mx, v)
    ec.codes_release(h)
g = mx.reshape(-1, nx)
def slide(a, n):  # the largest value within n cells along rows
    p = np.pad(a, ((0, 0), (n, n)), mode="edge"); return np.lib.stride_tricks.sliding_window_view(p, 2 * n + 1, axis=1).max(axis=2)
g = slide(slide(g, 13).T, 13).T.ravel()  # 13 cells of 3 km
# put each model cell in its nearest grid box; keep the value of the cell closest to the box's middle
iy, ix = np.rint((la - LA0) / D).astype(int), np.rint((lo - LO0) / D).astype(int); ok = (iy >= 0) & (iy < NY) & (ix >= 0) & (ix < NX)
d = (la - (LA0 + iy * D)) ** 2 + ((lo - (LO0 + ix * D)) * np.cos(np.radians(la))) ** 2; o = np.argsort(-np.where(ok, d, 9)); o = o[ok[o]]
grid = np.zeros(NY * NX); grid[iy[o] * NX + ix[o]] = g[o]
u8 = np.clip(np.rint(40 * np.log1p(np.maximum(grid, 0))), 0, 255).astype(np.uint8)
json.dump({"run": run.isoformat() + "Z", "made": now.replace(microsecond=0).isoformat() + "Z", "hours": len(bufs), "to": (run + dt.timedelta(hours=steps[-1])).isoformat() + "Z", "la0": LA0, "lo0": LO0, "d": D, "ny": NY, "nx": NX, "uh": base64.b64encode(u8.tobytes()).decode()}, open(OUT, "w"))
print(f"[storms] HRRR {run:%m-%d %H}Z, {len(bufs)} hours to {steps[-1]}: strongest low-level rotation {grid.max():.0f} m2/s2, {(grid >= 50).sum()} boxes at 50+")
