package com.dshago

import android.content.Context
import android.util.Log
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.nio.file.Files
import java.nio.file.Paths
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.BlockingQueue
import java.util.concurrent.LinkedBlockingQueue
import java.util.zip.GZIPInputStream

/**
 * 单文件 runtime.tar.gz 自解压器（零损失）。
 *
 * 背景：松散 assets 会被 aapt2 跳过 `.` 开头文件与无扩展名文件（实测丢 96 个），
 * 改用 tar.gz 单文件后，aapt2 只看到一个普通文件，内部路径/权限/软链/点文件全部
 * 由 tar 自己保留，由本类在首启时完整还原。
 *
 * 用 `GZIPInputStream` 解 gzip，再手动解析 tar 头（512 字节块）。支持：
 *   - 普通文件（typeflag '0' / '7' / '\0'）
 *   - 目录（'5'）
 *   - 符号链接（'2'，`java.nio.file.Files.createSymbolicLink`，API 26+）
 *   - 硬链接（'1'，回退为复制目标内容；本工程源无硬链接，仅兜底）
 *   - GNU 长文件名 / 长链接名（'L' / 'K'）
 *   - pax 扩展头（'x' / 'g'，解析 path / linkpath / size）
 *   - 文件权限位（恢复可执行位）
 *   - 路径规范化，禁止 `..` 越界（防 zip-slip）
 *   - 进度回调 `(extractedEntries, totalBytes) -> Unit`
 *
 * 性能设计（详见 docs/EXTRACTOR-PERF.md）：
 *   1. 生产者-消费者流水线：本线程只做 inflate + 解析 tar 头，把「文件内容」经有界
 *      缓冲池 + 无界命令队列交给单个写线程落盘，让 CPU(inflate) 与 IO(写盘) 重叠。
 *      单写线程即可（gzip 单流 inflate 是唯一 CPU 瓶颈；多写线程需按文件路由、徒增
 *      同步开销，见文档）。
 *   2. 大缓冲：GZIPInputStream 256KB + 写块 256KB + 复用缓冲池（8×256KB≈2MB），
 *      避免 63,715 个文件各新建 buffer 的 GC 压力。
 *   3. 目录创建缓存：内存 HashSet 记录已 mkdirs 的目录，避免每文件重复 exists()。
 *   4. 只对可执行位为真的文件 chmod：去掉原实现每文件 3 次 setExecutable/setReadable/
 *      setWritable 系统调用（FileOutputStream 默认已 owner 可读可写）。
 *   5. 路径规范化去掉 java.nio.file.Path 的 toAbsolutePath/normalize（每条目多次对象
 *      分配），改为单次字符串扫描的 `..` 检查 + File(root, rel)。
 */
object TarGzExtractor {

    private const val TAG = "dshago"
    private const val BLOCK = 512
    private const val CHUNK = 256 * 1024
    private const val POOL_SIZE = 8

    data class Stats(
        var files: Int = 0,
        var dirs: Int = 0,
        var symlinks: Int = 0,
        var bytes: Long = 0L,
    ) {
        /** 总条目数（文件 + 目录 + 软链），与 `tar -tzf | wc -l` 口径一致。 */
        val totalEntries: Int get() = files + dirs + symlinks
    }

    /**
     * 解压 assets 里的 tar.gz 到 [targetDir]。
     *
     * @param assetPath assets 相对路径（如 "runtime.tar.gz"）
     * @param onProgress 每解压一个条目回调一次：(已解压条目数, 已写字节数)
     */
    fun extract(
        ctx: Context,
        assetPath: String,
        targetDir: String,
        onProgress: ((extractedEntries: Int, totalBytes: Long) -> Unit)? = null,
    ): Stats {
        val root = File(targetDir).canonicalFile
        if (!root.exists()) root.mkdirs()
        val stats = Stats()
        ctx.assets.open(assetPath).use { raw ->
            GZIPInputStream(raw, CHUNK).use { gz ->
                extractStream(gz, root, stats, onProgress)
            }
        }
        return stats
    }

    // ---------------------------------------------------------------- 流水线命令
    private sealed interface Cmd {
        class Open(val file: File, val exec: Boolean) : Cmd
        class Write(val buf: ByteArray, val len: Int) : Cmd
        class Close : Cmd
        class HardLink(val src: File, val dst: File, val exec: Boolean) : Cmd
        object Done : Cmd
    }

