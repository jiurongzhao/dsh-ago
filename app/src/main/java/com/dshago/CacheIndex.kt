package com.dshago

import kotlin.math.ceil
import kotlin.math.exp
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow

/**
 * 缓存索引与淘汰升级（Wave3 ⑭）。
 *
 * 借鉴：GPTCache / vCache / MeanCache / SCALM / RAGCache 的「相似度索引 + 缓存淘汰」
 * 组合思路；向量索引侧参考 HNSW / IVF-PQ / LSH 的「分桶 + 近似最近邻」思想，这里以
 * 纯 Kotlin 实现无外部依赖的「加权 MinHash + LSH 带索引」，淘汰侧参考 S3-FIFO /
 * TinyLFU / ARC，负缓存快筛参考 Bloom / Cuckoo，频率估计参考 Count-Min Sketch，
 * 阈值自适应参考 Conformal（滑动分位）。
 *
 * 本文件只依赖 kotlin stdlib / java.lang，可被 `scripts/check-app-compile.sh` 离线编译。
 */
class CacheIndex(
    private val numPerm: Int = 128,
    private val numBands: Int = 16,
    private val shingleK: Int = 3,
    minhashThreshold: Double = 0.7,
    private val simhashThreshold: Int = 3,
    cacheCapacity: Int = 256,
    bloomBits: Int = 8192,
    cmsDepth: Int = 5,
    cmsWidth: Int = 2048,
    conformalWindow: Int = 256,
    conformalAlpha: Double = 0.1,
) {
    private val minhash = WeightedMinHashLsh(numPerm, numBands, shingleK, minhashThreshold)
    private val simhash = SimHashIndex(shingleK, simhashThreshold)
    private val s3fifo = S3Fifo(cacheCapacity)
    private val bloom = BloomFilter(bloomBits, 4)
    private val cms = CountMinSketch(cmsDepth, cmsWidth)
    private val conformal = ConformalGate(conformalWindow, conformalAlpha)

    // ---- 加权 MinHash + LSH 带索引 ----
    fun add(id: String, text: String) {
        minhash.add(id, text)
        simhash.add(id, text)
        bloom.add(id)
    }

    /** 候选 + Jaccard 估计，按相似度降序返回前 k 个。 */
    fun query(text: String, k: Int = 5): List<Pair<String, Double>> = minhash.query(text, k)

    // ---- SimHash 64bit 近似去重 ----
    fun simhash(text: String): Long = SimHash.fingerprint(text, shingleK)

    fun hammingDistance(a: Long, b: Long): Int = java.lang.Long.bitCount(a xor b)

    fun nearDuplicates(text: String, threshold: Int = simhashThreshold): List<Pair<String, Int>> =
        simhash.nearDuplicates(text, threshold)

    // ---- S3-FIFO 淘汰（small + main + ghost）----
    fun put(id: String) {
        s3fifo.put(id)
        bloom.add(id)
    }

    fun get(id: String): Boolean = s3fifo.get(id)

    fun evict(): String? = s3fifo.evict()

    // ---- Bloom 负缓存快筛 ----
    fun mightContain(id: String): Boolean = bloom.mightContain(id)

    // ---- Count-Min Sketch 热键估计 ----
    fun addCount(id: String, count: Int = 1) = cms.add(id, count)

    fun estimate(id: String): Long = cms.estimate(id)

    // ---- Conformal 阈值 ----
    fun observe(error: Double) = conformal.observe(error)

    fun threshold(): Double = conformal.threshold()

    // ---- 统计 ----
    fun stats(): Map<String, Any> = linkedMapOf(
        "cacheHits" to s3fifo.hits,
        "cacheEvictions" to s3fifo.evictions,
        "cacheSize" to s3fifo.size().toLong(),
        "indexedDocuments" to minhash.size().toLong(),
        "bloomInserted" to bloom.insertedCount(),
        "bloomFalsePositiveRate" to bloom.estimatedFalsePositiveRate(),
        "conformalThreshold" to conformal.threshold(),
    )

    // ================= 内部实现 =================

    /** 加权 MinHash + LSH 带索引：按 band 分桶，查询时只对候选计算 Jaccard。 */
    private class WeightedMinHashLsh(
        private val numPerm: Int,
        private val numBands: Int,
        private val shingleK: Int,
        private val threshold: Double,
    ) {
        private val rows = max(1, numPerm / numBands)
        private val buckets = HashMap<Long, MutableList<String>>()
        private val signatures = HashMap<String, IntArray>()

        fun size(): Int = signatures.size

        fun add(id: String, text: String) {
            val sig = weightedSignature(shingles(text, shingleK))
            signatures[id] = sig
            for (b in 0 until numBands) {
                buckets.getOrPut(bandKey(sig, b)) { ArrayList() }.add(id)
            }
        }

        fun query(text: String, k: Int): List<Pair<String, Double>> {
            val sig = weightedSignature(shingles(text, shingleK))
            val candidates = HashSet<String>()
            for (b in 0 until numBands) {
                buckets[bandKey(sig, b)]?.let { candidates.addAll(it) }
            }
            val scored = ArrayList<Pair<String, Double>>(candidates.size)
            for (cid in candidates) {
                val csig = signatures[cid] ?: continue
                scored.add(cid to jaccard(sig, csig))
            }
            scored.sortByDescending { it.second }
            return scored.take(k)
        }

        private fun bandKey(sig: IntArray, band: Int): Long {
            var h = 17L
            val start = band * rows
            for (i in start until min(start + rows, sig.size)) {
                h = h * 31 + sig[i]
            }
            return h
        }

        private fun jaccard(a: IntArray, b: IntArray): Double {
            var eq = 0
            for (i in a.indices) if (a[i] == b[i]) eq++
            return eq.toDouble() / a.size
        }

        /** 加权 MinHash：按 shingle 频率复制副本（权重封顶），再取标准 minhash。 */
        private fun weightedSignature(shingles: List<String>): IntArray {
            val weights = HashMap<String, Int>()
            for (s in shingles) weights[s] = (weights[s] ?: 0) + 1
            val sig = IntArray(numPerm)
            for (perm in 0 until numPerm) {
                var best = Int.MAX_VALUE
                for ((token, w) in weights) {
                    val reps = min(w, WEIGHT_CAP)
                    for (r in 0 until reps) {
                        val h = mix(perm, token, r)
                        if (h < best) best = h
                    }
                }
                sig[perm] = best
            }
            return sig
        }
    }

    /** SimHash 64bit 指纹 + Hamming 近邻检索。 */
    private class SimHashIndex(
        private val shingleK: Int,
        private val defaultThreshold: Int,
    ) {
        private val hashes = HashMap<String, Long>()

        fun add(id: String, text: String) {
            hashes[id] = SimHash.fingerprint(text, shingleK)
        }

        fun nearDuplicates(text: String, threshold: Int): List<Pair<String, Int>> {
            val target = SimHash.fingerprint(text, shingleK)
            val out = ArrayList<Pair<String, Int>>()
            for ((id, h) in hashes) {
                val d = java.lang.Long.bitCount(target xor h)
                if (d <= threshold) out.add(id to d)
            }
            out.sortBy { it.second }
            return out
        }
    }

    /** S3-FIFO 简化版：small 队列（快速淘汰）+ main 队列（FIFO）+ ghost（FIFO）。 */
    private class S3Fifo(mainCapacity: Int) {
        private val mainCap = max(1, mainCapacity)
        private val smallCap = max(1, mainCap / 10)
        private val ghostCap = max(1, mainCap / 2)
        private val main = ArrayDeque<String>()
        private val small = ArrayDeque<String>()
        private val ghost = ArrayDeque<String>()
        private val freq = HashMap<String, Int>() // small 项访问频次

        var hits = 0L; private set
        var evictions = 0L; private set

        fun size(): Int = main.size + small.size

        fun contains(id: String): Boolean = main.contains(id) || small.contains(id)

        fun put(id: String) {
            if (contains(id)) return
            if (ghost.contains(id)) {
                // ghost 命中：直接提升进 main
                ghost.remove(id)
                freq.remove(id)
                main.addLast(id)
                if (main.size > mainCap) demoteMainHead()
            } else {
                small.addLast(id)
                freq[id] = 1
                if (small.size > smallCap) demoteSmallHead()
            }
        }

        fun get(id: String): Boolean {
            if (main.contains(id)) {
                hits++
                return true
            }
            if (small.contains(id)) {
                hits++
                freq[id] = (freq[id] ?: 0) + 1
                return true
            }
            return false
        }

        fun evict(): String? {
            if (small.isNotEmpty()) {
                val victim = small.removeFirst()
                demote(victim, freq.remove(victim) ?: 1)
                return victim
            }
            if (main.isNotEmpty()) {
                val victim = main.removeFirst()
                addGhost(victim)
                return victim
            }
            return null
        }

        private fun demoteSmallHead() {
            val victim = small.removeFirst()
            demote(victim, freq.remove(victim) ?: 1)
        }

        private fun demote(id: String, f: Int) {
            if (f >= 2) {
                // 被再次访问过：提升进 main
                main.addLast(id)
                if (main.size > mainCap) demoteMainHead()
            } else {
                addGhost(id)
            }
        }

        private fun demoteMainHead() {
            val victim = main.removeFirst()
            addGhost(victim)
        }

        private fun addGhost(id: String) {
            ghost.addLast(id)
            if (ghost.size > ghostCap) ghost.removeFirst()
            evictions++
        }
    }

    /** Bloom 过滤器：无假阴性、可估计假阳性的负缓存快筛。 */
    private class BloomFilter(bitCount: Int, private val k: Int) {
        private val bits = max(64, bitCount)
        private val words = LongArray((bits + 63) / 64)
        private var inserted = 0L

        fun add(id: String) {
            inserted++
            val h1 = id.hashCode()
            val h2 = h1 * 0x9E3779B9.toInt()
            for (i in 0 until k) setBit(index(h1 + i * h2))
        }

        fun mightContain(id: String): Boolean {
            val h1 = id.hashCode()
            val h2 = h1 * 0x9E3779B9.toInt()
            for (i in 0 until k) if (!getBit(index(h1 + i * h2))) return false
            return true
        }

        fun insertedCount(): Long = inserted

        fun estimatedFalsePositiveRate(): Double {
            if (inserted == 0L) return 0.0
            val exponent = -(k.toDouble() * inserted.toDouble()) / bits.toDouble()
            return (1.0 - exp(exponent)).pow(k.toDouble())
        }

        private fun index(h: Int): Long = (h.toLong() and 0x7fffffffL) % bits.toLong()

        private fun setBit(i: Long) {
            words[(i / 64).toInt()] = words[(i / 64).toInt()] or (1L shl (i % 64).toInt())
        }

        private fun getBit(i: Long): Boolean =
            (words[(i / 64).toInt()] and (1L shl (i % 64).toInt())) != 0L
    }

    /** Count-Min Sketch：depth×width 计数表，estimate 取各行之最小（高估无低估）。 */
    private class CountMinSketch(depth: Int, width: Int) {
        private val d = max(1, depth)
        private val w = max(1, width)
        private val table = Array(d) { LongArray(w) }
        private val seeds = IntArray(d) { 0x9E3779B9.toInt() * (it + 1) }

        fun add(id: String, count: Int) {
            val c = count.toLong()
            for (r in 0 until d) table[r][index(r, id)] += c
        }

        fun estimate(id: String): Long {
            var best = Long.MAX_VALUE
            for (r in 0 until d) best = min(best, table[r][index(r, id)])
            return best
        }

        private fun index(r: Int, id: String): Int {
            var h = seeds[r].toLong()
            for (ch in id) h = h * 31 + ch.code
            return ((h and 0x7fffffffL) % w.toLong()).toInt()
        }
    }

    /** SimHash 指纹算法。 */
    private object SimHash {
        fun fingerprint(text: String, shingleK: Int): Long {
            val counts = HashMap<String, Int>()
            for (s in shingles(text, shingleK)) counts[s] = (counts[s] ?: 0) + 1
            val vector = LongArray(64)
            for ((token, w) in counts) {
                val h = hash64(token)
                val wl = w.toLong()
                for (bit in 0 until 64) {
                    if ((h and (1L shl bit)) != 0L) vector[bit] += wl else vector[bit] -= wl
                }
            }
            var result = 0L
            for (bit in 0 until 64) {
                if (vector[bit] > 0) result = result or (1L shl bit)
            }
            return result
        }
    }

    companion object {
        private const val WEIGHT_CAP = 16

        private fun shingles(text: String, k: Int): List<String> {
            val s = text.lowercase()
            val out = ArrayList<String>()
            for (i in 0..s.length - k) out.add(s.substring(i, i + k))
            return out
        }

        private fun mix(perm: Int, token: String, replica: Int): Int {
            var h = perm * 0x9E3779B9.toInt() xor (replica * 0x85EBCA6B.toInt())
            for (ch in token) {
                h = (h * 31 + ch.code) xor (h ushr 16)
            }
            return h
        }

        private fun hash64(token: String): Long {
            var h = -0x340D631B7BDDDCDBL // FNV-1a 64-bit offset basis
            for (ch in token) {
                h = h xor ch.code.toLong()
                h = h * 0x100000001b3L
            }
            return h
        }
    }
}

/**
 * Conformal 阈值门：维护最近 `window` 个误差的滑动窗口，
 * `threshold()` 返回其经验 (1-alpha) 分位，用于自适应判断「是否命中/是否可缓存」。
 */
class ConformalGate(private val window: Int = 256, private val alpha: Double = 0.1) {
    private val errors = ArrayDeque<Double>()
    private val cap = max(1, window)

    fun observe(error: Double) {
        errors.addLast(error)
        if (errors.size > cap) errors.removeFirst()
    }

    fun threshold(): Double {
        if (errors.isEmpty()) return 0.0
        val sorted = errors.sorted()
        val idx = min(sorted.size - 1, ceil((1.0 - alpha) * sorted.size).toInt() - 1)
        return sorted[max(0, idx)]
    }

    fun size(): Int = errors.size
}
