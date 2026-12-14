package com.dshago

import kotlin.math.min

/**
 * Query-aware 压缩 + chunk 级预算 DP。
 *
 * 纯 Kotlin、无 Android 依赖，可被 LlmGateway.ContextEngine 后续接入。
 * 与同包 [SubmodularCompressor] 的分工：
 *   - SubmodularCompressor：把「摘句」建模为带预算的次模覆盖问题（CELF 贪心 + 0/1 背包），
 *     侧重多样性覆盖、不含 query 信息，追求事实/实体覆盖最大化。
 *   - QueryAwareCompressor（本文件）：侧重 **query 相关度打分**（LongLLMLingua 问题感知）+
 *     位置权重（Lost in the Middle：首尾 15% 加权）+
 *     chunk 级 **预算 DP**（RECOMP / Selective Context 的预算分配思路），
 *     在预算内优先保留与 query 相关、且分布在首尾的句子。
 *   二者可组合：先 SubmodularCompressor 做多样性初筛，再用本文件按 query 精排与预算分配。
 *
 * 借鉴：
 *   - LongLLMLingua：问题感知（question-aware）打分，query 词项命中率加权。
 *   - Provence：句子级裁剪（sentence pruning），按相关性取舍整句。
 *   - Lost in the Middle：首尾位置信息权重大于中段，首尾各 15% 加权。
 *   - Selective Context / RECOMP：预算化（token budget）选择 + 内容预算分配。
 */
object QueryAwareCompressor {

    /** 字数→token 的粗略折算（中英混合约 2.5 字/token）。 */
    const val CHARS_PER_TOKEN = 2.5

    /** 位置加权（Lost-in-the-Middle）：首尾各 15% 的句子权重上浮到 1 + HEAD_TAIL_BOOST。 */
    const val HEAD_TAIL_BOOST = 0.15
    const val HEAD_TAIL_RATIO = 0.15

    /** 候选句：id=原序、text、role（user/assistant/system）、pos=0..1 规范化位置。 */
    data class Sent(
        val id: Int,
        val text: String,
        val role: String,
        val pos: Double
    )

    // ---------------------------------------------------------------- 分词 / 实体

    private val TOKEN_RE = Regex("[A-Za-z0-9_./\\\\-]+")
    private val CJK_RUN = Regex("[\u4e00-\u9fa5]+")
    private val SPLIT_RE = Regex("[。！？!?；;\\n]+")

    private val QUOTED = Regex("""["'“”‘’]([^"'“”‘’]{2,60})["'“”‘’]""")
    private val NUMBER = Regex("""\d+(?:[.,]\d+)*(?:%|[kKmMgGtTpP]?[bB]|元|秒|分|小时|天|个|次|倍)?""")
    private val PATH = Regex("""(?:/[A-Za-z0-9_.\-]+){2,}|[A-Za-z]:[\\/][A-Za-z0-9_.\-\\/]+|[\w.\-]+/[A-Za-z0-9_.\-/]+""")
    private val CODE = Regex("""\b[A-Z][A-Z0-9_-]*\d[A-Z0-9_-]*\b""")

    private val STOP = setOf(
        "the", "a", "an", "is", "are", "was", "were", "be", "been", "of", "to",
        "in", "on", "at", "for", "with", "and", "or", "not", "this", "that", "it",
        "的", "了", "是", "在", "和", "与", "或", "及", "也", "就", "都", "而", "但",
        "一个", "这个", "那个", "我们", "你们", "他们", "它们", "自己", "什么", "怎么",
        "如何", "可以", "应该", "需要", "已经", "正在", "进行", "通过", "根据", "关于",
        "以及", "还是", "没有", "这样", "那样", "现在", "时候", "可能", "一些", "很多"
    )

    /** 归一化：去首尾标点、ASCII 大写。 */
    private fun norm(s: String): String =
        s.trim().trim('"', '\'', '“', '”', '‘', '’', '.', ',', ';', ':', '，', '。').uppercase()

    /** 分词：拉丁/数字/路径 token + 中文滑窗双字词。 */
    private fun tokens(s: String): List<String> {
        val latin = TOKEN_RE.findAll(s).map { it.value.lowercase() }.toList()
        val cjk = CJK_RUN.findAll(s).flatMap { m ->
            val r = m.value
            if (r.length <= 2) listOf(r) else r.windowed(2)
        }.toList()
        return latin + cjk
    }

