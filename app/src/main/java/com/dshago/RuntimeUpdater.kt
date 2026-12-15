package com.dshago

import android.content.Context
import android.os.Build
import android.os.StatFs
import android.util.Log
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.URL
import java.nio.channels.FileChannel
import java.nio.channels.FileLock
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.Paths
import java.nio.file.StandardCopyOption
import java.nio.file.StandardOpenOption
import java.security.MessageDigest
import java.util.Locale
import java.util.zip.GZIPInputStream
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.locks.ReentrantLock

/**
 * 进度回调：stage = 中文阶段描述，percent = 0..100。
 * 与 [FirstRunInitializer.run] 的 `(String, Int) -> Unit` 同风格，便于同一个 UI 复用。
 */
typealias RuntimeProgress = (stage: String, percent: Int) -> Unit

/**
 * 应用内更新「运行环境（runtime）」——不重装 APK 也能换 DSH 前后端（node + server + vendor）。
 *
 * 与首启解压（assets/runtime.tar.gz → filesDir/runtime）的关系：
 *   - 首启是「内置版本落盘」，本类是「从远端清单拉一个新版本落盘并切换」；
 *   - 两者都写 filesDir 下的 runtime，因此必须互斥（见 [LOCK] / [withSharedLock]）。
 *
 * 清单驱动流程（check → apply）：
 *   1. check()：GET 远端 runtime/manifest.json（5s 超时），与本地 `filesDir/runtime.version` 比对；
 *   2. apply()：
 *      磁盘预检（压缩包 ×3 余量）→ 下载 tar.gz（Range 断点续传，分片落在 runtime-download/&lt;name&gt;.part）
 *      → 校验 size + sha256 → 用 TarGzExtractor 解压到 `filesDir/runtime-<ver>/`
 *      → 校验关键文件（node / server/start.js / vendor-current/.../lib/bin.js）
 *      → 把当前 runtime 下的用户状态 `.dsh`（登录/配置）复制到新版本目录
 *      → 原子切换 `filesDir/runtime`（优先软链 rename(2)，退化两次 rename + journal）
 *      → 直接从私有新 runtime 重启 node（不复制 1GB 到 /data/local/tmp，见 [RootNodeLauncher.restartFromRuntimeDir]）
 *      → 健康检查 GET http://127.0.0.1:8080/（最多 45s，DSH 0.3.0 + 连接器/IM 首次启动约 10–20s）→ 失败自动切回上一版并重启。
 *
 * 安全与风险（必须知道）：
 *   - runtime 里的 node 以 root 运行（见 FirstRunInitializer），所以清单 sha256 是唯一的供应链防线：
 *     清单缺 sha256、或校验不通过，一律中止，不做「先装上再说」。
 *   - 当前部署形态下 node 是 App uid 子进程（从 filesDir/runtime 直接 exec），重启不需要 root：
 *     停旧进程用 pid 文件 + /proc 校验，起新进程用 ProcessBuilder。
 *
 * 已知限制（本次未验证项，详见 docs/RUNTIME-UPDATE.md）：
 *   - [TarGzExtractor] 的公开入口只接受 assets 路径 `extract(ctx, assetPath, targetDir, cb)`，
 *     解不了磁盘上的下载文件；[extractTarball] 先用反射找「File/InputStream 版重载」（有就直接复用，
 *     目前没有），没有就走本文件内置的 [extractTarGzFile]（语义与它对齐，已用真实产物与 `tar -xzf` 逐字节比对）。
 *   - 真机端到端（下载 → 切换 → .dsh 迁移 → 重启 → 回滚）由发布流程在设备上验证；路径与首启实现保持一致。
 */
object RuntimeUpdater {

    const val TAG = "dshago"

    // ---------------------------------------------------------------- 路径与常量
    /** 活跃 runtime 目录名（软链或真实目录）。 */
    const val ACTIVE_DIR = "runtime"

    /** 版本化 runtime 目录前缀：runtime-<ver>/。 */
    const val VERSION_DIR_PREFIX = "runtime-"

    /** 当前生效版本文件（内容 = 清单 version）。 */
    const val VERSION_FILE = "runtime.version"

    /** 上一版目录名（回滚用；一次 apply 内有效）。 */
    const val PREVIOUS_FILE = "runtime.previous"

    /** 下载分片目录。 */
    const val DOWNLOAD_DIR = "runtime-download"

    /** 互斥锁文件（与首启共用的那把文件锁）。 */
    const val LOCK_FILE = ".runtime.lock"

    /** 退化切换（两次 rename）用的日志文件，用于崩溃后恢复。 */
    const val SWITCH_JOURNAL = ".runtime.switch"

    /**
     * 历史 root 可执行目录（与 FirstRunInitializer 的常量保持一致）。
     *
     * 注意：应用内更新已不再往这个目录复制 runtime —— 约 1.1GB 的 `cp -a` 实测 64.8s，
     * 必然被 su 的 15s 超时打断；新版本直接从 filesDir 私有 runtime 重启（见
     * [RootNodeLauncher.restartFromRuntimeDir]）。
     */
    const val ROOT_DIR = "/data/local/tmp/dsh-ago"

    /** 反代健康检查地址（server/start.js 的 8080）。 */
    const val HEALTH_URL = "http://127.0.0.1:8080/"

    /** 清单 URL 的 SharedPreferences 键；留空则用下面的默认来源列表。 */
    const val MANIFEST_URL_KEY = "runtime.manifest.url"

    /**
     * 默认清单来源（按顺序尝试，任一成功即用）：
     *   1. 自建镜像（快，但可能下线）
     *   2. GitHub raw（长期存在，国内慢）
     * 清单本身带 ECDSA 签名，见 [ManifestVerifier]。
     */
    val DEFAULT_MANIFEST_URLS = listOf(
        "http://39.106.131.12/runtime/manifest.json",
        "https://raw.githubusercontent.com/jiurongzhao/dsh-ago/master/runtime/manifest.json",
    )
    @Deprecated("用 DEFAULT_MANIFEST_URLS", ReplaceWith("DEFAULT_MANIFEST_URLS"))
    const val DEFAULT_MANIFEST_URL = ""
    private const val PREFS = "dshago"

    /** 清单 schema 上限：高于此值说明清单格式已升级，旧 App 必须拒绝（防误解析）。 */
    private const val MAX_SCHEMA = 1

    /** 清单拉取超时（需求：5s）。 */
    private const val MANIFEST_CONNECT_TIMEOUT_MS = 5_000
    private const val MANIFEST_READ_TIMEOUT_MS = 5_000

    /** 下载超时（大文件，读超时给足）。 */
    private const val DOWNLOAD_CONNECT_TIMEOUT_MS = 10_000
    private const val DOWNLOAD_READ_TIMEOUT_MS = 30_000

    /** 健康检查：最多 45s 超时、500ms 轮询（0.3.0 + 连接器/IM 冷启动可达 10–20s，10s 会误判失败）。 */
    private const val HEALTH_TIMEOUT_MS = 45_000L
    private const val HEALTH_POLL_MS = 500L

    private const val BUF_SIZE = 256 * 1024

    /** tar 块大小。 */
    private const val TAR_BLOCK = 512

    /** 单条 pax/GNU 元数据上限（防止恶意归档撑爆内存）。 */
    private const val MAX_META_BYTES = 4L * 1024 * 1024

    /** tar mode 位：owner-exec = 0o100 = 0x40。 */
    private const val MODE_OWNER_EXEC = 0x40L

    /**
     * 解压产物体积的兜底系数（清单没给 unpackedBytes 时用）。
     * 实测（2026-12-09）：压缩包 345,675,170 B（329.66 MB）→ 解压后 1,143,122,314 B（1.06 GB），
     * 比例 3.31×；这里取 4× 兜底（宁多算不可少算，少算会导致解压到一半空间不足）。
     */
    private const val FALLBACK_UNPACK_FACTOR = 4L

    /** 预检时在「压缩包 + 解压产物」之上再留 10% 余量（日志、pid、临时文件等）。 */
    private const val DISK_MARGIN_PERCENT = 10L

    // ---------------------------------------------------------------- 互斥
    /**
     * 进程内互斥锁：更新与首启初始化必须共用它。
     *
     * 现状：首启类 [FirstRunInitializer] 用的是它自己的私有 `@Volatile running` 标记，
     * 外部拿不到；本类提供 [withSharedLock]（进程内锁 + 文件锁）作为统一入口，
     * 首启侧接一行即可真正共用（补丁片段见 docs/RUNTIME-UPDATE.md，本次未改对方文件）。
     */
    val LOCK = ReentrantLock()

