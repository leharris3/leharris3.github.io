"""Decode the packed files with the engine, built natively, and compare them with what was extracted.

Usage: test.py WORK_DIR   (after build.sh has run with the same WORK_DIR)
"""
import ctypes as ct, json, multiprocessing as mp, struct, subprocess, sys
from pathlib import Path
import numpy as np

HERE, WORK = Path(__file__).parent, Path(sys.argv[1])
ASSETS = HERE.parent / "assets/mrms-map"
subprocess.run(["cc", "-O3", "-w", "-fvisibility=hidden", "-shared", "-fPIC", "-o", WORK / "engine.so", HERE / "engine.c"], check=True, stderr=subprocess.DEVNULL)
L = ct.CDLL(str((WORK / "engine.so").resolve()))
arr = lambda name, t, *shape: np.ctypeslib.as_array((t * int(np.prod(shape))).in_dll(L, name)).reshape(shape)
inp = arr("input", ct.c_uint8, 3 << 20)
def load(name):
    b = np.fromfile(ASSETS / name, "u1"); inp[:len(b)] = b
    return len(b)

load("base.bin"); L.load_base()
load("months-a.bin"); L.load_months(0)
load("months-b.bin"); L.load_months(1)

raw = (WORK / "map.raw").read_bytes(); n, months, *_ = struct.unpack_from("<4i", raw)
order = np.frombuffer(raw, "<u4", n, 16)
sums = np.frombuffer((WORK / "monthly.bin").read_bytes(), "<f8", offset=8).reshape(n, months, 6)[order]
assert ct.c_int.in_dll(L, "gauges").value == n
meta = json.loads((WORK / "gauges.json").read_text())
assert np.array_equal(arr("network", ct.c_uint8, 16384)[:n], np.array([g["net"] for g in meta])[order])
value, failed = arr("value", ct.c_float, 16384)[:n], 0
def check(ok, *text):
    global failed; failed += not ok; print("ok  " if ok else "FAIL", *text)

# Statistics for whole spans, seasons, and single months, in an order that exercises adding and removing months.
season = lambda *m: [k for k in range(months) if k % 12 in m]
sets = {"record": range(69), "2023": range(24, 36), "Jul 2023": [30], "Jan 2023": [24], "DJF": season(11, 0, 1), "JJA": season(5, 6, 7), "record again": range(69)}
unscale = [lambda t: np.exp((2 * t - 1) * np.log(2.5)), lambda t: np.tanh(t * np.arctanh(.98)), lambda t: 10 ** t]
for name, ms in sets.items():
    w = sum(1 << k for k in ms); c, g, r, gg, rr, gr = sums[:, list(ms)].sum(1).T; out = []
    with np.errstate(all="ignore"):
        truth = r / g, np.nan_to_num((c * gr - g * r) / np.sqrt((c * gg - g * g) * (c * rr - r * r))).clip(-.99, .99), np.sqrt((gg - 2 * gr + rr) / c)
    for k in range(3):
        L.select_months(k, *(ct.c_uint32(w >> s & 0xffffffff) for s in (0, 32, 64)))
        has = np.isfinite(value); assert np.array_equal(has, c >= 10)
        e = np.abs(unscale[k](value[has].astype(float)) - truth[k][has]) / (1 if k == 1 else truth[k][has] / 100)
        out += [np.median(e), np.quantile(e, .95)]
    check(out[0] < 1 and out[2] < .01 and out[4] < 1.5, f"{name:12s} {has.sum():5d} gauges  median, 95% error: MBR {out[0]:.2f}% {out[1]:.2f}%  CC {out[2]:.4f} {out[3]:.4f}  RMSE {out[4]:.2f}% {out[5]:.2f}%")

# Every gauge's hours, through the file the browser fetches.
f, at, o = np.memmap(WORK / "hourly.bin", "u1", "r"), [], 0
for _ in range(n):
    a, b = np.frombuffer(f[o:o + 8], "<u4"); at.append((o + 8, int(a), int(b))); o += 8 + 8 * int(a) + 4 * int(b)
class Label(ct.Structure): _fields_ = [("net", ct.c_int16), ("elev", ct.c_int16), ("lon", ct.c_int32), ("lat", ct.c_int32), ("id", ct.c_char * 16)]
label = Label.in_dll(L, "label")
HOURS, STEP = 50279, 13
B, P, S, gap = arr("bin", ct.c_float, 4096, 2), arr("pair", ct.c_uint16, 51000, 2), arr("summary", ct.c_float, 4), arr("gap", ct.c_int32, 4096, 2)
starts = (np.arange("2021-01", "2026-11", dtype="M8[M]").astype("M8[h]") - np.datetime64("2021-01-01T00", "h")).astype("<i4")
every = [ct.c_uint32(0xffffffff)] * 3


def series(part):
    bad = dict(name=0, hours=0, pairs=0, gaps=0)
    for i in range(part * 16, n, 16 * PARTS):
        size = load(f"series/{i // 16}.bin")
        for i in range(i, min(i + 16, n)):
            assert L.load_series(i % 16, size)
            m, (o, k, e) = meta[order[i]], at[order[i]]
            t, g, r, edge = (np.frombuffer(f[o + s * k:o + s * k + w * c], d) for s, w, c, d in ((0, 4, k, "<u4"), (4, 2, k, "<u2"), (6, 2, k, "<u2"), (8, 4, e, "<u4")))
            bad["name"] += label.id.decode() != m["id"].split(":")[1] or label.net != m["net"] or abs(label.lon / 1e5 - m["lon"]) > 1e-5
            c = L.bins(0, HOURS, STEP); q = t // STEP  # an odd step, so any shifted hour would show
            bad["hours"] += c != -(-HOURS // STEP) or any(np.abs(B[:c, j] - np.bincount(q, v * .1, c)).max() > .01 for j, v in enumerate((g, r)))
            c = L.pairs(0, HOURS, *every, starts.ctypes.data_as(ct.c_void_p)); w = (g >= 10) & (r >= 10)
            bad["pairs"] += int(c != w.sum() or not np.array_equal(P[:c], np.stack([g[w], r[w]], 1)) or c != sums[i, :, 0].sum())
            c = L.gaps(0, HOURS, 1); bad["gaps"] += (c != e // 2 and e // 2 <= 4096) or not np.array_equal(gap[:c].ravel(), edge[:2 * c])
    return bad


PARTS = 6
with mp.get_context("fork").Pool(PARTS) as pool:
    bad = [sum(v) for v in zip(*(d.values() for d in pool.map(series, range(PARTS))))]
check(not any(bad), f"hourly series of {n} gauges, mismatched names, hours, pairs, gaps:", *bad)
sys.exit(failed > 0)
