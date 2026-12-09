/* zstd-dec: minimal streaming decoder, reads .zst file, writes decoded tar. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "zstd.h"

#define IN_CHUNK  (1u << 20)
#define OUT_CHUNK (4u << 20)

int main(int argc, char **argv) {
    if (argc != 3) {
        fprintf(stderr, "usage: %s <in.zst> <out>\n", argv[0]);
        return 2;
    }
    FILE *fi = fopen(argv[1], "rb");
    if (!fi) { perror(argv[1]); return 1; }
    FILE *fo = fopen(argv[2], "wb");
    if (!fo) { perror(argv[2]); return 1; }


    ZSTD_DStream *ds = ZSTD_createDStream();
    if (!ds) { fprintf(stderr, "ZSTD_createDStream failed\n"); return 1; }
    size_t r = ZSTD_initDStream(ds);
    if (ZSTD_isError(r)) { fprintf(stderr, "init: %s\n", ZSTD_getErrorName(r)); return 1; }

    unsigned char *in = malloc(IN_CHUNK), *out = malloc(OUT_CHUNK);
    if (!in || !out) { fprintf(stderr, "oom\n"); return 1; }

    unsigned long long in_total = 0, out_total = 0;
    size_t last_ret = 1;
    for (;;) {
        size_t n = fread(in, 1, IN_CHUNK, fi);
        if (n == 0) break;
        in_total += n;
        ZSTD_inBuffer ib = { in, n, 0 };
        while (ib.pos < ib.size) {
            ZSTD_outBuffer ob = { out, OUT_CHUNK, 0 };
            last_ret = ZSTD_decompressStream(ds, &ob, &ib);
            if (ZSTD_isError(last_ret)) {
                fprintf(stderr, "decompress: %s (in_off=%llu)\n",
                        ZSTD_getErrorName(last_ret), (unsigned long long)(in_total - ib.size + ib.pos));
                fclose(fi); fclose(fo); return 1;
            }
            if (ob.pos) {
                if (fwrite(out, 1, ob.pos, fo) != ob.pos) { perror("write"); return 1; }
                out_total += ob.pos;
            }
            if (ob.pos == 0 && ib.pos < ib.size && last_ret == 0) break; /* trailing data */
        }
    }
    fclose(fi);
    if (fclose(fo) != 0) { perror("close"); return 1; }
    fprintf(stderr, "zstd-dec: in=%llu out=%llu last_ret=%zu\n",
            in_total, out_total, last_ret);
    ZSTD_freeDStream(ds);
    free(in); free(out);
    return 0;
}
