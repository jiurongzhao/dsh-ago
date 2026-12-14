package com.dshago

import android.content.Context
import android.util.Log
import java.io.File
import java.net.Socket
import java.util.concurrent.TimeUnit

/**
 * 释放内置 runtime 并启动 Node 服务（自包含运行时，不再依赖 Cortex Terminal / glibc）。
 *
 * 两条路径（root 优先）：
 *  1. root：解压 runtime 到 /data/local/tmp/dsh-ago（可执行目录），su + nohup 后台启动，
 *     UI 被杀服务仍在（守护进程）。node 用 runtime 内的 bionic bin/node。
 *  2. 无 root：直接从 filesDir/runtime/bin/node 用 ProcessBuilder exec（app uid）。
 *     依赖 targetSdk ≤ 28 豁免 Android 10+ 的 exec-from-data 限制；bionic node 的
 *     RUNPATH=$ORIGIN/../lib 使其无需 LD_LIBRARY_PATH 即可加载 lib 下的 .so。
 *     代价：node 是 App 的子进程，App 进程被杀时服务随之退出（无守护）。
 *
 * runtime 布局（bionic 自包含，见 scripts/pack-runtime.sh）：
 *   runtime/bin/node          ← bionic node（RUNPATH=$ORIGIN/../lib）
 *   runtime/lib（全部 .so）   ← node 依赖库（RUNPATH=$ORIGIN）
 *   runtime/etc/tls/cert.pem  ← CA 证书（SSL_CERT_FILE）
 *   runtime/server/start.js   ← 服务入口
 *   runtime/vendor-current/   ← dsh 包 + node_modules
 */
object RootNodeLauncher {

    private const val TAG = "dshago"
    private const val DIR = RootBootstrap.DIR
    private const val DSH_PORT = 7070
    private const val PROXY_PORT = 8080

    /** 停旧 node 的等待上限（kill -9 是即时的，留足余量给 /proc 刷新）。 */
    private const val STOP_TIMEOUT_MS = 6_000L

    /** 升级残留：停旧 APK 服务后有界等待退出（最多 10s、每 500ms 检查一次）。 */
    private const val STALE_STOP_WAIT_MS = 10_000L
    private const val STALE_POLL_MS = 500L

    /** root 路径各步 su 超时（探测/chmod/启动，均不含授权弹框等待，弹框在 ensure 里）。 */
    private const val PROBE_TIMEOUT_MS = 20_000L
    private const val CHMOD_TIMEOUT_MS = 30_000L
    private const val LAUNCH_TIMEOUT_MS = 20_000L

    /**
     * 重启窗口标记：restartFromRuntimeDir 从「停旧进程」到「新进程写出 pid 文件」之间，
     * [launch]（DshServerService 每 5s 一次的监控）必须让路，否则可能在空窗期另起一个 node →
     * 端口冲突 / 起来的是旧目录的进程。
     */
    @Volatile
    private var restarting = false

    /** 最近一次 exec 出来的 node 子进程；用于健康检查「进程已退出就快速失败」。 */
    @Volatile
    private var childProcess: Process? = null

    /** 最近启动的 node 是否已经退出（没启动过返回 false，交给 8080 探测判断）。 */
    fun childDead(): Boolean = childProcess?.let { !it.isAlive } ?: false

    /**
     * 是否有 root：读 [RootBootstrap] 的持久化缓存（零 su）。
     *
     * 启动期**绝不**再探测 root（旧实现 `su -c id` 每 5s 一次 → 每次启动弹很多授权 toast）。
     * root 真实性由 [RootBootstrap.runAsRoot]/[runAsRootOut] 在真正需要 root 时验证。
     */
    fun hasRoot(ctx: Context): Boolean = RootBootstrap.hasRootCached(ctx)

    /** 兼容旧无 ctx 签名：读进程内缓存（零 su）。供日志/展示用。 */
    fun hasRoot(): Boolean = RootBootstrap.rootCachedInMemory()

