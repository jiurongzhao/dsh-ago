/*
 * zstd_jni.c —— Android/arm64 (bionic) 上的 zstd 流式解码库。
 *
 * 两层：
 *   1. 纯 C 核心（dsh_zstd_* 导出）：流式解压会话，供 JNI 和独立测试程序共用；
 *      独立测试程序 zstd-session-test 专门 dlopen 本 .so 后调用这层，证明
 *      .so 在真机 bionic 上能加载、且解码路径与 JNI 完全相同。
 *   2. JNI 薄包装（Java_com_dshago_ZstdNative_*）：只做 byte[] ↔ C 指针的搬运。
 *
 * JNI API（Kotlin/Java 侧，类 com.dshago.ZstdNative）：
 *   static native long create();                                  // 0 = 失败
 *   static native void destroy(long h);
 *   static native int  decompress(long h, byte[] src, int srcLen, byte[] dst);
 *        // 返回本次写入 dst 的字节数（>=0）；<0 为错误码
 *        // -1 参数/句柄错误，-2 内存不足，-3 zstd 解码错误
 *   static native int  frameDone(long h);                         // 1 = 已完整解完一帧
 *   static native int  lastReturnCode(long h);                    // 0 = 帧结束
 *   static native int  lastZstdError(long h);                     // ZSTD_ErrorCode（0=无错）
 *   static native long frameContentSize(byte[] src, int len);     // -1 未知，-2 错误
 *   static native byte[] decompressAll(byte[] src, int len);      // 一次性解压（小数据）
 *   static native String version();
 *
 * 用法（App 侧流式解压）：
 *   long h = create();
 *   try {
 *     int n = 0;
 *     while ((n = in.read(buf)) > 0) {
 *       int off = 0;
 *       while (off < n) {                         // 每次喂一块压缩数据
 *         int w = decompress(h, buf, n - off, out); // buf[off..] 简化：调一次即可（见 README）
 *         ...
 *       }
 *     }
 *   } finally { destroy(h); }
 *
 * 注意：srcLen 指 src 数组前 srcLen 字节参与解码；dst 容量为 dst.length。
 * 若 dst 在一次调用内被写满而输入未消费完，剩余输入会缓存在会话内，下次调用
 * 先解缓存再解新输入（因此调用方可以安全地用任意 256KB~4MB 的 dst 缓冲）。
 * 一帧结束后（frameDone==1）可直接继续喂下一帧（多帧拼接），无需重建句柄。
 */

#include <jni.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>

#include "zstd.h"

/* ---------------------------------------------------------------- C 核心 */

#define DSH_ERR_ARGS   (-1)
#define DSH_ERR_NOMEM  (-2)
#define DSH_ERR_ZSTD   (-3)

typedef struct DshZstdSession {
    ZSTD_DStream *ds;
    unsigned char *carry;      /* 上次调用没消费完的压缩字节 */
    size_t carry_len;
    size_t carry_cap;
    int last_ret;              /* ZSTD_decompressStream 最近返回值；0 = 帧结束 */
    int frame_done;
    int last_err;              /* 最近错误码：0 / DSH_ERR_* */
    int zstd_err;              /* 最近一次 ZSTD 错误枚举（ZSTD_getErrorCode） */
    unsigned long long in_bytes;
    unsigned long long out_bytes;
} DshZstdSession;

static int carry_reserve(DshZstdSession *z, size_t need) {
    if (need <= z->carry_cap) return 0;
    size_t cap = z->carry_cap ? z->carry_cap : 64 * 1024;
    while (cap < need) cap *= 2;
    unsigned char *p = (unsigned char *)realloc(z->carry, cap);
    if (!p) return -1;
    z->carry = p;
    z->carry_cap = cap;
    return 0;
}

