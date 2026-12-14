package com.dshago

import kotlin.math.exp
import kotlin.math.sqrt

/**
 * RAPTOR-style hierarchical memory + a small "Memory OS".
 * Pure Kotlin: no Android / org.json dependencies, only the JVM stdlib.
 */
object RaptorMemory {

    /** Hierarchical summary tree node. [createdAt] is epoch-millis, used for age-based scoring. */
    data class Node(
        val id: Int,
        val level: Int,
        val parentId: Int?,
        val children: List<Int>,
        val text: String,
        val tokens: Int,
        val score: Double = 0.0,
        val createdAt: Long = 0L
    )

    /** One retrieve() hit: the node, its ancestor path (node first, root last) and similarity. */
    data class Retrieval(val node: Node, val path: List<Node>, val similarity: Double)

    // ------------------------------------------------------------------ feature extraction

    fun tokenCount(s: String): Int =
        if (s.isBlank()) 0 else s.trim().split(Regex("\\s+")).size

    /** Character unigram + bigram bag-of-words (lower-cased). */
    fun features(s: String): Map<String, Int> {
        val norm = s.lowercase()
        val m = HashMap<String, Int>()
        for (c in norm) m[c.toString()] = (m[c.toString()] ?: 0) + 1
        for (i in 0 until norm.length - 1) {
            val g = norm.substring(i, i + 2)
            m[g] = (m[g] ?: 0) + 1
        }
        return m
    }

    fun cosineBag(a: Map<String, Int>, b: Map<String, Int>): Double {
        if (a.isEmpty() || b.isEmpty()) return 0.0
        var dot = 0.0
        for ((k, v) in a) dot += v * (b[k] ?: 0)
        var na = 0.0
        for (v in a.values) na += v * v
        var nb = 0.0
        for (v in b.values) nb += v * v
        if (na == 0.0 || nb == 0.0) return 0.0
        return dot / (sqrt(na) * sqrt(nb))
    }

