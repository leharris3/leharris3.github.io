/* Everything numeric behind the map, built as WebAssembly. One instance runs in a worker (statistics, fill, hourly
 * series) and one on the page (easing, picking, labels), so the page itself only draws. */
#include "codec.h"

typedef float v4 __attribute__((vector_size(16)));
typedef int32_t i4 __attribute__((vector_size(16)));
typedef float v4u __attribute__((vector_size(16), aligned(4)));
#define EXPORT __attribute__((visibility("default"), used))
#define NONE __builtin_nanf("")

#ifdef __wasm__
void *memset(void *d, int c, __SIZE_TYPE__ n) { return __builtin_memset(d, c, n), d; }
void *memcpy(void *d, const void *s, __SIZE_TYPE__ n) { return __builtin_memcpy(d, s, n), d; }
#endif

static double ex(double x) {
    x /= 1024;
    double y = 1 + x * (1 + x / 2 * (1 + x / 3 * (1 + x / 4)));
    for (int i = 0; i < 10; i++) y *= y;
    return y;
}
static double ln(double x) {
    union { double d; uint64_t u; } v = {x};
    int e = (int)(v.u >> 52) - 1023;
    v.u = (v.u & ~0ull >> 12) | 1023ull << 52;
    if (v.d > 1.41421356) v.d /= 2, e++;
    double s = (v.d - 1) / (v.d + 1), t = s * s;
    return e * .6931471805599453 + 2 * s * (1 + t * (1. / 3 + t * (1. / 5 + t * (1. / 7 + t * (1. / 9 + t / 11)))));
}

/* ------------------------------------------------------------ loading */

enum { ROOM = 3 << 20, CTX = CTX_FIRST };
EXPORT uint8_t input[ROOM] __attribute__((aligned(16))); /* a downloaded file goes here */
EXPORT float gx[MAXG + 4], gy[MAXG + 4]; /* gauges, km */
EXPORT int gauges, segments, coast;
EXPORT uint8_t network[MAXG];
EXPORT uint16_t segment[MAXV][4]; /* border segments; the first `coast` of them surround the land */
static float km_up[MAXG]; /* gauge height, km */
static float lut_a[256], lut_r[256], lut_s[256], lut_e[256], lut_c[256];

static Rans open_file(int contexts) {
    static uint32_t tab[CTX][RONE];
    const uint8_t *p = input;
    for (int c = 0; c < contexts; c++)
        for (uint32_t s = 0, at = 0; s < 256; s++) {
            uint32_t f = *p++;
            if (!f) { s += *p++; continue; }
            if (f & 128) f = (f & 127) << 8 | *p++;
            for (uint32_t k = 0; k < f; k++) tab[c][at++] = (f - 1) << 20 | k << 8 | s;
        }
    p += (p - input) & 1;
    const uint16_t *w = (const uint16_t *)p;
    return (Rans){(uint32_t)w[0] << 16 | w[1], w + 2, tab};
}

static void fill_init(void);
EXPORT void load_base(void) {
    Rans r = open_file(CTX_BASE);
    base(&r), gauges = ng;
    memcpy(network, net, sizeof net);
    for (int i = 0; i < ng; i++) gx[i] = px[i] * (MAP_KM / 65535), gy[i] = py[i] * (MAP_KM / 65535), km_up[i] = gz[i] * .001f;
    for (int l = 0, i = 0; l < nlines; i = line_end[l++]) {
        for (int k = i; k + 1 < line_end[l]; k++)
            memcpy(segment[segments++], (uint16_t[4]){lx[k], ly[k], lx[k + 1], ly[k + 1]}, 8);
        if (l < outer) coast = segments;
    }
    for (int i = 0; i < 256; i++) {
        lut_a[i] = (float)ex(i * (double)STEP_A), lut_r[i] = (float)ex((i - 128) * (double)STEP_R);
        lut_s[i] = (float)ex((i - 128) * (double)STEP_S) - .05f, lut_e[i] = (float)ex((i - 200) * (double)STEP_E);
        lut_s[i] = lut_s[i] < 0 ? 0 : lut_s[i], lut_c[i] = (i - 128) * STEP_C;
        lut_c[i] = lut_c[i] > 1 ? 1 : lut_c[i] < -1 ? -1 : lut_c[i];
    }
    fill_init();
}
EXPORT void load_months(int half) {
    Rans r = open_file(half ? CTX_SECOND : CTX_FIRST);
    monthly(&r, half);
}