    /** 解析 node 二进制：优先 bionic 布局 bin/node，回退旧 glibc 布局 node。 */
    private fun nodeBin(runtimeDir: File): File? {
        val bionic = File(runtimeDir, "bin/node")
        if (bionic.isFile && bionic.canExecute()) return bionic
        val legacy = File(runtimeDir, "node")
        if (legacy.isFile && legacy.canExecute()) return legacy
        return null
    }

    /** 确保 node 服务在跑（root 或 no-root），异步执行不阻塞 UI。 */
    fun ensure(ctx: Context) = Thread {
        try {
            launch(ctx)
        } catch (t: Throwable) {
            Log.w(TAG, "[init] RootNodeLauncher.ensure 异常：${t.message}")
        }
    }.start()

    /**
     * 同步启动 node（root 优先，无 root 用 ProcessBuilder）。返回是否已下发启动/已在运行。
     * 供 [FirstRunInitializer] 与 [ensure] 共用。
     */
    fun launch(ctx: Context): Boolean {
        if (restarting) {
            Log.i(TAG, "[init] 正在重启 node，跳过本次启动")
            return true
        }
        if (isRunning(ctx)) {
            return handleRunning(ctx)
        }
        // 当前部署形态：node 从 App 私有 runtime 直接 exec（App uid 子进程，不需要 root）。
        // **这条路径零 su**（每 5s 的监控线程也因此不会再弹 Magisk 框）。
        // 有 root 时也优先它 —— 否则 RootBootstrap 拿到 root 后会走 launchRoot，往
        // /data/local/tmp 再解压一份 1GB runtime，并和私有实例抢 7070（2026-12-09 实测：
        // 内核更新回滚后监控线程把整包又解压到 /data/local/tmp，1.6GB / 约 30s）。
        return startPrivateOrNoRoot(ctx)
    }

    /**
     * 从当前 App 私有 runtime 启动（缺失时回退无 root 路径）。供 [launch] 与升级残留重启共用。
     *
     * 私有 runtime 缺失（老部署 / 未解压）：**这里也不查 root 状态、不调 su**（launch 会被
     * DshServerService 监控线程每 5s 调一次，属于后台路径）。root 部署只在用户/agent 明确触发
     * 时走 [launchWithRoot]。
     */
    private fun startPrivateOrNoRoot(ctx: Context): Boolean {
        val privateDir = File(ctx.filesDir, "runtime")
        if (nodeBin(privateDir) != null && File(privateDir, "server/start.js").isFile) {
            return startFrom(ctx, privateDir)
        }
        Log.w(TAG, "[init] 私有 runtime 缺失：走无 root 路径（root 部署需显式触发 launchWithRoot）")
        return launchNoRoot(ctx)
    }

    /**
     * **显式触发**（用户/agent 明确要求用 root 部署并启动 node）：
     * 只有这条入口会为「启动 node」去尝试 root（UNKNOWN/DENIED → 一次 su，可能弹一次授权框）。
     * 启动流程与后台监控线程**不会**调用它。
     */
    fun launchWithRoot(ctx: Context): Boolean {
        if (restarting) {
            Log.i(TAG, "[init] 正在重启 node，跳过本次 root 启动")
            return true
        }
        if (isRunning(ctx)) {
            return handleRunning(ctx)
        }
        if (!RootBootstrap.hasRootCached(ctx) && !RootBootstrap.ensure(ctx)) {
            Log.w(TAG, "[init] 显式 root 启动失败（UNKNOWN/DENIED 且未获授权）")
            return false
        }
        launchRoot(ctx)
        return true
    }

    /**
     * 是否已在运行。
     *
     * 根因修复：绝不能用 `pgrep -f 'start.js'` —— 该命令经 `su -c` 执行时，su/sh
     * 包装进程自身的 cmdline 里就含字符串 "start.js"，pgrep 会匹配到包装进程，
     * 于是「无 node 运行时也永远返回非空」→ 误判「已在运行」→ 真·首启被跳过。
     *
     * 改为：优先校验 pid 文件 + /proc/<pid>/cmdline（须同时含 "node" 与 "start.js"），
     * 失效时回退 8080 TCP 探测（覆盖无 root 路径与 pid 文件陈旧的情况）。
     */
    private fun isRunning(ctx: Context): Boolean {
        val pidFiles = listOf(File(DIR, "dsh.pid"), File(ctx.filesDir, "dsh.pid"))
        if (pidFiles.any { procIsNodeStartJs(readPid(it)) }) return true
        return probe8080()
    }