    fun cosineVec(a: List<Double>, b: List<Double>): Double {
        if (a.isEmpty() || b.isEmpty() || a.size != b.size) return 0.0
        var dot = 0.0; var na = 0.0; var nb = 0.0
        for (i in a.indices) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i] }
        if (na == 0.0 || nb == 0.0) return 0.0
        return dot / (sqrt(na) * sqrt(nb))
    }

    /** Text similarity: char-bigram cosine. */
    fun similarity(a: String, b: String): Double = cosineBag(features(a), features(b))

    /** Jaccard similarity over the feature set (near-duplicate detection). */
    fun jaccard(a: String, b: String): Double {
        val sa = features(a).keys
        val sb = features(b).keys
        if (sa.isEmpty() && sb.isEmpty()) return 1.0
        val inter = sa.intersect(sb).size
        val union = sa.union(sb).size
        return if (union == 0) 0.0 else inter.toDouble() / union
    }

    // ------------------------------------------------------------------ tree construction

    /**
     * Build a hierarchical summary tree. Leaves = messages; each level clusters adjacent
     * [clusterSize] nodes, merges near-duplicates (Jaccard > 0.8) then calls [summarize]
     * to produce a parent node, until a single root is left or [maxLevel] is reached.
     */
    fun buildTree(
        messages: List<String>,
        summarize: (List<String>) -> String = { it.joinToString(" ").take(200) },
        clusterSize: Int = 4,
        maxLevel: Int = 3
    ): List<Node> {
        val all = LinkedHashMap<Int, Node>()
        var nextId = 0
        var current = messages.mapIndexed { _, m ->
            val n = Node(nextId++, 0, null, emptyList(), m, tokenCount(m), 0.0, 0L)
            all[n.id] = n
            n
        }
        var level = 0
        while (current.size > 1 && level < maxLevel) {
            val newLevel = level + 1
            val next = mutableListOf<Node>()
            for (chunk in current.chunked(clusterSize)) {
                val survivors = dedupeNodes(chunk)
                val parent = Node(
                    nextId++, newLevel, null, survivors.map { it.id },
                    summarize(survivors.map { it.text }), 0, 0.0, 0L
                )
                all[parent.id] = parent
                for (c in chunk) {
                    all[c.id] = all[c.id]!!.copy(parentId = parent.id)
                }
                next.add(parent)
            }
            current = next
            level = newLevel
        }
        return all.values.sortedBy { it.id }
    }

    private fun dedupeNodes(chunk: List<Node>): List<Node> {
        val out = mutableListOf<Node>()
        for (n in chunk) {
            var merged = false
            for (i in out.indices) {
                if (jaccard(out[i].text, n.text) > 0.8) {
                    out[i] = out[i].copy(tokens = out[i].tokens + n.tokens)
                    merged = true
                    break
                }
            }
            if (!merged) out.add(n)
        }
        return out
    }

    // ------------------------------------------------------------------ retrieval

    /** Score nodes by bag/bigram cosine (or injected [embed] vectors), return top-k + ancestor path. */
    fun retrieve(
        tree: List<Node>,
        query: String,
        topK: Int = 3,
        embed: ((String) -> List<Double>)? = null
    ): List<Retrieval> {
        val byId = tree.associateBy { it.id }
        val qv = embed?.invoke(query)
        val scored = tree.map { n ->
            val sim = if (embed != null && qv != null) {
                cosineVec(embed.invoke(n.text), qv)
            } else similarity(n.text, query)
            n to sim
        }.sortedByDescending { it.second }.take(topK)
        return scored.map { (n, sim) ->
            val path = mutableListOf<Node>()
            var cur: Node? = n
            val seen = HashSet<Int>()
            while (cur != null && seen.add(cur.id)) {
                path.add(cur)
                cur = cur.parentId?.let { byId[it] }
            }
            Retrieval(n, path, sim)
        }
    }

    // ------------------------------------------------------------------ persistence (hand-written JSON)

    fun toJson(nodes: List<Node>): String {
        val sb = StringBuilder("[")
        nodes.forEachIndexed { i, n ->
            if (i > 0) sb.append(',')
            sb.append("{\"id\":").append(n.id)
                .append(",\"level\":").append(n.level)
                .append(",\"parentId\":").append(n.parentId?.toString() ?: "null")
                .append(",\"children\":[").append(n.children.joinToString(",")).append(']')
                .append(",\"text\":\"").append(escape(n.text)).append('"')
                .append(",\"tokens\":").append(n.tokens)
                .append(",\"score\":").append(n.score)
                .append(",\"createdAt\":").append(n.createdAt)
                .append('}')
        }
        return sb.append(']').toString()
    }

    fun fromJson(s: String): List<Node> = JsonParser(s).parseNodes()

    private fun escape(t: String): String {
        val sb = StringBuilder()
        for (c in t) {
            when (c) {
                '"' -> sb.append("\\\"")
                '\\' -> sb.append("\\\\")
                '\n' -> sb.append("\\n")
                '\r' -> sb.append("\\r")
                '\t' -> sb.append("\\t")
                else -> if (c.code < 0x20) sb.append(String.format("\\u%04x", c.code)) else sb.append(c)
            }
        }
        return sb.toString()
    }

    private class JsonParser(val s: String) {
        var i = 0

        fun skipWs() { while (i < s.length && s[i].isWhitespace()) i++ }

        fun expect(c: Char) {
            skipWs()
            if (i >= s.length || s[i] != c) throw IllegalArgumentException("expected '$c' at $i")
            i++
        }

        fun parseNodes(): List<Node> {
            val list = mutableListOf<Node>()
            expect('[')
            skipWs()
            if (i < s.length && s[i] == ']') { i++; return list }
            while (true) {
                list.add(parseNode())
                skipWs()
                if (i < s.length && s[i] == ',') { i++; continue }
                break
            }
            expect(']')
            return list
        }

        fun parseNode(): Node {
            var id = 0; var level = 0; var parentId: Int? = null
            var children = emptyList<Int>(); var text = ""; var tokens = 0
            var score = 0.0; var createdAt = 0L
            expect('{')
            while (true) {
                skipWs()
                if (i < s.length && s[i] == '}') { i++; break }
                val key = parseString()
                expect(':')
                when (key) {
                    "id" -> id = readNumberToken().toInt()
                    "level" -> level = readNumberToken().toInt()
                    "parentId" -> parentId = parseNullableInt()
                    "children" -> children = parseIntArray()
                    "text" -> text = parseString()
                    "tokens" -> tokens = readNumberToken().toInt()
                    "score" -> score = readNumberToken().toDouble()
                    "createdAt" -> createdAt = readNumberToken().toLong()
                    else -> throw IllegalArgumentException("unknown key '$key' at $i")
                }
                skipWs()
                if (i < s.length && s[i] == ',') { i++; continue }
            }
            return Node(id, level, parentId, children, text, tokens, score, createdAt)
        }

        fun parseString(): String {
            expect('"')
            val sb = StringBuilder()
            while (i < s.length) {
                val c = s[i]
                if (c == '\\') {
                    i++
                    if (i >= s.length) break
                    when (s[i]) {
                        '"' -> sb.append('"')
                        '\\' -> sb.append('\\')
                        'n' -> sb.append('\n')
                        'r' -> sb.append('\r')
                        't' -> sb.append('\t')
                        else -> sb.append(s[i])
                    }
                    i++
                } else if (c == '"') { i++; return sb.toString() }
                else { sb.append(c); i++ }
            }
            throw IllegalArgumentException("unterminated string at $i")
        }

        fun readNumberToken(): String {
            skipWs()
            val start = i
            while (i < s.length && (s[i].isDigit() || s[i] == '.' || s[i] == '-' || s[i] == '+' || s[i] == 'e' || s[i] == 'E')) i++
            return s.substring(start, i)
        }

        fun parseNullableInt(): Int? {
            skipWs()
            if (i + 4 <= s.length && s.substring(i, i + 4) == "null") { i += 4; return null }
            return readNumberToken().toInt()
        }

        fun parseIntArray(): List<Int> {
            val list = mutableListOf<Int>()
            expect('[')
            skipWs()
            if (i < s.length && s[i] == ']') { i++; return list }
            while (true) {
                list.add(readNumberToken().toInt())
                skipWs()
                if (i < s.length && s[i] == ',') { i++; continue }
                break
            }
            expect(']')
            return list
        }
    }
}

