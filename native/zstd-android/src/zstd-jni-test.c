/*
 * zstd-jni-test.c —— 不装 APK、无 JVM 的情况下，在真机 bionic 上直接调用
 * libzstddsh.so 的 **JNI 导出函数**（Java_com_dshago_ZstdNative_*）。
 *
 * 原理：JNI 函数只通过 JNIEnv 函数表访问 Java 数组/字符串。这里用一个极简的
 * 「假 JNIEnv」实现 6 个需要的函数（GetArrayLength/GetByteArrayElements/
 * ReleaseByteArrayElements/NewByteArray/SetByteArrayRegion/NewStringUTF），
 * 数组直接用普通内存模拟，于是可以在 C 里完整走一遍 JNI 层的 byte[] 搬运逻辑。
 * 这验证的是 App 真正会调用到的代码路径（比只 dlopen/查符号更进一步）。
 *
 * 用法：
 *   zstd-jni-test version
 *   zstd-jni-test stream <in.zst> <out>      # create/decompress/frameDone/destroy
 *   zstd-jni-test all    <in.zst> <out>      # decompressAll / frameContentSize
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <dlfcn.h>
#include <jni.h>

/* ---------------------------------------------------------- 假 Java 数组 */
typedef struct FakeArray {
    jsize len;
    jbyte *data;
} FakeArray;

static jsize f_GetArrayLength(JNIEnv *env, jarray a) {
    (void)env; return ((FakeArray *)a)->len;
}
static jbyte *f_GetByteArrayElements(JNIEnv *env, jbyteArray a, jboolean *isCopy) {
    (void)env; if (isCopy) *isCopy = JNI_FALSE; return ((FakeArray *)a)->data;
}
static void f_ReleaseByteArrayElements(JNIEnv *env, jbyteArray a, jbyte *e, jint mode) {
    (void)env; (void)a; (void)e; (void)mode; /* 数据就是同一块内存，无需拷回 */
}
static jbyteArray f_NewByteArray(JNIEnv *env, jsize len) {
    (void)env;
    FakeArray *a = calloc(1, sizeof(*a));
    if (!a) return NULL;
    a->len = len;
    a->data = calloc(1, (size_t)(len > 0 ? len : 1));
    return (jbyteArray)a;
}
static void f_SetByteArrayRegion(JNIEnv *env, jbyteArray a, jsize start, jsize len, const jbyte *buf) {
    (void)env;
    memcpy(((FakeArray *)a)->data + start, buf, (size_t)len);
}
static jstring f_NewStringUTF(JNIEnv *env, const char *s) {
    (void)env; return (jstring)strdup(s);
}
static FakeArray *fake_array_new(jsize len) {
    FakeArray *a = calloc(1, sizeof(*a));
    a->len = len;
    a->data = malloc((size_t)(len > 0 ? len : 1));
    return a;
}

/* ---------------------------------------------------------- JNI 函数指针 */
typedef jlong (*create_fn)(JNIEnv *, jclass);
typedef void (*destroy_fn)(JNIEnv *, jclass, jlong);
typedef jint (*decompress_fn)(JNIEnv *, jclass, jlong, jbyteArray, jint, jbyteArray);
typedef jint (*int_h_fn)(JNIEnv *, jclass, jlong);
typedef jlong (*content_fn)(JNIEnv *, jclass, jbyteArray, jint);
typedef jbyteArray (*all_fn)(JNIEnv *, jclass, jbyteArray, jint);
typedef jstring (*ver_fn)(JNIEnv *, jclass);