    /** 读 pid 文件；缺失/非法返回 -1。 */
    private fun readPid(file: File): Int = runCatching {
        file.readText().trim().toInt()
    }.getOrDefault(-1)

    /** 校验 /proc/<pid>/cmdline 是否同时含 "node" 与 "start.js"（排除 su/sh/grep 等包装进程）。 */
    private fun procIsNodeStartJs(pid: Int): Boolean {
        if (pid <= 0) return false
        return runCatching {
            val cmdline = File("/proc/$pid/cmdline").readBytes()
                .toString(Charsets.UTF_8)
                .replace('\u0000', ' ')
            cmdline.contains("node") && cmdline.contains("start.js")
        }.getOrDefault(false)
    }

    /**
     * 探测 8080 上是不是**我们自己的** dsh 反代。
     *
     * 原先只看 TCP 连得上就认为「start.js 已在运行」：本机 8080 被别的 App 占用时
     * （真机上实测 Cortex 终端就占着），会让启动流程误判、直接跳过 node 启动，
     * 再白等 20s 健康检查超时回滚。现在要求响应里带 DSH 的页面标记。
     */
    private fun probe8080(): Boolean = runCatching {
        val conn = java.net.URL("http://127.0.0.1:$PROXY_PORT/").openConnection() as java.net.HttpURLConnection
        conn.connectTimeout = 400
        conn.readTimeout = 900
        conn.instanceFollowRedirects = false
        val code = conn.responseCode
        val body = if (code in 200..299) {
            conn.inputStream.bufferedReader().use { r ->
                val buf = CharArray(8192)
                val n = r.read(buf)
                if (n > 0) String(buf, 0, n) else ""
            }
        } else ""
        runCatching { conn.disconnect() }
        code in 200..399 && (body.contains("__DSH_BOOT__") || body.contains("/__dshago/"))
    }.getOrDefault(false)

    /**
     * 运行中服务的来源校验（修复升级残留：旧 APK 的 node 进程仍在跑，复用会导致 Web 会话
     * `Failed to fetch`）。来源 = 运行中 node 进程的 argv[0]（/proc/<pid>/cmdline）。
     * 若它来自 /data/app/ 下**非当前 APK** 的安装目录（升级后旧目录已删除，但旧进程 cmdline
     * 仍指向旧路径），则停止并重启；否则保持原「跳过启动」逻辑。
     */
    private fun handleRunning(ctx: Context): Boolean {
        val stale = staleApkSource(ctx)
        if (stale != null) {
            Log.i(
                TAG,
                "[init] 检测到旧 APK 残留服务（running=$stale current=${ctx.applicationInfo.nativeLibraryDir}），停止并重启",
            )
            restartFromStaleApk(ctx)
            return true
        }
        Log.i(TAG, "[init] 服务来自当前 APK，跳过启动")
        return true
    }

    /**
     * 停掉旧 APK 残留服务（start.js + DSH 子进程，复用 [stopService]），
     * 有界等待退出（最多 [STALE_STOP_WAIT_MS]、每 [STALE_POLL_MS] 检查一次）后，
     * 从当前 APK 的私有 runtime 重新启动 node。
     */
    private fun restartFromStaleApk(ctx: Context) {
        restarting = true
        try {
            val stopped = stopService(ctx)
            Log.i(TAG, "[init] 停止旧 APK 残留服务：stopService=$stopped")
            val deadline = System.currentTimeMillis() + STALE_STOP_WAIT_MS
            while (System.currentTimeMillis() < deadline && nodePids(ctx).isNotEmpty()) {
                Thread.sleep(STALE_POLL_MS)
            }
            if (nodePids(ctx).isNotEmpty()) {
                Log.w(TAG, "[init] 旧 APK 残留 node 停止失败（仍存活），仍尝试重启（可能端口冲突）")
            }
            val started = startPrivateOrNoRoot(ctx)
            Log.i(TAG, "[init] 停止并重启完成：started=$started")
        } finally {
            restarting = false
        }
    }

