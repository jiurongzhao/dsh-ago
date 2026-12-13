# DSH-SCP v0.1 — 本地⇄云端共享上下文协议（我们的协议）

> 目标：本地小模型辅助云端 API，**把云 token 降数倍**，同时共享上下文/记忆/工具/缓存。
> 借鉴：MemGPT（分层记忆）、LLMLingua（压缩）、SwiftSage（快慢分工）、RouteLLM/FrugalGPT（路由级联）、
> vLLM PagedAttention / SGLang RadixAttention（前缀复用）、DeepSeek Context Caching、MCP（协议形态）。

## 1. 协议帧（Wire format）

一次云端调用只发 **两条消息**：

```json
{
  "scp": 1,
  "messages": [
    {"role": "system", "content": "<稳定前缀>"},
    {"role": "user",   "content": "<增量包>"}
  ],
  "tools": [ "…原样透传的 OpenAI tools…" ]
}
```

### 稳定前缀（跨轮不变 → 命中云端 context cache）

```
## 系统
<system prompt（可多条合并）>

## 可用工具
bash,read,write,grep,...          # 只放名字与顺序，跨轮稳定

## 事实表
- /data/local/tmp = 路径
- X9-ALPHA = 标识
- 预算每月不超过5美元 = 约束
…（按 key 排序，最多 40 条）
```

### 增量包（只发变化）

```
## 历史要点
<本地模型压缩的 ≤200 字要点>

## 当前任务
<本轮用户消息原文>
```

## 2. 谁做什么

| 角色 | 职责 |
|---|---|
| 本地小模型（7B） | 历史压缩、事实抽取、记忆维护、语义缓存召回、路由打分、离线兜底 |
| 云端 API（主力） | 推理、工具调用决策、复杂任务 |
| 网关 | 组装 SCP 帧、稳定前缀排序、事实表增量、缓存对齐、预算记账 |

## 3. 为什么能降 token

- 原始多轮历史随轮数线性增长（第 N 轮 ≈ N×长度）；
- SCP 每轮只发「稳定前缀（缓存命中后近乎免费）+ 增量（要点+任务）」→ **O(1)**；
- 稳定前缀保证云端 prefix cache 命中（DeepSeek context caching 命中的 prompt 部分价格约为 1/10）；
- 实测（v0.1 首测，见 LLAMA-TUNING）：同一 30 条历史，prompt_tokens 884 → **~160**（−82%）且早期事实不丢。

## 4. 记忆分层（MemGPT 式）

| 层 | 内容 | 存放 | 谁读 |
|---|---|---|---|
| L0 热 | 事实表（key-value） | 网关内存 + 设备 SharedPreferences | 云端（每轮）、本地 |
| L1 温 | 历史要点摘要 | 网关内存 | 云端 |
| L2 冷 | 原始全量对话 | 本地（llama slot / 会话日志） | 本地按需检索 |
| L3 归档 | 工具结果、附件 | 设备文件系统 | 本地 |

## 5. 共享工具层

- 工具清单在网关注册（名字+一行描述+schema 引用）；
- 稳定前缀只放名字（省 token），schema 仅在需要工具调用的请求里原样附带（仍置于稳定前缀之后保证缓存）；
- 工具结果按 (tool, args-hash) 缓存，重复调用不再回传云端。

## 6. 版本与兼容

- `scp` 字段为协议版本；缺省时退回普通 messages（向后兼容）；
- 事实表 key 排序保证字节级稳定（缓存命中前提）；
- 后续 v0.2：增量事实用 JSON delta（只发新增 key），并支持「事实撤销」。

## 7. 与现有组件的关系

- 网关：`/llm/gateway/v1/chat/completions`（本地/云端路由，P1/P2 已实现）；
- 压缩：v0.1 用本地 7B 压缩历史；规则摘要作为无本地模型时的回退；
- 缓存：本地 slot 缓存 + 云端 context cache + 网关语义缓存（三级）。

## 实测（2026-12-13 19:4x，真实 DeepSeek usage，30 轮历史 763 token 基线）

| 模式 | prompt_tokens | 耗时 | 早期事实（序列号） |
|---|---|---|---|
| 无压缩（baseline） | 763 | 0.7 s | ✓ X9-ALPHA |
| **SCP facts-only** | **95（8.0× 降幅）** | **0.3 s** | ✓ X9-ALPHA |
| SCP summary（本地 7B 摘要） | 267（2.9×） | 41.3 s（本地压缩） | ✓ X9-ALPHA |

