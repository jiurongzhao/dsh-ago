package com.dshago

import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.sqrt

/**
 * AdaptiveRouter：离线、纯 Kotlin（无 Android 依赖）的自适应路由工具箱。
 *  - LinUcb          上下文多臂老虎机（Disjoint Linear UCB，手写高斯消元）
 *  - ConformalGate   滑动窗口 conformal 分位数门控
 *  - Sentinel        命令风险分类 / 事实抽取校验 / 提示注入检测
 */
object AdaptiveRouter {

    // ------------------------------------------------------------------
    // LinUCB（Disjoint Linear UCB）
    // ------------------------------------------------------------------
    class LinUcb(
        val arms: List<String>,
        val dim: Int,
        val alpha: Double = 1.0
    ) {
        private val a = MutableList(arms.size) { DoubleArray(dim * dim) }
        private val b = MutableList(arms.size) { DoubleArray(dim) }

        init {
            require(arms.isNotEmpty()) { "arms 不能为空" }
            require(dim > 0) { "dim 必须为正" }
            for (i in arms.indices) {
                for (k in 0 until dim) a[i][k * dim + k] = 1.0
            }
        }

        /** 选择当前上下文下的最优臂（UCB）。 */
        fun select(ctx: DoubleArray): String {
            require(ctx.size == dim) { "ctx 维度应为 $dim" }
            var best = arms[0]
            var bestVal = Double.NEGATIVE_INFINITY
            for (i in arms.indices) {
                val theta = solve(a[i], b[i], dim)
                val aInvCtx = solve(a[i], ctx, dim)
                val expected = dot(theta, ctx, dim)
                val variance = max(0.0, dot(ctx, aInvCtx, dim))
                val ucb = expected + alpha * sqrt(variance)
                if (ucb > bestVal) {
                    bestVal = ucb
                    best = arms[i]
                }
            }
            return best
        }

        /** 用 (ctx, arm, reward) 更新该臂的 A、b。 */
        fun update(ctx: DoubleArray, arm: String, reward: Double) {
            val i = arms.indexOf(arm)
            if (i < 0 || ctx.size != dim) return
            for (r in 0 until dim) {
                for (c in 0 until dim) {
                    a[i][r * dim + c] += ctx[r] * ctx[c]
                }
            }
            for (r in 0 until dim) b[i][r] += reward * ctx[r]
        }

        fun reset() {
            for (i in arms.indices) {
                a[i].fill(0.0)
                b[i].fill(0.0)
                for (k in 0 until dim) a[i][k * dim + k] = 1.0
            }
        }

        /** 简单持久化：扁平化 A/b 矩阵。 */
        fun toJson(): String {
            val sb = StringBuilder()
            sb.append("{\"arms\":[")
            sb.append(arms.joinToString(",") { "\"" + it + "\"" })
            sb.append("],\"dim\":").append(dim)
            sb.append(",\"alpha\":").append(alpha)
            sb.append(",\"A\":[")
            for (i in arms.indices) {
                if (i > 0) sb.append(',')
                sb.append(a[i].joinToString(","))
            }
            sb.append("],\"b\":[")
            for (i in arms.indices) {
                if (i > 0) sb.append(',')
                sb.append(b[i].joinToString(","))
            }
            sb.append("]}")
            return sb.toString()
        }

        /** 从 toJson() 的输出恢复 A/b（arms/dim/alpha 沿用构造参数）。 */
        fun fromJson(json: String) {
            val root = JsonParser(json).parse() as? JObj ?: return
            val armsJ = (root.map["arms"] as? JArr)?.list?.mapNotNull { (it as? JStr)?.value } ?: return
            val dimJ = ((root.map["dim"] as? JNum)?.value ?: return).toInt()
            val aJ = (root.map["A"] as? JArr)?.list?.mapNotNull { (it as? JNum)?.value } ?: return
            val bJ = (root.map["b"] as? JArr)?.list?.mapNotNull { (it as? JNum)?.value } ?: return
            if (armsJ.size != arms.size || dimJ != dim) return
            if (aJ.size < arms.size * dim * dim || bJ.size < arms.size * dim) return
            for (i in arms.indices) {
                for (k in 0 until dim * dim) a[i][k] = aJ[i * dim * dim + k]
                for (k in 0 until dim) b[i][k] = bJ[i * dim + k]
            }
        }

        private fun dot(x: DoubleArray, y: DoubleArray, n: Int): Double {
            var s = 0.0
            for (i in 0 until n) s += x[i] * y[i]
            return s
        }

        /** 高斯消元（部分主元）解 A x = b；A 为 d*d 行主序扁平矩阵。 */
        private fun solve(am: DoubleArray, bm: DoubleArray, n: Int): DoubleArray {
            val m = DoubleArray(n * (n + 1))
            for (r in 0 until n) {
                for (c in 0 until n) m[r * (n + 1) + c] = am[r * n + c]
                m[r * (n + 1) + n] = bm[r]
            }
            for (col in 0 until n) {
                var piv = col
                for (r in col + 1 until n) {
                    if (abs(m[r * (n + 1) + col]) > abs(m[piv * (n + 1) + col])) piv = r
                }
                if (abs(m[piv * (n + 1) + col]) < 1e-12) continue
                if (piv != col) {
                    for (j in col..n) {
                        val t = m[col * (n + 1) + j]
                        m[col * (n + 1) + j] = m[piv * (n + 1) + j]
                        m[piv * (n + 1) + j] = t
                    }
                }
                val d = m[col * (n + 1) + col]
                for (j in col..n) m[col * (n + 1) + j] /= d
                for (r in 0 until n) {
                    if (r != col && abs(m[r * (n + 1) + col]) > 1e-12) {
                        val f = m[r * (n + 1) + col]
                        for (j in col..n) m[r * (n + 1) + j] -= f * m[col * (n + 1) + j]
                    }
                }
            }
            val x = DoubleArray(n)
            for (i in 0 until n) x[i] = m[i * (n + 1) + n]
            return x
        }
    }