    /** 当前 APK 安装目录（sourceDir 的父目录，如 /data/app/com.dshago-<hash> 或 /data/app/~~xxx/<pkg>-<hash>）。 */
    private fun currentApkDir(ctx: Context): String? = runCatching {
        val src = ctx.applicationInfo.sourceDir
        if (src.isNullOrBlank()) return null
        File(src).parentFile?.absolutePath
    }.getOrNull()

    /** 运行中 node 进程 argv[0]（node 二进制路径）；读不到返回 null。 */
    private fun nodeArgv0(pid: Int): String? = runCatching {
        File("/proc/$pid/cmdline").readBytes().toString(Charsets.UTF_8).replace('\u0000', ' ')
    }.getOrNull()?.trim()?.split(Regex("\\s+"))?.firstOrNull()

    /**
     * 是否存在来自**旧 APK 安装目录**的 node 残留。升级后旧 APK 目录被删除，但旧 node 进程
     * 仍在跑，其 argv[0] 仍指向 /data/app/com.dshago-<oldhash>/lib/arm64/libnode.so。
     * 只要有一个运行中 node 的 argv[0] 位于 /data/app/ 且不属于当前 APK 目录，即视为残留。
     * @return 残留进程的 argv[0]（用于日志），否则 null
     */
    private fun staleApkSource(ctx: Context): String? {
        val current = currentApkDir(ctx) ?: return null
        for (pid in nodePids(ctx)) {
            val argv0 = nodeArgv0(pid) ?: continue
            if (argv0.startsWith("/data/app/") && !argv0.startsWith("$current/")) return argv0
        }
        return null
    }

    // ---------------------------------------------------------------- root 路径
    /**
     * root 启动（仅私有 runtime 缺失时的老部署路径）。
     *
     * su 次数最小化：① 一条 su 探测目录；② 必要时解压后一条 su chmod；
     * ③ 一条 su 完成「启动 node + 写 pid + 读 pid」。全部经
     * [RootBootstrap.runAsRoot]/[runAsRootOut]（失败会触发 invalidate + recover 状态机，
     * 即「root 被撤销」的检测点）。
     */
    private fun launchRoot(ctx: Context) {
        // root 目录未就位（缺 node 或 start.js）才从 assets 解压，避免重复搬运大文件。
        // 一条 su 同时判 node 可执行 + start.js 存在（marker "ready"）。
        val ready = RootBootstrap.runAsRootOut(
            ctx,
            "{ [ -x $DIR/bin/node ] || [ -x $DIR/node ]; } && [ -f $DIR/server/start.js ] && echo ready",
            PROBE_TIMEOUT_MS,
        ).contains("ready")
        if (!ready) {
            Log.i(TAG, "[init] $DIR 未就位，从 assets 解压 runtime（root 路径）")
            val hasTarGz = runCatching { ctx.assets.open("runtime.tar.gz").close() }.isSuccess
            if (hasTarGz) {
                TarGzExtractor.extract(ctx, "runtime.tar.gz", DIR) { entries, bytes ->
                    if (entries % 5000 == 0) {
                        Log.i(TAG, "[init] tar.gz 解压中… $entries 个条目（$bytes 字节）")
                    }
                }
            } else {
                AssetExtractor.extract(ctx, "runtime", DIR)
            }
            // 一条 su 批量 chmod（`; true` 保证 script 自身错误不改变「su 可用」判定；
            // su 被拒时进程不会跑起来，退出码非 0，状态机仍能识别）
            RootBootstrap.runAsRoot(
                ctx,
                "chmod 755 $DIR/bin/node $DIR/node 2>/dev/null; " +
                    "find $DIR/vendor-current -name '*.node' -exec chmod 755 {} \\; 2>/dev/null; true",
                CHMOD_TIMEOUT_MS,
            )
        }

        if (procIsNodeStartJs(readPid(File(DIR, "dsh.pid")))) return

        // DSH_VENDOR 必须指到 dsh 包本身（入口是 lib/bin.js）；DSH_ROOT/DSH_STATE 指到运行目录。
        // DSHAGO_ROOT_STATE：把 root 缓存状态告诉 start.js（深控 cgroup 在非 GRANTED 时自动跳过并写日志，
        // 不提示用户、不尝试 su）。读缓存不触发任何 su/弹窗。
        val rootState = RootBootstrap.cachedStateName(ctx)
        val homeDir = EngineLayout.dshHome(ctx).absolutePath
        EngineLayout.migrateUserData(ctx, File(DIR))
        // 一条 su：cd + 选择 node 相对路径 + nohup 后台启动 + 写 pid + 读回 pid
        val cmd = "cd $DIR && " +
            "N=./bin/node; [ -x \"\$N\" ] || N=./node; " +
            "DSH_VENDOR=$DIR/vendor-current/node_modules/@deepseek-ai/dsh " +
            "DSH_ROOT=$DIR DSH_STATE=$DIR DSH_HOME=$homeDir DSHAGO_ROOT_STATE=$rootState DSHAGO_PORT_AUTO=1 " +
            "nohup \"\$N\" server/start.js --port 0 --proxy-port $PROXY_PORT " +
            "--control-ticket ${ControlTicket.value} " +
            ">> $DIR/dsh.log 2>&1 & echo \$! > $DIR/dsh.pid; sleep 1; cat $DIR/dsh.pid 2>/dev/null"
        val pid = RootBootstrap.runAsRootOut(ctx, cmd, LAUNCH_TIMEOUT_MS)
        if (pid.isBlank()) {
            Log.w(TAG, "[init] root 启动命令未返回 pid（start 失败？）")
            RootBootstrap.su("echo 'start failed (no pid)' >> $DIR/dsh.log")
        } else {
            Log.i(TAG, "[init] root 启动命令下发：pid=$pid")
        }
    }

