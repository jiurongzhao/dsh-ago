# 本地压缩调优（LlmGateway.ContextEngine.localCompress）

日期：2026-12-14  
范围：`app/src/main/java/com/dshago/LlmGateway.kt`（仅此文件）+ 本文档。  
不改模型（仍是 Qwen3-1.7B-Instruct，非思考）、不改 APK 打包、不改其他 Kotlin 模块。

## 1. 基线（真机实测，改动前）

| 指标 | 数值 |
|---|---|
| 输入历史 | 3.6 KB |
| 云端 prompt_tokens | 477 |
| 本地压缩耗时 | ~31 s |
| 本地调用数 | 2 次（3000 字 + 600 字两块） |
| 本地模型 | Qwen3-1.7B，chat/completions + `chat_template_kwargs.enable_thinking=false` |

主要成本来自两处：**每个分块都要单独生成 190 token 上限的摘要**（总输出上限 380 token），以及**最后一条 user 同时进入压缩输入和「当前任务」**，被重复处理。

## 2. 改动函数与行号

| 位置 | 行号（当前文件） | 作用 |
|---|---|---|
| `ContextEngine` 调优常量 | 1480–1486 | `LC_*` 参数集中定义 |
| `localCompress` | 1637–1638 | 异常兜底包装：任何异常都返回原始 `body` |
| `localCompressImpl` | 1640–1681 | 新的压缩主流程、预算、失败回退 |
| `planLocalChunks` | 1684–1704 | 1 次/分块/合并/过长头尾截取 |
| `localCompressPrompt` | 1707–1709 | 五类保真要点 + 禁止寒暄模板 |
| `trimLocalSummary` | 1712–1722 | 按换行/句末截断到每块字数预算 |
| `localFactLines` / `localFactRank` | 1725–1736 | 事实表按约束/决策优先排序 |

`callLocalCompletion`（约 1944 行起）**未改**：仍走 `chat/completions`、`temperature=0`、`enable_thinking=false`，连接超时 3 s、读超时 180 s。

## 3. 前后参数对比

| 参数 | 改动前 | 改动后 | 说明 |
|---|---|---|---|
| 分块大小 | 3000 字 | **2000 字** | 超长历史的基础粒度 |
| 单次调用上限 | 无（按 3000 字块） | **4000 字** | ≤4000 字整段一次调用；相邻块在 ≤4000 字时合并 |
| 3.6 KB 历史调用数 | 2 次 | **1 次** | 命中 `LC_SINGLE_CALL_CHARS=4000` |
| 最多调用数 | `chunks.take(6)` = 6 次 | 按 4000 字/次自然合并；18 KB 为 5 次 | 不再按 6 个 3000 字块硬切 |
| 每块字数目标 | `targetChars/(n*2)`，夹在 120–400；3.6 KB 时为 300 字/块 | **全局预算 `targetChars/5`（默认 240 字）**，按块均分，每块下限 60 字 | 默认 targetChars=1200 时总预算 240 字 |
| 单次 max_tokens | `perChunkTarget/2+40`，夹在 64–512；3.6 KB 时 190/块，总计 380 | `perChunkTarget*2/3+24`，夹在 64–192；3.6 KB 时 **184 一次** | 输出上限约减半 |
| 提示词 | “压成不超过 N 字的要点，保留数字/路径/约束/结论，只输出要点” | “只输出中文「- 」要点：保留事实、数字/单位、路径/文件名/标识、已做决策、约束/禁止项；禁止寒暄、解释、重复、编造；总长≤N 字” | 明确五类信息，禁止聊天式输出 |
| 超长历史 | 只取前 `6×3000=18000` 字，尾部直接丢 | 超过 18000 字时取**头 9000 + 尾 9000**，中段标记省略 | 上限仍是 18000 字，不增加 prefill；保留最近上下文 |
| 最后一条 user | 同时进入压缩输入和「当前任务」 | 从压缩输入中剥离，只作为「当前任务」原样保留 | 省 prefill，避免压缩当前任务导致细节丢失 |
| 失败回退 | `narrative.take(targetChars)`（截断文，丢后段） | **返回原始 `body`**；任一子块失败/异常即整体回退 | 宁可变大，不静默丢历史 |
| 事实表 | 按抽取顺序 `take(24)`（路径多时可能挤掉约束/决策） | 约束 → 决策 → 标识 → 数值 → 路径，`take(24)` | 同样 24 条预算下保关键项 |

