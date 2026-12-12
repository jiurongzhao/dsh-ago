package com.dshago

import android.content.Context
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.ServerSocket
import java.net.URL

/**
 * 本地推理引擎（llama-server）管理。
 *
 * 设计取舍：
 * - 二进制与模型都不进 APK（llama-server ~217 MB + 模型 ~1.06 GB），放在
 *   `filesDir/llm/`，由「LLM 包」下载/预置；缺失时状态为 not-ready。
 * - 端口不写死：先向内核要一个空闲端口（bind(0) 后立即关闭），再交给 llama-server；
 *   成功后写 `filesDir/llm/llm-port.json`，DSH 侧 provider 读它拿 base URL。
 * - 进程以 App uid 运行（targetSdk 28 允许在私有目录 exec），不依赖 root。
 * - 生命周期手动控制（/llm/start|stop），不自动拉起，避免和 DSH 抢 CPU。
 */
object LlmEngine {

    private const val TAG = "dshago-llm"
    private const val DIR = "llm"
    private const val BIN = "llama-server"
    private const val MODEL = "model.gguf"
    private const val HEALTH_TIMEOUT_MS = 40_000L

    @Volatile private var process: Process? = null
    @Volatile private var port: Int = 0

    private fun dir(ctx: Context): File = File(ctx.filesDir, DIR)
    private fun bin(ctx: Context): File = File(dir(ctx), BIN)
    private fun model(ctx: Context): File = File(dir(ctx), MODEL)

    /** `llm-port.json`：DSH provider 的发现文件。 */
    fun portFile(ctx: Context): File = File(dir(ctx), "llm-port.json")

    data class Status(val ready: Boolean, val running: Boolean, val port: Int, val model: String)

    fun status(ctx: Context): Status {
        val ready = bin(ctx).isFile && model(ctx).isFile
        val p = process
        val running = p != null && p.isAlive
        return Status(ready, running, if (running) port else 0, model(ctx).name)
    }

    /** 启动；返回结果 JSON（阻塞，调用方放后台线程）。 */
    fun start(ctx: Context): JSONObject {
        if (process?.isAlive == true) return json("ok" to true, "already" to true, "port" to port)
        if (!bin(ctx).isFile || !model(ctx).isFile) {
            return json("ok" to false, "error" to "LLM 包未就绪（缺 llama-server 或 model.gguf）")
        }
        return runCatching {
            dir(ctx).mkdirs()
            runCatching { bin(ctx).setExecutable(true, false) }
            val freePort = pickFreePort()
            val log = File(dir(ctx), "server.log")
            val pb = ProcessBuilder(
                bin(ctx).absolutePath,
                "-m", model(ctx).absolutePath,
                "-t", "6", "--prio", "2",
                "--port", freePort.toString(), "--host", "127.0.0.1",
            )
            pb.directory(dir(ctx))
            pb.redirectErrorStream(true)
            pb.redirectOutput(ProcessBuilder.Redirect.appendTo(log))
            val proc = pb.start()
            process = proc
            port = freePort
            val healthy = waitHealthy(freePort)
            if (!healthy) {
                runCatching { proc.destroy() }
                process = null
                port = 0
                return json("ok" to false, "error" to "健康检查超时（见 llm/server.log）")
            }
            val pid = processId(proc)
            writePortFile(ctx, freePort, pid)
            Log.i(TAG, "llama-server 就绪：127.0.0.1:$freePort (pid=$pid)")
            json("ok" to true, "port" to freePort, "pid" to pid)
        }.getOrElse { e: Throwable ->
            json("ok" to false, "error" to (e.message ?: e.javaClass.simpleName))
        }
    }

    fun stop(ctx: Context): JSONObject {
        val p = process ?: return json("ok" to true, "stopped" to false)
        runCatching { p.destroy() }
        Thread {
            runCatching { if (!p.waitFor(3, java.util.concurrent.TimeUnit.SECONDS)) p.destroyForcibly() }
        }.start()
        process = null
        port = 0
        runCatching { portFile(ctx).delete() }
        return json("ok" to true, "stopped" to true)
    }

    private fun pickFreePort(): Int = ServerSocket(0).use { it.localPort }

    /** 简易 JSON 构造：避开 Android JSONObject.put 的平台类型推断问题。 */
    private fun json(vararg pairs: Pair<String, Any?>): JSONObject {
        val o = JSONObject()
        for ((k, v) in pairs) o.put(k, v)
        return o
    }

    /** Android 的 java.lang.Process 没有 pid()（Java 9 API），用反射兜底。 */
    private fun processId(p: Process): Long = runCatching {
        Process::class.java.getMethod("pid").invoke(p) as Long
    }.getOrDefault(0L)

    private fun waitHealthy(p: Int): Boolean {
        val deadline = System.currentTimeMillis() + HEALTH_TIMEOUT_MS
        while (System.currentTimeMillis() < deadline) {
            val code = runCatching {
                val conn = URL("http://127.0.0.1:$p/health").openConnection() as HttpURLConnection
                conn.connectTimeout = 500
                conn.readTimeout = 800
                try { conn.responseCode } finally { runCatching { conn.disconnect() } }
            }.getOrDefault(0)
            if (code == 200) return true
            if (process?.isAlive != true) return false
            Thread.sleep(300)
        }
        return false
    }

    private fun writePortFile(ctx: Context, port: Int, pid: Long) {
        runCatching {
            portFile(ctx).writeText(
                JSONObject()
                    .put("port", port)
                    .put("pid", pid)
                    .put("baseUrl", "http://127.0.0.1:$port/v1")
                    .put("at", System.currentTimeMillis())
                    .toString()
            )
        }
    }
}
