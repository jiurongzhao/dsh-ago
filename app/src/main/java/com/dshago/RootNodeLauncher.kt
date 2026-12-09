package com.dshago

import android.content.Context
import android.util.Log
import java.io.File
import java.net.Socket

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
    private const val DIR = "/data/local/tmp/dsh-ago"
    private const val DSH_PORT = 7070
    private const val PROXY_PORT = 8080

    /** 是否有 root（su -c id 成功）。 */
    fun hasRoot(): Boolean = RootBootstrap.su("id")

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
        if (isRunning(ctx)) {
            Log.i(TAG, "[init] start.js 已在运行，跳过启动")
            return true
        }
        return if (hasRoot()) {
            launchRoot(ctx)
            true
        } else {
            launchNoRoot(ctx)
        }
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

    /** 轻量 TCP 探测 8080（连得上即视为服务在跑）。 */
    private fun probe8080(): Boolean = runCatching {
        Socket("127.0.0.1", PROXY_PORT).use { true }
    }.getOrDefault(false)

    // ---------------------------------------------------------------- root 路径
    private fun launchRoot(ctx: Context) {
        // root 目录未就位（缺 node 或 start.js）才从 assets 解压，避免重复搬运大文件。
        val nodeOk = RootBootstrap.suOut("test -x $DIR/bin/node -o -x $DIR/node && echo ok").isNotBlank()
        val entryOk = RootBootstrap.suOut("test -f $DIR/server/start.js && echo ok").isNotBlank()
        if (!nodeOk || !entryOk) {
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
            RootBootstrap.su("chmod 755 $DIR/bin/node $DIR/node 2>/dev/null")
            RootBootstrap.su("find $DIR/vendor-current -name '*.node' -exec chmod 755 {} \\; 2>/dev/null")
        }

        if (procIsNodeStartJs(readPid(File(DIR, "dsh.pid")))) return

        val nodeRel = if (File(DIR, "bin/node").isFile) "./bin/node" else "./node"
        // DSH_VENDOR 必须指到 dsh 包本身（入口是 lib/bin.js）；DSH_ROOT/DSH_STATE 指到运行目录。
        val cmd = "cd $DIR && " +
            "DSH_VENDOR=$DIR/vendor-current/node_modules/@deepseek-ai/dsh " +
            "DSH_ROOT=$DIR DSH_STATE=$DIR DSH_HOME=$DIR/.dsh " +
            "nohup $nodeRel server/start.js --port $DSH_PORT --proxy-port $PROXY_PORT " +
            ">> $DIR/dsh.log 2>&1 & echo \$! > $DIR/dsh.pid"
        RootBootstrap.su("mkdir -p $DIR")
        val ok = RootBootstrap.su(cmd)
        Log.i(TAG, "[init] root 启动命令下发：ok=$ok")
        val pid = RootBootstrap.suOut("cat $DIR/dsh.pid 2>/dev/null")
        if (pid.isBlank()) {
            RootBootstrap.su("echo 'start failed' >> $DIR/dsh.log")
        }
    }

    // ---------------------------------------------------------------- 无 root 路径
    private fun launchNoRoot(ctx: Context): Boolean {
        val runtimeDir = File(ctx.filesDir, "runtime")
        val node = nodeBin(runtimeDir)
        if (node == null) {
            Log.w(TAG, "[init] 无 root 路径未找到 node 二进制（${runtimeDir.absolutePath}）")
            return false
        }
        val startJs = File(runtimeDir, "server/start.js")
        if (!startJs.isFile) {
            Log.w(TAG, "[init] 无 root 路径未找到 server/start.js")
            return false
        }

        val vendor = File(runtimeDir, "vendor-current/node_modules/@deepseek-ai/dsh")
        val home = File(runtimeDir, ".dsh")
        val tmp = File(runtimeDir, "tmp")
        val cert = File(runtimeDir, "etc/tls/cert.pem")
        val logFile = File(ctx.filesDir, "dsh.log")

        runCatching { home.mkdirs() }
        runCatching { tmp.mkdirs() }

        val pb = ProcessBuilder(
            node.absolutePath,
            "server/start.js",
            "--port", DSH_PORT.toString(),
            "--proxy-port", PROXY_PORT.toString(),
        )
        pb.directory(runtimeDir)
        val env = pb.environment()
        env["DSH_VENDOR"] = vendor.absolutePath
        env["DSH_ROOT"] = runtimeDir.absolutePath
        env["DSH_STATE"] = runtimeDir.absolutePath
        env["DSH_HOME"] = home.absolutePath
        env["HOME"] = runtimeDir.absolutePath
        env["TMPDIR"] = tmp.absolutePath
        if (cert.isFile) env["SSL_CERT_FILE"] = cert.absolutePath
        pb.redirectErrorStream(true)
        pb.redirectOutput(ProcessBuilder.Redirect.appendTo(logFile))

        return try {
            val proc = pb.start()
            // 记录子进程 pid 到 pid 文件，供 isRunning() 精确校验（避免 8080 未绑定前的重复拉起）。
            runCatching {
                val pid = pidOf(proc)
                if (pid > 0) File(ctx.filesDir, "dsh.pid").writeText(pid.toString())
            }
            Log.i(TAG, "[init] 无 root 已 exec node，日志 → ${logFile.absolutePath}")
            true
        } catch (t: Throwable) {
            Log.w(TAG, "[init] 无 root exec node 失败：${t.message}")
            false
        }
    }

    /** 反射取 Process 的子进程 pid（API 28 无 Process.pid()；targetSdk 28 不受 hidden API 限制）。 */
    private fun pidOf(p: Process): Int = runCatching {
        val f = p.javaClass.getDeclaredField("pid")
        f.isAccessible = true
        f.getInt(p)
    }.getOrDefault(-1)
}
