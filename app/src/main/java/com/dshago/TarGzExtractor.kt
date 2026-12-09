package com.dshago

import android.content.Context
import android.util.Log
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.nio.file.Files
import java.nio.file.Paths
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
 */
object TarGzExtractor {

    private const val TAG = "dshago"
    private const val BLOCK = 512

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
            GZIPInputStream(raw, 64 * 1024).use { gz ->
                extractStream(gz, root, stats, onProgress)
            }
        }
        return stats
    }

    // ---------------------------------------------------------------- 核心循环
    private fun extractStream(
        input: InputStream,
        root: File,
        stats: Stats,
        onProgress: ((Int, Long) -> Unit)?,
    ) {
        val header = ByteArray(BLOCK)
        var pendingName: String? = null
        var pendingLink: String? = null
        var pendingSize: Long? = null

        while (true) {
            val n = readFully(input, header)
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
                'g' -> { skipData(input, size); continue }
                else -> Unit
            }

            val effName = pendingName ?: fullName
            val effLink = pendingLink ?: linkname
            val effSize = pendingSize ?: size

            when (type) {
                '2' -> extractSymlink(root, effName, effLink, stats)
                '5' -> { extractDir(root, effName, mode, stats); skipData(input, effSize) }
                '1' -> extractHardLink(root, effName, effLink, stats)
                '0', '7', '\u0000' ->
                    stats.bytes += extractFile(input, root, effName, effSize, mode, stats)
                else -> skipData(input, effSize)
            }

            pendingName = null
            pendingLink = null
            pendingSize = null
            onProgress?.invoke(stats.totalEntries, stats.bytes)
        }
    }

    // ---------------------------------------------------------------- 条目落地
    private fun extractFile(input: InputStream, root: File, name: String, size: Long, mode: Int, stats: Stats): Long {
        val out = resolveTarget(root, name)
        out.parentFile?.mkdirs()
        var remaining = size
        var written = 0L
        FileOutputStream(out).use { fos ->
            val buf = ByteArray(64 * 1024)
            while (remaining > 0) {
                val r = input.read(buf, 0, minOf(buf.size.toLong(), remaining).toInt())
                if (r < 0) break
                fos.write(buf, 0, r)
                written += r
                remaining -= r
            }
        }
        // 恢复可执行位：owner/group/other 任一 exec 位被置则设为可执行
        val exec = (mode and 0x49) != 0
        out.setExecutable(exec, false)
        out.setReadable(true, false)
        out.setWritable(true, true)
        stats.files++
        skipPadding(input, size)
        return written
    }

    private fun extractDir(root: File, name: String, mode: Int, stats: Stats) {
        val d = resolveTarget(root, name)
        if (!d.exists()) d.mkdirs()
        if ((mode and 0x49) != 0) d.setExecutable(true, false)
        stats.dirs++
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

    private fun extractHardLink(root: File, name: String, linkname: String, stats: Stats) {
        val src = resolveTarget(root, linkname)
        val dst = resolveTarget(root, name)
        if (!src.exists() || !src.isFile) {
            Log.w(TAG, "[tar] 硬链接目标不存在：$linkname，跳过 $name")
            return
        }
        dst.parentFile?.mkdirs()
        src.inputStream().use { i -> dst.outputStream().use { o -> i.copyTo(o) } }
        dst.setExecutable(src.canExecute(), false)
        stats.files++
    }

    // ---------------------------------------------------------------- tar 头解析
    /** 读 n 字节（可能跨多次 read）；返回实际读到的字节数。 */
    private fun readFully(input: InputStream, buf: ByteArray): Int {
        var off = 0
        while (off < buf.size) {
            val r = input.read(buf, off, buf.size - off)
            if (r < 0) break
            off += r
        }
        return off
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
        val n = readFully(input, b)
        var end = 0
        while (end < n && b[end] != 0.toByte()) end++
        val s = String(b, 0, end, Charsets.UTF_8)
        skipPadding(input, size)
        return s
    }

    /** 解析 pax 扩展头（'x'）：`<len> <key>=<value>\n` 记录。 */
    private fun parsePax(input: InputStream, size: Long, apply: (String, String) -> Unit) {
        if (size <= 0 || size > 1_048_576L) { skipData(input, size); return }
        val data = ByteArray(size.toInt())
        val n = readFully(input, data)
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

    /** 跳过 size 字节数据 + 512 对齐 padding。 */
    private fun skipData(input: InputStream, size: Long) {
        var remaining = size
        val buf = ByteArray(8192)
        while (remaining > 0) {
            val r = input.read(buf, 0, minOf(buf.size.toLong(), remaining).toInt())
            if (r < 0) break
            remaining -= r
        }
        skipPadding(input, size)
    }

    private fun skipPadding(input: InputStream, size: Long) {
        val pad = ((BLOCK - (size % BLOCK)) % BLOCK).toInt()
        if (pad > 0) readFully(input, ByteArray(pad))
    }

    // ---------------------------------------------------------------- 安全
    /** 规范化路径并确保落在目标根内（防 zip-slip）。 */
    private fun resolveTarget(root: File, name: String): File {
        val rootPath = root.toPath().toAbsolutePath().normalize()
        val raw = name.trimStart('/')
        val candidate = rootPath.resolve(raw).normalize()
        if (!candidate.startsWith(rootPath)) {
            throw SecurityException("tar 路径越界：$name")
        }
        return candidate.toFile()
    }
}
