package com.dshago

import android.content.Context
import android.net.LocalServerSocket
import android.net.LocalSocket
import android.os.Process
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Locale
import java.util.concurrent.TimeUnit

/**
 * App 进程内的「更新控制服务」：127.0.0.1 上的极简 HTTP/1.1 + token 鉴权。
 *
 * 为什么需要它：官方设置页（浏览器里的 DSH Web 界面）跑在页面里，没法直接调 Kotlin 的
 * [RuntimeUpdater] / [KernelUpdater]；但页面能拿到反代 8080 上的
 * `GET /__dshago/bridge.json`（见 server/start.js），从里面读出本服务的端口与 token，
 * 再用 `fetch` 调本服务 → 检查 / 应用更新。**只有用户点击才会触发**，本服务不做任何轮询或自动更新。
 *
 * 数据流（契约，插件侧必须一致）：
 *   1. 启动时绑定 127.0.0.1 的端口（18091 起最多试 21 个），生成 32 位 hex token；
 *   2. 把 `{"port":N,"token":"..."}` 写到 `filesDir/runtime/dshago-bridge.json`
 *      （runtime 通常是软链，写进去正好落在当前活动版本目录；失败回退 `filesDir/dshago-bridge.json`）；
 *   3. server/start.js 的 `GET /__dshago/bridge.json` 读同一个文件并反代给页面；
 *   4. 页面带 `X-DSHAGO-TOKEN` 调本服务：
 *      - `GET  /status` → 版本 / 忙碌状态 / 可用更新；
 *      - `POST /check`  → 202，后台跑 RuntimeUpdater.check + KernelUpdater.check；
 *      - `POST /apply`  → 202，body `{"targets":["runtime","kernel"]}`（缺省两项），后台顺序执行。
 *
 * 安全：
 *   - 只绑 127.0.0.1，且除 CORS 预检（OPTIONS）外一律校验 token，校验失败 401；
 *   - token 只写进 App 私有目录的 bridge 文件，别处不落盘、不打日志；
 *   - 任何异常都 catch + log（tag dshago），绝不让控制服务把 App 搞崩。
 */
object UpdateControlServer {

    const val TAG = "dshago"

    /** bridge 文件名（App 写入 filesDir/runtime/，server/start.js 从 DSH_STATE 读）。 */
    const val BRIDGE_FILE = "dshago-bridge.json"

    /** 端口起点（契约固定，插件只读 bridge 文件、不写死端口）。 */
    const val PORT_START = 18091

    /** 端口尝试次数：18091..18111（起点 +0..+20）。 */
    const val PORT_ATTEMPTS = 21

    /** 页面来源：反代 8080。 */
    private const val CORS_ORIGIN = "http://127.0.0.1:8080"
    private const val TOKEN_HEADER = "X-DSHAGO-TOKEN"

    /**
     * 本机 Unix socket 名（P0-1），**抽象命名空间**。
     *
     * Android 没有公开的「文件系统命名空间」服务端 API（`LocalServerSocket(String)` 只走抽象
     * 命名空间，也没有 `LocalServerSocket(LocalSocketAddress)` 构造器），所以这里用抽象名，
     * 由 `SO_PEERCRED` 做真正的门禁：非本 App uid、非 root 的连接一律拒绝。
     * 抽象 socket 没有路径权限，反代侧连接时需要 `\0` 前缀（bridge 的 unix 字段里带上）。
     */
    private const val UNIX_SOCKET_NAME = "dshago-control"

    /** 请求行/头/体的上限：控制服务的请求都很小，超限直接拒绝（防内存被撑爆）。 */
    private const val MAX_LINE_BYTES = 8 * 1024
    private const val MAX_HEADER_BYTES = 16 * 1024
    private const val MAX_BODY_BYTES = 64 * 1024

    /** 单连接读写超时。 */
    private const val SOCKET_TIMEOUT_MS = 15_000

    /** `bin/node --version` 的超时（node 起不来时别把 /status 卡死）。 */
    private const val NODE_VERSION_TIMEOUT_MS = 5_000L

    private const val TOKEN_BYTES = 16
    private const val TOKEN_HEX_LENGTH = 32

    // ---------------------------------------------------------------- 服务实例状态
    private val startLock = Any()

    /** 绑定成功的监听 socket；null = 还没启动（或启动失败）。 */
    @Volatile
    private var serverSocket: ServerSocket? = null
    private var unixServerSocket: LocalServerSocket? = null

    /** 实际监听端口（0 表示未启动）。 */
    @Volatile
    var port: Int = 0
        private set

    /** 本次进程的鉴权 token（32 位 hex）；空串 = 未启动。 */
    @Volatile
    var token: String = ""
        private set

    // ---------------------------------------------------------------- 操作状态（跨线程读写）
    private val opLock = Any()

    @Volatile
    private var busy = false

    @Volatile
    private var stage = "空闲"

    @Volatile
    private var percent = 0

    /** 最近一次操作留下的错误；null = 无错误。 */
    @Volatile
    private var error: String? = null

    /** 最近一次 check 的结果；初始 false（还没检查过 ≠ 没有更新）。 */
    @Volatile
    private var runtimeUpdateAvailable = false

    @Volatile
    private var kernelUpdateAvailable = false

    /** node 版本缓存（`bin/node --version`）；runtime 更新后清空重新取。 */
    @Volatile
    private var nodeVersionCache: String? = null

    // ================================================================ 启动 / 停止
    /**
     * 启动控制服务（幂等）。
     *
     * 重复调用时只重写 bridge 文件：App 进程可能在 runtime 软链切换前后多次进
     * InitActivity/MainActivity，重写一次能保证 node 侧始终读到当前实例的端口与 token。
     * 失败只 log，不抛（由调用方在 Activity onCreate 里直接调，不能影响启动）。
     */
    fun start(ctx: Context) {
        val app = ctx.applicationContext ?: ctx
        runCatching { LlmGateway.ensureControlLoaded(app) }   // 启动即加载持久化配置
        synchronized(startLock) {
            if (serverSocket != null) {
                // 已启动：bridge 文件可能已被更新切走（runtime 软链换了），再写一次
                runCatching { writeBridge(app) }
                return
            }
            try {
                val socket = bindLoopback() ?: run {
                    log("控制服务启动失败：18091 起 ${PORT_ATTEMPTS} 个端口都不可用")
                    return
                }
                val tok = newToken()
                serverSocket = socket
                port = socket.localPort
                token = tok
                writeBridge(app)
                val thread = Thread({ acceptLoop(socket, app) }, "dshago-control-accept")
                thread.isDaemon = true
                thread.start()
                // 同机 Unix socket（P0-1）：给反代一条「不经 TCP、不暴露 token」的通道；
                // 连接侧用 SO_PEERCRED 校验 uid，只放行本 App 与 root。
                unixServerSocket = bindUnix(app)?.also { unix ->
                    val ut = Thread({ acceptUnixLoop(unix, app) }, "dshago-control-unix-accept")
                    ut.isDaemon = true
                    ut.start()
                }
                log("控制服务已监听 127.0.0.1:$port（token 已写入 $BRIDGE_FILE）")
            } catch (t: Throwable) {
                log("控制服务启动异常：${t.javaClass.simpleName}: ${t.message}")
                runCatching { serverSocket?.close() }
                serverSocket = null
                port = 0
                token = ""
            }
        }
    }

    /** 关闭控制服务（测试/退出用；App 正常流程不需要调）。 */
    fun stop() {
        synchronized(startLock) {
            runCatching { serverSocket?.close() }
            runCatching { unixServerSocket?.close() }
            serverSocket = null
            unixServerSocket = null
            port = 0
            token = ""
        }
    }

    /** 127.0.0.1 上从 [PORT_START] 起找第一个可用端口；全占满返回 null。 */
    private fun bindLoopback(): ServerSocket? {
        val loopback = InetAddress.getByName("127.0.0.1")
        for (i in 0 until PORT_ATTEMPTS) {
            val candidate = PORT_START + i
            val socket = try {
                ServerSocket()
            } catch (t: Throwable) {
                return null
            }
            try {
                socket.reuseAddress = true
                socket.bind(InetSocketAddress(loopback, candidate))
                return socket
            } catch (t: Throwable) {
                log("端口 $candidate 不可用（${t.javaClass.simpleName}），尝试下一个")
                runCatching { socket.close() }
            }
        }
        return null
    }

