package com.dshago

import android.content.Context
import android.util.Log
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/** 构建标记：用于确认装机 APK 与源码一致。 */
const val BUILD_MARKER = "plugins-link-fix-20261214"

private fun json(vararg pairs: Pair<String, Any?>): org.json.JSONObject {
    val o = org.json.JSONObject()
    for ((k, v) in pairs) if (v != null) o.put(k, v)
    return o
}
/**
 * HYBRID-CLOUD P1：App 内 mini 网关。
 *
 * 把「本地三轨 + 云端」封装成一个 OpenAI 兼容入口（只做 chat/completions 的最小代理），
 * 路由规则先确定性、后学习器（HYBRID-CLOUD.md §3.1）：
 *   1. 请求显式 force=local|cloud；
 *   2. 未配云端 key → 永远本地；
 *   3. max_tokens ≤ 256 且本地在跑 → 本地（交互级任务）；
 *   4. 否则 → 云端；
 *   5. 云端失败 → 回退本地（记 fallback）。
 *
 * 只代理、不改写语义；路由决策与耗时进日志与 /llm/gateway/stats。
 */
object LlmGateway {

    private const val TAG = "dshago-gw"
    private const val PREFS = "dshago"
    private const val KEY_CLOUD_URL = "llm.cloud.url"
    private const val KEY_CLOUD_KEY = "llm.cloud.key"
    private const val LOCAL_START_WAIT_MS = 15_000L
    private val LOCAL_RESIDENCY_VALUES = setOf("off", "ondemand", "always")
    private val COMPRESS_ALGO_VALUES = setOf("legacy", "submod", "qaware")

    @Volatile private var lastDecision: String = "none"
    @Volatile private var localCount = 0
    @Volatile private var cloudCount = 0
    @Volatile private var fallbackCount = 0
    @Volatile private var lastMs = 0L

    // ---- P2 预算控制器（会话级 token / 费用预算，0=不限制）----
    @Volatile private var budgetTokens: Long = 0          // 云端 token 预算
    @Volatile private var budgetUsd: Double = 0.0         // 云端费用预算（美元）
    @Volatile private var usedTokens: Long = 0
    @Volatile private var usedUsd: Double = 0.0
    @Volatile private var priceInPerM: Double = 0.27      // 输入 $/M tokens（可按需配置）
    @Volatile private var priceOutPerM: Double = 1.10     // 输出 $/M tokens
    @Volatile private var savingMode: Boolean = false     // >90% 预算 → 强制本地
    // —— 预算 v2：令牌桶 + EWMA 预测 + 缓存折扣 + 公平分配 ——
    @Volatile private var tokensPerMin: Long = 0           // 0 = 不限速
    @Volatile private var bucketTokens: Double = 0.0
    @Volatile private var bucketTs: Long = System.currentTimeMillis()
    @Volatile private var ewmaPromptTokens: Double = 0.0   // 指数加权平均，用于预检
    @Volatile private var ewmaCostUsd: Double = 0.0
    @Volatile private var cachedPromptTokens: Long = 0      // 命中云端上下文缓存的输入 token
    @Volatile private var cacheDiscountUsd: Double = 0.0
    @Volatile private var exhausted: Boolean = false      // 预算耗尽 → 只允许本地
    @Volatile private var budgetWallMs: Long = 0          // 云端墙钟预算（0=不限）
    @Volatile private var usedWallMs: Long = 0

    /** 会话级预算（P2 增强）：session -> [tokens, usdMicros, wallMs] */
    private val sessions = HashMap<String, LongArray>()
    private val sessionLock = Any()

    private fun sessionKey(body: JSONObject): String =
        (body.optString("session").ifBlank { body.optString("user") }).ifBlank { "default" }

    private val sessionTokens = HashMap<String, Long>()

    private fun addSessionTokens(key: String, n: Long) = synchronized(sessionLock) {
        sessionTokens[key] = (sessionTokens[key] ?: 0L) + n
    }

    private fun sessionBudgetExceeded(key: String): Boolean = synchronized(sessionLock) {
        val s = sessions[key] ?: return false
        (budgetTokens > 0 && s[0] >= budgetTokens) || (budgetUsd > 0 && s[1] / 1e6 >= budgetUsd)
    }

    private fun accountSession(key: String, tokens: Long, usd: Double, wallMs: Long) = synchronized(sessionLock) {
        val s = sessions.getOrPut(key) { LongArray(3) }
        s[0] += tokens
        s[1] += (usd * 1e6).toLong()
        s[2] += wallMs
    }

    // ---- P3：只读结果缓存（精确匹配）+ 升级状态摘要 ----
    @Volatile private var cacheEnabled: Boolean = true
    @Volatile private var cacheTtlMs: Long = 10 * 60 * 1000L
    @Volatile private var cacheMax: Int = 32
    @Volatile private var cacheHits: Long = 0
    @Volatile private var cacheMisses: Long = 0
    // ---- 已验证语义缓存：余弦 top1/top2 + 极性签名 ----
    @Volatile private var semanticVerify: Boolean = true
    @Volatile private var semanticMinSim: Double = 0.92
    @Volatile private var semanticMargin: Double = 0.04
    private val cacheSemanticHits = java.util.concurrent.atomic.AtomicLong(0)
    private val cacheSemanticRejected = java.util.concurrent.atomic.AtomicLong(0)
    @Volatile private var digestEnabled: Boolean = true
    @Volatile private var lcLoaded = false
    @Volatile private var supervisorEnabled: Boolean = false
    @Volatile private var controlCalls: Long = 0

    /** 云端可深度控制的本地模型状态：提示词、记忆、参数、工具链、模型名。 */
    /**
     * 共享推理摘要（Shared Plan）：云端与本地共用的"计划/决策"状态。
     * 云端通过 local_model_control 写，本地与云端每次调用都读同一份注入上下文。
     * 只存压缩后的结论（目标/步骤/决策），不存原始 CoT —— token 友好。
     */
    object SharedPlan {
        data class Item(val kind: String, val text: String, var score: Double, var ts: Long)
        private val items = java.util.concurrent.CopyOnWriteArrayList<Item>()
        @Volatile var version: Int = 0
        private const val DECAY_TAU_MS = 6 * 3600 * 1000.0   // 6 小时半衰

        private fun now() = System.currentTimeMillis()

        fun add(kind: String, text: String) {
            val t = text.trim(); if (t.isEmpty()) return
            val k = kind.ifBlank { "note" }
            val dup = items.firstOrNull { it.kind == k && overlap(it.text, t) > 0.82 }
            if (dup != null) { dup.ts = now(); dup.score = (dup.score + 0.1).coerceAtMost(1.0) }
            else {
                items.add(Item(k, t, 1.0, now()))
                while (items.size > 32) items.removeAt(items.minByOrNull { it.score }!!.let { items.indexOf(it) })
            }
            version++
        }

        private fun overlap(a: String, b: String): Double {
            val ta = a.toSet(); val tb = b.toSet()
            if (ta.isEmpty() || tb.isEmpty()) return 0.0
            return ta.count { it in tb }.toDouble() / minOf(ta.size, tb.size)
        }

        /** 读取时按时间衰减，返回按 score 排序的前 k 条。 */
        fun top(k: Int = 8): List<Item> {
            val t = now()
            items.forEach { it.score *= Math.exp(-(t - it.ts) / DECAY_TAU_MS) }
            return items.sortedByDescending { it.score }.take(k)
        }

        fun clear() { items.clear(); version++ }
        fun size(): Int = items.size
        fun list(): List<String> = top(32).map { "[${it.kind}] ${it.text}" }
        fun text(): String = top(8).joinToString("\n") { "[${it.kind}] ${it.text}" }

        fun save(ctx: Context) {
            runCatching {
                val arr = org.json.JSONArray()
                top(32).forEach { arr.put(org.json.JSONObject().put("k", it.kind).put("t", it.text).put("s", it.score).put("ts", it.ts)) }
                ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString("shared_plan_v2", arr.toString()).apply()
            }
        }
        fun load(ctx: Context) {
            runCatching {
                val raw = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString("shared_plan_v2", null) ?: return
                val arr = org.json.JSONArray(raw); items.clear()
                for (i in 0 until arr.length()) {
                    val o = arr.getJSONObject(i)
                    items.add(Item(o.optString("k"), o.optString("t"), o.optDouble("s", 1.0), o.optLong("ts", now())))
                }
            }
        }
    }

    /** 本地工具链（云端可启用/执行；白名单固定，避免任意执行）。 */
    object LocalTools {
        val names = listOf("time_now", "calc", "echo", "memory_dump")
        fun run(ctx: Context, name: String, args: JSONObject): JSONObject = when (name) {
            "time_now" -> json("ok" to true, "output" to java.text.SimpleDateFormat("yyyy-MM-dd HH:mm:ss", java.util.Locale.US).format(java.util.Date()))
            "echo" -> json("ok" to true, "output" to args.optString("text"))
            "memory_dump" -> json("ok" to true, "output" to org.json.JSONArray(LocalControl.memory().toList()))
            "calc" -> {
                val e = args.optString("expr").replace(" ", "")
                if (!Regex("^[0-9+\\-*/().]{1,64}$").matches(e)) json("ok" to false, "error" to "非法表达式")
                else runCatching { json("ok" to true, "output" to calcEval(e)) }.getOrElse { json("ok" to false, "error" to (it.message ?: "eval error")) }
            }
            else -> json("ok" to false, "error" to "未知工具")
        }

        /** 递归下降计算器（仅 + - * / 括号与数字）。 */
        private class Parser(private val s: String) {
            var i = 0
            fun expr(): Double {
                var v = term()
                while (i < s.length && (s[i] == '+' || s[i] == '-')) { val op = s[i]; i++; val r = term(); v = if (op == '+') v + r else v - r }
                return v
            }
            fun term(): Double {
                var v = factor()
                while (i < s.length && (s[i] == '*' || s[i] == '/')) { val op = s[i]; i++; val r = factor(); v = if (op == '*') v * r else v / r }
                return v
            }
            fun factor(): Double {
                if (s[i] == '(') { i++; val v = expr(); i++; return v }
                if (s[i] == '-') { i++; return -factor() }
                val start = i
                while (i < s.length && (s[i].isDigit() || s[i] == '.')) i++
                return s.substring(start, i).toDouble()
            }
        }

        fun calcEval(e: String): Double = Parser(e).expr()
    }
    private val LOCAL_TOOL_NAMES = LocalTools.names.toSet()

    object LocalControl {
        @Volatile var systemPrompt: String = "你是本地小助手，回答简洁。"
        @Volatile var temperature: Double = 0.0
        @Volatile var maxTokens: Int = 256
        @Volatile var modelName: String = "model.gguf"
        private val memoryList = java.util.concurrent.CopyOnWriteArrayList<String>()
        private val toolsList = java.util.concurrent.CopyOnWriteArrayList<String>()

        /** 持久化到 SharedPreferences（重启 App 不丢云端设定的记忆/提示词/参数/工具链）。 */
        fun save(ctx: Context) {
            runCatching {
                val prefs = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                prefs.edit()
                    .putString("lc_system", systemPrompt)
                    .putFloat("lc_temp", temperature.toFloat())
                    .putInt("lc_maxTokens", maxTokens)
                    .putString("lc_model", modelName)
                    .putString("lc_memory", org.json.JSONArray(memoryList.toList()).toString())
                    .putString("lc_tools", org.json.JSONArray(toolsList.toList()).toString())
                    .apply()
            }
        }

        fun load(ctx: Context) {
            runCatching {
                val prefs = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                prefs.getString("lc_system", null)?.let { systemPrompt = it }
                temperature = (prefs.getFloat("lc_temp", temperature.toFloat())).toDouble()
                maxTokens = prefs.getInt("lc_maxTokens", maxTokens)
                prefs.getString("lc_model", null)?.let { modelName = it }
                prefs.getString("lc_memory", null)?.let { arr ->
                    memoryList.clear(); val a = org.json.JSONArray(arr); for (i in 0 until a.length()) memoryList.add(a.optString(i))
                }
                prefs.getString("lc_tools", null)?.let { arr ->
                    toolsList.clear(); val a = org.json.JSONArray(arr); for (i in 0 until a.length()) toolsList.add(a.optString(i))
                }
            }
        }

        fun tools(): List<String> = toolsList.toList()
        fun memory(): List<String> = memoryList.toList()

        fun memoryCount(): Int = memoryList.size

        fun status(ctx: Context): JSONObject = json(
            "running" to LlmEngine.status(ctx).running,
            "model" to modelName,
            "systemPrompt" to systemPrompt,
            "temperature" to temperature,
            "maxTokens" to maxTokens,
            "memory" to org.json.JSONArray(memoryList.toList()),
            "tools" to org.json.JSONArray(toolsList.toList()),
            "toolCount" to toolsList.size,
        )

        /** 云端控制指令执行入口。 */
        fun apply(ctx: Context, action: String, args: JSONObject): JSONObject {
            controlCalls += 1
            if (!ControlAudit.allow()) return json("ok" to false, "error" to "control rate limit (60/min)")
            if (action !in setOf("status", "plan_get", "rollback")) {
                ControlAudit.snapshot(org.json.JSONObject(mapOf(
                    "systemPrompt" to systemPrompt, "temperature" to temperature,
                    "maxTokens" to maxTokens, "model" to modelName,
                    "memory" to memory().toList(), "tools" to tools().toList()).toMap()).toString())
            }
            val res = when (action) {
                "status" -> json("ok" to true, "state" to status(ctx))
                "set_system" -> { systemPrompt = args.optString("text", systemPrompt); save(ctx); json("ok" to true, "systemPrompt" to systemPrompt) }
                "add_memory" -> {
                    val t = args.optString("text").trim()
                    if (t.isNotEmpty()) { memoryList.add(t); while (memoryList.size > 50) memoryList.removeAt(0) }
                    save(ctx)
                    json("ok" to true, "memorySize" to memoryList.size)
                }
                "set_memory" -> {
                    memoryList.clear(); val arr = args.optJSONArray("items")
                    if (arr != null) for (i in 0 until arr.length()) memoryList.add(arr.optString(i))
                    json("ok" to true, "memorySize" to memoryList.size)
                }
                "set_temperature" -> { temperature = args.optDouble("value", temperature); save(ctx); json("ok" to true, "temperature" to temperature) }
                "set_max_tokens" -> { maxTokens = args.optInt("value", maxTokens).coerceIn(8, 2048); save(ctx); json("ok" to true, "maxTokens" to maxTokens) }
                "set_model" -> {
                    val m = args.optString("name", modelName)
                    if (m.endsWith(".gguf") && Regex("^[A-Za-z0-9_.-]+$").matches(m)) { modelName = m; save(ctx); json("ok" to true, "model" to m) }
                    else json("ok" to false, "error" to "非法模型名")
                }
                "start_model" -> LlmEngine.start(ctx, modelName)
                "stop_model" -> { LlmEngine.stop(ctx); json("ok" to true) }
                "invoke" -> {
                    val prompt = args.optString("prompt")
                    val sys = systemPrompt +
                        (if (SharedPlan.text().isBlank()) "" else "\n共享计划：\n" + SharedPlan.text()) +
                        (if (toolsList.isEmpty()) "" else "\n可用工具：" + toolsList.joinToString(",")) +
                        (if (memoryList.isEmpty()) "" else "\n已知事实：\n" + memoryList.joinToString("\n"))
                    val out = if (LlmEngine.status(ctx).running) callLocalCompletionPublic(ctx, sys + "\n用户：" + prompt, maxTokens) else null
                    json("ok" to (out != null), "output" to (out ?: ""), "error" to (if (out == null) "本地模型未运行" else ""))
                }
                "set_tools" -> {
                    toolsList.clear(); val arr = args.optJSONArray("names")
                    if (arr != null) for (i in 0 until arr.length()) { val n = arr.optString(i); if (n in LOCAL_TOOL_NAMES) toolsList.add(n) }
                    save(ctx)
                    json("ok" to true, "tools" to org.json.JSONArray(toolsList.toList()))
                }
                "plan_add" -> {
                    SharedPlan.add(args.optString("kind", ""), args.optString("text"))
                    SharedPlan.save(ctx)
                    json("ok" to true, "plan" to org.json.JSONArray(SharedPlan.list()), "planVersion" to SharedPlan.version)
                }
                "plan_get" -> json("ok" to true, "plan" to org.json.JSONArray(SharedPlan.list()), "planVersion" to SharedPlan.version)
                "plan_clear" -> { SharedPlan.clear(); SharedPlan.save(ctx); json("ok" to true, "plan" to org.json.JSONArray(), "planVersion" to SharedPlan.version) }
                "tool_exec" -> {
                    val name = args.optString("name")
                    if (name !in toolsList) json("ok" to false, "error" to "工具未启用: $name（先 set_tools）")
                    else LocalTools.run(ctx, name, args.optJSONObject("args") ?: JSONObject())
                }
                "rollback" -> {
                    val prev = ControlAudit.previous()
                    if (prev == null) json("ok" to false, "error" to "no snapshot")
                    else {
                        val o = org.json.JSONObject(prev)
                        systemPrompt = o.optString("systemPrompt", systemPrompt)
                        temperature = o.optDouble("temperature", temperature)
                        maxTokens = o.optInt("maxTokens", maxTokens)
                        modelName = o.optString("model", modelName)
                        memoryList.clear(); val m = o.optJSONArray("memory"); if (m != null) for (i in 0 until m.length()) memoryList.add(m.optString(i))
                        toolsList.clear(); val tl = o.optJSONArray("tools"); if (tl != null) for (i in 0 until tl.length()) toolsList.add(tl.optString(i))
                        save(ctx); json("ok" to true, "rolledBack" to true)
                    }
                }
                "reset" -> { memoryList.clear(); toolsList.clear(); systemPrompt = "你是本地小助手，回答简洁。"; temperature = 0.0; maxTokens = 256; save(ctx); json("ok" to true) }
                else -> json("ok" to false, "error" to "unknown action: $action")
            }
            ControlAudit.record(action, res.optBoolean("ok"))
            return res
        }
    }

