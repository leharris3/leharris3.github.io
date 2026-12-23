/* Entropy coding shared by pack.c, which encodes, and engine.c, which decodes in the browser.
 * Every routine that walks the data is the same code in both directions, so the two cannot drift apart.
 * Predictions use integers only: a native encoder and a WebAssembly decoder must agree to the bit. */
#ifndef CODEC_H
#define CODEC_H
#include <stdint.h>
void *memset(void *, int, __SIZE_TYPE__);
void *memcpy(void *, const void *, __SIZE_TYPE__);

#define MAP_KM 4710.0f                                      /* positions are 1/65535 of this, from the map's lower-left corner */
enum { MAXG = 16384, MAXM = 72, HOURS = 50279 };            /* gauges, months, hours from 2021-01-01 00:00 to 2026-09-26 23:00 UTC */
/* Browsers run a WebAssembly function in its quickly compiled form until the next call after it proves hot, so long loops
 * hand each round to a function of its own. */
#define ROUND static __attribute__((noinline)) void

enum { CELL = 20, PAD = 2, NX = 4706 / CELL + 2 * PAD + 2, NY = 2961 / CELL + 2 * PAD + 2 }; /* fill grid, km */
enum { MAXV = 8192, MAXL = 512 };                           /* border vertices, border lines */

/* ------------------------------------------------------------ bytes with static tables (rANS), for the map */

enum { RBITS = 12, RONE = 1 << RBITS };
typedef struct Rans {
    uint32_t x;
    const uint16_t *in;
    uint32_t (*tab)[RONE]; /* freq - 1 : 12, slot - start : 12, symbol : 8 */
} Rans;

#ifdef PACK
static int sym(Rans *r, int ctx, int s); /* records the symbol and returns it */
#else
static inline int sym(Rans *r, int ctx, int s) {
    (void)s;
    uint32_t e = r->tab[ctx][r->x & (RONE - 1)];
    r->x = ((e >> 20) + 1) * (r->x >> RBITS) + (e >> 8 & 4095);
    if (r->x < 65536) r->x = r->x << 16 | *r->in++;
    return e & 255;
}
#endif

/* A signed 16-bit difference as two bytes; the low one is conditioned on whether the high one is zero. Three contexts. */
static inline int diff16(Rans *r, int ctx, int d) {
    d = (int16_t)d;
    int z = (d << 1 ^ d >> 31) & 0xffff, hi = sym(r, ctx, z >> 8), lo = sym(r, ctx + 1 + (hi != 0), z & 255);
    return z = hi << 8 | lo, (z >> 1) ^ -(z & 1);
}

/* ------------------------------------------------------------ adaptive binary coding, for one gauge's hours */

enum { SLOTS = 80, GAP = 0, WET = 32, MISS = 54, TIP = 62, KIND = (TIP + 88) * SLOTS, PROBS = KIND + 16 };
typedef struct {
    uint32_t lo, hi, x;
    const uint8_t *in, *end;
    uint8_t *out;          /* set when encoding */
    uint32_t (*tally)[2];  /* set when counting, to train the priors */
    uint16_t p[PROBS][2];  /* probability of a 1: a fast and a slow estimate */
} Bits;

static void bits_start(Bits *c, const uint8_t *prior) {
    for (int i = 0; i < PROBS; i++) c->p[i][0] = c->p[i][1] = (uint16_t)(prior[i] * 256 + 128);
    c->lo = 0, c->hi = ~0u, c->x = 0;
    for (int i = 0; c->in && i < 4; i++) c->x = c->x << 8 | (c->in < c->end ? *c->in++ : 0);
}

