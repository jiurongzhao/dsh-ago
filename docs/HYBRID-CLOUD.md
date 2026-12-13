# HYBRID-CLOUD：手机优先、云协助的 Agent 混合部署（我们的方案）

> 目标：把「本地小模型三轨栈（FUSION.md）」和「云端 DeepSeek API / 自建服务」缝合成一套
> 深入我们 Agent（DSH：控制面 / 工具 / 会话 / 团队任务）的部署架构。
> 原则：只引用真实存在的论文/项目；所有决策按「成本/延迟/质量/离线可用」四轴评估。

## 0. 核心命题

单机 8 GB 手机上，4B 是本地质量的物理上限。**要「极致的质量与效率」，唯一的解法是混合**：
用本地模型承担高频、低难、隐私敏感、离线必须的任务；把低频、高难、长上下文的增量部分
交给云端；并把**转移的单位从 token 变成状态**（Mamba 化带来的新选项）。

## 1. 混合部署方案全景（八种，按融合度排序）

| 方案 | 机制 | 参考（论文/项目） | 我们的落地 |
|---|---|---|---|
| **H1 级联路由（Cascade）** | 小模型先答，置信度低/校验失败才升级大模型 | FrugalGPT；RouteLLM；LiteLLM 的 fallback/budget | 主链路：DSH 选工具→本地 4B 填参数→语义校验→失败自修复一次→升级云端 |
| **H2 投机云地协同** | 本地 draft + 云端 verify（或反向）；只传草稿 token | Speculative Decoding (Leviathan)；S3/Mooncake 类 | 反向投机更有性价比：**云端长思考、本地快生成**需同词表，暂不成立；保留观察 |
| **H3 Prefill/Decode 分离** | 云端算 prefill（长 prompt），本地算 decode（隐私敏感/低成本） | DistServe；Splitwise | 长文档场景候选：把 16k+ 文档 prefill+摘要丢云端，本地只处理摘要后的交互 |
| **H4 分布式 RPC 推理** | llama.cpp `--rpc` 把张量计算卸载到远端 worker | llama.cpp RPC | 我们 SWAS 只有 2 vCPU，收益有限；列为「有 GPU 服务器后」的路线 |
| **H5 状态漫游（State Roaming）** | 会话状态（Mamba state 仅几十 MB / KV 快照）在手机与云端互同步，而非重放 token | Mamba state；我们 MAMBA-IZE §1.1 | 手机→云端升级时上传压缩状态，云端免 prefill 直接续答 |
| **H6 语义缓存** | 相似问题命中缓存答案，不重新推理 | GPTCache | 工具调用结果缓存（#195）+ schema 编译缓存（补丁 P3）本地实现 |
| **H7 网关统一** | 一个 OpenAI 兼容入口，后面任意 provider 与路由 | LiteLLM；OpenRouter；Portkey | 在 App 内实现 mini 网关：`/llm/gateway/v1/*`，内部路由 Track A/B/C + 云端 |
| **H8 灰度与影子流量** | 新模型影子部署，双发对比不出现在用户链路 | 我们 /llm/start?model= + 指标 | 4B 上线时与 1.5B 双跑，用同一会话影子评分 |

## 2. 云端原生设计原则（针对我们的现实：一台 SWAS + 一台手机）

不引 K8s——我们的规模不配。取 cloud-native 的**思想**而不是组件：

| 12-factor 原则 | 我们的对应物（已实现/规划） |
|---|---|
| 配置与代码分离 | `DSHAGO_*` 开关 + `/llm/config` 运行期调参（已实现） |
| 声明式依赖 | 模型 manifest（urls+sha256+ECDSA 签名，已实现） |
| 可观测 | `/llm/metrics` + `/llm/bench` + 崩溃上报（已实现）；补 token 成本计量 |
| 健康与优雅终止 | 健康检查 + SIGSTOP 暂停/恢复（已实现） |
| 熔断/限流/背压 | 已实现（#74/#81/#178） |
| 不可变发布 | 签名清单 + SBOM + provenance（已实现） |

## 3. 深入融合我们 Agent 的架构