void *dsh_zstd_create(void) {
    DshZstdSession *z = (DshZstdSession *)calloc(1, sizeof(*z));
    if (!z) return NULL;
    z->ds = ZSTD_createDStream();
    if (!z->ds) { free(z); return NULL; }
    if (ZSTD_isError(ZSTD_initDStream(z->ds))) {
        ZSTD_freeDStream(z->ds);
        free(z);
        return NULL;
    }
    z->last_ret = 1;
    return z;
}

void dsh_zstd_destroy(void *handle) {
    DshZstdSession *z = (DshZstdSession *)handle;
    if (!z) return;
    ZSTD_freeDStream(z->ds);
    free(z->carry);
    free(z);
}

int dsh_zstd_reset(void *handle) {
    DshZstdSession *z = (DshZstdSession *)handle;
    if (!z) return DSH_ERR_ARGS;
    size_t r = ZSTD_initDStream(z->ds);
    z->carry_len = 0;
    z->last_ret = 1;
    z->frame_done = 0;
    z->last_err = 0;
    z->zstd_err = 0;
    z->in_bytes = 0;
    z->out_bytes = 0;
    return ZSTD_isError(r) ? DSH_ERR_ZSTD : 0;
}

/* 返回 dst 中写入的字节数；<0 为错误。dstCap 必须 >0。
 *
 * 实现：把本次输入追加到会话的 carry 缓冲（carry 只保存尚未被 zstd 消费的压缩
 * 字节），然后用一个 ZSTD_inBuffer 从 carry 开头解。输出缓冲满时把 carry 中
 * 未消费的部分前移保存，下次调用继续——因此调用方可以传任意大小的 dst，
 * 且「本次传入的字节一定被完整消费或缓存」，不会丢数据。
 */
int dsh_zstd_decompress(void *handle, const void *src, size_t srcLen,
                        void *dst, size_t dstCap) {
    DshZstdSession *z = (DshZstdSession *)handle;
    if (!z || (!src && srcLen) || (!dst && dstCap)) return DSH_ERR_ARGS;
    if (dstCap == 0) return DSH_ERR_ARGS;

    /* 追加新输入到 carry 末尾（carry 内容在 realloc 后仍保持） */
    if (srcLen) {
        if (carry_reserve(z, z->carry_len + srcLen) != 0) {
            z->last_err = DSH_ERR_NOMEM;
            return DSH_ERR_NOMEM;
        }
        memcpy(z->carry + z->carry_len, src, srcLen);
        z->carry_len += srcLen;
        z->in_bytes += srcLen;
    }

    ZSTD_outBuffer ob = { dst, dstCap, 0 };
    ZSTD_inBuffer ib = { z->carry, z->carry_len, 0 };
    size_t r;
    while (ib.pos < ib.size && ob.pos < ob.size) {
        r = ZSTD_decompressStream(z->ds, &ob, &ib);
        if (ZSTD_isError(r)) {
            z->zstd_err = (int)ZSTD_getErrorCode(r);
            z->last_err = DSH_ERR_ZSTD;
            return DSH_ERR_ZSTD;
        }
        z->last_ret = (int)r;
        z->frame_done = (r == 0);
    }

    if (ib.pos < ib.size) {
        /* 输出满：保留 carry 中未消费的压缩字节，下次调用继续 */
        size_t left = ib.size - ib.pos;
        memmove(z->carry, z->carry + ib.pos, left);
        z->carry_len = left;
    } else {
        z->carry_len = 0;
    }
    z->last_err = 0;
    z->out_bytes += ob.pos;
    return (int)ob.pos;
}

int dsh_zstd_frame_done(void *handle) {
    DshZstdSession *z = (DshZstdSession *)handle;
    return z ? z->frame_done : 0;
}

int dsh_zstd_last_ret(void *handle) {
    DshZstdSession *z = (DshZstdSession *)handle;
    return z ? z->last_ret : -1;
}

int dsh_zstd_last_error(void *handle) {
    DshZstdSession *z = (DshZstdSession *)handle;
    return z ? z->last_err : DSH_ERR_ARGS;
}