static inline int bit(Bits *c, int ctx, int b) {
#ifdef PACK
    if (c->tally) return c->tally[ctx][b]++, b;
#endif
    uint16_t *p = c->p[ctx];
    uint32_t pr = (uint32_t)(p[0] + p[1]) >> 5, mid = c->lo + (uint32_t)((uint64_t)(c->hi - c->lo) * (pr ? pr : 1) >> 12);
    if (!c->out) b = c->x <= mid;
    if (b) c->hi = mid, p[0] += (65535 - p[0]) >> 5, p[1] += (65535 - p[1]) >> 7;
    else c->lo = mid + 1, p[0] -= p[0] >> 5, p[1] -= p[1] >> 7;
    while (!((c->lo ^ c->hi) >> 24)) {
        if (c->out) *c->out++ = (uint8_t)(c->hi >> 24);
        else c->x = c->x << 8 | (c->in < c->end ? *c->in++ : 0);
        c->lo <<= 8, c->hi = c->hi << 8 | 255;
    }
    return b;
}

static inline int width(int v) { return v ? 32 - __builtin_clz((unsigned)v) : 0; }

/* v in 0..65534: the bit length of v + 1 in unary, then the bits below its leading one, the first few modelled. */
static int num(Bits *c, int ctx, int v) {
    int base = ctx * SLOTS, n = 0, want = width(v + 1) - 1, x = 1;
    while (n < 15 && bit(c, base + n, want > n)) n++;
    for (int k = n - 1; k >= 0; k--) {
        int b = (v + 1) >> k & 1, done = n - 1 - k;
        if (n <= 4) b = bit(c, base + 16 + (1 << n) - n - 2 + x, b); /* a tree per length: 1 + 3 + 7 + 15 contexts */
        else if (done < 2) b = bit(c, base + 48 + ((n < 12 ? n : 12) - 5) * 4 + (done ? 2 + (x & 1) : 0), b);
        else b = bit(c, KIND + 15, b);
        x = x << 1 | b;
    }
    return x - 1;
}

/* One gauge: hours t[] with g or r non-zero (0.1 mm, or g in tips of 0.01 inch) and missing runs [edge[2i], edge[2i+1]). */
enum { MAXT = 51000 };
typedef struct { int tip, n, runs; uint32_t t[MAXT], edge[MAXT + 2]; uint16_t g[MAXT], r[MAXT]; } Hours;

static void hours_code(Bits *c, Hours *h, int enc) {
    int at = 0, i = 0, k = 0, last = 0, gap = 1, pg = 0, pr = 0, pl = 0;
    h->tip = bit(c, KIND + 14, h->tip);
    for (;;) {
        int wet = enc && i < h->n ? (int)h->t[i] : HOURS, dry = enc && k < h->runs ? (int)h->edge[2 * k] : HOURS;
        int next = wet < dry ? wet : dry, m = width(last ? pl : pr);
        gap = num(c, GAP + (last ? 16 : 0) + (gap ? 8 : 0) + (m < 7 ? m : 7), next - at);
        at += gap;
        if (at >= HOURS) break;
        int near = !gap && !last; /* the hour before was wet too */
        if (bit(c, KIND + 2 * last + !gap, dry == at)) {
            pl = num(c, MISS + (width(pl) < 7 ? width(pl) : 7), enc ? (int)h->edge[2 * k + 1] - at - 1 : 0);
            h->edge[2 * k] = (uint32_t)at, h->edge[2 * k + 1] = (uint32_t)(at += pl + 1), k++;
            last = 1;
        } else {
            int w = width(pr), v = width(pg), z;
            pr = num(c, WET + (near ? 2 + 2 * (w < 9 ? w : 9) : 0) + (near && pg), enc ? h->r[i] : 0);
            z = !pr, w = width(pr); /* a wet hour with no radar rain has gauge rain */
            pg = z + num(c, TIP + 44 * h->tip + 4 * (w < 10 ? w : 10) + (near ? v < 3 ? v : 3 : 0), enc ? h->g[i] - z : 0);
            h->t[i] = (uint32_t)at++, h->g[i] = (uint16_t)pg, h->r[i] = (uint16_t)pr, i++;
            last = 0;
        }
    }
    h->n = i, h->runs = k;
}