    /** 轻量实体：引号串 / 路径 / 大写代号 / 数字（带单位）/ 中文双字词（去停用）。 */
    fun entities(text: String): Set<String> {
        val out = mutableSetOf<String>()
        for (m in QUOTED.findAll(text)) out.add(norm(m.groupValues[1]))
        for (m in PATH.findAll(text)) out.add(norm(m.value))
        for (m in CODE.findAll(text)) out.add(norm(m.value))
        for (m in NUMBER.findAll(text)) {
            val v = m.value.trim()
            if (v.isNotEmpty()) out.add("N:$v")
        }
        for (m in CJK_RUN.findAll(text)) {
            val run = m.value
            if (run.length <= 2) {
                if (run !in STOP) out.add(run)
            } else {
                for (i in 0 until run.length - 1) {
                    val w = run.substring(i, i + 2)
                    if (w !in STOP) out.add(w)
                }
            }
        }
        return out.filter { it.isNotBlank() && it.length >= 2 }.toSet()
    }

    // ---------------------------------------------------------------- 切句

    /** 切句（role 信息可简化：全部视为 user）。位置 pos 已按 0..1 规范化。 */
    fun splitSentences(messages: List<String>): List<Sent> =
        splitSentences(messages, List(messages.size) { "user" })

    /** 切句 + 显式 role 列表（与 messages 等长）。位置 pos 已按 0..1 规范化。 */
    fun splitSentences(messages: List<String>, roles: List<String>): List<Sent> {
        val sents = mutableListOf<Sent>()
        var id = 0
        for ((mi, msg) in messages.withIndex()) {
            val role = roles.getOrElse(mi) { "user" }
            for (piece in SPLIT_RE.split(msg)) {
                val t = piece.trim()
                if (t.isEmpty()) continue
                sents.add(Sent(id++, t, role, 0.0))
            }
        }
        val total = sents.size
        for (i in sents.indices) {
            val pos = if (total <= 1) 0.0 else i.toDouble() / (total - 1)
            sents[i] = sents[i].copy(pos = pos)
        }
        return sents
    }

    // ---------------------------------------------------------------- 打分

    /**
     * query-aware 打分：BM25 简版 + query 词项（bigram/关键词）命中 + 数字/实体/路径加分，
     * 再乘位置权重（首尾 15% 加权，Lost-in-the-Middle）与角色权重（user 略高）。
     *
     * @param idf 可选词项→IDF（值为字符串，内部转 Double；缺失项回退到语料自算 IDF）。
     * @return 与 sents 等长的分数（已按最大值归一化到 [0,1]）。
     */
    fun scoreSentences(sents: List<Sent>, query: String, idf: Map<String, String>? = null): List<Double> {
        if (sents.isEmpty()) return emptyList()

        val n = sents.size
        val df = HashMap<String, Int>()
        for (s in sents) for (t in tokens(s.text).toSet()) df[t] = (df[t] ?: 0) + 1
        val idfWeights: Map<String, Double> = idf
            ?.mapValues { (_, v) -> v.toDoubleOrNull() ?: 1.0 }
            ?.takeIf { it.isNotEmpty() }
            ?: df.mapValues { (_, d) -> Math.log((n + 1.0) / (d + 0.5)) + 0.5 }

        val q = tokens(query).toSet()
        val avgLen = sents.map { tokens(it.text).size }.average().coerceAtLeast(1.0)

        val raw = DoubleArray(n)
        for (i in sents.indices) {
            val text = sents[i].text
            val toks = tokens(text)
            val tf = toks.groupingBy { it }.eachCount()

            // BM25 简版（k1=1.5, b=0.75）
            var bm = 0.0
            for (t in q) {
                val f = tf[t] ?: 0
                if (f == 0) continue
                val denom = f + 1.5 * (0.25 + 0.75 * toks.size / avgLen)
                bm += (idfWeights[t] ?: 0.5) * (f * 2.5) / denom
            }

            // query 词项命中（bigram/关键词子串命中）
            var hits = 0
            for (t in q) if (text.contains(t, ignoreCase = true)) hits++

            // 含数字/路径/引号加分
            var fact = 0.0
            if (NUMBER.containsMatchIn(text)) fact += 0.15
            if (PATH.containsMatchIn(text)) fact += 0.15
            if (QUOTED.containsMatchIn(text)) fact += 0.05
            fact += (entities(text).size / 6.0).coerceAtMost(0.25)

            // 位置权重：首尾 15% 加权（Lost-in-the-Middle）
            val pos = sents[i].pos
            val posW = if (pos <= HEAD_TAIL_RATIO || pos >= 1.0 - HEAD_TAIL_RATIO) {
                1.0 + HEAD_TAIL_BOOST
            } else 1.0

            // 角色权重：user 略高
            val roleW = when (sents[i].role) {
                "user" -> 1.0
                "assistant" -> 0.9
                else -> 0.85
            }

            raw[i] = (bm + 0.6 * hits + fact) * posW * roleW
        }

        val mx = raw.maxOrNull() ?: 1.0
        return raw.map { if (mx <= 0.0) 0.0 else it / mx }.toList()
    }