    // ---------------------------------------------------------------- 无 root 路径
    private fun launchNoRoot(ctx: Context): Boolean = startFrom(ctx, File(ctx.filesDir, "runtime"))

    /**
     * 从指定 runtime 目录用 ProcessBuilder 起 node（App uid 子进程），完整 env，pid 写 filesDir/dsh.pid。
     * 真机跑得通的就是这条路径（见 [launchNoRoot]）；应用内更新只是把目录换成切换后的新版本目录。
     */
    private fun startFrom(ctx: Context, runtimeDir: File): Boolean {
        // 优先用安装时解压到 nativeLibraryDir 的 node（jniLibs 的 libnode.so，依赖库同目录，
        // 由 CI 用 patchelf 统一了 soname）；缺失时回退 runtime/bin/node。
        val nativeNode = runCatching { File(ctx.applicationInfo.nativeLibraryDir, "libnode.so") }.getOrNull()
        val node = if (nativeNode != null && nativeNode.isFile) nativeNode else nodeBin(runtimeDir)
        if (node == null) {
            Log.w(TAG, "[init] 未找到 node 二进制（${runtimeDir.absolutePath}）")
            return false
        }
        val startJs = File(runtimeDir, "server/start.js")
        if (!startJs.isFile) {
            Log.w(TAG, "[init] 未找到 server/start.js（${runtimeDir.absolutePath}）")
            return false
        }

        val vendor = File(runtimeDir, "vendor-current/node_modules/@deepseek-ai/dsh")
        EngineLayout.migrateUserData(ctx, runtimeDir)
        val home = EngineLayout.dshHome(ctx)
        val tmp = File(runtimeDir, "tmp")
        val cert = File(runtimeDir, "etc/tls/cert.pem")
        val logFile = File(ctx.filesDir, "dsh.log")

        runCatching { home.mkdirs() }
        runCatching { tmp.mkdirs() }

        val pb = ProcessBuilder(
            node.absolutePath,
            "server/start.js",
            // 上游 dsh 也交给系统分配端口（主实例占着 7070 时不会再撞）
            "--port", "0",
            "--proxy-port", PROXY_PORT.toString(),
            // 控制面票据（P0-1）：反代用它对 /__dshago/… 做鉴权；页面侧通过 ?ctrl= 携带。
            "--control-ticket", ControlTicket.value,
        )
        pb.directory(runtimeDir)
        val env = pb.environment()
        env["DSH_VENDOR"] = vendor.absolutePath
        env["DSH_ROOT"] = runtimeDir.absolutePath
        env["DSH_STATE"] = runtimeDir.absolutePath
        env["DSH_HOME"] = home.absolutePath
        env["HOME"] = runtimeDir.absolutePath
        env["TMPDIR"] = tmp.absolutePath
        // 深控自动降级契约：默认按无 root。start.js 在非 GRANTED 时跳过 cgroup attach 并写日志
        // `[deep] cgroup skipped: root not granted`；LD_PRELOAD/seccomp/rlimit 不依赖 root 照常。
        // （只读 root 缓存，零 su、零弹窗、不探测。）
        env["DSHAGO_ROOT_STATE"] = RootBootstrap.cachedStateName(ctx)
        // 8080 被别的 App 占用时让 start.js 自己改绑系统分配的端口（空闲时仍用 8080）
        env["DSHAGO_PORT_AUTO"] = "1"
        if (cert.isFile) env["SSL_CERT_FILE"] = cert.absolutePath
        pb.redirectErrorStream(true)
        pb.redirectOutput(ProcessBuilder.Redirect.appendTo(logFile))

        return try {
            val proc = pb.start()
            childProcess = proc
            // 记录子进程 pid 到 pid 文件，供 isRunning() 精确校验（避免 8080 未绑定前的重复拉起）。
            runCatching {
                val pid = pidOf(proc)
                if (pid > 0) File(ctx.filesDir, "dsh.pid").writeText(pid.toString())
            }
            Log.i(TAG, "[init] 已 exec node（${runtimeDir.absolutePath}），日志 → ${logFile.absolutePath}")
            true
        } catch (t: Throwable) {
            Log.w(TAG, "[init] exec node 失败（${runtimeDir.absolutePath}）：${t.message}")
            false
        }
    }

