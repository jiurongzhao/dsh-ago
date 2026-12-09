package com.dshago

import java.io.IOException
import java.io.InputStream

/**
 * Android/arm64 zstd 解码库的 JNI 绑定（原生库见 `native/zstd-android/`）。
 *
 * 原生库 `libzstddsh.so`（arm64-v8a，115,392 B，zstd 1.5.7，NEEDED 仅
 * libc/libm/libdl）由 `scripts/build-zstd-android.sh` 交叉编译，随 APK 打包在
 * `lib/arm64-v8a/libzstddsh.so`；真机验证（250 MB 真实包 sha256 与容器
 * `zstd -d -c` 一致）见 `native/zstd-android/README.md` §4。
 *
 * 本类只做 **解码**（打包仍在容器用 zstd CLI，见 `scripts/pack-runtime.sh --zstd`）。
 * JNI 符号：`Java_com_dshago_ZstdNative_*`，与 `native/zstd-android/src/zstd_jni.c`
 * 一一对应；改方法签名时必须同步改 native 侧。
 *
 * 流式契约（与 README §3 一致，务必按此调用，否则会丢数据/截断）：
 *  - 每次 [decompress] 传入的 `src[0..srcLen)` 一定被完整消费或缓存进会话；
 *  - `dst` 可以用任意大小（建议 256 KB–4 MB）；写满后剩余压缩字节留在会话里；
 *  - 输入读完后必须继续用空 `src`（`srcLen=0`）排空，直到 [lastReturnCode] 为 0
 *    （= 整帧结束）；否则说明包被截断。
 *
 * 线程安全：会话句柄非线程安全，每个句柄只能单线程使用。
 */
object ZstdNative {

    /** 最近一次 `System.loadLibrary` 失败原因；null = 已加载。 */
    private val loadError: String? = try {
        System.loadLibrary("zstddsh")
        null
    } catch (t: Throwable) {
        t.message ?: t.javaClass.simpleName
    }

    /** 原生库是否可用（.so 是否已随 APK 打入且 ABI 匹配）。 */
    fun isAvailable(): Boolean = loadError == null

    /** 原生库加载失败原因（已加载时返回 null）。 */
    fun loadError(): String? = loadError

    /** 不可用时抛出带「怎么修」信息的异常，供解压路径给出明确错误。 */
    fun ensureAvailable() {
        check(isAvailable()) {
            "zstd 原生库未加载（$loadError）：APK 需包含 lib/arm64-v8a/libzstddsh.so" +
                "（由 scripts/build-zstd-android.sh 编译，jniLibs 目录见 native/zstd-android/README.md）"
        }
    }

    /** 创建解码会话，返回句柄；0 = 失败（内存不足）。用完必须 [destroy]。 */
    external fun create(): Long

    /** 释放会话。 */
    external fun destroy(handle: Long)

    /**
     * 流式解码：把 `src[0..srcLen)` 喂给会话，最多写出 `dst.size` 字节。
     *
     * @return 写入 `dst` 的字节数（>=0）；`-1` 参数错误、`-2` 内存不足、
     *         `-3` zstd 解码错误（用 [lastZstdError] 取 `ZSTD_ErrorCode`）。
     */
    external fun decompress(handle: Long, src: ByteArray, srcLen: Int, dst: ByteArray): Int

    /** 1 = 最近一次解码已完整结束一帧（多帧拼接可继续喂数据）。 */
    external fun frameDone(handle: Long): Int

    /** `ZSTD_decompressStream` 最近返回值；0 = 帧结束（读到输入 EOF 后仍非 0 ⇒ 截断）。 */
    external fun lastReturnCode(handle: Long): Int

    /** 最近一次解码错误对应的 `ZSTD_ErrorCode` 枚举（0 = 无错；20 = corruption_detected）。 */
    external fun lastZstdError(handle: Long): Int

    /** 帧头里的解压后大小；-1 = 未知，-2 = 错误。 */
    external fun frameContentSize(src: ByteArray, len: Int): Long

