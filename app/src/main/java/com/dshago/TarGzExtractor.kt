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
}
