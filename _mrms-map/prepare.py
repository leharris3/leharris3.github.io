"""Lay out everything on the map: gauges, borders and the fill mask for pack.c, and the terrain image.

Usage: prepare.py ARTIFACT_INPUTS EXTRACT_DIR ASSETS_DIR
"""
import json, struct, sys
from pathlib import Path
import numpy as np
from PIL import Image, ImageDraw
from scipy.ndimage import distance_transform_edt, map_coordinates, uniform_filter
import geo

INPUTS, OUT, ASSETS = sys.argv[1], Path(sys.argv[2]), Path(sys.argv[3])
MAP_KM, CELL, PAD, SHORE_KM = 4710.0, 20, 2, 9.13  # the first three as in codec.h; the last is the artifact's margin round land
NX, NY = 4706 // CELL + 2 * PAD + 2, 2961 // CELL + 2 * PAD + 2
x0, y0, x1, y1 = geo.extent(INPUTS)
W, H = x1 - x0, y1 - y0
unit = lambda km: np.round(np.asarray(km) / MAP_KM * 65535).astype("<u2")


def hilbert(x, y, bits=16):
    x, y, d, s = x.astype(np.int64), y.astype(np.int64), np.zeros(len(x), np.int64), 1 << (bits - 1)
    while s:
        rx, ry = (x & s) > 0, (y & s) > 0
        d += s * s * ((3 * rx) ^ ry)
        x, y = np.where(rx & ~ry, (1 << bits) - 1 - x, x), np.where(rx & ~ry, (1 << bits) - 1 - y, y)
        x, y, s = np.where(ry, x, y), np.where(ry, y, x), s >> 1
    return d


def borders():
    """Closed rings round the land, then the lines between states. A segment shared by two states is a state line."""
    at, count = {}, {}
    for _, rings in geo.states(INPUTS):
        for r in rings:
            p = [at.setdefault(tuple(np.round(q, 7)), len(at)) for q in r]
            for a, b in zip(p, p[1:] + p[:1]):
                if a != b:
                    count[min(a, b), max(a, b)] = count.get((min(a, b), max(a, b)), 0) + 1
    x, y = geo.km(INPUTS, *np.array(list(at)).T)
    lines = []
    for shared in (False, True):
        link = {}
        for (a, b), n in count.items():
            if (n == 2) == shared:
                link.setdefault(a, set()).add(b), link.setdefault(b, set()).add(a)
        ends = [v for v in link if len(link[v]) != 2] if shared else []
        if not shared:
            assert all(len(v) % 2 == 0 for v in link.values())
        while link:
            v = next((e for e in ends if e in link), None) or next(iter(link))
            line = [v]
            while v in link:
                w = link[v].pop(); link[w].discard(v)
                for k in (v, w):
                    if not link[k]:
                        del link[k]
                line.append(v := w)
                if (shared and v in ends) or v == line[0]:
                    break
            lines.append(line)
        if not shared:
            outer = len(lines)
            assert all(l[0] == l[-1] for l in lines)
    return lines, outer, x, y


def land_mask(lines, outer, x, y, px=1.0):
    im = Image.new("L", (int(W / px) + 1, int(H / px) + 1))
    d = ImageDraw.Draw(im)
    for l in lines[:outer]:
        d.polygon([(x[v] / px, y[v] / px) for v in l], fill=1)
    return np.asarray(im) > 0  # row 0 southernmost


gauges = json.loads((OUT / "gauges.json").read_text())
x, y = geo.km(INPUTS, *np.array([(g["lon"], g["lat"]) for g in gauges]).T)
order = np.argsort(hilbert(unit(x), unit(y)), kind="stable")
z = np.round(geo.sample(INPUTS, x, y)).astype("<i2")

lines, outer, vx, vy = borders()
end = np.cumsum([len(l) for l in lines]); flat = np.concatenate(lines)
near = distance_transform_edt(~land_mask(lines, outer, vx, vy)) <= SHORE_KM
s = np.arange(CELL) + 0.5
gx, gy = ((np.arange(n)[:, None] - PAD - 0.5) * CELL + s for n in (NX, NY))
inside = lambda v, n: np.where((v >= 0) & (v < n), v, -1).astype(int).ravel()
ix, iy = inside(gx, near.shape[1]), inside(gy, near.shape[0])
fine = near[np.maximum(iy, 0)][:, np.maximum(ix, 0)] & (iy >= 0)[:, None] & (ix >= 0)
cover = np.round(255 * fine.reshape(NY, CELL, NX, CELL).mean((1, 3))).astype("u1")

with (OUT / "map.raw").open("wb") as f:
    f.write(struct.pack("<4i", len(order), 69, len(lines), outer))
    for a in (order.astype("<u4"), unit(x)[order], unit(y)[order], z[order], cover, end.astype("<u2"), unit(vx)[flat], unit(vy)[flat]):
        f.write(a.tobytes())
    for i in order:  # network, height in m, position, name
        g = gauges[i]
        f.write(struct.pack("<hhii16s", g["net"], -32768 if g["elev"] is None else round(float(g["elev"])),
                            round(g["lon"] * 1e5), round(g["lat"] * 1e5), g["id"].split(":")[1].encode()))

dem, dx, dy, dc = geo.dem(INPUTS)
nx, ny = 1536, round(1536 * H / W)
cx, cy = (np.arange(nx) + 0.5) * W / nx, (np.arange(ny) + 0.5) * H / ny
t = map_coordinates(uniform_filter(dem, 3), np.meshgrid((cy - dy) / dc, (cx - dx) / dc, indexing="ij"), order=1, mode="nearest")
t = np.round(255 * np.sqrt(np.clip(t + 90, 0, 4400) / 4400)).astype("u1")[::-1]  # finer steps on low ground; north up
sea = ~land_mask(lines, outer, vx, vy, W / nx)[:ny, :nx][::-1]
level = round(255 * np.sqrt(90 / 4400))
t = np.where(distance_transform_edt(sea) > 6, level, np.where(sea, np.maximum(t, level), t))
ASSETS.mkdir(parents=True, exist_ok=True)
Image.fromarray(t).save(ASSETS / "terrain.webp", quality=90, method=6)
print(f"{len(order)} gauges, {len(lines)} lines ({outer} closed), {len(flat)} vertices, map {W:.1f} x {H:.1f} km,"
      f" terrain {nx} x {ny} in {(ASSETS / 'terrain.webp').stat().st_size / 1e3:.0f} kB")
