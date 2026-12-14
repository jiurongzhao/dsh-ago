# 预算化次模压缩（Submodular Compressor）

日期：2026-12-14
范围：新增 `app/src/main/java/com/dshago/SubmodularCompressor.kt`（纯 Kotlin、无 Android 依赖）+ 本文档；不修改任何既有文件。

## 1. 背景与参考

上下文压缩的经典路线：

| 来源 | 思路 | 本实现借鉴 |
|---|---|---|
| Selective Context / LongLLMLingua | 信息密度打分、按预算选句 | 密度×实体数作为 chunk 价值 |
| Provence / RECOMP | 摘取/压缩保留事实 | 实体覆盖刻画事实保真 |
| Nemhauser et al. '78 | 次模最大化贪心 (1-1/e) | f(S) 单调次模目标 |
| Minoux '78 | 懒惰贪心（CELF） | 优先队列缓存边际增益 |
| 0/1 背包 DP | 预算内价值最大化 | chunk 级预算分配 |
| FActScore / MiniCheck | 事实级评估 | 覆盖率/冗余率评测口径 |

## 2. 算法

目标函数（单调次模）：`f(S) = |∪_{s∈S} entities(s)| + 0.3 × Σ importance(s)`。

- **实体抽取** `entities(text)`：引号串 / 数字 / 路径 / 大写代号（`AURORA-7731`）/ 中文双字词，均过停用词表；ASCII 归一化大写以支持跨句覆盖匹配。
- **CELF 懒惰贪心** `select(cands, budgetTokens)`：优先队列缓存边际增益；弹顶后按当前已选集重算，重算增益 ≥ 其余缓存上界即选中，否则更新缓存回插；选到 token 预算用完或增益非正为止。
- **背包 DP** `knapsackAlloc(chunks, totalBudget)`：价值 = 实体数 × 信息密度，成本 = 目标字数，`O(n·budget)` 回溯分配。

## 3. API

```kotlin
object SubmodularCompressor {
    data class Cand(id, text, tokens, entities: Set<String>, importance: Double)
    data class Chunk(id, text, entityCount, density, targetChars)
    fun entities(text: String): Set<String>
    fun select(cands: List<Cand>, budgetTokens: Int): List<Cand>
    fun knapsackAlloc(chunks: List<Chunk>, totalBudget: Int): IntArray
    fun compress(messages: List<String>, budgetChars: Int): String  // 纯函数
}
```

## 4. 接入 LlmGateway.ContextEngine（建议片段，由 root 接线）

```kotlin
// 本地压缩失败回退前，先尝试无模型的次模摘句（秒级、零 prefill）
val comp = SubmodularCompressor.compress(listOf(ctx), targetChars)
if (comp.isNotBlank() && comp.length <= ctx.length * 2 / 3) return comp
return localCompressImpl(ctx, targetChars)   // 仍失败则沿用既有逻辑
```

## 5. 评测（scripts/submodular-eval.mjs，20 篇长文本，token 预算 = 全文 35%）

| 方法 | 事实/实体覆盖率 | 冗余率(Jaccard) | 平均耗时(ms) |
|---:|---:|---:|---:|
| 次模 CELF | 60.3% | 36.6% | 0.344 |
| 关键词高频 | 0.0% | 82.7% | 0.212 |
| 首尾截断 | 35.3% | 43.8% | 0.008 |
| 随机 | 35.5% | 44.9% | 0.017 |

> 覆盖率越高越好；冗余率越低越好。次模法覆盖率约为截断/随机的 1.7 倍、冗余率更低；
> 「关键词高频」因高频词集中在填充句而整体漏掉稀有事实，印证纯 TF 基线缺陷。

## 6. 局限

- 摘句不改写，压缩比为句子粒度；无语义理解，代号/数字外的隐含事实可能漏。
- 目标函数权重 `0.3`、`2.5 字/token` 为经验值，需按真机数据标定。
- 评测为合成文本，需 FActScore/MiniCheck 真机复核事实保真。
- 覆盖为集合匹配，忽略实体出现的语义角色与否定语境。