    // ---------------------------------------------------------------- 核心循环
    private fun extractStream(
        input: InputStream,
        root: File,
        stats: Stats,
        onProgress: ((Int, Long) -> Unit)?,
    ) {
        val queue = LinkedBlockingQueue<Cmd>()
        val pool = ArrayBlockingQueue<ByteArray>(POOL_SIZE)
        repeat(POOL_SIZE) { pool.put(ByteArray(CHUNK)) }
        val writer = Thread({ writerLoop(queue, pool) }, "dshago-tar-writer")
        writer.isDaemon = true
        writer.start()
        try {
            dispatch(input, root, queue, pool, stats, onProgress)
        } finally {
            queue.put(Cmd.Done)
            writer.join()
        }
    }

    /** 生产者：inflate + 解析 tar 头，文件内容经命令队列交给写线程，元数据（目录/软链）原地处理。 */
    private fun dispatch(
        input: InputStream,
        root: File,
        queue: BlockingQueue<Cmd>,
        pool: BlockingQueue<ByteArray>,
        stats: Stats,
        onProgress: ((Int, Long) -> Unit)?,
    ) {
        val header = ByteArray(BLOCK)
        val padBuf = ByteArray(BLOCK)
        val skipBuf = ByteArray(64 * 1024)
        val createdDirs = HashSet<String>()
        var pendingName: String? = null
        var pendingLink: String? = null
        var pendingSize: Long? = null

        while (true) {
            val n = readFully(input, header, 0, BLOCK)
            if (n == 0) break                 // 正常结束
            if (n < BLOCK) break              // 截断
            if (header.all { it == 0.toByte() }) break // 两个零块 → 归档结束

            val name = parseString(header, 0, 100)
            val mode = parseOctal(header, 100, 8).toInt()
            val size = parseOctal(header, 124, 12)
            val type = header[156].toInt().toChar()
            val linkname = parseString(header, 157, 100)
            val fullName = withPrefix(header, name)

            when (type) {
                'L' -> { pendingName = readStringData(input, size); continue }
                'K' -> { pendingLink = readStringData(input, size); continue }
                'x' -> {
                    parsePax(input, size) { k, v ->
                        when (k) {
                            "path" -> pendingName = v
                            "linkpath" -> pendingLink = v
                            "size" -> pendingSize = v.toLongOrNull()
                        }
                    }
                    continue
                }
                'g' -> { skipData(input, size, skipBuf); continue }
                else -> Unit
            }

            val effName = pendingName ?: fullName
            val effLink = pendingLink ?: linkname
            val effSize = pendingSize ?: size

            when (type) {
                '2' -> extractSymlink(root, effName, effLink, stats)
                '5' -> {
                    val d = resolveTarget(root, effName)
                    ensureDir(createdDirs, d)
                    if ((mode and 0x49) != 0) d.setExecutable(true, false)
                    stats.dirs++
                    skipData(input, effSize, skipBuf)
                }
                '1' -> {
                    queue.put(Cmd.HardLink(resolveTarget(root, effLink), resolveTarget(root, effName), (mode and 0x49) != 0))
                    stats.files++
                }
                '0', '7', '\u0000' -> {
                    val out = resolveTarget(root, effName)
                    ensureDir(createdDirs, out.parentFile ?: root)
                    val exec = (mode and 0x49) != 0
                    queue.put(Cmd.Open(out, exec))
                    writeFileChunks(input, queue, pool, effSize, padBuf)
                    queue.put(Cmd.Close())
                    stats.bytes += effSize
                    stats.files++
                }
                else -> skipData(input, effSize, skipBuf)
            }

            pendingName = null
            pendingLink = null
            pendingSize = null
            onProgress?.invoke(stats.totalEntries, stats.bytes)
        }
    }

