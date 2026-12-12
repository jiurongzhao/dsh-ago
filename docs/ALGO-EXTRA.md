# 云手机 CPU 推理：数据结构与算法再压榨清单（ALGO-EXTRA）

> 范围：纯 CPU、8 在线核 3.0GHz（i8mm/dotprod/bf16/sve2）、8GB RAM、ext4 NVMe（顺序 ~160MB/s、4 路 220MB/s）。
> 基线（真机，见 [LLAMA-TUNING.md](LLAMA-TUNING.md)、[LLAMA-WORKFLOW.md](LLAMA-WORKFLOW.md)）：decode 44.6 tok/s（自由文本）、
> **21.4–23.1 tok/s（JSON Schema/GBNF 约束，税 25–30%）**；prefill 145–192 tok/s；TTFT 210ms（冷）/49ms（前缀命中）；
> 投机（0.5B 草稿）+4%。口径：只提**不训练、不要 GPU** 的项；参考只列真实论文/项目；收益保守；成本 L/M/H≈<2天/<1周/>1周。
> 排除（训练/GPU 线）：Mamba 化重训、Medusa/EAGLE 草稿头、GQA uptraining、CALM 早退头、LayerSkip、BitNet、QuaRot/AWQ/GPTQ 校准。
> 已有能力不重复立项：single-flight（server/single-flight.js）、slot 前缀缓存、看门狗/降级、mmix、dio、t6。

## 总览