/* ------------------------------------------------------------ statistics for any set of months */

EXPORT float value[MAXG]; /* on the colour scale, 0 to 1 from end to end; NaN: no estimate */
static int32_t sum[6][MAXG]; /* n, G, R* (2^-16 mm); G^2, R*^2, (R* - G)^2 (2^-11 mm^2): integers, so months subtract exactly */
static uint32_t on[2][3];    /* the months in them, per three sums */

ROUND toggle(int m, int sign, int half) {
    int32_t *a = sum[3 * half], *b = sum[3 * half + 1], *c = sum[3 * half + 2];
    for (int i = 0; i < ng; i++) {
        int n = q[N][m][i];
        if (!n) continue;
        float g = lut_a[q[A][m][i]], ratio = lut_r[q[R][m][i]], r = g * ratio, k = (float)(n * sign);
        if (!half) {
            a[i] += n * sign, b[i] += (int32_t)(k * g * 65536), c[i] += (int32_t)(k * r * 65536);
        } else {
            int s = q[S][m][i], t = q[T][m][i], e = q[E][m][i];
            float sg = n > 1 ? lut_s[s] * g : 0, sr = n > 1 ? lut_s[t] * r : 0, d = (r - g) * (r - g) + sg * sg + sr * sr;
            if (n > 1) d = direct(s, t, q[R][m][i]) ? d - 2 * lut_c[e] * sg * sr : (d + 1e-3f) * lut_e[e];
            k *= 2048, a[i] += (int32_t)(k * (g * g + sg * sg)), b[i] += (int32_t)(k * (r * r + sr * sr)), c[i] += (int32_t)(k * d);
        }
    }
}

enum { MBR, CC, RMSE, MIN_HOURS = 10 };
/* MBR 0.4 to 2.5, evenly in its logarithm; CC 0 to 0.98 in its Fisher transform; RMSE 1 to 10 mm in its logarithm */
static float scaled(int metric, double n, double g, double r, double gg, double rr, double dd) {
    if (n < MIN_HOURS) return NONE;
    if (metric == MBR) return (float)(.5 + ln(r / g) * (.5 / .9162907318741551));
    if (metric == RMSE) return (float)(ln(dd / n > 1e-4 ? dd / n : 1e-4) * (.5 / 2.302585092994046));
    double vg = n * gg - g * g, vr = n * rr - r * r, c = vg > 0 && vr > 0 ? (n * (gg + rr - dd) * .5 - g * r) / __builtin_sqrt(vg * vr) : 0;
    c = c > .99 ? .99 : c < -.99 ? -.99 : c;
    return (float)(ln((1 + c) / (1 - c)) * (.5 / 2.2975599250672945));
}

/* Months as three words of bits. Only months that enter or leave are touched. */
EXPORT void select_months(int metric, uint32_t w0, uint32_t w1, uint32_t w2) {
    uint32_t want[3] = {w0, w1, w2};
    for (int half = 0; half <= (metric != MBR); half++)
        for (int k = 0; k < 3; k++) {
            for (uint32_t d = on[half][k] ^ want[k]; d; d &= d - 1) {
                int b = __builtin_ctz(d);
                toggle(32 * k + b, want[k] >> b & 1 ? 1 : -1, half);
            }
            on[half][k] = want[k];
        }
    for (int i = 0; i < ng; i++)
        value[i] = scaled(metric, sum[0][i], sum[1][i] / 65536., sum[2][i] / 65536., sum[3][i] / 2048., sum[4][i] / 2048., sum[5][i] / 2048.);
}
/* The whole record, before the monthly files arrive. */
EXPORT void select_all(int metric) {
    for (int i = 0; i < ng; i++) value[i] = total[metric][i] ? (total[metric][i] - 64) / 128.f : NONE;
}

