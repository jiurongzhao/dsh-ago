# 历史压缩算法接入说明（SubmodularCompressor / QueryAwareCompressor）

## 概述

网关的 `ContextEngine.ruleSummary`（规则摘要，无模型依赖）现在支持三种历史压缩算法，
通过 `LlmGateway` 的配置字段 `compressAlgo` 选择：

| 取值     | 算法                              | 说明 |
|----------|-----------------------------------|------|
| `legacy` | TextRank + MMR（原有逻辑）         | 默认，行为与之前逐字节一致 |
| `submod` | `SubmodularCompressor`（次模选择） | 贪心最大化摘要覆盖度 |
| `qaware` | `QueryAwareCompressor`（查询感知） | 首尾句保留 + 按 query 相关度补足 |

## 配置方式

`POST /llm/config` 接受两个字段（与 `localResidency` 等并列）：

- `compressAlgo`：`"legacy" | "submod" | "qaware"`，非法值返回 `400 invalid compressAlgo`。
- `compressAlgoAutoFallback`：布尔，压缩器产出为空/异常时是否回退 legacy（默认 `true`）。

配置经 `saveConfig` 持久化到 `cfg.compressAlgo` / `cfg.compressAlgoAutoFallback`，
`loadConfig` 启动时恢复（非法 algo 不赋值，保留 `legacy`）。

## 分派与回退

分派单点在 `ruleSummary` 开头、原 legacy 逻辑之前：

1. `compressAlgo == "legacy"` 或上下文无消息 → 走原逻辑。
2. 非 legacy 且 `narrative`（非 system 消息的 content 列表）非空：
   - `submod`：`SubmodularCompressor.compress(narrative, budgetChars)`
   - `qaware`：`QueryAwareCompressor.compress(narrative, lastUser, budgetChars)`（query=最后一条 user）
3. 结果 `isNotBlank()` → 记录 `compressAlgoUsed` / `compressAlgoCalls`，构建输出并返回。
4. 空/异常 → 记 `compressAlgoUsed = "legacy"`；若 `compressAlgoAutoFallback` 则落到原逻辑，否则 `return body`（不压缩）。

该分派覆盖两条路径：`hybrid`（rule 模式 + localCompress 回退）与 `frugal`/`lean`
（`compressMiddle` → `ruleSummary(inner, 900)`），因两者都汇入 `ruleSummary`。
`localCompressBody`（SCP 升级路径，@2048 附近）不经过 `ruleSummary`，不受影响。

## 输出结构

submod / qaware 保留 `## 系统` / `## 事实表` / `## 当前任务` / lastUser 结构，
仅替换 user 消息中的摘要段，并使用各自标题：

- submod：`## 历史要点（Submodular）`
- qaware：`## 历史要点（Query-Aware）`

`compressMiddle` 剥标题时用
`replaceFirst(Regex("^## 历史要点[^\n]*\n"), "")` 兼容三种标题，之后
`substringBefore("\n## 当前任务")` 提取摘要文本不变。

## 可观测性

`GET /stats` 新增四项：`compressAlgo`（当前配置）、`compressAlgoAutoFallback`、
`compressAlgoUsed`（最近一次实际使用的算法，含回退）、`compressAlgoCalls`（累计成功次数）。