/* 最近一次解码出错时的 ZSTD 错误枚举（0 = 无错；见 zstd_errors.h） */
int dsh_zstd_zstd_error(void *handle) {
    DshZstdSession *z = (DshZstdSession *)handle;
    return z ? z->zstd_err : 0;
}

const char *dsh_zstd_version(void) { return ZSTD_versionString(); }

/* ---------------------------------------------------------------- JNI 层 */

JNIEXPORT jlong JNICALL
Java_com_dshago_ZstdNative_create(JNIEnv *env, jclass cls) {
    (void)env; (void)cls;
    return (jlong)(intptr_t)dsh_zstd_create();
}

JNIEXPORT void JNICALL
Java_com_dshago_ZstdNative_destroy(JNIEnv *env, jclass cls, jlong h) {
    (void)env; (void)cls;
    dsh_zstd_destroy((void *)(intptr_t)h);
}

JNIEXPORT jint JNICALL
Java_com_dshago_ZstdNative_reset(JNIEnv *env, jclass cls, jlong h) {
    (void)env; (void)cls;
    return (jint)dsh_zstd_reset((void *)(intptr_t)h);
}

JNIEXPORT jint JNICALL
Java_com_dshago_ZstdNative_decompress(JNIEnv *env, jclass cls, jlong h,
                                      jbyteArray srcArr, jint srcLen,
                                      jbyteArray dstArr) {
    (void)cls;
    if (!h || !srcArr || !dstArr || srcLen < 0) return DSH_ERR_ARGS;
    jsize srcCap = (*env)->GetArrayLength(env, srcArr);
    jsize dstCap = (*env)->GetArrayLength(env, dstArr);
    if (srcLen > srcCap) return DSH_ERR_ARGS;
    if (dstCap <= 0) return DSH_ERR_ARGS;

    /* srcLen==0（排空场景）不碰 src 数组：部分 JNI 实现对 0 长度数组返回 NULL，
     * 会让排空路径误报 OOM。 */
    jbyte *src = NULL;
    if (srcLen > 0) {
        src = (*env)->GetByteArrayElements(env, srcArr, NULL);
        if (!src) return DSH_ERR_NOMEM;
    }
    jbyte *dst = (*env)->GetByteArrayElements(env, dstArr, NULL);
    if (!dst) {
        if (src) (*env)->ReleaseByteArrayElements(env, srcArr, src, JNI_ABORT);
        return DSH_ERR_NOMEM;
    }
    int w = dsh_zstd_decompress((void *)(intptr_t)h, src, (size_t)srcLen,
                                dst, (size_t)dstCap);
    if (src) (*env)->ReleaseByteArrayElements(env, srcArr, src, JNI_ABORT);
    (*env)->ReleaseByteArrayElements(env, dstArr, dst, 0); /* 拷回 Java 堆 */
    return (jint)w;
}

JNIEXPORT jint JNICALL
Java_com_dshago_ZstdNative_frameDone(JNIEnv *env, jclass cls, jlong h) {
    (void)env; (void)cls;
    return (jint)dsh_zstd_frame_done((void *)(intptr_t)h);
}

JNIEXPORT jint JNICALL
Java_com_dshago_ZstdNative_lastZstdError(JNIEnv *env, jclass cls, jlong h) {
    (void)env; (void)cls;
    return (jint)dsh_zstd_zstd_error((void *)(intptr_t)h);
}

JNIEXPORT jint JNICALL
Java_com_dshago_ZstdNative_lastReturnCode(JNIEnv *env, jclass cls, jlong h) {
    (void)env; (void)cls;
    return (jint)dsh_zstd_last_ret((void *)(intptr_t)h);
}

JNIEXPORT jstring JNICALL
Java_com_dshago_ZstdNative_version(JNIEnv *env, jclass cls) {
    (void)cls;
    return (*env)->NewStringUTF(env, ZSTD_versionString());
}