> facts-only 只发「稳定前缀（system+工具名+本地状态+事实表）+ 当前任务」，不跑本地摘要，
> 因此又快又省；事实表由正则抽取（路径/标识/约束），标识已支持数字前缀（X9-ALPHA）。
> 需要「叙述性历史」时用 summary 模式（3×，多花本地 40s）。

## 监督者联动

云端可通过 `local_model_control` 改本地记忆/提示词/参数/工具链（见 SUPERVISOR.md），
改动落到 SharedPreferences，**重启 App 后保留**（实测：prompt/temperature/tools/memory 全保留）。

## SharedPlan：共享推理摘要（方案 3，2026-12-13 22:4x）

**问题**：云端与本地能否共用思维链？结论：**文本/计划可共享，KV/隐藏状态不可共享**
（tokenizer 不同：Qwen 151k vs DeepSeek 词表）。

**实现**：网关内 `SharedPlan`（持久化到 SharedPreferences）
- 结构：`[目标]` / `[步骤]` / `[决策]` 条目，最多 20 条，只存压缩结论、不存原始 CoT；
- 写入：云端经 `local_model_control` 的 `plan_add/plan_get/plan_clear`，或 `POST /llm/plan`；
- 读取：云端请求自动注入一条 system 消息「## 共享计划」；本地 `invoke` 的 system prompt 也注入；
  SCP facts-only 的稳定前缀同样带上。

**真机验证（真实 DeepSeek + 本地 7B）**

| 验证 | 结果 |
|---|---|
| 云端读计划 | 问「计划里步骤是什么」→ 准确答出 `1)云端主脑决策 2)本地压缩历史 3)共享事实表` ✅ |
| 本地读计划 | 问「决策是什么」→ 本地 7B 回答中复述「本地压缩阈值为800字符」✅ |
| token 开销 | 同请求：**含 3 条计划 76 tokens vs 清空后 9 tokens**（约 22 token/条） |
| 持久化 | 重启 App 后计划保留 ✅ |

**使用建议**：计划只放"决定/结论"，不放过程；条数 ≤5 时开销最小（≈110 token），
长期价值是把两个模型的"思路"对齐到同一份状态。

## 长对话实测汇总（2026-12-13 22:5x，真实 DeepSeek，25 条历史）

| 模式 | prompt_tokens | 耗时 | 关键事实（代号） | 计划内容 |
|---|---|---|---|---|
| 直发（无优化） | 499 | 0.27 s | ✓ AURORA-7731 | — |
| 规则摘要 | **199** | 1.09 s | **✗ 丢失** | 部分 |
| 计划+SCP-facts | **245（−51%）** | **0.38 s** | ✓ AURORA-7731 | ✓ 5美元/原始CoT不共享 |
| 仅加计划（对照） | 499+35 | 0.34 s | ✓ | ✓ |

补充数据：
- 计划注入开销：**2 条约 +35 token（~17/条）**；3 条短请求 = 76 vs 9 token；
- 网关精确缓存：同一请求 **0.46 s → 0.0 s**（`_cached=True`）；
- 规则摘要虽最省 token，但**会丢早期事实**（代号答不出来），这是选择 SCP 而非纯摘要的直接证据；
- 计划+SCP-facts 同时保住「事实」与「计划」，是当前最优组合（−51% token / 0.38s）。

### 结论（可执行策略）

- 短对话/交互首问：直发（云端缓存天然命中）；
- 长对话/agent 任务：`scpFactsOnly + SharedPlan`（省一半 token 且保真）；
- 极端省 token：规则摘要，但需接受事实丢失风险（不建议用于多步任务）。

## 上下文二选一（auto 模式，2026-12-13 23:0x）

按用户要求：**只保留两种上下文策略**，网关自动选择：

| 场景 | 策略 | 判定 |
|---|---|---|
| 短对话 / 交互首问 | **直发**（原样透传，命中云端缓存） | ≤8 条消息且 ≤2000 字符 |
| 长对话 / agent 任务 | **SCP-facts + SharedPlan** | 超过任一阈值 |

实现：`contextMode = auto|direct|scp`（默认 auto），阈值 `autoScpMsgs=8`、`autoScpChars=2000`；
规则摘要（digest）与本地压缩不再参与自动路径（仍可显式开启做实验）。

**真机验证（真实 DeepSeek）**

| 场景 | lastContext | prompt_tokens | 耗时 | 回答 |
|---|---|---|---|---|
| 短对话（1+1） | direct | 52 | 0.32 s | `2` ✓ |
| 长对话（13 条 + 早期代号） | scp | 347 | 0.57 s | `AURORA-7731` ✓ |

对比：同一长对话直发约 700–800 token → auto 选 SCP 后 347 token（−55%），事实未丢。