/* ------------------------------------------------------------ the fill
 * As in the seasonal bias video: at each cell the 64 nearest gauges, weighted by distance^-1.5, give moments of the value
 * and of terrain height; smoothed, those give a local mean and a slope with height that the shader applies to the terrain.
 * The slope shrinks by 250 m, and height departures are held to two standard deviations. Here the cells are 20 km, the
 * smoothing allows for that and for the cubic spline the shader draws, and the video's ridge weighting is left out. */

enum { NEAREST = 64, SLACK = 3, BUCKET = 48, BX = 4720 / BUCKET + 1, BY = 2976 / BUCKET + 1, HX = (NX + 1) / 2, HY = (NY + 1) / 2, QX = (NX + 3) / 4, QY = (NY + 3) / 4, REACH = 4 };
#define SOFT2 16.f    /* km^2, so a gauge at a cell centre does not take the cell over */
#define SIGMA .84199f /* cells: sqrt(21.218^2 - 20^2 / 3 - 20^2 / 12) / 20 */

EXPORT float field[NY * NX][4]; /* local mean, slope per km, mean height, height limit, km */
static float kern[2 * REACH + 1], whole[NY * NX], radius[QY + 2][QX + 2]; /* the last at the centre of every 4 x 4 cells, with a rim */
static uint8_t needed[QY][QX];
static uint16_t bucket_of[MAXG];
static int start[BX * BY + 1];
static float X[MAXG + 4], Y[MAXG + 4], V[MAXG + 4], Z[MAXG + 4]; /* gauges with a value, by bucket */

/* One row of a line filter: `step` apart, over the neighbours that exist. */
ROUND blur_round(v4 *out, const v4 *in, int step, int lo, int hi) {
    for (int i = 0; i < NX; i++) {
        v4 a = {0};
        int from = step == 1 && i < REACH ? -i : lo, to = step == 1 && i + REACH >= NX ? NX - 1 - i : hi;
        for (int k = from; k <= to; k++) a += in[i + k * step] * kern[k + REACH];
        out[i] = a;
    }
}
static void blur(v4 *m) {
    static v4 t[NY * NX];
    for (int j = 0; j < NY; j++) blur_round(t + j * NX, m + j * NX, 1, -REACH, REACH);
    for (int j = 0; j < NY; j++) blur_round(m + j * NX, t + j * NX, NX, j < REACH ? -j : -REACH, j + REACH >= NY ? NY - 1 - j : REACH);
}

static v4 moment[NY * NX];
static void fill_init(void) {
    float s = 0;
    for (int k = -REACH; k <= REACH; k++) s += kern[k + REACH] = (float)ex(-.5 * k * k / (SIGMA * SIGMA));
    for (int k = 0; k <= 2 * REACH; k++) kern[k] /= s;
    for (int c = 0; c < NX * NY; c++) moment[c] = (v4){cover[c] / 255.f}, needed[c / NX / 4][c % NX / 4] |= cover[c];
    blur(moment);
    for (int c = 0; c < NX * NY; c++) whole[c] = moment[c][0] > 1e-6f ? 1 / moment[c][0] : 0;
    for (int i = 0; i < ng; i++) bucket_of[i] = (uint16_t)((int)(gy[i] / BUCKET) * BX + (int)(gx[i] / BUCKET));
}

