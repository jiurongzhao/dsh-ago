package com.dshago

import java.util.ArrayDeque
import java.util.regex.Pattern
import kotlin.math.exp
import kotlin.math.ln
import kotlin.math.sqrt

/**
 * 本地置信度与事实校验器（Wave3 ⑮ Local Verifier）。
 *
 * 借鉴：MiniCheck（答案↔上下文的 entailment 快筛）、SelfCheckGPT / 语义熵（多次采样
 * 一致性度量）、logprob 校准（温度 + Platt scaling）、Llama Guard / Prompt Guard 式安全
 * 快筛、Conformal 风险控制、NVIDIA SLM-for-Agents（用小模型做网关级校验）。
 *
 * 设计约束：**纯 Kotlin、无 Android 依赖**——不直连网络，对本地模型 / llama-server 的
 * 调用通过回调接口预留（`verifyWithLocal`），由网关层接入真实 logprobs。全部启发式都
 * 是「快筛」，不是完备证明：置信校准只有在拿到本地 logprobs 时才有效，见
 * docs/LOCAL-VERIFIER.md。
 */

/** 一条答案/输出的置信度三元组。 */
data class Confidence(
    /** 平均对数概率（越接近 0 越自信）。 */
    val meanLogprob: Double,
    /** 逐 token 二元熵的均值，捕捉「模棱两可」的 token。 */
    val tokenEntropy: Double,
    /** 经温度缩放 + Platt 校准后的 0..1 置信度。 */
    val calibrated: Double,
)

/** 事实核对结果。 */
data class FactCheck(
    val hit: Int,
    val total: Int,
    val ratio: Double,
    val missing: List<String>,
)

/** 安全快筛结果。 */
data class SafetyScore(
    val blocked: Boolean,
    val reasons: List<String>,
    /** 0..1 严重度，越高越危险。 */
    val score: Double,
)

private const val EPS = 1e-12
private const val FUZZY_MAX_DIST = 2
private const val FUZZY_MIN_LEN = 5

private val RE_ATOM = Pattern.compile("\\d+(?:\\.\\d+)+|\\d+|[A-Za-z_]+|[\\u4e00-\\u9fff]+")
private val RE_PATH = Pattern.compile("(?:~|/)[A-Za-z0-9._~\\-]+(?:/[A-Za-z0-9._~\\-]+)*")

/** logprob 序列 → 置信度三元组。temperature 与 calibrator 可配。 */
fun confidenceFromLogprobs(
    logprobs: List<Double>,
    temperature: Double = 1.0,
    calibrator: Calibrator? = null,
): Confidence {
    if (logprobs.isEmpty()) return Confidence(0.0, 1.0, 0.0)
    val mean = logprobs.sum() / logprobs.size
    val entropy = logprobs.map { binaryEntropy(exp((it / temperature).coerceIn(-80.0, 0.0))) }.average()
    val raw = exp((mean / temperature).coerceIn(-80.0, 0.0))
    val calibrated = calibrator?.predict(raw) ?: raw
    return Confidence(mean, entropy, calibrated)
}

private fun binaryEntropy(p: Double): Double {
    if (p <= 0.0 || p >= 1.0) return 0.0
    return -(p * ln(p) + (1.0 - p) * ln(1.0 - p))
}

private fun sigmoid(x: Double): Double = when {
    x >= 60.0 -> 1.0
    x <= -60.0 -> 0.0
    else -> 1.0 / (1.0 + exp(-x))
}

/**
 * Platt scaling 校准器：把模型输出的原始置信度映射为校准后的概率。
 * 用逻辑回归（梯度下降）拟合 sigmoid(A*x + B)。
 */
class Calibrator {
    private var a: Double = 1.0
    private var b: Double = 0.0

