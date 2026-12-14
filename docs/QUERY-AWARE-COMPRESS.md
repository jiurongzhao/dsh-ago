# Query-aware 压缩 + 预算 DP（Wave3 ⑰）

## 1. 目标与定位

在长会话/长上下文场景，把「上下文压缩」建模为 **query 相关度感知的句子选择 + chunk 级预算分配**，
在给定 token 预算内优先保留与当前 query 相关、且分布在首尾的句子，缓解「Lost in the Middle」。

- 与 `SubmodularCompressor.kt`（次模覆盖 + CELF 贪心）互补：前者做**多样性覆盖**，本模块做 **query 相关精排 + 预算分配**，可串联使用。
- 纯 Kotlin、无 Android 依赖，仅新增文件，不修改既有实现。

## 2. 借鉴文献

| 来源 | 借鉴点 |
|---|---|
| **LongLLMLingua** | question-aware 打分：query 词项命中率加权（BM25 简版 + 关键词/中文双字词命中） |
| **Provence** | 句子级裁剪（sentence pruning），按相关性取舍整句而非截断 |
| **Lost in the Middle** | 首尾位置信息权重大于中段：首尾各 15% 加权（`HEAD_TAIL_RATIO=0.15`） |
| **Selective Context / RECOMP** | 预算化（token budget）选择 + 内容预算 DP 分配 |
| **LongBench / 评测范式** | 同一预算下对比命中率与冗余率 |

## 3. 算法

1. **切句**：`splitSentences(messages)` 按 `[。！？!?；;\n]+` 切分，保留 role 与 0..1 规范化位置 `pos`。
2. **打分** `scoreSentences(sents, query, idf?)`：
   - `score = (BM25简版 + 0.6×query词项命中数 + 数字/路径/实体加分) × 位置权重 × 角色权重`
   - BM25：k1=1.5、b=0.75；IDF 自算或外部传入；中文滑窗双字词作词项。
   - 位置权重：`pos ≤ 0.15 或 ≥ 0.85` 时 `×1.15`（Lost-in-the-Middle）；角色权重 user=1.0 / assistant=0.9。
3. **预算 DP** `allocateBudget(chunks, budgetTokens)`：chunk 级 0/1 背包，价值=实体/信息密度，成本=token，返回每块额度。
4. **压缩** `compress(messages, query, budgetChars)`：先保留首尾句，再按 query 相关度降序补足预算，按原顺序拼成「- 」要点文本。

## 4. Kotlin API（`com.dshago.QueryAwareCompressor`）

```kotlin
val sents = QueryAwareCompressor.splitSentences(messages)                    // List<Sent>
val scores = QueryAwareCompressor.scoreSentences(sents, query)              // List<Double> (0..1)
val alloc = QueryAwareCompressor.allocateBudget(chunks, budgetTokens)       // IntArray
val out = QueryAwareCompressor.compress(messages, query, budgetChars)       // String
```

`Sent(id, text, role, pos)`；常量 `CHARS_PER_TOKEN=2.5`。

## 5. 接入 `LlmGateway.ContextEngine` 建议

`ContextEngine`（嵌套 `object`）已提供 `sentences(text)`、`bm25(...)`、`textRank(...)`、
`mixtureScore(...)`、`mmrSelect(...)`、`factsOf(text)`，以及 `localCompress`/`cloudCompress`。
在 `"middle"` 分支配对规则压缩时，可用本模块做「query-aware 初筛 → 次模精排」：

```kotlin
// 示意：在 routeImpl 的 "middle" 分支（LlmGateway.kt 约 1314 行）中，
// 新增一个 query-aware 中间路径（不改动现有 local/cloudsum/规则三分支）：
val query = body.optJSONArray("messages")?.let { m ->
    (0 until m.length()).map { m.getJSONObject(it) }
        .lastOrNull { it.optString("role") == "user" }?.optString("content") ?: ""
} ?: ""
if (effective.contains("qaware") && query.isNotEmpty()) {
    val msgs = (0 until (body.optJSONArray("messages")?.length() ?: 0))
        .map { body.optJSONArray("messages").getJSONObject(it).optString("content") }
    out = QueryAwareCompressor.compress(msgs, query, contextTargetChars)
}
```

> 现有三分支（`local` / `cloudsum` / 规则 `compressMiddle`）不变；本模块作为可选第四路径按需启用。

## 6. 评测结果（`node scripts/queryaware-eval.mjs`）

| 方法 | query 事实命中率 | 冗余率(Jaccard) |
|---:|---:|---:|
| query-aware + 预算DP | 59.2% | 24.3% |
| query-aware 选句 | 97.5% | 35.6% |
| TextRank/MMR(简化) | 0.0% | 60.6% |
| 首尾截断 | 25.8% | 32.4% |

> 20 篇合成长文本、每篇 42 句；每篇 6 个 query 相关事实（各含 3 个冗余变体）分布在中段与首尾；token 预算=全文 35%。
> 命中率越高越好，冗余率越低越好。两类 query-aware 方法均显著优于非 query 基线。

## 7. 局限与后续

- 中文语义依赖双字词近似，长词/别名不敏感；未做句向量/重排序模型。
- `allocateBudget` 价值=实体密度，query 相关度需外部传入（可替换为 `scoreSentences` 聚合）。
- 未处理 code block / 表格 / 工具输出结构，建议在其前做结构保持（如现有 `stripToolsIfQuestion` 前置）。
- **预算 DP 为 chunk 粒度硬选择**：0/1 背包把预算集中到 query 相关度最高的 chunk，当事实均匀散布在多个 chunk 时，预算只够硬选约 2–3/8 个 chunk，落在其余 chunk 的事实召回下降（59.2% vs 句级贪心 97.5%）；代价换来最低冗余（24.3% vs 35.6%），是召回/冗余的取舍。chunk 越细（或事实越集中）该损失越小；后续可改按 chunk 相关度做软分配或接 `mmrSelect` 做句内去冗余。