/* ------------------------------------------------------------ first paint: gauges, borders, full-record values */

static int ng, months, nlines;
static uint16_t px[MAXG], py[MAXG];                  /* gauges, in Hilbert order */
static int16_t gz[MAXG];                             /* terrain height, m */
static uint8_t net[MAXG];                            /* 0 GHCNh, 1 ASOS, 2 HADS */
static uint8_t total[3][MAXG];                       /* full-record MBR, CC, RMSE on the colour scale, 1..255; 0: no estimate */
static uint8_t cover[NY * NX];                       /* share of the fill cell that is on or just off land */
static uint16_t line_end[MAXL], lx[MAXV], ly[MAXV];  /* borders; the first `outer` lines are closed rings round the land */
static int outer;
static uint8_t prior[PROBS];

static uint16_t near3[MAXG][3]; /* the three nearest gauges earlier in the order */
ROUND find_near(int i) {
    uint32_t best[3] = {~0u, ~0u, ~0u};
    uint16_t id[3] = {0, 0, 0};
    for (int j = i > 192 ? i - 192 : 0; j < i; j++) {
        int dx = (px[i] >> 2) - (px[j] >> 2), dy = (py[i] >> 2) - (py[j] >> 2);
        uint32_t d = (uint32_t)(dx * dx + dy * dy);
        if (d >= best[2]) continue;
        int k = d < best[0] ? 0 : d < best[1] ? 1 : 2;
        for (int s = 2; s > k; s--) best[s] = best[s - 1], id[s] = id[s - 1];
        best[k] = d, id[k] = (uint16_t)j;
    }
    for (int k = 0; k < 3; k++) near3[i][k] = best[k] == ~0u ? id[0] : id[k];
}

enum { CTX_BASE = 37 };
static void base(Rans *c) {
    ng = diff16(c, 0, ng), months = sym(c, 0, months), outer = sym(c, 0, outer), nlines = diff16(c, 0, nlines);
    for (int i = 0, x = 0, y = 0; i < ng; i++) {
        px[i] = (uint16_t)(x += diff16(c, 3, px[i] - x)), x = px[i];
        py[i] = (uint16_t)(y += diff16(c, 6, py[i] - y)), y = py[i];
    }
    for (int i = 0; i < ng; i++) {
        find_near(i);
        int p = i ? gz[near3[i][0]] : 0;
        gz[i] = (int16_t)(p + diff16(c, 9, gz[i] - p));
        net[i] = (uint8_t)sym(c, 34 + (i ? net[near3[i][0]] : 0), net[i]);
        for (int m = 0; m < 3; m++) total[m][i] = (uint8_t)sym(c, 12 + m, total[m][i]);
    }
    for (int j = 0; j < NY; j++) for (int i = 0; i < NX; i++) {
        int a = i ? cover[j * NX + i - 1] : 0, b = j ? cover[(j - 1) * NX + i] : 0;
        #define THIRD(v) ((v) == 0 ? 0 : (v) == 255 ? 2 : 1)
        cover[j * NX + i] = (uint8_t)sym(c, 15 + 3 * THIRD(a) + THIRD(b), cover[j * NX + i]);
    }
    for (int l = 0, i = 0; l < nlines; l++) {
        line_end[l] = (uint16_t)(i + diff16(c, 24, line_end[l] - i));
        for (int s = i; i < line_end[l]; i++) {
            int x = i ? lx[i - 1] : 0, y = i ? ly[i - 1] : 0, k = i == s ? 0 : 3;
            lx[i] = (uint16_t)(x + diff16(c, 27 + k, lx[i] - x)), ly[i] = (uint16_t)(y + diff16(c, 27 + k, ly[i] - y));
        }
    }
    for (int i = 0; i < PROBS; i++) prior[i] = (uint8_t)sym(c, 33, prior[i]);
}

/* ------------------------------------------------------------ monthly statistics */