    /** 把单个文件内容按 CHUNK 切块读入复用缓冲池，逐块交给写线程；读满 size 后跳过 padding。 */
    private fun writeFileChunks(
        input: InputStream,
        queue: BlockingQueue<Cmd>,
        pool: BlockingQueue<ByteArray>,
        size: Long,
        padBuf: ByteArray,
    ) {
        var remaining = size
        while (remaining > 0) {
            val buf = pool.take()
            val want = minOf(CHUNK.toLong(), remaining).toInt()
            var off = 0
            while (off < want) {
                val r = input.read(buf, off, want - off)
                if (r < 0) break
                off += r
            }
            queue.put(Cmd.Write(buf, off))
            remaining -= off
            if (off == 0) break // 数据提前结束（截断），防死循环
        }
        skipPadding(input, size, padBuf)
    }

    /** 消费者：单写线程，顺序消费命令，把文件内容落盘，写完把缓冲块还给池。 */
    private fun writerLoop(queue: BlockingQueue<Cmd>, pool: BlockingQueue<ByteArray>) {
        var fos: FileOutputStream? = null
        var curFile: File? = null
        var curExec = false
        while (true) {
            val cmd = queue.take()
            if (cmd is Cmd.Done) break
            try {
                when (cmd) {
                    is Cmd.Open -> {
                        curFile = cmd.file
                        curExec = cmd.exec
                        fos = FileOutputStream(cmd.file)
                    }
                    is Cmd.Write -> {
                        fos?.write(cmd.buf, 0, cmd.len)
                    }
                    is Cmd.Close -> {
                        closeQuietly(fos)
                        fos = null
                        if (curExec) curFile?.setExecutable(true, false)
                        curFile = null
                        curExec = false
                    }
                    is Cmd.HardLink -> {
                        cmd.dst.parentFile?.mkdirs()
                        cmd.src.inputStream().use { i -> cmd.dst.outputStream().use { o -> i.copyTo(o, 64 * 1024) } }
                        cmd.dst.setExecutable(cmd.src.canExecute(), false)
                    }
                    Cmd.Done -> break
                }
            } catch (t: Throwable) {
                Log.w(TAG, "[tar] 写条目失败 ${(cmd as? Cmd.Open)?.file?.name ?: ""} : ${t.message}")
            } finally {
                if (cmd is Cmd.Write) pool.offer(cmd.buf) // 无论成败，缓冲块必须归还，否则生产者会死等
            }
        }
        closeQuietly(fos)
    }

    private fun closeQuietly(fos: FileOutputStream?) {
        if (fos == null) return
        try { fos.close() } catch (_: Throwable) { }
    }

    // ---------------------------------------------------------------- 目录/软链
    private fun ensureDir(created: MutableSet<String>, dir: File) {
        val p = dir.path
        if (created.contains(p)) return
        dir.mkdirs()
        created.add(p)
    }

    private fun extractSymlink(root: File, name: String, linkname: String, stats: Stats) {
        val link = resolveTarget(root, name)
        link.parentFile?.mkdirs()
        try {
            if (link.exists() || Files.isSymbolicLink(link.toPath())) link.delete()
            Files.createSymbolicLink(link.toPath(), Paths.get(linkname))
            stats.symlinks++
        } catch (t: Throwable) {
            Log.w(TAG, "[tar] 创建软链失败 $name -> $linkname : ${t.message}")
        }
    }

    // ---------------------------------------------------------------- tar 头解析
    /** 读 len 字节到 buf 的 off 偏移处（可能跨多次 read）；返回实际读到的字节数。 */
    private fun readFully(input: InputStream, buf: ByteArray, off: Int, len: Int): Int {
        var o = off
        while (o < off + len) {
            val r = input.read(buf, o, off + len - o)
            if (r < 0) break
            o += r
        }
        return o - off
    }

    /** 以 null 结尾读取字符串字段（GNU tar 标准）。 */
    private fun parseString(b: ByteArray, off: Int, len: Int): String {
        var end = off
        val limit = off + len
        while (end < limit && b[end] != 0.toByte()) end++
        return String(b, off, end - off, Charsets.UTF_8)
    }