    /**
     * 绑定本机 Unix socket（P0-1，抽象命名空间）。
     *
     * 为什么要有它：TCP 18091 上的 token 必须交给页面，而页面与同机任意进程同处一个信任域，
     * HTTP 层没有身份可用。Unix socket 能拿到对端 uid，才谈得上「只有页面能调」。
     */
    private fun bindUnix(@Suppress("UNUSED_PARAMETER") ctx: Context): LocalServerSocket? = try {
        LocalServerSocket(UNIX_SOCKET_NAME)
    } catch (t: Throwable) {
        log("Unix 控制 socket 启动失败：${t.javaClass.simpleName}: ${t.message}")
        null
    }

    /** Unix socket 接受循环：每个连接先查 SO_PEERCRED，uid 不符直接关掉。 */
    private fun acceptUnixLoop(server: LocalServerSocket, ctx: Context) {
        while (true) {
            val client = try {
                server.accept()
            } catch (t: Throwable) {
                log("Unix 控制 socket 已停止：${t.javaClass.simpleName}")
                break
            }
            val uid = runCatching { client.peerCredentials.uid }.getOrNull()
            val myUid = Process.myUid()
            if (uid == null || (uid != myUid && uid != 0)) {
                log("拒绝 Unix 控制连接：peer uid=${uid ?: "unknown"}（本 App uid=$myUid）")
                runCatching { client.close() }
                continue
            }
            try {
                val thread = Thread({ handleUnixConnection(client, ctx) }, "dshago-control-unix-conn")
                thread.isDaemon = true
                thread.start()
            } catch (t: Throwable) {
                log("起 Unix 连接线程失败：${t.message}")
                runCatching { client.close() }
            }
        }
    }

    /** Unix 连接：复用同一套 HTTP 解析与 route()，只换了一对输入输出流。 */
    private fun handleUnixConnection(socket: LocalSocket, ctx: Context) {
        try {
            runCatching { socket.setSoTimeout(SOCKET_TIMEOUT_MS) }
            val out = socket.outputStream
            val request = readRequest(socket.inputStream)
            if (request == null) {
                writeJson(out, 400, errorJson("bad request"))
                return
            }
            route(request, out, ctx, trustedPeer = true)
        } catch (t: Throwable) {
            log("Unix 控制连接异常：${t.javaClass.simpleName}: ${t.message}")
        } finally {
            runCatching { socket.close() }
        }
    }

    /** 32 位 hex（16 字节 SecureRandom）。 */
    private fun newToken(): String {
        val bytes = ByteArray(TOKEN_BYTES)
        SecureRandom().nextBytes(bytes)
        val sb = StringBuilder(TOKEN_HEX_LENGTH)
        for (b in bytes) {
            val v = b.toInt() and 0xFF
            sb.append(HEX[v ushr 4]).append(HEX[v and 0x0F])
        }
        return sb.toString()
    }

    /**
     * 写 bridge 文件：`filesDir/runtime/dshago-bridge.json`（穿过软链写当前活动目录），
     * 失败回退 `filesDir/dshago-bridge.json`。内容固定 `{"port":N,"token":"..."}`。
     */
    private fun writeBridge(ctx: Context) {
        if (port <= 0 || token.isEmpty()) return
        val doc = JSONObject().put("port", port).put("token", token)
        // 带上 Unix socket 名（抽象命名空间，带 \0 前缀供 Node/uv 识别）：
        // 反代可改走 socket——不进 TCP、不依赖 token，页面无需知道 token。
        runCatching { doc.put("unix", "\u0000" + UNIX_SOCKET_NAME) }
        val text = doc.toString()
        val primary = File(ctx.filesDir, RuntimeUpdater.ACTIVE_DIR + File.separator + BRIDGE_FILE)
        if (writeTextQuiet(primary, text)) {
            log("bridge 已写入 ${primary.absolutePath}")
            return
        }
        val fallback = File(ctx.filesDir, BRIDGE_FILE)
        if (writeTextQuiet(fallback, text)) {
            log("bridge 写入 runtime 失败，已回退 ${fallback.absolutePath}")
        } else {
            log("bridge 写入失败（runtime 与 filesDir 都不可写）")
        }
    }

    private fun writeTextQuiet(file: File, text: String): Boolean = runCatching {
        file.parentFile?.mkdirs()
        file.writeText(text)
        true
    }.getOrDefault(false)

    // ================================================================ 连接 / 请求解析
    private fun acceptLoop(socket: ServerSocket, ctx: Context) {
        while (!socket.isClosed) {
            val client = try {
                socket.accept()
            } catch (t: Throwable) {
                if (!socket.isClosed) log("accept 失败：${t.javaClass.simpleName}: ${t.message}")
                break
            }
            try {
                val thread = Thread({ handleConnection(client, ctx) }, "dshago-control-conn")
                thread.isDaemon = true
                thread.start()
            } catch (t: Throwable) {
                log("起连接线程失败：${t.message}")
                runCatching { client.close() }
            }
        }
    }

    private fun handleConnection(socket: Socket, ctx: Context) {
        try {
            socket.soTimeout = SOCKET_TIMEOUT_MS
            socket.tcpNoDelay = true
            val out = socket.getOutputStream()
            val request = readRequest(socket.getInputStream())
            if (request == null) {
                writeJson(out, 400, errorJson("bad request"))
                return
            }
            route(request, out, ctx)
        } catch (t: SocketTimeoutException) {
            log("控制服务连接读超时")
        } catch (t: Throwable) {
            log("控制服务连接异常：${t.javaClass.simpleName}: ${t.message}")
        } finally {
            runCatching { socket.close() }
        }
    }

    private data class HttpRequest(
        val method: String,
        val target: String,
        val headers: Map<String, String>,
        val body: ByteArray,
    )

    /** 解析 request line + headers + Content-Length body；格式非法/超限返回 null。 */
    private fun readRequest(input: InputStream): HttpRequest? {
        val requestLine = readLine(input) ?: return null
        val parts = requestLine.trim().split(WHITESPACE)
        if (parts.size < 2) return null
        val method = parts[0].uppercase(Locale.US)
        val target = parts[1]
        if (method.isEmpty() || !target.startsWith("/")) return null

        val headers = LinkedHashMap<String, String>()
        var headerBytes = requestLine.length
        while (true) {
            val line = readLine(input) ?: break
            if (line.isEmpty()) break
            headerBytes += line.length
            if (headerBytes > MAX_HEADER_BYTES) return null
            val colon = line.indexOf(':')
            if (colon <= 0) continue
            val name = line.substring(0, colon).trim().lowercase(Locale.US)
            val value = line.substring(colon + 1).trim()
            if (name.isNotEmpty()) headers[name] = value
        }

        val length = headers["content-length"]?.toIntOrNull() ?: 0
        if (length < 0 || length > MAX_BODY_BYTES) return null
        val body = if (length > 0) {
            val buf = ByteArray(length)
            var off = 0
            while (off < length) {
                val n = input.read(buf, off, length - off)
                if (n < 0) return null
                off += n
            }
            buf
        } else {
            ByteArray(0)
        }
        return HttpRequest(method, target, headers, body)
    }

    /** 读一行（到 '\n'，去掉 '\r'）；EOF 返回 null，超长返回 null。 */
    private fun readLine(input: InputStream): String? {
        val buffer = ByteArrayOutputStream()
        while (true) {
            val b = input.read()
            if (b < 0) return if (buffer.size() == 0) null else buffer.toString("UTF-8")
            if (b == '\n'.code) break
            if (buffer.size() >= MAX_LINE_BYTES) return null
            if (b != '\r'.code) buffer.write(b)
        }
        return buffer.toString("UTF-8")
    }

    // ================================================================ 路由
    /** 临时调试：在 App uid 下用 proot 跑 Alpine，验证完整 Linux PoC。 */
    private fun runLinuxProbe(ctx: Context, out: OutputStream) {
        try {
            val dir = LinuxEnvironment.readyRoot(ctx) ?: java.io.File(ctx.filesDir, "linux-poc")
            val proot = java.io.File(dir, "proot")
            val rootfs = java.io.File(dir, "rootfs")
            if (!proot.exists() || !rootfs.exists()) {
                writeJson(out, 500, errorJson("linux-poc 未部署（缺 proot/rootfs）"))
                return
            }
            // 验证 DSH bash shim（runtime/bin/bash）是否真的把命令送进 proot Linux。
            val shim = java.io.File(ctx.filesDir, "runtime/bin/bash")
            val pb = ProcessBuilder(shim.absolutePath, "-c", "uname -a; cat /etc/alpine-release; node -v; echo PWD=\$PWD")
            pb.directory(dir)
            pb.redirectErrorStream(true)
            val proc = pb.start()
            val text = proc.inputStream.bufferedReader().readText()
            val done = proc.waitFor(20, java.util.concurrent.TimeUnit.SECONDS)
            if (!done) proc.destroyForcibly()
            writeJson(out, 200, JSONObject()
                .put("ok", done)
                .put("code", if (done) proc.exitValue() else -1)
                .put("output", text.take(4000)))
        } catch (t: Throwable) {
            writeJson(out, 500, errorJson("probe 失败: ${t.message}"))
        }
    }

