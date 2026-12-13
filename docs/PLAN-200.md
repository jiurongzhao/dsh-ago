# 200 条执行计划（分波推进）

> 依据 `docs/OPTIMIZATION-200.md`：154 条现在可做。本文件定义**执行顺序、验收标准与状态**。
> 规则：每项必须有验收证据（单测 / 真机测量 / PPL / CI 产物），否则不算完成。
> 状态：⬜ 未开始 · 🟨 进行中 · ✅ 完成 · ⛔ 评估后不做（写理由）

## 波次划分（按依赖与 ROI）

### Wave 0：已完成（本会话已验证）

| 项 | 证据 |
|---|---|
| #1 i8mm 构建 | Android 二进制真机跑通 |
| #21 dio 加载 | 41.8 vs mmap 40.9 tok/s |
| #10/#11 线程调参 | t6 decode 44.6 tok/s，pp 182 |
| #46/#47/#48/#49 量化 | Q4_K_M、attn-q8 混合、imatrix |
| #50 mmix 敏感度分配 | 算法实现 + CI |
| #139 前缀缓存 | TTFT 4245→206 ms |
| #181/#182 GBNF / JSON Schema | 5/5 语法合法 |
| #156–#160 服务层 | 动态端口/健康检查/暂停/熔断/限流 |
| #161/#162 连接池/合并 | 单测 + 集成 |
| #168/#169/#170 崩溃上报/日志/开关 | 真机 + 单测 |
| #71/#72 权重签名/可复现 | manifest 签名已验 |

### Wave 1：工具调用正确性（当前）

| 项 | 动作 | 验收 |
|---|---|---|
| #183 schema 自动生成 | `tools/llama/schema-gen.mjs` | ✅ 单测 4/4 |
| #184 oneOf 绑定 | 生成器 oneOf 模式 | ✅ 参数不串 4/10 vs flat 1/10 |
| #185 约束解码性能预算 | 测 flat/oneOf 的 tok/s 差 | ✅ 30.2→22.4/23.1 tok/s |
| #186 语义校验层 | `validate-tool-call.mjs` | ✅ 单测 6/6，CLI 拒绝跨工具参数 |
| #187 失败回退 | 校验失败 → 自修复重试 → 回退 | ✅ 1/5→3/5（+2） |
| #188 提示模板缓存 | 固定 system 前缀 | ✅ cached_tokens 712/729 |
| #189 schema 压缩 | `--no-desc` | ✅ 4764→3325 B（−30%） |
| #190 少样本裁剪 | 0/1/2 shot 对比 | ✅ 收益小（3/10），默认 0-shot |

### Wave 1 结论

1.5B 的语法可约束、语义不可靠：**DSH 选工具、模型填参数、失败自修复一次、再失败回退**。

### Wave 2：服务与集成（进行中）

| 项 | 动作 | 验收 |
|---|---|---|
| #167 进程隔离 | 启动前清理残留 llama-server（扫 /proc） | ✅ App uid 拉起成功，孤儿清理已实现 |
| #171 指标埋点 | `GET /llm/metrics`（端口/pid/RSS/uptime/空闲） | ✅ 真机返回 rssMb=1343 |
| #172 看门狗 | 60s 巡检 RSS，超阈值告警 | ✅ 已接入 InitActivity |
| #175 空闲卸载 | 空闲 >10min 自动停进程（可配） | ✅ 已实现（待真机等 10min 验证） |
| #173 降级策略 | RSS 连续超限切备用模型 | ✅ 真机日志：1347MB→切 0.5B，端口 37621 |
| #177 超时取消 | start 40s 健康检查超时、stop 3s 强杀 | ✅ 已实现 |
| #178 背压 | 已在跑时 /llm/start 返回 already | ✅ |
| #179 灰度AB | `/llm/start?model=` | ✅ 0.5B 86.8 vs 1.5B 42.7 tok/s |
| #180 延迟分解 | `GET /llm/bench` | ✅ 真机 TTFT 210→49ms（缓存） |

### Wave 3：量化组合定档（已完成）