/* Runs a loop over the gauges [e, end) of every bucket row that a circle touches. */
#define NEARBY(x, y, r2, ...) do { \
    float r_ = __builtin_sqrtf(r2); \
    int j_ = (y) < r_ ? 0 : (int)(((y) - r_) * (1.f / BUCKET)), last_ = (int)(((y) + r_) * (1.f / BUCKET)); \
    for (last_ = last_ < BY ? last_ : BY - 1; j_ <= last_; j_++) { \
        float lo_ = j_ * BUCKET - (y), hi_ = lo_ + BUCKET, d_ = lo_ > 0 ? lo_ : hi_ < 0 ? hi_ : 0, h_ = (r2) - d_ * d_; \
        if (h_ < 0) continue; \
        h_ = __builtin_sqrtf(h_); \
        int a_ = (x) < h_ ? 0 : (int)(((x) - h_) * (1.f / BUCKET)), b_ = (int)(((x) + h_) * (1.f / BUCKET)); \
        b_ = b_ < BX ? b_ : BX - 1; \
        if (a_ <= b_) { int e = start[j_ * BX + a_], end = start[j_ * BX + b_ + 1]; __VA_ARGS__ } \
    } } while (0)

static int count(float x, float y, float r2) {
    i4 n = {0};
    /* Lanes past the end belong to later buckets, outside the circle, so the test drops them. */
    NEARBY(x, y, r2, for (; e < end; e += 4) { v4 dx = *(v4u *)(X + e) - x, dy = *(v4u *)(Y + e) - y; n -= dx * dx + dy * dy <= r2; });
    return n[0] + n[1] + n[2] + n[3];
}

/* The squared radius that holds `want` gauges: a bracketed secant on the count, which grows roughly with area. */
static __attribute__((noinline)) float reach(float x, float y, float r2, int want) {
    float lo = 0, hi = 0;
    int nlo = 0, nhi = 0;
    for (int it = 0; it < 24; it++) {
        int n = count(x, y, r2);
        if (n - want <= SLACK && want - n <= SLACK) break;
        if (n < want) lo = r2, nlo = n; else hi = r2, nhi = n;
        if (hi == 0) {
            float f = n ? (want + .5f) / n : 4;
            r2 *= f > 4 ? 4 : f < 1.05f ? 1.05f : f;
        } else {
            float f = it > 8 ? .5f : (want + .5f - nlo) / (nhi - nlo);
            r2 = lo + (hi - lo) * (f < .05f ? .05f : f > .95f ? .95f : f);
            if (hi - lo < 1e-3f * hi) break;
        }
    }
    return r2;
}

/* t^(-3/4) from a bit-level guess at t^(-1/4) and one Newton step. */
static inline v4 weight(v4 t) {
    v4 y = (v4)(0x4F58A8C0 - ((i4)t >> 2)), y2 = y * y;
    y *= 1.25f - .25f * t * (y2 * y2);
    return y * y * y;
}

/* Moments at the four cells of every 2 x 2 block in a row, within radii interpolated from those searched for. */
ROUND moment_round(int j) {
    for (int i = 0; i < HX; i++) {
        int c = 2 * j * NX + 2 * i, right = 2 * i + 1 < NX, up = 2 * j + 1 < NY ? NX : 0;
        if (!(cover[c] | cover[c + right] | cover[c + up] | cover[c + up + right])) continue;
        int di = i & 1 ? 1 : -1, dj = j & 1 ? QX + 2 : -(QX + 2);
        const float *b = &radius[j / 2 + 1][i / 2 + 1];
        float r0 = *b, x = b[di] > 0 ? b[di] : r0, y = b[dj] > 0 ? b[dj] : r0, xy = b[di + dj] > 0 ? b[di + dj] : r0;
        v4 u = i & 1 ? (v4){.125f, .375f, .125f, .375f} : (v4){.375f, .125f, .375f, .125f};
        v4 v = j & 1 ? (v4){.125f, .125f, .375f, .375f} : (v4){.375f, .375f, .125f, .125f};
        v4 r = (r0 + (x - r0) * u) * (1 - v) + (y + (xy - y) * u) * v;
        v4 r2 = r * r, a0 = {0}, a1 = a0, a2 = a0, a3 = a0, a4 = a0;
        float cx = (2 * i + .5f - PAD) * CELL, cy = (2 * j + .5f - PAD) * CELL, h = .5f * CELL, far = r[0];
        v4 qx = cx + (v4){-h, h, -h, h}, qy = cy + (v4){-h, -h, h, h};
        for (int k = 1; k < 4; k++) far = r[k] > far ? r[k] : far;
        far += .7072f * CELL, far *= far;
        NEARBY(cx, cy, far, for (; e < end; e++) {
            v4 dx = X[e] - qx, dy = Y[e] - qy, d2 = dx * dx + dy * dy;
            v4 wt = (v4)((i4)weight(d2 + SOFT2) & (d2 <= r2)), wz = wt * Z[e];
            a0 += wt, a1 += wt * V[e], a2 += wz, a3 += wz * Z[e], a4 += wz * V[e];
        });
        for (int k = 0; k < 4; k++) {
            int y = 2 * j + (k >> 1), x = 2 * i + (k & 1);
            if (y < NY && x < NX && a0[k] > 0) moment[y * NX + x] = (v4){a1[k], a2[k], a3[k], a4[k]} * (cover[y * NX + x] / (255 * a0[k]));
        }
    }
}