    // ---------------------------------------------------------------- 更新后重启（私有 runtime）
    /**
     * 用指定 runtime 目录重启 node（应用内更新 apply 的成功/回滚路径都走这里）。
     *
     * 为什么不再复制到 /data/local/tmp：当前真实部署形态里 node 就是 App uid 子进程，直接 exec
     * `filesDir/runtime/bin/node`（见 [launchNoRoot]），私有目录本身就是可执行目录；再 `cp -a`
     * 约 1.1GB 的 vendor-current 到 /data/local/tmp 实测 64.8s，必然撑爆 su 的 15s 超时 →
     * 旧实现的「同步失败」直接让 apply 失败。这里改成：停旧 pid → 从私有目录起新进程，零大文件复制。
     *
     * 停旧进程只认 pid 文件 + /proc/<pid>/cmdline（须同时含 "node" 与 "start.js"，且属主是本 App
     * 的 uid 或 root），绝不用 `pkill -f 'start.js'` —— su/sh 包装进程自身的 cmdline 就含该串。
     *
     * @return 新 node 是否已下发启动（健康检查由调用方 RuntimeUpdater 做）
     */
    fun restartFromRuntimeDir(ctx: Context, runtimeDir: File): Boolean {
        restarting = true
        return try {
            val stopped = stopNode(ctx)
            if (!stopped) Log.w(TAG, "[update] 旧 node 未完全退出，仍尝试从新目录启动")
            val started = startFrom(ctx, runtimeDir)
            Log.i(TAG, "[update] 重启 node：dir=${runtimeDir.absolutePath} stopped=$stopped started=$started")
            started
        } finally {
            restarting = false
        }
    }

    /** 是否有本 App 的 node 在跑（pid 文件 + /proc 校验；不碰会误匹配 su/sh 包装进程的 pgrep）。 */
    fun isNodeRunning(ctx: Context): Boolean = nodePids(ctx).isNotEmpty()

    /**
     * 停掉本 App 启动的 node 服务（pid 文件 + /proc 扫描 + dsh 子进程 + 等待端口释放）。
     *
     * 供 [FirstRunInitializer] 回滚前调用：必须先停服务并确认进程退出，再 rename runtime 目录；
     * 否则正在运行的 node 会因模块目录被挪走而崩溃（Cannot find module .../yaml/dist/index.js）。
     */
    fun stopService(ctx: Context): Boolean = stopNode(ctx)