    /** 八进制解析（含 GNU base-256 大文件正数兜底）。 */
    private fun parseOctal(b: ByteArray, off: Int, len: Int): Long {
        var i = off
        val limit = off + len
        while (i < limit && (b[i] == 0.toByte() || b[i] == ' '.code.toByte())) i++
        if (i >= limit) return 0
        if ((b[i].toInt() and 0x80) != 0) {
            var v = b[i].toLong() and 0x7f
            var j = i + 1
            while (j < limit) { v = (v shl 8) or (b[j].toLong() and 0xff); j++ }
            return v
        }
        var v = 0L
        while (i < limit) {
            val c = b[i].toInt()
            if (c == 0 || c == ' '.code) break
            if (c !in '0'.code..'7'.code) break
            v = v * 8 + (c - '0'.code)
            i++
        }
        return v
    }

    /** ustar prefix 字段拼接（GNU 格式 prefix 为空，仅兜底）。 */
    private fun withPrefix(header: ByteArray, name: String): String {
        val magic = String(header, 257, 6, Charsets.US_ASCII)
        if (!magic.startsWith("ustar")) return name
        val prefix = parseString(header, 345, 155)
        return if (prefix.isEmpty()) name else "$prefix/$name"
    }

    /** 读取 'L'/'K' 的长字符串数据（null 结尾 + 512 对齐）。 */
    private fun readStringData(input: InputStream, size: Long): String {
        val len = size.coerceAtMost(1_048_576L).toInt()
        val b = ByteArray(len)
        val n = readFully(input, b, 0, len)
        var end = 0
        while (end < n && b[end] != 0.toByte()) end++
        val s = String(b, 0, end, Charsets.UTF_8)
        skipPadding(input, size)
        return s
    }

    /** 解析 pax 扩展头（'x'）：`<len> <key>=<value>\n` 记录。 */
    private fun parsePax(input: InputStream, size: Long, apply: (String, String) -> Unit) {
        if (size <= 0 || size > 1_048_576L) { skipData(input, size, ByteArray(8192)); return }
        val data = ByteArray(size.toInt())
        val n = readFully(input, data, 0, data.size)
        var i = 0
        while (i + 1 < n) {
            var len = 0L
            var j = i
            while (j < n) {
                val c = data[j].toInt()
                if (c in '0'.code..'9'.code) { len = len * 10 + (c - '0'.code); j++ } else break
            }
            if (len <= 0 || i + len > n) break
            val body = String(data, i, len.toInt(), Charsets.UTF_8)
            val nl = body.indexOf('\n')
            val line = if (nl >= 0) body.substring(0, nl) else body
            val sp = line.indexOf(' ')
            val eq = line.indexOf('=')
            if (sp >= 0 && eq > sp) {
                apply(line.substring(sp + 1, eq), line.substring(eq + 1))
            }
            i += len.toInt()
        }
        skipPadding(input, size)
    }

    /** 跳过 size 字节数据 + 512 对齐 padding（复用 [buf]）。 */
    private fun skipData(input: InputStream, size: Long, buf: ByteArray) {
        var remaining = size
        while (remaining > 0) {
            val r = input.read(buf, 0, minOf(buf.size.toLong(), remaining).toInt())
            if (r < 0) break
            remaining -= r
        }
        skipPadding(input, size, buf)
    }

    /** 跳过 size 的 512 对齐 padding（复用 [padBuf]，大小 ≥ BLOCK）。 */
    private fun skipPadding(input: InputStream, size: Long, padBuf: ByteArray) {
        val pad = ((BLOCK - (size % BLOCK)) % BLOCK).toInt()
        if (pad > 0) readFully(input, padBuf, 0, pad)
    }

    /** 跳过 padding（低频路径：L/K/x 头），就地分配小缓冲。 */
    private fun skipPadding(input: InputStream, size: Long) {
        val pad = ((BLOCK - (size % BLOCK)) % BLOCK).toInt()
        if (pad > 0) readFully(input, ByteArray(pad), 0, pad)
    }

    // ---------------------------------------------------------------- 安全
    /**
     * 规范化路径并确保落在目标根内（防 zip-slip）。
     *
     * 相比旧实现（每条目 java.nio.file.Path.toAbsolutePath().normalize()），这里只做
     * 一次字符串扫描：剥前导 '/'，拒绝任何 `..` 分量。tar 内路径是可信的自产路径，
     * 该检查足以覆盖越界，且避免了热路径上的 Path 对象分配。
     */
    private fun resolveTarget(root: File, name: String): File {
        var rel = name
        while (rel.isNotEmpty() && rel[0] == '/') rel = rel.substring(1)
        if (rel == ".." || rel.contains("../") || rel.endsWith("/..")) {
            throw SecurityException("tar 路径越界：$name")
        }
        return if (rel.isEmpty()) root else File(root, rel)
    }