EXPORT int fill(void) {
    static int at[BX * BY];
    int n = 0;
    memset(start, 0, sizeof start);
    for (int i = 0; i < ng; i++) if (value[i] == value[i]) start[bucket_of[i] + 1]++, n++;
    if (n < MIN_HOURS) return n;
    for (int b = 0; b < BX * BY; b++) at[b] = start[b], start[b + 1] += start[b];
    for (int i = 0; i < ng; i++) if (value[i] == value[i]) {
        int e = at[bucket_of[i]]++;
        X[e] = gx[i], Y[e] = gy[i], V[e] = value[i], Z[e] = km_up[i];
    }
    for (int e = n; e < n + 4; e++) X[e] = Y[e] = 1e9f;

    /* Search radii: start from the last window's, changed as much as next door. */
    int want = n < NEAREST ? n : NEAREST;
    float r2 = 1e4f, change = 1;
    for (int j = 0; j < QY; j++) for (int i = 0; i < QX; i++) {
        float *b = &radius[j + 1][i + 1], was = *b * *b;
        if (!needed[j][i]) continue;
        r2 = reach((4 * i + 1.5f - PAD) * CELL, (4 * j + 1.5f - PAD) * CELL, was > 0 ? was * change : r2, want);
        change = was > 0 ? r2 / was : 1, *b = __builtin_sqrtf(r2);
    }
    memset(moment, 0, sizeof moment);
    for (int j = 0; j < HY; j++) moment_round(j);
    blur(moment);
    for (int c = 0; c < NX * NY; c++) {
        v4 a = moment[c] * whole[c];
        float var = a[2] - a[1] * a[1], cov = a[3] - a[1] * a[0];
        var = var > 0 ? var : 0;
        field[c][0] = a[0], field[c][1] = cov / (var + .0625f), field[c][2] = a[1], field[c][3] = 2 * __builtin_sqrtf(var);
    }
    return n;
}

/* ------------------------------------------------------------ one gauge, hour by hour */

EXPORT struct { int16_t net, elev; int32_t lon, lat; char id[16]; } label;
static Hours hours;
static int whole_from[HOURS / 1024 + 2]; /* first wet hour at or after each multiple of 1024 */

EXPORT int load_series(int slot, int bytes) { /* a shard is in `input` */
    static Bits c;
    uint32_t off[17];
    memcpy(off, input, sizeof off);
    int n = (int)(off[0] - sizeof off) / (int)sizeof label;
    if (slot >= n) return 0;
    memcpy(&label, input + sizeof off + (__SIZE_TYPE__)slot * sizeof label, sizeof label);
    c.in = input + off[slot], c.end = input + (off[slot + 1] < (uint32_t)bytes ? off[slot + 1] : (uint32_t)bytes);
    bits_start(&c, prior), hours_code(&c, &hours, 0);
    if (hours.tip) for (int i = 0; i < hours.n; i++) hours.g[i] = (uint16_t)(hours.g[i] * 2.54f + .5f);
    for (int k = 0, i = 0; k < HOURS / 1024 + 2; whole_from[k++] = i) while (i < hours.n && hours.t[i] < (uint32_t)k * 1024) i++;
    return 1;
}
static int first_wet(int t) {
    if (t <= 0) return 0;
    if (t >= HOURS) return hours.n;
    int i = whole_from[t / 1024];
    while (i < hours.n && hours.t[i] < (uint32_t)t) i++;
    return i;
}