```
                  ┌────────────────────────────────────────────────┐
                  │              DSH Agent（会话/工具/团队任务）        │
                  └───────┬────────────────────────────────────────┘
                          │ 每个 turn：意图 + 工具定义 + 预算
                  ┌───────▼────────────────────────────────────────┐
                  │        Model Gateway（App 内 mini 网关，H7）      │
                  │  路由策略（H1）+ 预算控制器 + 指标 + 影子流量（H8）  │
                  └──┬──────────┬──────────┬──────────┬────────────┘
                     │          │          │          │
        ┌────────────▼─┐  ┌─────▼────┐  ┌───▼──────┐  ┌▼─────────────────┐
        │ Track A 本地4B │  │Track B   │  │Track C   │  │ Cloud DeepSeek API │
        │ (工具参数/对话) │  │Jamba 流式│  │0.5B 应急  │  │ 升级(H1) + 长文档  │
        └───────────────┘  │(记忆/日志)│  │(降级/草稿)│  │ 预填(H3) + 状态同步│
                          └──────────┘  └──────────┘  └───────────────────┘
```

### 3.1 路由策略（H1 落地为确定性规则 + 学习器渐进）

- **确定性规则（先上线）**：
  - 离线 / 隐私标记 / 工具调用 / 短对话 → 本地 Track A；
  - >8k 文档 → Track B 分块摘要；摘要不足需精确检索 → 云端 + BM25 兜底；
  - RSS 超限 → Track C（已实现自动降级）；
  - 校验连续失败 2 次 → 云端（自修复 + 升级，已有数据：自修复 1/5→3/5）；
- **学习器（后置）**：用我们 DSH 日志打标「本地成功/失败」，训一个轻量 Router
  （RouteLLM 思路；不需要训 LLM，用特征 + 梯度提升即可，纯 CPU 可跑）。

### 3.2 预算控制器（对应 DSH 的 call-timeout-policy 风格）

每个会话带预算：token 数、墙钟时间、云端费用上限。Gateway 每 turn 记账：
- 本地：按 tok/s 折算机会成本；
- 云端：按 tokens（含 prompt cache 命中部分打折——对齐 DeepSeek 的 cache hit 计费）；
- 超预算：自动降级到 Track C + 明确提示「本会话进入省钱模式」。

### 3.3 状态漫游（H5）与缓存（H6）的具体形状

- **KV/状态快照统一格式**：本地 slot 快照（我们已存）与云端 prompt-cache key 建立映射；
  手机→云端升级时：把「压缩状态摘要」（MAMBA-IZE §1.2 的 state passing）作为 system 注入，
  云端免 prefill 直接续答（目标：升级场景 TTFT < 1s）。
- **语义缓存**：工具调用结果按 (tool, args-hash) 缓存（#195）；相似度检索用 embedding
  （本地 0.5B 跑 embedding 即可，无需云端）。

### 3.4 团队任务（多 Agent 共享一台设备）

我们已有 team task 板。多个子 Agent 并发请求本地推理时：
- 用 ALGO-EXTRA 的 SJF 队列（短任务优先）+ 我们的 `/__dshago/pause|resume` 时间片切换；
- 长生成（大文档摘要）交给云端或 Track B 流式，本地 4B 只处理交互级请求；
- 每个子 Agent 的会话前缀复用（RadixAttention 式共享 system prompt）。

### 3.5 影子流量（H8）与验收

4B 上线流程：双发（1.5B 与 4B 同时生成）→ 影子评分（我们 eval 集 + 真实会话采样）→
指标对比（PPL/tok/s/语义校验通过率/成本）→ 切换。全部指标进 `/llm/metrics`。

## 4. 分阶段落地（每步后台可跑、可验收）

| 阶段 | 内容 | 验收 |
|---|---|---|
| P1 | mini 网关雏形：`/llm/gateway/v1/chat/completions` 内部路由 Track A/C + 云端（配置文件开关） | 同一请求分别出结果，路由决策入指标 |
| P2 | H1 级联全链路：本地→校验→自修复→云端，配预算记账 | 升级率、成本、端到端延迟三张表 |
| P3 | H6 缓存 + H5 状态摘要上传（升级场景 TTFT） | 缓存命中率；升级 TTFT <1s |
| P4 | H3 长文档 prefill 卸载（云端摘要 + 本地交互） | 16k 文档内存峰值 <3GB |
| P5 | 影子流量 + 学习器路由 A/B | 影子评分一致且成本下降 |