### 不同输入长度的本地调用预算

默认 `contextTargetChars=1200`。`summaryBudget = (targetChars/5).coerceIn(120, 240)`。

| 历史长度 | 调用数 | 单块输入上限 | 每块摘要预算 | 单次 max_tokens | 摘要总预算 |
|---|---|---|---|---|---|
| < 1200 字 | 0（不压缩） | — | — | — | — |
| 3.6 KB | **1** | 4000 | 240 | 184 | 240 字 |
| 8 KB | **2** | 4000 | 120 | 104 | 240 字 |
| 12 KB | **3** | 4000 | 80 | 77 | 240 字 |
| 18 KB | **5** | 4000 / 2000 | 60 | 64 | 300 字 |

> 摘要总预算在块数很多时会因“每块下限 60 字”略微超过 240（18 KB 为 300 字），仍远低于旧实现最多 6×300=1800 字的理论上限。

## 4. 预期收益（估算，需真机 A/B 确认）

以 3.6 KB 基线为参照：

| 指标 | 改动前 | 预期改动后 | 变化 |
|---|---|---|---|
| 本地调用数 | 2 | 1 | −50% |
| 本地输出 token 上限 | 380 | 184 | −52% |
| 本地耗时 | ~31 s | **~18–24 s** | 约 −25%～−42% |
| 云端 prompt_tokens | 477 | **~280–340** | 约 −29%～−41% |
| 云端侧摘要文本上限 | 最多约 600 字（2×300） | 240 字 | −60% |

估算依据：

1. prefill 总量基本不变（3600 字左右），主要省在 **decode 输出 token** 和 **一次调用的固定开销**；
2. 云端 prompt 的下降来自摘要从“每块最多 300 字 × 2”压到“全历史 240 字”，并去掉最后一条 user 的重复摘要；
3. 如果旧版模型实际输出明显短于 300 字/块，prompt 收益会小于上表；但 3.6 KB 场景仍应满足任务验收的 ≤477，且耗时 ≤31 s 的目标方向不变。

> 以上为按参数上限和基线 token 的推算，不是本次环境实测；本环境没有启动 1.7B 模型，最终以真机 A/B 为准。

### 真机 A/B 建议

1. 固定同一份 3.6 KB 历史、同一问题、`contextTargetChars=1200`；
2. 记录云端返回的 `usage.prompt_tokens`、端到端耗时、本地压缩耗时（网关日志/计时）；
3. 至少验证三个事实：早期序列号、预算上限、路径/约束；
4. 若 prompt 未降到达标线，优先把 `LC_SUMMARY_MAX_CHARS` 从 240 调到 200；若事实丢失，先调到 280 再评估，不要直接恢复 300 字/块。

## 5. 安全边界

| 边界 | 实现 |
|---|---|
| 短输入不压缩 | `localCompressImpl` 保留 `if (totalChars(body) < targetChars) return body`（1642 行） |
| 本地模型未运行 | 保持原行为：`ruleSummary(body, targetChars)`（1641 行），不为了压缩启动/占用模型 |
| tool_calls / tool 结果配对 | **未改** `pruneToolResults` 等配对清洗逻辑；`localCompress` 仍只读取 role/content 并重组成 system+user 两条消息，不产生悬空 tool_calls |
| 压缩失败回退 | 任一块返回 null/空 → `return body`（1667 行）；整个函数由 `runCatching` 包裹（1637–1638 行），异常也返回原始 body，不抛出 |
| 不丢块 | 所有块都成功才重组；不再使用“第一块失败就截断原文”的旧兜底 |
| 超长输入 | 上限 18000 字，头尾各 9000，中段显式标记省略；事实表仍从完整历史抽取 |

