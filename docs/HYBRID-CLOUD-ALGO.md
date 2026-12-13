# HYBRID-CLOUD 的论文与算法映射（实现依据）

> 每个阶段落到具体论文/项目 + 数据结构/算法，避免「拍脑袋工程」。
> 只列真实存在的文献；标注 ★ 的是我们已实现/正在实现的。

## P2 预算与准入

| 机制 | 文献/项目 | 我们的实现 |
|---|---|---|
| 令牌桶限流 | RFC 2697 (srTCM)；经典 token bucket | ★ 云端/控制面限流（rate-limit.js） |
| 成本感知路由 | Hybrid LLM (Microsoft, ICLR'24)；FrugalGPT (2023) | ★ 预算耗尽强制本地；90% 省钱模式 |
| 会话预算记账 | 成本感知 serving 实践（LiteLLM budget 概念） | ★ usedTokens/usedUsd + 输入输出分价 |

## P3 缓存与状态

| 机制 | 文献/项目 | 我们的实现 |
|---|---|---|
| 精确结果缓存 | GPTCache (Zilliz, 2023)；Redis LangCache | ★ SHA-256 key + LRU(access-order LinkedHashMap) |
| **近似去重缓存** | **MinHash (Broder, 1997) + LSH (Indyk–Motwani, 1998)** | ★ 64 哈希 MinHash 签名 + 8×8 band LSH + Jaccard≥0.85 判定 |
| 语义缓存（真·embedding） | GPTCache/SCALM；vCache (2025) | 待做（需 embedding 模型，本机 CPU 成本高） |
| 缓存淘汰 | TinyLFU (Einziger et al., 2015)；W-TinyLFU | 现用 LRU，TinyLFU 为升级路径 |
| 提示压缩/摘要 | LLMLingua (EMNLP'23)；Prompt Cache (MLSys'24) | ★ 升级摘要（历史压缩为一行 + 最近 4 条） |
| 前缀复用 | vLLM PagedAttention (SOSP'23)；SGLang RadixAttention (2024) | ★ llama.cpp slot 前缀缓存（TTFT 20.6×） |

## P4 长文档 prefill 卸载

| 机制 | 文献/项目 | 规划 |
|---|---|---|
| Prefill/Decode 分离 | DistServe (OSDI'24)；Splitwise (ISCA'24) | 云端 prefill + 本地交互（摘要交接） |
| KV 压缩与传输 | **CacheGen (SIGCOMM'24)**；LMCache | 状态漫游时压缩 KV（需同引擎，先做摘要版） |
| KV 复用与混合 | **CacheBlend (EuroSys'25)**；Mooncake (FAST'25) | 长文档分块摘要 + 局部 KV 复用 |
| 分块扫描 | Mamba-2 SSD；Lightning Attention-2 | Jamba 流式摘要（Track B） |

## P5 路由与影子

| 机制 | 文献/项目 | 规划 |
|---|---|---|
| 学习型路由 | **RouteLLM (LMSYS, 2024)**（矩阵分解/BERT 路由） | 用 DSH 日志特征训轻量分类器（纯 CPU） |
| 级联升级 | FrugalGPT (2023)；Hybrid LLM (ICLR'24) | 已有确定性级联，补学习器 |
| 影子流量 | 云原生 canary/shadow 部署实践 | 双发 + 指标对比（/llm/gateway/stats） |

## 调度与团队任务

| 机制 | 文献/项目 | 规划 |
|---|---|---|
| 短作业优先 | SJF 经典调度 | 多 Agent 并发时排队（ALGO-EXTRA F1） |
| 连续批处理 | Orca (OSDI'22)；vLLM | 单用户收益有限，暂缓 |
| 公平调度 | Llumnix (OSDI'24) | 多租户场景再考虑 |

## 已落地算法清单（可审计）

1. **MinHash + LSH banding**：64 哈希签名、8 band×8 row、Jaccard 阈值 0.85（`LlmGateway.kt`）
2. **LRU**：`LinkedHashMap(accessOrder=true)` + TTL 10min + 上限 32（同上）
3. **令牌桶**：`server/rate-limit.js`（可注入时钟）
4. **状态摘要压缩**：保留 system + 最近 4 条，其余一行（升级场景）
5. **预算记账**：输入/输出分价，90%/100% 双阈值
6. **前缀缓存**：llama.cpp slot（真机 20.6× TTFT）
7. **敏感度贪心分配**：mmix.py（HAWQ-V2 思路，已离线测试）
8. **文法位集掩码**：A1 补丁（DFA + 256-bit 位集，真机无回归）
