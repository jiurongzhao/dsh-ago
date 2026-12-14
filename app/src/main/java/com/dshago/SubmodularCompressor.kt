package com.dshago

import java.util.PriorityQueue
import kotlin.math.ceil
import kotlin.math.max

/**
 * 预算化次模压缩（Budgeted Submodular Compression）。
 *
 * 纯 Kotlin、无 Android 依赖，可被 LlmGateway.ContextEngine 后续接入。
 * 思想：把「摘句」建模为带预算约束的次模覆盖问题——
 *   f(S) = 已覆盖实体数 + 0.3 × 已选句重要性和
 * 实体覆盖是单调次模函数（边际增益随集合增大递减），重要性和是模函数，
 * 因此 f 整体单调次模。用 Minoux '78 懒惰贪心（CELF，优先队列缓存边际增益）
 * 求近似解；chunk 级预算分配用 0/1 背包 DP。
 */
object SubmodularCompressor {

    /** 重要性和在目标函数中的权重（对应 f(S)=实体数 + 0.3*重要性和）。 */
    const val IMPORTANCE_WEIGHT = 0.3

    /** 字数→token 的粗略折算（中英混合约 2.5 字/token）。 */
    const val CHARS_PER_TOKEN = 2.5

    /** 候选句：id=原序、tokens=代价、entities=抽取实体、importance=重要性。 */
    data class Cand(
        val id: Int,
        val text: String,
        val tokens: Int,
        val entities: Set<String>,
        val importance: Double
    )

    /** chunk 级预算分配：价值=实体数×信息密度，成本=目标字数。 */
    data class Chunk(
        val id: Int,
        val text: String,
        val entityCount: Int,
        val density: Double,
        val targetChars: Int
    )

    // ---------------------------------------------------------------- 实体抽取

    private val STOP = setOf(
        "the", "a", "an", "is", "are", "was", "were", "be", "been", "of", "to",
        "in", "on", "at", "for", "with", "and", "or", "not", "this", "that",
        "it", "as", "by", "from", "we", "you", "they", "he", "she", "i", "my",
        "your", "their", "our", "his", "her", "its", "can", "will", "would",
        "should", "could", "may", "do", "does", "did", "have", "has", "had",
        "的", "了", "是", "在", "和", "与", "或", "及", "也", "就", "都", "而",
        "但", "却", "如果", "因为", "所以", "但是", "而且", "然后", "一个", "这个",
        "那个", "这些", "那些", "我们", "你们", "他们", "它们", "自己", "什么",
        "怎么", "为什么", "如何", "可以", "能够", "应该", "需要", "已经", "正在",
        "进行", "通过", "根据", "关于", "对于", "以及", "还是", "还有", "不是",
        "没有", "这样", "那样", "现在", "时候", "可能", "一定", "一些", "很多"
    )

    private val QUOTED = Regex("""["'“”‘’]([^"'“”‘’]{2,60})["'“”‘’]""")
    private val NUMBER = Regex("""\d+(?:[.,]\d+)*(?:%|[kKmMgGtTpP]?[bB]|元|秒|分|小时|天|个|次|倍)?""")
    private val PATH = Regex("""(?:/[A-Za-z0-9_.\-]+){2,}|[A-Za-z]:[\\/][A-Za-z0-9_.\-\\/]+|[\w.\-]+/[A-Za-z0-9_.\-/]+""")
    private val CODE = Regex("""\b[A-Z][A-Z0-9_-]*\d[A-Z0-9_-]*\b""")
    private val CJK_RUN = Regex("""[\u4e00-\u9fa5]+""")

    /** 归一化：去首尾标点、ASCII 大写（便于跨句覆盖匹配）。 */
    private fun norm(s: String): String =
        s.trim().trim('"', '\'', '“', '”', '‘', '’', '.', ',', ';', ':', '，', '。').uppercase()

    /** 中文双字词（滑窗）+ 停用词过滤；短串整体保留。 */
    private fun cjkWords(text: String): Set<String> {
        val out = mutableSetOf<String>()
        for (m in CJK_RUN.findAll(text)) {
            val run = m.value
            if (run.length < 2) continue
            if (run.length <= 4) {
                if (run !in STOP) out.add(run)
            } else {
                for (i in 0 until run.length - 1) {
                    val w = run.substring(i, i + 2)
                    if (w !in STOP) out.add(w)
                }
                if (run.length <= 6 && run !in STOP) out.add(run)
            }
        }
        return out
    }

    /** 抽取实体：引号串 / 数字 / 路径 / 大写代号（如 AURORA-7731）/ 中文双字词。 */
    fun entities(text: String): Set<String> {
        val out = mutableSetOf<String>()
        for (m in QUOTED.findAll(text)) out.add(norm(m.groupValues[1]))
        for (m in PATH.findAll(text)) out.add(norm(m.value))
        for (m in CODE.findAll(text)) out.add(norm(m.value))
        for (m in NUMBER.findAll(text)) {
            val v = m.value.trim()
            if (v.isNotEmpty()) out.add("N:$v")
        }
        out.addAll(cjkWords(text))
        return out.filter { it.isNotBlank() && it.length >= 2 }.toSet()
    }