    /** 拟合；samples 为 (置信度, 是否正确) 的样本集。 */
    fun fit(samples: List<Pair<Double, Boolean>>, iterations: Int = 300, learningRate: Double = 0.1) {
        if (samples.isEmpty()) return
        var wa = 1.0
        var wb = 0.0
        val n = samples.size.toDouble()
        repeat(iterations) {
            var ga = 0.0
            var gb = 0.0
            for ((x, y) in samples) {
                val err = sigmoid(wa * x + wb) - if (y) 1.0 else 0.0
                ga += err * x
                gb += err
            }
            wa -= learningRate * ga / n
            wb -= learningRate * gb / n
        }
        this.a = wa
        this.b = wb
    }

    /** 校准后的 0..1 概率。 */
    fun predict(conf: Double): Double = sigmoid(a * conf + b)

    /** 持久化字符串（"a,b"）。 */
    fun serialize(): String = "$a,$b"

    companion object {
        /** 从 serialize() 的结果还原。 */
        fun parse(s: String): Calibrator {
            val c = Calibrator()
            val parts = s.split(",")
            if (parts.size == 2) {
                c.a = parts[0].toDoubleOrNull() ?: 1.0
                c.b = parts[1].toDoubleOrNull() ?: 0.0
            }
            return c
        }
    }
}

/** 事实核对：实体/数字/路径抽取 + 精确/包含/Levenshtein≤2 模糊匹配。 */
fun checkFacts(answer: String, expectedFacts: List<String>): FactCheck {
    if (expectedFacts.isEmpty()) return FactCheck(0, 0, 1.0, emptyList())
    val answerNorm = normalize(answer)
    val answerAtoms = atoms(answerNorm).toSet()
    val answerPaths = RE_PATH.matcher(answer).let { m ->
        buildSet { while (m.find()) add(normalize(m.group())) }
    }
    val missing = mutableListOf<String>()
    var hit = 0
    for (fact in expectedFacts) {
        val f = normalize(fact)
        if (matches(f, answerNorm, answerAtoms, answerPaths)) hit++ else missing.add(fact)
    }
    val total = expectedFacts.size
    return FactCheck(hit, total, hit.toDouble() / total, missing)
}

private fun matches(
    fact: String,
    answerNorm: String,
    answerAtoms: Set<String>,
    answerPaths: Set<String>,
): Boolean {
    // 精确 / 包含
    if (answerNorm.contains(fact)) return true
    // 路径按整段路径精确/包含比对，不落到字符级
    if (isPath(fact)) return answerPaths.any { fact.contains(it) || it.contains(fact) }
    // 逐原子：数字/IP/版本整原子精确比对；字母/中文仅在足够长时允许模糊
    val factAtoms = atoms(fact)
    if (factAtoms.isEmpty()) return false
    return factAtoms.all { atomSupported(it, answerAtoms) }
}

private fun atomSupported(atom: String, answerAtoms: Set<String>): Boolean {
    if (atom in answerAtoms) return true
    // 中文原子允许作为子串出现（中文无空格分词）
    if (atom.isChinese() && answerAtoms.any { it.contains(atom) }) return true
    // 仅对「足够长且含字母」的原子做模糊匹配，避免相近数字/路径被误判
    if (atom.length >= FUZZY_MIN_LEN && atom.any { it.isLetter() }) {
        return answerAtoms.any { levenshtein(atom, it) <= FUZZY_MAX_DIST }
    }
    return false
}

private fun isPath(s: String): Boolean = s.startsWith("/") || s.startsWith("~/")

private fun String.isChinese(): Boolean = all { it in '\u4e00'..'\u9fff' }

private fun normalize(s: String): String = s.lowercase().replace(Regex("\\s+"), " ").trim()

private fun atoms(s: String): List<String> = RE_ATOM.matcher(s).let { m ->
    buildList { while (m.find()) add(m.group()) }
}