    @Volatile private var contextMode: String = "auto"   // auto | direct | scp | rule | local | cloud | hybrid
    @Volatile private var contextTargetChars: Int = 1200
    @Volatile private var longSessionMsgs: Int = 8          // 超过即长会话
    @Volatile private var longSessionChars: Int = 2000
    @Volatile private var longSessionTokens: Long = 4000    // 会话累计 token 超此值也算长会话
    @Volatile private var lastMode: String = "-"
    @Volatile private var lastModeReason: String = "-"
    @Volatile private var mode: String = "auto"
    @Volatile private var modeExplicit: Boolean = false   // cache|memory|compress|frugal|lean|chat|local|hybrid|custom
    @Volatile private var tiles: List<String> = emptyList()   // 自由组合的能力瓦片
    /** 本地模型动态驻留策略：off=永不自动启动，ondemand=按需后台拉起，always=按需拉起并等待。 */
    @Volatile private var localResidency: String = "ondemand"
    private val localAutoStarts = java.util.concurrent.atomic.AtomicLong(0)
    @Volatile private var lastTiles: String = ""
    @Volatile private var lastToolsDropped: Boolean = false
    @Volatile private var lastEngine: String = "-"
    @Volatile private var autoScpMsgs: Int = 8
    @Volatile private var autoScpChars: Int = 2000
    @Volatile private var lastContext: String = "-"
    @Volatile private var scpEnabled: Boolean = false
    @Volatile private var scpFactsOnly: Boolean = false
    @Volatile private var scpBuilds: Long = 0
    @Volatile private var scpStableChars: Long = 0
    @Volatile private var scpDeltaChars: Long = 0
    @Volatile private var localCompress: Boolean = false
    @Volatile private var compressThresholdChars: Int = 4000
    @Volatile private var compressions: Long = 0
    @Volatile private var compressedCharsSaved: Long = 0
    /** 历史压缩算法：legacy(TextRank+MMR) / submod(次模) / qaware(查询感知)。 */
    @Volatile private var compressAlgo: String = "legacy"
    @Volatile private var compressAlgoAutoFallback: Boolean = true
    @Volatile private var compressAlgoUsed: String = "-"
    @Volatile private var compressAlgoCalls: Long = 0
    @Volatile private var shadowEnabled: Boolean = false
    @Volatile private var routerEnabled: Boolean = false
    @Volatile private var shadowRuns: Long = 0
    @Volatile private var shadowAgree: Long = 0
    @Volatile private var draining: Boolean = false
    @Volatile private var sjfEnabled: Boolean = false

    // ---- Wave4 第二批接线（guard/compressVerify/cacheIndex/sprt 默认开，其余默认关，/llm/config 可单项回滚）----
    @Volatile private var traceEnabled: Boolean = false
    @Volatile private var tracePath: String = ""
    @Volatile private var traceLines: Long = 0
    @Volatile private var cacheIndexEnabled: Boolean = true
    private val cacheIndex = CacheIndex()
    @Volatile private var cacheIndexHits: Long = 0
    @Volatile private var cacheIndexMisses: Long = 0
    @Volatile private var cacheIndexEvictions: Long = 0
    @Volatile private var llmGuardEnabled: Boolean = true
    @Volatile private var guardBlocked: Long = 0
    @Volatile private var compressVerifyEnabled: Boolean = true
    @Volatile private var compressVerifyFailed: Long = 0
    @Volatile private var routePolicy: String = "sprt"
    @Volatile private var routePolicyDecisions: Long = 0
    private val spr: Sprt = Sprt(0.5, 0.9)
    @Volatile private var bandit: AdaptiveRouter.LinUcb? = null
    @Volatile private var memoryEnabled: Boolean = false
    private val memoryOs = MemoryOs()
    @Volatile private var memoryItems: Long = 0

    // ---- SJF 调度（短作业优先）：按预计输出长度排序，单 worker 串行 ----
    private data class Job(val id: Long, val cost: Long, val enqueuedAt: Long, val future: java.util.concurrent.CompletableFuture<JSONObject>, val body: JSONObject)
    // 老化：等待越久优先级越高（effective = cost - ageSec*8），防止长任务饿死
    private val jobQueue = java.util.concurrent.PriorityBlockingQueue<Job>(16,
        compareBy<Job> { it.cost - ((System.currentTimeMillis() - it.enqueuedAt) / 1000) * 8 })
    private val jobSeq = java.util.concurrent.atomic.AtomicLong(0)
    private val sjfWorker = Thread({
        while (true) {
            val job = try { jobQueue.take() } catch (_: InterruptedException) { return@Thread }
            runCatching {
                val ctx0 = ctxRef.get()
                if (ctx0 == null) job.future.complete(JSONObject().put("ok", false).put("error", "sjf: no context"))
                else { inFlight.incrementAndGet(); try { job.future.complete(routeImpl(ctx0, job.body)) } finally { inFlight.decrementAndGet() } }
            }
                .onFailure { job.future.complete(JSONObject().put("ok", false).put("error", "sjf job failed: ${it.message}")) }
        }
    }, "dshago-sjf").apply { isDaemon = true; start() }
    private val inFlight = java.util.concurrent.atomic.AtomicInteger(0)
    private val cache = java.util.LinkedHashMap<String, CacheEntry>(16, 0.75f, true)
    private val ctxRef = java.util.concurrent.atomic.AtomicReference<android.content.Context?>(null)

    private data class CacheEntry(val body: String, val at: Long, val routed: String, val sig: LongArray, val text: String)

    // ---- MinHash-LSH 近似去重（Broder 1997；Indyk-Motwani LSH 1998）----
    private val LSH_BANDS = 16
    private val LSH_ROWS = 4            // 16×4=64 个哈希
    private val lsh = HashMap<Long, MutableList<String>>()   // band key -> cache key list
    private val rnd = java.util.Random(0x5EEDL)
    private val hashCoeff = LongArray(64) { rnd.nextLong() or 1L }
    private val hashOffset = LongArray(64) { rnd.nextLong() }

    private fun shingles(text: String, k: Int = 3): List<Long> {
        val norm = text.lowercase().replace(Regex("\\s+"), " ").trim()
        if (norm.length < k) return listOf(norm.hashCode().toLong())
        val set = LinkedHashSet<Long>()
        for (i in 0..norm.length - k) set.add(norm.substring(i, i + k).hashCode().toLong())
        return set.toList()
    }

    private fun minhash(sig: LongArray, text: String): LongArray {
        val sh = shingles(text)
        val out = LongArray(64)
        for (h in 0 until 64) {
            var m = Long.MAX_VALUE
            for (v in sh) {
                val x = v * hashCoeff[h] + hashOffset[h]
                if (x < m) m = x
            }
            out[h] = m
        }
        return out
    }

    private fun bandKeys(sig: LongArray): List<Long> {
        val keys = ArrayList<Long>(LSH_BANDS)
        for (b in 0 until LSH_BANDS) {
            var h = 1125899906842597L
            for (r in 0 until LSH_ROWS) h = h * 31 + sig[b * LSH_ROWS + r]
            keys.add(h)
        }
        return keys
    }

    private fun jaccardEstimate(a: LongArray, b: LongArray): Double {
        var same = 0
        for (i in a.indices) if (a[i] == b[i]) same++
        return same.toDouble() / a.size
    }

    /** 文本相关度（用于摘要后内容的近似判断）：MinHash 估计的 Jaccard。 */
    fun similarity(x: String, y: String): Double = jaccardEstimate(minhash(LongArray(64), x), minhash(LongArray(64), y))

    fun configureContext(mode: String?, msgs: Int?, chars: Int?) {
        if (mode != null && mode in setOf("auto", "direct", "scp", "rule", "local", "cloud", "hybrid")) contextMode = mode
        if (msgs != null && msgs > 0) autoScpMsgs = msgs
        if (chars != null && chars > 0) autoScpChars = chars
    }

    fun configureEngine(targetChars: Int?) { if (targetChars != null && targetChars > 0) contextTargetChars = targetChars }

    private fun presetTiles(m: String): List<String> = when (m) {
        "cache" -> listOf("prefix", "cache")
        "memory" -> listOf("prefix", "cache", "plan")
        "compress" -> listOf("prefix", "cache", "middle", "rule")
        "frugal" -> listOf("prefix", "cache", "middle", "tools", "rule")
        "hybrid" -> listOf("prefix", "cache", "middle", "tools", "facts", "plan", "rule", "local", "cloudsum")
        "lean" -> listOf("prefix", "cache", "tools", "middle", "shrink_tools", "shrink_sys", "rule")
        "chat" -> listOf("prefix", "cache", "shrink_sys", "tools_off", "middle", "rule")
        "local" -> listOf("prefix", "middle", "rule", "local")
        else -> tiles.ifEmpty { listOf("prefix", "cache") }
    }

    fun configureMode(m: String?) {
        if (m != null && m in setOf("auto", "cache", "memory", "compress", "frugal", "lean", "chat", "local", "hybrid", "custom")) { mode = m; modeExplicit = true }
    }

    /**
     * 配置本地模型动态驻留：off / ondemand / always（大小写不敏感）。
     * @return false 表示非法值，配置保持不变；调用方应返回 400。
     */
    fun configureLocalResidency(value: String?): Boolean {
        if (value == null) return true
        val v = value.trim().lowercase()
        if (v !in LOCAL_RESIDENCY_VALUES) return false
        localResidency = v
        return true
    }

    fun localResidencyMode(): String = localResidency

    /** 当前压缩算法与回退开关（供 /llm/config 响应回显）。 */
    fun compressAlgoCurrent(): String = compressAlgo
    fun compressAlgoAutoFallbackCurrent(): Boolean = compressAlgoAutoFallback
    /** 当前 OTel 追踪开关。 */
    fun traceEnabledCurrent(): Boolean = traceEnabled
    /** 当前 CacheIndex 开关。 */
    fun cacheIndexEnabledCurrent(): Boolean = cacheIndexEnabled
    /** 当前 LLM Guard 开关。 */
    fun llmGuardEnabledCurrent(): Boolean = llmGuardEnabled
    /** 当前压缩保真校验开关。 */
    fun compressVerifyEnabledCurrent(): Boolean = compressVerifyEnabled
    /** 当前路由策略（off/sprt/bandit）。 */
    fun routePolicyCurrent(): String = routePolicy
    /** 当前 RAPTOR 记忆开关。 */
    fun memoryEnabledCurrent(): Boolean = memoryEnabled

    /** 瓦片自由组合：prefix(始终保留) / tools / middle / facts / plan / rule|local|cloudsum / cache */
    fun configureTiles(list: List<String>?) {
        if (list == null) return
        val allowed = setOf("tools", "tools_off", "middle", "facts", "plan", "rule", "local", "cloudsum", "cache", "prefix", "shrink_tools", "shrink_sys")
        tiles = list.map { it.lowercase() }.filter { it in allowed }
    }

    private fun tileEnabled(t: String) = tiles.contains(t) || mode == "custom" && tiles.isNotEmpty()

    /** 模式/瓦片持久化（重启 App 后保留）。 */
    private fun persistMode(ctx: Context) {
        runCatching {
            ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                .putString("mode", mode)
                .putString("tiles", org.json.JSONArray(tiles).toString())
                .apply()
        }
    }

    private fun loadMode(ctx: Context) {
        if (modeExplicit) return   // 显式配置优先于持久化旧值
        runCatching {
            val p = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            p.getString("mode", null)?.let { mode = it }
            val t = p.getString("tiles", null)
            if (t != null) { val a = org.json.JSONArray(t); tiles = (0 until a.length()).map { a.optString(it) } }
        }
    }

    fun configureSessions(msgs: Int?, chars: Int?, tokens: Long?) {
        if (msgs != null && msgs > 0) longSessionMsgs = msgs
        if (chars != null && chars > 0) longSessionChars = chars
        if (tokens != null && tokens > 0) longSessionTokens = tokens
    }

    fun configureScp(enabled: Boolean?, factsOnly: Boolean? = null) {
        if (enabled != null) scpEnabled = enabled
        if (factsOnly != null) scpFactsOnly = factsOnly
    }
    fun configureSupervisor(enabled: Boolean?) { if (enabled != null) supervisorEnabled = enabled }

    fun configureCompress(enabled: Boolean?, threshold: Int?) {
        if (enabled != null) localCompress = enabled
        if (threshold != null && threshold > 0) compressThresholdChars = threshold
    }

    /** 选择历史压缩算法；algo 非法返回 false（供上层 400），否则 true。 */
    fun configureCompressAlgo(algo: String?, autoFallback: Boolean?): Boolean {
        if (algo != null) {
            val v = algo.trim().lowercase()
            if (v !in COMPRESS_ALGO_VALUES) return false
            compressAlgo = v
        }
        if (autoFallback != null) compressAlgoAutoFallback = autoFallback
        return true
    }

    fun configureShadow(enabled: Boolean?, router: Boolean?) {
        if (enabled != null) shadowEnabled = enabled
        if (router != null) routerEnabled = router
    }

    fun configureTrace(enabled: Boolean?) { if (enabled != null) traceEnabled = enabled }
    fun configureCacheIndex(enabled: Boolean?) { if (enabled != null) cacheIndexEnabled = enabled }
    fun configureLlmGuard(enabled: Boolean?) { if (enabled != null) llmGuardEnabled = enabled }
    fun configureCompressVerify(enabled: Boolean?) { if (enabled != null) compressVerifyEnabled = enabled }
    fun configureRoutePolicy(policy: String?) { if (policy != null && policy in setOf("off", "sprt", "bandit")) routePolicy = policy }
    fun configureMemory(enabled: Boolean?) { if (enabled != null) memoryEnabled = enabled }

    fun memoryAdd(subject: String, predicate: String, obj: String): Boolean {
        if (!memoryEnabled) return false
        return runCatching {
            val now = System.currentTimeMillis()
            memoryOs.addFact(subject, predicate, obj, now)
            // 事实同时写入 recall 工作记忆，pageIn 才能检索到（MemoryOs.pageIn 只扫 core/recall/archival）。
            memoryOs.recall.add(MemoryOs.RecallItem("$subject:$predicate", "$subject $predicate $obj", now, 1.0))
            if (memoryOs.recall.size > 256) memoryOs.pageOut(256)
            memoryItems++
            true
        }.getOrDefault(false)
    }

    fun memoryRetrieve(query: String, k: Int): String {
        if (!memoryEnabled || query.isBlank()) return ""
        return runCatching {
            val kk = k.coerceIn(1, 16)
            val base = memoryOs.pageIn(query, kk)
            // 补充当前有效事实（activeFacts 只含未闭合的双时态边，pageIn 不扫 facts）
            val factLines = memoryOs.activeFacts()
                .map { f -> "${f.subject} ${f.predicate} ${f.obj}" to RaptorMemory.similarity("${f.subject} ${f.predicate} ${f.obj}", query) }
                .filter { it.second > 0.0 }
                .sortedByDescending { it.second }
                .take(kk)
                .map { it.first }
            val merged = LinkedHashSet<String>()
            if (base.isNotBlank()) merged.addAll(base.split('\n'))
            merged.addAll(factLines)
            merged.take(kk).joinToString("\n")
        }.getOrDefault("")
    }