/* Over hours with G and R* >= 1 mm, one byte each:
 *   N  hours             A  ln mean G           R  ln(sum R* / sum G)
 *   S  ln(cv G + .05)    T  ln(cv R* + .05)     E  mean squared error, or correlation where `direct` */
enum { N, A, R, S, T, E, STATS };
#define STEP_A .04f
#define STEP_R .025f
#define STEP_S .03f
#define STEP_E .05f
#define STEP_C .03f
static uint8_t q[STATS][MAXM][MAXG];

/* Where the spreads of G and R* differ, squared error says little about correlation: store that instead. */
static inline int direct(int s, int t, int r) {
    int d = 6 * (t - s) + 5 * (r - 128), m = r - 128; /* ln(sd R* / sd G) in units of .005 */
    return d > 90 || d < -90 || m > 28 || m < -28;
}

static inline int fine(int n) { /* 0..16 */
    static const uint8_t top[] = {0, 1, 2, 3, 4, 5, 6, 8, 10, 13, 17, 22, 28, 36, 46, 60};
    int b = 0;
    while (b < 16 && n > top[b]) b++;
    return b;
}
static inline int coarse(int n) { return n < 3 ? n - 1 : n < 5 ? 2 : n < 9 ? 3 : n < 17 ? 4 : n < 33 ? 5 : 6; } /* 0..6 */

/* From the same month at the nearest gauges and from the gauge's own earlier months. */
static inline int predict(const uint8_t *v, const uint8_t *n, int need, int i, uint32_t own, uint32_t seen, int share, int none) {
    const uint16_t *k = near3[i];
    uint32_t w = 0, s = 0;
    for (int j = 0; j < 3; j++)
        if (k[j] < i && n[k[j]] >= need) w += 1 + !j, s += (uint32_t)v[k[j]] << !j;
    if (!w) return seen ? (int)((own + seen / 2) / seen) : none;
    if (!seen) return (int)((s + w / 2) / w);
    uint32_t d = 4 * w * seen;
    return (int)(((uint32_t)(4 - share) * s * seen + (uint32_t)share * own * w + d / 2) / d);
}

/* First (N, A, R) or second (S, T, E) half. Contexts: N 0..33, then 7 each for A, R or S, T, then E 14. */
enum { CTX_FIRST = 34 + 14, CTX_SECOND = 14 + 14 };
static uint32_t own[2][MAXG], seen[MAXG];
ROUND monthly_round(Rans *c, int half, int m) {
    uint8_t *n = q[N][m];
    for (int i = 0; i < ng; i++) {
        if (!half) {
            const uint16_t *k = near3[i];
            int avg = i ? (2 * n[k[0]] + n[k[1]] + n[k[2]] + 2) / 4 : 8;
            n[i] = (uint8_t)sym(c, 2 * fine(avg) + (m && !q[N][m - 1][i]), n[i]);
        }
        if (n[i] < 1 + half) continue;
        int b = coarse(n[i]);
        for (int j = 0; j < 2; j++) {
            static const uint8_t none[4] = {27, 128, 90, 90};
            uint8_t *v = q[(half ? S : A) + j][m];
            int p = predict(v, n, 1 + half, i, own[j][i], seen[i], !half && j ? 2 : 1, none[2 * half + j]);
            v[i] = (uint8_t)(p + sym(c, (half ? 0 : 34) + 7 * j + b, (v[i] - p) & 255));
            own[j][i] += v[i];
        }
        seen[i]++;
        if (half) q[E][m][i] = (uint8_t)sym(c, 14 + 7 * direct(q[S][m][i], q[T][m][i], q[R][m][i]) + b, q[E][m][i]);
    }
}
static void monthly(Rans *c, int half) {
    memset(own, 0, sizeof own), memset(seen, 0, sizeof seen);
    for (int m = 0; m < months; m++) monthly_round(c, half, m);
}
#endif
