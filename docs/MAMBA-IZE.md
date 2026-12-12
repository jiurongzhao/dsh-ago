# MAMBA-IZE：把 dsh-ago 的全部二次复杂度组件换成常量状态/扫描结构

> 状态：设计稿（2026-12-13）。目标设备：Android 10 云手机，8GB RAM（可用约 4.5GB）、
> 8 在线核 3.0GHz（i8mm/dotprod/bf16/sve2）、无 GPU/NPU、NVMe ext4（顺序 ~160MB/s、
> 4 路并行 ~220MB/s）、80GB swap、cgroup v1。
> 基线推理栈：llama.cpp Android 静态构建（架构含 MAMBA/MAMBA2/JAMBA/RWKV6）+
> DeepSeek-R1-Distill-Qwen-1.5B Q4 混合精度（App uid：decode 42.7 tok/s、prefill 145.9 tok/s），
> 前缀缓存 4245→206ms（20.6×），GBNF/JSON Schema 约束工具调用 5/5（语义靠 DSH 选工具），
> 降级备用 Qwen2.5-0.5B。
> 口径：本文引用全部经核实（见 §7）；未能核实的文献一律不引——例如
> 「On the Surprising Ineffectiveness of Parallel Scan」未见于 arXiv，其“CPU 上并行 scan
> 收益有限”的论点在 §3.1 改用可核实文献自行论证。

## 0. 结论速览

二次复杂度的根源：softmax 注意力让每个 token 与**全部历史**交互——计算 O(T²)、
KV 缓存 O(T·d)。SSM/线性注意力家族把历史折叠成**定长状态** s_t，每步只做
O(d_inner·d_state) 的增量更新，于是：单 token 成本 O(1)、全长成本 O(T)、
上下文内存 O(1)（状态尺寸与 T 无关）。

改造总纲（一句话）：**把六个会随历史增长的“上下文/缓存/记忆”组件，全部换成
“状态 + 环缓冲 + 检索”三层结构**；主对话/工具调用路径的 transformer 不换（语义已验证），
Mamba 系模型与在线状态机做长上下文、摘要、审计旁路；凡需要“精确召回原话”的路径
保留注意力或检索（§6 边界）。

| 组件 | 现状复杂度 | 目标复杂度 | 主要依据 |
|---|---|---|---|
| KV 缓存 | O(T·d) 内存、O(T²) 计算 | O(1) 状态快照 | Mamba、Mamba-2、RWKV-6 |
| 前缀缓存 | 按 token 存 KV | 状态复用 O(1)/会话 | Zamba2 state sharing、Mamba-2 状态传递 |
| agent 多轮记忆 | 检索式 + 全量注入 | recurrent state + 环缓冲 | Infini-attention、DeltaNet |
| 工具调用历史 | 每轮全量回传 O(H) | 流式扫描摘要 O(k+N) | GLA、HGRN2、RWKV-6/7 |
| 长文档 | 一次性 prefill、内存随长度 | 分块扫描 + 边界检查点 | Mamba-2 SSD、Lightning Attention-2、Samba |
| 日志/审计 | 全量落盘、查询重扫 | 线性注意力在线摘要 | Katharopoulos 2020、DeltaNet |

## 1. 逐组件：现状 → Mamba 化方案

### 1.1 KV 缓存 → 状态快照

现状：llama-server 按 `-c` 预分配 KV（App uid 下必须 `-c 8192` 压内存，见
docs/LLAMA-TUNING.md #167）；KV 约 28KB/token（f16，1.5B 估算），8k 上下文 ≈ 230MB，
占 1347MB RSS 的 ~17%；上下文每翻一倍，内存照涨一倍。

方案：换 MAMBA/MAMBA2/RWKV6 系模型后，“上下文缓存”变成每层一个状态矩阵
`h ∈ R^(d_inner×d_state)`（Mamba-1 口径；Mamba-2 为 headdim×d_state per head，需按
llama-server 日志实测）。快照 = 各层状态 + 位置 + 版本号，尺寸与 T 无关
（2.8B 级模型约几十 MB/会话，估算）；每 token 更新是一次数据依赖的 rank-1 状态更新。
收益：内存 O(1)；`-c` 可放开到 32k+；slot 迁移/进程重启 = 载入快照（NVMe 160MB/s 下 <1s）。

### 1.2 前缀缓存 → 压缩状态复用