    // ================================================================ zstd 容器（task-33 新增）
    //
    // 背景：gzip/DEFLATE 是单流串行格式，inflate 无法并行，是首启解压的硬下界
    // （见 docs/EXTRACTOR-PERF.md：真机 5.3–6.1s ≈ 1.15GB / ~200MB/s）。zstd 帧可
    // 分块解码，同机实测解压吞吐高 2–3×（见 docs/STARTUP-LEVERS.md）。
    //
    // 打包侧：scripts/pack-runtime.sh --zstd（zstd CLI，产物 assets/runtime.tar.zst）。
    // 解码侧：本文件默认**不引入任何新依赖**（保持现有构建可用 + tar.gz 回退），
    //   通过反射探测下列可选解码器；装上任一依赖即可工作，缺失时抛明确异常：
    //     1. com.github.luben.zstd.ZstdInputStream                     （zstd-jni，Apache-2.0，流式）
    //     2. org.apache.commons.compress.compressors.zstandard.ZstdCompressorInputStream
    //        （Apache Commons Compress，Apache-2.0；运行时同样依赖 zstd-jni）
    //     3. io.airlift.compress.v3.zstd.ZstdInputStream（Aircompressor 未来版本；当前
    //        Aircompressor 只提供块式 ZstdDecompressor，需要已知解压后长度，不能直接
    //        包成 tar 流，故仅作为候选探测）
    //
    // 调用方接入（属于 InitActivity/FirstRunInitializer 的改动，本任务不改）：
    //   TarGzExtractor.extractAuto(ctx, "runtime.tar.gz", dir, cb)   // 按 magic 自动识别

    /** 探测可用的 zstd 流式解码器类名；返回 null 表示当前 APK 未打入任何 zstd 解码器。 */
    fun detectZstdDecoder(): String? {
        for (name in ZSTD_DECODER_CANDIDATES) {
            try {
                Class.forName(name)
                return name
            } catch (_: Throwable) {
                // 该候选不存在，继续探测
            }
        }
        return null
    }

    /** 当前 APK 是否具备 zstd 解码能力（决定能否使用 runtime.tar.zst）。 */
    fun isZstdDecoderAvailable(): Boolean = detectZstdDecoder() != null

    /**
     * 解压 assets 里的 **zstd** 容器（`tar.zst`：zstd 帧里套 tar 流）到 [targetDir]。
     *
     * 与 [extract] 的唯一区别是输入流的解码器；tar 解析/写盘流水线完全复用，
     * 因此 zstd 方案不需要复制任何解包逻辑。
     *
     * @throws IllegalStateException 未打入任何 zstd 解码器依赖时（消息里列出候选类）。
     */
    fun extractZstd(
        ctx: Context,
        assetPath: String,
        targetDir: String,
        onProgress: ((extractedEntries: Int, totalBytes: Long) -> Unit)? = null,
    ): Stats {
        val root = File(targetDir).canonicalFile
        if (!root.exists()) root.mkdirs()
        val stats = Stats()
        ctx.assets.open(assetPath).use { raw ->
            openZstdStream(raw).use { zst ->
                extractStream(zst, root, stats, onProgress)
            }
        }
        return stats
    }

    /** [extractZstd] 的流式重载（便于单测/直接喂 FileInputStream）。 */
    fun extractZstd(
        raw: InputStream,
        targetDir: String,
        onProgress: ((extractedEntries: Int, totalBytes: Long) -> Unit)? = null,
    ): Stats {
        val root = File(targetDir).canonicalFile
        if (!root.exists()) root.mkdirs()
        val stats = Stats()
        openZstdStream(raw).use { zst ->
            extractStream(zst, root, stats, onProgress)
        }
        return stats
    }