    /** 停掉所有本 App 的 node（pid 文件 + /proc 扫描），最多等 [STOP_TIMEOUT_MS]，返回是否已无残留。 */
    private fun stopNode(ctx: Context): Boolean {
        var pids = nodePids(ctx)
        if (pids.isEmpty()) {
            Log.i(TAG, "[update] 未发现运行中的 node 进程")
        } else {
            Log.i(TAG, "[update] 停止旧 node：${pids.joinToString(",")}")
            pids.forEach { killPid(it) }
            val deadline = System.currentTimeMillis() + STOP_TIMEOUT_MS
            while (System.currentTimeMillis() < deadline) {
                if (pids.none { isDshNode(it, ctx) }) break
                Thread.sleep(100L)
            }
            // 还有没退的（可能被系统/父进程保护），再补一轮 -9 后放弃等待
            pids = nodePids(ctx)
            pids.forEach {
                Log.w(TAG, "[update] node 未响应 kill，重试 -9：pid=$it")
                killPid(it)
            }
            Thread.sleep(300L)
        }
        // 只杀 start.js 父进程不够：它 spawn 的 dsh web 子进程（node lib/bin.js web --port 7070）
        // 会被 init 收养、继续占着 7070，新 node 起来后 webserver 插件 EADDRINUSE 直接退出
        // （2026-12-09 真机 e2e 实测，健康检查因此失败并误回滚）。
        val children = killDshChildren(ctx)
        if (children > 0) Log.i(TAG, "[update] 停止 dsh 子进程：$children 个")
        // 等端口真正释放（7070=dsh、8080=反代），否则新进程必抢端口失败。
        val deadline = System.currentTimeMillis() + STOP_TIMEOUT_MS
        while (System.currentTimeMillis() < deadline) {
            if (portFree(DSH_PORT) && portFree(PROXY_PORT)) return true
            Thread.sleep(100L)
        }
        Log.w(
            TAG,
            "[update] 端口未释放：7070free=${portFree(DSH_PORT)} 8080free=${portFree(PROXY_PORT)}",
        )
        return false
    }

    /**
     * 杀掉 dsh 的 web 子进程（`node .../dsh/lib/bin.js web --port 7070`）。
     *
     * 用「带 runtime 路径 + `bin[.]js`」的 pgrep 正则精确定位：
     *   - 方括号让 su/sh 包装进程自身的 cmdline（含字面量 `bin[.]js`）不匹配；
     *   - 路径限定确保不会误杀容器里别的 dsh（例如 /opt/node26 的那份，3080 会话）。
     *   - 目录段必须写 `runtime[^/]*` 而非 `runtime`：它同时匹配首启解压的软链目录
     *     `files/runtime` 和 RuntimeUpdater 解压出的 canonical 版本目录 `files/runtime-<ver>`。
     *     后者才是更新/回滚后 [restartFromRuntimeDir] 的 activeDir，它 spawn 的 dsh 子进程
     *     cmdline 是 `/data/data/<pkg>/files/runtime-0.2.3-alpha.5/.../lib/bin.js`；
     *     只写死 `runtime` 会漏掉这种形态 → 旧子进程存活并占住 7070（2026-12-10 降级复测）。
     */
    private fun killDshChildren(ctx: Context): Int {
        val rel = "/node_modules/@deepseek-ai/dsh/lib/bin[.]js"
        val files = ctx.filesDir.absolutePath
        val patterns = linkedSetOf(
            "$files/runtime[^/]*/vendor-current$rel",
            "/data/data/${ctx.packageName}/files/runtime[^/]*/vendor-current$rel",
            "/data/user/0/${ctx.packageName}/files/runtime[^/]*/vendor-current$rel",
            "$DIR/vendor-current$rel",
        )
        var killed = 0
        for (pat in patterns) {
            val out = if (RootBootstrap.hasRootCached(ctx)) {
                // 读缓存决定走不走 root：不会再为了这一句探测一次 su
                RootBootstrap.suOut("pgrep -f '$pat' 2>/dev/null")
            } else {
                runCatching {
                    Runtime.getRuntime().exec(arrayOf("pgrep", "-f", pat))
                        .inputStream.bufferedReader().use { it.readText().trim() }
                }.getOrDefault("")
            }
            for (line in out.lines()) {
                val pid = line.trim().toIntOrNull() ?: continue
                if (pid == android.os.Process.myPid()) continue
                killPid(pid)
                killed++
            }
        }
        return killed
    }

