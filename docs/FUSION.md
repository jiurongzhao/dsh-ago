# FUSION：三轨混合栈（Tri-Track Hybrid Stack）

> 把本会话所有实测结论 + 社区大佬方案 + Mamba 化思路，融合成我们自己的本地小模型架构。
> 原则：每一项都有真机数字支撑，拒绝未经验证的"应该有用"。
> 更新：2026-12-13

## 0. 我们的三个独家发现（融合的起点）

| 发现 | 数据 | 来源 |
|---|---|---|
| i-quant 在这颗 ARM 上慢 | IQ4_XS：decode 37.0 vs Q4 45.4、prefill 55.8 vs 183 | 本机 llama-bench |
| 社区动态量化（UD）比手工分层强 | UD-Q4_K_XL PPL 57.46 vs 我们 attn-q8 63.72（同口径） | 本机 PPL |
| 线性注意力「常量状态」成立 | Jamba-900M：ctx 2k→32k，RSS 仅 +98 MB（1021→1120 MB） | 本机 /proc 实测 |

## 1. 三轨架构

```
                 ┌─────────────────────────────────────────────┐
                 │              统一调度（LlmEngine）            │
                 │  动态端口 / 看门狗 / 降级 / 指标 / 签名清单    │
                 └──────┬──────────────┬──────────────┬─────────┘
                        │              │              │
      ┌─────────────────▼──┐  ┌────────▼─────────┐  ┌─▼───────────────┐
      │ Track A：主推理      │  │ Track B：长上下文  │  │ Track C：应急     │
      │ Qwen3.5-4B          │  │ Jamba-900M Q4    │  │ Qwen2.5-0.5B    │
      │ UD-Q4_K_XL (2.8GB)  │  │ 523MB · 164tok/s  │  │ 469MB · 86tok/s │
      │ MTP 自投机           │  │ 常量状态 · 流式    │  │ 路由/降级/草稿    │
      │ GBNF/JSON Schema    │  │ 记忆/日志在线摘要  │  │ 投机解码草稿      │
      └─────────────────────┘  └──────────────────┘  └─────────────────┘
```

- **Track A**：主对话 + 工具调用（DSH 选工具，模型只填参数，约束解码 5/5，自修复回退）；
- **Track B**：>8k 上下文 / 无限流 / 日志审计（MAMBA-IZE.md §1.4–1.6）；
- **Track C**：RSS 超限降级、高负载备用、0.5B 草稿（与 Qwen 系同词表，投机成立）。

## 2. 融合映射（谁贡献了什么）

| 组件 | 融合方案 | 来源（论文/项目） |
|---|---|---|
| 量化 | UD 逐层动态 bit + 我们 imatrix 口径（`mean(in_sum2)/counts`）；mmix 对齐 UD 分配 | unsloth Dynamic Quants；HAWQ-V2；llama.cpp imatrix |
| 自投机 | `--spec-type draft-mtp`（Qwen3.5-4B-MTP 的 MTP 头）；0.5B 草稿作互补；prompt-lookup n-gram | Qwen3 MTP；Leviathan 2023；Prompt Lookup Decoding |
| 约束解码 | oneOf JSON Schema（DSH 工具定义自动生成）+ 语义校验 + 自修复 | GCR；Outlines；llama.cpp json_schema；Self-Refine |
| 前缀复用 | slot 状态复用（20.6× TTFT）+ Mamba 状态快照（Track B） | vLLM PagedAttention；SGLang RadixAttention；Mamba state |
| 长上下文 | Jamba 常量状态 + 分块扫描；流式摘要 | Mamba/Mamba-2 SSD；Jamba；Lightning Attention-2 |
| agent 记忆 | recurrent state + 环缓冲 + 检索三层 | Infini-attention；DeltaNet；MAMBA-IZE.md §1.3 |
| 系统层 | dio 加载、t6 线程、SCHED_FIFO(+3%)、cgroup 限额、看门狗降级、指标 | 本会话实测 |
| 供应链 | 官方权重→自转→UD 量化→sha256+ECDSA 签名 | 本仓库既有链路 |

## 3. 「更大一点」的部署评估（真机约束推导）

| 候选 | 量化体积 | 估算 decode | 内存压力 | 结论 |
|---|---|---|---|---|
| Qwen3.5-4B UD-Q4_K_XL | 2777 MB | ~16–18 tok/s（按 1.5B=42.7 反比） | 模型+8k KV ≈ 3.9 GB，紧张 | ✅ **本期目标，需实测** |
| Qwen3.5-4B Q3_K_M | 2187 MB | ~17 tok/s | ≈ 3.3 GB，安全 | 备用档 |
| R1-Distill-Qwen-7B Q4 | 4.4 GB | ~9 tok/s | 超可用内存，风险高 | ❌ 需流式才可行 |
| DeepSeek-V2-Lite 16B MoE | 10 GB | 流式 ~1–2 tok/s（NVMe 160MB/s 限制） | 必须专家流式 | ❌ 仅研究 |
| Qwen3.5-4B-MTP | 2852 MB | 自投机后等效更快 | 同上 | ✅ 一并下载验证 |

结论：**这台机器的「更大」上限 = 4B 密集**；7B 以上要么换机要么走 MoE 流式（已在 MAMBA-IZE 中留作研究项）。

## 4. 落地队列（全部后台，不阻塞主会话）

1. 下载 Qwen3.5-4B UD-Q4_K_XL + MTP Q3_K_M → 设备 bench + PPL + /llm/bench；
2. 实测 4B 在 App uid 下的 decode/prefill/RSS（对比推导值）；
3. 若通过：4B 升为主模型，1.5B 降为中间档，0.5B 应急档；
4. MTP 自投机 A/B（`--spec-type draft-mtp` vs 无 vs 0.5B 草稿）；
5. 把 UD 逐层分配学进 mmix，跑我们自己的量化管线复现；
6. Track B 落一条真链：Jamba 流式摘要接控制面。

## 更新（2026-12-13）：MTP 自投机被实测否决

- 4B-MTP Q3_K_M + draft-mtp：13.8 → **11.3 tok/s（−18%）**，draft 已初始化，纯粹是 CPU 上不划算；
- 投机路线保留 0.5B 外部草稿（1.5B 上 +4%），不再投入自投机；
- 崩溃根因（漏 `-c` 导致 172k ctx KV 预留 + swap 抖动）已由 `scripts/llm-safe.sh` 防护。