    fun startDrain() { draining = true }
    fun stopDrain() { draining = false }
    fun inFlightCount(): Int = inFlight.get()

    /**
     * P5b 学习型路由（RouteLLM 思路的轻量版）：逻辑回归 + 在线 SGD。
     * 特征：提示长度、消息数、max_tokens、是否工具请求（有 tools 字段）、近期失败率。
     */
    object Router {
        private val w = doubleArrayOf(0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0)   // [len, msgs, maxTok, isTool, failRate, toolMsgs, toolCount]
        private var bias = 0.0
        private var failures = 0.0
        private var calls = 0.0

        @Volatile private var epsilon = 0.1
        fun setEpsilon(e: Double) { epsilon = e.coerceIn(0.0, 0.5) }

        fun features(body: JSONObject): DoubleArray {
            val msgs = body.optJSONArray("messages")
            var chars = 0; var toolMsgs = 0
            if (msgs != null) for (i in 0 until msgs.length()) {
                val m = msgs.getJSONObject(i)
                chars += m.optString("content").length
                if (m.optString("role") == "tool") toolMsgs++
            }
            val tools = body.optJSONArray("tools")?.length() ?: 0
            return doubleArrayOf(
                chars / 2000.0,
                (msgs?.length() ?: 0) / 8.0,
                body.optLong("max_tokens", 256) / 512.0,
                if (tools > 0) 1.0 else 0.0,
                if (calls > 0) failures / calls else 0.0,
                toolMsgs / 4.0,
                tools / 8.0,
            )
        }

        fun score(f: DoubleArray): Double {
            var z = bias
            for (i in f.indices) z += w[i] * f[i]
            val p = 1.0 / (1.0 + Math.exp(-z))
            // ε-greedy 探索：少量随机提升云端（收集反馈）
            return if (Math.random() < epsilon) 1.0 else p
        }

        fun feedback(routed: String, ok: Boolean) {
            calls += 1
            if (!ok) failures += 1
            // 在线 SGD：若云端成功 → 提升「升级」倾向；本地成功 → 略降
            val f = features(JSONObject())
            val target = if (routed == "cloud" && ok) 1.0 else if (routed == "local" && ok) 0.0 else 0.5
            val p = score(f)
            val lr = 0.05
            val g = (target - p) * p * (1 - p)
            for (i in f.indices) w[i] += lr * g * f[i]
            bias += lr * g
            RouterStat.update(calls, failures, w, bias)
        }
    }

    object RouterStat {
        @Volatile var lastCalls = 0.0
        @Volatile var lastFailures = 0.0
        @Volatile var lastW = doubleArrayOf()
        @Volatile var lastBias = 0.0
        fun update(c: Double, f: Double, ww: DoubleArray, b: Double) {
            lastCalls = c; lastFailures = f; lastW = ww.copyOf(); lastBias = b
        }
    }

    fun configureCache(enabled: Boolean?, ttlSec: Long?, max: Int?, digest: Boolean?) {
        if (enabled != null) cacheEnabled = enabled
        if (ttlSec != null && ttlSec >= 0) cacheTtlMs = ttlSec * 1000L
        if (max != null && max >= 0) cacheMax = max
        if (digest != null) digestEnabled = digest
        synchronized(cache) { if (cache.size > cacheMax) trimCacheLocked() }
    }

    // TinyLFU（Einziger et al. 2015）：4 行计数草图，估算访问频率
    private val cmHashes = LongArray(4) { rnd.nextLong() or 1L }
    private val cmCounters = IntArray(4 * 4096)

    private fun cmIncrement(key: String) {
        for (h in 0 until 4) {
            val idx = h * 4096 + ((key.hashCode().toLong() * cmHashes[h]) and 0xFFF).toInt()
            val c = cmCounters[idx]
            if (c < 15) cmCounters[idx] = c + 1   // 4-bit 饱和计数
        }
    }

    private fun cmEstimate(key: String): Int {
        var m = Int.MAX_VALUE
        for (h in 0 until 4) {
            val idx = h * 4096 + ((key.hashCode().toLong() * cmHashes[h]) and 0xFFF).toInt()
            if (cmCounters[idx] < m) m = cmCounters[idx]
        }
        return m
    }

    private fun trimCacheLocked() {
        while (cache.size > cacheMax) {
            var victim: String? = null
            if (cacheIndexEnabled) {
                // S3-FIFO 优先：取一个仍存在于 cache 的 victim（索引可能有残留 key，跳过）
                var attempts = 0
                while (attempts < cache.size + 4) {
                    attempts++
                    val cand = runCatching { cacheIndex.evict() }.getOrNull() ?: break
                    if (cand != null && cache.containsKey(cand)) { victim = cand; cacheIndexEvictions++; break }
                }
            }
            if (victim == null) {
                // 回退：频率最低者（TinyLFU 近似），同频按 LRU 顺序（访问序 map 的第一个）
                var victimFreq = Int.MAX_VALUE
                for (k in cache.keys) {
                    val f = cmEstimate(k)
                    if (f < victimFreq) { victimFreq = f; victim = k }
                }
            }
            victim?.let { cache.remove(it) } ?: break
        }
    }

    private fun promptText(body: JSONObject): String {
        val msgs = body.optJSONArray("messages") ?: return ""
        val sb = StringBuilder()
        for (i in 0 until msgs.length()) sb.append(msgs.getJSONObject(i).optString("content")).append('\n')
        return sb.toString()
    }

    private val negativeCache = java.util.concurrent.ConcurrentHashMap<String, Long>()

    /** 规范化：小写、压缩空白、去掉句末标点（提高精确缓存命中率）。 */
    private fun canonical(s: String): String = s.lowercase()
        .replace(Regex("\\s+"), " ")
        .replace(Regex("[。！？!?，,；;：:]+$"), "")
        .trim()

    private fun polaritySig(s: String): String {
        val pos = arrayOf("启用", "开启", "打开", "允许", "增加", "加", "是", "对")
        val neg = arrayOf("禁用", "关闭", "关掉", "禁止", "停用", "删除", "删", "减", "否", "不", "别", "勿", "未", "没")
        var p = 0
        var n = 0
        for (w in pos) p += occurrences(s, w)
        for (w in neg) n += occurrences(s, w)
        val nums = Regex("\\d+").findAll(s).map { it.value }.sorted().toList()
        val toks = mutableSetOf<String>()
        Regex("`[^`]+`").findAll(s).forEach { m -> toks.add(m.value.removeSurrounding("`")) }
        Regex("\"[^\"]+\"").findAll(s).forEach { m -> toks.add(m.value.removeSurrounding("\"")) }
        Regex("'[^']+'").findAll(s).forEach { m -> toks.add(m.value.removeSurrounding("'")) }
        Regex("[A-Za-z0-9_./:-]{3,}").findAll(s).forEach { m -> toks.add(m.value) }
        return "p=$p;n=$n;num=${nums.joinToString(",")};tok=${toks.sorted().joinToString("|")}"
    }

    private fun occurrences(s: String, w: String): Int {
        var c = 0
        var i = 0
        while (true) {
            val j = s.indexOf(w, i)
            if (j < 0) break
            c++
            i = j + w.length
        }
        return c
    }

    private fun cacheKey(body: JSONObject): String? {
        if (!body.optBoolean("cache", false)) return null
        val msgs = body.optJSONArray("messages") ?: return null
        val sb = StringBuilder()
        for (i in 0 until msgs.length()) {
            val m = msgs.getJSONObject(i)
            sb.append(m.optString("role")).append(':').append(canonical(m.optString("content"))).append('\n')
        }
        sb.append('|').append(body.optLong("max_tokens", 256)).append('|').append(body.optDouble("temperature", 0.0))
        return java.security.MessageDigest.getInstance("SHA-256")
            .digest(sb.toString().toByteArray()).joinToString("") { "%02x".format(it) }
    }

    private fun cacheGet(key: String, text: String, threshold: Double = 0.70): CacheEntry? = synchronized(cache) {
        cmIncrement(key)
        cache[key]?.let { e ->
            if (System.currentTimeMillis() - e.at > cacheTtlMs) { cache.remove(key); return null }
            return e
        }
        // LSH 近似命中：同 band 的候选里做 MinHash Jaccard 估计（命中前做极性校验）
        val sig = minhash(LongArray(64), text)
        val candidates = HashSet<String>()
        for (bk in bandKeys(sig)) lsh[bk]?.let { candidates.addAll(it) }
        for (ck in candidates) {
            val e = cache[ck] ?: continue
            if (System.currentTimeMillis() - e.at > cacheTtlMs) { cache.remove(ck); continue }
            if (jaccardEstimate(sig, e.sig) >= threshold) {
                if (!semanticVerify || polaritySig(text) == polaritySig(e.text)) return e
                cacheSemanticRejected.incrementAndGet()
                continue
            }
        }
        // 已验证语义缓存：对 LSH 候选 + 带 text 条目算余弦相似度，取 top1/top2 用 margin 判据
        val ctx0 = ctxRef.get()
        if (ctx0 != null) {
            val seen = HashSet<String>(candidates)
            val ciCands = HashSet<String>()
            if (cacheIndexEnabled) {
                // CacheIndex（加权 MinHash+LSH）召回补充候选：仅扩充 seen，不改变 top1/top2+极性门控
                val q = runCatching { cacheIndex.query(text, 8) }.getOrNull()
                if (q != null) for ((ck, _) in q) { ciCands.add(ck); seen.add(ck) }
            }
            for ((ck, e) in cache) if (e.text.isNotBlank()) seen.add(ck)
            val scored = ArrayList<Pair<String, Double>>(seen.size)
            for (ck in seen) {
                val e = cache[ck] ?: continue
                if (System.currentTimeMillis() - e.at > cacheTtlMs) { cache.remove(ck); continue }
                if (e.text.isBlank()) continue
                scored.add(ck to EmbeddingEngine.cosine(ctx0, text, e.text))
            }
            if (scored.isNotEmpty()) {
                scored.sortByDescending { it.second }
                val (bk, top1) = scored[0]
                val top2 = if (scored.size > 1) scored[1].second else 0.0
                val be = cache[bk]
                if (be != null && top1 >= semanticMinSim && top1 - top2 >= semanticMargin &&
                    (!semanticVerify || polaritySig(text) == polaritySig(be.text))) {
                    cacheSemanticHits.incrementAndGet()
                    if (cacheIndexEnabled && ciCands.contains(bk)) cacheIndexHits++
                    return be
                }
                cacheSemanticRejected.incrementAndGet()
                if (cacheIndexEnabled) cacheIndexMisses++
            } else if (cacheIndexEnabled) {
                cacheIndexMisses++
            }
        }
        null
    }

    private fun cachePut(key: String, body: String, routed: String, text: String = "") = synchronized(cache) {
        val sig = minhash(LongArray(64), text)
        cmIncrement(key)
        cache[key] = CacheEntry(body, System.currentTimeMillis(), routed, sig, text)
        for (bk in bandKeys(sig)) lsh.getOrPut(bk) { ArrayList() }.add(key)
        trimCacheLocked()
        if (cacheIndexEnabled) runCatching {
            cacheIndex.add(key, text)
            cacheIndex.put(key)
        }
    }

    /**
     * 升级状态摘要（P3b）：云端升级时不要把全部历史重放一遍——
     * 保留 system + 最近 4 条消息，其余压成一行摘要，显著减少 prefill token。
     */
    fun compactForEscalation(body: JSONObject): JSONObject {
        if (!digestEnabled) return body
        val msgs = body.optJSONArray("messages") ?: return body
        if (msgs.length() <= 6) return body
        val out = JSONObject()
        for (k in body.keys()) if (k != "messages") out.put(k, body.get(k))
        val arr = org.json.JSONArray()
        // system 消息原样保留（可能有多条）
        for (i in 0 until msgs.length()) {
            val m = msgs.getJSONObject(i)
            if (m.optString("role") == "system") arr.put(m)
        }
        val kept = org.json.JSONArray()
        for (i in maxOf(0, msgs.length() - 4) until msgs.length()) kept.put(msgs.getJSONObject(i))
        val head = msgs.length() - kept.length() - countSystem(msgs)
        if (head > 0) {
            val summary = org.json.JSONObject()
                .put("role", "user")
                .put("content", "[历史摘要] 之前有 $head 条消息被压缩：包括需求/工具调用/结果。请结合最近对话继续。")
            arr.put(summary)
        }
        for (i in 0 until kept.length()) arr.put(kept.getJSONObject(i))
        out.put("messages", arr)
        return out
    }

    private fun countSystem(msgs: org.json.JSONArray): Int {
        var n = 0
        for (i in 0 until msgs.length()) if (msgs.getJSONObject(i).optString("role") == "system") n++
        return n
    }

    fun configureBudget(tokens: Long?, usd: Double?, inPerM: Double?, outPerM: Double?, reset: Boolean, wallMs: Long? = null) {
        if (reset) { usedTokens = 0; usedUsd = 0.0; usedWallMs = 0; exhausted = false; savingMode = false; synchronized(sessionLock) { sessions.clear(); sessionTokens.clear() } }
        if (wallMs != null && wallMs >= 0) budgetWallMs = wallMs
        if (tokens != null && tokens >= 0) budgetTokens = tokens
        if (usd != null && usd >= 0) budgetUsd = usd
        if (inPerM != null && inPerM >= 0) priceInPerM = inPerM
        if (outPerM != null && outPerM >= 0) priceOutPerM = outPerM
        refreshBudgetFlags()
    }

    private fun refreshBudgetFlags() {
        val tokenPct = if (budgetTokens > 0) usedTokens.toDouble() / budgetTokens else 0.0
        val usdPct = if (budgetUsd > 0) usedUsd / budgetUsd else 0.0
        val wallPct = if (budgetWallMs > 0) usedWallMs.toDouble() / budgetWallMs else 0.0
        val pct = maxOf(tokenPct, usdPct, wallPct)
        exhausted = pct >= 1.0
        savingMode = !exhausted && pct >= 0.9
    }

    private fun accountCloud(usage: JSONObject?, wallMs: Long, session: String) {
        val pt = usage?.optLong("prompt_tokens", 0) ?: 0
        val ct = usage?.optLong("completion_tokens", 0) ?: 0
        // 云端上下文缓存命中：DeepSeek context caching 命中部分按约 1/10 计价
        val hit = usage?.optLong("prompt_cache_hit_tokens", 0) ?: 0
        val miss = (pt - hit).coerceAtLeast(0)
        val usd = miss / 1_000_000.0 * priceInPerM + hit / 1_000_000.0 * priceInPerM * 0.1 + ct / 1_000_000.0 * priceOutPerM
        val saved = hit / 1_000_000.0 * priceInPerM * 0.9
        cachedPromptTokens += hit; cacheDiscountUsd += saved
        usedTokens += pt + ct
        usedUsd += usd
        usedWallMs += wallMs
        accountSession(session, pt + ct, usd, wallMs)
        addSessionTokens(session, pt + ct)
        // EWMA（α=0.3）预测下一次请求规模与成本
        ewmaPromptTokens = if (ewmaPromptTokens == 0.0) pt.toDouble() else 0.7 * ewmaPromptTokens + 0.3 * pt
        ewmaCostUsd = if (ewmaCostUsd == 0.0) usd else 0.7 * ewmaCostUsd + 0.3 * usd
        refreshBudgetFlags()
        if (traceEnabled) {
            runCatching {
                val dir = ctxRef.get()?.filesDir ?: throw IllegalStateException("no ctx")
                val path = tracePath.ifBlank { java.io.File(dir, "logs/genai-trace.jsonl").absolutePath }
                val f = java.io.File(path)
                f.parentFile?.mkdirs()
                val line = JSONObject()
                    .put("timestamp", System.currentTimeMillis())
                    .put("trace_id", java.util.UUID.randomUUID().toString())
                    .put("name", "gen_ai.chat")
                    .put("provider", "cloud")
                    .put("model", lastEngine.ifBlank { "cloud" })
                    .put("session", session)
                    .put("latency_ms", wallMs)
                    .put("prompt_tokens", pt)
                    .put("completion_tokens", ct)
                    .put("cost_usd", usd)
                    .toString()
                f.appendText(line + "\n")
                traceLines++
            }.onFailure { Log.w(TAG, "[trace] 写入失败", it) }
        }
    }

