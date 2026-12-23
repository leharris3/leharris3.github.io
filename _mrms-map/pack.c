/* Packs the prepared map and the extracted gauge data into the files the browser loads.
 *
 *   base.bin      gauges, borders, fill mask, full-record values, series priors: all the first paint needs
 *   months-a.bin  hours, gauge mean and MBR per gauge and month
 *   months-b.bin  what CC and RMSE need on top
 *   series/N.bin  every wet hour of gauges 16 N to 16 N + 15
 *
 * Usage: pack EXTRACT_DIR ASSETS_DIR */
#define PACK
#include "codec.h"
#include <assert.h>
#include <math.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

enum { SHARD = 16, THREADS = 6, MAXCTX = 64 };
static const char *from, *to;

static FILE *open_in(const char *dir, const char *name, const char *mode) {
    char path[1024];
    snprintf(path, sizeof path, "%s/%s", dir, name);
    FILE *f = fopen(path, mode);
    if (!f) perror(path), exit(1);
    return f;
}
static void get(void *p, size_t size, size_t n, FILE *f) {
    if (fread(p, size, n, f) != n) fprintf(stderr, "short read\n"), exit(1);
}

/* ------------------------------------------------------------ rANS encoder */

static struct { uint8_t ctx, s; } *syms;
static size_t nsyms, room;
static int sym(Rans *r, int ctx, int s) {
    (void)r;
    assert(s >= 0 && s < 256 && ctx < MAXCTX);
    if (nsyms == room) syms = realloc(syms, (room = room ? 2 * room : 1 << 20) * sizeof *syms);
    syms[nsyms].ctx = (uint8_t)ctx, syms[nsyms++].s = (uint8_t)s;
    return s;
}

static void flush(const char *name, int contexts) {
    static uint32_t count[MAXCTX][256], f[MAXCTX][256], start[MAXCTX][256];
    memset(count, 0, sizeof count);
    for (size_t i = 0; i < nsyms; i++) count[syms[i].ctx][syms[i].s]++;
    FILE *o = open_in(to, name, "wb");
    for (int c = 0; c < contexts; c++) {
        double all = 0;
        for (int s = 0; s < 256; s++) all += count[c][s];
        if (!all) count[c][0] = 1, all = 1;
        int sum = 0;
        for (int s = 0; s < 256; s++) {
            f[c][s] = count[c][s] ? (uint32_t)fmax(1, round(count[c][s] / all * RONE)) : 0;
            sum += (int)f[c][s];
        }
        while (sum != RONE) { /* move the count whose change costs the fewest bits */
            int step = sum < RONE ? 1 : -1, best = -1;
            double cost = 1e300;
            for (int s = 0; s < 256; s++) {
                if (!f[c][s] || (step < 0 && f[c][s] == 1)) continue;
                double d = count[c][s] * log((double)f[c][s] / (f[c][s] + step));
                if (d < cost) cost = d, best = s;
            }
            f[c][best] += (uint32_t)step, sum += step;
        }
        for (int s = 0, at = 0; s < 256; at += (int)f[c][s++]) start[c][s] = (uint32_t)at;
        for (int s = 0; s < 256; s++) {
            uint32_t v = f[c][s];
            if (v > 127) fputc((int)(128 | v >> 8), o), fputc((int)(v & 255), o);
            else fputc((int)v, o);
            if (!v) {
                int run = 0;
                while (s + 1 + run < 256 && !f[c][s + 1 + run]) run++;
                fputc(run, o), s += run;
            }
        }
    }
    if (ftell(o) & 1) fputc(0, o);
    uint16_t *w = malloc((nsyms + 2) * 2);
    size_t n = 0;
    uint32_t x = 65536;
    for (size_t i = nsyms; i--;) {
        uint32_t fr = f[syms[i].ctx][syms[i].s];
        if (x >= (uint64_t)fr << (32 - RBITS)) w[n++] = (uint16_t)x, x >>= 16;
        x = (x / fr << RBITS) + x % fr + start[syms[i].ctx][syms[i].s];
    }
    w[n++] = (uint16_t)x, w[n++] = (uint16_t)(x >> 16);
    while (n) fwrite(&w[--n], 2, 1, o);
    printf("%-13s %8.1f kB, %zu symbols\n", name, ftell(o) / 1e3, nsyms);
    fclose(o), free(w), nsyms = 0;
}

/* ------------------------------------------------------------ monthly statistics */

static int clamp(double v, int lo, int hi) { return v < lo ? lo : v > hi ? hi : (int)lround(v); }

