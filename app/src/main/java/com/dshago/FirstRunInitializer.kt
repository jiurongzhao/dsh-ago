package com.dshago

import android.content.Context
import android.os.SystemClock
import android.util.Log
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

/**
 * 首次启动自动初始化（「装完即用」）。
 *
 * 目标：用户安装 APK 后第一次点开，无需手动敲任何命令，自动完成：
 *   ① 解压内置 runtime（优先单文件 `assets/runtime.tar.zst`（原生 zstd 解码，见
 *      [ZstdNative]/[ZstdInputStreamNative]），其次 `assets/runtime.tar.gz`；回退旧的
 *      多文件 assets/runtime/，用 [AssetExtractor]）到 App 私有目录（幂等）
 *   ② 复制/同步到可执行共享位置 /data/local/tmp/dsh-ago（root 模式）
 *      以及 /sdcard/dsh-ago（容器可读，失败则跳过）
 *   ③ 有 root 时用 su 后台启动 node 服务（/data/local/tmp/dsh-ago/bin/node）
 *   ④ 无 root 时用 ProcessBuilder 直接从 filesDir/runtime/bin/node exec（app uid；
 *      targetSdk ≤ 28 豁免 exec-from-data 限制，bionic node 自包含，见 [RootNodeLauncher]）
 *   ⑤ 写 filesDir/.initialized 标记文件（含版本号，升级 APK 时重跑）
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

    /** 可执行运行目录（root 模式，node 必须从这里 exec）。 */
    const val ROOT_DIR = "/data/local/tmp/dsh-ago"

    /** 容器可读的共享目录（无 root / 容器终端路径）。 */
    const val SDCARD_DIR = "/sdcard/dsh-ago"

    /** 容器终端包名（Cortex）。 */
    const val CONTAINER_PKG = "org.cortex.terminal"

    /** 反向代理地址（server/start.js 的 8080）。 */
    const val PROXY_URL = "http://127.0.0.1:8080/"

    /** 无 root 兜底：复制到剪贴板的启动命令。 */
    const val BOOTSTRAP_CMD = "bash /sdcard/dsh-ago/container-bootstrap.sh"

    /** 等待服务就绪的上限。 */
    const val MAX_READY_MS = 60_000L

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

    /** 是否已初始化（标记文件存在且版本一致）。 */
    fun isInitialized(ctx: Context): Boolean {
        val marker = File(ctx.filesDir, MARKER_NAME)
        return marker.exists() && marker.readText().trim() == currentVersion(ctx)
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
     * 主入口。阻塞执行（调用方务必放到后台线程），通过 [onProgress] 回报进度。
     *
     * @return started=true 表示 8080 已就绪，可以切 WebView；false 表示需要兜底交互。
     */
    fun run(ctx: Context, onProgress: (String, Int) -> Unit): Result {
        if (!markRunning()) {
            // 已有初始化线程在跑：不再重复解压，只等待服务就绪
            log("已有初始化线程在跑，仅等待服务就绪")
            onProgress("初始化进行中，等待服务就绪…", 80)
            val ready = waitReady(MAX_READY_MS)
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
                val started = waitReady(MAX_READY_MS)
                if (started) {
                    onProgress("服务已就绪", 100)
                    log("服务就绪：$PROXY_URL")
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
        // ① 解压内置 runtime 到 App 私有目录（App 可直接写；再经 root 搬到可执行目录）
        //    优先单文件 runtime.tar.zst（原生 zstd 解码，解压吞吐更高）；
        //    其次 runtime.tar.gz；都不存在则回退旧的多文件 assets/runtime/。
        val hasZst = hasTarZst(ctx)
        val hasGz = hasTarGz(ctx)
        val embedded = hasEmbeddedRuntime(ctx) || hasGz || hasZst
        if (embedded) {
            onProgress("正在解压运行环境…", 12)
            val local = File(ctx.filesDir, "runtime")
            val zstUsable = hasZst && TarGzExtractor.isZstdDecoderAvailable()
            when {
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

        // ② 同步到共享位置：**已停用**。
        // 2026-12-09 起 node 直接从 App 私有 runtime 以 App uid exec（见 RootNodeLauncher.startFrom），
        // 私有目录本身就是可执行目录；再 `cp -a` 约 1.1GB 到 /data/local/tmp 实测 64.8s、
        // 写 /sdcard 再一份，既慢又会和私有实例抢 7070（首启 e2e 实测）。
        // 如确实需要容器可读的共享副本，改走 scripts/init-root.sh（显式操作）。
        log("跳过 /data/local/tmp 与 /sdcard 同步（私有 runtime 直接执行）")
        val stagedToRoot = false
        val stagedToSdcard = false

        // ③ 启动服务（root 用 su 后台启动；无 root 用 ProcessBuilder 从 filesDir exec）
        onProgress("正在启动服务…", 70)
        val started = startService(ctx)
        log("启动尝试：started=$started")

        // ④ 写标记（无论启动成败都写，避免每次打开都重复全量解压；失败下次再跑）
        onProgress("正在写入初始化标记…", 80)
        writeMarker(ctx)

        return when {
            started -> "started"
            embedded -> "embedded-staged"
            stagedToRoot || stagedToSdcard -> "runtime-detected"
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

    /**
     * runtime 顶层条目（与 scripts/pack-runtime.sh 的产物一致）。
     * 不包含顶层 node_modules：server 依赖放在 server/node_modules，vendor 依赖放在
     * vendor-current/node_modules，start.js 会自动按目录向上解析。
     */
    private val RUNTIME_ENTRIES = arrayOf("bin", "lib", "etc", "server", "vendor-current", "container-bootstrap.sh", "scripts")

    /** 把 runtime 同步到 /data/local/tmp/dsh-ago（root 模式可执行目录）。 */
    private fun syncToRoot(ctx: Context, embedded: Boolean): Boolean {
        // 若 root 目录已就位（有 start.js），直接复用，避免重复搬运 1GB+。
        if (RootBootstrap.suOut("test -f $ROOT_DIR/server/start.js && echo ok").isNotBlank()) {
            log("$ROOT_DIR 已就位（server/start.js 存在），跳过 root 同步")
            return true
        }
        val src = if (embedded) File(ctx.filesDir, "runtime").absolutePath else null
        if (src == null) {
            log("无内置 runtime，跳过 root 同步（等待用户侧就位）")
            return false
        }
        return try {
            RootBootstrap.su("mkdir -p $ROOT_DIR")
            var ok = true
            for (entry in RUNTIME_ENTRIES) {
                // 逐条复制，任一条不存在不阻断整体（例如未带 node 时跳过 node）
                ok = RootBootstrap.su("cp -a '$src/$entry' '$ROOT_DIR/' 2>/dev/null") && ok
            }
            RootBootstrap.su("chmod 755 $ROOT_DIR/bin/node $ROOT_DIR/node 2>/dev/null")
            RootBootstrap.su("find $ROOT_DIR -name '*.node' -exec chmod 755 {} \\; 2>/dev/null")
            log("root 同步：ok=$ok")
            ok
        } catch (t: Throwable) {
            log("root 同步异常：${t.message}")
            false
        }
    }

    /** 把 runtime 同步到 /sdcard/dsh-ago（容器可读；/sdcard 是 FAT，不能 exec，只作中转）。 */
    private fun syncToSdcard(ctx: Context, embedded: Boolean): Boolean {
        val src = if (embedded) File(ctx.filesDir, "runtime").absolutePath else null
        return try {
            if (src == null) {
                log("无内置 runtime，跳过 sdcard 同步")
                return false
            }
            var ok = RootBootstrap.su("mkdir -p $SDCARD_DIR")
            for (entry in RUNTIME_ENTRIES) {
                ok = RootBootstrap.su("cp -a '$src/$entry' '$SDCARD_DIR/' 2>/dev/null") && ok
            }
            if (!ok) log("sdcard 同步失败（可能无存储权限或空间不足），跳过")
            ok
        } catch (t: Throwable) {
            log("sdcard 同步异常：${t.message}")
            false
        }
    }

    /** 启动服务：root 用 su 后台启动；无 root 用 ProcessBuilder 从 filesDir exec（见 [RootNodeLauncher.launch]）。 */
    private fun startService(ctx: Context): Boolean {
        val ok = RootNodeLauncher.launch(ctx)
        log("启动尝试：root=${RootNodeLauncher.hasRoot()} ok=$ok")
        return ok
    }

    /** 写初始化标记（内容 = versionName）。 */
    private fun writeMarker(ctx: Context) {
        runCatching {
            File(ctx.filesDir, MARKER_NAME).writeText(currentVersion(ctx))
            log("已写标记 $MARKER_NAME=${currentVersion(ctx)}")
        }.onFailure {
            log("写标记失败：${it.message}")
        }
    }

    /** 轮询 8080 直到返回 2xx/3xx（token 重定向也算就绪），超时返回 false。 */
    private fun waitReady(timeoutMs: Long): Boolean {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            val code = probe()
            if (code in 200..399) return true
            Thread.sleep(POLL_MS)
        }
        return false
    }

    /** 探测 8080；连接失败返回 0。 */
    private fun probe(): Int = runCatching {
        val conn = URL(PROXY_URL).openConnection() as HttpURLConnection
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
