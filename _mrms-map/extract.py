"""Reduce dataset v3 to the two flat files pack.c reads.

  hourly.bin   per gauge: hours when the gauge reports and G or R* is non-zero, plus the gauge's missing runs
  monthly.bin  per gauge and month: n, sum G, sum R*, sum G^2, sum R*^2, sum G R* over hours with G and R* >= 1 mm

Usage: extract.py V3_DIR GAUGES_BIN OUT_DIR
"""
import json, struct, sys
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
import numpy as np
from netCDF4 import Dataset

V3, GAUGES, OUT = map(Path, sys.argv[1:4])
MIN_MM, MIN_HOURS, BLOCK = 1.0, 10, 1024
QPE = "mrms_RadarOnly_QPE_01H"


def read_reference():
    b = GAUGES.read_bytes()
    _, n, m, _ = struct.unpack_from("<4i", b, 8)
    first, last = struct.unpack_from("<2d", b, 24)
    o = 40
    def take(dt, c):
        nonlocal o
        a = np.frombuffer(b, dt, c, o); o += a.nbytes
        return a
    ref = dict(n=n, m=m, first=first, last=last, month=take("<i4", m), lon=take("<f8", n), lat=take("<f8", n),
               marker=take("u1", n), excluded=take("u1", n), inside=take("u1", n), hrrr=take("<f4", n),
               count=take("<u2", m * n).reshape(m, n), sum_g=take("<f4", m * n).reshape(m, n),
               sum_q=take("<f4", m * n).reshape(m, n))
    ref["eligible"] = (ref["inside"] > 0) & (ref["excluded"] == 0) & (ref["count"].sum(0, dtype=int) >= MIN_HOURS)
    return ref


def block(s0):
    ref = read_reference()
    s1 = min(s0 + BLOCK, ref["n"])
    keep = np.flatnonzero(ref["eligible"][s0:s1])
    hours = int((ref["last"] - ref["first"]) / 3600) + 1
    G = np.full((len(keep), hours), np.nan, np.float32)
    Q = np.full((len(keep), hours), -1, np.int16)
    sums = np.zeros((len(keep), ref["m"], 6))
    for k, ym in enumerate(ref["month"]):
        d = V3 / "months" / f"{ym // 100}-{ym % 100:02d}"
        with Dataset(d / "gauges.nc") as a, Dataset(d / f"{QPE}.nc") as b:
            t = np.asarray(a["time"][:])
            assert np.array_equal(t, b["time"][:]) and np.all(np.diff(t) == 3600)
            h = int((t[0] - ref["first"]) / 3600)
            keep_t = slice(0, min(len(t), hours - h))
            g = np.ma.filled(a["precipitation_amount"][s0:s1], np.nan)[keep][:, keep_t].astype(np.float32)
            b[QPE].set_auto_maskandscale(False)
            q = b[QPE][s0:s1][keep][:, keep_t]
        assert np.nanmin(np.where(np.isfinite(g), g, 0)) >= 0
        G[:, h:h + g.shape[1]], Q[:, h:h + g.shape[1]] = g, np.where(q < 0, -1, q)
        r = np.where(q < 0, np.nan, q * np.float64(0.1)).astype(np.float32)
        wet = np.isfinite(g) & np.isfinite(r) & (g >= MIN_MM) & (r >= MIN_MM)
        x, y = np.where(wet, g, 0).astype(np.float64), np.where(wet, r, 0).astype(np.float64)
        sums[:, k] = np.stack([wet.sum(1), x.sum(1), y.sum(1), (x * x).sum(1), (y * y).sum(1), (x * y).sum(1)], -1)
    out = []
    for i in range(len(keep)):
        g, q = G[i], Q[i]
        have = np.isfinite(g) & (q >= 0)
        g10 = np.floor(np.where(have, g, 0) * 10 + 0.5 + 1e-4).astype(np.int64)
        g10 = np.where((g < MIN_MM) & (g10 >= 10), 9, g10).clip(0, 65535)  # keep the 1 mm threshold exact
        t = np.flatnonzero(have & ((g10 > 0) | (q > 0)))
        edge = np.flatnonzero(np.diff(np.concatenate(([0], (~have).astype(np.int8), [0]))))
        out.append((t.astype(np.uint32), g10[t].astype(np.uint16), q[t].astype(np.uint16), edge.astype(np.uint32)))
    return s0 + keep, sums, out


def main():
    ref = read_reference()
    OUT.mkdir(parents=True, exist_ok=True)
    idx, sums = [], []
    with ProcessPoolExecutor(3) as pool, (OUT / "hourly.bin").open("wb") as f:
        for ids, s, series in pool.map(block, range(0, ref["n"], BLOCK)):
            idx.append(ids), sums.append(s)
            for t, g, q, e in series:
                f.write(struct.pack("<2I", len(t), len(e)))
                for a in (t, g, q, e):
                    f.write(a.tobytes())
            print(f"{ids[-1] + 1}/{ref['n']}", flush=True)
    idx, sums = np.concatenate(idx), np.concatenate(sums)
    assert np.array_equal(idx, np.flatnonzero(ref["eligible"]))
    c, g, q = (ref[k].T[idx].astype(float) for k in ("count", "sum_g", "sum_q"))
    print("gauges", len(idx), "| count mismatches", int((sums[..., 0] != c).sum()),
          "| max relative error sum G %.1e, sum R* %.1e" % tuple(
              np.max(np.abs(sums[..., j] - a) / np.maximum(a, 1)) for j, a in ((1, g), (2, q))))
    inv = json.loads((V3 / "station-inventory.json").read_text())
    (OUT / "gauges.json").write_text(json.dumps([dict(id=inv[i]["station_id"], lon=float(ref["lon"][i]), lat=float(ref["lat"][i]),
        elev=inv[i]["elevation"], net=int(ref["marker"][i])) for i in idx]))
    with (OUT / "monthly.bin").open("wb") as f:
        f.write(struct.pack("<2i", len(idx), ref["m"]) + sums.astype("<f8").tobytes())


if __name__ == "__main__":
    main()