static void quantise(const uint32_t *order) {
    FILE *f = open_in(from, "monthly.bin", "rb");
    int32_t head[2];
    get(head, 4, 2, f);
    assert(head[0] == ng && head[1] == months);
    double(*all)[6] = malloc((size_t)ng * (size_t)months * sizeof *all);
    get(all, sizeof *all, (size_t)ng * (size_t)months, f), fclose(f);
    for (int i = 0; i < ng; i++) {
        double sum[6] = {0};
        for (int m = 0; m < months; m++) {
            double *v = all[order[i] * (size_t)months + (size_t)m], n = v[0];
            for (int k = 0; k < 6; k++) sum[k] += v[k];
            q[N][m][i] = (uint8_t)n;
            assert(n < 256);
            if (!n) continue;
            double g = v[1] / n, r = v[2] / n;
            int a = q[A][m][i] = (uint8_t)clamp(log(g) / STEP_A, 0, 255);
            int b = q[R][m][i] = (uint8_t)clamp(128 + log(r / g) / STEP_R, 0, 255);
            if (n < 2) continue;
            double sg = sqrt(fmax(v[3] / n - g * g, 0)), sr = sqrt(fmax(v[4] / n - r * r, 0));
            int s = q[S][m][i] = (uint8_t)clamp(128 + log(sg / g + .05) / STEP_S, 0, 255);
            int t = q[T][m][i] = (uint8_t)clamp(128 + log(sr / r + .05) / STEP_S, 0, 255);
            /* Code the last value against the others as the browser will read them. */
            double mg = exp(a * STEP_A), mr = mg * exp((b - 128) * STEP_R);
            double cg = mg * fmax(exp((s - 128) * STEP_S) - .05, 0), cr = mr * fmax(exp((t - 128) * STEP_S) - .05, 0);
            double spread = (mr - mg) * (mr - mg) + cg * cg + cr * cr + 1e-3;
            double d = fmax(v[3] - 2 * v[5] + v[4], 0) / n, rho = sg > 0 && sr > 0 ? (v[5] / n - g * r) / (sg * sr) : 0;
            q[E][m][i] = (uint8_t)(direct(s, t, b) ? clamp(128 + rho / STEP_C, 0, 255) : clamp(200 + log(fmax(d, 1e-4) / spread) / STEP_E, 0, 255));
        }
        double n = sum[0], cov = n * sum[5] - sum[1] * sum[2], vg = n * sum[3] - sum[1] * sum[1], vr = n * sum[4] - sum[2] * sum[2];
        double c = vg > 0 && vr > 0 ? cov / sqrt(vg * vr) : 0;
        double v[3] = {.5 + .5 * log(sum[2] / sum[1]) / log(2.5), atanh(fmax(fmin(c, .99), -.99)) / atanh(.98),
                       .5 * log((sum[3] - 2 * sum[5] + sum[4]) / n) / log(10)};
        for (int k = 0; k < 3; k++) total[k][i] = (uint8_t)(n < 10 ? 0 : clamp(64 + v[k] * 128, 1, 255));
    }
    free(all);
}

/* ------------------------------------------------------------ hourly series */

static struct { int16_t net, elev; int32_t lon, lat; char id[16]; } *label;
static long *where; /* offset of each gauge in hourly.bin, in map order */
typedef struct { int id; uint32_t (*tally)[2]; size_t bytes, hours; } Worker;
static int training;

/* Whether the file already holds this, so that repacking does not touch it. */
static int same(const char *name, const uint8_t *data, size_t n, uint8_t *room) {
    char path[1024];
    snprintf(path, sizeof path, "%s/%s", to, name);
    FILE *f = fopen(path, "rb");
    if (!f) return 0;
    size_t got = fread(room, 1, n + 1, f);
    fclose(f);
    return got == n && !memcmp(room, data, n);
}

static void *series(void *arg) {
    Worker *w = arg;
    FILE *f = open_in(from, "hourly.bin", "rb");
    static _Thread_local Hours h;
    Bits *c = malloc(sizeof *c);
    uint8_t *buf = malloc(1 << 22);
    for (int s = w->id; s * SHARD < ng; s += THREADS) {
        /* Offsets of the streams, one more than there are gauges, then the labels, then the streams. */
        uint32_t off[SHARD + 1];
        int n = ng - s * SHARD < SHARD ? ng - s * SHARD : SHARD;
        uint8_t *o = buf + sizeof off + (size_t)n * sizeof *label;
        for (int i = 0; i < n; i++) {
            uint32_t head[2];
            fseek(f, where[s * SHARD + i], SEEK_SET), get(head, 4, 2, f);
            h.n = (int)head[0], h.runs = (int)head[1] / 2, h.tip = 1;
            assert(h.n <= MAXT && head[1] <= MAXT);
            get(h.t, 4, head[0], f), get(h.g, 2, head[0], f), get(h.r, 2, head[0], f), get(h.edge, 4, head[1], f);
            for (int k = 0; k < h.n && h.tip; k++) h.tip = h.g[k] == (int)(round(h.g[k] / 2.54) * 2.54 + .5);
            for (int k = 0; k < h.n && h.tip; k++) h.g[k] = (uint16_t)round(h.g[k] / 2.54);
            w->hours += head[0];
            off[i] = (uint32_t)(o - buf);
            c->in = 0, c->out = o, c->tally = training ? w->tally : 0;
            bits_start(c, prior), hours_code(c, &h, 1);
            if (training) continue;
            o = c->out;
            for (int k = 1; k <= 4; k++) { /* the fewest bytes that, followed by zeros, land in the interval */
                uint32_t x = c->hi & ~0u << (32 - 8 * k);
                if (x < c->lo) continue;
                for (int b = 0; b < k; b++) *o++ = (uint8_t)(x >> (24 - 8 * b));
                break;
            }
        }
        if (training) continue;
        for (int i = n; i <= SHARD; i++) off[i] = (uint32_t)(o - buf);
        memcpy(buf, off, sizeof off), memcpy(buf + sizeof off, label + s * SHARD, (size_t)n * sizeof *label);
        char name[32];
        snprintf(name, sizeof name, "series/%d.bin", s);
        w->bytes += (size_t)(o - buf);
        if (same(name, buf, (size_t)(o - buf), buf + (1 << 21))) continue;
        FILE *g = open_in(to, name, "wb");
        fwrite(buf, 1, (size_t)(o - buf), g), fclose(g);
    }
    fclose(f), free(c), free(buf);
    return 0;
}