## 5. 风险与边界

- **反向投机（H2）不成立**：云端与本地词表不同，草稿 token 无法互验；除非两端用同一模型族。
- **RPC 卸载（H4）**：SWAS 2 vCPU 无收益；等有 GPU 实例再说。
- **语义缓存风险**：工具调用副作用（写文件/执行命令）**绝不能缓存**，只缓存只读类。
- **状态漫游的隐私**：上传压缩状态≈上传对话信息，需要本地脱敏（脱敏规则已有雏形）。
- **费用失控**：预算控制器是必须项，先于任何「自动升级」逻辑上线。

## 6. 与既有文档的关系

- 本地三轨：`FUSION.md`；Mamba 化改造：`MAMBA-IZE.md`；模型选型：`HYBRID-MODELS.md`；
- 算法级优化：`ALGO-EXTRA.md`；执行计划：`PLAN-200.md`（本文件为 Wave 12）。

## P2 预算控制器：已实现并真机验证（2026-12-13）

实现（`LlmGateway.kt`）：会话级 token/费用预算，云端调用按 usage 记账
（输入/输出分别计价，默认 $0.27/M、$1.10/M，可配置）；90% → 省钱模式（优先本地），
100% → 耗尽（只允许本地）；`/llm/config` 支持 budgetTokens/budgetUsd/priceInPerM/priceOutPerM/resetBudget。

真机验证（本地 1.5B + mock 云端 127.0.0.1:18200）：

| 步骤 | 结果 |
|---|---|
| budgetTokens=100，第 1 次 max_tokens=512 | `routed: cloud`（mock 返回 usage=100）→ usedTokens=100, exhausted=true |
| 第 2 次 max_tokens=512 | `routed: local`（预算耗尽强制本地），返回「你好！」 |
| `/llm/gateway/stats` | localCount=1, cloudCount=1, usedUsd=0.0000602 |

结论：预算—路由—回退闭环成立，云端费用有了硬闸门。

## P1/P2/P3 全量真机验证（2026-12-13 11:1x）

| 能力 | 真机结果 |
|---|---|
| 云原生探针 `/healthz` `/readyz` `/metrics`（免鉴权） | ✅ 200；Prometheus 文本输出 |
| P1 `/llm/gateway/v1/models` | ✅ 列出 model/model-quality/model-small/bge |
| P1 SSE 流式（本地） | ✅ `text/event-stream` 逐块到达 |
| P2 预算耗尽强制本地 | ✅ 二调 `routed: local`；usedTokens/usedUsd/usedWallMs 记账 |
| P2 会话级预算 + 墙钟预算 | ✅ stats 显示 sessions/usedWallMs，阈值触发 exhausted |
| P3 精确缓存 | ✅ 二次 `_cached: true` |
| P3 **近似去重缓存（MinHash-LSH 16×4，阈值 0.70）** | ✅ 微改措辞命中 `_cached: true` |
| P3 **embedding 语义缓存（bge-small-zh Q8）** | ✅ 引擎按需起停；stats.semanticCache=true |
| P3 升级摘要 | ✅ 10 条消息压缩后 mock 仅收到 6 条（system+摘要+最近4） |
| P3 TinyLFU 淘汰 | ✅ 计数草图 4×4096，频率最低者淘汰 |

备注：墙钟预算的「首次调用仍走云端」是设计使然（调用前记账为 0，调用后超限），
下一次调用即被强制本地——测试套件已按两次调用验证。

## P4/P5 全量真机验证（2026-12-13 11:3x）

| 能力 | 真机结果 |
|---|---|
| P4b 状态快照 save/list/restore | ✅ save 36B → list `t1.bin 36` → restore 200 |
| P4a 长文档 prefill 卸载 | ✅ `routed: offload:cloud-prefill+local`，云端摘要 10 字 → 本地回答 |
| P5a 影子流量 | ✅ shadowRuns=3，后台异步云端对比，不影响用户链路 |
| P5b 逻辑回归路由 | ✅ feedback 训练 + routerCalls 计数；特征 5 维在线 SGD |
| SJF 调度 | ✅ 队列按 max_tokens 升序：首请求占 worker，后续 16 先于 64 完成 |
| 优雅停机 drain | ✅ drain 后普通请求 503，探针仍 200 |
| KV 量化尺寸（1.5B，RSS 斜率法） | f16 **27.3 KB/token** → q8_0 **14.5 KB/token**（减半，实测） |

