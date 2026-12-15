package com.dshago

import android.content.Context
import android.os.SystemClock
import android.util.Log
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

/**
 * 首次启动自动初始化（「装完即用」）。
 *
 * 目标：用户安装 APK 后第一次点开，无需手动敲任何命令，自动完成：
 *   ① 解压内置 runtime（优先单文件 `assets/runtime.tar.zst`（原生 zstd 解码，见
 *      [ZstdNative]/[ZstdInputStreamNative]），其次 `assets/runtime.tar.gz`；回退旧的
 *      多文件 assets/runtime/，用 [AssetExtractor]）到 App 私有目录（幂等）
 *   ② 启动服务（见 [RootNodeLauncher.launch]）：root 用 su 后台启动 node；无 root 用
 *      ProcessBuilder 直接从 filesDir/runtime/bin/node exec（app uid；targetSdk ≤ 28
 *      豁免 exec-from-data 限制，bionic node 自包含 —— Android 自包含（系统 sh + 可选 Magisk su））
 *   ③ 写 filesDir/.initialized 标记文件（含版本号，升级 APK 时重跑）
 *
 * 全程通过 `(step, progress)` 回调进度给 UI；每步结果同时写 logcat（tag = dshago）。
 *
 * 体积现实（见 docs/FIRST-RUN.md）：全量 runtime 约 1.06 GB，打成单个
 * assets/runtime.tar.gz 后约 330 MB（APK 约 330 MB），首启自解压约 11s。
 * 本类不负责裁剪，只负责「有 runtime 就解压/启动，没有就优雅降级」。
 */
object FirstRunInitializer {

    const val TAG = "dshago"

    /** filesDir 下的初始化标记文件名（内容 = versionName）。 */
    const val MARKER_NAME = ".initialized"

    /** 事务式解压：新 runtime 先落 staging，校验后再原子换入；失败保留旧目录回滚。 */
    private fun runtimeDir(ctx: Context) = File(ctx.filesDir, "runtime")
    private fun runtimeNext(ctx: Context) = File(ctx.filesDir, "runtime.next")
    private fun runtimePrev(ctx: Context) = File(ctx.filesDir, "runtime.prev")
    private fun runtimeBad(ctx: Context) = File(ctx.filesDir, "runtime.bad")

    /** 反向代理地址（server/start.js 的 8080）。 */
    const val PROXY_URL = "http://127.0.0.1:8080/"

    /** 等待服务就绪的上限。 */
    const val MAX_READY_MS = 60_000L

    /**
     * 事务升级后的健康检查上限（起不来则回滚）。
     * 真机冷启动（8GB 设备：解压 689MB + node + DSH + 插件）实测需要 30–60s，
     * 20s 会必然误判失败并触发误回滚，故放宽到 90s（轮询仍每 [POLL_MS] 探测一次）。
     */
    private const val HEALTH_TIMEOUT_MS = 90_000L

    /** 回滚前停服务后等待确认进程退出的时间。 */
    private const val ROLLBACK_STOP_WAIT_MS = 2_000L

    /** 轮询间隔。 */
    private const val POLL_MS = 1_000L

    /** 进程级「仅一个初始化线程」标记，避免重复点按图标触发并发解压。 */
    @Volatile
    private var running = false

    data class Result(val started: Boolean, val detail: String)

    /** 当前 APK 的 versionName（标记文件内容，用于升级重跑）。 */
    fun currentVersion(ctx: Context): String = runCatching {
        ctx.packageManager.getPackageInfo(ctx.packageName, 0).versionName
    }.getOrDefault("0")

    /**
     * 是否已初始化（标记文件存在、版本/资产长度一致，且 runtime 关键文件完整）。
     *
     * 自愈：runtime 目录被清空/缺失但 .initialized 残留时（清理存储/重装残留），
     * 必须丢弃过期标记并返回 false，让 [run] 走重新解压流程；否则会跳过解压，
     * 8080 永远起不来。校验不通过时顺手删除 .initialized。
     */
    fun isInitialized(ctx: Context): Boolean {
        val marker = File(ctx.filesDir, MARKER_NAME)
        if (!marker.exists()) return false
        val text = runCatching { marker.readText().trim() }.getOrNull() ?: return false
        if (!isRuntimeComplete(ctx)) {
            log("标记存在但 runtime 不完整，丢弃标记重新初始化")
            if (runCatching { marker.delete() }.getOrDefault(false)) {
                log("已删除过期标记 $MARKER_NAME")
            }
            return false
        }
        // 新格式：JSON，按 assets 长度判断是否真的需要重新解压（版本升级但资产未变则跳过）。
        if (text.startsWith("{")) {
            return runCatching {
                val obj = org.json.JSONObject(text)
                obj.optLong("runtimeLen", -1) == runtimeAssetLen(ctx) &&
                    obj.optLong("linuxLen", -1) == linuxAssetLen(ctx)
            }.getOrDefault(false)
        }
        return text == currentVersion(ctx)
    }

