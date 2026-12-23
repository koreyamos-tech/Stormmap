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