    /** P2.1 基准：拆分 proot 启动/执行开销（App uid）。 */
    private fun runLinuxBench(ctx: Context, out: OutputStream) {
        try {
            val dir = LinuxEnvironment.readyRoot(ctx) ?: java.io.File(ctx.filesDir, "linux-poc")
            val proot = java.io.File(dir, "proot")
            val rootfs = java.io.File(dir, "rootfs")
            val loader = java.io.File(dir, "libexec/proot/loader")
            val hello = java.io.File(rootfs, "bin/hello-static")
            val bbs = java.io.File(rootfs, "busybox-static")
            if (!proot.exists() || !rootfs.exists() || !loader.exists()) {
                writeJson(out, 500, errorJson("linux-poc 未部署完整"))
                return
            }
            val tmp = java.io.File(ctx.cacheDir, "proot-tmp").apply { mkdirs() }
            fun env(): MutableMap<String, String> = HashMap<String, String>().apply {
                put("LD_LIBRARY_PATH", java.io.File(dir, "lib").absolutePath + ":" + dir.absolutePath)
                put("PROOT_LOADER", loader.absolutePath)
                put("TMPDIR", tmp.absolutePath)
                put("PROOT_TMP_DIR", tmp.absolutePath)
            }
            fun timeRun(cmd: List<String>, cwd: java.io.File, envs: Map<String, String>): Long {
                val t0 = System.nanoTime()
                val pb = ProcessBuilder(cmd).directory(cwd)
                pb.environment().putAll(envs)
                val proc = pb.start()
                proc.inputStream.readBytes()
                proc.waitFor(30, java.util.concurrent.TimeUnit.SECONDS)
                return (System.nanoTime() - t0) / 1_000_000
            }
            val prootTrue = (1..10).map {
                timeRun(listOf(proot.absolutePath, "-r", rootfs.absolutePath, "-w", "/", "/bin/busybox", "true"), dir, env())
            }.sorted()
            val directTrue = (1..10).map {
                timeRun(listOf(hello.absolutePath), dir, emptyMap())
            }.sorted()
            val nativeFind = (1..5).map {
                timeRun(listOf(bbs.absolutePath, "find", rootfs.absolutePath, "-type", "f"), dir, emptyMap())
            }.sorted()
            val prootFind = (1..5).map {
                timeRun(listOf(proot.absolutePath, "-r", rootfs.absolutePath, "-w", "/", "/busybox-static", "find", "/", "-type", "f"), dir, env())
            }.sorted()
            val envNoSec = env().apply { put("PROOT_NO_SECCOMP", "1") }
            val prootFindNoSec = (1..5).map {
                timeRun(listOf(proot.absolutePath, "-r", rootfs.absolutePath, "-w", "/", "/busybox-static", "find", "/", "-type", "f"), dir, envNoSec)
            }.sorted()
            val prootCat = (1..10).map {
                timeRun(listOf(proot.absolutePath, "-r", rootfs.absolutePath, "-w", "/", "/bin/busybox", "uname"), dir, env())
            }.sorted()
            fun stats(xs: List<Long>) = JSONObject()
                .put("min", xs.first()).put("median", xs[xs.size / 2]).put("max", xs.last())
            writeJson(out, 200, JSONObject()
                .put("ok", true)
                .put("proot_true_ms", stats(prootTrue))
                .put("direct_true_ms", stats(directTrue))
                .put("proot_uname_ms", stats(prootCat))
                .put("native_find_ms", stats(nativeFind))
                .put("proot_find_ms", stats(prootFind))
                .put("proot_find_noseccomp_ms", stats(prootFindNoSec)))
        } catch (t: Throwable) {
            writeJson(out, 500, errorJson("bench 失败: ${t.message}"))
        }
    }

    /** 临时：以 App uid 执行 files/linux/<name>（seccomp user-notif 能力测试）。 */
    private fun runBinary(ctx: Context, out: OutputStream, name: String) {
        try {
            val f = java.io.File(ctx.filesDir, "linux/$name")
            if (!f.isFile) { writeJson(out, 500, errorJson("missing $name")); return }
            val pb = ProcessBuilder(f.absolutePath)
            pb.directory(java.io.File(ctx.filesDir, "linux"))
            pb.redirectErrorStream(true)
            val proc = pb.start()
            val text = proc.inputStream.bufferedReader().readText()
            val done = proc.waitFor(15, java.util.concurrent.TimeUnit.SECONDS)
            if (!done) proc.destroyForcibly()
            writeJson(out, 200, JSONObject().put("ok", done).put("output", text.take(4000)))
        } catch (t: Throwable) {
            writeJson(out, 500, errorJson("binary 失败: ${t.message}"))
        }
    }

    /** 临时：用 PRoot 跑 rootfs/nat（300 openat）做同机基准。 */
    private fun runProotBench(ctx: Context, out: OutputStream) {
        try {
            val dir = LinuxEnvironment.readyRoot(ctx) ?: java.io.File(ctx.filesDir, "linux-poc")
            val proot = java.io.File(dir, "proot")
            val rootfs = java.io.File(dir, "rootfs")
            val tmp = java.io.File(ctx.cacheDir, "proot-tmp").apply { mkdirs() }
            val pb = ProcessBuilder(proot.absolutePath, "-r", rootfs.absolutePath, "-w", "/", "/nat")
            pb.directory(dir)
            pb.environment()["LD_LIBRARY_PATH"] = java.io.File(dir, "lib").absolutePath + ":" + dir.absolutePath
            pb.environment()["PROOT_LOADER"] = java.io.File(dir, "libexec/proot/loader").absolutePath
            pb.environment()["TMPDIR"] = tmp.absolutePath
            pb.environment()["PROOT_TMP_DIR"] = tmp.absolutePath
            pb.redirectErrorStream(true)
            val proc = pb.start()
            val text = proc.inputStream.bufferedReader().readText()
            val done = proc.waitFor(30, java.util.concurrent.TimeUnit.SECONDS)
            if (!done) proc.destroyForcibly()
            writeJson(out, 200, JSONObject().put("ok", done).put("output", text.take(4000)))
        } catch (t: Throwable) {
            writeJson(out, 500, errorJson("prootbench 失败: ${t.message}"))
        }
    }

    /** GET /apk-check：检查 GitHub 最新 Release 的 APK（不下载）。 */
    private fun runApkCheck(ctx: Context, out: OutputStream) {
        val installed = AppUpdater.installedVersion(ctx)
        val r = AppUpdater.check()
        if (r.isSuccess) {
            val info = r.getOrThrow()
            writeJson(out, 200, JSONObject().put("ok", true)
                .put("installed", installed)
                .put("latest", info.version)
                .put("url", info.url)
                .put("size", info.size)
                .put("notes", info.notes))
        } else {
            writeJson(out, 200, errorJson("检查失败: ${r.exceptionOrNull()?.message}").put("installed", installed))
        }
    }

    /** GET /v1/capabilities：控制面版本 + 能力清单 + 环境探测（只读、无副作用）。 */
    private fun runCapabilities(ctx: Context, out: OutputStream) {
        val runtime = java.io.File(ctx.filesDir, "runtime")
        val linux = java.io.File(ctx.filesDir, "linux")
        val dshHome = EngineLayout.dshHome(ctx)
        val features = JSONObject()
            .put("engine_upgrade", java.io.File(runtime, "server/start.js").isFile)
            .put("engine_transactional", true)
            .put("rootfast", java.io.File(linux, "rootfastd").isFile)
            .put("membrane", java.io.File(runtime, "control/hook.mjs").isFile)
            .put("apk_update", true)
            .put("deep_tier", java.io.File(runtime, "control/policy.json").isFile)
        val body = JSONObject()
            .put("ok", true)
            .put("schema", 1)
            .put("control_version", 1)
            .put("app_version", AppUpdater.installedVersion(ctx))
            .put("sync_epoch", System.currentTimeMillis())
            .put("features", features)
            .put("paths", JSONObject()
                .put("runtime", runtime.absolutePath)
                .put("dsh_home", dshHome.absolutePath)
                .put("linux", linux.absolutePath))
            .put("endpoints", org.json.JSONArray(listOf(
                "/status", "/check", "/tier", "/v1/capabilities", "/linux-probe",
                "/linux-bench", "/apk-check", "/bridge.json")))
        writeJson(out, 200, body)
    }