## 6. 编译验证

```bash
bash scripts/check-app-compile.sh
```

本次结果：

```text
==> 编译 /home/444/dsh-ago/app/src/main/java/com/dshago
编译通过：146 个 class
```

（未运行 gradle，未改 APK 打包，未改 `model.gguf`。）

## 7. 回退方式

### 7.1 运行时回退（不改代码，最快）

把上下文压缩切回规则路径，不调用本地模型：

```bash
curl -s -X POST http://127.0.0.1:<控制端口>/llm/config \
  -H 'Content-Type: application/json' \
  -d '{"contextMode":"rule"}'
```

或整体切到 frugal（规则压缩，<1 s）：

```bash
curl -s -X POST http://127.0.0.1:<控制端口>/llm/config \
  -H 'Content-Type: application/json' \
  -d '{"mode":"frugal"}'
```

`contextMode` 支持 `auto|direct|scp|rule|local|cloud|hybrid`；`rule` 不经过 `localCompress`。恢复时把 `contextMode` 设回原值（通常 `auto`）。

### 7.2 代码回退

```bash
git checkout -- app/src/main/java/com/dshago/LlmGateway.kt
```

### 7.3 只回退参数（保留新流程）

| 想恢复的旧行为 | 调整 |
|---|---|
| 回到 3000 字分块 | `LC_CHUNK_CHARS = 3000`；`LC_SINGLE_CALL_CHARS` 保持 4000 仍会让 3.6 KB 一次调用，若要完全复刻旧分块需同时把 `LC_SINGLE_CALL_CHARS` 设小 |
| 放宽摘要长度 | 提高 `LC_SUMMARY_MAX_CHARS`（如 300/360） |
| 放宽单次输出 | 提高 `LC_MAX_TOKENS_CAP`（最大 512 即旧上限） |
| 关闭头尾截取 | 提高 `LC_MAX_INPUT_CHARS`，但注意 llama-server 的 8192 context |
| 完全停用本地压缩 | `POST /llm/config {"localCompress":false}` 或 `{"contextMode":"rule"}` |

## 8. 遗留风险

1. **未做真机 A/B**：本环境只做了离线 Kotlin 编译校验，31 s → 18–24 s、477 → 280–340 是估算，不是实测；验收必须以真机数据为准。
2. **摘要压缩比提高**：3.6 KB 场景从最多约 600 字压到 240 字，低频细节可能丢；靠事实表（路径/标识/数字/约束/决策）兜底，但事实表是正则抽取，不能覆盖所有语义。
3. **事实表 24 条上限**：已把约束/决策排到前面，但约束超过 24 条时仍会截断；这是旧有上限，本次未扩大以控制 prompt。
4. **模型不守字数**：`max_tokens` 与提示词双重约束，`trimLocalSummary` 再做句末截断；极端情况下会截掉最后一条要点，事实表可部分补偿。
5. **超长历史中段**：>18 KB 时中段不进入摘要（仍进入事实表），与旧实现“只取前 18 KB”相比保留了尾部，但中段语义细节仍可能丢。
6. **单条长 user 的行为变化**：最后一条 user 被剥离后若没有其他历史，`localCompress` 直接返回原文（不压缩当前任务）。这避免压缩用户当前问题，但与旧版“把单条长 user 也压一遍”不同；`contextMode=local` 下云端 prompt 可能比旧版大，但本地不再白跑一次。
7. **参数是编译期常量**：`LC_*` 不能通过 `/llm/config` 热调；运行时只能整体切换 `contextMode`/`mode`。若后续需要现场调参，建议改为可配置字段（本次按约束未扩大改动面）。