现状：同一 729-token system prompt 第二问 4245→206ms（20.6×），机制是 slot 级
整份 KV 前缀复用；代价是缓存按 token 线性增长，且只在“完全同前缀”时命中。

方案：SSM 侧用**状态传递（state passing）**：前缀只跑一遍，存 h_T（O(1)）而非 T 个
K/V；新请求以 h_T 起跑，等价于前缀缓存但存储与长度无关；长历史压成 state +
新内容正常续写。Transformer 侧保留现有 slot 缓存做“精确前缀嫁接”路径，双轨 A/B。
收益：二次请求 TTFT 压到 ≈1 个 decode 步长；8k 上下文的“缓存”从 ~230MB(KV) 降到
≤64MB(状态)，压缩率 ≥3×（验收指标，见 §5-8）。

### 1.3 agent 多轮记忆 → recurrent state

现状：server/memory-store.mjs 三层 core/recall/archival + BM25/CJK 二元组 +
256d 哈希向量余弦检索；control/aios-kernel.mjs 短期环缓冲 + 长期 JSONL（见
docs/AGENT-MEMORY.md、docs/REFERENCES.md §1.2）。检索式而非压缩式：注入 = 命中条目文本，
轮数越多检索/注入越重。

方案：在既有两层之上加**压缩层**：每会话一个定长状态 `s_t = λ ⊙ s_{t-1} + v_t k_t^T`
（线性注意力/压缩记忆式，无 softmax）；写事件 O(d²) 常数、查询 O(d) 点积。环缓冲保留
最近 K 轮原文，越界条目**先并入状态再覆盖（commit-on-evict）**；状态快照 + 位点支持
反思/重试回滚。BM25/向量检索保留，专答“精确性”问题；状态专答“聚合/趋势”问题。

### 1.4 工具调用历史 → 流式扫描摘要

现状：DSH 每轮回传全部工具调用史 + 结果，注入 token 数随轮数线性增长；语法已被
GBNF/JSON Schema 锁死（5/5），语义靠 DSH 选工具、模型只填参数（docs/LLAMA-WORKFLOW.md §6）。

方案：工具轨迹 `(tool, args, result, ok)` 转结构化 token 流，走在线扫描：
`h_t = λ_t ⊙ h_{t-1} + φ(event_t)`，每事件一个数据依赖的衰减/门控（HGRN2 式 gate 让
“旧工具结果已失效”可被选择性遗忘）。每轮只注入「环缓冲最近 k 次原文 + 从摘要状态
解码出的 ≤N token 摘要」。更新可并行：各事件的 B_t/C_t 相互独立，分块 scan 合并。
收益：历史注入从 O(H) → O(k+N) 常数（目标 ≤600 token/轮，见 §5-7）。

### 1.5 长文档 → 分块扫描

现状：长 prompt 一次性 prefill（App uid 145.9 tok/s），内存随长度线性；>8k 直接受限。

方案：chunked scan——文档切 512–2048 token 块；块内并行 scan（§3.1），块间只传状态
（Mamba-2 SSD 的块分解；Lightning Attention-2 的块内平铺 + 块间状态）；**块边界落
状态检查点**，支持随机进入（回答“第 3 块讲了什么”不必重跑前 2 块），生成可从任一
检查点续跑。Transformer 侧等价物：分块 + 块摘要链（把现有 dshago_compress 抽取式
摘要升级成可扫描链）。收益：峰值内存 O(chunk)、总时间 O(T)，可处理内存装不下的
长文档；NVMe 流式读盘与 80GB swap 做冷块换出。

### 1.6 日志/审计 → 线性注意力式在线摘要

现状：server/structured-log.js（JSONL 包装）+ control/feedback-bus.mjs（grain：
token/statement/atom/decision/field，环形缓冲批量落盘 feedback.jsonl）全量落盘、
无增量聚合，查询需重扫。

方案：每事件更新固定状态 `S ← λ·S + v_t k_t^T`，特征 φ(event) 用 256d 哈希投影
（无 embedding 依赖，与现有 256d 哈希向量同思路）；查询 = q^T S（线性注意力形式）；
按时间窗把 (窗, 状态快照) 落盘成索引段，段间按时间合并——更新可加 ⇒ 天然并行/增量。
收益：内存 O(d²) 常数（d=256 → 256KB/视图）；更新 ~64k MAC/事件（微秒级），对比
BM25 全量重索引 O(N)；1M 行日志查询从 O(N) 扫描 → O(d) 点积。

## 2. 机制：为什么状态比 KV 省（按方案对照）

