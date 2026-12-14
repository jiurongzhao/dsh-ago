# CACHE-INDEX — 缓存索引与淘汰升级（Wave3 ⑭）

> 目标：为 LlmGateway 的 `cacheGet/cachePut` 提供「相似度索引 + 智能淘汰 + 负缓存快筛」
> 的纯 Kotlin 基础组件，只新增 `CacheIndex.kt`，不侵入现有文件。

## 借鉴

- **相似度索引**：GPTCache、vCache、MeanCache、SCALM 的「语义相似度 → 缓存复用」思路；
  向量检索借鉴 HNSW / IVF-PQ / LSH 的「分桶 + 近似近邻」，此处用无外部依赖的 LSH。
- **淘汰**：S3-FIFO（small/main/ghost 三队列，快速淘汰一次性项）、TinyLFU
  （Count-Min Sketch 频次 + 准入过滤）、ARC。
- **快筛/频率**：Bloom/Cuckoo 负缓存、Count-Min Sketch 热键估计。
- **阈值自适应**：Conformal 预测的滑动经验分位。

## 数据结构 / 算法

| 组件 | 结构 | 说明 |
| --- | --- | --- |
| 加权 MinHash + LSH | shingle 权重复制 → 128 维签名 → 16 band 分桶 | 只对桶内候选算 Jaccard，O(1) 候选 |
| SimHash | 64-bit 指纹 + Hamming 距离 | 近重复快筛，阈值默认 ≤3 |
| S3-FIFO | small(10%) + main + ghost 队列 | 频次≥2 才提升 main，冷项进 ghost |
| Bloom 过滤器 | 位数组 + 双重哈希（k=4） | 负缓存快筛，无假阴性 |
| Count-Min Sketch | 5×2048 计数表 | 热键估计，只高估不低估 |
| ConformalGate | 滑动窗口经验分位 | 自适应「是否命中」阈值 |

## Kotlin API（`com.dshago.CacheIndex`）

```kotlin
val ci = CacheIndex(cacheCapacity = 256, simhashThreshold = 3)
ci.add(id, text)                    // 建索引（MinHash + SimHash + Bloom）
ci.query(text, k = 5)               // List<Pair<String, Double>> 候选 + Jaccard
ci.simhash(text); ci.hammingDistance(a, b); ci.nearDuplicates(text)
ci.put(id); ci.get(id); ci.evict()  // S3-FIFO 淘汰
ci.mightContain(id)                 // Bloom 负缓存快筛
ci.addCount(id); ci.estimate(id)    // Count-Min Sketch
ci.observe(err); ci.threshold()     // Conformal 阈值
ci.stats()                          // 命中/淘汰/误判估计
```

## 接入 LlmGateway 建议片段（root 接线时参考）

```kotlin
val cacheIndex = CacheIndex(cacheCapacity = 256)

fun cacheGet(prompt: String, text: String): String? {
    val cand = cacheIndex.query(text, k = 1).firstOrNull() ?: return null
    if (cand.second < cacheIndex.threshold()) return null   // 低于 Conformal 阈值不命中
    if (cacheIndex.mightContain(cand.first)) return null     // 负缓存快筛（可选）
    cacheIndex.get(cand.first)                                // 命中计数
    return /* 从存储取出 cand.first 的响应 */
}

fun cachePut(id: String, prompt: String, text: String, response: String) {
    cacheIndex.add(id, text)
    cacheIndex.put(id)
    cacheIndex.addCount(id)
}
```

## 评测（`scripts/cache-index-eval.mjs`，2000 请求 / Zipf(1.0) / 容量 64）

| 策略 | 命中率 | 相对 LRU |
| --- | --- | --- |
| LRU（基线） | 64.45% | 1.000x |
| S3-FIFO | 67.10% | 1.041x |
| TinyLFU | 70.50% | 1.094x |

| 指标 | 值 |
| --- | --- |
| 近重复召回（改写对 ×60） | 68.3% |
| 反极性误命中率（×60） | 100.0% |
| 改写对平均 Jaccard（MinHash） | 0.673 |
| 改写对平均 Hamming（SimHash/64） | 4.0 |

## 局限

1. **纯词法**：MinHash/SimHash 只看表面 shingle，反极性对（词重合 ~90% 但语义相反）
   会被误判为近重复（评测误命中率 100%），需叠加语义/极性/embedding 信号二次过滤。
2. **重写语义**：同义改写但词汇差异大时 Jaccard 偏低，召回非 100%（此处 68.3%）。
3. **LSH 参数敏感**：band/perm 影响召回-候选量权衡，需按语料调参。
4. **S3-FIFO 为简化版**：未实现 TinyLFU 的衰减/新鲜度重置；TinyLFU 仅在 JS 评测中对比。
5. **单机内存**：LSH 桶 + 签名 + Bloom + CMS 均为进程内结构，跨实例不共享。