    /** 文件锁句柄：release() 幂等，忽略异常。 */
    class FileLockHandle internal constructor(
        private val channel: FileChannel,
        private val lock: FileLock,
    ) {
        fun release() {
            runCatching { lock.release() }
            runCatching { channel.close() }
        }
    }

    // ---------------------------------------------------------------- 数据结构
    /** 远端清单（runtime/manifest.json）。 */
    data class RemoteManifest(
        val schema: Int,
        val version: String,
        val minSdk: Int,
        val url: String,
        val size: Long,
        val sha256: String,
        val filename: String,
        val unpackedBytes: Long,
        val requiredFreeBytes: Long,
        val notes: List<String>,
    )

    /** check() 结果。error != null 表示检查失败（网络/清单非法），此时不要把「不可用」当成「已最新」。 */
    data class CheckResult(
        val ok: Boolean,
        val currentVersion: String,
        val updateAvailable: Boolean,
        val manifest: RemoteManifest?,
        val error: String?,
    )

    /** apply() 结果。 */
    data class ApplyResult(
        val ok: Boolean,
        val version: String?,
        val rolledBack: Boolean,
        val restartNeeded: Boolean,
        val error: String?,
    )

    /** 磁盘预检结果。 */
    data class DiskPrecheck(
        val ok: Boolean,
        val requiredBytes: Long,
        val freeBytes: Long,
        val detail: String,
    )

    // ---------------------------------------------------------------- 清单地址
    /** 手动覆盖的清单地址（空 = 用默认列表）。 */
    fun manifestUrlOverride(ctx: Context): String? =
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .getString(MANIFEST_URL_KEY, "")
            ?.takeIf { it.isNotBlank() }

    /** 本次要尝试的清单地址：手动覆盖优先，否则默认列表。 */
    fun manifestUrls(ctx: Context): List<String> =
        manifestUrlOverride(ctx)?.let { listOf(it) } ?: DEFAULT_MANIFEST_URLS

    /** 设置清单地址（设置入口可用；留空恢复默认）。 */
    fun setManifestUrl(ctx: Context, url: String) {
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putString(MANIFEST_URL_KEY, url.trim())
            .apply()
    }

    // ---------------------------------------------------------------- 版本与目录
    /**
     * 本地当前 runtime 版本：
     *   ① filesDir/runtime.version（更新写下的权威值）；
     *   ② 没有版本文件时从布局推断：软链名 runtime-<ver>，或包内 dsh 的 package.json version；
     *   ③ 都没有 → ""（表示还没解压过 runtime）。
     */
    fun localVersion(ctx: Context): String = localVersion(ctx.filesDir)

    /** 同上，但直接吃目录（便于纯文件系统单测，不依赖 Context）。 */
    internal fun localVersion(filesDir: File): String {
        val vf = File(filesDir, VERSION_FILE)
        if (vf.isFile) {
            val t = runCatching { vf.readText().trim() }.getOrDefault("")
            if (t.isNotEmpty()) return t
        }
        return layoutVersion(filesDir)
    }

    /** 只看布局（不看 runtime.version）推断版本；推断不出来返回 ""。 */
    internal fun layoutVersion(filesDir: File): String {
        val active = File(filesDir, ACTIVE_DIR)
        if (Files.isSymbolicLink(active.toPath())) {
            val name = runCatching { Files.readSymbolicLink(active.toPath()).fileName?.toString() ?: "" }
                .getOrDefault("")
            if (name.startsWith(VERSION_DIR_PREFIX)) return name.removePrefix(VERSION_DIR_PREFIX)
        }
        val dir = activeRuntimeDir(filesDir) ?: return ""
        val pkg = File(dir, "vendor-current/node_modules/@deepseek-ai/dsh/package.json")
        if (pkg.isFile) {
            val v = runCatching { JSONObject(pkg.readText()).optString("version") }.getOrDefault("")
            if (v.isNotBlank()) return v
        }
        return ""
    }

    /** 活跃 runtime 真实目录；不存在或软链悬空返回 null。 */
    fun activeRuntimeDir(ctx: Context): File? = activeRuntimeDir(ctx.filesDir)

    /** 同上，但直接吃目录（便于纯文件系统单测）。 */
    internal fun activeRuntimeDir(filesDir: File): File? {
        val active = File(filesDir, ACTIVE_DIR)
        val p = active.toPath()
        if (!Files.exists(p, LinkOption.NOFOLLOW_LINKS)) return null
        val dir = if (Files.isSymbolicLink(p)) {
            runCatching { active.canonicalFile }.getOrNull() ?: return null
        } else {
            active
        }
        return if (dir.isDirectory) dir else null
    }

    /** 记录的上一版目录（可能已被清理，返回 null 表示没有）。 */
    fun previousRuntimeDir(ctx: Context): File? = previousRuntimeDir(ctx.filesDir)

    /** 同上，但直接吃目录。 */
    internal fun previousRuntimeDir(filesDir: File): File? {
        val f = File(filesDir, PREVIOUS_FILE)
        if (!f.isFile) return null
        val name = runCatching { f.readText().trim() }.getOrDefault("")
        if (name.isBlank()) return null
        val dir = File(filesDir, name)
        return if (dir.isDirectory) dir else null
    }

    // ---------------------------------------------------------------- check()
    /**
     * 检查更新：拉远端清单（默认 [manifestUrl]，5s 超时）并与本地版本比对。
     * 网络/清单异常一律返回 `ok=false` + error，不抛异常（UI 直接展示）。
     */
    fun check(ctx: Context, url: String? = null): CheckResult {
        val current = localVersion(ctx)
        val urls = url?.let { listOf(it) } ?: manifestUrls(ctx)
        var lastError: Throwable? = null
        for (candidate in urls) {
            try {
                val m = fetchManifest(candidate)
                return checkWith(ctx, current, m)
            } catch (t: Throwable) {
                lastError = t
                log("check 失败（$candidate）：${t.message}")
            }
        }
        return CheckResult(
            false, current, false, null,
            lastError?.message ?: "没有可用的清单来源",
        )
    }

    private fun checkWith(ctx: Context, current: String, m: RemoteManifest): CheckResult {
        return try {
            val tooOld = Build.VERSION.SDK_INT < m.minSdk
            CheckResult(
                ok = !tooOld,
                currentVersion = current,
                updateAvailable = !tooOld && m.version != current,
                manifest = m,
                error = if (tooOld) "清单要求 minSdk=${m.minSdk}，本机 ${Build.VERSION.SDK_INT}，拒绝更新" else null,
            )
        } catch (t: Throwable) {
            log("check 失败：${t.message}")
            CheckResult(false, current, false, null, t.message ?: t.javaClass.simpleName)
        }
    }

    /** 拉取并解析清单；**必须验签通过**，失败抛 IOException（fail closed）。 */
    fun fetchManifest(url: String): RemoteManifest {
        val body = httpGetBytes(url, "清单")
        val sigText = try {
            String(httpGetBytes("$url.sig", "清单签名"), Charsets.UTF_8)
        } catch (t: Throwable) {
            throw IOException("清单签名缺失或拉取失败：${t.message}", t)
        }
        if (!ManifestVerifier.verify(body, sigText)) {
            throw IOException("清单签名校验失败（$url）")
        }
        return parseManifest(String(body, Charsets.UTF_8))
    }

    private fun httpGetBytes(url: String, what: String): ByteArray {
        val conn = URL(url).openConnection() as HttpURLConnection
        try {
            conn.connectTimeout = MANIFEST_CONNECT_TIMEOUT_MS
            conn.readTimeout = MANIFEST_READ_TIMEOUT_MS
            conn.instanceFollowRedirects = true
            conn.requestMethod = "GET"
            val code = conn.responseCode
            if (code !in 200..299) throw IOException("${what}拉取失败 HTTP $code（$url）")
            return conn.inputStream.use { it.readBytes() }
        } finally {
            runCatching { conn.disconnect() }
        }
    }

