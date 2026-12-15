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
    private const val HEALTH_TIMEOUT_MS = 180_000L

    @Volatile private var process: Process? = null
    @Volatile private var port: Int = 0
    @Volatile private var pid: Long = 0
    @Volatile private var startedAt: Long = 0
    @Volatile private var lastActivityAt: Long = 0
    @Volatile private var watchdogInstalled = false
    private val startLock = Any()
    @Volatile private var startAsyncRunning = false

    /** 空闲多久后自动卸载（#175）。可由调用方覆盖，设 0 关闭。 */
    @Volatile var idleUnloadMs: Long = 10 * 60 * 1000L
    /** RSS 超过此值只告警（#172）；连续两次超限触发降级（#173）。 */
    @Volatile var rssWarnMb: Long = 2500
    /** 降级用的备用模型（同目录），不存在则不降级，直接卸载。 */
    @Volatile var fallbackModel: String = "model-small.gguf"
    /** 当前选用的模型文件名（#179 可按请求切换做 A/B）。 */
    @Volatile var currentModel: String = MODEL
    // ---- 推理加速（spec2：训练-free 投机解码 + KV 量化）----
    /** KV cache 量化：K 用 q8_0 / V 用 q4_0，省内存、允许更长上下文。默认开，可关闭回滚。 */
    @Volatile var kvQuantEnabled: Boolean = true
    /** 免训练投机解码类型；合法 none|ngram-simple，默认 ngram-simple（开），可回滚。 */
    @Volatile var specType: String = "ngram-simple"
    /** 兼容别名（deprecated）：true ⇔ specType != "none"；写入请用 [specType]。 */
    val lookupEnabled: Boolean get() = specType != "none"
    /** 兼容字段（deprecated）：不再用于启动参数，仅回显；configure 仍校验格式。 */
    @Volatile var lookupExpr: String = "-4,2"
    /** llama-server 线程数（-t）。 */
    @Volatile var threads: Int = 6
    /** ubatch 大小（--ubatch-size）；0 表示不加该参数。 */
    @Volatile var ubatchSize: Int = 512
    @Volatile private var rssWarnStreak = 0
    @Volatile private var degraded = false

    private fun dir(ctx: Context): File = File(ctx.filesDir, DIR)
    private fun bin(ctx: Context): File = File(dir(ctx), BIN)
    private fun model(ctx: Context): File = File(dir(ctx), currentModel)

    /** `llm-port.json`：DSH provider 的发现文件。 */
    fun portFile(ctx: Context): File = File(dir(ctx), "llm-port.json")

    data class Status(val ready: Boolean, val running: Boolean, val port: Int, val model: String)

    /** P4b：会话状态快照保存（llama-server slot save）。 */
    fun stateSave(ctx: Context, name: String): JSONObject {
        if (!Regex("^[A-Za-z0-9_-]{1,32}$").matches(name)) return json("ok" to false, "error" to "非法名字")
        if (process?.isAlive != true) return json("ok" to false, "error" to "推理进程未运行")
        File(dir(ctx), "slots").mkdirs()
        return callSlots(ctx, "save", "$name.bin")
    }

    fun stateRestore(ctx: Context, name: String): JSONObject {
        if (!Regex("^[A-Za-z0-9_-]{1,32}$").matches(name)) return json("ok" to false, "error" to "非法名字")
        if (process?.isAlive != true) return json("ok" to false, "error" to "推理进程未运行")
        return callSlots(ctx, "restore", "$name.bin")
    }

    private fun callSlots(ctx: Context, action: String, filename: String): JSONObject {
        return runCatching {
            val conn = URL("http://127.0.0.1:$port/slots/0?action=$action").openConnection() as java.net.HttpURLConnection
            conn.requestMethod = "POST"; conn.doOutput = true
            conn.connectTimeout = 3000; conn.readTimeout = 30000
            conn.setRequestProperty("Content-Type", "application/json")
            conn.outputStream.use { it.write(JSONObject().put("filename", filename).toString().toByteArray()) }
            val text = conn.inputStream.bufferedReader().use { it.readText() }
            val code = conn.responseCode
            runCatching { conn.disconnect() }
            val o = JSONObject(text)
            json("ok" to (code in 200..299), "action" to action, "filename" to filename, "detail" to o)
        }.getOrElse { e -> json("ok" to false, "error" to (e.message ?: "state op failed")) }
    }

    /** 列出已保存的状态快照。 */
    fun stateList(ctx: Context): List<String> =
        File(dir(ctx), "slots").listFiles()?.filter { it.isFile }?.map { "${it.name}	${it.length()}" } ?: emptyList()

    /** 进程启动时间（/healthz 用）。 */
    fun startedAtMs(): Long = android.os.SystemClock.elapsedRealtime()

    /** 是否大模型（>3GB）：用户 7B 用更小上下文 + mmap。 */
    private fun largeModel(ctx: Context): Boolean = model(ctx).length() > 3L * 1024 * 1024 * 1024

    /** 当前端口（0 = 未运行），供网关读取。 */
    fun port(): Int = if (process?.isAlive == true) port else 0

    fun status(ctx: Context): Status {
        touch()
        val ready = bin(ctx).isFile && model(ctx).isFile
        val p = process
        val running = p != null && p.isAlive
        return Status(ready, running, if (running) port else 0, model(ctx).name)
    }

    /** 记录一次活动（供空闲卸载判定）。 */
    fun touch() {
        lastActivityAt = System.currentTimeMillis()
    }

    /** 当前进程 RSS（KB→MB），读不到返回 -1。 */
    private fun rssMbOf(p: Process): Long = runCatching {
        val id = pidOf(p)
        if (id <= 0) return@runCatching -1L
        val pages = java.io.File("/proc/$id/statm").readText().trim().split(" ")[1].toLong()
        pages * 4 / 1024
    }.getOrDefault(-1L)

    private fun pidOf(p: Process): Long {
        runCatching { Process::class.java.getMethod("pid").invoke(p) as Long }
            .getOrNull()?.let { if (it > 0) return it }
        runCatching {
            val f = p.javaClass.getDeclaredField("pid")
            f.isAccessible = true
            (f.get(p) as Int).toLong()
        }.getOrNull()?.let { if (it > 0) return it }
        // 兜底：扫 /proc 找 llama-server 子进程
        return runCatching {
            java.io.File("/proc").listFiles()
                ?.firstOrNull { d ->
                    val cmd = java.io.File(d, "cmdline")
                    cmd.isFile && cmd.readText().contains("llm/llama-server")
                }?.name?.toLongOrNull() ?: 0L
        }.getOrDefault(0L)
    }

    /** 运维指标（#171）：端口/pid/RSS/空闲时长/看门狗。 */
    fun metrics(ctx: Context): JSONObject {
        touch()
        val p = process
        val running = p != null && p.isAlive
        val now = System.currentTimeMillis()
        return json(
            "ok" to true,
            "running" to running,
            "ready" to (bin(ctx).isFile && model(ctx).isFile),
            "port" to (if (running) port else 0),
            "pid" to (if (running) pid else 0),
            "rssMb" to (if (running && p != null) rssMbOf(p) else -1L),
            "uptimeMs" to (if (running) now - startedAt else 0L),
            "idleMs" to (if (running) now - lastActivityAt else 0L),
            "idleUnloadMs" to idleUnloadMs,
            "rssWarnMb" to rssWarnMb,
            "model" to currentModel,
            "fallbackModel" to fallbackModel,
            "degraded" to degraded,
            "rssWarnStreak" to rssWarnStreak,
        )
    }

    /**
     * 看门狗（#172）+ 空闲卸载（#175）。App 启动时调一次即可，幂等。
     * 每 60s：记录 RSS；超过阈值告警；空闲超过 idleUnloadMs 自动停掉推理进程。
     */
    fun installWatchdog(ctx: Context) {
        if (watchdogInstalled) return
        watchdogInstalled = true
        val app = ctx.applicationContext ?: ctx
        val t = Thread({
            while (true) {
                try {
                    Thread.sleep(60_000)
                    val p = process ?: continue
                    if (!p.isAlive) { process = null; continue }
                    val rss = rssMbOf(p)
                    if (rss > rssWarnMb) {
                        rssWarnStreak += 1
                        Log.w(TAG, "RSS ${rss}MB 超过阈值 ${rssWarnMb}MB（连续 ${rssWarnStreak} 次，pid=${pidOf(p)}）")
                        if (rssWarnStreak >= 2) {
                            rssWarnStreak = 0
                            degrade(app)
                        }
                    } else {
                        rssWarnStreak = 0
                    }
                    if (idleUnloadMs > 0 && System.currentTimeMillis() - lastActivityAt > idleUnloadMs) {
                        Log.i(TAG, "空闲超时，卸载推理进程（#175）")
                        stop(app)
                    }
                } catch (_: InterruptedException) {
                    return@Thread
                } catch (e: Throwable) {
                    Log.w(TAG, "watchdog: ${e.message}")
                }
            }
        }, "dshago-llm-watchdog")
        t.isDaemon = true
        t.start()
    }

    /**
     * 降级（#173）：内存持续超限时，优先切到同目录的备用小模型；
     * 没有备用模型就停掉推理进程并标记 degraded，让上层回退云端。
     */
    private fun degrade(ctx: Context) {
        val fallback = File(dir(ctx), fallbackModel)
        if (fallback.isFile && currentModel != fallbackModel) {
            Log.w(TAG, "降级：切换到备用模型 $fallbackModel")
            stop(ctx)
            degraded = true
            val r = start(ctx, fallbackModel)
            if (r.optBoolean("ok")) {
                Log.i(TAG, "降级完成：$fallbackModel port=${r.optInt("port")}")
            } else {
                Log.e(TAG, "降级启动失败：${r.optString("error")}")
            }
        } else {
            Log.w(TAG, "降级：无备用模型，卸载推理进程并标记 degraded")
            stop(ctx)
            degraded = true
        }
    }

    /**
     * 延迟分解（#180）：跑一次固定短生成，把 llama-server 的 timings 拆成
     * TTFT（≈ prompt 时间 + 首 token）、prompt 时间、decode 时间与吞吐。
     */
    fun bench(ctx: Context, prompt: String, nPredict: Int): JSONObject {
        touch()
        val p = process
        if (p == null || !p.isAlive) return json("ok" to false, "error" to "推理进程未运行")
        return runCatching {
            val url = URL("http://127.0.0.1:$port/completion")
            val body = JSONObject()
                .put("prompt", "<|im_start|>user\n$prompt<|im_end|>\n<|im_start|>assistant\n")
                .put("n_predict", nPredict)
                .put("temperature", 0)
                .toString()
            val conn = url.openConnection() as java.net.HttpURLConnection
            conn.requestMethod = "POST"
            conn.doOutput = true
            conn.connectTimeout = 5000
            conn.readTimeout = 120_000
            conn.setRequestProperty("Content-Type", "application/json")
            conn.outputStream.use { it.write(body.toByteArray()) }
            val text = conn.inputStream.bufferedReader().use { it.readText() }
            runCatching { conn.disconnect() }
            val t = JSONObject(text).optJSONObject("timings") ?: JSONObject()
            val promptMs = t.optDouble("prompt_ms", 0.0)
            val predMs = t.optDouble("predicted_ms", 0.0)
            val predN = t.optInt("predicted_n", 0)
            val perTok = if (predN > 0) predMs / predN else 0.0
            json(
                "ok" to true,
                "ttftMs" to (promptMs + perTok).toLong(),
                "promptMs" to promptMs.toLong(),
                "decodeMs" to predMs.toLong(),
                "predictedN" to predN,
                "promptTokPerSec" to t.optDouble("prompt_per_second", 0.0),
                "decodeTokPerSec" to t.optDouble("predicted_per_second", 0.0),
                "model" to currentModel,
            )
        }.getOrElse { e -> json("ok" to false, "error" to (e.message ?: e.javaClass.simpleName)) }
    }

    /**
     * 预读模型到 page cache（#24/#34）。
     *
     * 实测冷加载 12.6s、热加载 6.9s（1.14 GB 模型），提前顺序读一遍能省掉
     * 首问前那 ~5.7s 的磁盘等待。App 启动后后台跑，不阻塞主线程。
     */
    fun prewarm(ctx: Context): JSONObject {
        val f = model(ctx)
        if (!f.isFile) return json("ok" to false, "error" to "模型不存在")
        val t0 = System.currentTimeMillis()
        val bytes = runCatching {
            var total = 0L
            f.inputStream().use { input ->
                val buf = ByteArray(1 shl 20)
                while (true) {
                    val n = input.read(buf)
                    if (n <= 0) break
                    total += n
                }
            }
            total
        }.getOrElse { e -> return json("ok" to false, "error" to (e.message ?: "read failed")) }
        return json("ok" to true, "bytes" to bytes, "ms" to (System.currentTimeMillis() - t0), "model" to currentModel)
    }

    /** 后台预读（幂等，不阻塞调用方）。 */
    fun prewarmAsync(ctx: Context) {
        if (process?.isAlive == true) return
        Thread({
            val r = prewarm(ctx)
            Log.i(TAG, "预读完成：${r.optString("model")} ${r.optLong("bytes") / 1048576}MB in ${r.optLong("ms")}ms")
        }, "dshago-llm-prewarm").apply { isDaemon = true; start() }
    }

    /**
     * 后台启动（动态驻留用）：已运行直接返回 true；否则用现有 [start] 逻辑在后台线程启动。
     * 幂等：启动进行中重复调用不会重复拉起进程。调用线程不会被阻塞，失败只记日志。
     *
     * @return true = 已在运行或本次已成功排队启动；false = 后台线程未能创建
     */
    fun startAsync(ctx: Context, model: String? = null): Boolean {
        if (process?.isAlive == true) return true
        synchronized(startLock) {
            if (process?.isAlive == true) return true
            if (startAsyncRunning) return true
            startAsyncRunning = true
        }
        val app = ctx.applicationContext ?: ctx
        return try {
            Thread({
                try {
                    val r = start(app, model)
                    if (r.optBoolean("ok")) {
                        Log.i(TAG, "异步启动完成：port=${r.optInt("port")} pid=${r.optLong("pid")}")
                    } else {
                        Log.w(TAG, "异步启动失败：${r.optString("error")}")
                    }
                } catch (e: Throwable) {
                    Log.w(TAG, "异步启动异常：${e.message ?: e.javaClass.simpleName}")
                } finally {
                    startAsyncRunning = false
                }
            }, "dshago-llm-start").apply { isDaemon = true; start() }
            true
        } catch (e: Throwable) {
            startAsyncRunning = false
            Log.w(TAG, "异步启动线程创建失败：${e.message ?: e.javaClass.simpleName}")
            false
        }
    }

    /** 是否有后台启动正在进行（供网关计数/等待判定）。 */
    fun isStarting(): Boolean = startAsyncRunning

    /** 运行期调参（#173/#175 测试与运维用；spec2 加速项可热调、下次启动生效）。 */
    fun configure(
        idleMs: Long?, warnMb: Long?, fallback: String?,
        kvQuant: Boolean? = null,
        lookup: Boolean? = null,
        lookupExprIn: String? = null,
        specTypeIn: String? = null,
        threadsIn: Int? = null,
        ubatchIn: Int? = null,
    ): JSONObject {
        if (idleMs != null && idleMs >= 0) idleUnloadMs = idleMs
        if (warnMb != null && warnMb > 0) rssWarnMb = warnMb
        if (fallback != null) {
            if (!isValidModelName(fallback)) return json("ok" to false, "error" to "非法备用模型名")
            fallbackModel = fallback
        }
        if (kvQuant != null) kvQuantEnabled = kvQuant
        if (lookup != null) specType = if (lookup) "ngram-simple" else "none"
        if (lookupExprIn != null) {
            if (!Regex("^-?\\d+,\\d+$").matches(lookupExprIn)) return json("ok" to false, "error" to "非法 lookupExpr（形如 -4,2）")
            lookupExpr = lookupExprIn
        }
        if (specTypeIn != null) {
            if (specTypeIn != "none" && specTypeIn != "ngram-simple") return json("ok" to false, "error" to "非法 specType（合法 none|ngram-simple）")
            specType = specTypeIn
        }
        if (threadsIn != null && threadsIn in 1..32) threads = threadsIn
        if (ubatchIn != null && ubatchIn >= 0) ubatchSize = ubatchIn
        return json(
            "ok" to true, "idleUnloadMs" to idleUnloadMs, "rssWarnMb" to rssWarnMb, "fallbackModel" to fallbackModel,
            "kvQuantEnabled" to kvQuantEnabled, "specType" to specType, "lookupEnabled" to lookupEnabled,
            "lookupExpr" to lookupExpr, "threads" to threads, "ubatchSize" to ubatchSize,
        )
    }

    /** 手动解除降级标记（恢复主模型后调用）。 */
    fun clearDegraded() {
        degraded = false
        rssWarnStreak = 0
    }

    /** 启动前清掉上次残留的推理进程（#167 进程隔离）。 */
    private fun killOrphan(ctx: Context) {
        val file = portFile(ctx)
        if (!file.isFile) return
        val oldPid = runCatching {
            org.json.JSONObject(file.readText()).optLong("pid", 0)
        }.getOrDefault(0L)
        if (oldPid <= 0) return
        val isLlama = runCatching {
            java.io.File("/proc/${'$'}oldPid/cmdline").readText().contains("llama-server")
        }.getOrDefault(false)
        if (isLlama) {
            runCatching { android.os.Process.killProcess(oldPid.toInt()) }
            Log.i(TAG, "清理残留推理进程 pid=${'$'}oldPid")
        }
        runCatching { file.delete() }
    }

    /** 允许的模型文件名（防路径穿越）。 */
    fun isValidModelName(name: String): Boolean =
        Regex("^[A-Za-z0-9_.-]+\\.gguf$").matches(name)

    /**
     * 组装 llama-server 启动参数。在既有最优配置（-t / -lm mmap|dio / 前缀缓存 slot）基础上，
     * 追加可回滚的加速项：KV 量化 + ngram 免训练投机解码（--spec-type）+ ubatch。
     * 全部开关默认开，可在启动前通过 [configure] 关闭（回滚到基线）。
     */
    private fun buildServerArgs(ctx: Context, freePort: Int): List<String> {
        val a = ArrayList<String>()
        a.add(bin(ctx).absolutePath)
        a.add("-m"); a.add(model(ctx).absolutePath)
        a.add("-t"); a.add(threads.coerceIn(1, 32).toString())
        a.add("-c"); a.add(if (largeModel(ctx)) "1024" else "8192")
        if (ubatchSize > 0) { a.add("--ubatch-size"); a.add(ubatchSize.toString()) }
        if (kvQuantEnabled) {
            a.add("--cache-type-k"); a.add("q8_0")
            a.add("--cache-type-v"); a.add("q4_0")
        }
        if (specType != "none") { a.add("--spec-type"); a.add(specType) }
        a.add("--slot-save-path"); a.add(File(dir(ctx), "slots").absolutePath)
        a.add("-lm"); a.add(if (largeModel(ctx)) "mmap" else "dio")   // 大模型用 mmap：按需换页，避免一次性 4.4GB 撑爆
        a.add("--port"); a.add(freePort.toString())
        a.add("--host"); a.add("127.0.0.1")
        Log.i(TAG, "启动参数：KV量化=${kvQuantEnabled} specType=${specType} ubatch=${ubatchSize} threads=${threads}")
        return a
    }

    /**
     * 启动；返回结果 JSON（阻塞，调用方放后台线程）。
     * @param modelName 指定模型文件（A/B 用），null 用当前模型
     */
    fun start(ctx: Context, modelName: String? = null): JSONObject {
        if (process?.isAlive == true) return json("ok" to true, "already" to true, "port" to port)
        // 内存守卫（防 swap 抖动）：可用 < 1.5GB 拒绝；发现其它 llama-server 进程也拒绝
        val availMb = availableMb()
        if (availMb in 1..1499) return json("ok" to false, "error" to "内存不足（可用 ${availMb}MB < 1500MB），拒绝启动以防系统卡死")
        val other = otherLlamaRunning()
        if (other > 0) return json("ok" to false, "error" to "已有其它推理进程（pid=$other），单进程铁律")
        if (modelName != null) {
            if (!isValidModelName(modelName)) return json("ok" to false, "error" to "非法模型名")
            currentModel = modelName
        }
        if (!bin(ctx).isFile || !model(ctx).isFile) {
            return json("ok" to false, "error" to "LLM 包未就绪（缺 llama-server 或 model.gguf）")
        }
        return runCatching {
            dir(ctx).mkdirs()
            File(dir(ctx), "slots").mkdirs()
            killOrphan(ctx)
            runCatching { bin(ctx).setExecutable(true, false) }
            val freePort = pickFreePort()
            val log = File(dir(ctx), "server.log")
            val pb = ProcessBuilder(buildServerArgs(ctx, freePort))
            pb.directory(dir(ctx))
            pb.redirectErrorStream(true)
            pb.redirectOutput(ProcessBuilder.Redirect.appendTo(log))
            val proc = pb.start()
            process = proc
            port = freePort
            // 立刻刷新活动时间：否则看门狗会把「加载中」的新进程当成空闲旧进程杀掉
            startedAt = System.currentTimeMillis()
            lastActivityAt = startedAt
            val healthy = waitHealthy(freePort)
            if (!healthy) {
                runCatching { proc.destroy() }
                process = null
                port = 0
                return json("ok" to false, "error" to "健康检查超时（见 llm/server.log）")
            }
            val pid = pidOf(proc)
            degraded = false
            clearDegraded()
            // 告警阈值随模型大小自适应：模型MB*1.5（下限 2500MB）
            rssWarnMb = maxOf(2500L, File(dir(ctx), currentModel).length() / 1048576L * 3 / 2)
            this.pid = pid
            startedAt = System.currentTimeMillis()
            lastActivityAt = startedAt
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
        pid = 0
        runCatching { portFile(ctx).delete() }
        return json("ok" to true, "stopped" to true)
    }

    private fun pickFreePort(): Int = ServerSocket(0).use { it.localPort }

    private fun availableMb(): Long = runCatching {
        val m = java.io.File("/proc/meminfo").readText()
        Regex("MemAvailable:\\s+(\\d+)").find(m)?.groupValues?.get(1)?.toLongOrNull()?.div(1024) ?: -1L
    }.getOrDefault(-1L)

    /** 扫 /proc 找其它 llama-server（排除自己）。 */
    private fun otherLlamaRunning(): Long = runCatching {
        java.io.File("/proc").listFiles()?.firstOrNull { d ->
            val cmd = java.io.File(d, "cmdline")
            cmd.isFile && cmd.readText().contains("llama-server")
        }?.name?.toLongOrNull() ?: 0L
    }.getOrDefault(0L)

    /** 简易 JSON 构造：避开 Android JSONObject.put 的平台类型推断问题。 */
    private fun json(vararg pairs: Pair<String, Any?>): JSONObject {
        val o = JSONObject()
        for ((k, v) in pairs) o.put(k, v)
        return o
    }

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
