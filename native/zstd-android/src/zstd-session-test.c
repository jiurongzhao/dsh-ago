/*
 * zstd-session-test.c —— 在真机 bionic 上独立验证 libzstddsh.so（不装 APK）：
 *
 *   1. dlopen("/data/local/tmp/libzstddsh.so", RTLD_NOW)
 *      → 证明 .so 的 bionic 动态链接/重定位在设备上成立；
 *   2. dlsym 全部 Java_com_dshago_ZstdNative_* 导出符号
 *      → 证明 JNI 符号名/ABI 就绪（JNI 层本身是 byte[] 搬运，需 JVM 才能调，
 *        此处在设备上验证「可加载 + 符号存在」，解码路径由同一 .so 的 C 核心验证）；
 *   3. 用 C 核心 dsh_zstd_decompress 流式解码真实 .zst（默认 1 MiB 输入块 /
 *      4 MiB 输出块），写出去压后的 tar，打印字节数与最终返回码。
 *
 * 用法： zstd-session-test <lib.so> <in.zst> <out>
 * 退出码：0 解码完成且帧完整；非 0 失败。
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <dlfcn.h>

typedef void *(*create_fn)(void);
typedef void (*destroy_fn)(void *);
typedef int (*decompress_fn)(void *, const void *, size_t, void *, size_t);
typedef int (*int_fn)(void *);
typedef const char *(*version_fn)(void);

#define IN_CHUNK  (1u << 20)
#define OUT_CHUNK (4u << 20)

int main(int argc, char **argv) {
    if (argc != 4) {
        fprintf(stderr, "usage: %s <libzstddsh.so> <in.zst> <out>\n", argv[0]);
        return 2;
    }
    void *lib = dlopen(argv[1], RTLD_NOW);
    if (!lib) { fprintf(stderr, "dlopen: %s\n", dlerror()); return 1; }

    /* JNI 符号必须存在（Java_com_dshago_ZstdNative_*） */
    static const char *jni_syms[] = {
        "Java_com_dshago_ZstdNative_create",
        "Java_com_dshago_ZstdNative_destroy",
        "Java_com_dshago_ZstdNative_decompress",
        "Java_com_dshago_ZstdNative_frameDone",
        "Java_com_dshago_ZstdNative_lastReturnCode",
        "Java_com_dshago_ZstdNative_lastZstdError",
        "Java_com_dshago_ZstdNative_version",
        "Java_com_dshago_ZstdNative_frameContentSize",
        "Java_com_dshago_ZstdNative_decompressAll",
    };
    int missing = 0;
    for (size_t i = 0; i < sizeof(jni_syms) / sizeof(jni_syms[0]); i++) {
        if (!dlsym(lib, jni_syms[i])) {
            fprintf(stderr, "MISSING JNI SYMBOL: %s\n", jni_syms[i]);
            missing++;
        }
    }
    if (missing) return 1;

    create_fn create = (create_fn)dlsym(lib, "dsh_zstd_create");
    destroy_fn destroy = (destroy_fn)dlsym(lib, "dsh_zstd_destroy");
    decompress_fn decompress = (decompress_fn)dlsym(lib, "dsh_zstd_decompress");
    int_fn frame_done = (int_fn)dlsym(lib, "dsh_zstd_frame_done");
    int_fn last_ret_fn = (int_fn)dlsym(lib, "dsh_zstd_last_ret");
    int_fn zstd_err_fn = (int_fn)dlsym(lib, "dsh_zstd_zstd_error");
    version_fn version = (version_fn)dlsym(lib, "dsh_zstd_version");
    if (!create || !destroy || !decompress || !frame_done || !last_ret_fn || !zstd_err_fn || !version) {
        fprintf(stderr, "dlopen ok, but C core symbols missing: %s\n", dlerror());
        return 1;
    }
    fprintf(stderr, "lib loaded: %s (zstd %s), JNI symbols: OK\n", argv[1], version());

    FILE *fi = fopen(argv[2], "rb");
    if (!fi) { perror(argv[2]); return 1; }
    FILE *fo = fopen(argv[3], "wb");
    if (!fo) { perror(argv[3]); return 1; }

    void *h = create();
    if (!h) { fprintf(stderr, "create failed\n"); return 1; }

    unsigned char *in = malloc(IN_CHUNK), *out = malloc(OUT_CHUNK);
    if (!in || !out) { fprintf(stderr, "oom\n"); return 1; }

    unsigned long long in_total = 0, out_total = 0;
    int rc = 0;
    for (;;) {
        size_t n = fread(in, 1, IN_CHUNK, fi);
        if (n == 0) break;
        in_total += n;
        size_t off = 0;
        while (off < n) {
            int w = decompress(h, in + off, n - off, out, OUT_CHUNK);
            if (w < 0) {
                fprintf(stderr, "decompress error w=%d zstd_error=%d last_ret=%d\n",
                        w, zstd_err_fn(h), last_ret_fn(h));
                rc = 1; goto done;
            }
            if (w > 0) {
                if (fwrite(out, 1, (size_t)w, fo) != (size_t)w) { perror("write"); rc = 1; goto done; }
                out_total += (unsigned long long)w;
            }
            off = n; /* dsh_zstd_decompress 会把未消费输入缓存进会话 */
        }
    }
    fclose(fi);
    /* 输入读完后 carry 里可能还有未消费的压缩字节：用空输入排空。 */
    for (unsigned guard = 0; guard < 1000000 && !frame_done(h); guard++) {
        int w = decompress(h, NULL, 0, out, OUT_CHUNK);
        if (w < 0) {
            fprintf(stderr, "drain error w=%d zstd_error=%d\n", w, zstd_err_fn(h));
            rc = 1; goto done;
        }
        if (w == 0) break;
        if (fwrite(out, 1, (size_t)w, fo) != (size_t)w) { perror("write"); rc = 1; goto done; }
        out_total += (unsigned long long)w;
    }
    if (fclose(fo) != 0) { perror("close"); rc = 1; goto done; }
    if (!frame_done(h)) {
        fprintf(stderr, "WARNING: stream ended before frame complete (last_ret=%d)\n",
                last_ret_fn(h));
        rc = 1;
    }
done:
    fprintf(stderr, "zstd-session-test: in=%llu out=%llu frame_done=%d last_ret=%d\n",
            in_total, out_total, frame_done(h), last_ret_fn(h));
    destroy(h);
    free(in);
    free(out);
    dlclose(lib);
    return rc;
}