    /**
     * runtime 关键文件完整性校验：
     *   - server/start.js 存在且 > 1000 字节；
     *   - node_modules 是目录且非空（旧逻辑在 bin/node 存在时会放行被清空的
     *     node_modules，导致 DSH 核心缺失仍被当作完整）；
     *   - vendor-current 若存在则必须可解析且含 node_modules（真机 DSH 实际从
     *     vendor-current/node_modules 加载核心；坏软链 exists() 返回 false 会被跳过）。
     * 下载模式不强制 bin/node（node 由 jniLibs 提供，目录里可能没有 bin/node）。
     */
    private fun isRuntimeComplete(ctx: Context): Boolean {
        val runtime = runtimeDir(ctx)
        val startJs = File(runtime, "server/start.js")
        if (!startJs.isFile || startJs.length() <= 1000L) {
            log("runtime 不完整：server/start.js 缺失或过小")
            return false
        }
        val nodeModules = File(runtime, "node_modules")
        if (!nodeModules.isDirectory || nodeModules.listFiles()?.isNotEmpty() != true) {
            log("runtime 不完整：node_modules 缺失或为空")
            return false
        }
        val vendor = File(runtime, "vendor-current")
        if (vendor.exists() && !File(vendor, "node_modules").isDirectory) {
            log("runtime 不完整：vendor-current 存在但缺 node_modules")
            return false
        }
        return true
    }

    /** runtime 资产长度（无资产返回 -1）。 */
    private fun runtimeAssetLen(ctx: Context): Long {
        val name = when {
            hasTarZst(ctx) -> "runtime.tar.zst"
            hasTarGz(ctx) -> "runtime.tar.gz"
            else -> return -1
        }
        return runCatching {
            ctx.assets.openFd(name).use { it.length }
        }.getOrElse {
            runCatching { ctx.assets.open(name).use { it.available().toLong() } }.getOrDefault(-1L)
        }
    }

    /** linux payload 资产长度。 */
    private fun linuxAssetLen(ctx: Context): Long = runCatching {
        ctx.assets.openFd("linux-payload.tar.gz").use { it.length }
    }.getOrElse {
        runCatching { ctx.assets.open("linux-payload.tar.gz").use { it.available().toLong() } }.getOrDefault(-1L)
    }

    /**
     * 是否内置单文件 runtime.tar.gz（零损失打包，见 scripts/pack-runtime.sh 默认行为）。
     */
    fun hasTarGz(ctx: Context): Boolean = runCatching {
        val names = ctx.assets.list("") ?: emptyArray()
        names.contains("runtime.tar.gz")
    }.getOrDefault(false)

    /**
     * 是否内置 zstd 容器 assets/runtime.tar.zst（优先使用；解码器为 App 自带的
     * libzstddsh.so，见 [TarGzExtractor.isZstdDecoderAvailable]）。
     */
    fun hasTarZst(ctx: Context): Boolean = runCatching {
        val names = ctx.assets.list("") ?: emptyArray()
        names.contains("runtime.tar.zst")
    }.getOrDefault(false)

    /**
     * 是否有内置 runtime：优先 assets/runtime.tar.gz，其次回退旧的多文件
     * assets/runtime/（存在 .gitkeep / README.txt 之外的真实条目）。
     */
    fun hasEmbeddedRuntime(ctx: Context): Boolean = runCatching {
        val names = ctx.assets.list("runtime") ?: emptyArray()
        names.any { it != ".gitkeep" && it != "README.txt" }
    }.getOrDefault(false)