| ID | 名称 | 复杂度 | 成本 | 保守收益 |
|---|---|---|---|---|
| A1 | 每状态词表位集掩码（预计算+NEON） | O(V/64)/token | L | 约束 decode +15~30% |
| A2 | Bloom 预筛+位集两级过滤 | O(V)+O(k') | L | 约束路径 +5~10% |
| A3 | GBNF 懒子集构造→DFA | O(1) 摊销/转移 | M | 复杂文法 +5~15% |
| A4 | 语法掩码跨请求缓存 | O(1) 命中 | L | 约束首 token −10~30% |
| B1 | top-k quickselect（Floyd-Rivest） | O(V) vs O(V log k) | L | decode +1~2% |
| B2 | softmax+温度+top-k 单遍融合 | O(V) 单遍 | L | decode +1~3% |
| B3 | η-sampling 尾部截断 | O(V') | L | decode +1~3% |
| B4 | 约束掩码先于 softmax | O(V/64+|M|) | L | 约束 decode +8~15% |
| C1 | chunked prefill 部分和缓存（内 #165） | O(L·ub) | M | 长 prompt prefill +30~60% |
| C2 | Blelloch 前缀扫描并行合并 | O(log n) 深度 | M | 合并阶段 +10~20% |
| C3 | KV 快照增量（watermark） | O(Δ) 写 | L | 快照 I/O −80% |
| C4 | H2O/TOVA 驱逐+attention sink | O(1)/token | M | 同内存上下文 2× |
| C5 | KV 量化 KIVI（tuning-free 2bit） | O(1)/head | L | KV 内存 −50~75% |
| D1 | 核对/同步 i8mm+SVE 内核 | — | L | prefill +5~15%（若未命中） |
| D2 | 权重重打包（32B 对齐块） | O(N) 一次性 | M | prefill +3~8% |
| D3 | 按列转置 Q8 反量化缓存 | O(N) 一次性 | L | decode +3~8% |
| D4 | 启动微基准选内核/块因子 | O(1) | L | 稳定 +2~5% |
| E1 | n-gram trie+最长前缀匹配 lookup | O(n)/步 | L | 结构化路径 +20~50% |
| E2 | 接受率自适应草稿长度 | O(1)/步 | L | 较固定长度 +5~15% |
| E3 | 草稿 KV 隔离复用（seq 级） | O(1)/token | M | decode +2~6% |
| E4 | grammar 掩码作用于草稿 | O(V/64)/步 | L | 约束+投机 +10~20% |
| F1 | 小根堆 SJF/SRTF 请求队列 | O(log n) | L | 突发平均 TTFT −20~40% |
| F2 | LRU slot+最长前缀匹配 | O(L) | M | 缓存命中率↑ |
| F3 | 前缀树（radix）共享 KV | O(L)/请求 | M | 同前缀 prefill −50~100% |
| F4 | 抢占式调度（seq 存档恢复） | O(Δ)/切换 | M | P99 抖动↓ |
| G1 | zram 空闲页压缩（前提：内核模块） | O(页) | H | 有效内存 +200~500MB |
| G2 | 状态序列化增量+环形缓冲 | O(Δ) 写 | L | 快照 I/O −80% |
| G3 | KV 环形缓冲 rolling window | O(1)/token | M | 长会话内存封顶 |
| H1 | dio 顺序预读+启动重叠 | O(N) | L | 冷启动 −10~20% |
| H2 | 层间权重双缓冲预取流水线 | O(1)/层 | M | decode +2~5% |
| H3 | Rabin-Karp 滚动哈希前缀索引 | O(L)/查找 | L | 缓存查找加速 |

---

## 1. 约束解码加速（目标：把 25–30% 的税压到 ≤10%）

现状：src/llama-grammar.cpp 的 `llama_grammar_advance_stack` 逐 token 做 UTF-8 解码+栈推进，
`llama_grammar_apply_impl`（:1680）对 151936 词表全量走一遍。
### A1 · 每状态词表位集掩码（预计算 + NEON 交集）
- 机制：语法自动机每个可达状态在编译期/首次命中时展开成 128k-bit 位集（151936→18.6KB/状态，LRU 控常驻），
  采样时位集 AND+popcount 扫描，替代逐 token 走栈。参考：llguidance（guidance-ai/llguidance，128k 位集掩码）；
  XGrammar（MLSys 2025）；RESTRICT（Beurer-Kellner et al., ICML 2024，预计算词表掩码）。
- 复杂度：O(V/64) 位运算+O(k') 扫描 vs 现状 O(V·(UTF-8+栈推进)) · 成本 L · 收益：约束 decode 21.4→26~28 tok/s（税 30%→~10%）。
- 实现点：src/llama-grammar.cpp（apply_impl/advance_stack）+ common/grammar-parser.cpp 编译期状态枚举。
- 验收：同一 5-prompt JSON Schema 基准 decode ≥26 tok/s，schema 合法率保持 5/5。
### A2 · Bloom 预筛 + 位集两级过滤
- 机制：候选集大的状态先用 3~4 哈希 Bloom filter 把 151k token 预筛成几千候选，再对存活者精确 accept；
  1% 假阳率由第二级兜底（语义不变）。参考：Bloom（CACM 1970）；RESTRICT 掩码预筛；
  ANTLR4 自动机编译（Parr & Fisher, PLDI 2011）。
- 复杂度：O(V) 哈希探针+O(k') 精确验证（k'≈V/20）· 成本 L · 收益：大 schema（oneOf 工具集）+5~10%。
- 实现点：src/llama-grammar.cpp apply_impl 前插 bloom 预筛层，bitset 命中缓存。
- 验收：oneOf schema 基准 decode ≥+5%，输出与无 Bloom 版本逐 token 一致。
### A3 · GBNF 编译成 DFA（懒子集构造）
- 机制：GBNF 规则图按 NFA→DFA 子集构造编译成确定性转移表；状态爆炸用**懒构造+掩码缓存**控制
  （只物化走过的状态）。参考：Thompson（CACM 1968）；XGrammar adaptive token mask cache（MLSys 2025）。
- 复杂度：每 token O(1) 转移（懒物化均摊），最坏状态膨胀时回退走栈 · 成本 M · 收益：嵌套/大枚举文法 +5~15%。
- 实现点：common/grammar-parser.cpp 编译产物加 DFA 视图；src/llama-grammar.cpp 运行时双路径。
- 验收：dsh-tool.gbnf 全工具集状态数 <10k，decode 不慢于 A1 方案。
### A4 · 语法编译产物跨请求缓存
- 机制：以（grammar 哈希, 状态 id）为键跨 slot/请求共享 A1 位集与 DFA 转移表；DSH 工具 schema
  由 schema-gen.mjs 自动生成，同 schema 复用率高。参考：vLLM structured outputs 编译 FSM 缓存（vllm-project/vllm）；
  XGrammar persistent context。
- 复杂度：命中 O(1) · 成本 L · 收益：约束请求首 token 延迟 −10~30%（省重复编译）。
- 实现点：tools/server/server-context.cpp per-request grammar 创建处加进程级 LRU（键=schema 哈希）。
- 验收：连续 20 个同 schema 请求，第 2 个起 grammar 构建打点 ≈0。

## 2. 采样与词表
### B1 · top-k 用 quickselect（Floyd-Rivest）
- 机制：现用 std::partial_sort（O(V log k) 次比较+搬运 12B 结构体）；换 Floyd-Rivest quickselect+一次分区，
  期望 O(V) 且只动前 k 个元素。参考：Hoare（CACM 1961）；Floyd & Rivest（CACM 1975）。
- 复杂度：O(V) 期望 vs O(V log k)，k=40、V=151936 · 成本 L · 收益：decode +1~2%（采样占 decode 2~4%）。
- 实现点：src/llama-sampler.cpp `llama_token_data_array_partial_sort` 系函数。
- 验收：/llm/bench n=64 decode ≥+1%，top-k=40 输出与 partial_sort 版 diff 为空（同 tie-break）。
### B2 · softmax+温度+top-k 单遍融合
- 机制：温度除法并入 exp 指数（exp((x−max)/T)），在线归一化一遍求 max/sum，top-k 候选收集同遍完成。
  参考：Milakov & Gimelshein（NeurIPS 2018 online normalizer）；Dao et al.（Flash-Decoding, 2023）。
- 复杂度：O(V) 单遍（现状约 3 遍）· 成本 L · 收益：decode +1~3%。
- 实现点：src/llama-sampler.cpp 合并 softmax 与 top_k_top_p 为融合采样器。
- 验收：decode ≥45 tok/s，抽样分布与两遍版 KL<1e-6。
### B3 · η-sampling 尾部截断
- 机制：softmax 前把低于 min(η, √熵期望) 概率的尾部剪掉，排序域从 151k 缩到几百，抑制长尾噪声。
  参考：Hewitt et al.（EMNLP 2022, Truncation Sampling as Language Model Desmoothing）。
- 复杂度：O(V') 代替 O(V)，V'≈k · 成本 L · 收益：decode +1~3%。
- 实现点：src/llama-sampler.cpp 新采样器，与 B2 单遍扫描共用。
- 验收：工具调用合法率不回退（5/5 基准），decode ≥+1%。
### B4 · 约束掩码先于 softmax
- 机制：A1 位集直接作用在原始 logits 上，softmax 只对掩码内子集归一化（结构化输出时子集通常几十~几百），
  替代现状「全表 softmax 再掩码」。参考：RESTRICT（ICML 2024 logit 掩码前置）；llguidance masked choice。
- 复杂度：O(V/64+|M|log|M|) 代替 O(V log V) · 成本 L · 收益：约束 decode +8~15%（A1+B4 合计目标 21.4→27~30）。
- 实现点：src/llama-sampler.cpp 采样器链序调整（grammar 位集→融合 softmax→top-k）。
- 验收：约束基准 decode ≥27 tok/s 且合法率不变。

## 3. KV 状态（压缩 / 快照 / 分块扫描）
### C1 · chunked prefill 部分和缓存（仓库内 #165，见 OPTIMIZATION-200）
- 机制：长 prompt 按 ubatch 分块 prefill 时，注意力现对每个新块重算全历史 KQV（O(L²/ub)）；改为每行保存
  运行中的 (max, sumexp) 部分和，新块只增量更新。参考：Sarathi（Agrawal et al., OSDI 2024）；
  Flash-Decoding（Dao et al., 2023）。
- 复杂度：每块 O(L) 增量 vs O(L²/ub)；部分和内存 O(L) 浮点对 · 成本 M · 收益：4k+ 提示词 prefill +30~60%。
- 实现点：src/llama-context.cpp ubatch 循环 + llama-arch 注意力构建，新增 partial KV 缓冲。
- 验收：pp 4096 提升 ≥30%，输出与全量重算逐 token 一致。
### C2 · Blelloch 前缀扫描并行合并 chunk
- 机制：C1 的部分和合并本质是块级前缀和；Blelloch 两趟扫描（up/down-sweep）把 8 块合并并行化到 8 线程。
  参考：Blelloch（CMU TR, 1990, Prefix Sums and Their Applications）。
- 复杂度：O(n) 工作 / O(log n) 深度 · 成本 M · 收益：长 prompt 合并阶段 +10~20%（与 C1 叠加）。
- 实现点：src/llama-context.cpp 块合并处换 work-stealing 前缀扫描。
- 验收：pp 4096 在 -t 8 下较 -t 6 出现超线性提升（prefill 对线程敏感，见 LLAMA-TUNING）。
### C3 · KV 快照增量（watermark + append-only）
- 机制：slot 存档由全量写改为按 token 位置 watermark 只追加新 cell，文件尾索引 O(1) 定位，崩溃从最近
  完整检查点+增量日志恢复。参考：上游 checkpoint 驱逐 PR #25472（真实）；PagedAttention swap（Kwon et al., SOSP 2023）。
- 复杂度：O(Δ) 写 vs O(L) · 成本 L · 收益：快照 I/O −80%，高频 checkpoint 变可行。
- 实现点：tools/server/server-context.cpp slot-save + src/llama-kv-cache.cpp cell 序列化。
- 验收：128 轮对话快照只增 Δ，恢复后 decode 输出一致。
### C4 · H2O/TOVA 驱逐 + attention sink
- 机制：上下文写满时保留「前 4 个 sink token+注意力重击 token」，驱逐其余；不训练，只复用每步已算好的
  注意力分数做 O(1) 记账。参考：StreamingLLM（Xiao et al., ICLR 2024）；H2O（Zhang et al., NeurIPS 2023）；
  TOVA（Oren et al., NAACL 2024）。
- 复杂度：O(1)/token 记账 · 成本 M · 收益：同 RAM 有效上下文 ~2×，decode 不变。
- 实现点：src/llama-kv-cache.cpp 驱逐策略（seq_rm/shift 之上加评分器）。
- 验收：8k 预算跑 16k 多轮工具调用对话，任务成功率不回退。
### C5 · KV 量化（KIVI 2bit，tuning-free）
- 机制：KV 按 token/通道非对称 2bit 量化；本机 dotprod/i8mm 可把反量化压进注意力乘法。
  参考：KIVI（Liu et al., ICML 2024）；llama.cpp `--cache-type-k/v`（q8_0 已验证）。
- 复杂度：O(1)/head 反量化；内存 1/8 · 成本 L · 收益：KV 内存 −50~75%，decode −0~3%。
- 实现点：src/llama-kv-cache.cpp 类型参数 + ggml-cpu 注意力解量化路径。
- 验收：-c 8192 RSS 降 ≥400MB，PPL/工具合法率不回退。
- 附注：Mamba 化需重训（排除项）；tuning-free 压缩只有 C4/C5 两条。

## 4. 量化内核（i8mm / bitpack / 转置）
### D1 · 核对并同步 i8mm+SVE 内核到锁定构建
- 机制：上游 ggml/src/ggml-cpu/arch/arm/quants.c 已有 vmmlaq_s32（i8mm）与 svmmla（SVE 128/256）路径；
  核对锁定构建（CI 默认 b7000、GGML_CPU_ARM_ARCH=armv8.6-a+dotprod+i8mm）是否真命中，未命中则同步+修检测。
  参考：上游 llama.cpp；XNNPACK（github.com/google/XNNPACK）i8mm/SVE GEMM。
- 复杂度：内核替换 · 成本 L · 收益：若 Q4_K 未走 i8mm，prefill +5~15%、decode +0~5%；已走则 0（先半天验证）。
- 实现点：.github/workflows/llama-build.yml 产物 + 真机 simpleperf 确认 SMMLA 占比。
- 验收：热循环含 vmmlaq_s32，pp128 ≥ ×1.05 或确认已最优。
### D2 · 权重重打包（32B 对齐块布局）
- 机制：量化权重按 SMMLA 需要的 32B 块重排（K 维连续、块对齐），消除内核内跨行取数；上游有 repack.cpp，
  核对 ARM 侧是否启用。参考：BLIS packing（Van Zee & van de Geijn, ACM TOMS 2015）；
  gemmlowp（github.com/google/gemmlowp）。
- 复杂度：O(N) 一次性（1.1GB≈2s）· 成本 M · 收益：prefill +3~8%。
- 实现点：ggml/src/ggml-cpu/repack.cpp + 加载路径。
- 验收：pp128 ≥+3%，启动增加 ≤3s。
### D3 · 按列转置的 Q8 反量化缓存（GEMV 友好）
- 机制：decode 是 GEMV，权重静态；attn Q8 权重按列主序反量化重排后常驻，点积沿 cache line 顺序取数，
  省每 token 重复反量化。参考：Goto & van de Geijn（ACM TOMS 2008，packing 与内存层级）。
- 复杂度：O(N) 一次性 → 每 token 取数局部性 · 成本 L · 收益：decode +3~8%（内存带宽紧张，收益集中）。
- 实现点：ggml-cpu 量化点积前加静态重排缓冲（attn 四组投影优先）。
- 验收：tg64 ≥×1.03，RSS 增量 ≤80MB。
### D4 · 启动时微基准选内核/块因子
- 机制：启动跑 50ms 级微基准（块因子×内核变体）自动选最优并写配置，同机型可持久化跳过。
  参考：XNNPACK 运行时 kernel 选择（Android 量产实践）。
- 复杂度：O(1) 一次性 · 成本 L · 收益：跨构建/微架构抖动下稳定 +2~5%。
- 实现点：ggml-cpu 初始化钩子 + server 启动参数。
- 验收：连续 5 次启动选型一致，bench 方差减小。

## 5. 投机解码（trie / 自适应 / KV 复用）
### E1 · n-gram trie + 最长前缀匹配（prompt lookup）
- 机制：把 llama-lookup 的 n-gram 缓存（std::map<向量>）换 trie，最长前缀匹配一步 O(n)；配合
  lookup-create/lookup-merge 把工具调用历史预建进词典（DSH 工具 JSON 高度重复）。
  参考：prompt-lookup-decoding（github.com/apoorvumang/prompt-lookup-decoding）；Fu et al.（2024, arXiv:2402.02057）。
- 复杂度：O(n)/步 vs O(n log M) · 成本 L · 收益：结构化/重复路径 +20~50%（1.2~1.5×）；自由文本≈0。
- 实现点：examples/lookup/lookup.cpp + lookup-create.cpp 缓存结构。
- 验收：DSH 真实工具轨迹，结构化请求 decode ≥+20%。
### E2 · 接受率自适应草稿长度
- 机制：滑窗统计接受率，按 Leviathan 最优长度公式动态调草稿步数（低则缩短省算力，高则放长）。
  参考：Leviathan et al.（ICML 2023）；Sequoia（Chen et al., 2024, arXiv:2402.12374）。
- 复杂度：O(1)/步 · 成本 L · 收益：较固定长度 +5~15%。
- 实现点：llama_lookahead / common/speculative.cpp 参数循环。
- 验收：同基准 decode ≥44.7×1.05。
### E3 · 草稿 KV 隔离复用
- 机制：草稿与主模型共用 KV 导致草稿前缀反复重算；给草稿独立 seq（llama_kv_cache_seq_rm/cp 级），
  验证阶段才合并。参考：SpecInfer（Miao et al., NeurIPS 2024，树状验证与 KV 复用）。
- 复杂度：O(1)/token seq 操作 · 成本 M · 收益：decode +2~6%。
- 实现点：common/speculative.cpp 批构造 + src/llama-kv-cache.cpp seq 管理。
- 验收：投机路径 decode ≥+2%，RSS 增量 ≤50MB。
### E4 · grammar 掩码作用于草稿（约束+投机合流）
- 机制：A1 位集同步喂给草稿采样，草稿只产合法 token → 接受率大幅上升；把「+4% 投机」与「−30% 约束税」
  合流为净正的关键项。参考：vLLM guided decoding × speculative 组合（项目实装）；RESTRICT（ICML 2024）。
- 复杂度：O(V/64)/步 · 成本 L · 收益：约束+投机路径 +10~20%。
- 实现点：common/speculative.cpp 草稿采样器接入 grammar 位集（复用 A1 结构）。
- 验收：JSON Schema 基准：约束 21.4 → 约束+投机 ≥24 tok/s。

## 6. 服务层（队列 / slot / 前缀共享）
### F1 · 小根堆 SJF/SRTF 请求队列
- 机制：请求队列用小根堆按（预估长度, 到达时间）排序，短请求优先；single-flight 已挡同 prompt 并发，此项管异质请求。
  参考：Fairness in Serving LLMs（Sheng et al., OSDI 2024）；Orca（Yu et al., OSDI 2022）。
- 复杂度：O(log n)/入队 · 成本 L · 收益：多请求突发平均 TTFT −20~40%。
- 实现点：上游 tools/server/server-queue.cpp 优先级键 + 本仓库 server/start.js 策略。
- 验收：8 并发混合压测，平均 TTFT 降 ≥20%。
### F2 · LRU slot + 最长前缀匹配
- 机制：slot 选择从「同 prompt 精确复用」升级为「与所有缓存 slot 最长前缀匹配后取 LRU」，命中后只 prefill 增量。
  参考：SGLang RadixAttention（Zheng et al., NeurIPS 2024）；Prompt Cache（Gim et al., 2023, arXiv:2311.04934）。
- 复杂度：O(L)/查找（可借 H3 索引）· 成本 M · 收益：712/729 基线 → 前缀错位场景（工具清单变化）也大部分命中。
- 实现点：tools/server/server-context.cpp prompt cache 匹配逻辑。
- 验收：改 schema 但 system prompt 不变时缓存命中 ≥90%。
### F3 · 前缀树（radix）共享 KV
- 机制：slot 的 KV 组织成 radix 树，同前缀只存一份，llama_kv_cache_seq_cp 物化分支（DSH 所有请求共享
  system prompt+工具 schema 前缀）。参考：SGLang RadixAttention（NeurIPS 2024）；
  Hydragen（Juravsky et al., ICLR 2025）。
- 复杂度：O(L)/请求 · 成本 M · 收益：同前缀并行 prefill 成本 −50~100%。
- 实现点：src/llama-kv-cache.cpp seq 视图 + tools/server slot 管理。
- 验收：4 个同前缀并发请求，TTFT 接近单请求（除增量 prefill 外无重算）。
### F4 · 抢占式调度（SRTF + seq 存档恢复）
- 机制：长生成允许被短请求抢占：当前 seq 存档（借 C3 增量快照）→ 处理短请求 → 恢复，恢复成本=增量 KV 重读。
  参考：Fairness in Serving LLMs（OSDI 2024）；llama.cpp seq 存取能力（已有）。
- 复杂度：O(Δ)/切换 · 成本 M · 收益：长请求拖尾不再阻塞短请求，P99 TTFT 抖动显著下降。
- 实现点：tools/server/server-queue.cpp 抢占钩子 + server-context.cpp 存档恢复。
- 验收：1×4k 长生成+4×短问答并发，短问答 P99 ≤2×单独时延。

## 7. 内存（压缩 / 增量序列化 / 环形）
### G1 · zram 空闲页压缩（有前提）
- 机制：KV 快照、草稿模型权重（491MB）等低频页放 zram 压缩内存。**前提**：真机探测 modprobe zram 失败
  （见 ALPINE-DEEP-OPTIMIZE.md:308），需内核带 zram 或换 zswap——先做可行性确认，不可行即关闭。
  参考：内核 Documentation/admin-guide/blockdev/zram.rst；Android 官方 zram 配置文档。
- 复杂度：O(页)/迁移 · 成本 H · 收益：有效内存 +200~500MB（双模型同驻更稳）。
- 实现点：内核模块/配置 + 冷集 madvise 进压缩 swap。
- 验收：双模型同跑无 LMK，草稿常驻时 RSS 不涨。
### G2 · 状态序列化增量 + 环形缓冲
- 机制：与 C3 同源，落盘用固定大小环形文件+增量记录+周期性压缩合并（log compaction）。
  参考：上游 checkpoint 机制 PR #25472（真实）。
- 复杂度：O(Δ) 写；空间 O(上限) · 成本 L · 收益：快照 I/O −80% 且落盘有上界。
- 实现点：tools/server/server-context.cpp slot-save 文件格式。
- 验收：500 轮快照总写入 ≤全量×1.5，恢复正确。
### G3 · KV 环形缓冲（rolling window）
- 机制：超长会话把 KV 当环形缓冲滚动，保留 sink 头+最近窗口，换出段可选落盘（NVMe 增量写足够快）。
  参考：StreamingLLM（Xiao et al., ICLR 2024）。
- 复杂度：O(1)/token · 成本 M · 收益：会话长度不再顶死内存，质量有 sink 保底。
- 实现点：src/llama-kv-cache.cpp 加 ring 模式（复用 seq shift 原语）。
- 验收：16k 超长会话 RSS 平直，中途检索成功率不回退。

## 8. 其它（IO 调度 / 缓存策略）
### H1 · dio 顺序预读 + 启动重叠
- 机制：模型加载（dio 4 路 220MB/s 已验证）与 KV/模板/schema 初始化并行，权重段 posix_fadvise 顺序预读。
  参考：llama.cpp llama-mmap.cpp 预取实践（#24/#33 已有基础）。
- 复杂度：O(N) · 成本 L · 收益：冷启动 −1~2s（当前 1.1GB≈5~7s 读）。
- 实现点：server/start.js 启动编排 + llama-server 加载参数。
- 验收：/llm/start 到 ready 墙钟 −10~20%。
### H2 · 层间权重双缓冲预取流水线
- 机制：解码逐层推进时后台线程把下一层权重按块预取进 L2（双缓冲），掩盖 RAM→L2 延迟（1.5B 权重不驻留 L2）。
  参考：PowerInfer-2（arXiv:2406.06282，手机 CPU 推理技术）。
- 复杂度：O(1)/层 · 成本 M · 收益：decode +2~5%（用空闲 2 核，不加线程）。
- 实现点：ggml-cpu 层执行循环加预取钩子（arm 预取指令）。
- 验收：tg64 ≥×1.02。
### H3 · Rabin-Karp 滚动哈希前缀索引
- 机制：为各 slot token 前缀维护滚动哈希索引，缓存查找先哈希筛候选再精确比对；索引可持久化，重启仍可定位。
  参考：Karp & Rabin（1987）；SGLang radix 索引思路。
- 复杂度：O(L)/查找 · 成本 L · 收益：查找耗时降一个量级（配合 F2/F3）。
- 实现点：tools/server/server-context.cpp prompt cache 查询入口。
- 验收：128 轮后查找 <1ms，结果与线性扫描一致。

## 落地顺序与预期叠加（保守、非简单相加）

1. **第一批（约 1 周，L 项为主）**：A1+A4+B4 → 约束 decode 21.4 → **27~30 tok/s**（把 25~30% 的税压到 ~5%，
   当前最大单点）；B1+B2 → 全路径 +2~4%；D1 先花半天验证 i8mm 是否已命中。
2. **第二批（投机合流）**：E1+E2+E4 → 结构化+约束路径再 +15~30%；E3 补 +2~6%。
3. **第三批（长 prompt 与服务侧）**：C1+C2（4k+ prefill +30~60%）、F1~F4（TTFT/抖动）、G2/C3（快照 I/O）。
4. **按需**：D2/D3/H2（内核级 3~8%）、C4/C5/G3（内存/上下文）、G1（需先解决内核模块）。

预期综合（保守）：自由文本 decode 44.6 → **46~50 tok/s**；约束 decode 21.4 → **29~33 tok/s**；
长 prompt prefill 145~192 → **200~250 tok/s**；TTFT 与并发抖动显著改善。全程不涉及训练与 GPU。