### KV 量化传输评估（结论）

4B / 8k 上下文：f16 KV ≈ 1.2 GB，q8 ≈ 0.6 GB。按手机侧 3 MB/s 下行：
- f16 传输 ≈ 400 s，q8 ≈ 200 s，zstd 压缩后估计 70–130 s——**仍不可接受**。
- 所以「原始 KV 状态漫游」只在两类场景成立：① Mamba 系常量状态（几十 MB）；
  ② ≤2k 上下文的小会话。8k+ 的 Transformer 会话应走**状态摘要**（已实现）而非 KV 传输。
  与 CacheGen/CacheBlend 的差距在于它们假设数据中心内高带宽链路。

### 公平调度评估

本机单推理槽位（`-np 1`），多租户公平性（LWM/LAS、Llumnix 思路）不适用；
SJF 只能对**排队顺序**生效，不能抢占。团队任务并发场景保留 SJF + drain 即可。

## 真实 DeepSeek API 接入验证（2026-12-13 13:5x）

云端：`https://api.deepseek.com`（OpenAI 兼容，model=deepseek-chat）。
密钥只写入设备 SharedPreferences（`/llm/config` 的 cloudKey），**不入库、不写文档、不落日志**。

| 验证项 | 结果 |
|---|---|
| P1 真实云端路由 | ✅ `routed: cloud`，返回真实回答（例如「缓存就是把常用的数据临时存放…」），延迟 ~1–3 s |
| P2 记账 | ✅ usage 9+23 → usedUsd=2.77e-05 |
| **P3 摘要压缩省 token（真实计费口径）** | ✅ 10 条历史：digest=on **prompt_tokens=116**；off=187 → **省 38%** |
| P2 预算硬闸门（真实 API） | ✅ budgetUsd=0.0001：第 1 次 cloud（usedUsd=0.000102 → exhausted），第 2 次强制 `local` |
| P5 影子流量 | ✅ shadowRuns 增长；本地 1.5B 与 DeepSeek 对开放问题的一致性低（shadowAgree=0）——正是需要级联升级的证据 |
| 熔断/回退 | ✅ 云端失败自动回退本地（mock 阶段已验证，真实链路同代码路径） |

安全事项：密钥曾在聊天中出现，建议到 DeepSeek 控制台轮换；轮换后只需重新 `POST /llm/config {"cloudKey": "<新key>"}`。

## 本地压缩器（LLMLingua 路线）：真实 API A/B（2026-12-13 14:4x）

实现：网关 `localCompress` —— 输入超过 `compressThresholdChars` 时，本地 1.5B 先把历史压成
要点摘要（保留 system + 最近 2 条），再送云端。本地模型没跑或摘要失败则回退规则摘要。

### Token 与延迟（真实 DeepSeek usage）

| 场景（3720 字历史） | 无压缩 | 规则摘要 | **本地压缩** |
|---|---|---|---|
| prompt_tokens | 2147 | 259 | **451（−79%）** |
| 端到端耗时 | 0.5 s | 0.9 s | 32.1 s（含本地压缩） |
| 本地压缩字符数 | – | – | 2934 字被压 |

### 保真度（关键差异）

问「每月预算上限」：

| 方式 | prompt | 回答 |
|---|---|---|
| 无压缩 | 1427 | 5 美元 ✓ |
| 规则摘要 | 187 | 5 美元 ✓ |
| 本地压缩 | 320 | 5 美元 ✓ |

问「早期消息里才出现过的序列号」：

| 方式 | prompt | 回答 |
|---|---|---|
| 无压缩 | 887 | X9-ALPHA ✓ |
| 规则摘要 | 135 | **27 ✗（丢了早期事实）** |
| 本地压缩 | 347 | **X9-ALPHA ✓** |

**结论**：规则摘要省得多但会丢早期事实；本地压缩用 +115 token 换回保真度，
这正是「本地小模型深度辅助云端」的价值所在。代价是长上下文下多花 10–30 s 本地计算，
适合「后台/长任务」而非交互首问（交互首问仍用规则摘要/直连云端）。