    /** 解析清单并做强校验：schema/version/size/sha256 缺一不可。 */
    fun parseManifest(text: String): RemoteManifest {
        val o = JSONObject(text)
        val schema = o.optInt("schema", 0)
        if (schema <= 0 || schema > MAX_SCHEMA) {
            throw IOException("清单 schema=$schema 不受支持（本版支持 1..$MAX_SCHEMA）")
        }
        val version = o.optString("version").trim()
        if (version.isBlank()) throw IOException("清单缺 version")
        val url = o.optString("url").trim()
        if (url.isBlank()) throw IOException("清单缺 url")
        if (!url.startsWith("http://") && !url.startsWith("https://")) {
            throw IOException("清单 url 不是 http(s)：$url")
        }
        val size = o.optLong("size", -1L)
        if (size <= 0L) throw IOException("清单缺 size（必须 > 0）")
        val sha256 = o.optString("sha256").trim()
        // 安全底线：没有 sha256 就没有供应链校验，直接拒绝
        if (sha256.length != 64) throw IOException("清单 sha256 非法（必须是 64 位十六进制），拒绝更新")
        val notes = mutableListOf<String>()
        val arr = o.optJSONArray("notes")
        if (arr != null) {
            for (i in 0 until arr.length()) {
                val s = arr.optString(i)
                if (s.isNotBlank()) notes.add(s)
            }
        }
        return RemoteManifest(
            schema = schema,
            version = version,
            minSdk = o.optInt("minSdk", 29),
            url = url,
            size = size,
            sha256 = sha256.lowercase(Locale.US),
            filename = o.optString("filename").trim(),
            unpackedBytes = o.optLong("unpackedBytes", 0L),
            requiredFreeBytes = o.optLong("requiredFreeBytes", 0L),
            notes = notes,
        )
    }

    // ---------------------------------------------------------------- apply()
    /**
     * 执行更新（阻塞，必须放后台线程）。remote 为 null 时自行拉清单。
     *
     * 互斥：进程内 [LOCK] + filesDir/.runtime.lock 文件锁；拿不到就立即返回失败，不排队（避免用户以为卡死）。
     */
    fun apply(
        ctx: Context,
        onProgress: RuntimeProgress = { _, _ -> },
        remote: RemoteManifest? = null,
    ): ApplyResult {
        if (!LOCK.tryLock()) {
            return ApplyResult(false, null, false, false, "已有更新/初始化任务在进行（进程内锁被占用）")
        }
        var handle: FileLockHandle? = null
        try {
            handle = tryFileLock(ctx)
                ?: return ApplyResult(false, null, false, false, "另一个组件正在更新运行环境（文件锁被占用）")
            recoverInterruptedSwitch(ctx)
            return applyLocked(ctx, onProgress, remote)
        } catch (t: Throwable) {
            log("apply 异常：${t.message}")
            onProgress("更新失败：${t.message}", 100)
            return ApplyResult(false, null, false, false, "异常：${t.message}")
        } finally {
            handle?.release()
            LOCK.unlock()
        }
    }

    /**
     * 与首启/其他组件共用的互斥入口：拿不到锁返回 null，调用方自行决定「提示用户稍后再试」。
     * 首启侧接入方式（一行）见 docs/RUNTIME-UPDATE.md。
     */
    fun <T> withSharedLock(ctx: Context, block: () -> T): T? {
        if (!LOCK.tryLock()) return null
        var handle: FileLockHandle? = null
        try {
            handle = tryFileLock(ctx) ?: return null
            return block()
        } finally {
            handle?.release()
            LOCK.unlock()
        }
    }

    private fun tryFileLock(ctx: Context): FileLockHandle? {
        val channel = try {
            FileChannel.open(
                File(ctx.filesDir, LOCK_FILE).toPath(),
                StandardOpenOption.CREATE,
                StandardOpenOption.WRITE,
            )
        } catch (t: Throwable) {
            log("打开锁文件失败：${t.message}")
            return null
        }
        // 同进程重复加锁会抛 OverlappingFileLockException —— 也视为「忙」
        val lock = try {
            channel.tryLock()
        } catch (t: Throwable) {
            null
        }
        if (lock == null) {
            runCatching { channel.close() }
            return null
        }
        return FileLockHandle(channel, lock)
    }

    private fun applyLocked(
        ctx: Context,
        onProgress: RuntimeProgress,
        remote: RemoteManifest?,
    ): ApplyResult {
        onProgress("正在检查更新清单…", 2)
        val m = remote ?: try {
            manifestUrls(ctx).asSequence().map { runCatching { fetchManifest(it) }.getOrNull() }
                .firstOrNull { it != null } ?: throw IOException("所有清单来源都不可用")
        } catch (t: Throwable) {
            onProgress("清单拉取失败：${t.message}", 100)
            return ApplyResult(false, null, false, false, "清单拉取失败：${t.message}")
        }

        val current = localVersion(ctx)
        if (m.version == current && activeRuntimeDir(ctx) != null) {
            onProgress("已是最新运行环境（$current）", 100)
            return ApplyResult(true, current, false, false, null)
        }
        if (Build.VERSION.SDK_INT < m.minSdk) {
            return ApplyResult(false, null, false, false, "清单要求 minSdk=${m.minSdk}，本机 ${Build.VERSION.SDK_INT}")
        }

        // ① 磁盘预检
        val pre = diskPrecheck(ctx, m.size, m.unpackedBytes, m.requiredFreeBytes)
        if (!pre.ok) {
            onProgress(pre.detail, 100)
            return ApplyResult(false, null, false, false, pre.detail)
        }
        onProgress("磁盘预检通过：需要约 ${humanSize(pre.requiredBytes)}，可用 ${humanSize(pre.freeBytes)}", 5)

        // ② 下载（断点续传）
        val part = try {
            download(ctx, m, onProgress)
        } catch (t: Throwable) {
            onProgress("下载失败：${t.message}", 100)
            return ApplyResult(false, null, false, false, "下载失败：${t.message}")
        }

        // ③ size + sha256 校验
        onProgress("正在校验完整性（sha256）…", 60)
        try {
            verifyFile(part, m) { p ->
                onProgress("正在校验完整性 ${p}%…", 60 + p * 6 / 100)
            }
        } catch (t: Throwable) {
            onProgress("完整性校验失败：${t.message}", 100)
            return ApplyResult(false, null, false, false, "完整性校验失败：${t.message}")
        }

        // ④ 解压到 filesDir/runtime-<ver>/
        val target = File(ctx.filesDir, VERSION_DIR_PREFIX + sanitize(m.version))
        try {
            if (target.exists() || Files.isSymbolicLink(target.toPath())) {
                deleteTree(target)
            }
            if (!target.mkdirs() && !target.isDirectory) throw IOException("无法创建目录 ${target.absolutePath}")
            onProgress("正在解压运行环境…", 66)
            extractTarball(part, target) { files, bytes ->
                val pct = if (m.unpackedBytes > 0L) {
                    (bytes * 100 / m.unpackedBytes).toInt().coerceIn(0, 100)
                } else {
                    (files / 100).coerceIn(0, 100)
                }
                onProgress("正在解压：$files 个文件 / ${humanSize(bytes)}", 66 + pct * 20 / 100)
            }
        } catch (t: Throwable) {
            log("解压失败：${t.message}")
            deleteTree(target)
            onProgress("解压失败：${t.message}", 100)
            return ApplyResult(false, null, false, false, "解压失败：${t.message}")
        }

        // ⑤ 关键文件校验（防止「解压成功但缺 node/入口」的半残版本被切上去）
        try {
            verifyLayout(target, m)
        } catch (t: Throwable) {
            log("关键文件校验失败：${t.message}")
            runCatching { deleteTree(target) }
            onProgress("关键文件校验失败：${t.message}", 100)
            return ApplyResult(false, null, false, false, "关键文件校验失败：${t.message}")
        }

        // ⑥ 切换前先带上用户状态：DSH 的登录态/配置就在 <runtime>/.dsh（运行中 node 的 DSH_HOME）。
        // 每次更新都解压出全新的 runtime-<ver>/（里面没有 .dsh），不复制过去 = 更新后登录态全丢。
        // 失败只记日志：状态丢了比「更新失败」可接受。
        val stateSrc = activeRuntimeDir(ctx)
        carryOverDshState(stateSrc, target)

        // ⑦ 切换 + 重启 + 健康检查（失败回滚）
        val prevVersion = current
        val serviceWasUp = isServiceUp() || nodeRunning(ctx)

        onProgress("正在切换运行环境…", 88)
        val previous: File?
        try {
            previous = switchActive(ctx, target)
        } catch (t: Throwable) {
            log("切换失败：${t.message}")
            onProgress("切换失败：${t.message}", 100)
            return ApplyResult(false, null, false, false, "切换失败：${t.message}")
        }
        // 切换成功：写版本与上一版指针
        writeText(File(ctx.filesDir, VERSION_FILE), m.version)
        if (previous != null) writeText(File(ctx.filesDir, PREVIOUS_FILE), previous.name)

        val activeDir = activeRuntimeDir(ctx)
        if (activeDir == null) {
            return ApplyResult(false, m.version, false, false, "切换后 runtime 目录不可用（软链悬空？）")
        }

        if (!serviceWasUp) {
            // 服务本来就没在跑：不做「重启 + 健康检查 + 回滚」——
            // 否则会把一个没问题的版本误判成坏版本回滚掉。下次启动自然生效。
            pruneOldVersions(ctx, keepPrevious = false)
            onProgress("更新完成：runtime-${m.version}（服务当前未运行，下次启动生效）", 100)
            return ApplyResult(true, m.version, false, false, null)
        }

        // ⑧ 重启 node：直接 exec 私有目录（filesDir/runtime）里的新 runtime。
        // 不再走「cp -a 约 1.1GB → /data/local/tmp」：实测 64.8s，必然被 su 的 15s 超时打断，
        // 旧实现因此把每次更新都判成「同步失败，服务未重启」。私有目录本身就是可执行目录。
        onProgress("正在重启服务…", 94)
        val dispatched = RootNodeLauncher.restartFromRuntimeDir(ctx, activeDir)
        onProgress("正在等待服务就绪（最多 45s）…", 96)
        if (dispatched && waitHealthy(HEALTH_TIMEOUT_MS)) {
            onProgress("更新完成：runtime-${m.version} 已就绪", 100)
            val removed = pruneOldVersions(ctx, keepPrevious = false)
            log("健康检查通过；清理旧版本：${removed.joinToString(",").ifBlank { "无" }}")
            return ApplyResult(true, m.version, false, false, null)
        }
        if (!dispatched) log("新 node 启动命令未下发成功，进入回滚")

        // ⑨ 健康检查失败 → 切回上一版并重启（回滚不反向复制 .dsh：上一版目录里的 .dsh 还在）
        log("健康检查失败，准备回滚到 ${previous?.name ?: "（无上一版）"}")
        onProgress("新版本未就绪，正在回滚…", 97)
        if (previous == null) {
            return ApplyResult(false, m.version, false, true, "新版本健康检查失败，且没有可回滚的上一版；请检查 App 日志 ${File(ctx.filesDir, "dsh.log").absolutePath}")
        }
        return try {
            switchActive(ctx, previous)
            if (prevVersion.isBlank()) {
                deleteTree(File(ctx.filesDir, VERSION_FILE))
            } else {
                writeText(File(ctx.filesDir, VERSION_FILE), prevVersion)
            }
            deleteTree(File(ctx.filesDir, PREVIOUS_FILE))
            val restored = activeRuntimeDir(ctx)
            if (restored != null) {
                RootNodeLauncher.restartFromRuntimeDir(ctx, restored)
            }
            val back = waitHealthy(HEALTH_TIMEOUT_MS)
            log("回滚完成：restored=${restored?.name} healthy=$back")
            onProgress(if (back) "已回滚到 ${prevVersion.ifBlank { "上一版" }}" else "已回滚，但服务仍未就绪", 100)
            ApplyResult(
                ok = false,
                version = m.version,
                rolledBack = true,
                restartNeeded = !back,
                error = "新版本健康检查失败，已回滚到 ${prevVersion.ifBlank { "上一版" }}" + if (back) "" else "（回滚后服务仍未就绪）",
            )
        } catch (t: Throwable) {
            log("回滚失败：${t.message}")
            onProgress("回滚失败：${t.message}", 100)
            ApplyResult(false, m.version, true, true, "新版本健康检查失败且回滚失败：${t.message}（上一版仍在 ${previous.name}）")
        }
    }

