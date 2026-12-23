"""Offshore storm picture, the parts shared by the live job (sea.py) and the training (branch past-years-study): the grid, what is measured
from the satellite, and the model. Land radar can't see the deepwater Gulf (at 230 miles its lowest beam is 37,000 ft up), so storms there
are worked out from GOES-East cloud-top temperature, two water vapor bands and lightning, by a model fitted where good radar sees them too."""
import numpy as np
from scipy import ndimage as N

LA0, LO0, D, NY, NX = 18.0, -98.5, 0.04, 338, 488  # the Gulf, Florida and the northwest Caribbean, boxes of about 2.7 miles
LA, LO = LA0 + D * np.arange(NY), LO0 + D * np.arange(NX)
la, lo = np.meshgrid(LA, LO, indexing="ij")

def scan(sat_lon, up=12000.0):
    """GOES scan angles for a cloud top 12 km above each box, which takes out the sideways shift from the satellite's slanted view."""
    a, b, H, l0 = 6378137.0 + up, 6356752.31414 + up, 35786023.0 + 6378137.0, np.radians(sat_lon); e2 = 1 - b * b / a / a
    p, l = np.radians(la), np.radians(lo); pc = np.arctan(b * b / a / a * np.tan(p)); rc = b / np.sqrt(1 - e2 * np.cos(pc) ** 2)
    X, Y, Z = H - rc * np.cos(pc) * np.cos(l - l0), -rc * np.cos(pc) * np.sin(l - l0), rc * np.sin(pc)
    return np.arctan(Z / X), np.arcsin(-Y / np.sqrt(X * X + Y * Y + Z * Z))

def feats(T, P, W, V, fl):
    """T, P: cloud-top temperature now and 15 minutes ago (10.3 um, K). W, V: water vapor bands 9 and 8 (K). fl: lightning flashes in the last 10 minutes."""
    u, mn = lambda a, n: N.uniform_filter(a, n, mode="nearest"), lambda a, n: N.minimum_filter(a, n, mode="nearest"); fl = fl.astype(float)
    m7, m15, m5 = u(T, 7), u(T, 15), mn(T, 5); f = np.log1p(fl)
    d = np.minimum(N.distance_transform_edt(~(fl > 0)), 60) if (fl > 0).any() else np.full(fl.shape, 60.0)
    return np.stack([T, u(T, 3), m5, mn(T, 11), m7, m15, u(T, 31), T - m15, T - mn(T, 15), np.sqrt(np.maximum(u(T * T, 7) - m7 ** 2, 0)), u(T - P, 5), u(T - P, 15), T - W, u(T - W, 5), W - V, u(W, 15),
                     f, u(fl, 3), u(fl, 7), u(fl, 15), u(fl, 31), N.maximum_filter(f, 9), d], -1).astype(np.float32)

def maybe(T, fl):  # everything else is clear sky or low cloud. (Letting warmer clouds in, up to 283 K, was tried: no gain.)
    return (N.minimum_filter(T, 5, mode="nearest") < 268) | (N.maximum_filter(fl, 9) > 0)

def predict(m, k, X):
    """Chance from boosted trees kept as plain arrays (k: 0 rain, 1 strong, 2 intense)."""
    f, t, l, r, v = (m[f"{n}{k}"] for n in "ftlrv"); out = np.full(len(X), float(m[f"b{k}"])); row = np.arange(len(X))
    for i in range(f.shape[0]):
        n = np.zeros(len(X), np.int32)
        while True:
            q = f[i][n]; go = q >= 0
            if not go.any(): break
            n = np.where(go, np.where(X[row, np.maximum(q, 0)] <= t[i][n], l[i][n], r[i][n]), n)
        out += v[i][n]
    return 1 / (1 + np.exp(-out))

def level(p, c):
    """Three chances and their cuts to one number per box: 5 and up is rain, 10 and up a strong storm, 13 and up an intense one."""
    a, b, d = (np.clip(q, 0, 1) for q in p)
    v = np.where(a < c[0], 4.4 * a / c[0], 5 + 4.4 * np.minimum(1, b / c[1])); v = np.where(b >= c[1], 10 + 2.4 * np.minimum(1, d / c[2]), v)
    return np.where(d >= c[2], 13 + 2 * np.clip((d - c[2]) / (1 - c[2]), 0, 1), v)

def tidy(v, fl):
    """Drops stray specks: rain areas under 4 boxes (about 30 square miles) with no lightning within 10 miles."""
    n, k = N.label(v >= 5, np.ones((3, 3)))
    if not k: return v
    ix = np.arange(1, k + 1); small = N.sum_labels(np.ones_like(n), n, ix) < 4; dark = N.maximum(N.maximum_filter(fl, 9), n, ix) == 0
    return np.where(np.r_[False, small & dark][n], np.minimum(v, 4), v)

def picture(m, T, P, W, V, fl):
    go = maybe(T, fl); X = feats(T, P, W, V, fl)[go]; out = np.zeros(T.shape)
    if len(X): out[go] = level([predict(m, k, X) for k in range(3)], m["cut"])
    return tidy(out, fl)

# ---- What comes next at a spot offshore (data/gulf-next.json). Everything below is shared with the training too (study/sea/next.py). ----
# Storm motion from the picture itself: around points 1.5 degrees apart, how the picture 20 and 40 minutes ago has to slide to match the newest one.
KM = 111.2 * D; NLA, NLO = np.arange(18, 31.6, 1.5), np.arange(-98.5, -78.9, 1.5); R10 = 16.1  # R10: 10 miles, in km