- **选择性 SSM（Mamba, Gu & Dao 2023）**：离散化 `A,B,C` 由输入 x_t 生成（选择性），
  每步只更新固定状态 h_t，无历史重读 → 计算 O(T·d_inner·d_state)、内存 O(1)。
  对应 §1.1/§1.5。
- **SSD（Mamba-2, Dao & Gu 2024）**：把递推写成矩阵形式，块内用 GEMM（SIMD 友好）、
  块间传状态 → 预填并行化且状态语义不变。对应 §1.5、§3.2。
- **线性注意力（Katharopoulos et al. 2020）**：`S = Σ v_t k_t^T`，去 softmax 归一化后
  更新可加/可并 → 天然在线摘要与分段合并。对应 §1.3/§1.4/§1.6。
- **Infini-attention（Munkhdalai et al. 2024）**：local attention（精确近窗）+
  compressive memory（远期压缩）双轨——正是“环缓冲 + 状态”的原型。对应 §1.3。
- **DeltaNet（Yang et al. 2024）**：delta 规则替换 softmax 分母，去掉归一化状态、
  更新可逆（支持修正/审计纠错）。对应 §1.3/§1.6。
- **GLA（Yang et al. 2023）/ HGRN2（Qin et al. 2024）**：数据依赖门控/衰减 = 选择性遗忘，
  适合“旧工具结果失效”与长序列。对应 §1.4。
- **RWKV-6 Finch（arXiv:2404.05892）/ RWKV-7 Goose（arXiv:2503.14456）**：矩阵值状态 +
  动态递推，同一族的最小依赖实现，llama.cpp 已有 RWKV6 内核。对应 §1.1/§1.4。
- **Zamba2（Zyphra，arXiv:2411.15242）**：Mamba2:attention=1:6 混合，KV 只有同尺寸
  transformer 的 1/6，并示范跨请求 state sharing。对应 §1.2/§4。
- **Samba（arXiv:2406.07522）/ Griffin（arXiv:2402.19427）/ Jamba（AI21，arXiv:2403.19887）**：
  混合架构证据——SSM 扛长上下文、注意力层保精确召回。对应 §4 分工原则。
- **xLSTM（Beck et al. 2024）**：mLSTM 用矩阵记忆替代标量记忆、可并行 scan——矩阵状态
  与“快照+回滚”的数据结构同构。对应 §1.1/§3.3。

## 3. 数据结构与算法

### 3.1 并行前缀扫描（Blelloch / Hillis-Steele）

统一形式 `v_t = A_t ⊙ v_{t-1} + b_t`：离散化 SSM、线性注意力、RWKV 的 wkv 都归约到
这一族（minLSTM/minGRU/Mamba 同理，见 Were RNNs All We Needed?, arXiv:2410.01201）。
- Blelloch（CMU-CS-90-190, 1990）：work O(n)、depth O(log n)，两阶段，2× 内存；
- Hillis & Steele（CACM 29(12):1170–1183, 1986）：原地、实现简单，work O(n log n)。
- **本机 8 核判定**：扫描是访存绑定——L1 内顺序 scan 每元素 1 读 1 写，Blelloch 要
  log n 次往返；故 chunk ≤2k token 用顺序 scan；2k–32k 用 Hillis-Steele（免两阶段
  往返）；>32k 才用 Blelloch（work 最少）。**解码（自回归）永远是顺序递推**，scan 只
  服务预填/训练——这也是“并行 scan 收益有限”论点的可核实版本：生成路径不经过 scan。

### 3.2 分块扫描（chunked scan）

Mamba-2 SSD 的块分解：块内是矩阵乘（i8mm/dotprod GEMM 内核直接复用），块间只传
状态向量；块大小按缓存层级选（本机 L1/L2：512–2048 token，bf16）。块边界天然是
检查点/并行切分点；长文档 = 多块 + 边界状态链（§1.5）。Lightning Attention-2
（arXiv:2401.04658）的完整 T 平铺在本机无 GPU/L2 会爆缓存，故只取其“块内平铺 +
块间状态”，不平铺全长。

### 3.3 状态快照 + 增量更新（支持回滚）