    // ---------------------------------------------------------------- 预算 DP

    /**
     * chunk 级 0/1 背包：chunks = (文本, token 成本) 列表，价值 = 实体/信息密度
     * （entity 数量 × 密度因子，即 query 相关度/信息量的代理）。成本 = 分配 token。
     * 返回长度与 chunks 一致的数组，被选中的 chunk 得到其 token 成本额度，否则 0。
     */
    fun allocateBudget(chunks: List<Pair<String, Int>>, budgetTokens: Int): IntArray {
        val n = chunks.size
        val budget = budgetTokens.coerceAtLeast(0)
        val cost = IntArray(n) { chunks[it].second.coerceAtLeast(0) }
        val value = DoubleArray(n) {
            val e = entities(chunks[it].first).size
            e * (1.0 + (e / 20.0).coerceAtMost(1.0))
        }

        val dp = DoubleArray(budget + 1)
        val keep = Array(n) { BooleanArray(budget + 1) }
        for (i in 0 until n) {
            if (cost[i] == 0) continue
            for (j in budget downTo cost[i]) {
                if (dp[j - cost[i]] + value[i] > dp[j]) {
                    dp[j] = dp[j - cost[i]] + value[i]
                    keep[i][j] = true
                }
            }
        }

        val alloc = IntArray(n)
        var j = budget
        for (i in n - 1 downTo 0) {
            if (j >= 0 && keep[i][j]) {
                alloc[i] = cost[i]
                j -= cost[i]
            }
        }
        return alloc
    }

    // ---------------------------------------------------------------- 对外压缩

    /**
     * 纯函数：多条消息 → 切句 → query-aware 打分 → 按预算选句
     * （始终保留首尾，其余按 query 相关度降序补足）→ 按原顺序拼接为要点文本（「- 」前缀）。
     */
    fun compress(messages: List<String>, query: String, budgetChars: Int): String {
        val sents = splitSentences(messages)
        if (sents.isEmpty()) return ""
        val budget = budgetChars.coerceAtLeast(1)
        if (sents.size == 1) return sents[0].text.take(budget)

        val scores = scoreSentences(sents, query)
        val chosen = BooleanArray(sents.size)
        var used = 0

        // 1) 始终保留首尾句（Lost-in-the-Middle）
        for (i in linkedSetOf(0, sents.size - 1)) {
            if (chosen[i]) continue
            val len = sents[i].text.length + 2 // 含「- 」前缀
            if (used + len <= budget) {
                chosen[i] = true
                used += len
            }
        }

        // 2) query 相关度降序补足
        val order = sents.indices.sortedByDescending { scores[it] }
        for (i in order) {
            if (chosen[i]) continue
            val len = sents[i].text.length + 2
            if (used + len > budget) continue
            chosen[i] = true
            used += len
        }

        // 预算过小装不下任何句子时，退回首句截断
        val picked = (0 until sents.size).filter { chosen[it] }
        val sel = if (picked.isEmpty()) listOf(0) else picked

        val sb = StringBuilder()
        for (i in sents.indices) {
            if (i !in sel) continue
            sb.append("- ").append(sents[i].text).append('\n')
        }
        var out = sb.toString().trim()
        if (out.length > budget) out = out.substring(0, min(budget, out.length))
        return out
    }
}