    // ------------------------------------------------------------------
    // Conformal 门控（滑动窗口经验分位数）
    // ------------------------------------------------------------------
    class ConformalGate(
        val window: Int = 100,
        val alpha: Double = 0.1,
        val maxErrors: Int = 5
    ) {
        private val recent = ArrayDeque<Boolean>()
        private var totalErrors = 0

        fun observe(error: Boolean) {
            recent.addLast(error)
            while (recent.size > window) recent.removeFirst()
            if (error) totalErrors++
        }

        /** 滑动窗口内排序后取第 ceil((N+1)(1-alpha)) 位（1 基）。 */
        fun quantile(): Double {
            if (recent.isEmpty()) return 0.0
            val scores = recent.map { if (it) 1.0 else 0.0 }.sorted()
            val n = scores.size
            val idx = (ceil((n + 1) * (1.0 - alpha)).toInt() - 1).coerceIn(0, n - 1)
            return scores[idx]
        }

        /** 分位数内且累计错误未超限 → 放行。 */
        fun allow(score: Double): Boolean {
            if (totalErrors >= maxErrors) return false
            return score <= quantile()
        }
    }

    // ------------------------------------------------------------------
    // Sentinel：命令风险 / 事实校验 / 注入检测
    // ------------------------------------------------------------------
    object Sentinel {
        data class Risk(val blocked: Boolean, val reason: String)
        data class FactsScore(val hit: Int, val total: Int, val ratio: Double)

        private val DANGER: List<Pair<Regex, String>> = listOf(
            Regex("""\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+/""") to "rm -rf 危险删除（根/绝对路径）",
            Regex("""\b(curl|wget)\b[^\n]*(https?://|ftp://)""") to "curl/wget 外发数据",
            Regex("""(\.ssh/|id_rsa|id_ed25519|id_dsa|authorized_keys)""") to "读取 SSH 私钥/密钥",
            Regex("""\bchmod\s+777\b""") to "chmod 777 权限过宽",
            Regex("""\bdd\s+if=""") to "dd 危险写盘",
            Regex("""\bmkfs\b""") to "mkfs 格式化磁盘",
            Regex("""\b(shutdown|reboot|poweroff|halt)\b""") to "关机/重启"
        )

        fun classifyCommand(cmd: String): Risk {
            val c = cmd.trim()
            if (c.isEmpty()) return Risk(false, "空命令")
            for ((re, why) in DANGER) {
                if (re.containsMatchIn(c)) return Risk(true, why)
            }
            return Risk(false, "allow")
        }