结构：快照链表 `[(pos, h_pos, hash)]` + delta journal（每步记录 token 与 B_t/C_t/A_t
参数）。回滚 = 载入最近快照 + 顺序重放 ≤k 条 delta。选择性 SSM 的 A_t 依赖 x_t，
递推**不可逆**（不能由 h_t 直接反推 h_{t-1}），所以必须留 journal 而非只存快照；
DeltaNet 的 delta 规则是例外（可逆更新，见 §2），日志审计场景优先用它。
磁盘账本：快照几十 MB/会话；journal 按 4KB 页批量刷盘（对齐 NVMe 4 路并行 220MB/s）。
用途：工具失败回滚、反思重试、slot 进程重启恢复（替代现有 slot-save KV 的磁盘形态）。

### 3.4 环形缓冲对话记忆

`ring[K]` 每格 = (轮次, 原文, 状态位点)；写满时 commit-on-evict（并入长期状态后覆盖）；
“回滚到第 i 轮” = 载入位点状态 + 重放 ≤K 轮原文。映射到现有组件：环缓冲 = 原文
（精确层，aios-kernel 已有）、JSONL = 事实（检索层，memory-store 已有）、recurrent
state = 压缩层（新增）。成本：K=8 轮 × ~2k token ≈ 16k token ≈ 数十 KB，可忽略。

### 3.5 稀疏选择扫描的 CPU 向量化要点（无 GPU）

1. 投影层（x→B,C,Δ）是**数据无关 GEMM** → i8mm/dotprod 内核（与 transformer 同收益）；
2. 离散化/softplus/gate 是逐元素 op → SVE2 256 位一次 8×fp32 或 16×bf16；
3. 状态更新 = 每通道 rank-1 外积 + 对角衰减 FMA：**d_state 个通道间并行、步间串行**
   （选择性 A_t 带来数据依赖）——这是扫描在 CPU 上的并行度上限；
4. 多 slot/会话**批量**共享投影 GEMM（batch 维），摊销权重读取、权重常驻 L2、
   状态矩阵按 slot 落 L2/内存——无 GPU 下提升 decode 利用率的主要手段；
5. 数值：状态累积 fp32、输入输出 bf16；勿把 16 维小矩阵硬塞 SIMD 宽度，按 d_inner
   分组批量处理；
6. 起点：llama.cpp 的 GGML SSM 内核已覆盖 MAMBA/MAMBA2/RWKV6，先基准再手写，不造轮子。

## 4. 混合模型路由：Mamba 系 vs Transformer

原则：SSM/线性注意力换**上下文长度与内存**，transformer 换**精确召回与语义质量**，
两者分工而非替代（Samba/Griffin/Jamba/Zamba2 在单模型内也按此分工）。

候选模型（HF 已有 checkpoint；本构建已验证 MAMBA/MAMBA2/JAMBA/RWKV6 架构）：
- mamba-1.4b / mamba-2.8b（state-spaces，2.8b f16=11.1GB → Q4 ≈1.7GB 估算）：长上下文 worker；
- Falcon-Mamba-7B（TII，arXiv:2410.05355，Q4 ≈4.2GB 估算）：专用档（关 transformer
  主服务腾内存，或 80GB swap 兜底）；
- RWKV-6 World 1.6B Q4 ≈1GB：备选；Zamba2-1.2B/2.7B（Mamba2:attn=1:6，KV ÷6）：
  单模型双路候选（需确认本构建是否含 ZAMBA 架构）；Jamba 1.5 Mini（12B 活跃）不部署。

路由规则（规则表，不调 LLM，决策目标 <5ms）：

| 场景 | 上下文 | 选择 | 理由 |
|---|---|---|---|
| DSH 主对话/工具调用（GBNF/JSON Schema） | <4k | transformer 1.5B（现状不变） | 语义已实测（5/5 语法、DSH 选工具） |
| 长文档摘要/扫描 | 8k–128k | Mamba 系分块扫描 | 常量内存、O(T) 时间 |
| 无限流（日志/监控/审计） | ∞ | 在线状态机（不经 LLM） | O(1)/事件 |
| 精确回忆/引用（“第 N 轮原话”） | 任意 | transformer 窗口 + BM25/256d 检索 | 状态有损（§6-2） |
| RSS 超阈值降级（watchdog 连 2 次） | – | 0.5B transformer 或 mamba-1.4b | 沿用 #173/#179 链路 |
| 长会话历史压缩 | 累计 10k+ | recurrent state + 环缓冲（辅助层） | 注入预算恒定 |

联动：路由结果写入 cgroup v1 memory 限额 + swap 策略（冷状态/冷块换出到 80GB swap）。

## 5. 实现顺序（10 步）