    /** 一次性解压（会分配全量结果，仅适合小数据；大包用 [ZstdInputStreamNative]）。 */
    external fun decompressAll(src: ByteArray, len: Int): ByteArray?

    /** 原生 zstd 版本，如 "1.5.7"。 */
    external fun version(): String
}

/**
 * `tar.zst` → 未压缩 tar 字节流的**拉式** InputStream（供 [TarGzExtractor] 的 tar
 * 解析器直接消费，不需要把 1.1 GB 解压结果放进内存）。
 *
 * 内部固定 1 MiB 压缩输入块 + 4 MiB 输出块（与真机验证时的块大小一致）；[read]
 * 按需解码，[close] 释放原生会话。调用方用 `use { }` 包住即可。
 *
 * @throws IllegalStateException 原生库不可用（.so 未打入/ABI 不符）。
 * @throws IOException zstd 解码错误或压缩流被截断。
 */
class ZstdInputStreamNative @JvmOverloads constructor(
    private val raw: InputStream,
    inChunkSize: Int = 1 shl 20,
    outChunkSize: Int = 4 shl 20,
) : InputStream() {

    private val handle: Long
    private val inBuf = ByteArray(inChunkSize)
    private val outBuf = ByteArray(outChunkSize)
    private var pos = 0
    private var limit = 0
    private var rawEof = false
    private var finished = false
    private var closed = false

    init {
        ZstdNative.ensureAvailable()
        handle = ZstdNative.create()
        if (handle == 0L) throw IOException("ZstdNative.create() 失败（内存不足）")
    }

    override fun read(): Int {
        if (!ensureBuffered()) return -1
        return outBuf[pos++].toInt() and 0xFF
    }

    override fun read(b: ByteArray, off: Int, len: Int): Int {
        if (off < 0 || len < 0 || off + len > b.size) throw IndexOutOfBoundsException()
        if (len == 0) return 0
        if (!ensureBuffered()) return -1
        val n = minOf(len, limit - pos)
        System.arraycopy(outBuf, pos, b, off, n)
        pos += n
        return n
    }

    override fun available(): Int = limit - pos

    override fun close() {
        if (closed) return
        closed = true
        runCatching { ZstdNative.destroy(handle) }
        runCatching { raw.close() }
    }

    /** 保证 [pos] < [limit]，否则继续解码/排空；返回 false 表示已到流末尾。 */
    private fun ensureBuffered(): Boolean {
        if (pos < limit) return true
        if (finished || closed) return false
        while (true) {
            if (rawEof) {
                // 输入读完：用空 src 排空会话内缓存的压缩字节
                val w = ZstdNative.decompress(handle, EMPTY, 0, outBuf)
                if (w < 0) throw zstdError("排空")
                if (w == 0) {
                    val lastRet = ZstdNative.lastReturnCode(handle)
                    if (lastRet != 0) {
                        throw IOException("zstd 流不完整（截断）：lastReturnCode=$lastRet")
                    }
                    finished = true
                    return false
                }
                pos = 0
                limit = w
                return true
            }
            val n = raw.read(inBuf)
            if (n < 0) {
                rawEof = true
                continue
            }
            if (n == 0) continue
            val w = ZstdNative.decompress(handle, inBuf, n, outBuf)
            if (w < 0) throw zstdError("解码")
            if (w > 0) {
                pos = 0
                limit = w
                return true
            }
            // w == 0：本块没有产出（都是帧头/小数据），继续读下一块
        }
    }

    private fun zstdError(phase: String): IOException = IOException(
        "zstd $phase 失败：code=${ZstdNative.lastZstdError(handle)}" +
            " lastReturnCode=${ZstdNative.lastReturnCode(handle)}",
    )

    private companion object {
        /** 排空用的空输入（JNI 侧 srcLen=0 时不访问 src 数组）。 */
        private val EMPTY = ByteArray(0)
    }
}