    /** GET /v1/apk-check?url=<release api>：检查（可自定义 API，测试用）。 */
    private fun runApkCheckUrl(ctx: Context, out: OutputStream, apiUrl: String?) {
        val installed = AppUpdater.installedVersion(ctx)
        val r = AppUpdater.check(apiUrl ?: "https://api.github.com/repos/jiurongzhao/dsh-ago/releases/latest")
        if (r.isSuccess) {
            val info = r.getOrThrow()
            writeJson(out, 200, JSONObject().put("ok", true)
                .put("installed", installed).put("latest", info.version)
                .put("url", info.url).put("size", info.size).put("notes", info.notes))
        } else {
            writeJson(out, 200, errorJson("检查失败: ${r.exceptionOrNull()?.message}").put("installed", installed))
        }
    }

    /** GET /v1/apk-download?url=&name=&size=：下载到 cache/apk-update（测试/镜像用，不安装）。 */
    private fun runApkDownload(ctx: Context, out: OutputStream, url: String?, name: String, declaredSize: Long) {
        if (url.isNullOrBlank()) { writeJson(out, 400, errorJson("缺少 url")); return }
        try {
            val apk = AppUpdater.downloadTo(ctx, url, declaredSize, name) { }
            writeJson(out, 200, JSONObject().put("ok", true)
                .put("path", apk.absolutePath).put("size", apk.length())
                .put("sha256", sha256(apk)))
        } catch (t: Throwable) {
            writeJson(out, 200, errorJson("下载失败: ${t.message}"))
        }
    }