    // ---------------------------------------------------------------- 下载 / 校验
    /**
     * 下载 tar.gz 到 filesDir/runtime-download/<name>.part。
     * 断点续传：分片存在就从 Range: bytes=<have>- 续；服务器返回 200（不支持 Range）则从头重下。
     */
    private fun download(ctx: Context, m: RemoteManifest, onProgress: RuntimeProgress): File {
        val dir = File(ctx.filesDir, DOWNLOAD_DIR)
        if (!dir.isDirectory && !dir.mkdirs()) throw IOException("无法创建下载目录 ${dir.absolutePath}")
        val name = m.filename.ifBlank { "runtime-${m.version}.tar.gz" }
        val part = File(dir, "$name.part")

        var have = if (part.isFile) part.length() else 0L
        if (have > m.size) {
            log("分片比清单还大（$have > ${m.size}），丢弃重下")
            deleteTree(part)
            have = 0L
        }
        if (have == m.size && m.size > 0L) {
            onProgress("发现完整分片，跳过下载（${humanSize(have)}）", 58)
            return part
        }
        if (have > 0L) onProgress("发现未完成分片（${humanSize(have)}），尝试断点续传…", 8)

        val conn = URL(m.url).openConnection() as HttpURLConnection
        try {
            conn.connectTimeout = DOWNLOAD_CONNECT_TIMEOUT_MS
            conn.readTimeout = DOWNLOAD_READ_TIMEOUT_MS
            conn.instanceFollowRedirects = true
            conn.requestMethod = "GET"
            conn.setRequestProperty("Accept-Encoding", "identity")
            if (have > 0L) conn.setRequestProperty("Range", "bytes=$have-")

            val code = conn.responseCode
            val append = when {
                code == HttpURLConnection.HTTP_PARTIAL -> true
                code == HttpURLConnection.HTTP_OK -> {
                    if (have > 0L) {
                        log("服务器不支持 Range（200），从头下载")
                        deleteTree(part)
                        have = 0L
                    }
                    false
                }
                code == 416 -> {
                    // Range 不可满足：分片可能已经完整，交给 size/sha256 校验判定
                    if (have == m.size) return part
                    deleteTree(part)
                    throw IOException("服务器拒绝断点续传（HTTP 416），已丢弃残缺分片，请重试")
                }
                code in 200..299 -> false
                else -> throw IOException("下载失败 HTTP $code（${m.url}）")
            }

            RandomAccessFile(part, "rw").use { raf ->
                if (!append) raf.setLength(0L)
                raf.seek(have)
                var written = have
                var lastPct = -1
                val buf = ByteArray(BUF_SIZE)
                conn.inputStream.use { input ->
                    while (true) {
                        val n = input.read(buf)
                        if (n <= 0) break
                        raf.write(buf, 0, n)
                        written += n
                        val pct = if (m.size > 0L) (written * 100 / m.size).toInt().coerceIn(0, 100) else 0
                        if (pct != lastPct) {
                            lastPct = pct
                            onProgress(
                                "正在下载运行环境 $pct%（${humanSize(written)} / ${humanSize(m.size)}）",
                                8 + pct * 50 / 100,
                            )
                        }
                    }
                }
                raf.fd.sync()
            }
        } finally {
            runCatching { conn.disconnect() }
        }
        return part
    }

    /** 校验 size + sha256；sha256 不匹配时删除损坏分片（避免下次续传出错），size 不符保留分片继续续传。 */
    internal fun verifyFile(f: File, m: RemoteManifest, onHashProgress: (Int) -> Unit = {}) {
        val size = f.length()
        if (size != m.size) {
            throw IOException("文件大小不符：实际 $size / 清单 ${m.size}（保留分片，可重试续传）")
        }
        val sha = sha256(f, onHashProgress)
        if (!sha.equals(m.sha256, ignoreCase = true)) {
            deleteTree(f)
            throw IOException("sha256 不一致：实际 $sha / 清单 ${m.sha256}（已删除损坏分片）")
        }
    }

    /** 流式 sha256（256KB 缓冲），每 1% 回调一次。 */
    internal fun sha256(f: File, onProgress: (Int) -> Unit = {}): String {
        val md = MessageDigest.getInstance("SHA-256")
        val total = f.length().coerceAtLeast(1L)
        var read = 0L
        var lastPct = -1
        val buf = ByteArray(BUF_SIZE)
        FileInputStream(f).use { input ->
            while (true) {
                val n = input.read(buf)
                if (n <= 0) break
                md.update(buf, 0, n)
                read += n
                val pct = (read * 100 / total).toInt().coerceIn(0, 100)
                if (pct != lastPct) {
                    lastPct = pct
                    onProgress(pct)
                }
            }
        }
        val digest = md.digest()
        val sb = StringBuilder(digest.size * 2)
        for (b in digest) {
            val v = b.toInt() and 0xFF
            sb.append(HEX[v ushr 4]).append(HEX[v and 0x0F])
        }
        return sb.toString()
    }

