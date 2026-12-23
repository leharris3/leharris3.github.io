"""Shared geometry: the artifact's Lambert projection, map extent, DEM and state rings. Coordinates are km from the map's lower-left."""
import json, struct, zlib
from functools import cache
from pathlib import Path
import numpy as np

D = np.pi / 180
F_ = 1 / 298.257223563
A, E = 6378.137, np.sqrt(2 * F_ - F_ * F_)
_t = lambda p: np.tan(np.pi / 4 - p / 2) / ((1 - E * np.sin(p)) / (1 + E * np.sin(p))) ** (E / 2)
_m = lambda p: np.cos(p) / np.sqrt(1 - E * E * np.sin(p) ** 2)
N = (np.log(_m(33 * D)) - np.log(_m(45 * D))) / (np.log(_t(33 * D)) - np.log(_t(45 * D)))
C = _m(33 * D) / (N * _t(33 * D) ** N)
R0 = A * C * _t(39 * D) ** N


def lcc(lon, lat):
    r, th = A * C * _t(np.asarray(lat) * D) ** N, N * (np.asarray(lon) + 96) * D
    return r * np.sin(th), R0 - r * np.cos(th)


@cache
def states(inputs):
    """[(name, [ring lon/lat])] for the 48 states and DC."""
    s = Path(inputs) / "ne_50m_admin_1_states_provinces_lakes"
    shp, dbf = (s.with_suffix(e).read_bytes() for e in (".shp", ".dbf"))
    _, hlen, rlen = struct.unpack_from("<IHH", dbf, 4)
    fields, o, pos = {}, 32, 1
    while dbf[o] != 0x0D:
        fields[dbf[o:o + 11].split(b"\0")[0].decode()] = (pos, dbf[o + 16]); pos += dbf[o + 16]; o += 32
    def text(i, k):
        p, n = fields[k]; b = hlen + i * rlen + p
        return dbf[b:b + n].split(b"\0")[0].decode("utf8", "replace").strip()
    o, i, out = 100, 0, []
    while o < len(shp):
        size = struct.unpack_from(">2i", shp, o)[1] * 2
        if text(i, "admin") == "United States of America" and text(i, "name") not in ("Alaska", "Hawaii"):
            parts, n = struct.unpack_from("<2i", shp, o + 44)
            cut = [*struct.unpack_from(f"<{parts}i", shp, o + 52), n]
            p = np.frombuffer(shp, "<f8", 2 * n, o + 52 + 4 * parts).reshape(-1, 2)
            out.append((text(i, "name"), [p[a:b - 1] for a, b in zip(cut, cut[1:])]))
        o += 8 + size; i += 1
    assert len(out) == 49
    return out


@cache
def extent(inputs):
    xy = np.concatenate([np.stack(lcc(*r.T), -1) for _, rings in states(inputs) for r in rings])
    lo, hi = xy.min(0), xy.max(0)
    pad = 0.01 * (hi - lo)
    return (*(lo - pad), *(hi + pad))  # x0, y0, x1, y1 in Lambert km, as in seasonal_mbr.c


def km(inputs, lon, lat):
    x0, y0, *_ = extent(inputs); x, y = lcc(lon, lat)
    return x - x0, y - y0


@cache
def dem(inputs):
    b = (Path(inputs) / "conus-dem.bin").read_bytes()
    _, nx, ny, nc = struct.unpack_from("<4i", b, 8); xc, yc, cell = struct.unpack_from("<3d", b, 24)
    o = 48 + 24 * nc; n = struct.unpack_from("<Q", b, o)[0]
    z = np.cumsum(np.frombuffer(zlib.decompress(b[o + 8:o + 8 + n]), "<i2").reshape(ny, nx), 1, dtype=np.int32).astype(np.float32)
    x0, y0, *_ = extent(inputs)
    return z, xc / 1e3 - x0, yc / 1e3 - y0, cell / 1e3  # row 0 southernmost; km of the first cell centre


def sample(inputs, x, y):
    z, xc, yc, c = dem(inputs)
    fi, fj = np.clip((x - xc) / c, 0, z.shape[1] - 1.000001), np.clip((y - yc) / c, 0, z.shape[0] - 1.000001)
    i, j = fi.astype(int), fj.astype(int); a, b = fi - i, fj - j
    return (1 - a) * (1 - b) * z[j, i] + a * (1 - b) * z[j, i + 1] + (1 - a) * b * z[j + 1, i] + a * b * z[j + 1, i + 1]