    // ---------------------------------------------------------------- 次模贪心

    private class Entry(val cand: Cand, var gain: Double)

    /**
     * CELF 懒惰贪心：f(S)=|∪实体| + 0.3×Σ重要性和，在 token 预算内选句。
     * 优先队列缓存上一次计算的边际增益；弹顶时按当前已选集重算，满足懒惰条件
     * （重算增益 ≥ 其余缓存上界）即选中，否则更新缓存并回插。
     */
    fun select(cands: List<Cand>, budgetTokens: Int): List<Cand> {
        if (cands.isEmpty() || budgetTokens <= 0) return emptyList()

        val covered = mutableSetOf<String>()
        val queue = PriorityQueue<Entry>(compareByDescending { it.gain })
        for (c in cands) {
            queue.add(Entry(c, c.entities.size + IMPORTANCE_WEIGHT * c.importance))
        }

        val selected = mutableListOf<Cand>()
        var used = 0
        while (queue.isNotEmpty() && used < budgetTokens) {
            val top = queue.poll()
            val newEntities = top.cand.entities.count { it !in covered }
            val actual = newEntities + IMPORTANCE_WEIGHT * top.cand.importance
            val next = queue.peek()

            if (next != null && actual < next.gain) {
                top.gain = actual
                queue.add(top)
                continue
            }
            // 顶元素已是最优（重算增益不劣于其余上界）；无正增益即整体收敛。
            if (actual <= 0.0) break
            if (top.cand.tokens > budgetTokens - used) continue // 塞不下，跳过
            selected.add(top.cand)
            used += top.cand.tokens
            covered.addAll(top.cand.entities)
        }
        return selected
    }

    // ---------------------------------------------------------------- 背包 DP

    /**
     * chunk 级 0/1 背包：价值=实体数×信息密度，成本=目标字数。
     * 返回长度与 chunks 一致的数组，被选中的 chunk 得到其 targetChars 预算，否则 0。
     */
    fun knapsackAlloc(chunks: List<Chunk>, totalBudget: Int): IntArray {
        val n = chunks.size
        val budget = max(0, totalBudget)
        val dp = DoubleArray(budget + 1)
        val keep = Array(n) { BooleanArray(budget + 1) }

        for (i in 0 until n) {
            val cost = max(0, chunks[i].targetChars)
            if (cost == 0) continue
            val value = chunks[i].entityCount.toDouble() * chunks[i].density
            for (j in budget downTo cost) {
                if (dp[j - cost] + value > dp[j]) {
                    dp[j] = dp[j - cost] + value
                    keep[i][j] = true
                }
            }
        }

        val alloc = IntArray(n)
        var j = budget
        for (i in n - 1 downTo 0) {
            if (j >= 0 && keep[i][j]) {
                alloc[i] = chunks[i].targetChars
                j -= chunks[i].targetChars
            }
        }
        return alloc
    }

    // ---------------------------------------------------------------- 对外压缩

    private fun estimateTokens(chars: Int): Int =
        max(1, ceil(chars / CHARS_PER_TOKEN).toInt())

    private fun splitSentences(text: String): List<String> {
        val out = mutableListOf<String>()
        val sb = StringBuilder()
        for (ch in text) {
            sb.append(ch)
            if (ch == '.' || ch == '!' || ch == '?' || ch == '。' || ch == '！' ||
                ch == '？' || ch == '；' || ch == ';' || ch == '\n') {
                val s = sb.toString().trim()
                if (s.isNotEmpty()) out.add(s)
                sb.setLength(0)
            }
        }
        val tail = sb.toString().trim()
        if (tail.isNotEmpty()) out.add(tail)
        return out
    }

    private fun importance(text: String): Double {
        val ents = entities(text).size
        var score = (ents / 8.0).coerceAtMost(1.0)
        if (NUMBER.containsMatchIn(text)) score += 0.2
        if (text.contains('"') || text.contains('“')) score += 0.1
        return score
    }

    private fun headTail(sentences: List<String>, budgetChars: Int): String {
        if (sentences.isEmpty()) return ""
        if (sentences.size == 1) return sentences[0]
        val joined = sentences.first() + " … " + sentences.last()
        return if (joined.length <= budgetChars) joined else sentences[0].take(budgetChars)
    }

    /**
     * 纯函数：多条消息 → 切句 → 构建 Cand → select → 按原顺序拼接。
     * 无法覆盖预算（无实体可抽）时落回首尾句。
     */
    fun compress(messages: List<String>, budgetChars: Int): String {
        val full = messages.joinToString("\n").trim()
        if (full.isEmpty()) return ""
        val sentences = splitSentences(full)
        if (sentences.size <= 1) return full

        val budgetTokens = max(1, (budgetChars / CHARS_PER_TOKEN).toInt())
        val cands = sentences.mapIndexed { i, s ->
            Cand(i, s, estimateTokens(s.length), entities(s), importance(s))
        }
        val selected = select(cands, budgetTokens)
        if (selected.isEmpty()) return headTail(sentences, budgetChars)

        val chosen = selected.sortedBy { it.id }.joinToString(" ") { it.text }
        return if (chosen.length <= budgetChars) chosen else chosen.take(budgetChars)
    }
}