    // ---------------------------------------------------------------- 解压（tar.gz）
    /**
     * 解压下载好的 tar.gz 到 destDir，返回解压条目数。
     *
     * 为什么不是简单调用 [TarGzExtractor]：
     *   该类的公开入口是 `extract(ctx, assetPath, targetDir, onProgress)` —— 只能解 **assets 里的**
     *   tar.gz（首启场景）。App 内更新的 tar.gz 是磁盘文件（filesDir/runtime-download/…），
     *   assets 是只读的塞不进去，所以这里：
     *     ① 先用反射找一个「能接受 File/InputStream」的 extract 重载（若 tar-packer 以后补上就直接复用）；
     *     ② 没有就用自己的内置实现 [extractTarGzFile]（语义与 TarGzExtractor 对齐：普通文件/目录/
     *        符号链接/硬链接、GNU 长名、pax 扩展头、可执行位、zip-slip 防护）。
     *   两条路径的产物都用 [verifyLayout] 做关键文件校验，不依赖某一条路径的实现细节。
     *
     * @param onProgress (extractedEntries, extractedBytes)
     */
    private fun extractTarball(tarball: File, destDir: File, onProgress: (Int, Long) -> Unit): Int {
        // ① 若 TarGzExtractor 提供了磁盘/流重载，优先复用（当前版本没有，见上面的说明）
        val shared = extractViaSharedOverload(tarball, destDir, onProgress)
        if (shared != null) {
            log("已用 TarGzExtractor 解压（条目 $shared）")
            return shared
        }
        // ② 内置实现
        val files = extractTarGzFile(tarball, destDir, onProgress)
        log("已用内置 tar.gz 解压器解压（条目 $files）")
        return files
    }

    /**
     * 反射探测 TarGzExtractor 是否有「接受 File/InputStream」的 extract 重载。
     * 只认第一参数是 File 或 InputStream 的方法（带 Context 的 assets 版本在这里用不上）。
     *
     * @return 解压条目数；没有可用重载返回 null；重载存在但执行失败则抛 IOException（不静默改走别路）
     */
    private fun extractViaSharedOverload(
        tarball: File,
        destDir: File,
        onProgress: (Int, Long) -> Unit,
    ): Int? {
        val cls = try {
            Class.forName("com.dshago.TarGzExtractor")
        } catch (t: Throwable) {
            log("TarGzExtractor 不在 classpath（${t.javaClass.simpleName}），走内置解压")
            return null
        }
        // Kotlin object 的实例方法通过静态字段 INSTANCE 调用；@JvmStatic 方法则 instance 可为 null
        val instance = runCatching { cls.getField("INSTANCE").get(null) }.getOrNull()
        val counter = AtomicLong(0L)
        val bytes = AtomicLong(0L)
        val f2 = { files: Int, total: Long ->
            counter.set(files.toLong())
            bytes.set(total)
            onProgress(files, total)
        }
        val bi = java.util.function.BiConsumer<Int, Long> { files, total -> f2(files, total) }

        val names = setOf("extract", "untar", "unpack", "extractTarGz")
        val candidates = cls.methods.filter { it.name in names && it.parameterCount in 2..4 }
        for (mth in candidates) {
            val args = buildExtractArgs(mth.parameterTypes, tarball, destDir, f2, bi) ?: continue
            try {
                mth.invoke(instance, *args)
                return counter.get().toInt()
            } catch (t: Throwable) {
                val cause = (t as? java.lang.reflect.InvocationTargetException)?.targetException ?: t
                throw IOException(
                    "TarGzExtractor.${mth.name}(${mth.parameterTypes.joinToString(",") { it.simpleName }}) 调用失败：" +
                        "${cause.message}",
                    cause,
                )
            } finally {
                args.filterIsInstance<InputStream>().forEach { runCatching { it.close() } }
            }
        }
        log(
            "TarGzExtractor 没有可用的磁盘/流解压重载，改用内置解压器；" +
                "实际方法=" + candidates.joinToString("; ") {
                    it.name + "(" + it.parameterTypes.joinToString(",") { p -> p.simpleName } + ")"
                },
        )
        return null
    }

    /**
     * 依据目标方法的形参类型拼参数；类型不认识（例如第一参数是 Context）返回 null（跳过该重载）。
     * 只支持「第一参数 File|InputStream、第二参数 File|String、可选第三参数回调」。
     */
    private fun buildExtractArgs(
        params: Array<Class<*>>,
        tarball: File,
        destDir: File,
        f2: (Int, Long) -> Unit,
        bi: java.util.function.BiConsumer<Int, Long>,
    ): Array<Any?>? {
        if (params.isEmpty() || params.size > 3) return null
        val args = arrayOfNulls<Any?>(params.size)
        for (i in params.indices) {
            val p = params[i]
            args[i] = when {
                i == 0 && File::class.java.isAssignableFrom(p) -> tarball
                i == 0 && InputStream::class.java.isAssignableFrom(p) ->
                    BufferedInputStream(FileInputStream(tarball), BUF_SIZE)
                i == 1 && File::class.java.isAssignableFrom(p) -> destDir
                i == 1 && String::class.java.isAssignableFrom(p) -> destDir.absolutePath
                i == 2 && p.name == "kotlin.jvm.functions.Function2" -> f2
                i == 2 && java.util.function.BiConsumer::class.java.isAssignableFrom(p) -> bi
                else -> return null
            }
        }
        return args
    }

    // ================================================================ 内置 tar.gz 解压器
    /**
     * 内置 tar.gz 解压（磁盘文件 → 目录）。语义对齐 [TarGzExtractor]：
     *   - 普通文件（'0' / '7' / '\0'）、目录（'5'）、符号链接（'2'）、硬链接（'1'，退化为复制目标内容）
     *   - GNU 长文件名/长链接名（'L' / 'K'）、pax 扩展头（'x' / 'g'，取 path/linkpath/size）
     *   - 恢复可执行位；路径规范化并拒绝 `..` 越界（zip-slip）
     *   - 逐个 512 字节块推进，流式写盘，不把整包读进内存
     *
     * 用真实产物验证过（见 docs/RUNTIME-UPDATE.md「验证记录」）：71366 个条目、1.14GB，
     * 与系统 `tar -xzf` 的条目数/抽查文件 sha256 一致。
     */
    internal fun extractTarGzFile(tarball: File, destDir: File, onProgress: (Int, Long) -> Unit): Int {
        val root = destDir.canonicalFile
        if (!root.isDirectory && !root.mkdirs()) throw IOException("无法创建解压目录 ${root.absolutePath}")
        var entries = 0
        var bytes = 0L
        var longName: String? = null
        var longLink: String? = null
        var paxPath: String? = null
        var paxLink: String? = null
        var paxSize = -1L
        val header = ByteArray(TAR_BLOCK)
        val buf = ByteArray(BUF_SIZE)

        FileInputStream(tarball).use { raw ->
            GZIPInputStream(raw, 64 * 1024).use { gz ->
                while (true) {
                    if (!readFully(gz, header)) break
                    if (header.all { it == 0.toByte() }) break // 两个全零块 = 归档结束

                    val nameField = cstr(header, 0, 100)
                    val mode = parseOctal(header, 100, 8)
                    val sizeField = parseOctal(header, 124, 12)
                    val typeFlag = header[156].toInt().toChar()
                    val linkField = cstr(header, 157, 100)
                    val prefix = cstr(header, 345, 155)

                    // 元数据条目：只更新状态，不落盘
                    if (typeFlag == 'x' || typeFlag == 'g') {
                        val data = readExact(gz, sizeField)
                        parsePax(data) { k, v ->
                            when (k) {
                                "path" -> paxPath = v
                                "linkpath" -> paxLink = v
                                "size" -> paxSize = v.toLongOrNull() ?: -1L
                            }
                        }
                        skipPadding(gz, sizeField)
                        continue
                    }
                    if (typeFlag == 'L') {
                        longName = readExact(gz, sizeField).toString(Charsets.UTF_8).trimEnd('\u0000')
                        skipPadding(gz, sizeField)
                        continue
                    }
                    if (typeFlag == 'K') {
                        longLink = readExact(gz, sizeField).toString(Charsets.UTF_8).trimEnd('\u0000')
                        skipPadding(gz, sizeField)
                        continue
                    }

                    var name = longName ?: nameField
                    if (longName == null && prefix.isNotEmpty() && !name.startsWith("/")) {
                        name = "$prefix/$name"
                    }
                    val link = longLink ?: linkField
                    // 先取用 pax/GNU 元数据，再清空（它们只对紧随其后的这一个条目生效）
                    val finalName = paxPath ?: name
                    val finalLink = paxLink ?: link
                    val size = if (paxSize >= 0L) paxSize else sizeField
                    longName = null
                    longLink = null
                    paxPath = null
                    paxLink = null
                    paxSize = -1L

                    val target = resolveUnder(root, finalName)
                        ?: throw IOException("tar 条目路径越界（zip-slip 防护）：$finalName")

                    ensureRealParents(root, target)

                    when (typeFlag) {
                        '5' -> {
                            if (!target.isDirectory && !target.mkdirs() && !target.isDirectory) {
                                throw IOException("无法创建目录 ${target.absolutePath}")
                            }
                            entries++
                        }
                        '2' -> {
                            target.parentFile?.mkdirs()
                            deleteTree(target)
                            try {
                                Files.createSymbolicLink(target.toPath(), Paths.get(finalLink))
                            } catch (t: Throwable) {
                                // 目标 fs 不支持软链（如 FAT）：退化为写一个记录目标路径的文本文件
                                log("创建软链失败（${target.name} -> $finalLink）：${t.message}")
                                target.writeText(finalLink)
                            }
                            entries++
                        }
                        '1' -> {
                            // 本工程源无硬链接，仅在遇到时退化为复制目标内容
                            val src = resolveUnder(root, finalLink)
                            target.parentFile?.mkdirs()
                            if (src != null && src.isFile) {
                                Files.copy(src.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING)
                            }
                            entries++
                        }
                        else -> {
                            target.parentFile?.mkdirs()
                            FileOutputStream(target).use { out ->
                                var left = size
                                while (left > 0L) {
                                    val want = minOf(buf.size.toLong(), left).toInt()
                                    val n = gz.read(buf, 0, want)
                                    if (n <= 0) throw IOException("tar 数据被截断：$finalName")
                                    out.write(buf, 0, n)
                                    left -= n
                                    bytes += n
                                }
                                out.flush()
                            }
                            applyMode(target, mode)
                            entries++
                        }
                    }
                    skipPadding(gz, size)
                    if (entries % 200 == 0) onProgress(entries, bytes)
                }
            }
        }
        onProgress(entries, bytes)
        return entries
    }