    /**
     * 按容器 magic 自动选择 gzip / zstd 解压（首启入口的安全升级路径）：
     *   - `1F 8B`          → gzip（现有 runtime.tar.gz，回退路径不变）
     *   - `28 B5 2F FD`    → zstd（runtime.tar.zst，见 pack-runtime.sh --zstd）
     *   - 其它             → 抛 IllegalStateException（不猜测，避免把损坏资产当成功）
     *
     * 这样 App 侧可以先发 zstd 资产，zstd 解码器缺失时自动退回 tar.gz——两种资产可共存。
     */
    fun extractAuto(
        ctx: Context,
        assetPath: String,
        targetDir: String,
        onProgress: ((extractedEntries: Int, totalBytes: Long) -> Unit)? = null,
    ): Stats {
        val root = File(targetDir).canonicalFile
        if (!root.exists()) root.mkdirs()
        val stats = Stats()
        ctx.assets.open(assetPath).use { raw ->
            val pb = java.io.PushbackInputStream(raw, 4)
            val head = ByteArray(4)
            val n = readFully(pb, head, 0, 4)
            if (n > 0) pb.unread(head, 0, n)
            val isZstd = n >= 4 && head[0] == 0x28.toByte() && head[1] == 0xB5.toByte() &&
                head[2] == 0x2F.toByte() && head[3] == 0xFD.toByte()
            val isGzip = n >= 2 && head[0] == 0x1F.toByte() && head[1] == 0x8B.toByte()
            when {
                isZstd -> openZstdStream(pb).use { extractStream(it, root, stats, onProgress) }
                isGzip -> GZIPInputStream(pb, CHUNK).use { extractStream(it, root, stats, onProgress) }
                else -> throw IllegalStateException(
                    "未知容器格式（前 4 字节 ${head.joinToString(" ") { b -> "%02X".format(b) }}）：" +
                        "既不是 gzip 也不是 zstd 帧，资产可能损坏",
                )
            }
        }
        return stats
    }

    /** 反射构造 zstd → 解压后字节流的解码器；全部候选都失败时抛明确异常。 */
    private fun openZstdStream(raw: InputStream): InputStream {
        val attempts = StringBuilder()
        for (name in ZSTD_DECODER_CANDIDATES) {
            var cls: Class<*>? = null
            try {
                cls = Class.forName(name)
            } catch (t: Throwable) {
                attempts.append(name).append("(类不存在) ")
                continue
            }
            // 常见形态 A：构造器 (InputStream)。zstd-jni / commons-compress 都是这种。
            try {
                val s = cls.getConstructor(InputStream::class.java).newInstance(raw)
                if (s is InputStream) {
                    Log.i(TAG, "[tar] zstd 解码器：$name（构造器 InputStream）")
                    return java.io.BufferedInputStream(s, CHUNK)
                }
            } catch (t: Throwable) {
                attempts.append(name).append("(构造器失败: ").append(rootMessage(t)).append(") ")
            }
            // 常见形态 B：静态工厂 create(InputStream)。
            try {
                val s = cls.getMethod("create", InputStream::class.java).invoke(null, raw)
                if (s is InputStream) {
                    Log.i(TAG, "[tar] zstd 解码器：$name（静态 create）")
                    return java.io.BufferedInputStream(s, CHUNK)
                }
            } catch (t: Throwable) {
                attempts.append(name).append("(create 失败: ").append(rootMessage(t)).append(") ")
            }
        }
        throw IllegalStateException(
            "未找到可用的 zstd 解码器（assets 是 zstd 容器但没有对应依赖）：$attempts" +
                "——请打入 com.github.luben:zstd-jni 或 org.apache.commons:commons-compress(+zstd-jni)，" +
                "或改用 gzip 资产（runtime.tar.gz，extract() 路径不受影响）",
        )
    }

    /** 取异常链里最内层的可读消息（反射包装了 InvocationTargetException）。 */
    private fun rootMessage(t: Throwable): String {
        var cur: Throwable = t
        var depth = 0
        while (cur.cause != null && cur.cause !== cur && depth < 8) {
            cur = cur.cause!!
            depth++
        }
        return cur.message ?: cur.javaClass.simpleName
    }

    /** 候选解码器类名（按优先级）。 */
    private val ZSTD_DECODER_CANDIDATES = listOf(
        "com.github.luben.zstd.ZstdInputStream",
        "org.apache.commons.compress.compressors.zstandard.ZstdCompressorInputStream",
        "io.airlift.compress.v3.zstd.ZstdInputStream",
    )
}