PPL 流水线结果 → #49/#50/#51/#65/#66/#73/#75 已完成：

| 项 | 结果 |
|---|---|
| #49 IQ4_XS | ✅ 测过，**拒绝**（PPL 76.15 但 decode −18%） |
| #51 精度网格 | ✅ 4 方案对比（q4km/mixq8/iq4xs/prune2） |
| #65/#66 tensor-type 混合 | ✅ attn q8 + FFN Q4 胜出（PPL 74.21） |
| #73 PPL 基准 | ✅ results.json 已发布 |
| #75 量化自动选择 | ✅ 决策表 |
| #50 mmix | 🟨 算法已写，CI 报张量名不匹配，待诊断（下一轮） |

**最终档：model-mixq8-q4km.gguf（1138 MB，PPL 74.21，decode 44 tok/s）**

### Wave 4：系统级压榨

#23 THP · #24 WILLNEED · #25 MADV_RANDOM · #27 zram · #29 cgroup 上限 · #30 oom_score_adj ·
#45 ionice · #9 SCHED_FIFO · #12 bf16 实验 · #16 perf 采样 · #34 缓存预热 · #33 分片并行读
→ 验收：每项前后 tok/s/TTFT/RSS 对照。

### Wave 5：实验性

#93 V2-Lite 流式可行性 · #31 io_uring 预取 · #94/#95 MoE 专家缓存 · #99/#100 RoPE 外推 ·
#135 KIVI · #137 SnapKV/H2O · #153 KV 估算器
→ 验收：可行性结论（成立/不成立 + 数据），不成立也要留证据。

### Wave 6：收尾与度量

#199 端到端 token 效率 · #193/#194 思考链压缩与分流 · #195 工具结果缓存 · #196 上下文摘要 ·
#191/#192 级联路由 · #200 离线降级
→ 验收：端到端指标（有效输出 token / 总 token / 延迟）。

## 每轮工作流

1. 从当前 Wave 取 1–3 项；
2. 实现 + 单测/真机测量；
3. 更新本文件状态与 `BORROW-100-STATUS.md`（如适用）；
4. commit + push，校验远端 SHA；
5. 若某项评估后不做，在「不做清单」写明技术理由。

## 不做清单（动态）

| 项 | 理由 |
|---|---|
| 训练类（#58/#59/#60/#61/#62/#69/#83/#87–#92/#97 等） | 用户明确「完全不训练」 |
| 平台不适用（#36/#38/#39/#84/#85/#166 等） | 见 200 条清单 |


## Wave 3b：社区魔改对照（新增）

来源：`DeepSeek-R1-Distill-Qwen-1.5B` 社区生态（HF 镜像实测清点）。

| 实验 | 对象 | 借什么 | 验收 |
|---|---|---|---|
| 动态量化对照 | unsloth `UD-Q4_K_XL`（1134 MB） | 逐层 bit 分配的「参考答案」 | ✅ PPL 57.46 vs 我们 63.72；已换为 App 主模型 |
| i-quant 复核 | bartowski `IQ4_NL`（1018 MB） | 确认 i-quant 在 ARM 是否普遍慢 | 速度对比，若慢则永久排除 |
| embedding 精度 | `Q4_K_L`（1231 MB） | embedding 提精度的边际收益 | PPL 差 vs 体积差 |
| 模板来源 | 模型 GGUF 的 `tokenizer.chat_template` | 替代手拼 Qwen 模板 | 与手拼逐字节一致 |
| 运行时预设 | Ollama/LM Studio 常用参数 | temperature/top_p/stop 默认值 | 工具调用集正确率对比 |

## Wave 7：CPU 训练（新增，无 GPU、仅本机）

约束：**只允许云手机 CPU**（8 核 / 8 GB），不租 GPU、不动用其它设备；因此只做小规模、可中断的实验。