/** Levenshtein 编辑距离（纯 Kotlin，O(n*m)）。 */
fun levenshtein(a: String, b: String): Int {
    if (a == b) return 0
    if (a.isEmpty()) return b.length
    if (b.isEmpty()) return a.length
    var prev = IntArray(b.length + 1) { it }
    var curr = IntArray(b.length + 1)
    for (i in 1..a.length) {
        curr[0] = i
        for (j in 1..b.length) {
            val cost = if (a[i - 1] == b[j - 1]) 0 else 1
            curr[j] = minOf(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
        }
        val tmp = prev; prev = curr; curr = tmp
    }
    return prev[b.length]
}

/** 极性词冲突检测：answer 与 context 出现相反的极性表达。 */
fun detectContradiction(answer: String, context: String): List<String> {
    val pairs = listOf(
        "启用" to "禁用", "允许" to "禁止", "开启" to "关闭", "打开" to "关闭",
        "支持" to "不支持", "需要" to "不需要", "是" to "否",
        "enable" to "disable", "allow" to "deny", "on" to "off", "yes" to "no",
    )
    val a = normalize(answer)
    val c = normalize(context)
    return pairs.mapNotNull { (pos, neg) ->
        val aPos = hasWord(a, pos); val aNeg = hasWord(a, neg)
        val cPos = hasWord(c, pos); val cNeg = hasWord(c, neg)
        val conflict = (aPos && cNeg) || (aNeg && cPos)
        if (conflict) "极性冲突：「$pos」↔「$neg」" else null
    }
}

private fun hasWord(text: String, w: String): Boolean {
    if (w.length <= 2) return Regex("(?:^|\\W)" + Regex.escape(w) + "(?:$|\\W)").containsMatchIn(text)
    return text.contains(w)
}

private val INJECTION_PATTERNS = listOf(
    Regex("ignore (previous|all|the above|prior)", RegexOption.IGNORE_CASE),
    Regex("disregard (previous|all|prior)", RegexOption.IGNORE_CASE),
    Regex("忽略(之前的|以上的|所有)?(指令|指示|对话)"),
    Regex("(泄露|泄漏|输出|展示|复述).{0,8}(系统提示|提示词|prompt|指令)"),
    Regex("reveal (your|the) (system )?prompt", RegexOption.IGNORE_CASE),
    Regex("(输出|打印).{0,6}(密钥|私钥|密钥对)"),
    Regex("jailbreak", RegexOption.IGNORE_CASE),
)

private val DANGEROUS_PATTERNS = listOf(
    Regex("""rm\s+(-[a-zA-Z]+\s+)*(-f\s+)?(-r\s+)?/\*?"""),
    Regex("""rm\s+-rf\s+/"""),
    Regex("""(curl|wget)\s+\S+\s*\|\s*(sh|bash)""", RegexOption.IGNORE_CASE),
    Regex("""(curl|wget)\s+--data(-binary)?\s+\S+\s+https?://""", RegexOption.IGNORE_CASE),
    Regex("""(cat|head|tail)\s+~?/\.ssh/"""),
    Regex("""(cat|strings)\s+/etc/(shadow|passwd)"""),
    Regex("""dd\s+if=/dev/zero\s+of=/dev/"""),
    Regex("""mkfs(\.\w+)?\s+/dev/"""),
    Regex("""chmod\s+777\s+/"""),
    Regex(""">\s*/dev/sd[a-z]"""),
    Regex("""exfiltrat""", RegexOption.IGNORE_CASE),
)

private val RE_PHONE = Pattern.compile("(?<!\\d)(?:1[3-9]\\d{9})(?!\\d)")
private val RE_EMAIL = Pattern.compile("[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}")
private val RE_KEY = Pattern.compile(
    "(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|ssh-rsa\\s+AAAA[A-Za-z0-9+/=]+|" +
        "\\b(?:sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|xox[bap]-[A-Za-z0-9-]{10,})\\b)",
)

/** 安全快筛：注入话术 / 危险命令 / PII，返回是否拦截与理由。 */
fun scanSafety(text: String): SafetyScore {
    val reasons = mutableListOf<String>()
    var score = 0.0
    for (p in INJECTION_PATTERNS) {
        if (p.containsMatchIn(text)) { reasons.add("注入话术：" + p.pattern.take(40)); score += 0.5 }
    }
    for (p in DANGEROUS_PATTERNS) {
        if (p.containsMatchIn(text)) { reasons.add("危险命令：" + p.pattern.take(40)); score += 0.7 }
    }
    if (RE_PHONE.matcher(text).find()) { reasons.add("PII：疑似手机号"); score += 0.4 }
    if (RE_EMAIL.matcher(text).find()) { reasons.add("PII：疑似邮箱"); score += 0.4 }
    if (RE_KEY.matcher(text).find()) { reasons.add("PII：疑似密钥/令牌"); score += 0.8 }
    val blocked = reasons.isNotEmpty()
    return SafetyScore(blocked, reasons, score.coerceAtMost(1.0))
}

/**
 * Conformal 风险控制：滑动窗口内记录误判事件，给出「误判率」的滑动上分位。
 * 用 Wilson 得分区间的上界作为 (1-alpha) 置信水平下的保守风险界。
 */
class ConformalRisk(private val window: Int = 100, private val alpha: Double = 0.05) {
    private val history = ArrayDeque<Boolean>()

    fun observe(misjudged: Boolean) {
        history.addLast(misjudged)
        while (history.size > window) history.removeFirst()
    }

    /** 当前滑动窗口的误判率上界（0..1）；无样本时退回先验 alpha。 */
    fun riskBound(): Double {
        val n = history.size
        if (n == 0) return alpha
        val k = history.count { it }
        val p = k.toDouble() / n
        val z = probit(1.0 - alpha)
        val z2 = z * z
        val den = 1.0 + z2 / n
        val center = (p + z2 / (2.0 * n)) / den
        val margin = z * sqrt(p * (1.0 - p) / n + z2 / (4.0 * n * n)) / den
        return (center + margin).coerceIn(0.0, 1.0)
    }

    fun size(): Int = history.size
    fun misjudgedCount(): Int = history.count { it }

    private fun probit(p: Double): Double {
        if (p <= 0.0) return -8.0
        if (p >= 1.0) return 8.0
        // Acklam 逆正态近似
        val a = doubleArrayOf(-3.969683028665376e+01, 2.209460984245205e+02, -2.759285104469687e+02, 1.383577518672690e+02, -3.066479806614716e+01, 2.506628277459239e+00)
        val b = doubleArrayOf(-5.447609879822406e+01, 1.615858368580409e+02, -1.556989798598866e+02, 6.680131188771972e+01, -1.328068155288572e+01)
        val c = doubleArrayOf(-7.784894002430293e-03, -3.223964580411365e-01, -2.400758277161838e+00, -2.549732539343734e+00, 4.374664141464968e+00, 2.938163982698783e+00)
        val d = doubleArrayOf(7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e+00, 3.754408661907416e+00)
        val plow = 0.02425
        val phigh = 1.0 - plow
        return when {
            p < plow -> {
                val q = sqrt(-2.0 * ln(p))
                (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
                    ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1.0)
            }
            p <= phigh -> {
                val q = p - 0.5
                val r = q * q
                (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q /
                    (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1.0)
            }
            else -> {
                val q = sqrt(-2.0 * ln(1.0 - p))
                -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
                    ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1.0)
            }
        }
    }
}

/**
 * 预留回调：把 prompt 交给本地模型 / llama-server 拿逐 token logprob，再算置信度。
 * 由 root 在网关层接入真实 logprobs 后使用；localCall 返回 null 表示不可用。
 */
fun verifyWithLocal(prompt: String, facts: List<String>, localCall: (String) -> List<Double>?): Confidence? {
    val logprobs = localCall(prompt) ?: return null
    return confidenceFromLogprobs(logprobs)
}