JNIEXPORT jlong JNICALL
Java_com_dshago_ZstdNative_frameContentSize(JNIEnv *env, jclass cls,
                                            jbyteArray srcArr, jint len) {
    (void)cls;
    if (!srcArr || len <= 0 || len > (*env)->GetArrayLength(env, srcArr))
        return (jlong)ZSTD_CONTENTSIZE_ERROR;
    jbyte *src = (*env)->GetByteArrayElements(env, srcArr, NULL);
    if (!src) return (jlong)ZSTD_CONTENTSIZE_ERROR;
    unsigned long long n = ZSTD_getFrameContentSize(src, (size_t)len);
    (*env)->ReleaseByteArrayElements(env, srcArr, src, JNI_ABORT);
    return (jlong)(long long)n;
}

JNIEXPORT jbyteArray JNICALL
Java_com_dshago_ZstdNative_decompressAll(JNIEnv *env, jclass cls,
                                         jbyteArray srcArr, jint len) {
    (void)cls;
    if (!srcArr || len <= 0 || len > (*env)->GetArrayLength(env, srcArr))
        return NULL;
    jbyte *src = (*env)->GetByteArrayElements(env, srcArr, NULL);
    if (!src) return NULL;

    unsigned long long want = ZSTD_getFrameContentSize(src, (size_t)len);
    unsigned char *out = NULL;
    size_t cap = 0;
    if (want != ZSTD_CONTENTSIZE_UNKNOWN && want != ZSTD_CONTENTSIZE_ERROR) {
        if (want > (unsigned long long)INT32_MAX) {
            (*env)->ReleaseByteArrayElements(env, srcArr, src, JNI_ABORT);
            return NULL; /* 超过 Java 单数组上限，需用流式 API */
        }
        cap = (size_t)want;
        out = (unsigned char *)malloc(cap ? cap : 1);
        if (!out) { (*env)->ReleaseByteArrayElements(env, srcArr, src, JNI_ABORT); return NULL; }
        size_t r = ZSTD_decompress(out, cap, src, (size_t)len);
        if (ZSTD_isError(r)) {
            free(out);
            (*env)->ReleaseByteArrayElements(env, srcArr, src, JNI_ABORT);
            return NULL;
        }
        cap = r;
    } else {
        /* 内容大小未知：流式解码到自增长缓冲 */
        size_t outCap = 256 * 1024, outLen = 0;
        out = (unsigned char *)malloc(outCap);
        if (!out) { (*env)->ReleaseByteArrayElements(env, srcArr, src, JNI_ABORT); return NULL; }
        ZSTD_DStream *ds = ZSTD_createDStream();
        if (!ds) { free(out); (*env)->ReleaseByteArrayElements(env, srcArr, src, JNI_ABORT); return NULL; }
        ZSTD_initDStream(ds);
        ZSTD_inBuffer ib = { src, (size_t)len, 0 };
        int ok = 1, frame_end = 0;
        while (ib.pos < ib.size) {
            if (outLen == outCap) {
                outCap *= 2;
                if (outCap > (size_t)INT32_MAX) { ok = 0; break; }
                unsigned char *p = (unsigned char *)realloc(out, outCap);
                if (!p) { ok = 0; break; }
                out = p;
            }
            ZSTD_outBuffer ob = { out + outLen, outCap - outLen, 0 };
            size_t r = ZSTD_decompressStream(ds, &ob, &ib);
            if (ZSTD_isError(r)) { ok = 0; break; }
            outLen += ob.pos;
            if (r == 0) frame_end = 1;
        }
        ZSTD_freeDStream(ds);
        if (!ok) { free(out); (*env)->ReleaseByteArrayElements(env, srcArr, src, JNI_ABORT); return NULL; }
        (void)frame_end;
        cap = outLen;
    }
    (*env)->ReleaseByteArrayElements(env, srcArr, src, JNI_ABORT);

    jbyteArray res = (*env)->NewByteArray(env, (jsize)cap);
    if (!res) { free(out); return NULL; }
    if (cap) (*env)->SetByteArrayRegion(env, res, 0, (jsize)cap, (const jbyte *)out);
    free(out);
    return res;
}