    /** 轻量 TCP 探测端口是否空闲（能 bind 即空闲）。 */
    private fun portFree(port: Int): Boolean = runCatching {
        java.net.ServerSocket().use { s ->
            s.reuseAddress = true
            s.bind(java.net.InetSocketAddress("127.0.0.1", port))
            true
        }
    }.getOrDefault(false)

    /**
     * kill -9 单个 pid：同 uid 先用 Process.sendSignal（node 是 App 子进程，无需 root），
     * 失败再回退 /system/bin/kill，最后才走 su（root 起的旧版 node）。
     */
    private fun killPid(pid: Int) {
        if (pid <= 0) return
        val direct = runCatching {
            android.os.Process.sendSignal(pid, 9)
            true
        }.getOrDefault(false)
        if (direct) return
        val exit = runCatching {
            Runtime.getRuntime().exec(arrayOf("kill", "-9", pid.toString()))
                .waitFor(2, TimeUnit.SECONDS)
        }.getOrDefault(-1)
        if (exit == 0) return
        // 最后的兜底（root 起的旧 node）：kill 是瞬时命令，给 5s 足够
        RootBootstrap.su("kill -9 $pid 2>/dev/null", 5_000L)
    }

    /** 收集本 App 的 node 进程 pid：pid 文件优先，再扫 /proc（防 pid 文件丢失/陈旧）。 */
    private fun nodePids(ctx: Context): List<Int> {
        val out = LinkedHashSet<Int>()
        for (f in listOf(File(ctx.filesDir, "dsh.pid"), File(DIR, "dsh.pid"))) {
            val pid = readPid(f)
            if (isDshNode(pid, ctx)) out.add(pid)
        }
        val entries = runCatching { File("/proc").list() }.getOrNull() ?: return out.toList()
        for (name in entries) {
            val pid = name.toIntOrNull() ?: continue
            if (pid in out) continue
            if (isDshNode(pid, ctx)) out.add(pid)
        }
        return out.toList()
    }

    /**
     * /proc/<pid>/cmdline 是否是一个 dsh node：须同时含 "node" 与 "start.js"（排除 su/sh/grep 包装进程），
     * 再加属主约束——本 App uid 的子进程、或 uid=0 的 root 进程（老部署从 /data/local/tmp 起，
     * cmdline 是相对路径 ./bin/node，看不出目录，只能靠 uid 认）；其它 uid 必须 cmdline 带我们的路径。
     */
    private fun isDshNode(pid: Int, ctx: Context): Boolean {
        if (pid <= 0 || pid == android.os.Process.myPid()) return false
        val cmdline = runCatching {
            File("/proc/$pid/cmdline").readBytes().toString(Charsets.UTF_8).replace('\u0000', ' ')
        }.getOrNull() ?: return false
        if (!cmdline.contains("node") || !cmdline.contains("start.js")) return false
        val uid = uidOf(pid)
        return uid == android.os.Process.myUid() || uid == 0 ||
            cmdline.contains(ctx.filesDir.absolutePath) || cmdline.contains(DIR)
    }

    /** 读 /proc/<pid>/status 的 Uid（第一个字段）；读不到返回 -1。 */
    private fun uidOf(pid: Int): Int = runCatching {
        File("/proc/$pid/status").readLines()
            .firstOrNull { it.startsWith("Uid:") }
            ?.removePrefix("Uid:")?.trim()?.split(Regex("\\s+"))?.firstOrNull()?.toInt()
    }.getOrNull() ?: -1

    /** 反射取 Process 的子进程 pid（API 28 无 Process.pid()；targetSdk 28 不受 hidden API 限制）。 */
    private fun pidOf(p: Process): Int = runCatching {
        val f = p.javaClass.getDeclaredField("pid")
        f.isAccessible = true
        f.getInt(p)
    }.getOrDefault(-1)
}