    /**
     * 下载模式（对应 OBB/扩展包思路的侧载版）：assets 里只有 runtime-source.json，
     * 首启按清单把 runtime 下到 filesDir，sha256 校验通过后解压。
     */
    /**
     * 按清单里的地址顺序尝试下载；任一地址成功且 sha256 匹配即返回 true。
     * 镜像可能下线，所以必须支持回退（常见顺序：自建镜像 → GitHub Release）。
     */
    private fun downloadRuntime(
        ctx: Context,
        src: RuntimeSource.Source,
        dest: File,
        onProgress: (String, Int) -> Unit,
    ): Boolean {
        for ((index, origin) in src.origins.withIndex()) {
            if (index > 0) log("换下一个下载源：${origin.url}")
            val sha = origin.sha256.ifEmpty { src.sha256 }
            if (downloadOne(origin.url, sha, dest, onProgress)) return true
        }
        log("所有下载源都失败（共 ${src.origins.size} 个）")
        return false
    }

    private fun downloadOne(
        url: String,
        sha256: String,
        dest: File,
        onProgress: (String, Int) -> Unit,
    ): Boolean = runCatching {
        if (dest.exists()) dest.delete()
        val conn = (URL(url).openConnection() as HttpURLConnection).apply {
            connectTimeout = 20_000
            readTimeout = 120_000
            instanceFollowRedirects = true
            setRequestProperty("User-Agent", "dshago-android")
        }
        val total = conn.contentLengthLong
        val md = MessageDigest.getInstance("SHA-256")
        conn.inputStream.use { input ->
            FileOutputStream(dest).use { out ->
                val buf = ByteArray(1 shl 16)
                var read = 0L
                var lastReport = 0L
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    out.write(buf, 0, n)
                    md.update(buf, 0, n)
                    read += n
                    if (read - lastReport >= 4L shl 20) {
                        lastReport = read
                        val pct = if (total > 0) (10 + (read * 55 / total).toInt()).coerceIn(10, 65) else 20
                        onProgress("正在下载运行环境… ${read / 1048576} MB", pct)
                    }
                }
            }
        }
        runCatching { conn.disconnect() }
        val got = md.digest().joinToString("") { "%02x".format(it) }
        if (sha256.isNotEmpty() && !got.equals(sha256, ignoreCase = true)) {
            log("runtime 下载校验失败：got=$got want=$sha256")
            dest.delete()
            return@runCatching false
        }
        log("runtime 下载完成：${dest.length()} 字节（sha256=$got）")
        true
    }.getOrElse {
        log("runtime 下载失败：${it.message}")
        false
    }

    /**
     * 官方设置页插件（@dshago 系列）解析修复：runtime 只把插件放进 runtime/node_modules，
     * 而 DSH 以 DSH_HOME=files/dsh-home 启动，profile 祖先链里没有它 → ModuleNotFoundError。
     * 启动时在所有可能的解析根上建软链（幂等），保证全新安装后插件也能加载。
     */
    fun ensureAgentPlugins(ctx: Context): Boolean {
        val runtime = File(ctx.filesDir, "runtime")
        val src = File(runtime, "node_modules/@dshago")
        if (!src.isDirectory) return false
        val roots = listOf(
            File(ctx.filesDir, "dsh-home"),
            runtime,
            File(runtime, "vendor-current"),
            File(ctx.filesDir, "dsh-home/profiles/web"),
        )
        var linked = 0
        for (root in roots) {
            val dst = File(root, "node_modules/@dshago")
            if (!dst.exists() && !dst.mkdirs()) continue
            for (pkg in src.listFiles() ?: continue) {
                val link = File(dst, pkg.name)
                if (link.exists()) continue
                runCatching {
                    // 复制（而非软链）：SELinux 下软链偶尔解析不到，复制最稳；插件包只有几十 KB
                    copyDir(pkg, link)
                    linked++
                }
            }
        }
        if (linked > 0) Log.i(TAG, "[plugins] 已补齐 @dshago 软链 $linked 个")
        return linked > 0
    }

    /** 递归复制目录（用于 @dshago 插件包投放）。 */
    private fun copyDir(src: File, dst: File) {
        if (src.isDirectory) {
            dst.mkdirs()
            for (f in src.listFiles() ?: emptyArray()) copyDir(f, File(dst, f.name))
        } else {
            dst.parentFile?.mkdirs()
            src.inputStream().use { i -> dst.outputStream().use { o -> i.copyTo(o) } }
        }
    }

    /**
     * 内置小模型：assets/llm/model.gguf → filesDir/llm/model.gguf（幂等 + 可选 sha256 校验）。
     */
    fun ensureBundledModel(ctx: Context): Boolean {
        val dir = File(ctx.filesDir, "llm")
        val target = File(dir, "model.gguf")
        if (target.exists() && target.length() > 50L * 1024 * 1024) return true
        val names = runCatching { ctx.assets.list("llm")?.toList() }.getOrNull() ?: return false
        if (names.isEmpty() || !names.contains("model.gguf")) return false
        return runCatching {
            dir.mkdirs()
            val tmp = File(dir, "model.gguf.tmp")
            ctx.assets.open("llm/model.gguf").use { input ->
                tmp.outputStream().use { out -> input.copyTo(out, 1 shl 20) }
            }
            // 可选校验：assets/llm/model.sha256
            val expect = runCatching {
                ctx.assets.open("llm/model.sha256").use { it.readBytes().toString(Charsets.UTF_8) }
                    .trim().split(Regex("\\s+")).firstOrNull()?.lowercase()
            }.getOrNull()
            if (!expect.isNullOrBlank()) {
                val md = java.security.MessageDigest.getInstance("SHA-256")
                tmp.inputStream().use { input ->
                    val buf = ByteArray(1 shl 20)
                    while (true) {
                        val n = input.read(buf)
                        if (n <= 0) break
                        md.update(buf, 0, n)
                    }
                }
                val actual = md.digest().joinToString("") { "%02x".format(it) }
                if (actual != expect) { tmp.delete(); throw IllegalStateException("bundled model sha256 mismatch") }
            }
            if (target.exists()) target.delete()
            tmp.renameTo(target)
            Log.i(TAG, "[model] 内置模型已释放：${target.absolutePath} (${target.length() / 1048576} MB)")
            true
        }.getOrElse { e ->
            Log.w(TAG, "[model] 内置模型释放失败：${e.message}")
            false
        }
    }

    /**
     * 主入口。阻塞执行（调用方务必放到后台线程），通过 [onProgress] 回报进度。
     */
    fun run(ctx: Context, onProgress: (String, Int) -> Unit): Result {
        if (!markRunning()) {
            // 已有初始化线程在跑：不再重复解压，只等待服务就绪
            log("已有初始化线程在跑，仅等待服务就绪")
            onProgress("初始化进行中，等待服务就绪…", 80)
            val ready = waitReady(ctx, MAX_READY_MS)
            if (ready) onProgress("服务已就绪", 100)
            return Result(ready, "init-in-progress")
        }
        try {
            log("FirstRunInitializer 开始，version=${currentVersion(ctx)}")
            return try {
                onProgress("正在检查运行环境…", 5)

                val detail: String
                if (isInitialized(ctx)) {
                    log("已初始化（版本标记一致），跳过解压/同步，直接检测服务")
                    detail = "already-initialized"
                } else {
                    detail = doInit(ctx, onProgress)
                }

                onProgress("正在等待服务就绪…", 88)
                val started = waitReady(ctx, MAX_READY_MS)
                if (started) {
                    onProgress("服务已就绪", 100)
                    log("服务就绪：${ProxyPort.baseUrl(ctx)}/")
                } else {
                    onProgress("服务未就绪（${MAX_READY_MS / 1000}s 超时）", 100)
                    log("服务未就绪，进入兜底交互")
                }
                Result(started, detail)
            } catch (t: Throwable) {
                log("初始化异常：${t.message}")
                onProgress("初始化失败：${t.message}", 100)
                Result(false, "error:${t.message}")
            }
        } finally {
            running = false
        }
    }

    /** 抢占运行标记；已被占用返回 false。 */
    @Synchronized
    private fun markRunning(): Boolean {
        if (running) return false
        running = true
        return true
    }

    /** 首次初始化：解压 → 同步 → 启动 → 写标记。返回一个可读的阶段描述。 */
    private fun doInit(ctx: Context, onProgress: (String, Int) -> Unit): String {
        // 用户数据与引擎解耦：把旧的 runtime/.dsh 迁到 filesDir/dsh-home（只做一次）。
        EngineLayout.migrateUserData(ctx, runtimeDir(ctx))
        // ① 解压内置 runtime 到 App 私有目录（App 可直接写；再经 root 搬到可执行目录）
        //    优先单文件 runtime.tar.zst（原生 zstd 解码，解压吞吐更高）；
        //    其次 runtime.tar.gz；都不存在则回退旧的多文件 assets/runtime/。
        // 磁盘预检（#35）：ENOSPC 会让解压不完整（实测中靠回滚兜底，这里提前避免）。
        val stat = android.os.StatFs(ctx.filesDir.path)
        val freeBytes = stat.availableBytes
        // 解压后 runtime ≈ 700MB；再留 300MB 余量（prev/临时）。
        val needBytes = 1_100L * 1024 * 1024
        if (freeBytes < needBytes) {
            val freeMb = freeBytes / 1024 / 1024
            log("磁盘空间不足：剩余 ${freeMb}MB，需要 ${needBytes / 1024 / 1024}MB，跳过解压")
            onProgress("磁盘空间不足（剩余 ${freeMb}MB），跳过本次解压", 70)
            return "no-space-kept-old"
        }

        val hasZst = hasTarZst(ctx)
        val hasGz = hasTarGz(ctx)
        var embedded = hasEmbeddedRuntime(ctx) || hasGz || hasZst
        // 下载模式：assets 无 runtime，按 runtime-source.json 拉取（OBB 式扩展包）
        var downloaded: File? = null
        if (!embedded) {
            val src = RuntimeSource.fromAssets(ctx)
            if (src != null) {
                onProgress("正在下载运行环境…", 8)
                val dl = File(ctx.filesDir, "runtime.download")
                if (downloadRuntime(ctx, src, dl, onProgress)) {
                    downloaded = dl
                    embedded = true
                } else {
                    return "download-failed"
                }
            }
        }
        if (embedded) {
            onProgress("正在解压运行环境…", 12)
            val local = runtimeNext(ctx).also { it.deleteRecursively() }
            val zstUsable = hasZst && TarGzExtractor.isZstdDecoderAvailable()
            when {
                downloaded != null -> {
                    log("解压已下载的 runtime：${downloaded.length()} 字节")
                    // node 与共享库已在 APK 的 jniLibs 里（安装时解压到 nativeLibraryDir），
                    // runtime 里的这两块重复，跳过可少写 ~96 MB。
                    TarGzExtractor.extractAutoFile(downloaded, local.absolutePath, null) { name ->
                        name == "bin/node" || name.startsWith("lib/")
                    }
                    log("解压完成：${local.absolutePath}")
                }
                zstUsable -> extractRuntimeAsset(ctx, local, "runtime.tar.zst", "zstd", onProgress)
                hasGz -> {
                    if (hasZst) {
                        log("assets 有 runtime.tar.zst 但原生解码库不可用（${ZstdNative.loadError()}），回退 runtime.tar.gz")
                    }
                    extractRuntimeAsset(ctx, local, "runtime.tar.gz", "gzip", onProgress)
                }
                hasZst -> extractRuntimeAsset(ctx, local, "runtime.tar.zst", "zstd", onProgress)
                else -> {
                    log("解压 assets/runtime → filesDir/runtime")
                    runCatching {
                        AssetExtractor.extract(ctx, "runtime", local.absolutePath)
                    }.onSuccess {
                        log("解压完成：${local.absolutePath}")
                    }.onFailure {
                        log("解压失败：${it.message}")
                    }
                }
            }
        } else {
            log("assets 无内置 runtime（占位），跳过解压")
        }

        downloaded?.let { runCatching { it.delete() } }

        // ①.5 事务式换入：staging → runtime（旧目录 → runtime.prev 保留回滚）
        var swapped = false
        if (runtimeNext(ctx).isDirectory) {
            onProgress("正在切换运行环境…", 64)
            val cur = runtimeDir(ctx)
            val prev = runtimePrev(ctx)
            // APK 升级热切：旧服务可能还占着 8080 并运行在旧 runtime 上（旧目录即将被挪走）。
            // 换入前先停掉并等进程退出，避免把运行中 node 的目录移走导致崩溃。
            if (RootNodeLauncher.isNodeRunning(ctx)) {
                log("换入前停止运行中的旧服务")
                stopService(ctx)
            }
            // 用户数据已解耦（filesDir/dsh-home），这里只做引擎目录替换。
            prev.deleteRecursively()
            if (cur.exists()) cur.renameTo(prev)
            swapped = runtimeNext(ctx).renameTo(cur)
            if (!swapped) {
                // 换入失败：把旧的换回来
                if (prev.exists() && !cur.exists()) prev.renameTo(cur)
                log("事务换入失败，已回滚到旧 runtime")
            } else {
                log("已换入新 runtime（旧目录保留在 runtime.prev）")
            }
        }

        // ①.6 新 runtime 就位后立刻补齐 @dshago 插件副本（dsh-home / vendor-current / profile）。
        //       升级 APK 带来新插件时，启动早期（解压前）的 ensureAgentPlugins 还看不到它们；
        //       若等到下次启动才补，DSH 首次启动会报插件 import 失败。复制为 App uid，权限天然正确。
        runCatching {
            if (ensureAgentPlugins(ctx)) log("已补齐新 runtime 的 @dshago 插件副本")
        }

        // ② 同步到共享位置：**已停用**。
        // 2026-12-09 起 node 直接从 App 私有 runtime 以 App uid exec（见 RootNodeLauncher.startFrom），
        // 私有目录本身就是可执行目录；再 `cp -a` 约 1.1GB 到 /data/local/tmp 实测 64.8s，
        // 既慢又会和私有实例抢 7070（首启 e2e 实测）。
        log("跳过 /data/local/tmp 同步（私有 runtime 直接执行）")

        // ③ 启动服务（root 用 su 后台启动；无 root 用 ProcessBuilder 从 filesDir exec）
        onProgress("正在启动服务…", 70)
        val started = startService(ctx)
        log("启动尝试：started=$started")

        // ③.5 健康检查 + 自动回滚：新 runtime 起不来则换回 runtime.prev
        if (swapped && started) {
            val healthy = waitReady(ctx, HEALTH_TIMEOUT_MS)
            if (!healthy) {
                log("新 runtime 健康检查失败（${HEALTH_TIMEOUT_MS}ms 内未就绪或进程提前退出），开始回滚")
                onProgress("运行环境启动失败，正在回滚…", 76)
                val cur = runtimeDir(ctx)
                val prev = runtimePrev(ctx)
                val bad = runtimeBad(ctx)
                // 首次安装没有旧 runtime 可回滚：先把新目录挪走只会把 App 弄成「无 runtime」，
                // 下次启动还得重解压。这种情况保留现状（失败可能只是 8080 被别的 App 占用）。
                if (!prev.exists()) {
                    log("无旧 runtime 可回滚（首次安装），保留当前目录")
                } else {
                    // 回滚前必须先停掉正在运行的服务并确认进程退出，再 rename 目录；
                    // 否则会把运行中 node 的 vendor-current 挪走，触发 Cannot find module 崩溃。
                    if (!cur.exists()) {
                        log("回滚失败：当前 runtime 目录不存在")
                    } else if (!stopService(ctx)) {
                        log("回滚中止：停止旧服务失败，node 进程仍存活，保留当前目录避免破坏运行中进程")
                    } else {
                        bad.deleteRecursively()
                        val movedCur = cur.renameTo(bad)
                        if (movedCur && prev.renameTo(cur)) {
                            swapped = false
                            log("停止旧服务后回滚：新 runtime 移至 runtime.bad，旧 runtime 已换回 runtime")
                            val restarted = startService(ctx)
                            log("已回滚到旧 runtime，重启服务（started=$restarted）")
                            val oldHealthy = waitReady(ctx, HEALTH_TIMEOUT_MS)
                            if (oldHealthy) {
                                log("回滚后旧 runtime 健康检查通过（${HEALTH_TIMEOUT_MS}ms 内端口就绪）")
                                onProgress("已回滚到旧运行环境", 80)
                            } else {
                                log("回滚后旧 runtime 健康检查仍未通过（${HEALTH_TIMEOUT_MS}ms）")
                                onProgress("回滚后旧运行环境未就绪", 80)
                            }
                        } else {
                            if (!cur.exists() && prev.exists()) {
                                prev.renameTo(cur)
                            }
                            log("回滚失败（目录不可用），保留现场 runtime.bad/runtime.prev")
                        }
                    }
                }
            } else {
                // 健康：保留 prev 一份用于下次升级回滚；清理更老的 bad
                runtimeBad(ctx).deleteRecursively()
                log("新 runtime 健康检查通过（${HEALTH_TIMEOUT_MS}ms 内 ${ProxyPort.discover(ctx)} 端口就绪）")
            }
        }

        // ④ 写标记（无论启动成败都写，避免每次打开都重复全量解压；失败下次再跑）
        onProgress("正在写入初始化标记…", 80)
        writeMarker(ctx)

        return when {
            started -> "started"
            embedded -> "embedded-staged"
            else -> "no-runtime"
        }
    }

    /**
     * 解压单个 runtime 资产，并打一行**可被 A/B 脚本 grep 的计时日志**：
     * `[init] 解压完成 <N>ms（<format>，<entries> 条目）`（logcat tag = [TAG]）。
     *
     * 失败不抛出（保持原有「写标记、下次重试」语义），只记失败日志。
     */
    private fun extractRuntimeAsset(
        ctx: Context,
        local: File,
        assetPath: String,
        format: String,
        onProgress: (String, Int) -> Unit,
    ) {
        log("解压 assets/$assetPath（$format）→ filesDir/runtime")
        val t0 = SystemClock.elapsedRealtime()
        var entries = 0
        runCatching {
            val stats = TarGzExtractor.extractAuto(ctx, assetPath, local.absolutePath) { n, _ ->
                if (n % 2000 == 0) {
                    log("$format 解压中… $n 个条目")
                    onProgress("正在解压运行环境…（$n 个条目）", 20)
                }
            }
            entries = stats.totalEntries
        }.onSuccess {
            val ms = SystemClock.elapsedRealtime() - t0
            log("解压完成 ${ms}ms（$format，$entries 条目）")
        }.onFailure {
            log("$format 解压失败（${SystemClock.elapsedRealtime() - t0}ms）：${it.message}")
        }
    }

    /** 启动服务：root 用 su 后台启动；无 root 用 ProcessBuilder 从 filesDir exec（见 [RootNodeLauncher.launch]）。 */
    private fun startService(ctx: Context): Boolean {
        val ok = RootNodeLauncher.launch(ctx)
        log("启动尝试：root=${RootNodeLauncher.hasRoot()} ok=$ok")
        return ok
    }

    /**
     * 回滚前停掉正在运行的服务：复用 [RootNodeLauncher.stopService] 的 pid 文件 + /proc 精确杀进程逻辑，
     * 再等待 [ROLLBACK_STOP_WAIT_MS] 并确认 node 进程退出，确保后续 rename 不会挪走运行中进程的目录。
     * @return true 表示已确认无本 App 的 node 进程在运行，可以安全 rename
     */
    private fun stopService(ctx: Context): Boolean {
        val ok = RootNodeLauncher.stopService(ctx)
        log("停止旧服务：stopService=$ok，等待 ${ROLLBACK_STOP_WAIT_MS}ms 确认进程退出")
        Thread.sleep(ROLLBACK_STOP_WAIT_MS)
        if (RootNodeLauncher.isNodeRunning(ctx)) {
            log("停止旧服务后仍有 node 进程存活，重试一次")
            RootNodeLauncher.stopService(ctx)
            Thread.sleep(ROLLBACK_STOP_WAIT_MS)
        }
        if (RootNodeLauncher.isNodeRunning(ctx)) {
            log("停止旧服务失败：node 进程仍在运行")
            return false
        }
        log("旧服务已停止，node 进程已退出")
        return true
    }

    /** 写初始化标记（内容 = versionName）。 */
    private fun writeMarker(ctx: Context) {
        runCatching {
            val obj = org.json.JSONObject()
                .put("version", currentVersion(ctx))
                .put("runtimeLen", runtimeAssetLen(ctx))
                .put("linuxLen", linuxAssetLen(ctx))
            File(ctx.filesDir, MARKER_NAME).writeText(obj.toString())
            log("已写标记 $MARKER_NAME=${obj}")
        }.onFailure {
            log("写标记失败：${it.message}")
        }
    }

    /** 轮询 8080 直到返回 2xx/3xx（token 重定向也算就绪），超时返回 false。 */
    private fun waitReady(ctx: Context, timeoutMs: Long): Boolean {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            val code = probe(ctx)
            if (code in 200..399) return true
            // node 已经退出（端口冲突、缺库、崩溃）时没必要再等满 timeoutMs
            if (RootNodeLauncher.childDead()) {
                log("node 子进程已退出，健康检查提前失败")
                return false
            }
            Thread.sleep(POLL_MS)
        }
        return false
    }

    /** 探测 8080；连接失败返回 0。 */
    private fun probe(ctx: Context): Int = runCatching {
        val conn = URL("${ProxyPort.baseUrl(ctx)}/").openConnection() as HttpURLConnection
        conn.connectTimeout = 2000
        conn.readTimeout = 2000
        conn.requestMethod = "GET"
        conn.instanceFollowRedirects = false
        conn.responseCode
    }.getOrDefault(0)

    private fun log(msg: String) {
        Log.i(TAG, "[init] $msg")
    }
}
