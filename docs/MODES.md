# 模式设计：能力瓦片 + 预设组合（v3）

> 思路：把每项能力做成**可插拔瓦片**，模式 = 瓦片组合（拼图）。这样既有一键预设，也能自由组合。

## 瓦片（能力）

| 瓦片 | 作用 | 代价 |
|---|---|---|
| `prefix` | 保持 system+工具定义原样（**云端 prefix cache 命中的前提**） | 0 |
| `cache` | 精确缓存（键规范化）+ 负缓存 | 0 |
| `tools` | 工具结果裁剪：只留最近 2 条完整输出，其余截断 | 无质量影响（agent 场景最大浪费点） |
| `middle` | 中间历史压缩成摘要（TextRank+MMR 规则版） | 少量信息损失 |
| `facts` | 结构化事实表抽取（路径/标识/数值/约束/决策）追加 | ~20 token |
| `plan` | 共享计划注入（6h 半衰、去重、top-8） | ~17 token/条 |
| `rule` | 规则摘要引擎（TextRank+BM25+MMR） | 0 云成本 |
| `local` | 本地 7B 压缩（LLMLingua 式） | 本地 10–30s |
| `cloudsum` | 云端 map-reduce 摘要 | 少量云 token |

## 预设模式（我定的 6 种）

| 模式 | 瓦片组合 | 适用 |
|---|---|---|
| **cache**（默认） | prefix + cache | 日常短对话、要最快 |
| **memory** | prefix + cache + plan | 需要跨轮记住目标/决策 |
| **compress** | prefix + cache + middle + rule | 长历史、离线也能跑 |
| **frugal** | prefix + cache + middle + tools + rule | **agent 会话**（工具输出很多） |
| **hybrid** | prefix + cache + middle + tools + facts + plan + rule/local/cloudsum | 极致省 token |
| **local** | prefix + middle + rule + local | 纯本地/离线 |

自定义：`POST /llm/config {"mode":"custom","tiles":["tools","middle","facts","plan","rule"]}`

## 真机对比（DSH 式请求：system 约 2000 字 + 3 个工具 + 1 条 2KB 工具输出 + 历史）

| 模式 | prompt_tokens | 耗时 | 质量 |
|---|---|---|---|
| 直连云端（无网关） | 1635 | 0.66 s | ✓ |
| 网关-cache | 1662 | 0.34 s | ✓ |
| 网关-memory | 1655 | 0.31 s | ✓ |
| **网关-compress** | **954（−42%）** | 0.37 s | ✓ |
| **网关-frugal** | **954（−42%）** | 0.32 s | ✓ |
| 网关-hybrid | 1001 | 0.87 s | ✓ |
| 缓存第 2 次 | 1662 | **0.0 s**（本地命中） | ✓ |

结论：
1. **固定开销（system+工具）是大头**：1635 token 里约 1200+ 是固定部分，压缩历史只能省到 954；
2. 网关延迟开销 <0.1s（网络抖动内）；
3. 缓存命中后完全不再调云端；
4. 所有模式都保住了早期事实（AURORA-7731 / 5 美元）。