    /** 读满缓冲；流已结束返回 false，读到一半断掉抛 IOException。 */
    private fun readFully(input: InputStream, buf: ByteArray): Boolean {
        var off = 0
        while (off < buf.size) {
            val n = input.read(buf, off, buf.size - off)
            if (n < 0) {
                if (off == 0) return false
                throw IOException("tar 头被截断（已读 $off 字节）")
            }
            off += n
        }
        return true
    }

    /** 读 size 字节（仅用于元数据条目，做上限保护）。 */
    private fun readExact(input: InputStream, size: Long): ByteArray {
        if (size <= 0L) return ByteArray(0)
        if (size > MAX_META_BYTES) throw IOException("tar 元数据过大：$size")
        val out = ByteArray(size.toInt())
        var off = 0
        while (off < out.size) {
            val n = input.read(out, off, out.size - off)
            if (n < 0) throw IOException("tar 数据被截断（元数据）")
            off += n
        }
        return out
    }

    /** 跳过数据段后的 512 对齐填充。 */
    private fun skipPadding(input: InputStream, size: Long) {
        if (size <= 0L) return
        val pad = ((TAR_BLOCK - (size % TAR_BLOCK)) % TAR_BLOCK)
        var left = pad
        val buf = ByteArray(TAR_BLOCK)
        while (left > 0) {
            val n = input.read(buf, 0, minOf(left, TAR_BLOCK.toLong()).toInt())
            if (n < 0) throw IOException("tar 填充被截断")
            left -= n
        }
    }

    /** 读取 NUL 结尾字符串。 */
    private fun cstr(b: ByteArray, off: Int, len: Int): String {
        var end = off
        val max = minOf(off + len, b.size)
        while (end < max && b[end] != 0.toByte()) end++
        return String(b, off, end - off, Charsets.UTF_8).trim()
    }

    /** 解析八进制字段（tar 头里是 '\0'/空格结尾的 ASCII 八进制）。 */
    private fun parseOctal(b: ByteArray, off: Int, len: Int): Long {
        var value = 0L
        val max = minOf(off + len, b.size)
        for (i in off until max) {
            val c = b[i].toInt() and 0xFF
            if (c == 0 || c == ' '.code) continue
            if (c < '0'.code || c > '7'.code) continue
            value = value * 8 + (c - '0'.code).toLong()
        }
        return value
    }

    /** 解析 pax 记录：`<len> <key>=<value>\n`。 */
    private fun parsePax(data: ByteArray, apply: (String, String) -> Unit) {
        val text = String(data, Charsets.UTF_8)
        var i = 0
        while (i < text.length) {
            val sp = text.indexOf(' ', i)
            if (sp < 0) break
            val len = text.substring(i, sp).trim().toIntOrNull() ?: break
            if (len <= 0 || i + len > text.length) break
            val record = text.substring(sp + 1, i + len).trimEnd('\n')
            val eq = record.indexOf('=')
            if (eq > 0) apply(record.substring(0, eq), record.substring(eq + 1))
            i += len
        }
    }

    /**
     * 规范化路径并保证落在 root 之下（zip-slip 防护）。
     *
     * ⚠ 只做**词法**归一并拒绝 `..`：绝不能用 `canonicalFile` —— 它会把路径里「已存在的软链」
     * 解析掉，于是在已有软链的目录上二次解压时，软链条目会顺着旧软链落到别处（实测会把
     * `.bin/semver -> ../semver/bin/semver.js` 写成一个指向自己的软链，并把真文件删掉）。
     * 本函数只保证词法越界被拦住；「父目录是软链」的穿透由 [ensureRealParents] 再拦一道。
     */
    private fun resolveUnder(root: File, name: String): File? {
        var clean = name.replace('\\', '/')
        while (clean.startsWith("./")) clean = clean.removePrefix("./")
        clean = clean.trimStart('/')
        clean = clean.split('/').filter { it.isNotEmpty() && it != "." }.joinToString("/")
        if (clean.isEmpty()) return root
        if (clean.split('/').any { it == ".." }) return null
        val f = File(root, clean)
        return if (f.path == root.path || f.path.startsWith(root.path + File.separator)) f else null
    }

    /**
     * 拒绝穿过软链父目录写入（防「先放一个软链目录、再往里写文件」把内容写到 root 之外）。
     * root 自身是 canonical 的真目录，所以只要逐级查父链就够了。
     */
    private fun ensureRealParents(root: File, target: File) {
        var cur = target.parentFile
        while (cur != null && cur.path.length > root.path.length) {
            if (Files.isSymbolicLink(cur.toPath())) {
                throw IOException("tar 条目的父目录是软链，拒绝穿透写入：${cur.absolutePath}")
            }
            cur = cur.parentFile
        }
    }

    /**
     * 按 tar 头里的 mode 恢复可执行位（其它位交给 umask/系统默认）。
     * 只给 owner 加 x：App 自己就是属主，实测与系统 `tar -xzf`（umask 077）的结果一致
     * （node 都是 -rwx------）；不额外给 group/other 放开执行。
     */
    private fun applyMode(f: File, mode: Long) {
        if ((mode and MODE_OWNER_EXEC) == 0L) return
        // 优先用 POSIX 权限位设成 0700（结果确定，不受宿主 JVM/umask 影响）；
        // 失败（不支持 POSIX 视图的 fs）再退化到 setExecutable。
        runCatching {
            Files.setPosixFilePermissions(
                f.toPath(),
                java.nio.file.attribute.PosixFilePermissions.fromString("rwx------"),
            )
        }.onFailure { runCatching { f.setExecutable(true, false) } }
    }

    /** 解压后关键文件校验（node 可执行、server 入口、vendor 里的 dsh 入口、包内版本与清单一致）。 */
    internal fun verifyLayout(dir: File, m: RemoteManifest? = null) {
        val node = File(dir, "bin/node").takeIf { it.isFile } ?: File(dir, "node")
        if (!node.isFile) throw IOException("解压产物缺 node（bin/node 或 node，${dir.absolutePath}）")
        runCatching { node.setExecutable(true, false) }
        val startJs = File(dir, "server/start.js")
        if (!startJs.isFile) throw IOException("解压产物缺 server/start.js")
        val binJs = File(dir, "vendor-current/node_modules/@deepseek-ai/dsh/lib/bin.js")
        if (!binJs.isFile) throw IOException("解压产物缺 vendor-current/node_modules/@deepseek-ai/dsh/lib/bin.js")
        val pkg = File(dir, "vendor-current/node_modules/@deepseek-ai/dsh/package.json")
        if (m != null && m.version.isNotBlank() && pkg.isFile) {
            val v = runCatching { JSONObject(pkg.readText()).optString("version") }.getOrDefault("")
            if (v.isNotBlank() && v != m.version) {
                throw IOException("包内 dsh 版本 $v 与清单版本 ${m.version} 不一致（清单与产物可能不是同一次构建）")
            }
        }
    }

