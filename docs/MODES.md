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

## 有云端辅助 vs 纯本地（同 5 项任务，2026-12-14 01:5x）

| 场景 | 有云端辅助（云回答，本地可辅助） | 纯本地 7B |
|---|---|---|
| 简单事实 | 0.56s，32p/1c，「北京」✓ | 1.42s，11p/10c，「北京」✓ |
| 写快排代码 | **0.56s，37p/88c，完整代码 ✓** | **28.1s，16p/300c，只有思考没代码 ✗** |
| 工具判断 | **0.38s，39p/3c，`get_current_time` ✓** | **27.5s，19p/300c，思考占满无答案 ✗** |
| 数学推理 | **0.30s，51p/1c，「12」✓** | 18.5s，34p/197c，未给出最终数字 ✗ |
| 中文写作 | 0.54s，37p/31c，通顺 ✓ | 21.5s，16p/226c，尚可 ⚠️ |

缓存：云端路径第 2 次 0.0s（`_cached=True`）；纯本地本身耗时 18–28s，缓存只在重复请求时略过。
结论：**有云端时一切正常；纯本地只能撑简单事实/写作，代码/工具/推理全部不可用**（R1 蒸馏把 token 花在思考上）。

## 本地辅助 vs 纯官方：详细对比（2026-12-14 02:5x，同请求同模型）

| 场景 | 纯官方（直连，全量历史） | 本地辅助（hybrid：本地 7B 压缩 → 云端回答） | token 变化 | 质量 |
|---|---|---|---|---|
| 短对话（2 条） | 17 tok / 0.45 s | 37 tok / 0.38 s | +118%（绝对值+20） | 都答 `2` ✓ |
| 长历史（10 条 / 3.6KB） | 2159 tok / 0.29 s | **645 tok / 46.9 s** | **−70%** | 都答对代号/预算 ✓ |
| 工具会话（2KB 工具输出） | 984 tok / 0.35 s | **129 tok / 30.6 s** | **−87%** | 都答对代号 ✓ |

### 结论

1. **短对话不要用本地辅助**：省不了钱，反而多 20 token（事实表/计划开销）；
2. **长历史/工具会话本地辅助收益巨大**（−70%~−87% 云 token），但代价是**本地压缩 30–47 秒**；
3. 时间敏感场景可退一步用**规则压缩**（约 −40%~−60% token，0.3 s 级延迟）；
4. 所有场景质量都保住了关键事实（AURORA-7731 / 5 美元）。

### 推荐组合

| 场景 | 模式 |
|---|---|
| 短对话/交互首问 | cache 或 lean（不压缩） |
| 长对话/agent（可等 30s） | hybrid（本地 7B 压缩，省 70–87% token） |
| 长对话但要快 | frugal/lean（规则压缩，省 40–60%，<1s） |
| 完全离线 | local（仅简单任务） |

## 默认策略：auto（2026-12-14 03:1x 验证）

`mode=auto`（默认）按**当前请求规模**自动选择，不再需要手动切：

```
长会话 ⇔ 消息 > 8 条 或 字符 > 2000
  长 → hybrid 瓦片（prefix+cache+middle+tools+facts+plan+rule+local+cloudsum）
       本地不可用（residency=off 或模型文件缺失）→ frugal 瓦片（规则压缩）
  短 → lean 瓦片（prefix+cache+tools+middle+shrink_tools+shrink_sys+rule）
```

真机验证：

| 请求 | auto 选择 | 结果 |
|---|---|---|
| 短（2 条） | lean 瓦片 | prompt 36，0.4s，答对 |
| 长（9 条 ~2.6KB） | hybrid 瓦片 | prompt 268，0.7s，答对（规则压缩路径；若本地 7B 在跑则走本地压缩，token 更低但慢 30–47s） |

注意点（已修）：
- 显式 `POST /llm/config {"mode":"..."}` 优先于持久化的旧值（避免 auto 被旧的 hybrid 覆盖）；
- `resetBudget:true` 同时清空会话 token 统计，避免历史累积干扰判定；
- 短输入低于目标字数时不做压缩（避免反向增 token）。

## 内置小模型（APK bundle，2026-12-14 11:xx）

选型：**Qwen3-1.7B-Instruct UD-Q4_K_XL**（1.08GB，Apache-2.0，社区最常用小模型）。
理由/实测（同 3.6KB 长历史压缩）：

| 本地模型 | 压缩方式 | 云端 prompt | 本地耗时 | 备注 |
|---|---|---|---|---|
| 无（规则压缩） | TextRank+MMR | 1206 | **0.5 s** | 默认 auto 长会话 |
| Qwen3-1.7B（非思考） | chat+enable_thinking=false | **477** | 31 s | 省 60% token |
| R1-Distill-7B | 思考型 | 645 | 47 s | 慢、收益小 |
| R1-Distill-1.5B | 思考型 | 1003 | 39 s | 思考占 token，反而更差 |

机制：
- APK `assets/llm/model.gguf`（+ model.sha256）→ 首启流式释放到 `files/llm/model.gguf`，sha256 流式校验（避免 1.1GB 一次性读入 OOM）；
- 构建：`bundle_model_url` 输入（CI 从 GitHub release 下载后打包）；APK 约 1.19GB；
- 本地补全统一走 `/v1/chat/completions` + `chat_template_kwargs.enable_thinking=false`（Qwen3 生效，其它模板忽略）。

## 默认模式（更新）

出厂默认：`mode=auto` + `localResidency=ondemand`（两者均无需手动切换）。

默认链路按**当前请求规模 + 本地可用性**确定：

| 条件 | 生效预设 | 行为 |
|---|---|---|
| 短会话（消息 ≤ 8 条且字符 ≤ 2000） | `lean` | 不压缩，保留工具与前缀缓存，延迟最低 |
| 长会话 + 本地可用 | `hybrid` | 本地 Qwen3-1.7B 压缩；`ondemand` 后台自动拉起本地模型，首次请求走规则回退，就绪后云端 token 降 60%~87% |
| 长会话 + `localResidency=off` | `frugal` | 不启动本地，走规则压缩（<1s），避免等待 |
| 长会话 + 本地模型文件缺失（`LlmEngine.status(ctx).ready == false`） | `frugal` | 直接规则压缩，避免等待本地启动 |

即：**短 → lean；长 → hybrid（ondemand 自动拉起）；本地不可用 → frugal；10 分钟空闲自动卸载**。

- 空闲卸载由 `LlmEngine.idleUnloadMs` 控制，默认 10 分钟；看门狗每 60s 检查一次，超时自动停掉推理进程释放内存，下次长会话再按需拉起；
- `GET /llm/gateway/stats` 的 `lastModeReason` 会写明选择原因，例如 `long+hybrid(local-ready)`、`long+frugal(local-off)`、`long+frugal(local-missing)`；
- 本地模型：内置 Qwen3-1.7B 为唯一本地模型（7B/1.5B 已删）。