int main(int argc, char **argv) {
    if (argc < 2) {
        fprintf(stderr, "usage: %s version|stream <in.zst> <out>|all <in.zst> <out>\n", argv[0]);
        return 2;
    }
    const char *libpath = getenv("ZSTDDSH_LIB");
    if (!libpath) libpath = "/data/local/tmp/libzstddsh.so";
    void *lib = dlopen(libpath, RTLD_NOW);
    if (!lib) { fprintf(stderr, "dlopen %s: %s\n", libpath, dlerror()); return 1; }

    struct JNINativeInterface tbl;  /* NDK jni.h 的 C 结构名（标准 JDK 头是 JNINativeInterface_） */
    memset(&tbl, 0, sizeof(tbl));
    tbl.GetArrayLength = f_GetArrayLength;
    tbl.GetByteArrayElements = f_GetByteArrayElements;
    tbl.ReleaseByteArrayElements = f_ReleaseByteArrayElements;
    tbl.NewByteArray = f_NewByteArray;
    tbl.SetByteArrayRegion = f_SetByteArrayRegion;
    tbl.NewStringUTF = f_NewStringUTF;
    JNIEnv env = &tbl;

    create_fn create = (create_fn)dlsym(lib, "Java_com_dshago_ZstdNative_create");
    destroy_fn destroy = (destroy_fn)dlsym(lib, "Java_com_dshago_ZstdNative_destroy");
    decompress_fn decompress = (decompress_fn)dlsym(lib, "Java_com_dshago_ZstdNative_decompress");
    int_h_fn frame_done = (int_h_fn)dlsym(lib, "Java_com_dshago_ZstdNative_frameDone");
    int_h_fn last_ret = (int_h_fn)dlsym(lib, "Java_com_dshago_ZstdNative_lastReturnCode");
    int_h_fn last_err = (int_h_fn)dlsym(lib, "Java_com_dshago_ZstdNative_lastZstdError");
    content_fn content_size = (content_fn)dlsym(lib, "Java_com_dshago_ZstdNative_frameContentSize");
    all_fn decompress_all = (all_fn)dlsym(lib, "Java_com_dshago_ZstdNative_decompressAll");
    ver_fn version = (ver_fn)dlsym(lib, "Java_com_dshago_ZstdNative_version");
    if (!create || !destroy || !decompress || !frame_done || !last_ret || !last_err ||
        !content_size || !decompress_all || !version) {
        fprintf(stderr, "dlopen ok but JNI symbols missing: %s\n", dlerror());
        return 1;
    }

    if (strcmp(argv[1], "version") == 0) {
        jstring s = version(&env, NULL);
        printf("zstd=%s\n", (const char *)s);
        free((void *)s);
        return 0;
    }

    if (argc != 4) { fprintf(stderr, "need <in.zst> <out>\n"); return 2; }
    FILE *fi = fopen(argv[2], "rb");
    if (!fi) { perror(argv[2]); return 1; }
    FILE *fo = fopen(argv[3], "wb");
    if (!fo) { perror(argv[3]); return 1; }

    int rc = 0;
    if (strcmp(argv[1], "stream") == 0) {
        const size_t IN_CHUNK = 1u << 20, OUT_CHUNK = 4u << 20;
        FakeArray *src = fake_array_new((jsize)IN_CHUNK);
        FakeArray *dst = fake_array_new((jsize)OUT_CHUNK);
        jlong h = create(&env, NULL);
        if (!h) { fprintf(stderr, "create failed\n"); return 1; }
        unsigned long long in_total = 0, out_total = 0;
        for (;;) {
            size_t n = fread(src->data, 1, IN_CHUNK, fi);
            if (n == 0) break;
            in_total += n;
            jint w = decompress(&env, NULL, h, (jbyteArray)src, (jint)n, (jbyteArray)dst);
            if (w < 0) {
                fprintf(stderr, "JNI decompress error w=%d zstd_error=%d\n", w, last_err(&env, NULL, h));
                rc = 1; goto stream_done;
            }
            if (w > 0 && fwrite(dst->data, 1, (size_t)w, fo) != (size_t)w) {
                perror("write"); rc = 1; goto stream_done;
            }
            out_total += (unsigned long long)(w > 0 ? w : 0);
        }
        /* 输入结束：用空数组排空 carry 中残留的压缩字节 */
        for (unsigned guard = 0; guard < 1000000 && !frame_done(&env, NULL, h); guard++) {
            jint w = decompress(&env, NULL, h, (jbyteArray)src, 0, (jbyteArray)dst);
            if (w < 0) {
                fprintf(stderr, "JNI drain error w=%d zstd_error=%d\n", w, last_err(&env, NULL, h));
                rc = 1; break;
            }
            if (w == 0) break;
            if (fwrite(dst->data, 1, (size_t)w, fo) != (size_t)w) { perror("write"); rc = 1; break; }
            out_total += (unsigned long long)w;
        }
        if (!frame_done(&env, NULL, h)) {
            fprintf(stderr, "JNI stream incomplete last_ret=%d\n", last_ret(&env, NULL, h));
            rc = 1;
        }
        fprintf(stderr, "jni-stream: in=%llu out=%llu frame_done=%d last_ret=%d\n",
                in_total, out_total, frame_done(&env, NULL, h), last_ret(&env, NULL, h));
    stream_done:
        destroy(&env, NULL, h);
        free(src->data); free(src); free(dst->data); free(dst);
    } else if (strcmp(argv[1], "all") == 0) {
        fseek(fi, 0, SEEK_END);
        long fsz = ftell(fi);
        fseek(fi, 0, SEEK_SET);
        FakeArray *src = fake_array_new((jsize)fsz);
        if (fread(src->data, 1, (size_t)fsz, fi) != (size_t)fsz) { perror("read"); return 1; }
        jlong cs = content_size(&env, NULL, (jbyteArray)src, (jint)fsz);
        fprintf(stderr, "jni-all: compressed=%ld frameContentSize=%ld\n", fsz, (long)cs);
        if (cs < 0) { fprintf(stderr, "frameContentSize error\n"); rc = 1; }
        FakeArray *res = (FakeArray *)decompress_all(&env, NULL, (jbyteArray)src, (jint)fsz);
        if (!res) {
            fprintf(stderr, "decompressAll returned null\n"); rc = 1;
        } else {
            if (fwrite(res->data, 1, (size_t)res->len, fo) != (size_t)res->len) { perror("write"); rc = 1; }
            fprintf(stderr, "jni-all: decompressed=%d\n", res->len);
            free(res->data); free(res);
        }
        free(src->data); free(src);
    } else {
        fprintf(stderr, "unknown mode %s\n", argv[1]);
        rc = 2;
    }
    fclose(fi);
    fclose(fo);
    dlclose(lib);
    return rc;
}
