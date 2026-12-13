package com.dshago

import android.content.Context
import android.util.Log
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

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
    @Volatile private var exhausted: Boolean = false      // 预算耗尽 → 只允许本地

    fun configureBudget(tokens: Long?, usd: Double?, inPerM: Double?, outPerM: Double?, reset: Boolean) {
        if (reset) { usedTokens = 0; usedUsd = 0.0; exhausted = false; savingMode = false }
        if (tokens != null && tokens >= 0) budgetTokens = tokens
        if (usd != null && usd >= 0) budgetUsd = usd
        if (inPerM != null && inPerM >= 0) priceInPerM = inPerM
        if (outPerM != null && outPerM >= 0) priceOutPerM = outPerM
        refreshBudgetFlags()
    }

    private fun refreshBudgetFlags() {
        val tokenPct = if (budgetTokens > 0) usedTokens.toDouble() / budgetTokens else 0.0
        val usdPct = if (budgetUsd > 0) usedUsd / budgetUsd else 0.0
        val pct = maxOf(tokenPct, usdPct)
        exhausted = pct >= 1.0
        savingMode = !exhausted && pct >= 0.9
    }

    private fun accountCloud(usage: JSONObject?) {
        if (usage == null) return
        val pt = usage.optLong("prompt_tokens", 0)
        val ct = usage.optLong("completion_tokens", 0)
        usedTokens += pt + ct
        usedUsd += pt / 1_000_000.0 * priceInPerM + ct / 1_000_000.0 * priceOutPerM
        refreshBudgetFlags()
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
        .put("savingMode", savingMode)
        .put("exhausted", exhausted)

    /**
     * 路由并代理一次 chat/completions。body 是调用方给的 OpenAI 格式 JSON。
     * 返回上游原始 JSON（透传）；异常返回 {ok:false,error:…}。
     */
    fun route(ctx: Context, body: JSONObject): JSONObject {
        val t0 = System.currentTimeMillis()
        val force = body.optString("force", "")
        val maxTokens = body.optLong("max_tokens", 256)
        val localReady = LlmEngine.status(ctx).running

        val decision = when {
            force == "local" -> "local"
            force == "cloud" && hasCloud(ctx) && !exhausted -> "cloud"
            !hasCloud(ctx) -> "local"
            exhausted -> "local"                       // 预算耗尽：只允许本地
            savingMode && localReady -> "local"        // 省钱模式：优先本地
            localReady && maxTokens <= 256 -> "local"
            hasCloud(ctx) -> "cloud"
            else -> "local"
        }
        lastDecision = decision

        val result = try {
            when (decision) {
                "cloud" -> {
                    val r = callCloud(ctx, body)
                    if (r == null) {
                        // 云端失败回退本地
                        if (localReady) { fallbackCount++; lastDecision = "fallback:local"; callLocal(body) }
                        else null
                    } else r
                }
                else -> callLocal(body)
            }
        } catch (t: Throwable) {
            null
        }
        lastMs = System.currentTimeMillis() - t0
        if (decision.startsWith("local")) localCount++ else if (decision.startsWith("cloud")) {
            cloudCount++
            runCatching { accountCloud(JSONObject(result).optJSONObject("usage")) }
        }
        if (result == null) return JSONObject().put("ok", false).put("error", "gateway: no backend available")
        val r = JSONObject(result)
        r.put("_routed", decision)
        return r
    }

    private fun callLocal(body: JSONObject): String? {
        val port = LlmEngine.port()
        if (port <= 0) return null
        return post("http://127.0.0.1:$port/v1/chat/completions", body, null, 180_000)
    }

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
            if (code !in 200..299) null else text
        }.getOrNull()
    }

    /** 记录路由决策（供后续影子流量与学习器打标）。 */
    fun logDecision(promptBytes: Int) {
        Log.i(TAG, "route=$lastDecision local=$localCount cloud=$cloudCount fallback=$fallbackCount ms=$lastMs promptBytes=$promptBytes")
    }
}