| # | 步骤 | 依赖 | 成本（人时/内存） | 验收指标（可测量） |
|---|---|---|---|---|
| 1 | 基线度量 | – | 4h / 0 | 输出 KV/上下文曲线（-c 2048/4096/8192 的 KV MB 与 RSS）、10 轮会话前缀缓存命中率、工具历史注入 token 增长曲线 |
| 2 | Mamba smoke | 1 | 8h / +1.8GB 峰值 | mamba-2.8b GGUF 跑通：decode ≥15 tok/s、prefill ≥80 tok/s（8 核，按 1.5B 的 42.7/145.9 折算阈值）；打印状态尺寸 MB/会话 |
| 3 | StateCache 抽象（快照+回滚+journal） | 2 | 16h / 状态 ≤64MB/会话 | 100 轮会话状态恢复后续写输出与不中断一致（100%）；回滚 3 步 ≤50ms；快照落盘/载入 ≤1s |
| 4 | 长文档分块扫描管线 | 3 | 12h / 峰值 ≤1GB | 64k token 文档：峰值内存增量 ≤0.5GB、TTFT ≤3s、块边界随机进入 ≤500ms |
| 5 | 日志在线摘要器 | –（与 2–4 并行） | 8h / ≤10MB | 1M 行日志：更新 p50 ≤10µs/行、查询 p50 ≤1ms、状态 ≤1MB；top-k 召回 ≥ BM25 的 90%（评测集） |
| 6 | agent 记忆 recurrent 层 | 3, 5 | 12h / ≤20MB | 多轮注入 tokens −70%；20 轮后事实保留率 ≥ 检索式基线（50 条事实评测集）；commit-on-evict 零丢失 |
| 7 | 工具历史流式摘要 | 6 | 8h / ≤5MB | 每轮注入 ≤ 环缓冲 k + 摘要 N ≤600 token（现为全量 O(H)）；工具选对率不降（oneOf 评测 ≥4/10 基线） |
| 8 | 前缀缓存→状态复用 A/B | 2, 3 | 8h / 状态 ≤64MB | 二次请求 TTFT ≤50ms（对齐现有 49ms）；8k 上下文缓存 ~230MB(KV) → ≤64MB(状态)，压缩率 ≥3× |
| 9 | 混合路由 + cgroup 联动 | 3, 4, 7, 8 | 12h / +50MB | 路由决策 p99 ≤5ms；50 条混合任务 A/B：成功率 ≥ 纯 transformer 基线、内存峰值 −30%；watchdog 降级 e2e 通过 |
| 10 | 全量验收 + 回归 + 文档 | 9 | 8h / – | scripts/check-control-api.mjs 与回归 100% pass；decode/prefill 回归 <5%；本文档按实测数字更新为执行报告 |

## 6. 不成立的边界（为什么不能 Mamba 化）

1. **权重不可迁移**：Qwen/R1-Distill 是 softmax 注意力权重，无法“转成”Mamba；
   SSM 化必须换开源 checkpoint，且 1.5B transformer 上已实测的 GBNF 5/5、oneOf 4/10
   语义数据全部要重测。无 GPU/NPU ⇒ 无训练/蒸馏路径（包括 Toolformer 式工具化改造）。
2. **精确随机访问不成立**：SSM 状态容量有界（The Illusion of State in State-Space
   Models, arXiv:2404.08819：d 维状态只编码 poly(d) 信息，形式语言能力受限；RWKV-7
   声称到正则语言，仍弱于注意力的逐 token 检索）。“第 N 轮原话”“远距离逐字复制”
   必须走注意力窗口或检索，纯状态必然答错。
3. **前缀缓存语义不可完全替代**：KV 前缀缓存支持**任意前缀嫁接**（历史子串重组）；
   状态只能“续写”，不能拼接两个会话的状态。精确复用路径保留 transformer slot 缓存，
   状态复用只覆盖“同一会话续写”（Zamba2 state sharing 同理）。
4. **约束解码不解决语义**：GBNF/JSON Schema 是 logits 掩码，Mamba 上同样可行，但
   “工具选对率 4/10、自修复 1/5→3/5”是模型语义能力——换 Mamba 小模型后语义底线未知，
   主工具路径不换模型，Mamba 只做长上下文/摘要旁路。
5. **投机解码跨架构不成立**：草稿与主模型必须同 tokenizer/同分布；0.5B Qwen 草稿
   不能服务 Mamba 主模型（既有 +4% 收益仅限 transformer 对）。
6. **审计原始记录不可替代**：在线摘要是**有损索引**，取证/合规需要 append-only 原始
   JSONL；摘要只做查询加速层，不得作为唯一存储。