/**
 * A small working-memory / Memory-OS: a resident map (core), a recent list (recall),
 * an archival tree (list of Node) and a bi-temporal fact graph.
 */
class MemoryOs {

    data class RecallItem(val key: String, val text: String, val createdAt: Long, val importance: Double = 1.0)

    /** Bi-temporal edge: valid-time interval + system time [recordedAt]; old edges are closed, never deleted. */
    data class Fact(
        val subject: String,
        val predicate: String,
        val obj: String,
        val validFrom: Long,
        var validTo: Long? = null,
        val recordedAt: Long = 0L
    )

    val core = LinkedHashMap<String, String>()
    val recall = mutableListOf<RecallItem>()
    var archival = mutableListOf<RaptorMemory.Node>()
    val facts = mutableListOf<Fact>()

    fun now(): Long = System.currentTimeMillis()

    /** 0.4*exp(-age/6h) + 0.3*importance + 0.3*similarity. */
    fun score(node: RaptorMemory.Node, query: String, now: Long, importance: Double = 1.0): Double {
        val ageHours = if (node.createdAt > 0L) (now - node.createdAt) / 3_600_000.0 else 0.0
        return 0.4 * exp(-ageHours / 6.0) + 0.3 * importance + 0.3 * RaptorMemory.similarity(node.text, query)
    }

    /** Bring the k most relevant memories into working memory as merged text. */
    fun pageIn(query: String, k: Int = 3): String {
        val now = now()
        val cands = mutableListOf<Pair<String, Double>>()
        for ((key, v) in core) cands.add("$key: $v" to RaptorMemory.similarity(v, query))
        for (r in recall) {
            val n = RaptorMemory.Node(0, 0, null, emptyList(), r.text, RaptorMemory.tokenCount(r.text), 0.0, r.createdAt)
            cands.add(r.text to score(n, query, now, r.importance))
        }
        for (n in archival) cands.add(n.text to score(n, query, now))
        return cands.sortedByDescending { it.second }.take(k).joinToString("\n") { it.first }
    }

    /** Evict the lowest-scoring recall items until recall has at most [max] entries. */
    fun pageOut(max: Int) {
        if (max < 0) return
        val now = now()
        while (recall.size > max) {
            var worst = 0
            var worstScore = Double.MAX_VALUE
            for (idx in recall.indices) {
                val r = recall[idx]
                val n = RaptorMemory.Node(0, 0, null, emptyList(), r.text, RaptorMemory.tokenCount(r.text), 0.0, r.createdAt)
                val s = score(n, "", now, r.importance)
                if (s < worstScore) { worstScore = s; worst = idx }
            }
            recall.removeAt(worst)
        }
    }

    /** Bi-temporal insert: closes any open edge with the same subject+predicate at [now] instead of deleting it. */
    fun addFact(subject: String, predicate: String, obj: String, validFrom: Long, validTo: Long? = null) {
        val now = now()
        for (f in facts) {
            if (f.subject == subject && f.predicate == predicate && f.validTo == null) f.validTo = now
        }
        facts.add(Fact(subject, predicate, obj, validFrom, validTo, now))
    }

    fun activeFacts(now: Long = now()): List<Fact> =
        facts.filter { f -> val vt = f.validTo; f.validFrom <= now && (vt == null || vt > now) }

    /** Merge near-duplicate recall memories (Jaccard > 0.8 keeps the first). */
    fun dedupe() {
        val out = mutableListOf<RecallItem>()
        for (r in recall) {
            var merged = false
            for (k in out.indices) {
                if (RaptorMemory.jaccard(out[k].text, r.text) > 0.8) { merged = true; break }
            }
            if (!merged) out.add(r)
        }
        recall.clear()
        recall.addAll(out)
    }
}