    private fun sha256(file: java.io.File): String = runCatching {
        val md = java.security.MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buf = ByteArray(256 * 1024)
            while (true) { val n = input.read(buf); if (n < 0) break; md.update(buf, 0, n) }
        }
        md.digest().joinToString("") { "%02x".format(it) }
    }.getOrDefault("")

    /** GET/POST /v1/root-probe：用户触发的 root 探测（会触发一次 su；成功后深控可用 root 能力）。 */
    private fun runRootProbe(ctx: Context, out: OutputStream) {
        try {
            val stdout = RootBootstrap.runAsRootOut(ctx, "id", 15_000)
            val granted = stdout.contains("uid=0")
            writeJson(out, 200, JSONObject()
                .put("ok", true)
                .put("granted", granted)
                .put("state", RootBootstrap.cachedStateName(ctx))
                .put("output", stdout.trim().take(200)))
        } catch (t: Throwable) {
            writeJson(out, 200, errorJson("root 探测失败: ${t.message}"))
        }
    }

    /** POST /v1/root-exec {"cmd":"..."}：受 token 保护的本机 root 执行（诊断/维护用，输出截断）。 */
    private fun runRootExec(ctx: Context, out: OutputStream, cmd: String) {
        if (cmd.isBlank()) { writeJson(out, 400, errorJson("缺少 cmd")); return }
        val trimmed = cmd.take(4000)
        val stdout = RootBootstrap.runAsRootOut(ctx, trimmed, 30_000)
        writeJson(out, 200, JSONObject().put("ok", true).put("state", RootBootstrap.cachedStateName(ctx))
            .put("output", stdout.take(4000)))
    }

    /** POST /v1/token/rotate：轮换控制面 token（旧 token 立即失效，bridge 文件原子重写）。 */
    private fun runTokenRotate(ctx: Context, out: OutputStream) {
        synchronized(startLock) {
            if (serverSocket == null) { writeJson(out, 503, errorJson("控制服务未启动")); return }
            token = newToken()
            runCatching { writeBridge(ctx.applicationContext ?: ctx) }
            log("控制面 token 已轮换（bridge 已重写）")
            writeJson(out, 200, JSONObject().put("ok", true).put("rotated", true).put("port", port))
        }
    }

    private fun route(request: HttpRequest, out: OutputStream, ctx: Context, trustedPeer: Boolean = false) {
        val path = request.target.substringBefore('?')

        // CORS 预检：不要求 token（浏览器预检请求不会带自定义头），直接放行。
        if (request.method == "OPTIONS") {
            writeJson(out, 200, JSONObject().put("ok", true))
            return
        }

        // trustedPeer = 该请求来自本机 Unix socket，且 accept 时已用 SO_PEERCRED 校验过
        // 对端 uid（本 App 或 root）。这条通道是「进程内可信」的，不再要求 token ——
        // 否则反代的 /__dshago/ctl/* 还得把 token 交给页面，等于白做。
        val publicProbe = path == "/healthz" || path == "/readyz" || path == "/metrics"
        if (!publicProbe && !trustedPeer && !isAuthorized(request)) {
            writeJson(out, 401, errorJson("unauthorized"))
            return
        }

        if (path == "/llm/prewarm") {
            writeJson(out, 200, LlmEngine.prewarm(ctx))
            return
        }
        if (path == "/llm/bench") {
            val q = request.target.substringAfter("?", "")
            val prompt = Regex("prompt=([^&]*)").find(q)?.groupValues?.get(1)
                ?.let { java.net.URLDecoder.decode(it, "UTF-8") } ?: "用一句话解释缓存"
            val n = Regex("n=(\\d+)").find(q)?.groupValues?.get(1)?.toIntOrNull() ?: 64
            writeJson(out, 200, LlmEngine.bench(ctx, prompt, n.coerceIn(1, 512)))
            return
        }
        // ---- 云原生端点：健康/就绪/Prometheus 指标 ----
        if (path == "/healthz") {
            writeJson(out, 200, JSONObject().put("ok", true).put("uptimeMs", android.os.SystemClock.elapsedRealtime()))
            return
        }
        if (path == "/readyz") {
            val st = LlmEngine.status(ctx)
            val ready = st.ready
            writeJson(out, if (ready) 200 else 503, JSONObject().put("ok", ready).put("llmReady", ready).put("llmRunning", st.running))
            return
        }
        if (path == "/metrics") {
            val st = LlmEngine.status(ctx)
            val gw = LlmGateway.stats()
            val text = buildString {
                appendLine("# TYPE dshago_llm_running gauge")
                appendLine("dshago_llm_running ${if (st.running) 1 else 0}")
                appendLine("# TYPE dshago_llm_port gauge")
                appendLine("dshago_llm_port ${st.port}")
                appendLine("# TYPE dshago_gateway_local_total counter")
                appendLine("dshago_gateway_local_total ${gw.optLong("localCount")}")
                appendLine("# TYPE dshago_gateway_cloud_total counter")
                appendLine("dshago_gateway_cloud_total ${gw.optLong("cloudCount")}")
                appendLine("# TYPE dshago_gateway_fallback_total counter")
                appendLine("dshago_gateway_fallback_total ${gw.optLong("fallbackCount")}")
                appendLine("# TYPE dshago_cache_hits_total counter")
                appendLine("dshago_cache_hits_total ${gw.optLong("cacheHits")}")
                appendLine("# TYPE dshago_budget_used_tokens gauge")
                appendLine("dshago_budget_used_tokens ${gw.optLong("usedTokens")}")
            }
            val bytes = text.toByteArray()
            out.write("HTTP/1.1 200 OK\r\nContent-Type: text/plain; version=0.0.4\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n".toByteArray())
            out.write(bytes); out.flush()
            return
        }
        if (path == "/llm/state/list") {
            writeJson(out, 200, JSONObject().put("ok", true).put("states", org.json.JSONArray(LlmEngine.stateList(ctx)))); return
        }
        if (path == "/llm/state/save" || path == "/llm/state/restore") {
            if (request.method != "POST") { writeJson(out, 405, errorJson("method not allowed")); return }
            val q = request.target.substringAfter("?", "")
            val name = Regex("name=([^&]+)").find(q)?.groupValues?.get(1)
                ?.let { java.net.URLDecoder.decode(it, "UTF-8") } ?: return writeJson(out, 400, errorJson("missing name"))
            val res = if (path.endsWith("save")) LlmEngine.stateSave(ctx, name) else LlmEngine.stateRestore(ctx, name)
            writeJson(out, if (res.optBoolean("ok")) 200 else 500, res); return
        }
        if (path == "/llm/gateway/health") {
            writeJson(out, 200, LlmGateway.health()); return
        }
        if (path == "/llm/cache/clear") {
            if (request.method != "POST") { writeJson(out, 405, errorJson("method not allowed")); return }
            LlmGateway.clearCache()
            writeJson(out, 200, JSONObject().put("ok", true)); return
        }
        if (path == "/llm/gateway/cache/probe") {
            if (request.method != "GET") { writeJson(out, 405, errorJson("method not allowed")); return }
            val text = java.net.URLDecoder.decode(request.target.substringAfter("text=", "").substringBefore('&'), "UTF-8")
            writeJson(out, 200, LlmGateway.cacheProbe(text)); return
        }
        if (path == "/llm/plan") {
            LlmGateway.ensureControlLoaded(ctx)
            if (request.method == "GET") { writeJson(out, 200, JSONObject().put("ok", true).put("plan", org.json.JSONArray(LlmGateway.SharedPlan.list().toList()))); return }
            val o = runCatching { org.json.JSONObject(String(request.body, Charsets.UTF_8)) }.getOrNull()
                ?: return writeJson(out, 400, errorJson("bad json"))
            val act = o.optString("action", "add")
            if (act == "clear") LlmGateway.SharedPlan.clear() else LlmGateway.SharedPlan.add(o.optString("kind"), o.optString("text"))
            LlmGateway.SharedPlan.save(ctx)
            writeJson(out, 200, JSONObject().put("ok", true).put("plan", org.json.JSONArray(LlmGateway.SharedPlan.list().toList()))); return
        }
        if (path == "/llm/local/status") {
            LlmGateway.ensureControlLoaded(ctx)
            writeJson(out, 200, JSONObject().put("ok", true).put("state", LlmGateway.LocalControl.status(ctx))); return
        }
        if (path == "/llm/local/control") {
            if (request.method != "POST") { writeJson(out, 405, errorJson("method not allowed")); return }
            val o = runCatching { org.json.JSONObject(String(request.body, Charsets.UTF_8)) }.getOrNull()
                ?: return writeJson(out, 400, errorJson("bad json"))
            LlmGateway.ensureControlLoaded(ctx)
            writeJson(out, 200, LlmGateway.LocalControl.apply(ctx, o.optString("action"), o)); return
        }
        if (path == "/llm/gateway/drain" || path == "/llm/gateway/resume") {
            if (request.method != "POST") { writeJson(out, 405, errorJson("method not allowed")); return }
            if (path.endsWith("drain")) LlmGateway.startDrain() else LlmGateway.stopDrain()
            writeJson(out, 200, LlmGateway.stats()); return
        }
        if (path == "/llm/gateway/feedback") {
            if (request.method != "POST") { writeJson(out, 405, errorJson("method not allowed")); return }
            val o = runCatching { org.json.JSONObject(String(request.body, Charsets.UTF_8)) }.getOrNull()
                ?: return writeJson(out, 400, errorJson("bad json"))
            LlmGateway.Router.feedback(o.optString("routed", "local"), o.optBoolean("ok", true))
            writeJson(out, 200, LlmGateway.stats()); return
        }
        if (path == "/llm/gateway/v1/models") {
            writeJson(out, 200, LlmGateway.models(ctx))
            return
        }
        if (path == "/llm/gateway/stats") {
            writeJson(out, 200, LlmGateway.stats())
            return
        }
        if (path == "/llm/gateway/v1/chat/completions") {
            if (request.method != "POST") { writeJson(out, 405, errorJson("method not allowed")); return }
            val body = runCatching { org.json.JSONObject(String(request.body, Charsets.UTF_8)) }.getOrNull()
                ?: return writeJson(out, 400, errorJson("bad json"))
            if (body.optBoolean("stream", false)) {
                if (!LlmGateway.streamRoute(ctx, body, out)) {
                    writeJson(out, 502, errorJson("gateway: stream unavailable"))
                }
                return
            }
            val res = LlmGateway.route(ctx, body)
            LlmGateway.logDecision(request.body.size)
            writeJson(out, 200, res)
            return
        }
        if (path == "/llm/metrics") {
            writeJson(out, 200, LlmEngine.metrics(ctx))
            return
        }
        if (path == "/llm/status") {
            val st = LlmEngine.status(ctx)
            writeJson(out, 200, JSONObject().put("ok", true)
                .put("ready", st.ready).put("running", st.running).put("port", st.port).put("model", st.model))
            return
        }
        if (path == "/llm/start" || path == "/llm/stop") {
            if (request.method != "POST") { writeJson(out, 405, errorJson("method not allowed")); return }
            val q = request.target.substringAfter("?", "")
            val model = Regex("model=([^&]+)").find(q)?.groupValues?.get(1)
                ?.let { java.net.URLDecoder.decode(it, "UTF-8") }
            val res = if (path == "/llm/start") LlmEngine.start(ctx, model) else LlmEngine.stop(ctx)
            writeJson(out, if (res.optBoolean("ok")) 200 else 500, res)
            return
        }
        if (path == "/llm/memory/add") {
            if (request.method != "POST") { writeJson(out, 405, errorJson("method not allowed")); return }
            val o = runCatching { org.json.JSONObject(String(request.body, Charsets.UTF_8)) }.getOrNull()
                ?: return writeJson(out, 400, errorJson("bad json"))
            var subject = o.optString("subject")
            var predicate = o.optString("predicate")
            var obj = o.optString("object", o.optString("obj"))
            if (subject.isBlank() && predicate.isBlank() && obj.isBlank() && o.has("text")) {
                subject = "self"; predicate = "note"; obj = o.optString("text")
            }
            if (subject.isBlank() || predicate.isBlank() || obj.isBlank()) {
                writeJson(out, 400, errorJson("subject/predicate/object 或 text 必填"))
                return
            }
            val ok = LlmGateway.memoryAdd(subject, predicate, obj)
            writeJson(out, 200, JSONObject().put("ok", ok).put("enabled", LlmGateway.memoryEnabledCurrent()))
            return
        }
        if (path == "/llm/memory/retrieve") {
            if (request.method != "GET") { writeJson(out, 405, errorJson("method not allowed")); return }
            val q = request.target.substringAfter("?", "")
            val params = q.split("&").filter { it.isNotBlank() }.associate {
                val kv = it.split("=", limit = 2)
                kv[0] to (if (kv.size > 1) java.net.URLDecoder.decode(kv[1], "UTF-8") else "")
            }
            val query = params["query"] ?: ""
            val k = (params["k"]?.toIntOrNull() ?: 3).coerceIn(1, 16)
            val text = LlmGateway.memoryRetrieve(query, k)
            writeJson(out, 200, JSONObject().put("ok", true)
                .put("enabled", LlmGateway.memoryEnabledCurrent())
                .put("text", text))
            return
        }
        if (path == "/llm/config") {
            if (request.method != "POST") { writeJson(out, 405, errorJson("method not allowed")); return }
            val o = runCatching { org.json.JSONObject(String(request.body, Charsets.UTF_8)) }.getOrNull()
                ?: return writeJson(out, 400, errorJson("bad json"))
            if (o.has("localResidency") &&
                !LlmGateway.configureLocalResidency(o.optString("localResidency"))) {
                writeJson(out, 400, errorJson("invalid localResidency"))
                return
            }
            if (o.has("compressAlgo") &&
                !LlmGateway.configureCompressAlgo(
                    o.optString("compressAlgo"),
                    if (o.has("compressAlgoAutoFallback")) o.optBoolean("compressAlgoAutoFallback") else null
                )) {
                writeJson(out, 400, errorJson("invalid compressAlgo"))
                return
            }
            runCatching {
                if (!o.has("compressAlgo") && o.has("compressAlgoAutoFallback"))
                    LlmGateway.configureCompressAlgo(null, o.optBoolean("compressAlgoAutoFallback"))
            }
            val res = LlmEngine.configure(
                idleMs = if (o.has("idleUnloadMs")) o.optLong("idleUnloadMs") else null,
                warnMb = if (o.has("rssWarnMb")) o.optLong("rssWarnMb") else null,
                fallback = if (o.has("fallbackModel")) o.getString("fallbackModel") else null,
                kvQuant = if (o.has("kvQuantEnabled")) o.optBoolean("kvQuantEnabled") else null,
                lookup = if (o.has("lookupEnabled")) o.optBoolean("lookupEnabled") else null,
                lookupExprIn = if (o.has("lookupExpr")) o.optString("lookupExpr") else null,
                specTypeIn = if (o.has("specType")) o.optString("specType") else null,
                threadsIn = if (o.has("threads")) o.optInt("threads") else null,
                ubatchIn = if (o.has("ubatchSize")) o.optInt("ubatchSize") else null,
            )
            runCatching {
                LlmGateway.configureSupervisor(if (o.has("supervisorEnabled")) o.optBoolean("supervisorEnabled") else null)
            }
            runCatching {
                LlmGateway.configureEngine(if (o.has("contextTargetChars")) o.optInt("contextTargetChars") else null)
            }
            runCatching {
                LlmGateway.configureMode(if (o.has("mode")) o.optString("mode") else null)
            }
            runCatching {
                val t = o.optJSONArray("tiles")
                if (t != null) {
                    val list = ArrayList<String>(); for (i in 0 until t.length()) list.add(t.optString(i))
                    LlmGateway.configureTiles(list)
                }
            }
            runCatching {
                LlmGateway.configureSessions(
                    msgs = if (o.has("longSessionMsgs")) o.optInt("longSessionMsgs") else null,
                    chars = if (o.has("longSessionChars")) o.optInt("longSessionChars") else null,
                    tokens = if (o.has("longSessionTokens")) o.optLong("longSessionTokens") else null,
                )
            }
            runCatching {
                LlmGateway.configureRateLimit(if (o.has("tokensPerMin")) o.optLong("tokensPerMin") else null)
            }
            runCatching {
                LlmGateway.configureContext(
                    mode = if (o.has("contextMode")) o.optString("contextMode") else null,
                    msgs = if (o.has("autoScpMsgs")) o.optInt("autoScpMsgs") else null,
                    chars = if (o.has("autoScpChars")) o.optInt("autoScpChars") else null,
                )
            }
            runCatching {
                LlmGateway.configureScp(
                    enabled = if (o.has("scpEnabled")) o.optBoolean("scpEnabled") else null,
                    factsOnly = if (o.has("scpFactsOnly")) o.optBoolean("scpFactsOnly") else null,
                )
            }
            runCatching {
                LlmGateway.configureCompress(
                    enabled = if (o.has("localCompress")) o.optBoolean("localCompress") else null,
                    threshold = if (o.has("compressThresholdChars")) o.optInt("compressThresholdChars") else null,
                )
            }
            runCatching {
                LlmGateway.configureSjf(if (o.has("sjfEnabled")) o.optBoolean("sjfEnabled") else null)
            }
            runCatching {
                LlmGateway.configureShadow(
                    enabled = if (o.has("shadowEnabled")) o.optBoolean("shadowEnabled") else null,
                    router = if (o.has("routerEnabled")) o.optBoolean("routerEnabled") else null,
                )
            }
            runCatching {
                LlmGateway.configureCache(
                    enabled = if (o.has("cacheEnabled")) o.optBoolean("cacheEnabled") else null,
                    ttlSec = if (o.has("cacheTtlSec")) o.optLong("cacheTtlSec") else null,
                    max = if (o.has("cacheMax")) o.optInt("cacheMax") else null,
                    digest = if (o.has("escalationDigest")) o.optBoolean("escalationDigest") else null,
                )
            }
            runCatching {
                LlmGateway.configureCacheVerify(
                    verify = if (o.has("semanticVerify")) o.optBoolean("semanticVerify") else null,
                    minSim = if (o.has("semanticMinSim")) o.optDouble("semanticMinSim") else null,
                    margin = if (o.has("semanticMargin")) o.optDouble("semanticMargin") else null,
                )
            }
            runCatching {
                LlmGateway.configureTrace(if (o.has("traceEnabled")) o.optBoolean("traceEnabled") else null)
            }
            runCatching {
                LlmGateway.configureCacheIndex(if (o.has("cacheIndexEnabled")) o.optBoolean("cacheIndexEnabled") else null)
            }
            runCatching {
                LlmGateway.configureLlmGuard(if (o.has("llmGuardEnabled")) o.optBoolean("llmGuardEnabled") else null)
            }
            runCatching {
                LlmGateway.configureCompressVerify(if (o.has("compressVerifyEnabled")) o.optBoolean("compressVerifyEnabled") else null)
            }
            runCatching {
                LlmGateway.configureRoutePolicy(if (o.has("routePolicy")) o.optString("routePolicy") else null)
            }
            runCatching {
                LlmGateway.configureMemory(if (o.has("memoryEnabled")) o.optBoolean("memoryEnabled") else null)
            }
            runCatching {
                LlmGateway.configureBudget(
                    tokens = if (o.has("budgetTokens")) o.optLong("budgetTokens") else null,
                    usd = if (o.has("budgetUsd")) o.optDouble("budgetUsd") else null,
                    inPerM = if (o.has("priceInPerM")) o.optDouble("priceInPerM") else null,
                    outPerM = if (o.has("priceOutPerM")) o.optDouble("priceOutPerM") else null,
                    reset = o.optBoolean("resetBudget", false),
                    wallMs = if (o.has("budgetWallMs")) o.optLong("budgetWallMs") else null,
                )
            }
            if (o.has("cloudUrl") || o.has("cloudKey")) {
                val prefs = ctx.getSharedPreferences("dshago", Context.MODE_PRIVATE).edit()
                if (o.has("cloudUrl")) prefs.putString("llm.cloud.url", o.optString("cloudUrl"))
                if (o.has("cloudKey")) prefs.putString("llm.cloud.key", o.optString("cloudKey"))
                prefs.apply()
            }
            runCatching { LlmGateway.saveConfig(ctx) }
            res.put("localResidency", LlmGateway.localResidencyMode())
            res.put("compressAlgo", LlmGateway.compressAlgoCurrent())
            res.put("compressAlgoAutoFallback", LlmGateway.compressAlgoAutoFallbackCurrent())
            res.put("traceEnabled", LlmGateway.traceEnabledCurrent())
            res.put("cacheIndexEnabled", LlmGateway.cacheIndexEnabledCurrent())
            res.put("llmGuardEnabled", LlmGateway.llmGuardEnabledCurrent())
            res.put("compressVerifyEnabled", LlmGateway.compressVerifyEnabledCurrent())
            res.put("routePolicy", LlmGateway.routePolicyCurrent())
            res.put("memoryEnabled", LlmGateway.memoryEnabledCurrent())
            writeJson(out, 200, res)
            return
        }

        if (path == "/crash") {
            val name = request.target.substringAfter("name=", "").substringBefore('&')
            if (name.isBlank()) {
                writeJson(out, 200, JSONObject().put("ok", true).put("crashes", org.json.JSONArray(CrashReporter.list(ctx))))
            } else {
                val text = CrashReporter.read(ctx, java.net.URLDecoder.decode(name, "UTF-8"))
                if (text == null) writeJson(out, 404, errorJson("no such crash"))
                else writeJson(out, 200, JSONObject().put("ok", true).put("name", name).put("text", text))
            }
            return
        }

        // 测试入口：主动制造一次未捕获异常，验证崩溃落盘（需要 token，与其它接口同级）
        if (path == "/v1/crash-test") {
            writeJson(out, 200, JSONObject().put("ok", true).put("crashing", true))
            Thread({ throw RuntimeException("dshago crash-test") }, "dshago-crash-test").start()
            return
        }

        if (path == "/linux-prootbench") {
            runProotBench(ctx, out)
            return
        }

        if (path == "/linux-notchk") {
            runBinary(ctx, out, "notif3")
            return
        }

        if (path == "/linux-bench") {
            runLinuxBench(ctx, out)
            return
        }

        if (path == "/linux-probe") {
            runLinuxProbe(ctx, out)
            return
        }

        if (path == "/apk-check") {
            if (request.method != "GET") { writeMethodNotAllowed(out); return }
            runApkCheck(ctx, out)
            return
        }

        // 控制面版本化（借鉴 #2）：v1 能力协商；旧路径保持兼容。
        if (path == "/v1/capabilities") {
            if (request.method != "GET") { writeMethodNotAllowed(out); return }
            runCapabilities(ctx, out)
            return
        }

        if (path == "/v1/token/rotate") {
            if (request.method != "POST") { writeMethodNotAllowed(out); return }
            runTokenRotate(ctx, out)
            return
        }

        if (path == "/v1/root-exec") {
            if (request.method != "POST") { writeMethodNotAllowed(out); return }
            val cmd = runCatching { JSONObject(String(request.body, Charsets.UTF_8)).optString("cmd") }.getOrDefault("")
            runRootExec(ctx, out, cmd)
            return
        }

        if (path == "/v1/root-probe") {
            if (request.method != "GET" && request.method != "POST") { writeMethodNotAllowed(out); return }
            runRootProbe(ctx, out)
            return
        }

        if (path == "/v1/apk-check") {
            if (request.method != "GET") { writeMethodNotAllowed(out); return }
            val url = request.target.substringAfter("url=", "").substringBefore('&')
            runApkCheckUrl(ctx, out, url.ifBlank { null })
            return
        }

        if (path == "/v1/apk-download") {
            if (request.method != "GET") { writeMethodNotAllowed(out); return }
            val q = request.target.substringBefore('?')
            val params = request.target.substringAfter('?', "").split('&').mapNotNull {
                val i = it.indexOf('='); if (i <= 0) null else it.substring(0, i) to it.substring(i + 1)
            }.toMap()
            runApkDownload(ctx, out, params["url"], params["name"] ?: "dshago-test.apk",
                (params["size"] ?: "0").toLongOrNull() ?: 0L)
            return
        }

        when (path) {
            "/status" -> {
                if (request.method != "GET") {
                    writeMethodNotAllowed(out)
                    return
                }
                writeJson(out, 200, buildStatus(ctx))
            }
            "/check" -> {
                if (request.method != "POST") {
                    writeMethodNotAllowed(out)
                    return
                }
                if (!startCheck(ctx)) {
                    writeJson(out, 409, busyJson())
                    return
                }
                writeJson(out, 202, JSONObject().put("ok", true).put("accepted", "check"))
            }
            "/apply" -> {
                if (request.method != "POST") {
                    writeMethodNotAllowed(out)
                    return
                }
                val targets = parseTargets(request.body)
                if (targets == null) {
                    writeJson(out, 400, errorJson("无效的 targets（仅支持 runtime / kernel）"))
                    return
                }
                if (!startApply(ctx, targets)) {
                    writeJson(out, 409, busyJson())
                    return
                }
                writeJson(
                    out,
                    202,
                    JSONObject().put("ok", true).put("accepted", "apply")
                        .put("targets", JSONArray(targets)),
                )
            }
            else -> writeJson(out, 404, errorJson("not found"))
        }
    }

    /** 常量时间比较 token（避免泄时序）；大小写敏感。 */
    private fun isAuthorized(request: HttpRequest): Boolean {
        val expected = token
        if (expected.isEmpty()) return false
        val provided = request.headers[TOKEN_HEADER.lowercase(Locale.US)] ?: return false
        if (provided.length != expected.length) return false
        return runCatching {
            MessageDigest.isEqual(
                provided.toByteArray(Charsets.UTF_8),
                expected.toByteArray(Charsets.UTF_8),
            )
        }.getOrDefault(false)
    }

    /**
     * body 解析：空 body / 无 targets 键 → 两项都做；显式数组只认 runtime / kernel（顺序固定
     * runtime 在前）；数组里有未知项忽略，解析失败或全无效返回 null（400）。
     */
    private fun parseTargets(body: ByteArray): List<String>? {
        val text = String(body, Charsets.UTF_8).trim()
        if (text.isEmpty()) return listOf("runtime", "kernel")
        val obj = runCatching { JSONObject(text) }.getOrNull() ?: return null
        if (!obj.has("targets")) return listOf("runtime", "kernel")
        val arr = obj.optJSONArray("targets") ?: return null
        val wanted = LinkedHashSet<String>()
        for (i in 0 until arr.length()) {
            when (arr.optString(i).trim().lowercase(Locale.US)) {
                "runtime" -> wanted.add("runtime")
                "kernel" -> wanted.add("kernel")
            }
        }
        if (wanted.isEmpty()) return null
        return listOf("runtime", "kernel").filter { wanted.contains(it) }
    }

    // ================================================================ /status
    private fun buildStatus(ctx: Context): JSONObject {
        // 先取「可能要跑子进程/读包信息」的字段，再进锁 —— nodeVersion 首次要 exec
        // `bin/node --version`（最多 5s），不能在 opLock 里做，否则会卡住 /check /apply 的入口判断。
        val appVersion = runCatching {
            @Suppress("DEPRECATION")
            ctx.packageManager.getPackageInfo(ctx.packageName, 0).versionName ?: ""
        }.getOrDefault("")
        val runtimeVersion = runCatching { RuntimeUpdater.localVersion(ctx) }.getOrDefault("")
        val kernelVersion = runCatching {
            KernelUpdater.installedVersion(ctx, KernelUpdater.installedPackage(ctx))
        }.getOrNull()
        val node = nodeVersion(ctx)
        synchronized(opLock) {
            return JSONObject()
                .put("app", appVersion)
                .put("runtime", runtimeVersion)
                .put("kernel", kernelVersion ?: JSONObject.NULL)
                .put("node", node)
                .put("busy", busy)
                .put("stage", stage)
                .put("percent", percent)
                .put("runtimeUpdateAvailable", runtimeUpdateAvailable)
                .put("kernelUpdateAvailable", kernelUpdateAvailable)
                .put("error", error ?: JSONObject.NULL)
        }
    }

    /** 运行中 runtime 的 `bin/node --version`（进程内缓存成功结果，失败不缓存）。 */
    private fun nodeVersion(ctx: Context): String {
        nodeVersionCache?.let { return it }
        val dir = runCatching { RuntimeUpdater.activeRuntimeDir(ctx) }.getOrNull() ?: return ""
        val node = listOf(File(dir, "bin/node"), File(dir, "node")).firstOrNull { it.isFile } ?: return ""
        val version = runCatching {
            val process = ProcessBuilder(node.absolutePath, "--version")
                .redirectErrorStream(true)
                .start()
            try {
                val text = process.inputStream.bufferedReader().use { it.readLine() ?: "" }
                if (process.waitFor(NODE_VERSION_TIMEOUT_MS, TimeUnit.MILLISECONDS)) {
                    text.trim()
                } else {
                    process.destroy()
                    ""
                }
            } finally {
                if (process.isAlive) process.destroy()
            }
        }.getOrDefault("")
        if (version.isNotEmpty()) nodeVersionCache = version
        return version
    }

    // ================================================================ /check
    /** 启动一次检查（后台线程）；已有操作在跑返回 false（调用方回 409）。 */
    private fun startCheck(ctx: Context): Boolean {
        if (!beginOperation("正在检查更新…")) return false
        val app = ctx.applicationContext ?: ctx
        try {
            val thread = Thread({
                var failed = false
                var softNote: String? = null
                try {
                    stage = "正在检查运行环境更新…"
                    percent = 10
                    val runtime = RuntimeUpdater.check(app)
                    if (runtime.ok) {
                        runtimeUpdateAvailable = runtime.updateAvailable
                    } else {
                        failed = true
                        recordError("运行环境检查失败：${runtime.error ?: "未知错误"}")
                    }
                    stage = "正在检查内核更新…"
                    percent = 55
                    val kernel = KernelUpdater.check(app)
                    if (kernel.ok) {
                        kernelUpdateAvailable = kernel.updateAvailable
                    } else {
                        // 内核清单尚未配置（REPLACE_ME）：这是「没有内核更新渠道」，不是检查失败。
                        // 运行环境能检查成功就算整体成功，内核项降级为提示。
                        kernelUpdateAvailable = false
                        softNote = "内核清单未配置"
                        log("内核检查跳过：${kernel.error}")
                    }
                    percent = 100
                } catch (t: Throwable) {
                    failed = true
                    recordError("检查更新异常：${t.message}")
                } finally {
                    finishOperation(
                        when {
                            failed -> "检查失败"
                            !softNote.isNullOrBlank() -> "检查完成（$softNote）"
                            else -> "检查完成"
                        }
                    )
                }
            }, "dshago-control-check")
            thread.isDaemon = true
            thread.start()
            return true
        } catch (t: Throwable) {
            log("启动检查线程失败：${t.message}")
            finishOperation("检查失败")
            return false
        }
    }

    // ================================================================ /apply
    /** 启动一次更新（后台线程，顺序执行 runtime → kernel）；已有操作在跑返回 false。 */
    private fun startApply(ctx: Context, targets: List<String>): Boolean {
        if (!beginOperation("准备更新…")) return false
        val app = ctx.applicationContext ?: ctx
        try {
            val thread = Thread({ runApply(app, targets) }, "dshago-control-apply")
            thread.isDaemon = true
            thread.start()
            return true
        } catch (t: Throwable) {
            log("启动更新线程失败：${t.message}")
            finishOperation("更新失败")
            return false
        }
    }

    /**
     * 顺序执行更新（阻塞，后台线程里跑）。
     *
     * 错误的处理策略：单个目标失败只记录 error 并继续下一个（runtime 与 kernel 互相独立，
     * 一个网络/清单问题不该拦住另一个）；全部跑完后 busy=false。
     * runtime 成功时 node 会被重启，8080 会短暂断开 —— 这是预期，stage 里会写明。
     */
    private fun runApply(ctx: Context, targets: List<String>) {
        var failed = false
        try {
            val spanPerTarget = 100 / targets.size.coerceAtLeast(1)
            targets.forEachIndexed { index, target ->
                val base = index * spanPerTarget
                val span = if (index == targets.lastIndex) 100 - base else spanPerTarget
                try {
                    when (target) {
                        "runtime" -> applyRuntime(ctx, base, span) { msg ->
                            failed = true
                            recordError(msg)
                        }
                        "kernel" -> applyKernel(ctx, base, span) { msg ->
                            failed = true
                            recordError(msg)
                        }
                    }
                } catch (t: Throwable) {
                    failed = true
                    recordError("${targetLabel(target)}更新异常：${t.javaClass.simpleName}: ${t.message}")
                }
            }
            finishOperation(if (failed) "更新结束（有错误）" else "更新完成")
        } catch (t: Throwable) {
            recordError("更新异常：${t.message}")
            finishOperation("更新失败")
        }
    }

    /** runtime 更新：先 check（复用清单，避免 apply 再拉一次），可更新才 apply。 */
    private fun applyRuntime(ctx: Context, base: Int, span: Int, onFailure: (String) -> Unit) {
        stage = "正在检查运行环境更新…"
        percent = base
        val check = RuntimeUpdater.check(ctx)
        if (!check.ok) {
            onFailure("运行环境检查失败：${check.error ?: "未知错误"}")
            percent = base + span
            return
        }
        runtimeUpdateAvailable = check.updateAvailable
        if (!check.updateAvailable) {
            stage = "运行环境已是最新（${check.currentVersion.ifBlank { "未知版本" }}）"
            percent = base + span
            return
        }
        stage = "正在更新运行环境（${check.currentVersion.ifBlank { "内置" }} → " +
            "${check.manifest?.version ?: "新版本"}）…"
        val result = RuntimeUpdater.apply(
            ctx,
            onProgress = { step, pct ->
                stage = "运行环境：$step"
                percent = base + pct.coerceIn(0, 100) * span / 100
            },
            remote = check.manifest,
        )
        // runtime 换了 node 也可能换了：清缓存，下次 /status 重新取
        nodeVersionCache = null
        // runtime 切换会把 filesDir/runtime 软链指向新目录：bridge 文件还留在旧目录里，
        // 重启后的 server/start.js 从新 DSH_STATE 读不到它（刷新页面后插件会误报「未就绪」）。
        // 所以这里无条件重写一次到当前活动目录（失败只 log，不影响更新结果）。
        runCatching { writeBridge(ctx) }
        if (result.ok) {
            runtimeUpdateAvailable = false
            stage = "运行环境已更新到 ${result.version ?: "新版本"}；node 已重启，" +
                "8080 连接会短暂断开（预期），刷新页面即可"
            percent = base + span
        } else {
            onFailure("运行环境更新失败：${result.error ?: "未知错误"}")
            stage = if (result.rolledBack) {
                "运行环境更新失败，已回滚到上一版：${result.error ?: ""}"
            } else {
                "运行环境更新失败：${result.error ?: "未知错误"}"
            }
            percent = base + span
        }
    }

    /** kernel 更新：同样先 check 复用清单；apply 由用户点击触发后才走到这里。 */
    private fun applyKernel(ctx: Context, base: Int, span: Int, onFailure: (String) -> Unit) {
        stage = "正在检查内核更新…"
        percent = base
        val check = KernelUpdater.check(ctx)
        if (!check.ok) {
            onFailure("内核检查失败：${check.error ?: "未知错误"}")
            percent = base + span
            return
        }
        kernelUpdateAvailable = check.updateAvailable
        if (!check.updateAvailable) {
            stage = "内核已是最新（${check.installed.ifBlank { "未知版本" }}）"
            percent = base + span
            return
        }
        stage = "正在更新内核（${check.installed.ifBlank { "未安装" }} → ${check.latest}）…"
        val result = KernelUpdater.apply(
            ctx,
            onProgress = { step, pct ->
                stage = "内核：$step"
                percent = base + pct.coerceIn(0, 100) * span / 100
            },
            manifest = check.manifest,
        )
        if (result.ok) {
            kernelUpdateAvailable = false
            stage = "内核已更新到 ${result.version}；重新打开 App 生效"
            percent = base + span
        } else {
            onFailure("内核更新失败：${result.error ?: "未知错误"}")
            stage = "内核更新失败：${result.error ?: "未知错误"}"
            percent = base + span
        }
    }

    private fun targetLabel(target: String): String = when (target) {
        "runtime" -> "运行环境"
        "kernel" -> "内核"
        else -> target
    }

    // ================================================================ 操作状态
    /** 独占式开始一个操作；已有操作在跑返回 false。 */
    private fun beginOperation(initialStage: String): Boolean {
        var acquired = false
        synchronized(opLock) {
            if (!busy) {
                busy = true
                stage = initialStage
                percent = 0
                error = null
                acquired = true
            }
        }
        return acquired
    }

    /** 操作结束：busy=false；stage 保留最后一步，percent 归到 100。 */
    private fun finishOperation(finalStage: String) {
        synchronized(opLock) {
            stage = finalStage
            percent = 100
            busy = false
        }
    }

    /** 记录第一个错误（后续错误只打日志，避免把真正的首个失败原因盖掉）。 */
    private fun recordError(message: String) {
        synchronized(opLock) {
            if (error.isNullOrBlank()) error = message
        }
        log("[control] $message")
    }

    private fun busyJson(): JSONObject = synchronized(opLock) {
        JSONObject()
            .put("ok", false)
            .put("error", "busy")
            .put("stage", stage)
            .put("percent", percent)
    }

    // ================================================================ 响应写出
    private fun writeJson(out: OutputStream, code: Int, body: JSONObject) {
        writeResponse(out, code, "application/json; charset=utf-8", body.toString().toByteArray(Charsets.UTF_8))
    }

    private fun writeMethodNotAllowed(out: OutputStream) {
        writeResponse(
            out,
            405,
            "application/json; charset=utf-8",
            errorJson("method not allowed").toString().toByteArray(Charsets.UTF_8),
            mapOf("Allow" to "GET, POST, OPTIONS"),
        )
    }

    private fun errorJson(message: String): JSONObject = JSONObject().put("ok", false).put("error", message)

    /**
     * 极简响应写出：CORS 头固定三件套（见契约），Connection: close 后立即关连接。
     * 不用 HTTP/1.1 keep-alive：控制服务请求频率极低，短连接更简单、也不会漏读 body 导致串包。
     */
    private fun writeResponse(
        out: OutputStream,
        code: Int,
        contentType: String?,
        body: ByteArray,
        extraHeaders: Map<String, String> = emptyMap(),
    ) {
        val head = StringBuilder(512)
        head.append("HTTP/1.1 ").append(code).append(' ').append(reasonPhrase(code)).append("\r\n")
        head.append("Access-Control-Allow-Origin: ").append(CORS_ORIGIN).append("\r\n")
        head.append("Access-Control-Allow-Headers: X-DSHAGO-TOKEN, Content-Type\r\n")
        head.append("Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n")
        head.append("Cache-Control: no-store\r\n")
        if (contentType != null) head.append("Content-Type: ").append(contentType).append("\r\n")
        for ((name, value) in extraHeaders) head.append(name).append(": ").append(value).append("\r\n")
        head.append("Content-Length: ").append(body.size).append("\r\n")
        head.append("Connection: close\r\n\r\n")
        out.write(head.toString().toByteArray(Charsets.UTF_8))
        if (body.isNotEmpty()) out.write(body)
        out.flush()
    }

    private fun reasonPhrase(code: Int): String = when (code) {
        200 -> "OK"
        202 -> "Accepted"
        400 -> "Bad Request"
        401 -> "Unauthorized"
        404 -> "Not Found"
        405 -> "Method Not Allowed"
        409 -> "Conflict"
        500 -> "Internal Server Error"
        else -> "OK"
    }

    // ================================================================ 小工具
    private fun log(message: String) {
        runCatching { Log.i(TAG, "[control] $message") }
    }

    private val HEX = "0123456789abcdef".toCharArray()
    private val WHITESPACE = Regex("\\s+")
}