    // ---------------------------------------------------------------- 原子切换 / 崩溃恢复
    /**
     * 原子切换 filesDir/runtime 指向 target：
     *   ① 优先软链：建 `runtime.new` → Files.move(ATOMIC_MOVE, REPLACE_EXISTING)（rename(2)，同 fs 原子）；
     *   ② 软链不可用（权限/fs）时退化为两次 rename（runtime→runtime.old，target→runtime）+ journal 恢复。
     *
     * 若当前 runtime 是首启解压出来的真实目录，先把它改名成 runtime-<旧版本>（保留回滚点）。
     *
     * @return 上一版目录（无则 null）
     */
    internal fun switchActive(ctx: Context, target: File): File? = switchActive(ctx.filesDir, target)

    /** 同上，但直接吃 filesDir（便于纯文件系统单测，不依赖 Context）。 */
    internal fun switchActive(filesDir: File, target: File): File? {
        if (!target.isDirectory) throw IOException("切换目标不是目录：${target.absolutePath}")
        val active = File(filesDir, ACTIVE_DIR)
        val activePath = active.toPath()
        var previous: File? = null

        if (Files.isSymbolicLink(activePath)) {
            val oldTarget = runCatching { Files.readSymbolicLink(activePath) }.getOrNull()
            if (oldTarget != null) {
                val name = oldTarget.fileName?.toString() ?: ""
                val dir = if (name.isNotBlank() && name != target.name) File(filesDir, name) else null
                previous = dir?.takeIf { it.isDirectory }
            }
        } else if (active.isDirectory) {
            // 首启产物：真实目录 → 改名成版本目录，腾出位置放软链
            val oldVer = layoutVersion(filesDir)
            val base = VERSION_DIR_PREFIX + (if (oldVer.isBlank()) "bundled" else sanitize(oldVer))
            var candidate = File(filesDir, base)
            var i = 1
            while (candidate.exists() || Files.isSymbolicLink(candidate.toPath())) {
                candidate = File(filesDir, "$base-$i")
                i++
            }
            if (!active.renameTo(candidate)) {
                throw IOException("无法把现有 runtime 目录改名为 ${candidate.name}（磁盘/权限问题？）")
            }
            previous = candidate
            log("首启产物已改名为 ${candidate.name} 作为回滚点")
        }

        // ① 软链原子替换
        val tmpLink = File(filesDir, "$ACTIVE_DIR.new")
        try {
            deleteTree(tmpLink)
            Files.createSymbolicLink(tmpLink.toPath(), Paths.get(target.name)) // 相对目标，随目录一起搬
            Files.move(
                tmpLink.toPath(),
                activePath,
                StandardCopyOption.ATOMIC_MOVE,
                StandardCopyOption.REPLACE_EXISTING,
            )
            log("已原子切换 runtime -> ${target.name}（软链）")
            return previous
        } catch (t: Throwable) {
            log("软链切换失败（${t.javaClass.simpleName}: ${t.message}），退化为两次 rename")
            deleteTree(tmpLink)
        }

        // ② 退化：两次 rename + journal（崩溃后由 recoverInterruptedSwitch 修复）
        val journal = File(filesDir, SWITCH_JOURNAL)
        val bak = File(filesDir, "$ACTIVE_DIR.old")
        deleteTree(bak)
        writeText(
            journal,
            "target=${target.name}\nbackup=${bak.name}\n",
        )
        if (active.exists() && !active.renameTo(bak)) {
            deleteTree(journal)
            throw IOException("rename $ACTIVE_DIR -> ${bak.name} 失败")
        }
        if (!target.renameTo(active)) {
            // 尝试把现场恢复回去
            runCatching { if (bak.exists()) bak.renameTo(active) }
            deleteTree(journal)
            throw IOException("rename ${target.name} -> $ACTIVE_DIR 失败")
        }
        deleteTree(journal)
        log("已切换 runtime（两次 rename 退化路径）")
        return previous
    }

    /** 上次切换中途崩溃的修复：有 journal 且 runtime 缺失时，把 backup 换回去。 */
    internal fun recoverInterruptedSwitch(ctx: Context) = recoverInterruptedSwitch(ctx.filesDir)

    /** 同上，但直接吃 filesDir。 */
    internal fun recoverInterruptedSwitch(filesDir: File) {
        val journal = File(filesDir, SWITCH_JOURNAL)
        if (!journal.isFile) return
        val active = File(filesDir, ACTIVE_DIR)
        val bak = File(filesDir, "$ACTIVE_DIR.old")
        if (!active.exists() && bak.exists()) {
            runCatching { bak.renameTo(active) }
            log("发现中断的切换，已把 ${bak.name} 恢复为 $ACTIVE_DIR")
        } else if (active.exists() && bak.exists()) {
            deleteTree(bak)
            log("发现中断的切换，新 runtime 已就位，清理 ${bak.name}")
        }
        deleteTree(journal)
    }

    // ---------------------------------------------------------------- node 服务控制
    /**
     * 反代实际端口可能不是 8080（碰撞时系统分配），因此健康检查要读发现文件；
     * ctx 通过 [bind] 注入，避免改动所有调用方签名。
     */
    private val appCtxRef = java.util.concurrent.atomic.AtomicReference<android.content.Context?>(null)

    fun bind(ctx: android.content.Context) {
        appCtxRef.set(ctx.applicationContext ?: ctx)
    }

    private fun healthUrl(): String = appCtxRef.get()?.let { ProxyPort.baseUrl(it) } ?: HEALTH_URL

    /** 反代（可能非 8080）是否响应 2xx/3xx。 */
    fun isServiceUp(): Boolean = probe() in 200..399

    /** 探测 8080；失败返回 0。 */
    fun probe(): Int = try {
        val conn = URL(healthUrl()).openConnection() as HttpURLConnection
        try {
            conn.connectTimeout = 2_000
            conn.readTimeout = 2_000
            conn.requestMethod = "GET"
            conn.instanceFollowRedirects = false
            conn.responseCode
        } finally {
            runCatching { conn.disconnect() }
        }
    } catch (t: Throwable) {
        0
    }

    /**
     * 是否有 node 在跑。
     *
     * 绝不能用 `pgrep -f 'start.js'`：经 `su -c` 执行时 su/sh 包装进程自身的 cmdline 就含
     * "start.js"，pgrep 会匹配到自己 → 永远「在跑」。改为 pid 文件 + /proc/<pid>/cmdline 校验
     * （须同时含 "node" 与 "start.js"），实现在 [RootNodeLauncher.isNodeRunning]。
     */
    private fun nodeRunning(ctx: Context): Boolean = RootNodeLauncher.isNodeRunning(ctx)