def disk(r): n = int(np.ceil(r / KM)); y, x = np.mgrid[-n:n + 1, -n - 1:n + 2]; return np.hypot(y, x * 0.88) * KM <= r

def track(frames, half=37, vmax=130.0, need=25):
    """frames: [(minutes, picture)], newest last. East and north speed (km/h) at each node, steadied by its neighbors; 0 where there's nothing to track."""
    from scipy.signal import fftconvolve
    prep = lambda z: N.gaussian_filter(np.minimum(z, 13).astype(np.float32), 1.5); t1, now = frames[-1][0], prep(frames[-1][1]); past = []
    for back in (20, 40):
        c = [f for f in frames[:-1] if abs(t1 - f[0] - back) <= 7]
        if c: f = min(c, key=lambda f: abs(t1 - f[0] - back)); past.append(((t1 - f[0]) / 60, prep(f[1])))
    U = np.zeros((len(NLA), len(NLO))); V, Q = U.copy(), U.copy(); sp = np.arange(-vmax, vmax + 1, 5.0); uu, vv = np.meshgrid(sp, sp)
    for a, y0 in enumerate(NLA if past else []):
        kx = np.cos(np.radians(y0)); ni = int(half / kx); j = int(round((y0 - LA0) / D)); j0, j1 = max(0, j - half), min(NY, j + half + 1)
        for b, x0 in enumerate(NLO):
            i = int(round((x0 - LO0) / D)); i0, i1 = max(0, i - ni), min(NX, i + ni + 1); A = now[j0:j1, i0:i1]
            if (A >= 4).sum() < need: continue
            a0, tot = A - A.mean(), 0
            for h, P in past:
                m = int(np.ceil(vmax * h / KM)); mx = int(np.ceil(m / kx)); B = np.pad(P, ((m, m), (mx, mx)))[j0:j1 + 2 * m, i0:i1 + 2 * mx]; one = np.ones_like(A)
                c, s, s2 = (fftconvolve(p, q, mode="valid") for p, q in ((B, a0[::-1, ::-1]), (B, one), (B * B, one))); r = c / np.sqrt(np.maximum(s2 - s * s / A.size, 1e-3) * max((a0 ** 2).sum(), 1e-3))
                tot = tot + N.map_coordinates(r, [m - vv * h / KM, mx - uu * h / (KM * kx)], order=1, mode="constant", cval=-1) / len(past)
            k = np.unravel_index(np.argmax(tot), tot.shape); U[a, b], V[a, b], Q[a, b] = uu[k], vv[k], max(0, tot[k])
    ok = Q > 0.35; a, b = np.meshgrid(np.arange(U.shape[0]), np.arange(U.shape[1]), indexing="ij"); out = np.zeros(U.shape + (2,))
    for p in range(U.shape[0]):
        for q in range(U.shape[1]):
            g = np.exp(-((a - p) ** 2 + (b - q) ** 2) / 2.0) * ok * Q ** 2; s = g.sum()
            if s > 0.02: out[p, q] = (g * U).sum() / s, (g * V).sum() / s
    return out

def motion(M, a, o): c = [(a - 18) / 1.5, (o + 98.5) / 1.5]; return np.stack([N.map_coordinates(M[..., k], c, order=1, mode="nearest") for k in (0, 1)])

def groups(fl, n=3):  # lightning without stray single flashes: only flashes in touching boxes, 3 or more together
    l, _ = N.label(N.binary_dilation(fl > 0, np.ones((3, 3))), np.ones((3, 3))); c = np.bincount(l.ravel(), fl.ravel()); c[0] = 0; return np.where(c[l] >= n, fl, 0)

LEADS = (0, 10, 20, 30, 45, 60, 80)
def next_feats(z, z2, f1, f0, M, j, i, late=5):
    """What the chances are worked out from, at boxes (j, i). z, z2: the picture and the one 20 minutes before it. f1, f0: flashes per box in the last
    10 minutes and the 10 before. M: track(). late: minutes from the picture to the newest lightning. Looks upstream: what sits where the wind comes from."""
    box = lambda x, r: N.uniform_filter(x.astype(np.float32), 2 * int(round(r / KM)) + 1, mode="constant"); far = lambda m: np.minimum(N.distance_transform_edt(~m) * KM, 250) if m.any() else np.full(m.shape, 250.0)
    a, o = LA0 + D * j, LO0 + D * i; mv = motion(M, a, o); K = 111.2 * np.cos(np.radians(a)); gg = groups(f1); F = []
    def up(A, m, cv): return N.map_coordinates(A.astype(np.float32), [(a - mv[1] * m / 60 / 111.2 - LA0) / D, (o - mv[0] * m / 60 / K - LO0) / D], order=0, mode="constant", cval=cv)
    dist = [(far(gg > 0), 0)] + [(far(z >= v), late) for v in (13, 10, 5)]; dens = [(box(np.log1p(gg), 12), 0), (box(z >= 10, 16), late), (box(z >= 5, 30), late)]
    for m in LEADS: F += [up(A, m + l, 250) for A, l in dist]
    for m in (0, 20, 40): F += [up(A, m + l, 0) for A, l in dens]
    F += [box(np.log1p(f1), 40)[j, i], box(np.log1p(f0), 40)[j, i], box(z >= 10, 40)[j, i], box(z2 >= 10, 40)[j, i], box(z >= 13, 40)[j, i], box(z >= 5, 60)[j, i], z[j, i].astype(np.float32), np.hypot(*mv), mv[0], mv[1]]
    return np.stack(F, -1).astype(np.float32)