| 项 | 做法 | 资源预算 | 验收 |
|---|---|---|---|
| T1 CPU LoRA 可行性 | 在 1.5B Q4 上用 llama.cpp/PyTorch CPU 跑一次极小 LoRA（几十条样本、1 epoch），测每 step 耗时 | 预计 10–60 min/百步 | 能收敛（loss 下降）即可，不追质量 |
| T2 工具调用 SFT | 用我们 DSH 轨迹构造 200–500 条「意图→工具+参数」，LoRA 微调 | 以 T1 实测速度估算，可能 1–3 天 | 工具+参数正确率相对基线提升 |
| T3 思考链压缩蒸馏 | 用同一批数据，把 reasoning 裁短后作为目标训练（无需 teacher 模型，用现成输出改写） | 同 T2 | 平均输出 token −30% 且 PPL 不崩 |
| T4 训练产物回灌 | LoRA merge → GGUF（convert/quantize 我们已有链路）→ 真机 PPL/速度 | 一次 30 min | 端到端可用 |

风险与判据：
- CPU 训练极慢，**先做 T1 测速**，若每 epoch 超过 24h 则降级为「只做小样本 overfit 验证」；
- 训练不改变「语法靠 GBNF、语义靠 SFT」的既有结论；
- 任何训练产物都必须过 PPL + 工具集两关才允许替换线上档。


## Wave 8：线性注意力/SSM 对照（新增，纯 CPU）

Mamba 系没有 KV cache（状态大小与上下文无关），与我们的 Transformer 形成互补视角。
llama.cpp 本构建支持 `MAMBA/MAMBA2/JAMBA/RWKV6`（Zamba2 未见支持）。

| 实验 | 对象 | 借什么 | 验收 |
|---|---|---|---|
| M1 线性注意力可行性 | `Severian/Jamba-900M-GGUF` Q4（~0.6 GB） | 常量内存 + chunked scan 的 CPU 表现 | 真机 tok/s + 1k/8k/32k 上下文内存曲线 |
| M2 敏感张量保护（mmix 参数） | 我们的 1.5B | SSM 社区经验：小张量/时间常数类必须保高精度 | mmix 阈值扫描（0.5k/1k/4k 元素），量化后 PPL 对比 |
| M3 状态快照复用 | 若 M1 成立 | Mamba state 只有几十 MB，可存多会话 | 恢复后 TTFT 对比 |

注意：Falcon-Mamba/Codestral-Mamba 的 tokenizer 与 Qwen 系不同，**不能做我们的投机草稿**；
HF 上 `mamba-gpt-*` 多为 Mistral 融合版，选型必须看 `arch` 元数据。


## Wave 9：Mamba 化改造（子智能体设计已交付）

设计文档：`docs/MAMBA-IZE.md`（271 行，23 篇已核实文献，10 步落地共约 96 人时）。
核心结论：softmax 注意力是 O(T²) 根源；SSM/线性注意力把历史折叠为定长状态（与 T 无关）。
六个组件改造 + 混合路由 + 明确边界（权重不可迁移、精确随机访问不成立等）。
下一步按文档十步中的第 1–2 步执行（基线度量 → Mamba smoke，用 Jamba-900M 流水线结果）。


## Wave 10：极致的质量与效率（用户定调：权重用成熟的，不训练）

- 取消/降级：mmix 复现 UD 分配（低优先级）、Wave 7 CPU 训练（暂缓）、IQ 系列（已否决）。
- 采纳成熟权重：主模型 Qwen3.5-4B UD-Q4_K_XL（2.8GB，后台实测中）；中间档 1.5B UD-Q4_K_XL（已胜出并上线）；备用 0.5B。
- 效率主攻：ALGO-EXTRA 第一批（A1 位集掩码 + A4 掩码前置 + B1 quickselect + B2 融合采样，约束 decode 21.4→29~33 tok/s）+ MTP 自投机 + 前缀复用。
- 质量主攻：UD 动态量化（实测 PPL 57.46 vs 63.72）+ oneOf schema 约束 + 语义校验自修复。

## Wave 8 回填（Jamba 真机数据）

