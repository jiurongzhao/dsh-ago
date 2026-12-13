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

## 固定开销压缩（2026-12-14 01:3x 实测）

固定开销构成（同一 system≈700 token + 3 个工具）：

| 组成 | prompt_tokens | 说明 |
|---|---|---|
| 仅 system | 699 | 约 700 |
| system + 3 工具 | 1107 | **工具 schema 约 408 token** |
| 无 system 短问答 | 5 | 基线 |

### 关键发现：云端前缀缓存已命中 81%

lean 模式同一前缀重复请求：`prompt=1101, cache_hit=896`（81% 命中，按 1/10 计价）。
→ **实际成本 ≈ 896×0.1 + 205 = 约 296 token 等效**，远低于账面 1101。

### 新增两个固定开销瓦片

| 瓦片 | 做法 | 实测 | 代价 |
|---|---|---|---|
| `shrink_tools` | 工具描述截断 80 字 + 递归删参数 description | 约 −11 token（描述短时收益小） | 无 |
| `shrink_sys` | 系统提示空白归一/去空行/去重行 | 约 −5 token | 无 |
| `tools_off` | **纯问答轮剥离整个 tools**（动作词检测保留工具） | **−371 token（1102→731，−34%）** | 前缀缓存失效（hit=0） |

### 成本经济学（重要）

| 模式 | 账面 token | 前缀命中 | 等效成本 | 适用 |
|---|---|---|---|---|
| lean（保工具） | 1102 | 896（81%） | **≈296** | **agent 多轮**（前缀稳定，缓存吃满） |
| chat（剥工具） | 731 | 0 | 731 | 一次性问答（无缓存可言） |

结论：**多轮 agent 用 lean（保住缓存）比 chat 更省钱**；一次性问答用 chat 账面更省。
工具调用能力实测无损（chat 模式下动作请求仍正确产出 `bash` tool_call）。

## 预设模式（更新为 8 种）

| 模式 | 瓦片 | 场景 |
|---|---|---|
| cache | prefix+cache | 日常最快 |
| memory | +plan | 记得目标/决策 |
| compress | +middle+rule | 长历史 |
| frugal | +middle+tools+rule | agent（工具输出多） |
| **lean** | +middle+tools+shrink_tools+shrink_sys+rule | **agent 多轮（推荐）** |
| **chat** | +shrink_sys+tools_off+middle+rule | 一次性问答 |
| hybrid | 全部 | 极致省 token |
| local | prefix+middle+rule+local | 离线 |

## 无云端（纯本地 7B）对比（2026-12-14 01:5x）

同提示词，服务端都是"网关 force=local，本地 7B（Q4_K_M, ctx1024）"：

| 场景 | 云端（直连） | 本地 7B |
|---|---|---|
| 简单事实 | 0.27s，答"北京" ✓ | 1.44s，答"北京" ✓ |
| 写快排代码 | 0.55s，完整代码 ✓ | **37.7s，只输出思考、没有代码** ✗ |
| 工具判断 | 0.24s，`get_current_time` ✓ | **36.8s，没有答案**（思考占满） ✗ |
| 数学推理（50 人×60%×40%） | 0.27s，答 12 ✓ | 120 token 内未答出 ✗ |
| 中文写作 | 0.52s，句子通顺 ✓ | 20.6s，句子尚可 ⚠️ |

原因：R1 蒸馏 7B 是"思考型"模型，`reasoning_content` 会吃掉全部 token 预算，
且 11 tok/s 让 400 token 要 37 秒；ctx 只有 1024，长历史必须压缩后才能进。

结论：**无云端时，本地 7B 只能做压缩/简单事实/离线兜底**；代码、工具、复杂推理必须云端。