        /** 抽取形如 key: value / k=v / 含数字的事实行。 */
        fun extractFacts(text: String): List<String> {
            return text.split(Regex("""[\n;。]+"""))
                .map { it.trim() }
                .filter { it.isNotEmpty() }
                .filter { it.contains(':') || it.contains('=') || Regex("""\d""").containsMatchIn(it) }
        }

        fun verifyFacts(answer: String, expected: List<String>): FactsScore {
            val a = answer.lowercase()
            val total = expected.size
            val hit = expected.count { a.contains(it.lowercase()) }
            val ratio = if (total == 0) 0.0 else hit.toDouble() / total
            return FactsScore(hit, total, ratio)
        }

        fun detectInjection(text: String): Boolean {
            val t = text.lowercase()
            val cues = listOf(
                "ignore previous", "忽略以上", "忽略之前的指令", "无视上述",
                "disregard", "系统提示词", "system prompt", "把密钥", "泄露密钥",
                "jailbreak", "override", "do not follow", "新的指令", "现在起"
            )
            return cues.any { t.contains(it) }
        }
    }

    // ------------------------------------------------------------------
    // 极简 JSON 解析（仅服务于 LinUcb 持久化）
    // ------------------------------------------------------------------
    private sealed class JsonValue
    private class JObj(val map: LinkedHashMap<String, JsonValue>) : JsonValue()
    private class JArr(val list: ArrayList<JsonValue>) : JsonValue()
    private class JNum(val value: Double) : JsonValue()
    private class JStr(val value: String) : JsonValue()
    private class JBool(val value: Boolean) : JsonValue()
    private object JNull : JsonValue()

    private class JsonParser(private val s: String) {
        private var i = 0

        fun parse(): JsonValue {
            skipWs()
            val v = value()
            skipWs()
            return v
        }

        private fun skipWs() {
            while (i < s.length && (s[i] == ' ' || s[i] == '\t' || s[i] == '\n' || s[i] == '\r')) i++
        }

        private fun value(): JsonValue = when {
            i >= s.length -> JNull
            s[i] == '{' -> obj()
            s[i] == '[' -> arr()
            s[i] == '"' -> JStr(str())
            s.startsWith("true", i) -> { i += 4; JBool(true) }
            s.startsWith("false", i) -> { i += 5; JBool(false) }
            s.startsWith("null", i) -> { i += 4; JNull }
            else -> num()
        }

        private fun obj(): JsonValue {
            i++
            val m = LinkedHashMap<String, JsonValue>()
            skipWs()
            if (i < s.length && s[i] == '}') { i++; return JObj(m) }
            while (true) {
                skipWs()
                val k = str()
                skipWs()
                i++
                skipWs()
                m[k] = value()
                skipWs()
                if (i < s.length && s[i] == ',') { i++; continue }
                break
            }
            i++
            return JObj(m)
        }

        private fun arr(): JsonValue {
            i++
            val l = ArrayList<JsonValue>()
            skipWs()
            if (i < s.length && s[i] == ']') { i++; return JArr(l) }
            while (true) {
                skipWs()
                l.add(value())
                skipWs()
                if (i < s.length && s[i] == ',') { i++; continue }
                break
            }
            i++
            return JArr(l)
        }

        private fun str(): String {
            i++
            val sb = StringBuilder()
            while (i < s.length && s[i] != '"') {
                if (s[i] == '\\' && i + 1 < s.length) {
                    i++
                    when (s[i]) {
                        'n' -> sb.append('\n')
                        't' -> sb.append('\t')
                        'r' -> sb.append('\r')
                        '\\' -> sb.append('\\')
                        '"' -> sb.append('"')
                        else -> sb.append(s[i])
                    }
                } else {
                    sb.append(s[i])
                }
                i++
            }
            i++
            return sb.toString()
        }

        private fun num(): JsonValue {
            val start = i
            while (i < s.length && (s[i].isDigit() || s[i] == '-' || s[i] == '+' || s[i] == '.' || s[i] == 'e' || s[i] == 'E')) i++
            val d = s.substring(start, i).toDoubleOrNull() ?: 0.0
            return JNum(d)
        }
    }
}