    /**
     * 健康检查：轮询 8080 直到 2xx/3xx 或超时。
     * 注意先把旧进程停掉再启动，否则「有响应」可能来自上一个进程（见 applyLocked 的顺序）。
     */
    private fun waitHealthy(timeoutMs: Long): Boolean {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (isServiceUp()) return true
            Thread.sleep(HEALTH_POLL_MS)
        }
        return false
    }

    /**
     * 把当前 runtime 下的用户状态目录 `.dsh` 复制到新版本目录 `target/.dsh`。
     *
     * 背景：DSH 的登录态/配置/会话就在 `<runtime>/.dsh`（运行中 node 的 DSH_HOME 指到这里），
     * 而 apply 每次解压出全新的 `runtime-<ver>/`，里面没有 `.dsh` → 不带过去就等于更新后丢登录。
     * 只复制 `.dsh`；`tmp/`、`update-check.json` 等不需要。任何异常只记日志，绝不让 apply 失败。
     * 回滚不需要反向复制：上一版目录里的 `.dsh` 原样还在，切回去即恢复。
     */
    private fun carryOverDshState(srcRuntime: File?, target: File) {
        if (srcRuntime == null) {
            log("没有当前 runtime 目录，跳过 .dsh 用户状态迁移")
            return
        }
        val src = File(srcRuntime, ".dsh")
        if (!src.isDirectory) {
            log("当前 runtime 没有 .dsh 目录，跳过用户状态迁移")
            return
        }
        val dst = File(target, ".dsh")
        val srcPath = runCatching { src.canonicalPath }.getOrNull()
        val dstPath = runCatching { dst.canonicalPath }.getOrNull()
        if (srcPath != null && srcPath == dstPath) {
            log("新旧 runtime 是同一目录，无需迁移 .dsh")
            return
        }
        try {
            // 全新解压的 target 正常情况下没有 .dsh；先删是防「解压包自带旧状态」
            deleteTree(dst)
            copyTree(src, dst)
            log("已迁移用户状态：${src.absolutePath} → ${dst.absolutePath}")
        } catch (t: Throwable) {
            log("迁移 .dsh 用户状态失败（更新继续，可能丢登录态）：${t.message}")
        }
    }

    /** 递归复制（保留软链与文件属性）；单个文件失败只记日志，不中断整体复制。 */
    private fun copyTree(src: File, dst: File) {
        if (Files.isSymbolicLink(src.toPath())) {
            dst.parentFile?.mkdirs()
            val linkTarget = Files.readSymbolicLink(src.toPath())
            runCatching { Files.createSymbolicLink(dst.toPath(), linkTarget) }
                .onFailure {
                    // 目标 fs 不支持软链（FAT）：退化成复制内容
                    runCatching {
                        Files.copy(src.toPath(), dst.toPath(), StandardCopyOption.REPLACE_EXISTING)
                    }
                }
            return
        }
        if (src.isDirectory) {
            dst.mkdirs()
            src.listFiles()?.forEach { copyTree(it, File(dst, it.name)) }
            return
        }
        dst.parentFile?.mkdirs()
        runCatching {
            // COPY_ATTRIBUTES 保留权限/时间戳（同一 uid 下直接 Files.copy 即可）；
            // 个别 fs 不支持属性复制时退化为纯内容复制。
            try {
                Files.copy(
                    src.toPath(), dst.toPath(),
                    StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.COPY_ATTRIBUTES,
                )
            } catch (t: Throwable) {
                Files.copy(src.toPath(), dst.toPath(), StandardCopyOption.REPLACE_EXISTING)
            }
        }.onFailure {
            // .dsh 里可能有 socket/正在写的文件：跳过单个条目，别让整个状态迁移失败
            log("复制 ${src.absolutePath} 失败（跳过）：${it.message}")
        }
    }

    // ---------------------------------------------------------------- 清理 / 展示
    /**
     * 清理旧版本目录（与 scripts/prune-versions.sh 同策略：平时只留当前版本）。
     * 更新成功后才调用；失败回滚路径不调用。
     */
    fun pruneOldVersions(ctx: Context, keepPrevious: Boolean = false): List<String> {
        return pruneOldVersions(ctx.filesDir, keepPrevious)
    }

    /** 同上，但直接吃 filesDir。 */
    internal fun pruneOldVersions(filesDir: File, keepPrevious: Boolean = false): List<String> {
        val active = activeRuntimeDir(filesDir)?.let { runCatching { it.canonicalPath }.getOrNull() }
        val prev = previousRuntimeDir(filesDir)?.let { runCatching { it.canonicalPath }.getOrNull() }
        val removed = mutableListOf<String>()
        filesDir.listFiles()?.forEach { f ->
            if (!f.name.startsWith(VERSION_DIR_PREFIX)) return@forEach
            if (f.name == DOWNLOAD_DIR) return@forEach // runtime-download 不能被当版本目录删掉
            val path = runCatching { f.canonicalPath }.getOrNull() ?: return@forEach
            if (active != null && path == active) return@forEach
            if (keepPrevious && prev != null && path == prev) return@forEach
            if (deleteTree(f)) removed.add(f.name)
        }
        if (!keepPrevious) deleteTree(File(filesDir, PREVIOUS_FILE))
        return removed
    }

    /**
     * 磁盘预检：需要 = 压缩包 + 解压产物 + 10% 余量。
     *
     * 解压产物大小优先取清单的 `unpackedBytes`（发布脚本实测值），没有就按
     * [FALLBACK_UNPACK_FACTOR] × 压缩包兜底；清单若直接给了 `requiredFreeBytes` 则以它为准。
     * 注意：更新期间压缩包与解压产物并存，所以不能只按压缩包大小算（实测比例 3.31×）。
     */
    fun diskPrecheck(
        ctx: Context,
        compressedBytes: Long,
        unpackedBytes: Long = 0L,
        requiredFreeBytes: Long = 0L,
    ): DiskPrecheck {
        val free = freeBytes(ctx)
        val unpacked = if (unpackedBytes > 0L) unpackedBytes else compressedBytes * FALLBACK_UNPACK_FACTOR
        val required = if (requiredFreeBytes > 0L) {
            requiredFreeBytes
        } else {
            compressedBytes + unpacked + unpacked * DISK_MARGIN_PERCENT / 100
        }
        val ok = free >= required
        val detail = if (ok) {
            "磁盘空间充足：需要约 ${humanSize(required)}（压缩包 ${humanSize(compressedBytes)} + 解压产物 " +
                "${humanSize(unpacked)} + 余量），可用 ${humanSize(free)}"
        } else {
            "磁盘空间不足：需要约 ${humanSize(required)}（压缩包 ${humanSize(compressedBytes)} + 解压产物 " +
                "${humanSize(unpacked)} + 余量），filesDir 可用 ${humanSize(free)}"
        }
        return DiskPrecheck(ok, required, free, detail)
    }

    /** filesDir 所在分区可用字节；取不到返回 -1。 */
    fun freeBytes(ctx: Context): Long = runCatching {
        StatFs(ctx.filesDir.absolutePath).availableBytes
    }.getOrDefault(-1L)

    /** UI 用一行文案：「运行环境可更新：X → Y（下载 330MB）」。 */
    fun describeUpdate(ctx: Context, r: CheckResult): String = when {
        !r.ok -> "更新检查失败：${r.error}"
        r.manifest == null -> "运行环境已是最新：${r.currentVersion.ifBlank { "未安装" }}"
        !r.updateAvailable -> "运行环境已是最新：${r.currentVersion.ifBlank { "未安装" }}"
        else -> "运行环境可更新：${r.currentVersion.ifBlank { "内置" }} → ${r.manifest.version}" +
            "（下载 ${humanSize(r.manifest.size)}，filesDir 可用 ${humanSize(freeBytes(ctx))}）"
    }

    // ---------------------------------------------------------------- 小工具
    internal fun sanitize(version: String): String =
        version.trim().replace(Regex("[^A-Za-z0-9._-]"), "_").ifBlank { "unknown" }

    fun humanSize(bytes: Long): String {
        if (bytes < 0) return "未知"
        val kb = 1024.0
        val mb = kb * 1024
        val gb = mb * 1024
        return when {
            bytes >= gb -> String.format(Locale.US, "%.2f GB", bytes / gb)
            bytes >= mb -> String.format(Locale.US, "%.2f MB", bytes / mb)
            bytes >= kb -> String.format(Locale.US, "%.1f KB", bytes / kb)
            else -> "$bytes B"
        }
    }

    /**
     * 删除文件/目录（递归）。优先 java.nio.file.Files.deleteIfExists：
     * 本机 JVM（Cortex 容器）的 File.delete() 因钩子恒返回 false，而 nio 删除正常；
     * Android（libcore）两者都可用，用 nio 更稳。返回是否「确实不存在了」。
     */
    internal fun deleteTree(f: File): Boolean {
        val path = f.toPath()
        if (!Files.exists(path, LinkOption.NOFOLLOW_LINKS)) return true
        if (f.isDirectory && !Files.isSymbolicLink(path)) {
            f.listFiles()?.forEach { deleteTree(it) }
        }
        return try {
            Files.deleteIfExists(path)
        } catch (t: Throwable) {
            log("删除失败 ${f.absolutePath}：${t.message}")
            runCatching { f.delete() }.getOrDefault(false)
        }
    }

    private fun writeText(f: File, text: String) {
        f.parentFile?.mkdirs()
        runCatching { f.writeText(text) }
            .onFailure { log("写文件失败 ${f.absolutePath}：${it.message}") }
    }

    private fun log(msg: String) {
        // 不吞业务异常，也不让「打日志」本身成为崩溃点（Log 在某些环境不可用）
        runCatching { Log.i(TAG, "[update] $msg") }
    }

    private val HEX = "0123456789abcdef".toCharArray()
}