enum { MAXBIN = 4096 };
EXPORT float bin[MAXBIN][2]; /* gauge and radar, mm */
EXPORT int bins(int t0, int t1, int step) { /* sums over `step` hours from t0; returns how many */
    int n = (t1 - t0 + step - 1) / step;
    n = n > MAXBIN ? MAXBIN : n;
    memset(bin, 0, (__SIZE_TYPE__)n * sizeof *bin);
    for (int i = first_wet(t0); i < hours.n && hours.t[i] < (uint32_t)t1; i++) {
        int b = ((int)hours.t[i] - t0) / step;
        if (b < n) bin[b][0] += hours.g[i] * .1f, bin[b][1] += hours.r[i] * .1f;
    }
    return n;
}

EXPORT int32_t gap[MAXBIN][2];
EXPORT int gaps(int t0, int t1, int least) { /* missing runs in view, those closer than `least` hours joined, shorter ones dropped */
    int n = 0;
    for (int k = 0; k < hours.runs; k++) {
        int a = (int)hours.edge[2 * k], b = (int)hours.edge[2 * k + 1];
        if (b <= t0 || a >= t1) continue;
        a = a > t0 ? a : t0, b = b < t1 ? b : t1;
        if (n && a - gap[n - 1][1] < least) { gap[n - 1][1] = b; continue; }
        if (n && gap[n - 1][1] - gap[n - 1][0] < least) n--;
        if (n < MAXBIN) gap[n][0] = a, gap[n++][1] = b;
    }
    if (n && gap[n - 1][1] - gap[n - 1][0] < least) n--;
    return n;
}

EXPORT uint16_t pair[MAXT][2]; /* gauge and radar, 0.1 mm, for the hours the statistics use */
EXPORT float summary[4];       /* hours, MBR, CC, RMSE */
EXPORT int pairs(int t0, int t1, uint32_t w0, uint32_t w1, uint32_t w2, const int32_t *month_start) {
    uint32_t w[3] = {w0, w1, w2};
    double g = 0, r = 0, gg = 0, rr = 0, dd = 0;
    int n = 0, m = 0;
    for (int i = first_wet(t0); i < hours.n && hours.t[i] < (uint32_t)t1; i++) {
        while (hours.t[i] >= (uint32_t)month_start[m + 1]) m++;
        if (hours.g[i] < 10 || hours.r[i] < 10 || !(w[m >> 5] >> (m & 31) & 1)) continue;
        double a = hours.g[i] * .1, b = hours.r[i] * .1;
        pair[n][0] = hours.g[i], pair[n++][1] = hours.r[i];
        g += a, r += b, gg += a * a, rr += b * b, dd += (a - b) * (a - b);
    }
    double vg = n * gg - g * g, vr = n * rr - r * r;
    int enough = n >= MIN_HOURS;
    summary[0] = (float)n, summary[1] = enough ? (float)(r / g) : NONE, summary[3] = enough ? (float)__builtin_sqrt(dd / n) : NONE;
    summary[2] = enough && vg > 0 && vr > 0 ? (float)((n * (gg + rr - dd) * .5 - g * r) / __builtin_sqrt(vg * vr)) : NONE;
    return n;
}

/* ------------------------------------------------------------ on the page */

EXPORT float dot[MAXG][2], shown[NY * NX][4]; /* as drawn: each gauge's value, and 1 with an estimate or 0 without; fill */
EXPORT void adopt(int n) { ng = gauges = n; } /* the worker has filled in the rest */