static void all_series(Worker *w) {
    pthread_t t[THREADS];
    for (int i = 0; i < THREADS; i++) w[i].hours = 0, pthread_create(&t[i], 0, series, &w[i]);
    for (int i = 0; i < THREADS; i++) pthread_join(t[i], 0);
}

int main(int argc, char **argv) {
    if (argc != 3) return fprintf(stderr, "usage: pack EXTRACT_DIR ASSETS_DIR\n"), 1;
    from = argv[1], to = argv[2];

    FILE *f = open_in(from, "map.raw", "rb");
    int32_t head[4];
    get(head, 4, 4, f);
    ng = head[0], months = head[1], nlines = head[2], outer = head[3];
    assert(ng <= MAXG && months <= MAXM && nlines <= MAXL);
    uint32_t *order = malloc((size_t)ng * 4);
    get(order, 4, (size_t)ng, f), get(px, 2, (size_t)ng, f), get(py, 2, (size_t)ng, f), get(gz, 2, (size_t)ng, f);
    get(cover, 1, sizeof cover, f), get(line_end, 2, (size_t)nlines, f);
    assert(line_end[nlines - 1] <= MAXV);
    get(lx, 2, line_end[nlines - 1], f), get(ly, 2, line_end[nlines - 1], f);
    label = malloc((size_t)ng * sizeof *label), get(label, sizeof *label, (size_t)ng, f), fclose(f);
    for (int i = 0; i < ng; i++) net[i] = (uint8_t)label[i].net;

    quantise(order);
    for (int i = 0; i < ng; i++) find_near(i);
    monthly(0, 0), flush("months-a.bin", CTX_FIRST);
    monthly(0, 1), flush("months-b.bin", CTX_SECOND);

    long *at = malloc((size_t)ng * sizeof *at), o = 0;
    where = malloc((size_t)ng * sizeof *where);
    f = open_in(from, "hourly.bin", "rb");
    for (int i = 0; i < ng; i++) {
        uint32_t n[2];
        at[i] = o, fseek(f, o, SEEK_SET), get(n, 4, 2, f), o += 8 + 8 * (long)n[0] + 4 * (long)n[1];
    }
    for (int i = 0; i < ng; i++) where[i] = at[order[i]];
    fclose(f);

    char dir[1024];
    snprintf(dir, sizeof dir, "%s/series", to), mkdir(dir, 0755);
    Worker w[THREADS];
    for (int i = 0; i < THREADS; i++) w[i] = (Worker){.id = i, .tally = calloc(PROBS, sizeof *w[i].tally)};
    memset(prior, 128, sizeof prior), training = 1, all_series(w), training = 0;
    for (int k = 0; k < PROBS; k++) {
        double b[2] = {.4, .4};
        for (int i = 0; i < THREADS; i++) b[0] += w[i].tally[k][0], b[1] += w[i].tally[k][1];
        prior[k] = (uint8_t)(b[0] + b[1] < 1 ? 128 : clamp(b[1] / (b[0] + b[1]) * 256 - .5, 0, 255));
    }
    all_series(w);
    size_t bytes = 0, hours = 0;
    for (int i = 0; i < THREADS; i++) bytes += w[i].bytes, hours += w[i].hours;
    printf("series        %8.1f MB in %d files, %.1f M wet hours, %.2f bits each\n", bytes / 1e6, (ng + SHARD - 1) / SHARD, hours / 1e6, 8. * bytes / hours);

    base(0), flush("base.bin", CTX_BASE);
    return 0;
}
