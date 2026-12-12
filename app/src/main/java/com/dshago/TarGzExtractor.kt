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
 * 用 `GZIPInputStream` 解 gzip，再手动解析 tar 头（512 字节块）。`tar.zst` 容器则用
 * 交叉编译的 `libzstddsh.so`（[ZstdNative] + [ZstdInputStreamNative]）解码后走同一条
 * tar 解析流水线（见文件后半段「zstd 容器（native 解码）」）。支持：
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
    /** 并行落盘线程数（文件级亲和，块并行）。 */
    private const val WRITERS = 3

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
        class FileStart(val id: Int, val file: File, val exec: Boolean) : Cmd
        class FileChunk(val buf: ByteArray, val len: Int) : Cmd
        class FileEnd(val id: Int, val file: File, val exec: Boolean) : Cmd
        object Done : Cmd
    }

    // ---------------------------------------------------------------- 核心循环
    private fun extractStream(
        input: InputStream,
        root: File,
        stats: Stats,
        onProgress: ((Int, Long) -> Unit)?,
        skip: ((String) -> Boolean)? = null,
    ) {
        // 多写线程：每个文件按 id 亲和到固定队列，块级并行落盘（#7 并行解压）。
        val queues = List(WRITERS) { LinkedBlockingQueue<Cmd>() }
        val pool = ArrayBlockingQueue<ByteArray>(POOL_SIZE)
        repeat(POOL_SIZE) { pool.put(ByteArray(CHUNK)) }
        val writers = queues.mapIndexed { i, q ->
            Thread({ writerLoop(q, pool) }, "dshago-tar-writer-$i").also { it.isDaemon = true; it.start() }
        }
        val pendingLinks = java.util.Collections.synchronizedList(ArrayList<Pair<File, File>>())
        try {
            dispatch(input, root, queues, pool, stats, pendingLinks, onProgress, skip)
        } finally {
            queues.forEach { it.put(Cmd.Done) }
            writers.forEach { it.join() }
        }
        // 硬链接必须在目标文件写完后创建（并行写下目标可能还在队列里）。
        pendingLinks.forEach { (src, dst) ->
            try {
                if (src.isFile) {
                    if (dst.exists()) dst.delete()
                    try { Files.createLink(dst.toPath(), src.toPath()) }
                    catch (_: Throwable) { src.inputStream().use { i -> dst.outputStream().use { o -> i.copyTo(o, 64 * 1024) } } }
                }
            } catch (t: Throwable) {
                Log.w(TAG, "[tar] 硬链接失败 ${dst.name}: ${t.message}")
            }
        }
    }

    /** 生产者：inflate + 解析 tar 头，文件内容经命令队列交给写线程，元数据（目录/软链）原地处理。 */
    private fun dispatch(
        input: InputStream,
        root: File,
        queues: List<BlockingQueue<Cmd>>,
        pool: BlockingQueue<ByteArray>,
        stats: Stats,
        pendingLinks: MutableList<Pair<File, File>>,
        onProgress: ((Int, Long) -> Unit)?,
        skip: ((String) -> Boolean)? = null,
    ) {
        var fileSeq = 0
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

            if (skip != null && skip(effName)) {
                // 例如 node 与 lib/ 已在 APK 的 jniLibs 里，没必要再从 runtime 解一遍
                skipData(input, effSize, skipBuf)
                continue
            }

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
                    // 硬链接：目标可能还在并行写队列里，收集起来等写线程结束后统一创建。
                    val src = resolveTarget(root, effLink)
                    val dst = resolveTarget(root, effName)
                    dst.parentFile?.mkdirs()
                    pendingLinks.add(src to dst)
                    stats.files++
                }
                '0', '7', '\u0000' -> {
                    val out = resolveTarget(root, effName)
                    ensureDir(createdDirs, out.parentFile ?: root)
                    val exec = (mode and 0x49) != 0
                    val id = fileSeq++
                    val queue = queues[id % queues.size]
                    queue.put(Cmd.FileStart(id, out, exec))
                    writeFileChunks(input, queue, pool, id, effSize, padBuf)
                    queue.put(Cmd.FileEnd(id, out, exec))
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
        id: Int,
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
            queue.put(Cmd.FileChunk(buf, off))
            remaining -= off
            if (off == 0) break // 数据提前结束（截断），防死循环
        }
        skipPadding(input, size, padBuf)
    }

    /**
     * 消费者：文件按 id 亲和到固定队列；同一队列内一个文件的 FileStart..FileEnd 连续，
     * 因此每个写线程同一时刻只处理一个文件（无需按 id 索引）。
     */
    private fun writerLoop(queue: BlockingQueue<Cmd>, pool: BlockingQueue<ByteArray>) {
        var fos: FileOutputStream? = null
        var curFile: File? = null
        var curExec = false
        while (true) {
            val cmd = queue.take()
            if (cmd is Cmd.Done) break
            try {
                when (cmd) {
                    is Cmd.FileStart -> {
                        curFile = cmd.file
                        curExec = cmd.exec
                        fos = FileOutputStream(cmd.file)
                    }
                    is Cmd.FileChunk -> {
                        fos?.write(cmd.buf, 0, cmd.len)
                    }
                    is Cmd.FileEnd -> {
                        closeQuietly(fos)
                        fos = null
                        if (curExec) curFile?.setExecutable(true, false)
                        curFile = null
                        curExec = false
                    }
                    Cmd.Done -> break
                }
            } catch (t: Throwable) {
                Log.w(TAG, "[tar] 写条目失败 ${(cmd as? Cmd.FileStart)?.file?.name ?: ""} : ${t.message}")
            } finally {
                if (cmd is Cmd.FileChunk) pool.offer(cmd.buf) // 无论成败，缓冲块必须归还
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

    // ================================================================ zstd 容器（native 解码）
    //
    // 背景：gzip/DEFLATE 是单流串行格式，inflate 无法并行，是首启解压的硬下界
    // （见 docs/EXTRACTOR-PERF.md：真机 5.3–6.1s ≈ 1.15GB / ~200MB/s）。zstd 帧可
    // 分块解码，同机实测解压吞吐高 2–3×（见 docs/STARTUP-LEVERS.md）。
    //
    // 打包侧：scripts/pack-runtime.sh --zstd（容器内 zstd CLI，产物 assets/runtime.tar.zst）。
    // 解码侧：App 自带交叉编译的 libzstddsh.so（native/zstd-android/，仅解码器，
    //   zstd 1.5.7，arm64-v8a，115,392 B），经 [ZstdNative] JNI 绑定 +
    //   [ZstdInputStreamNative] 拉式 InputStream 接入本类的 tar 解析流水线；
    //   extractStream/tar 解析完全复用，zstd 方案不复制任何解包逻辑。
    //   不需要 zstd-jni / commons-compress（Maven 无 Android 原生产物，见
    //   native/zstd-android/README.md），也不再做反射探测。
    //
    // 调用方：TarGzExtractor.extractAuto(ctx, "runtime.tar.zst", dir, cb)（按 magic 识别），
    // 缺原生库时抛明确异常，gzip 资产 runtime.tar.gz 的回退路径不受影响。

    /** 探测可用的 zstd 解码器描述；返回 null 表示当前 APK 没有可用的原生解码库。 */
    fun detectZstdDecoder(): String? = if (ZstdNative.isAvailable()) {
        "libzstddsh.so(" + runCatching { ZstdNative.version() }.getOrDefault("?") + ")"
    } else {
        null
    }

    /** 当前 APK 是否具备 zstd 解码能力（决定能否使用 runtime.tar.zst）。 */
    fun isZstdDecoderAvailable(): Boolean = ZstdNative.isAvailable()

    /**
     * 解压 assets 里的 **zstd** 容器（`tar.zst`：zstd 帧里套 tar 流）到 [targetDir]。
     *
     * 与 [extract] 的唯一区别是输入流的解码器；tar 解析/写盘流水线完全复用。
     *
     * @throws IllegalStateException APK 未打入 `lib/arm64-v8a/libzstddsh.so`（消息里说明怎么修）。
     * @throws java.io.IOException zstd 解码错误或压缩流被截断。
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
     *   - `28 B5 2F FD`    → zstd（runtime.tar.zst，原生解码器见 [openZstdStream]）
     *   - 其它             → 抛 IllegalStateException（不猜测，避免把损坏资产当成功）
     *
     * 两种资产可共存：zstd 资产存在且原生库可用时用 zstd；不可用则调用方可退回 tar.gz。
     */
    fun extractAuto(
        ctx: Context,
        assetPath: String,
        targetDir: String,
        onProgress: ((extractedEntries: Int, totalBytes: Long) -> Unit)? = null,
    ): Stats {
        // 见下方 extractAutoFile：下载模式下从缓存文件解压，不再走 assets。
        return extractAutoStream(ctx.assets.open(assetPath), targetDir, onProgress)
    }

    /** [extractAuto] 的文件版：下载到本地的 runtime 包（下载模式首启用）。 */
    fun extractAutoFile(
        file: File,
        targetDir: String,
        onProgress: ((extractedEntries: Int, totalBytes: Long) -> Unit)? = null,
        skip: ((String) -> Boolean)? = null,
    ): Stats = java.io.FileInputStream(file).use { raw ->
        extractAutoStream(raw, targetDir, onProgress, skip)
    }

    private fun extractAutoStream(
        raw: java.io.InputStream,
        targetDir: String,
        onProgress: ((extractedEntries: Int, totalBytes: Long) -> Unit)? = null,
        skip: ((String) -> Boolean)? = null,
    ): Stats {
        val root = File(targetDir).canonicalFile
        if (!root.exists()) root.mkdirs()
        val stats = Stats()
        raw.use {
            val pb = java.io.PushbackInputStream(it, 4)
            val head = ByteArray(4)
            val n = readFully(pb, head, 0, 4)
            if (n > 0) pb.unread(head, 0, n)
            val isZstd = n >= 4 && head[0] == 0x28.toByte() && head[1] == 0xB5.toByte() &&
                head[2] == 0x2F.toByte() && head[3] == 0xFD.toByte()
            val isGzip = n >= 2 && head[0] == 0x1F.toByte() && head[1] == 0x8B.toByte()
            when {
                isZstd -> openZstdStream(pb).use { extractStream(it, root, stats, onProgress, skip) }
                isGzip -> GZIPInputStream(pb, CHUNK).use { extractStream(it, root, stats, onProgress, skip) }
                else -> throw IllegalStateException(
                    "未知容器格式（前 4 字节 " + head.joinToString(" ") { b -> "%02X".format(b) } + "）：" +
                        "既不是 gzip 也不是 zstd 帧，资产可能损坏",
                )
            }
        }
        return stats
    }

    /**
     * 用原生 libzstddsh.so 把压缩流包成 tar 字节流。
     *
     * @throws IllegalStateException 原生库不可用/加载失败（消息含修复方式）。
     */
    private fun openZstdStream(raw: InputStream): InputStream {
        if (!ZstdNative.isAvailable()) {
            throw IllegalStateException(
                "zstd 解码器不可用（" + ZstdNative.loadError() + "）：APK 未打入 lib/arm64-v8a/libzstddsh.so。" +
                    "用 scripts/build-zstd-android.sh 编译后放 app/src/main/jniLibs/arm64-v8a/；" +
                    "或改用 gzip 资产 runtime.tar.gz（extract()/extractAuto() 的 gzip 回退不受影响）",
            )
        }
        return try {
            ZstdInputStreamNative(raw)
        } catch (t: UnsatisfiedLinkError) {
            throw IllegalStateException(
                "zstd 原生库加载失败（UnsatisfiedLinkError）：" + t.message +
                    "；请确认 APK 内 lib/arm64-v8a/libzstddsh.so 存在且设备 ABI 为 arm64-v8a",
                t,
            )
        }
    }
}