    /** 令牌桶：消耗 tokens，超速返回 false（进入省钱模式）。 */
    private fun bucketAllow(tokens: Long): Boolean = synchronized(sessionLock) {
        if (tokensPerMin <= 0) return true
        val now = System.currentTimeMillis()
        val elapsedMin = (now - bucketTs) / 60000.0
        bucketTokens = (bucketTokens + elapsedMin * tokensPerMin).coerceAtMost(tokensPerMin.toDouble() * 2)
        bucketTs = now
        if (bucketTokens >= tokens) { bucketTokens -= tokens; true } else false
    }

    fun configureRateLimit(perMin: Long?) { if (perMin != null) tokensPerMin = perMin }

    fun configureCacheVerify(verify: Boolean?, minSim: Double?, margin: Double?) {
        if (verify != null) semanticVerify = verify
        if (minSim != null) semanticMinSim = minSim.coerceIn(0.5, 1.0)
        if (margin != null) semanticMargin = margin.coerceIn(0.0, 0.5)
    }

    fun cloudUrl(ctx: Context): String =
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY_CLOUD_URL, "") ?: ""

    fun hasCloud(ctx: Context): Boolean = cloudUrl(ctx).isNotBlank()

    fun stats(): JSONObject = JSONObject()
        .put("ok", true)
        .put("lastDecision", lastDecision)
        .put("localCount", localCount)
        .put("cloudCount", cloudCount)
        .put("fallbackCount", fallbackCount)
        .put("lastMs", lastMs)
        .put("budgetTokens", budgetTokens)
        .put("usedTokens", usedTokens)
        .put("budgetUsd", budgetUsd)
        .put("usedUsd", usedUsd)
        .put("ewmaPromptTokens", ewmaPromptTokens)
        .put("ewmaCostUsd", ewmaCostUsd)
        .put("lastCloudCode", lastCloudCode)
        .put("lastCloudError", lastCloudError)
        .put("cachedPromptTokens", cachedPromptTokens)
        .put("cacheDiscountUsd", cacheDiscountUsd)
        .put("tokensPerMin", tokensPerMin)
        .put("controlAudit", ControlAudit.recent().size)
        .put("budgetWallMs", budgetWallMs)
        .put("usedWallMs", usedWallMs)
        .put("sessions", synchronized(sessionLock) { sessions.size })
        .put("savingMode", savingMode)
        .put("exhausted", exhausted)
        .put("cacheEnabled", cacheEnabled)
        .put("cacheHits", cacheHits)
        .put("cacheMisses", cacheMisses)
        .put("semanticVerify", semanticVerify)
        .put("semanticMinSim", semanticMinSim)
        .put("semanticMargin", semanticMargin)
        .put("cacheSemanticHits", cacheSemanticHits.get())
        .put("cacheSemanticRejected", cacheSemanticRejected.get())
        .put("digestEnabled", digestEnabled)
        .put("semanticCache", EmbeddingEngine.available())
        .put("scpEnabled", scpEnabled)
        .put("supervisorEnabled", supervisorEnabled)
        .put("controlCalls", controlCalls)
        .put("localControl", ctxRef.get()?.let { LocalControl.status(it) } ?: JSONObject().put("status", "idle"))
        .put("planSize", SharedPlan.size())
        .put("planVersion", SharedPlan.version)
        .put("plan", org.json.JSONArray(SharedPlan.list()))
        .put("buildMarker", BUILD_MARKER)
        .put("contextMode", contextMode)
        .put("autoScpMsgs", autoScpMsgs)
        .put("autoScpChars", autoScpChars)
        .put("lastContext", lastContext)
        .put("lastEngine", lastEngine)
        .put("lastMode", mode)
        .put("tiles", tiles)
        .put("localResidency", localResidency)
        .put("localAutoStarts", localAutoStarts.get())
        .put("lastTiles", lastTiles)
        .put("lastToolsDropped", lastToolsDropped)
        .put("lastModeReason", lastModeReason)
        .put("longSessionMsgs", longSessionMsgs)
        .put("longSessionChars", longSessionChars)
        .put("longSessionTokens", longSessionTokens)
        .put("contextTargetChars", contextTargetChars)
        .put("scpFactsOnly", scpFactsOnly)
        .put("scpBuilds", scpBuilds)
        .put("scpStableChars", scpStableChars)
        .put("scpDeltaChars", scpDeltaChars)
        .put("localCompress", localCompress)
        .put("compressThresholdChars", compressThresholdChars)
        .put("compressions", compressions)
        .put("compressedCharsSaved", compressedCharsSaved)
        .put("compressAlgo", compressAlgo)
        .put("compressAlgoAutoFallback", compressAlgoAutoFallback)
        .put("compressAlgoUsed", compressAlgoUsed)
        .put("compressAlgoCalls", compressAlgoCalls)
        .put("shadowEnabled", shadowEnabled)
        .put("shadowRuns", shadowRuns)
        .put("shadowAgree", shadowAgree)
        .put("routerEnabled", routerEnabled)
        .put("routerCalls", RouterStat.lastCalls)
        .put("routerFailures", RouterStat.lastFailures)
        .put("draining", draining)
        .put("sjfEnabled", sjfEnabled)
        .put("sjfQueue", jobQueue.size)
        .put("inFlight", inFlight.get())
        .put("traceEnabled", traceEnabled)
        .put("tracePath", tracePath)
        .put("traceLines", traceLines)
        .put("cacheIndexEnabled", cacheIndexEnabled)
        .put("cacheIndexHits", cacheIndexHits)
        .put("cacheIndexMisses", cacheIndexMisses)
        .put("cacheIndexEvictions", cacheIndexEvictions)
        .put("llmGuardEnabled", llmGuardEnabled)
        .put("guardBlocked", guardBlocked)
        .put("compressVerifyEnabled", compressVerifyEnabled)
        .put("compressVerifyFailed", compressVerifyFailed)
        .put("routePolicy", routePolicy)
        .put("routePolicyDecisions", routePolicyDecisions)
        .put("memoryEnabled", memoryEnabled)
        .put("memoryItems", memoryItems)
        .also { o -> synchronized(cache) { o.put("cacheSize", cache.size); o.put("lshBands", lsh.size) } }

    /** P1：/v1/models —— 本地可用模型 + 云端是否配置。 */
    fun models(ctx: Context): JSONObject {
        val arr = org.json.JSONArray()
        val dir = java.io.File(ctx.filesDir, "llm")
        dir.listFiles()?.filter { it.name.endsWith(".gguf") }?.forEach {
            arr.put(JSONObject().put("id", it.name).put("object", "model").put("owned_by", "local"))
        }
        if (hasCloud(ctx)) arr.put(JSONObject().put("id", "cloud").put("object", "model").put("owned_by", "cloud"))
        return JSONObject().put("object", "list").put("data", arr)
    }

    /**
     * 路由并代理一次 chat/completions。body 是调用方给的 OpenAI 格式 JSON。
     * 返回上游原始 JSON（透传）；异常返回 {ok:false,error:…}。
     */
    private fun decide(ctx: Context, body: JSONObject): String {
        val force = body.optString("force", "")
        val maxTokens = body.optLong("max_tokens", 256)
        val localReady = LlmEngine.status(ctx).running
        return when {
            force == "local" -> "local"
            force == "cloud" && hasCloud(ctx) && !exhausted -> "cloud"
            !hasCloud(ctx) -> "local"
            exhausted -> "local"
            sessionBudgetExceeded(sessionKey(body)) -> "local"
            savingMode && localReady -> "local"
            localReady && maxTokens <= 256 -> "local"
            hasCloud(ctx) && !cloudReachable && !localReady -> "cloud"   // 云端暂不可达但无本地：仍尝试
            hasCloud(ctx) -> "cloud"
            else -> "local"
        }
    }

    /**
     * P1 流式代理（SSE 透传）：body 带 stream=true 时走这里，逐块转发不缓冲。
     * 返回 false 表示无法流式（调用方回退到普通 route）。
     */
    fun streamRoute(ctx: Context, body: JSONObject, out: java.io.OutputStream): Boolean {
        val t0 = System.currentTimeMillis()
        val decision = decide(ctx, body)
        lastDecision = decision
        val url = if (decision == "cloud") {
            if (!hasCloud(ctx)) return false
            cloudUrl(ctx).trimEnd('/') + "/v1/chat/completions"
        } else {
            val port = LlmEngine.port()
            if (port <= 0) return false
            "http://127.0.0.1:$port/v1/chat/completions"
        }
        return runCatching {
            val conn = URL(url).openConnection() as HttpURLConnection
            conn.requestMethod = "POST"
            conn.doOutput = true
            conn.connectTimeout = 10_000
            conn.readTimeout = 300_000
            conn.setRequestProperty("Content-Type", "application/json")
            conn.setRequestProperty("Accept", "text/event-stream")
            if (decision == "cloud") {
                val key = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY_CLOUD_KEY, "") ?: ""
                if (key.isNotBlank()) conn.setRequestProperty("Authorization", "Bearer $key")
            }
            conn.outputStream.use { it.write(body.toString().toByteArray()) }
            if (conn.responseCode !in 200..299) { conn.disconnect(); return false }
            out.write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n".toByteArray())
            conn.inputStream.use { it.copyTo(out, 8192) }
            out.flush()
            lastMs = System.currentTimeMillis() - t0
            if (decision == "local") localCount++ else cloudCount++
            true
        }.getOrDefault(false)
    }

    fun route(ctx: Context, body: JSONObject): JSONObject {
        ctxRef.set(ctx)
        if (sjfEnabled) {
            val f = java.util.concurrent.CompletableFuture<JSONObject>()
            val job = Job(jobSeq.incrementAndGet(), body.optLong("max_tokens", 256), System.currentTimeMillis(), f, body)
            jobQueue.add(job)
            return try { f.get(300, java.util.concurrent.TimeUnit.SECONDS) }
            catch (t: Throwable) { JSONObject().put("ok", false).put("error", "sjf timeout: ${t.message}") }
        }
        inFlight.incrementAndGet()
        try { return routeImpl(ctx, body) } finally { inFlight.decrementAndGet() }
    }

    fun configureSjf(enabled: Boolean?) { if (enabled != null) sjfEnabled = enabled }

    /**
     * 前缀保留式压缩：system 消息原样保留，最近 K 条原样保留，只压缩中间历史。
     * 保持稳定前缀 → 云端 prefix cache 仍能命中（省钱关键）。
     */
    private fun compressMiddle(body: JSONObject, keepRecent: Int = 3, frugal: Boolean = false): JSONObject {
        val msgs = body.optJSONArray("messages") ?: return body
        val out = JSONObject(body.toString())
        val sysMsgs = org.json.JSONArray(); val others = ArrayList<JSONObject>()
        for (i in 0 until msgs.length()) {
            val m = msgs.getJSONObject(i)
            if (m.optString("role") == "system") sysMsgs.put(m) else others.add(m)
        }
        if (others.size <= keepRecent + 1) return body
        val recent = others.takeLast(keepRecent)
        var middle = others.dropLast(keepRecent)
        if (frugal) {
            val toolIdx = middle.indices.filter { middle[it].optString("role") == "tool" }
            val keepTools = toolIdx.takeLast(2).toSet()
            middle = middle.filterIndexed { idx, m -> m.optString("role") != "tool" || idx in keepTools }
                .map { m ->
                    val c = m.optString("content")
                    if (c.length > 1500) JSONObject(m.toString()).put("content", c.take(1500) + "…[截断]") else m
                }
        }
        val text = middle.joinToString("\n") { it.optString("content") }
        val inner = JSONObject().put("messages", org.json.JSONArray().put(JSONObject().put("role", "user").put("content", text)))
        val summary = runCatching {
            ContextEngine.ruleSummary(inner, 900).optJSONArray("messages")?.optJSONObject(1)?.optString("content")
        }.getOrNull() ?: text.take(900)
        // 配对清洗：收集保留消息里 assistant 的 tool_call id；丢弃孤儿 tool 消息；
        // 若 assistant 的 tool_calls 没有对应 tool 结果，则去掉 tool_calls（避免 API 400）。
        val kept = ArrayList<JSONObject>()
        for (i in 0 until sysMsgs.length()) kept.add(sysMsgs.getJSONObject(i))
        kept.add(JSONObject().put("role", "user").put("content", "[历史摘要]\n" + summary.replaceFirst(Regex("^## 历史要点[^\n]*\n"), "").substringBefore("\n## 当前任务")))
        for (m in recent) kept.add(m)
        val keptCallIds = HashSet<String>()
        for (m in kept) m.optJSONArray("tool_calls")?.let { tc -> for (i in 0 until tc.length()) keptCallIds.add(tc.getJSONObject(i).optString("id")) }
        val toolResultIds = HashSet<String>()
        for (m in kept) if (m.optString("role") == "tool") toolResultIds.add(m.optString("tool_call_id"))
        val clean = ArrayList<JSONObject>()
        for (m in kept) {
            when {
                m.optString("role") == "tool" && m.optString("tool_call_id") !in keptCallIds -> {}
                m.optJSONArray("tool_calls") != null -> {
                    val need = m.optJSONArray("tool_calls")!!.let { tc -> (0 until tc.length()).map { tc.getJSONObject(it).optString("id") } }
                    if (need.all { it in toolResultIds }) clean.add(m)
                    else { val copy = JSONObject(m.toString()); copy.remove("tool_calls"); if (!copy.has("content")) copy.put("content", ""); clean.add(copy) }
                }
                else -> clean.add(m)
            }
        }
        val arr = org.json.JSONArray()
        for (m in clean) arr.put(m)
        out.put("messages", arr)
        return out
    }

    /** 清空网关缓存（测试/调优用）。 */
    fun clearCache() = synchronized(cache) { cache.clear(); cmCounters.fill(0) }

    fun cacheProbe(text: String): JSONObject = synchronized(cache) {
        val ctx0 = ctxRef.get()
        val pol = polaritySig(text)
        val out = JSONObject().put("ok", true)
            .put("top1", 0.0).put("top2", 0.0).put("margin", 0.0)
            .put("polarity", pol).put("wouldHit", false).put("candidateKey", "")
        if (ctx0 != null) {
            val keys = cache.keys.toList()
            val scored = ArrayList<Pair<String, Double>>()
            for (ck in keys) {
                val e = cache[ck] ?: continue
                if (System.currentTimeMillis() - e.at > cacheTtlMs) { cache.remove(ck); continue }
                if (e.text.isBlank()) continue
                scored.add(ck to EmbeddingEngine.cosine(ctx0, text, e.text))
            }
            if (scored.isNotEmpty()) {
                scored.sortByDescending { it.second }
                val (ck, top1) = scored[0]
                val top2 = if (scored.size > 1) scored[1].second else 0.0
                val e = cache[ck]
                val wouldHit = e != null && top1 >= semanticMinSim && top1 - top2 >= semanticMargin &&
                    (!semanticVerify || pol == polaritySig(e.text))
                out.put("top1", top1).put("top2", top2).put("margin", top1 - top2)
                    .put("wouldHit", wouldHit).put("candidateKey", ck)
            }
        }
        out
    }

    /** 确保本地控制状态已从 SharedPreferences 载入（控制端点/启动时调用）。 */
    fun ensureControlLoaded(ctx: Context) {
        if (!lcLoaded) {
            LocalControl.load(ctx); SharedPlan.load(ctx); loadMode(ctx); loadConfig(ctx); lcLoaded = true
        }
    }

    /** 全量配置持久化（重启 App 后保留）。 */
    fun saveConfig(ctx: Context) {
        runCatching {
            ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                .putLong("cfg.budgetTokens", budgetTokens).putFloat("cfg.budgetUsd", budgetUsd.toFloat())
                .putLong("cfg.budgetWallMs", budgetWallMs)
                .putFloat("cfg.priceIn", priceInPerM.toFloat()).putFloat("cfg.priceOut", priceOutPerM.toFloat())
                .putLong("cfg.tokensPerMin", tokensPerMin)
                .putString("cfg.mode", mode)
                .putString("cfg.tiles", org.json.JSONArray(tiles).toString())
                .putString("cfg.localResidency", localResidency)
                .putString("cfg.contextMode", contextMode)
                .putInt("cfg.contextTargetChars", contextTargetChars)
                .putInt("cfg.autoScpMsgs", autoScpMsgs).putInt("cfg.autoScpChars", autoScpChars)
                .putInt("cfg.longSessionMsgs", longSessionMsgs).putInt("cfg.longSessionChars", longSessionChars)
                .putLong("cfg.longSessionTokens", longSessionTokens)
                .putBoolean("cfg.supervisor", supervisorEnabled)
                .putBoolean("cfg.scp", scpEnabled)
                .putBoolean("cfg.localCompress", localCompress)
                .putString("cfg.compressAlgo", compressAlgo)
                .putBoolean("cfg.compressAlgoAutoFallback", compressAlgoAutoFallback)
                .putBoolean("cfg.digest", digestEnabled)
                .putBoolean("cfg.cache", cacheEnabled)
                .putLong("cfg.cacheTtl", cacheTtlMs).putLong("cfg.cacheMax", cacheMax.toLong())
                .putBoolean("cfg.semanticVerify", semanticVerify)
                .putFloat("cfg.semanticMinSim", semanticMinSim.toFloat()).putFloat("cfg.semanticMargin", semanticMargin.toFloat())
                .putBoolean("cfg.traceEnabled", traceEnabled)
                .putBoolean("cfg.cacheIndexEnabled", cacheIndexEnabled)
                .putBoolean("cfg.llmGuardEnabled", llmGuardEnabled)
                .putBoolean("cfg.compressVerifyEnabled", compressVerifyEnabled)
                .putString("cfg.routePolicy", routePolicy)
                .putBoolean("cfg.memoryEnabled", memoryEnabled)
                .apply()
        }
    }

    /**
     * 一次性迁移（Wave4 默认回滚问题）：老版本把旧默认 guard=false / compressVerify=false /
     * cacheIndex=false / routePolicy="off" 写进了 prefs，升级后即便源码默认已改为
     * true/true/true/"sprt"，loadConfig 仍会被旧值覆盖，导致拿不到新默认。
     * 仅当无迁移标记且已存值恰好等于旧默认组合时，把三项布尔置 true、routePolicy 置 "sprt"
     * （trace/memory 保持 false），并同步落盘保证 prefs 与运行时字段一致；否则视为用户自定义，
     * 不做覆盖。无论哪种情况都写 cfg.defaultsMigratedV2=true，仅执行一次。
     */
    private fun migrateWave4Defaults(p: android.content.SharedPreferences) {
        if (p.getBoolean("cfg.defaultsMigratedV2", false)) return
        val upgraded = p.contains("cfg.llmGuardEnabled") || p.contains("cfg.routePolicy")
        val oldDefaults = upgraded &&
            !p.getBoolean("cfg.llmGuardEnabled", true) &&
            !p.getBoolean("cfg.compressVerifyEnabled", true) &&
            !p.getBoolean("cfg.cacheIndexEnabled", true) &&
            (p.getString("cfg.routePolicy", "sprt") ?: "sprt") == "off"
        if (oldDefaults) {
            llmGuardEnabled = true
            compressVerifyEnabled = true
            cacheIndexEnabled = true
            routePolicy = "sprt"
            p.edit()
                .putBoolean("cfg.llmGuardEnabled", true)
                .putBoolean("cfg.compressVerifyEnabled", true)
                .putBoolean("cfg.cacheIndexEnabled", true)
                .putString("cfg.routePolicy", "sprt")
                .apply()
        }
        p.edit().putBoolean("cfg.defaultsMigratedV2", true).apply()
    }

    @Volatile private var lastLoadError: String = ""
    @Volatile private var loadDoneAt: Long = 0

    private fun loadConfig(ctx: Context) {
        runCatching {
            val p = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            loadDoneAt = System.currentTimeMillis()
            migrateWave4Defaults(p)
            p.getString("cfg.localResidency", null)?.let { v ->
                if (v in LOCAL_RESIDENCY_VALUES) localResidency = v
            }
            p.getString("cfg.compressAlgo", null)?.let { v ->
                if (v in COMPRESS_ALGO_VALUES) compressAlgo = v
            }
            compressAlgoAutoFallback = p.getBoolean("cfg.compressAlgoAutoFallback", true)
            traceEnabled = p.getBoolean("cfg.traceEnabled", false)
            cacheIndexEnabled = p.getBoolean("cfg.cacheIndexEnabled", true)
            llmGuardEnabled = p.getBoolean("cfg.llmGuardEnabled", true)
            compressVerifyEnabled = p.getBoolean("cfg.compressVerifyEnabled", true)
            routePolicy = (p.getString("cfg.routePolicy", "sprt") ?: "sprt").let { if (it in setOf("off", "sprt", "bandit")) it else "sprt" }
            memoryEnabled = p.getBoolean("cfg.memoryEnabled", false)
            if (!p.contains("cfg.budgetTokens")) { lastLoadError = "no-cfg-keys"; return }
            budgetTokens = p.getLong("cfg.budgetTokens", budgetTokens)
            budgetUsd = p.getFloat("cfg.budgetUsd", budgetUsd.toFloat()).toDouble()
            budgetWallMs = p.getLong("cfg.budgetWallMs", budgetWallMs)
            priceInPerM = p.getFloat("cfg.priceIn", priceInPerM.toFloat()).toDouble()
            priceOutPerM = p.getFloat("cfg.priceOut", priceOutPerM.toFloat()).toDouble()
            tokensPerMin = p.getLong("cfg.tokensPerMin", tokensPerMin)
            if (!modeExplicit) {
                // cfg.mode 优先；旧版 "mode" 仅作兼容回退
                p.getString("cfg.mode", null)?.let { mode = it }
                    ?: p.getString("mode", null)?.let { mode = it }
            }
            p.getString("cfg.contextMode", null)?.let { contextMode = it }
            contextTargetChars = p.getInt("cfg.contextTargetChars", contextTargetChars)
            autoScpMsgs = p.getInt("cfg.autoScpMsgs", autoScpMsgs); autoScpChars = p.getInt("cfg.autoScpChars", autoScpChars)
            longSessionMsgs = p.getInt("cfg.longSessionMsgs", longSessionMsgs)
            longSessionChars = p.getInt("cfg.longSessionChars", longSessionChars)
            longSessionTokens = p.getLong("cfg.longSessionTokens", longSessionTokens)
            supervisorEnabled = p.getBoolean("cfg.supervisor", supervisorEnabled)
            scpEnabled = p.getBoolean("cfg.scp", scpEnabled)
            localCompress = p.getBoolean("cfg.localCompress", localCompress)
            digestEnabled = p.getBoolean("cfg.digest", digestEnabled)
            cacheEnabled = p.getBoolean("cfg.cache", cacheEnabled)
            cacheTtlMs = p.getLong("cfg.cacheTtl", cacheTtlMs)
            cacheMax = p.getLong("cfg.cacheMax", cacheMax.toLong()).toInt()
            semanticVerify = p.getBoolean("cfg.semanticVerify", semanticVerify)
            semanticMinSim = p.getFloat("cfg.semanticMinSim", semanticMinSim.toFloat()).toDouble().coerceIn(0.5, 1.0)
            semanticMargin = p.getFloat("cfg.semanticMargin", semanticMargin.toFloat()).toDouble().coerceIn(0.0, 0.5)
        }.onFailure { lastLoadError = it.message ?: "load-failed" }
    }

    // ---- 网关看门狗：云端可达性 + 本地健康，自检结果供 /llm/gateway/health ----
    @Volatile private var cloudReachable: Boolean = true
    @Volatile private var lastSelfCheckMs: Long = 0
    @Volatile private var selfCheckFailures: Int = 0
    @Volatile private var watchdogStarted: Boolean = false

    fun startWatchdog(ctx: Context) {
        if (watchdogStarted) return
        watchdogStarted = true
        val app = ctx.applicationContext
        Thread({
            while (true) {
                try { selfCheck(app) } catch (_: Throwable) {}
                Thread.sleep(60_000)
            }
        }, "dshago-gw-watchdog").apply { isDaemon = true; start() }
    }

    private fun selfCheck(ctx: Context) {
        lastSelfCheckMs = System.currentTimeMillis()
        // 云端可达性：GET /v1/models（带 key），5s 超时
        val url = cloudUrl(ctx).trimEnd('/') + "/v1/models"
        val key = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY_CLOUD_KEY, "") ?: ""
        val ok = runCatching {
            val conn = URL(url).openConnection() as java.net.HttpURLConnection
            conn.connectTimeout = 5000; conn.readTimeout = 5000
            if (key.isNotBlank()) conn.setRequestProperty("Authorization", "Bearer $key")
            val code = conn.responseCode; runCatching { conn.disconnect() }
            code in 200..299
        }.getOrDefault(false)
        cloudReachable = ok
        if (!ok) selfCheckFailures++ else selfCheckFailures = 0
    }

    fun health(): JSONObject = JSONObject()
        .put("ok", true)
        .put("cloudReachable", cloudReachable)
        .put("selfCheckFailures", selfCheckFailures)
        .put("lastSelfCheckMs", lastSelfCheckMs)
        .put("loadDoneAt", loadDoneAt)
        .put("lastLoadError", lastLoadError)
        .put("mode", mode)
        .put("tiles", org.json.JSONArray(tiles))
        .put("localModel", LocalControl.modelName)
        .put("planSize", SharedPlan.size())

    /** 工具结果裁剪（agent 会话最大浪费点）：只留最近 2 条完整输出，其余截断。 */
    private fun pruneToolResults(body: JSONObject): JSONObject {
        val msgs = body.optJSONArray("messages") ?: return body
        val out = JSONObject(body.toString())
        val idx = (0 until msgs.length()).filter { msgs.getJSONObject(it).optString("role") == "tool" }
        val keep = idx.takeLast(2).toSet()
        val arr = org.json.JSONArray()
        for (i in 0 until msgs.length()) {
            val m = msgs.getJSONObject(i)
            val c = m.optString("content")
            arr.put(if (i in idx && i !in keep && c.length > 800)
                JSONObject(m.toString()).put("content", c.take(800) + "…[其余工具输出已裁剪]") else m)
        }
        out.put("messages", arr)
        return out
    }

    /** 事实表以 user 消息追加到尾部（不破坏前缀缓存）。 */
    private fun appendFacts(body: JSONObject): JSONObject {
        val msgs = body.optJSONArray("messages") ?: return body
        val text = (0 until msgs.length()).joinToString("\n") { msgs.getJSONObject(it).optString("content") }
        val facts = ContextEngine.factsOf(text)
        if (facts.isEmpty()) return body
        val out = JSONObject(body.toString())
        val arr = org.json.JSONArray(msgs.toString())
        arr.put(JSONObject().put("role", "user").put("content",
            "## 事实表（自动抽取）\n" + facts.entries.take(20).joinToString("\n") { (k, v) -> "- $k = $v" }))
        out.put("messages", arr)
        return out
    }

    /** 计划以 user 消息追加到尾部（不破坏前缀缓存）。 */
    private fun appendPlan(body: JSONObject): JSONObject {
        val plan = SharedPlan.text()
        if (plan.isBlank()) return body
        val msgs = body.optJSONArray("messages") ?: return body
        val out = JSONObject(body.toString())
        val arr = org.json.JSONArray(msgs.toString())
        arr.put(JSONObject().put("role", "user").put("content", "## 共享计划\n" + plan))
        out.put("messages", arr)
        return out
    }

    /** 工具 schema 精简：description 截断 + 递归去掉参数级 description（保留结构/required）。 */
    private fun shrinkTools(body: JSONObject): JSONObject {
        val tools = body.optJSONArray("tools") ?: return body
        val out = JSONObject(body.toString())
        val arr = org.json.JSONArray()
        for (i in 0 until tools.length()) {
            val t = JSONObject(tools.getJSONObject(i).toString())
            val fn = t.optJSONObject("function")
            if (fn != null) {
                val desc = fn.optString("description")
                if (desc.length > 80) fn.put("description", desc.take(80).substringBeforeLast("。") + "…")
                val params = fn.optJSONObject("parameters")
                if (params != null) stripDescriptions(params)
            }
            arr.put(t)
        }
        out.put("tools", arr)
        return out
    }

    private fun stripDescriptions(o: JSONObject) {
        o.remove("description")
        val props = o.optJSONObject("properties")
        if (props != null) for (k in props.keys()) props.optJSONObject(k)?.let { stripDescriptions(it) }
        o.optJSONArray("items")?.let { items -> for (i in 0 until items.length()) items.optJSONObject(i)?.let { stripDescriptions(it) } }
    }

    /** 系统提示压缩：空白归一、去空行、去重行（语义不变）。 */
    private fun shrinkSystem(body: JSONObject): JSONObject {
        val msgs = body.optJSONArray("messages") ?: return body
        val out = JSONObject(body.toString())
        val arr = org.json.JSONArray()
        for (i in 0 until msgs.length()) {
            val m = msgs.getJSONObject(i)
            if (m.optString("role") != "system") { arr.put(m); continue }
            val lines = m.optString("content").split("\n").map { it.trim() }.filter { it.isNotEmpty() }.distinct()
            arr.put(JSONObject(m.toString()).put("content", lines.joinToString("\n")))
        }
        out.put("messages", arr)
        return out
    }

    /** 动作意图检测：出现动作词才保留工具，否则纯问答可剥离 schema。 */
    private fun looksLikeAction(body: JSONObject): Boolean {
        val msgs = body.optJSONArray("messages") ?: return true
        var lastUser = ""
        for (i in msgs.length() - 1 downTo 0) {
            if (msgs.getJSONObject(i).optString("role") == "user") { lastUser = msgs.getJSONObject(i).optString("content"); break }
        }
        if (lastUser.length > 600) return true                      // 长输入保守保留
        val kw = listOf("运行","执行","跑","读","写","改","查","删","建","装","编译","构建","测试","部署","启动","停止","安装","看","找","搜索","下载","上传","调用","命令","脚本","文件","目录","bash","shell","git","npm","python","curl","ls","cd","cat","grep","build","test","run","install")
        return kw.any { lastUser.contains(it, ignoreCase = true) }
    }

    /** 纯问答轮剥离工具 schema（前缀缓存会失效，故仅问答时用；省 ~400 token）。 */
    private fun stripToolsIfQuestion(body: JSONObject): JSONObject {
        if (looksLikeAction(body)) return body
        if (!body.has("tools")) return body
        val out = JSONObject(body.toString()); out.remove("tools"); out.remove("tool_choice")
        lastToolsDropped = true
        return out
    }

    /** 请求是否真的需要本地模型：生效瓦片含 local、模式 local/hybrid、省钱/预算耗尽或显式 force=local。 */
    private fun requestNeedsLocal(body: JSONObject, effective: List<String>): Boolean =
        savingMode || exhausted || mode == "local" || mode == "hybrid" ||
            effective.contains("local") || tiles.contains("local") || body.optString("force") == "local"

    /**
     * 动态驻留：需要本地但未运行时按策略拉起。
     * - off：永不自动启动；
     * - ondemand：只排队后台启动，本次请求继续走现有回退（规则压缩），下次请求可用本地；
     * - always：排队后最多等待 LOCAL_START_WAIT_MS，超时仍走回退。
     */
    private fun maybeAutoStartLocal(ctx: Context, body: JSONObject, effective: List<String>) {
        if (localResidency == "off") return
        if (!requestNeedsLocal(body, effective)) return
        val engine = LlmEngine.status(ctx)
        if (!engine.ready) return   // 本地文件缺失：不拉起也不等待，直接走规则回退
        if (engine.running) return
        if (!LlmEngine.isStarting() && LlmEngine.startAsync(ctx)) {
            localAutoStarts.incrementAndGet()
            Log.i(TAG, "本地驻留（$localResidency）：后台启动本地模型")
        }
        if (localResidency != "always") return
        val deadline = System.currentTimeMillis() + LOCAL_START_WAIT_MS
        while (System.currentTimeMillis() < deadline) {
            if (LlmEngine.status(ctx).running) {
                Log.i(TAG, "本地驻留（always）：本地模型已就绪")
                return
            }
            try {
                Thread.sleep(200)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
                return
            }
        }
        Log.w(TAG, "本地驻留（always）：等待本地启动超时（${LOCAL_START_WAIT_MS}ms），本次走回退")
    }

    /** 瓦片组合流水线：工具裁剪 → 中间压缩 → 事实表 → 计划。 */
    private fun applyTiles(ctx: Context, body: JSONObject): JSONObject {
        val effective = when {
            mode == "custom" && tiles.isNotEmpty() -> tiles
            mode == "auto" -> {
                val (m, reason) = sessionMode(body)
                lastModeReason = reason
                if (m == "long") {
                    // 长会话默认 hybrid（本地压缩，ondemand 自动拉起）；本地不可用则退回 frugal，避免等待。
                    val localReady = LlmEngine.status(ctx).ready
                    if (localResidency == "off" || !localReady) {
                        lastModeReason = "long+frugal(" +
                            (if (localResidency == "off") "local-off" else "local-missing") + ") [$reason]"
                        presetTiles("frugal")
                    } else {
                        lastModeReason = "long+hybrid(local-ready) [$reason]"
                        presetTiles("hybrid")
                    }
                } else presetTiles("lean")
            }
            else -> presetTiles(mode)
        }
        lastTiles = effective.joinToString(",")
        runCatching { persistMode(ctx) }
        var out = body
        lastToolsDropped = false
        if (effective.contains("tools_off")) out = stripToolsIfQuestion(out)
        if (effective.contains("shrink_tools")) out = shrinkTools(out)
        if (effective.contains("shrink_sys")) out = shrinkSystem(out)
        if (effective.contains("tools")) out = pruneToolResults(out)
        maybeAutoStartLocal(ctx, body, effective)
        if (effective.contains("middle")) {
            out = when {
                effective.contains("local") && LlmEngine.status(ctx).running ->
                    ContextEngine.localCompress(ctx, out, contextTargetChars)     // 本地 7B 真压缩
                effective.contains("cloudsum") ->
                    ContextEngine.cloudCompress(ctx, out, contextTargetChars)    // 云端 map-reduce
                else -> compressMiddle(out, 3, effective.contains("tools"))      // 规则压缩
            }
        }
        if (effective.contains("facts")) out = appendFacts(out)
        if (effective.contains("plan")) out = appendPlan(out)
        return out
    }

    private fun routeImpl(ctx: Context, body: JSONObject): JSONObject {
        ensureControlLoaded(ctx)
        startWatchdog(ctx)
        val t0 = System.currentTimeMillis()
        val force = body.optString("force", "")
        val maxTokens = body.optLong("max_tokens", 256)
        val localReady = LlmEngine.status(ctx).running

        if (draining) return JSONObject().put("ok", false).put("error", "draining: gateway stopped accepting")
        cacheKey(body)?.let { k ->
            val until = negativeCache[k]
            if (until != null && System.currentTimeMillis() < until) {
                return JSONObject().put("ok", false).put("error", "negative-cache: recent failure, retry later")
            }
        }
        // P4a：offload=summarize —— 长文档先让云端做 prefill/摘要，本地只处理摘要后的交互
        if (body.optString("offload") == "summarize" && hasCloud(ctx)) {
            val summarized = runCatching { cloudSummarize(ctx, body) }.getOrNull()
            if (summarized != null) {
                val rewritten = JSONObject(body.toString())
                val msgs = org.json.JSONArray()
                val sys = body.optJSONArray("messages")?.let { m ->
                    (0 until m.length()).map { m.getJSONObject(it) }.firstOrNull { it.optString("role") == "system" }
                }
                if (sys != null) msgs.put(sys)
                msgs.put(JSONObject().put("role", "user").put("content", "[文档摘要]\n$summarized"))
                rewritten.put("messages", msgs)
                rewritten.put("cache", false)
                val local = callLocal(rewritten) ?: return JSONObject().put("ok", false).put("error", "offload: local unavailable")
                val r = JSONObject(local).put("_routed", "offload:cloud-prefill+local").put("_summaryChars", summarized.length)
                localCount++
                return r
            }
        }
        val ckey = cacheKey(body)
        val ptext = promptText(body)
        if (ckey != null) {
            val hit = cacheGet(ckey, ptext)
            if (hit != null) {
                cacheHits++
                lastDecision = "cache:${hit.routed}"
                lastMs = System.currentTimeMillis() - t0
                val r = JSONObject(hit.body)
                r.put("_routed", hit.routed).put("_cached", true)
                return r
            }
            cacheMisses++
        }

        if (llmGuardEnabled && localReady) {
            var lastUserText = ""
            val gMsgs = body.optJSONArray("messages")
            if (gMsgs != null) {
                for (i in 0 until gMsgs.length()) {
                    val gm = gMsgs.optJSONObject(i)
                    if (gm != null && gm.optString("role") == "user") lastUserText = gm.optString("content")
                }
            }
            if (lastUserText.isNotBlank()) {
                val ss = runCatching { scanSafety(lastUserText) }.getOrNull()
                if (ss != null && ss.blocked) {
                    guardBlocked++
                    Log.w(TAG, "[guard] 输入被拦截：" + ss.reasons.joinToString(";"))
                    return JSONObject().put("ok", false).put("error", "guard: 输入包含不安全内容")
                        .put("reasons", org.json.JSONArray(ss.reasons))
                }
            }
        }

        var decision = when {
            force == "local" -> "local"
            routerEnabled && hasCloud(ctx) && !exhausted && !sessionBudgetExceeded(sessionKey(body)) &&
                Router.score(Router.features(body)) > 0.5 -> "cloud"
            force == "cloud" && hasCloud(ctx) && !exhausted -> "cloud"
            !hasCloud(ctx) -> "local"
            exhausted -> "local"                       // 全局预算耗尽：只允许本地
            sessionBudgetExceeded(sessionKey(body)) -> "local"   // 会话预算耗尽：只允许本地
            savingMode && localReady -> "local"        // 省钱模式：优先本地
            localReady && maxTokens <= 256 -> "local"
            hasCloud(ctx) && !cloudReachable && !localReady -> "cloud"   // 云端暂不可达但无本地：仍尝试
            hasCloud(ctx) -> "cloud"
            else -> "local"
        }
        var sprLocal: String? = null
        var banditArm: String? = null
        var banditCtx: DoubleArray? = null
        if (routePolicy == "sprt" && hasCloud(ctx) && localReady && !exhausted && decision == "local") {
            runCatching {
                val lr = callLocal(body)
                sprLocal = lr
                val content = lr?.let { JSONObject(it).optJSONArray("choices")?.optJSONObject(0)?.optJSONObject("message")?.optString("content") ?: "" } ?: ""
                val expected = ContextEngine.factsOf(ptext).keys.toList()
                val fc = checkFacts(content, expected)
                val ok = lr != null && fc.ratio >= 0.6
                val d = spr.update(ok)
                routePolicyDecisions++
                decision = if (d == Decision.ACCEPT_LOCAL) "local" else "cloud"
            }.onFailure { t -> Log.w(TAG, "[sprt] 决策异常", t) }
        }
        if (routePolicy == "bandit" && hasCloud(ctx) && localReady) {
            runCatching {
                var b = bandit
                if (b == null) { b = AdaptiveRouter.LinUcb(listOf("lean", "frugal", "hybrid"), 5); bandit = b }
                val f = doubleArrayOf(
                    (body.optJSONArray("messages")?.length() ?: 0).toDouble(),
                    ptext.length.toDouble(),
                    (if (budgetTokens > 0) (usedTokens.toDouble() / budgetTokens).coerceIn(0.0, 1.0) else 0.0),
                    if (ptext.contains("```") || ptext.contains("tool") || ptext.contains("function")) 1.0 else 0.0,
                    1.0,
                )
                val arm = b.select(f)
                banditArm = arm; banditCtx = f
                routePolicyDecisions++
                decision = when (arm) {
                    "lean" -> "local"
                    "frugal" -> if (exhausted) "local" else "cloud"
                    "hybrid" -> "cloud"
                    else -> decision
                }
            }.onFailure { t -> Log.w(TAG, "[bandit] 决策异常", t) }
        }
        lastDecision = decision

        val result = try {
            when (decision) {
                "cloud" -> {
                    lastMode = mode
                    lastModeReason = if (mode == "custom") "tiles" else "preset"
                    val prepared0 = if (exhausted) body else applyTiles(ctx, body)
                    lastEngine = lastTiles.ifBlank { "direct" }
                    lastContext = if (prepared0 === body) "direct" else "composed"
                                if (tokensPerMin > 0 && !bucketAllow(ewmaPromptTokens.toLong().coerceAtLeast(64))) {
                        savingMode = true
                    }
                    val prepared = if (lastTiles.contains("plan")) prepared0 else injectPlan(prepared0)
                    val r = if (supervisorEnabled) runSupervisor(ctx, prepared) else callCloud(ctx, prepared)
                    if (r == null) {
                        // 云端失败回退本地
                        if (localReady) { fallbackCount++; lastDecision = "fallback:local"; callLocal(body) }
                        else null
                    } else r
                }
                else -> sprLocal ?: callLocal(body)
            }
        } catch (t: Throwable) {
            null
        }
        lastMs = System.currentTimeMillis() - t0
        if (decision.startsWith("local")) localCount++ else if (decision.startsWith("cloud")) {
            cloudCount++
            runCatching { accountCloud(JSONObject(result).optJSONObject("usage"), lastMs, sessionKey(body)) }
        }
        if (result == null) return JSONObject().put("ok", false).put("error", "gateway: no backend available")
        if (banditArm != null && banditCtx != null) runCatching {
            val c = JSONObject(result).optJSONArray("choices")?.optJSONObject(0)?.optJSONObject("message")?.optString("content")?.trim() ?: ""
            val deg = c.length < 2 || (c.length >= 8 && c.chunked(c.length / 4).toSet().size == 1)
            val ok = !(decision.startsWith("local") && deg)
            bandit?.update(banditCtx!!, banditArm!!, if (ok) 1.0 else 0.0)
        }
        // 本地守卫：空/极短/复读输出 → 升级云端（质量兜底）
        if (decision.startsWith("local")) {
            val content = JSONObject(result).optJSONArray("choices")?.optJSONObject(0)
                ?.optJSONObject("message")?.optString("content")?.trim() ?: ""
            val degenerate = content.length < 2 || (content.length >= 8 && content.chunked(content.length / 4).toSet().size == 1)
            if (degenerate && hasCloud(ctx) && !exhausted) {
                fallbackCount++
                val up = runCatching { callCloud(ctx, compactForEscalation(body)) }.getOrNull()
                if (up != null) return JSONObject(up).put("_routed", "local:degenerate→cloud")
            }
        }
        if (shadowEnabled && hasCloud(ctx) && decision == "local" && inFlight.get() < 8) {
            Thread({ runShadow(ctx, body, result) }, "dshago-shadow").apply { isDaemon = true }.start()
        }
        val r = JSONObject(result)
        r.put("_routed", decision)
        if (ckey != null && decision.startsWith("cloud")) cachePut(ckey, result, decision, ptext)
        return r
    }

    /** P5a：影子流量 —— 本地结果与云端结果对比，只记指标不影响用户。 */
    private fun runShadow(ctx: Context, body: JSONObject, localResult: String) {
        shadowRuns += 1
        runCatching {
            val cloud = callCloud(ctx, compactForEscalation(body)) ?: return@runCatching
            val localText = JSONObject(localResult).optJSONArray("choices")?.optJSONObject(0)
                ?.optJSONObject("message")?.optString("content") ?: ""
            val cloudText = JSONObject(cloud).optJSONArray("choices")?.optJSONObject(0)
                ?.optJSONObject("message")?.optString("content") ?: ""
            val sim = similarity(localText, cloudText)
            if (sim >= 0.5 || localText.length in (cloudText.length * 8 / 10)..(cloudText.length * 12 / 10)) shadowAgree += 1
        }
    }

    /**
     * 本地压缩器（LLMLingua 路线）：本地 1.5B 先把长上下文压成要点，再送云端。
     * 只在输入长度超过阈值时触发；保留 system 与最近一条消息，压缩中间历史。
     */
    /** 控制动作审计环（最近 40 条）+ 状态快照（回滚用）。 */
    object ControlAudit {
        data class Entry(val ts: Long, val action: String, val ok: Boolean)
        private val ring = java.util.ArrayDeque<Entry>()
        private val snapshots = java.util.ArrayDeque<String>()
        @Volatile private var windowStart = System.currentTimeMillis()
        @Volatile private var windowCount = 0
        private const val RATE_LIMIT_PER_MIN = 60

        fun allow(): Boolean = synchronized(this) {
            val now = System.currentTimeMillis()
            if (now - windowStart > 60_000) { windowStart = now; windowCount = 0 }
            windowCount++
            windowCount <= RATE_LIMIT_PER_MIN
        }
        fun record(action: String, ok: Boolean) = synchronized(this) {
            ring.addLast(Entry(System.currentTimeMillis(), action, ok))
            while (ring.size > 40) ring.removeFirst()
        }
        fun snapshot(state: String) = synchronized(this) {
            snapshots.addLast(state); while (snapshots.size > 5) snapshots.removeFirst()
        }
        fun previous(): String? = synchronized(this) {
            if (snapshots.size >= 2) { snapshots.removeLast(); snapshots.peekLast() } else null
        }
        fun recent(): List<Entry> = synchronized(this) { ring.toList() }
    }

    /** 云端可调用的本地模型控制工具（OpenAI function 定义）。 */
    private fun controlToolSpec(): JSONObject = JSONObject()
        .put("type", "function")
        .put("function", JSONObject()
            .put("name", "local_model_control")
            .put("description", "深度控制本地小模型：查看状态、改提示词、读写记忆、调参数、换模型、启停、调用推理。云端为主脑，本地为执行体。")
            .put("parameters", JSONObject()
                .put("type", "object")
                .put("properties", JSONObject()
                    .put("action", JSONObject().put("type", "string")
                        .put("enum", org.json.JSONArray(listOf("status","set_system","add_memory","set_memory","set_temperature","set_max_tokens","set_model","start_model","stop_model","invoke","set_tools","tool_exec","plan_add","plan_get","plan_clear","rollback","reset"))))
                    .put("text", JSONObject().put("type", "string"))
                    .put("kind", JSONObject().put("type", "string"))
                    .put("prompt", JSONObject().put("type", "string"))
                    .put("name", JSONObject().put("type", "string"))
                    .put("value", JSONObject().put("type", "number"))
                    .put("items", JSONObject().put("type", "array").put("items", JSONObject().put("type", "string")))
                    .put("names", JSONObject().put("type", "array").put("items", JSONObject().put("type", "string")))
                    .put("args", JSONObject().put("type", "object"))
                    .put("expr", JSONObject().put("type", "string")))
                .put("required", org.json.JSONArray(listOf("action")))))

    /**
     * 监督者循环：发云端 → 若返回 local_model_control 工具调用 → 在本地执行 → 把结果作为
     * tool 消息回填 → 再次请求云端，直至云端不再调用（最多 4 轮）。
     */
    private fun runSupervisor(ctx: Context, prepared: JSONObject): String? {
        val work = JSONObject(prepared.toString())
        // 注入控制工具（去重）
        val tools = work.optJSONArray("tools")?.let { org.json.JSONArray(it.toString()) } ?: org.json.JSONArray()
        tools.put(controlToolSpec())
        work.put("tools", tools)
        for (round in 1..4) {
            val resp = callCloud(ctx, work) ?: return null
            val choice = JSONObject(resp).optJSONArray("choices")?.optJSONObject(0) ?: return resp
            val msg = choice.optJSONObject("message") ?: return resp
            val calls = msg.optJSONArray("tool_calls") ?: return resp
            val controlCallsList = (0 until calls.length()).map { calls.getJSONObject(it) }
                .filter { it.optJSONObject("function")?.optString("name") == "local_model_control" }
            if (controlCallsList.isEmpty()) return resp
            val msgs = work.optJSONArray("messages") ?: org.json.JSONArray()
            msgs.put(JSONObject(msg.toString()))
            for (tc in controlCallsList) {
                val id = tc.optString("id")
                val args = runCatching { JSONObject(tc.optJSONObject("function")?.optString("arguments") ?: "{}") }
                    .getOrDefault(JSONObject())
                val result = LocalControl.apply(ctx, args.optString("action"), args)
                msgs.put(JSONObject().put("role", "tool").put("tool_call_id", id).put("content", result.toString()))
            }
            work.put("messages", msgs)
        }
        return null
    }

    /**
     * 上下文引擎（Context Engine）：把「规则摘要 / 本地压缩 / 云端摘要」做成一套可组合流水线。
     * 借鉴：TextRank(PageRank, Mihalcea&Tarau 2004)、BM25(Okapi)、MMR(Carbonell&Goldstein 1998)、
     *      LLMLingua(EMNLP'23 预算化压缩)、LangChain map-reduce 摘要、MinHash-LSH 去重、
     *      指数时间衰减（recency）、背包式预算分配。
     */
    object ContextEngine {
        private val STOP = setOf("的","了","和","是","在","我","你","他","她","它","这","那","有","也","就","都","而","及","与","或","但","如果","因为","所以","一个","我们","他们","可以","需要","进行","通过","以及","这个","那个","什么","怎么","如何")

        // ---- localCompress 调优参数（真机 A/B 见 docs/COMPRESS-TUNING.md）----
        private const val LC_SINGLE_CALL_CHARS = 4000   // ≤ 此长度整段一次调用（覆盖 3.6KB 基线）
        private const val LC_CHUNK_CHARS = 2000         // 超长历史的基础分块（原 3000）
        private const val LC_MIN_TAIL_CHARS = 400       // 尾块过短并入前块，少一次本地调用
        private const val LC_MAX_INPUT_CHARS = 18000    // 与旧实现 6×3000 上限持平；取头尾而非只取头部
        private const val LC_SUMMARY_MAX_CHARS = 240    // 全历史要点总预算（原单块 120..400、最多 6 块）
        private const val LC_MAX_TOKENS_CAP = 224       // 单次输出 token 上限（原 64..512）

        data class Cfg(
            val targetChars: Int = 1200,
            val useLocal: Boolean = true,
            val useCloud: Boolean = false,
            val recencyLambda: Double = 0.25,
            val diversityLambda: Double = 0.35,
        )

        fun sentences(text: String): List<String> = text
            .split(Regex("[。！？!?\n；;]+"))
            .map { it.trim() }
            .filter { it.length in 6..400 }

        private fun tokens(s: String): List<String> =
            Regex("[A-Za-z0-9_./\\-]+").findAll(s).map { it.value.lowercase() }.toList() +
            s.filter { it.code in 0x4E00..0x9FFF }.toString().chunked(2).let { it }

        fun idfCorpus(history: List<String>): Map<String, Double> {
            val df = HashMap<String, Int>()
            val n = history.size.coerceAtLeast(1)
            for (h in history) for (t in tokens(h).toSet()) df[t] = (df[t] ?: 0) + 1
            return df.mapValues { (_, d) -> ln((n + 1.0) / (d + 0.5)) + 0.5 }
        }

        private fun ln(x: Double) = Math.log(x)

        /** BM25 打分（k1=1.5, b=0.75）。 */
        fun bm25(sents: List<String>, query: String, idf: Map<String, Double>): DoubleArray {
            val q = tokens(query).toSet()
            val avg = sents.map { tokens(it).size }.average().coerceAtLeast(1.0)
            return DoubleArray(sents.size) { i ->
                val toks = tokens(sents[i]); val tf = toks.groupingBy { it }.eachCount()
                var score = 0.0
                for (t in q) {
                    val f = tf[t] ?: 0; if (f == 0) continue
                    val denom = f + 1.5 * (1 - 0.75 + 0.75 * toks.size / avg)
                    score += (idf[t] ?: 0.5) * (f * 2.5) / denom
                }
                score
            }
        }

        /** TextRank（句子相似度图上的 PageRank，阻尼 0.85，迭代 20 次）。 */
        fun textRank(sents: List<String>, damping: Double = 0.85, iters: Int = 20): DoubleArray {
            val n = sents.size; if (n == 0) return DoubleArray(0)
            val sets = sents.map { tokens(it).toSet() }
            val sim = Array(n) { i -> DoubleArray(n) { j ->
                if (i == j) 0.0 else {
                    val a = sets[i]; val b = sets[j]
                    val inter = a.count { it in b }.toDouble()
                    if (inter == 0.0) 0.0 else inter / (ln(a.size + 1.0) + ln(b.size + 1.0))
                }
            } }
            val rowSum = sim.map { it.sum().coerceAtLeast(1e-9) }
            val rank = DoubleArray(n) { 1.0 / n }
            repeat(iters) {
                val next = DoubleArray(n) { (1 - damping) / n }
                for (i in 0 until n) for (j in 0 until n) if (sim[i][j] > 0) next[j] += damping * rank[i] * sim[i][j] / rowSum[i]
                for (i in 0 until n) rank[i] = next[i]
            }
            val mx = rank.maxOrNull() ?: 1.0
            return DoubleArray(n) { rank[it] / mx }
        }

        /** 混合打分：BM25 + TextRank + 指数时间衰减 + 角色权重 + 事实密度。 */
        fun mixtureScore(sents: List<String>, query: String, idf: Map<String, Double>, roles: List<String>, lambda: Double): DoubleArray {
            val b = bm25(sents, query, idf)
            val tr = textRank(sents)
            val n = sents.size
            return DoubleArray(n) { i ->
                val recency = Math.exp(-lambda * (n - 1 - i))
                val roleW = when (roles.getOrElse(i) { "user" }) { "user" -> 1.0; "assistant" -> 0.8; else -> 0.6 }
                val factDensity = factsOf(sents[i]).size.coerceAtMost(3) / 3.0
                b[i] + 0.6 * tr[i] + 0.8 * recency * roleW + 0.5 * factDensity
            }
        }

        /** MMR 贪心选择：在相关性与多样性之间折中，直到预算。 */
        fun mmrSelect(sents: List<String>, scores: DoubleArray, budgetChars: Int, diversity: Double): List<Int> {
            val selected = ArrayList<Int>(); var used = 0
            val cand = BooleanArray(sents.size) { true }
            val sets = sents.map { tokens(it).toSet() }
            while (used < budgetChars) {
                var best = -1; var bestVal = Double.NEGATIVE_INFINITY
                for (i in sents.indices) {
                    if (!cand[i] || sents[i].length + used > budgetChars * 1.2) continue
                    var maxSim = 0.0
                    for (j in selected) {
                        val a = sets[i]; val c = sets[j]
                        val inter = a.count { it in c }.toDouble()
                        val sim = if (a.isEmpty() || c.isEmpty()) 0.0 else inter / Math.sqrt(a.size.toDouble() * c.size)
                        if (sim > maxSim) maxSim = sim
                    }
                    val v = scores[i] - diversity * maxSim
                    if (v > bestVal) { bestVal = v; best = i }
                }
                if (best < 0) break
                cand[best] = false; selected.add(best); used += sents[best].length
            }
            return selected
        }

        /** 事实抽取：数字+单位、路径、标识、约束、决策。返回有序 map。 */
        fun factsOf(text: String): LinkedHashMap<String, String> {
            val out = LinkedHashMap<String, String>()
            Regex("(/[A-Za-z0-9_./-]{2,})").findAll(text).forEach { out[it.groupValues[1]] = "路径" }
            Regex("\\b([A-Z0-9]{1,8}-[A-Z0-9]{2,})\\b").findAll(text).forEach { out[it.groupValues[1]] = "标识" }
            Regex("([0-9]+(?:\\.[0-9]+)?)\\s*(GB|MB|美元|USD|秒|ms|tok/s|核|层)").findAll(text).forEach {
                val s = it.value.trim(); if (s.length <= 24) out[s] = "数值"
            }
            Regex("(预算|上限|延迟|内存|超时|阈值|必须|不能|禁止)[^，。；\\n]{0,20}").findAll(text).forEach {
                val t = it.value.trim(); if (t.length in 4..40) out[t] = "约束"
            }
            Regex("(决定|结论|采用|选择|方案)[^，。；\\n]{0,24}").findAll(text).forEach {
                val t = it.value.trim(); if (t.length in 4..44) out[t] = "决策"
            }
            return out
        }

        /** 规则摘要：MMR 选句 + 事实表（无模型依赖）。 */
        fun ruleSummary(body: JSONObject, budgetChars: Int): JSONObject {
            if (totalChars(body) < budgetChars) return body
            val msgs = body.optJSONArray("messages") ?: return body
            val sents = ArrayList<String>(); val roles = ArrayList<String>()
            var lastUser = ""; val sys = StringBuilder()
            val narrative = ArrayList<String>()
            for (i in 0 until msgs.length()) {
                val m = msgs.getJSONObject(i); val role = m.optString("role"); val c = m.optString("content")
                if (role == "system") { sys.append(c).append("\n"); continue }
                if (role == "user") lastUser = c
                narrative.add(c)
                for (sg in sentences(c)) { sents.add(sg); roles.add(role) }
            }
            // ---- 压缩算法分派：submod / qaware（显式配置时启用，否则走 legacy）----
            val algo = compressAlgo
            if (algo != "legacy" && narrative.isNotEmpty()) {
                val summary = runCatching {
                    when (algo) {
                        "submod" -> SubmodularCompressor.compress(narrative, budgetChars)
                        "qaware" -> QueryAwareCompressor.compress(narrative, lastUser, budgetChars)
                        else -> ""
                    }
                }.getOrDefault("")
                if (summary.isNotBlank()) {
                    val vfacts = factsOf(sents.joinToString("\n") + " " + lastUser)
                    val fc = runCatching { checkFacts(summary, vfacts.keys.toList()) }.getOrNull()
                    val verifyOk = !compressVerifyEnabled || fc == null || fc.ratio >= 0.6
                    if (verifyOk) {
                        compressAlgoUsed = algo
                        compressAlgoCalls++
                        Log.i(TAG, "[compress] algo=$algo budgetChars=$budgetChars outChars=${summary.length}")
                        val title = when (algo) {
                            "submod" -> "## 历史要点（Submodular）"
                            "qaware" -> "## 历史要点（Query-Aware）"
                            else -> "## 历史要点（TextRank+MMR）"
                        }
                        val out = JSONObject(body.toString()); val arr = org.json.JSONArray()
                        arr.put(org.json.JSONObject().put("role", "system").put("content",
                            "## 系统\n" + sys.toString().ifBlank { "你是助手。" } +
                            (if (vfacts.isEmpty()) "" else "\n## 事实表\n" + vfacts.entries.take(24).joinToString("\n") { (k, v) -> "- $k = $v" })))
                        arr.put(org.json.JSONObject().put("role", "user").put("content",
                            title + "\n" + summary + "\n## 当前任务\n" + lastUser))
                        out.put("messages", arr)
                        return out
                    }
                    compressVerifyFailed++
                    Log.w(TAG, "[compress] 事实保真校验失败 ratio=${fc?.ratio}，回退 legacy")
                } else {
                    compressAlgoUsed = "legacy"
                    Log.w(TAG, "[compress] algo=$algo 产出为空/异常，" + if (compressAlgoAutoFallback) "回退 legacy" else "跳过压缩")
                    if (!compressAlgoAutoFallback) return body
                }
            }
            val idf = idfCorpus(sents)
            val scores = mixtureScore(sents, lastUser, idf, roles, 0.25)
            val picked = mmrSelect(sents, scores, budgetChars, 0.35).sorted()
            val facts = factsOf(sents.joinToString("\n") + " " + lastUser)
            val out = JSONObject(body.toString()); val arr = org.json.JSONArray()
            arr.put(org.json.JSONObject().put("role", "system").put("content",
                "## 系统\n" + sys.toString().ifBlank { "你是助手。" } +
                (if (facts.isEmpty()) "" else "\n## 事实表\n" + facts.entries.take(24).joinToString("\n") { (k, v) -> "- $k = $v" })))
            arr.put(org.json.JSONObject().put("role", "user").put("content",
                "## 历史要点（TextRank+MMR）\n" + picked.joinToString("。") { sents[it] } + "\n## 当前任务\n" + lastUser))
            out.put("messages", arr)
            return out
        }

        /**
         * LLMLingua 式本地压缩：整段/合并分块 + 全局字数预算（本地模型产出要点）。
         * 安全边界：短输入原样返回；任一模块失败/异常都回退规则压缩 ruleSummary，不抛异常。
         */
        fun localCompress(ctx: Context, body: JSONObject, targetChars: Int): JSONObject =
            runCatching { localCompressImpl(ctx, body, targetChars) }.getOrElse { ruleSummary(body, targetChars) }

        private fun localCompressImpl(ctx: Context, body: JSONObject, targetChars: Int): JSONObject {
            if (!LlmEngine.status(ctx).running) return ruleSummary(body, targetChars)
            if (totalChars(body) < targetChars) return body
            val msgs = body.optJSONArray("messages") ?: return ruleSummary(body, targetChars)
            var lastUser = ""; val sys = StringBuilder(); val narrative = StringBuilder()
            for (i in 0 until msgs.length()) {
                val m = msgs.getJSONObject(i); val role = m.optString("role"); val c = m.optString("content")
                if (role == "system") sys.append(c).append("\n") else { if (role == "user") lastUser = c; narrative.append(c).append("\n") }
            }
            var text = narrative.toString()
            // 最后一条 user 已经原样放进「当前任务」，不再参与压缩，避免重复 prefill 和摘要丢任务细节。
            val lastMsg = if (msgs.length() > 0) msgs.getJSONObject(msgs.length() - 1) else null
            if (lastMsg != null && lastMsg.optString("role") == "user" && lastUser.isNotEmpty() &&
                text.endsWith(lastUser + "\n")) {
                text = text.dropLast(lastUser.length + 1)
            }
            if (text.isBlank()) return ruleSummary(body, targetChars)
            val chunks = planLocalChunks(text)
            if (chunks.isEmpty()) return ruleSummary(body, targetChars)
            // 全历史共用一份预算；块多时每块下限 60 字，避免小块被压成空。
            val summaryBudget = (targetChars / 5).coerceIn(120, LC_SUMMARY_MAX_CHARS)
            val perChunkTarget = maxOf(60, summaryBudget / chunks.size)
            // 中文约 1 字 1 token，按字数给足余量，避免要点被 max_tokens 从中间截断。
            val maxTokens = (perChunkTarget + 16).coerceIn(64, LC_MAX_TOKENS_CAP)
            val summaries = ArrayList<String>(chunks.size)
            for (ch in chunks) {
                val out = callLocalCompletionPublic(ctx, localCompressPrompt(ch, perChunkTarget), maxTokens)
                // 任一块失败即整体回退规则压缩：不把完整长历史原样发给云端。
                if (out.isNullOrBlank()) return ruleSummary(body, targetChars)
                summaries.add(trimLocalSummary(out.trim(), perChunkTarget))
            }
            val summary = summaries.joinToString("\n")
            if (summary.isBlank()) return ruleSummary(body, targetChars)
            val facts = factsOf(text + " " + lastUser)
            val out = JSONObject(body.toString()); val arr = org.json.JSONArray()
            arr.put(org.json.JSONObject().put("role", "system").put("content",
                "## 系统\n" + sys.toString().ifBlank { "你是助手。" } +
                (if (facts.isEmpty()) "" else "\n## 事实表\n" + localFactLines(facts))))
            arr.put(org.json.JSONObject().put("role", "user").put("content",
                "## 历史要点（本地压缩）\n" + summary + "\n## 当前任务\n" + lastUser))
            out.put("messages", arr)
            return out
        }

        /** 3.6KB → 1 次；8KB → 2 次；12KB → 3 次（单次 ≤4KB，避免 8192 context 溢出）。 */
        private fun planLocalChunks(text: String): List<String> {
            if (text.isEmpty()) return emptyList()
            val bounded = if (text.length <= LC_MAX_INPUT_CHARS) text
                else text.take(LC_MAX_INPUT_CHARS / 2) + "\n[中段已省略]\n" + text.takeLast(LC_MAX_INPUT_CHARS / 2)
            if (bounded.length <= LC_SINGLE_CALL_CHARS) return listOf(bounded)
            val chunks = bounded.chunked(LC_CHUNK_CHARS).toMutableList()
            // 过短尾块并入前块：不值得为几百字单独跑一次本地推理。
            if (chunks.size >= 2 && chunks.last().length < LC_MIN_TAIL_CHARS) {
                val tail = chunks.removeAt(chunks.size - 1)
                chunks[chunks.size - 1] = chunks.last() + tail
            }
            // 相邻块在单次调用上限内合并，减少调用次数；不丢任何正文。
            var i = 0
            while (i + 1 < chunks.size) {
                if (chunks[i].length + chunks[i + 1].length <= LC_SINGLE_CALL_CHARS) {
                    chunks[i] = chunks[i] + chunks[i + 1]
                    chunks.removeAt(i + 1)
                } else i++
            }
            return chunks
        }

        /** 压缩提示词：只允许结构化要点，禁止寒暄/解释，明确五类保真信息。 */
        private fun localCompressPrompt(ch: String, maxChars: Int): String =
            "压缩下面历史，只输出中文「- 」要点：保留事实、数字/单位、路径/文件名/标识、已做决策、约束/禁止项；" +
                "禁止寒暄、解释、重复、编造；总长不超过 $maxChars 字。\n---\n" + ch

        /** 按换行/句末截断，保证单块不超过预算，尽量不切断一条要点。 */
        private fun trimLocalSummary(s: String, limit: Int): String {
            if (s.length <= limit) return s
            val cut = intArrayOf(
                s.lastIndexOf('\n', limit),
                s.lastIndexOf('。', limit),
                s.lastIndexOf('；', limit),
                s.lastIndexOf(';', limit)
            ).maxOrNull() ?: -1
            return if (cut >= limit / 2) s.substring(0, cut).trimEnd()
            else s.substring(0, limit).trimEnd()
        }

        /** 事实表优先保留约束/决策，避免路径过多把关键约束挤出 24 条上限。 */
        private fun localFactLines(facts: LinkedHashMap<String, String>): String =
            facts.entries.sortedBy { localFactRank(it.value) }.take(24)
                .joinToString("\n") { (k, v) -> "- $k = $v" }

        private fun localFactRank(kind: String): Int = when (kind) {
            "约束" -> 0
            "决策" -> 1
            "标识" -> 2
            "数值" -> 3
            "路径" -> 4
            else -> 9
        }

        /** 云端摘要（map-reduce，带内容哈希缓存）。 */
        private val cloudSumCache = java.util.concurrent.ConcurrentHashMap<String, String>()
        fun cloudCompress(ctx: Context, body: JSONObject, targetChars: Int): JSONObject {
            if (totalChars(body) < targetChars) return body
            val msgs = body.optJSONArray("messages") ?: return body
            var lastUser = ""; val sys = StringBuilder(); val narrative = StringBuilder()
            for (i in 0 until msgs.length()) {
                val m = msgs.getJSONObject(i); val role = m.optString("role"); val c = m.optString("content")
                if (role == "system") sys.append(c).append("\n") else { if (role == "user") lastUser = c; narrative.append(c).append("\n") }
            }
            val text = narrative.toString()
            val key = Integer.toHexString(text.hashCode()) + "-" + targetChars
            val summary = cloudSumCache[key] ?: run {
                val chunks = text.chunked(6000)
                val partials = StringBuilder()
                for (ch in chunks.take(8)) {
                    val r = post(cloudUrl(ctx).trimEnd('/') + "/v1/chat/completions", JSONObject()
                        .put("model", "deepseek-chat")
                        .put("messages", org.json.JSONArray().put(JSONObject().put("role", "user")
                            .put("content", "把下面内容压成不超过 ${(targetChars / chunks.size.coerceAtLeast(1)).coerceAtLeast(120)} 字的要点，保留数字/路径/约束/决策：\n" + ch)))
                        .put("max_tokens", (targetChars / 3 + 64).coerceAtMost(800)).put("temperature", 0),
                        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY_CLOUD_KEY, "") ?: "", 120_000)
                        ?.let { JSONObject(it).optJSONArray("choices")?.optJSONObject(0)?.optJSONObject("message")?.optString("content") }
                    if (r != null) partials.append(r).append("\n")
                }
                val s = partials.toString().ifBlank { text.take(targetChars) }
                if (cloudSumCache.size < 32) cloudSumCache[key] = s
                s
            }
            val facts = factsOf(text + " " + lastUser)
            val out = JSONObject(body.toString()); val arr = org.json.JSONArray()
            arr.put(org.json.JSONObject().put("role", "system").put("content",
                "## 系统\n" + sys.toString().ifBlank { "你是助手。" } +
                (if (facts.isEmpty()) "" else "\n## 事实表\n" + facts.entries.take(24).joinToString("\n") { (k, v) -> "- $k = $v" })))
            arr.put(org.json.JSONObject().put("role", "user").put("content",
                "## 历史要点（云端 map-reduce）\n" + summary + "\n## 当前任务\n" + lastUser))
            out.put("messages", arr)
            return out
        }

        /** 混合流水线：规则选句保底 → 预算内选本地/云端压缩。 */
        fun totalChars(body: JSONObject): Int {
            val msgs = body.optJSONArray("messages") ?: return 0
            var n = 0
            for (i in 0 until msgs.length()) n += msgs.getJSONObject(i).optString("content").length
            return n
        }

        fun hybrid(ctx: Context, body: JSONObject): JSONObject {
            val target = contextTargetChars
            return when (contextMode) {
                "local" -> localCompress(ctx, body, target)
                "cloud" -> cloudCompress(ctx, body, target)
                "rule" -> ruleSummary(body, target)
                else -> if (LlmEngine.status(ctx).running) localCompress(ctx, body, target) else ruleSummary(body, target)
            }
        }
    }

    /**
     * DSH-SCP v0.1（共享上下文协议）：多轮 messages → 两条（稳定前缀 + 增量包）。
     * 稳定前缀 = system + 工具名 + 事实表（跨轮不变 → 云端 context cache 命中）；
     * 增量包 = 历史要点（本地模型压缩）+ 当前任务。
     * 目标：云 token 降数倍，关键事实放事实表不丢。
     */
    private fun buildScpPacket(ctx: Context, body: JSONObject): JSONObject {
        val msgs = body.optJSONArray("messages") ?: return body
        val sys = StringBuilder()
        val facts = LinkedHashMap<String, String>()
        val narrative = StringBuilder()
        var lastUser = ""
        for (i in 0 until msgs.length()) {
            val m = msgs.getJSONObject(i)
            val role = m.optString("role")
            val content = m.optString("content")
            if (role == "system") { sys.append(content).append("\n"); continue }
            if (role == "user") lastUser = content
            narrative.append(content).append("\n")
            Regex("(/[A-Za-z0-9_./-]{2,})").findAll(content).forEach { facts[it.groupValues[1]] = "路径" }
            Regex("\\b([A-Z0-9]{1,8}-[A-Z0-9]{2,})\\b").findAll(content).forEach { facts[it.groupValues[1]] = "标识" }
            Regex("(预算|上限|延迟|内存|超时)[^，。；\\n]{0,18}").findAll(content).forEach {
                val t = it.value.trim().replace(Regex("^后续第\\d+条[:：]?"), "")
                // 语义去重：新片段与已有事实互相包含则跳过（避免每轮重复约束把事实表撑大）
                if (t.length in 4..40 && facts.keys.none { k -> k.contains(t) || t.contains(k) }) {
                    facts[t] = "约束"
                }
            }
        }
        val tools = body.optJSONArray("tools")
        val toolNames = StringBuilder()
        if (tools != null) for (i in 0 until tools.length()) {
            val fn = tools.getJSONObject(i).optJSONObject("function") ?: continue
            toolNames.append(fn.optString("name")).append(',')
        }
        val historyText = narrative.toString()
        val lines = historyText.lines().map { it.trim() }.filter { it.isNotEmpty() }
        val uniqueRatio = if (lines.isEmpty()) 1.0 else lines.toSet().size.toDouble() / lines.size
        val summary = if (scpFactsOnly) "" else if (uniqueRatio < 0.35) {
            // 重复历史：事实已在事实表，不再让本地模型重复总结（省 token）
            "(历史为重复内容，已归并到事实表)"
        } else if (historyText.length > 1200 && LlmEngine.status(ctx).running) {
            callLocalCompletion(ctx, "把下面历史压缩成不超过 120 字的要点，只保留事实、约束与结论：\n" + historyText.take(12000), 180)
                ?: historyText.take(600)
        } else historyText.take(600)
        val stable = buildString {
            append("## 系统\n").append(sys.toString().ifBlank { "你是助手。" })
            if (toolNames.isNotEmpty()) append("\n## 可用工具\n").append(toolNames.toString().trimEnd(','))
            append("\n## 本地模型状态\n")
            append("model=").append(LocalControl.modelName)
            append(" running=").append(LlmEngine.status(ctx).running)
            append(" temperature=").append(LocalControl.temperature)
            append(" maxTokens=").append(LocalControl.maxTokens)
            append(" memory=").append(LocalControl.memoryCount()).append("条\n")
            if (SharedPlan.text().isNotBlank()) append("\n## 共享计划\n").append(SharedPlan.text()).append("\n")
            if (facts.isNotEmpty()) {
                append("\n## 事实表\n")
                for ((k, v) in facts.entries.sortedBy { it.key }.take(12)) append("- $k = $v\n")
            }
        }
        val delta = if (scpFactsOnly) {
            "## 当前任务\n" + lastUser
        } else {
            "## 历史要点\n" + summary + "\n## 当前任务\n" + lastUser
        }
        val out = JSONObject(body.toString())
        val arr = org.json.JSONArray()
        arr.put(JSONObject().put("role", "system").put("content", stable))
        arr.put(JSONObject().put("role", "user").put("content", delta))
        out.put("messages", arr)
        scpBuilds += 1
        scpStableChars = stable.length.toLong()
        scpDeltaChars = delta.length.toLong()
        return out
    }

    private fun localCompressBody(ctx: Context, body: JSONObject): JSONObject {
        val msgs = body.optJSONArray("messages") ?: return compactForEscalation(body)
        var totalChars = 0
        for (i in 0 until msgs.length()) totalChars += msgs.getJSONObject(i).optString("content").length
        if (totalChars < compressThresholdChars) return compactForEscalation(body)
        if (LlmEngine.status(ctx).running.not()) {
            // 本地模型没跑：退回规则摘要（不为了压缩去占内存）
            return compactForEscalation(body)
        }
        val oldParts = StringBuilder()
        val keep = 2   // 保留最近 2 条
        val end = maxOf(0, msgs.length() - keep)
        for (i in 0 until end) {
            val m = msgs.getJSONObject(i)
            if (m.optString("role") == "system") continue
            oldParts.append(m.optString("content")).append("\n")
        }
        if (oldParts.length < 500) return compactForEscalation(body)
        val instruction = "把下面的对话历史压缩成中文要点摘要，保留关键事实、数字、约束与工具调用结论，" +
            "不超过 400 字；只输出摘要正文：\n" + oldParts.take(20000)
        val summary = callLocalCompletion(ctx, instruction, 400) ?: return compactForEscalation(body)
        // 重组：system 原样 + 本地摘要 + 最近消息
        val out = JSONObject(body.toString())
        val arr = org.json.JSONArray()
        for (i in 0 until msgs.length()) if (msgs.getJSONObject(i).optString("role") == "system") arr.put(msgs.getJSONObject(i))
        arr.put(JSONObject().put("role", "user").put("content", "[历史要点（本地压缩）]\n$summary"))
        for (i in end until msgs.length()) arr.put(msgs.getJSONObject(i))
        out.put("messages", arr)
        compressions += 1
        compressedCharsSaved += (oldParts.length - summary.length).coerceAtLeast(0)
        return out
    }

    /** 供 LocalControl 调用本地模型（公开包装）。 */
    fun callLocalCompletionPublic(ctx: Context, prompt: String, maxTokens: Int): String? =
        callLocalCompletion(ctx, prompt, maxTokens)

    /** 调本地模型做一次补全（压缩用）；失败返回 null。 */
    /**
     * 长/短会话判定（重新制订）：
     *   短会话 = 消息 ≤ longSessionMsgs 且 字符 ≤ longSessionChars 且 会话累计 token < longSessionTokens
     *   长会话 = 任一超限
     * 返回 Pair(mode, reason)。
     */
    private fun sessionMode(body: JSONObject): Pair<String, String> {
        val msgs = body.optJSONArray("messages") ?: return "short" to "no-messages"
        var chars = 0
        for (i in 0 until msgs.length()) chars += msgs.getJSONObject(i).optString("content").length
        val sessTok = sessionTokens[sessionKey(body)] ?: 0L
        // 只用「当前请求规模」判定；会话累计 token 只作信息展示（避免历史累积把小请求误判为长会话）
        return when {
            msgs.length() > longSessionMsgs -> "long" to "msgs=${msgs.length()}>$longSessionMsgs"
            chars > longSessionChars -> "long" to "chars=$chars>$longSessionChars"
            else -> "short" to "msgs=${msgs.length()},chars=$chars,tok=$sessTok"
        }
    }

    /** 把共享计划注入云端请求（作为最前面的 system 消息）。 */
    private fun injectPlan(body: JSONObject): JSONObject {
        if (!body.has("model") || body.optString("model").isBlank()) body.put("model", "deepseek-chat")
        val plan = SharedPlan.text()
        if (plan.isBlank()) return body
        val out = JSONObject(body.toString())
        val msgs = out.optJSONArray("messages") ?: return body
        val arr = org.json.JSONArray()
        arr.put(JSONObject().put("role", "system").put("content", "## 共享计划（云端与本地共用）\n" + plan))
        for (i in 0 until msgs.length()) arr.put(msgs.getJSONObject(i))
        out.put("messages", arr)
        return out
    }

    private fun callLocalCompletion(ctx: Context, prompt: String, maxTokens: Int): String? {
        val p = LlmEngine.port()
        if (p <= 0) return null
        return runCatching {
            val modelName = runCatching { LlmEngine.metrics(ctx).optString("model", LocalControl.modelName) }.getOrDefault(LocalControl.modelName).lowercase()
            val useChat = true   // 统一走 chat/completions（enable_thinking=false 对支持该模板的模型生效）
            val url = if (useChat) "http://127.0.0.1:$p/v1/chat/completions" else "http://127.0.0.1:$p/completion"
            val req = if (useChat) {
                JSONObject()
                    .put("messages", org.json.JSONArray().put(JSONObject().put("role", "user").put("content", prompt)))
                    .put("max_tokens", maxTokens).put("temperature", 0.0)
                    .put("chat_template_kwargs", JSONObject().put("enable_thinking", false))
            } else {
                JSONObject()
                    .put("prompt", "<|im_start|>user\n$prompt<|im_end|>\n<|im_start|>assistant\n")
                    .put("n_predict", maxTokens).put("temperature", 0.0)
            }
            val conn = URL(url).openConnection() as java.net.HttpURLConnection
            conn.requestMethod = "POST"; conn.doOutput = true
            conn.connectTimeout = 3000; conn.readTimeout = 180_000
            conn.setRequestProperty("Content-Type", "application/json")
            conn.outputStream.use { it.write(req.toString().toByteArray()) }
            val body = conn.inputStream.bufferedReader().use { it.readText() }
            runCatching { conn.disconnect() }
            val o = JSONObject(body)
            if (useChat) o.optJSONArray("choices")?.optJSONObject(0)?.optJSONObject("message")?.optString("content")?.trim()?.ifBlank { null }
            else o.optString("content").trim().ifBlank { null }
        }.getOrNull()
    }

    /** P4a：让云端把长文档压成摘要（这是 prefill 密集型部分）。 */
    private fun cloudSummarize(ctx: Context, body: JSONObject): String? {
        val msgs = body.optJSONArray("messages") ?: return null
        val doc = StringBuilder()
        for (i in 0 until msgs.length()) doc.append(msgs.getJSONObject(i).optString("content")).append("\n")
        val req = JSONObject()
            .put("messages", org.json.JSONArray().put(JSONObject()
                .put("role", "user")
                .put("content", "请把下面的长文档压缩成不超过 300 字的要点摘要，保留关键事实：\n" + doc.take(24000))))
            .put("max_tokens", 400).put("temperature", 0)
        return post(cloudUrl(ctx).trimEnd('/') + "/v1/chat/completions", req,
            ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY_CLOUD_KEY, ""), 120_000)
            ?.let { JSONObject(it).optJSONArray("choices")?.optJSONObject(0)?.optJSONObject("message")?.optString("content") }
    }

    private fun callLocal(body: JSONObject): String? {
        val port = LlmEngine.port()
        if (port <= 0) return null
        return post("http://127.0.0.1:$port/v1/chat/completions", body, null, 180_000)
    }

    @Volatile private var lastCloudCode: Int = 0
    @Volatile private var lastCloudError: String = ""

    private fun callCloud(ctx: Context, body: JSONObject): String? {
        val url = cloudUrl(ctx).trimEnd('/') + "/v1/chat/completions"
        val key = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY_CLOUD_KEY, "") ?: ""
        return post(url, body, key, 120_000)
    }

    private fun post(url: String, body: JSONObject, key: String?, timeoutMs: Int): String? {
        return runCatching {
            val conn = URL(url).openConnection() as HttpURLConnection
            conn.requestMethod = "POST"
            conn.doOutput = true
            conn.connectTimeout = 10_000
            conn.readTimeout = timeoutMs
            conn.setRequestProperty("Content-Type", "application/json")
            if (!key.isNullOrBlank()) conn.setRequestProperty("Authorization", "Bearer $key")
            conn.outputStream.use { it.write(body.toString().toByteArray()) }
            val code = conn.responseCode
            val text = (if (code in 200..299) conn.inputStream else conn.errorStream)
                ?.bufferedReader()?.use { it.readText() } ?: ""
            runCatching { conn.disconnect() }
            lastCloudCode = code
            if (code !in 200..299) { lastCloudError = text.take(240); null } else text
        }.getOrNull()
    }

    /** 记录路由决策（供后续影子流量与学习器打标）。 */
    fun logDecision(promptBytes: Int) {
        Log.i(TAG, "route=$lastDecision local=$localCount cloud=$cloudCount fallback=$fallbackCount ms=$lastMs promptBytes=$promptBytes")
    }
}