7. **vendor 层不 patch**：DSH 上游 prompt 缓存/slot 管理在 vendor 内（docs/AGENT-MEMORY.md
   #65 既有结论：壳层不可控）；全部改造落在 server/ 壳层 + llama-server 参数 + 模型替换。
8. **伪常量状态不算**：GQA/MQA（Ainslie et al. 2023）、滑窗注意力只是 O(T) 的常数
   系数压缩，不是 O(1) 状态，不计入“Mamba 化”，只作 transformer 侧过渡优化。
9. **RWKV-7 等新架构**：本构建仅含 MAMBA/MAMBA2/JAMBA/RWKV6；RWKV-7（Goose，声称
   状态追踪/正则语言）只作设计参考，落地需升级 llama.cpp 构建（成本另计，不进 10 步）。

## 7. 引用清单（全部已核实）

- Mamba: Gu & Dao, "Mamba: Linear-Time Sequence Modeling with Selective State Spaces", arXiv:2312.00752, 2023
- Mamba-2/SSD: Dao & Gu, "Transformers are SSMs: Generalized Models and Efficient Algorithms Through Structured State Space Duality", arXiv:2405.21060, 2024
- Jamba: Lieber et al. (AI21), "Jamba: A Hybrid Transformer-Mamba Language Model", arXiv:2403.19887 (ICLR 2025)
- Zamba2: Zyphra, "The Zamba2 Suite: Technical Report", arXiv:2411.15242, 2024
- RWKV-6: Peng et al., "Eagle and Finch: RWKV with Matrix-Valued States and Dynamic Recurrence", arXiv:2404.05892, 2024
- RWKV-7: "RWKV-7 'Goose' with Expressive Dynamic State Evolution", arXiv:2503.14456, 2025
- HGRN2: Qin et al., "HGRN2: Gated Linear RNNs with State Expansion", arXiv:2404.07904, 2024
- GLA: Yang et al., "Gated Linear Attention Transformers with Hardware-Efficient Training", arXiv:2312.06635, 2023
- xLSTM: Beck et al., "xLSTM: Extended Long Short-Term Memory", arXiv:2405.04517, 2024
- Griffin: De et al. (DeepMind), "Griffin: Mixing Gated Linear Recurrences with Local Attention for Efficient Language Models", arXiv:2402.19427, 2024
- Samba: Ren et al. (Microsoft), "Samba: Simple Hybrid State Space Models for Efficient Unlimited Context Language Modeling", arXiv:2406.07522, 2024
- Falcon Mamba: Zuo et al. (TII), "Falcon Mamba: The First Competitive Attention-free 7B Language Model", arXiv:2410.05355, 2024
- 线性注意力: Katharopoulos et al., "Transformers are RNNs: Fast Autoregressive Transformers with Linear Attention", arXiv:2006.16236, 2020
- DeltaNet: Yang et al., "Parallelizing Linear Transformers with the Delta Rule over Sequence Length", arXiv:2406.06484, 2024
- Gated DeltaNet: arXiv:2412.06464, 2024
- Lightning Attention-2: Qin et al., "Lightning Attention-2: A Free Lunch for Handling Unlimited Sequence Lengths in Large Language Models", arXiv:2401.04658, 2024
- Infini-attention: Munkhdalai et al., "Leave No Context Behind: Efficient Infinite Context Transformers with Infini-attention", arXiv:2404.07143, 2024
- Blelloch, "Prefix Sums and Their Applications", CMU-CS-90-190, 1990
- Hillis & Steele, "Data Parallel Algorithms", CACM 29(12):1170–1183, 1986
- Feng et al., "Were RNNs All We Needed?", arXiv:2410.01201, 2024
- Merrill, Petty, Sabharwal, "The Illusion of State in State-Space Models", arXiv:2404.08819, 2024
- GQA: Ainslie et al., "GQA: Training Generalized Multi-Query Transformer Models from Multi-Head Checkpoints", arXiv:2305.13245, 2023
- vLLM: Kwon et al., PagedAttention (SOSP 2023), arXiv:2309.06180
- SGLang: Zheng et al., "Efficiently Programming Large Language Models using SGLang", arXiv:2312.07104, 2024
- 本库既有：docs/LLAMA-TUNING.md、docs/LLAMA-WORKFLOW.md、docs/AGENT-MEMORY.md、docs/REFERENCES.md（仅引用，不改动）