/* Moves what is drawn a share k of the way to `value` and `field`; returns the largest step left. */
EXPORT float ease(float k) {
    float left = 0;
    for (int i = 0; i < ng; i++) {
        int is = value[i] == value[i];
        float *d = dot[i];
        if (is) {
            if (d[1] < .02f) d[0] = value[i];
            d[0] += (value[i] - d[0]) * k;
            float e = value[i] - d[0];
            left = e > left ? e : -e > left ? -e : left;
        }
        d[1] += ((float)is - d[1]) * k;
        float e = (float)is - d[1];
        left = e > left ? e : -e > left ? -e : left;
    }
    v4 *s = (v4 *)shown, *f = (v4 *)field;
    for (int c = 0; c < NX * NY; c++) s[c] += (f[c] - s[c]) * k;
    return left;
}

EXPORT int pick(float x, float y, float r) { /* nearest gauge within r km, or -1 */
    int best = -1;
    r *= r;
    for (int i = 0; i < ng; i++) {
        float dx = gx[i] - x, dy = gy[i] - y, d = dx * dx + dy * dy;
        if (d < r) r = d, best = i;
    }
    return best;
}

enum { MAXGLYPH = 4096 };
EXPORT float glyph[MAXGLYPH][3]; /* centre of the label's baseline-to-top box in pixels from the map centre, then code */

/* Prints values beside their gauges: that of `first` (or -1), then well-spread ones, so labels hold still while the map pans. */
EXPORT int labels(int metric, int first, float cx, float cy, float s, float w, float h, float em) {
    static float ax[512], ay[512];
    int n = 0, taken = 0;
    for (uint32_t k = 0; k <= MAXG && taken < 512; k++) {
        uint32_t b = k - 1; /* 14 bits reversed: a Hilbert curve visited coarse to fine */
        b = (b & 0x1555) << 1 | (b >> 1 & 0x1555), b = (b & 0x3333) << 2 | (b >> 2 & 0x3333), b = (b & 0x0f0f) << 4 | (b >> 4 & 0x0f0f);
        int i = k ? (int)(((b & 0xff) << 8 | b >> 8) >> 2 & (MAXG - 1)) : first;
        if (i < 0 || i >= ng || (k && (i == first || !(value[i] == value[i])))) continue;
        float x = (gx[i] - cx) * s, y = (cy - gy[i]) * s;
        if (x < -.55f * w || x > .55f * w || y < -.55f * h || y > .55f * h) continue;
        int free = 1;
        for (int j = 0; j < taken && free; j++) free = x - ax[j] > 2.6f * em || ax[j] - x > 2.6f * em || y - ay[j] > 1.9f * em || ay[j] - y > 1.9f * em;
        if (!free) continue;
        ax[taken] = x, ay[taken++] = y;
        if (!(value[i] == value[i])) continue; /* `first` without an estimate only keeps its place clear */
        double v = metric == MBR ? ex((value[i] - .5) * 2 * .9162907318741551) : metric == RMSE ? ex(value[i] * 2.302585092994046) : 0;
        if (metric == CC) { double e = ex(value[i] * 2 * 2.2975599250672945); v = (e - 1) / (e + 1); }
        int tenths = metric == RMSE, u = (int)((v < 0 ? -v : v) * (tenths ? 10 : 100) + .5), unit = tenths ? 10 : 100;
        char c[8];
        int len = 0;
        if (v < 0 && u) c[len++] = 11;
        if (u / unit > 9) c[len++] = (char)(u / unit / 10 % 10);
        c[len++] = (char)(u / unit % 10), c[len++] = 10;
        if (!tenths) c[len++] = (char)(u / 10 % 10);
        c[len++] = (char)(u % 10);
        for (int j = 0; j < len && n < MAXGLYPH; j++, n++) glyph[n][0] = x + (j - .5f * (len - 1)) * .56f * em, glyph[n][1] = y, glyph[n][2] = c[j];
    }
    return n;
}