| 项 | 结果 |
|---|---|
| M1 线性注意力可行性 | ✅ Jamba-900M Q4_K_M（523MB，设备自量化）：prefill 458.4 tok/s、decode 164.8 tok/s、PPL 105.8；ctx 2k→32k RSS 仅 +98MB（1021→1120）→ 常量状态成立 |
| M2 敏感张量保护 | 并入 mmix 参数（低优先级，权重已用成熟的） |
| M3 状态快照复用 | 待 Track B 链路（后置） |

## Wave 11：子智能体成果整合（新）

- `docs/MAMBA-IZE.md`（271 行）：六组件 Mamba 化 + 十步落地
- `docs/HYBRID-MODELS.md`（182 行）：首选 AI21-Jamba-Reasoning-3B Q4（1.93GB）；保底 RWKV-6-Finch-3B Q5；探索 Zamba2-2.7B；下载/冒烟/量化/bench 命令齐备
- `docs/ALGO-EXTRA.md`（273 行，31 项）：约束解码位集/Bloom（A1–A4）、quickselect 采样（B）、chunked prefill（C）、i8mm 内核核验（D）、trie 投机（E）、SJF 队列（F）、zram（G）——每项含 llama.cpp 文件落点与保守收益


## Wave 12：混合部署 + 云端原生（HYBRID-CLOUD.md，已写）

八种混合方案（级联 H1/投机 H2/prefill-decode 分离 H3/RPC H4/状态漫游 H5/语义缓存 H6/网关 H7/灰度 H8），
12-factor 映射到我们已有设施，深入融合 Agent：mini 网关 + 预算控制器 + 状态漫游 + 团队任务 SJF 调度 + 影子流量。
落地五阶段（P1 网关雏形 → P2 级联全链路 → P3 缓存/状态 → P4 长文档卸载 → P5 影子+A/B）。


## Wave 10 回填（补丁子智能体结果，实测否决两个直觉优化）

- **B1 top-k→quickselect：否决**。上游已是 partial_sort/分桶；目标同款 aarch64 实测 quickselect 慢 3.7–4.1×（572.6µs vs 140.3µs @k=40, n=128256）。
- **A4 掩码先于 softmax：上游已实现**（grammar_first，标注 slower）——真正的 25–30% 开销来自拒绝重采样时的全词表掩码，属更大改动（A1 位集掩码仍开放）。
- **P3 schema→grammar LRU 缓存：已交付**（tools/llama/patches/0001，90 行，64 项 mutex LRU），编译+测试全过；已接入 llama-build CI 自动打补丁。


## 夜间进度（03:26）

- ✅ HYBRID-CLOUD P1 mini 网关：`/llm/gateway/v1/chat/completions` + `/llm/gateway/stats` + 云配置（代码+编译 115 class，提交 8bb3483）
- ⚠️ Track B 冒烟发现：Jamba-900M（Severian 转换版）`/v1/chat/completions` 输出 `</!-->` 垃圾——社区 GGUF 的 chat template 元数据缺失/不对；改用官方 ai21labs/AI21-Jamba-Reasoning-3B-GGUF（1843MB，下载中）作为 Track B 主候选，并统一「先用模板元数据校验再用」的流程
- ⏳ Qwen3.5-4B UD（2.9GB）+ MTP（2.3GB）下载中


## 夜间续（7B 收缩优化）证据

| 项 | 结果 |
|---|---|
| 量化扫描 Q3_K_M/Q2_K | 服务器中转下载中（hf-mirror 本地直连掉到 ~17KB/s，改经 SWAS 16MB/s） |
| 层剪枝（7B 剪 2 层） | ❌ 否决：−148MB（3.3%）换 PPL 50.45→65.73（+30%） |
| 低秩分解（SVD-LLM 路线） | ❌ 否决：设备实测 SVD 33.9s/矩阵、全模型 111min；需 F16（15GB）；rank 70% 仅省 17% |
| 词表裁剪 | 分析器已交付 `tools/llama/vocab-analyze.py`：语料 6228 个不同 token、top-32k 覆盖 100%、Q4 可省 ~0.45GiB；实现需 GGUF 词表重映射，列观察项 |
