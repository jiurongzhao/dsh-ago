# 反馈总线「原子化的原子化」— grain/path 层级 + decision/field 发射 + 元反馈（task-61）

> 配套：`control/feedback-bus.mjs`（实现）、`control/feedback-bus.test.mjs`（84 测试）、
> `control/hook.mjs`（decision/field 发射接入）。这是 v0.2.0 第二阶段，在 task-56
> （原子级 FeedbackBus）之上把反馈粒度再细分到「决策 / 字段 / 语句 / token」。
> 零修改 vendor/app/start/pack，不 commit、不装真机、不碰 3080/8080。

## 0. 概览

| 项 | 值 |
| --- | --- |
| unit.grain | `token \| statement \| atom \| decision \| field`（5 粒） |
| 聚合层级 | `token → statement → atom → operator → plan → session`（折扣 + grain 权重加权） |
| path / parentId | 数据局部性层级（`messages[2].content`）+ 调用树层级 |
| 发射器 | `submitAtom / submitDecision / submitField / submitStatement`（`submitToken` 保留，默认 off） |
| 采样率 | decision 1/100、field 1/100、atom 1/10、statement 1/1000、token **off(0)**（各 grain 独立可配） |
| 元反馈 | `metaFeedback(weights, thresholds, sampleRates, grainWeights)`，默认 no-op |
| 落盘 | 环形缓冲 + 批量落盘 `control/feedback.jsonl`（`flushBatch` 触发 + `flush()` 手动/退出） |
| 测试 | **84 passed / 0 failed**（`node control/feedback-bus.test.mjs`） |

## 1. Schema（FeedbackUnit 扩展）

在 task-56 的 `{id, atomId, opId, parentId, sessionId, planId, argsHash, status, score,
confidence, cost{tokens,ms}, errorType, ts}` 之上新增：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `grain` | `token\|statement\|atom\|decision\|field` | 发射粒度；缺省按 `atomId→atom`、`opId→atom`、否则 `statement` 推断 |
| `path` | string? | 数据局部性路径，如 `messages[2].content`、`tool.args.path`、`tool.bash.arguments.command` |
| `action` / `domain` / `module` / `export` / `tier` / `tierSource` | 透传 | 归一化字段之外的元数据**原样保留**（落盘取证与聚合过滤用） |

- `normalizeUnit` 现在**只要求** `atomId / opId / grain` 三者至少其一：decision/field/
  statement/token 单元无需 atomId/opId（否则抛错，语义与 task-56 一致）。
- 元数据透传保证 decision 行带 `domain/action/path/score/cost.ms`，field 行带
  `domain/path/action`——hook 发射时不再丢字段（实测证据见 §5）。

## 2. 层级（grain / path / parentId）

### 2.1 grain 聚合与层级 rollup

- `aggregate('grain')`：按 5 粒汇总 `calls/successRate/avgScore/avgCost/avgSignal`。
- `aggregate('path')`：按**精确 path** 汇总。
- `rollup()`：按层级 `token→statement→atom→operator→plan→session` 汇总——
  - `byGrain` 逐粒输出 `calls/ok/fail/partial/signal/weightedSignal`；
  - `operator / plan / session` 三层由 `opId / planId / sessionId` 上下文派生（不作 unit.grain 发射）；
  - `total` 是 `parentId` 树根节点的原始信用与 **grain 权重加权信用**（折扣 0.6 向上传播）。
- `creditWeighted(id)`：与 `credit(id)` 同构，但叶信号乘 `grainWeights[grain]`（默认全 1，
  不改变 task-56 结果）。

### 2.2 path 前缀滚动聚合

- `splitPath / parentPath / joinPathSegs`：`messages[2].content → messages[2] → messages`。
- `pathRollup()`：每个单元沿 path 祖先累加（`messages[2].content` 的 3 条 feedback 同时
  计入 `messages[2]` 与 `messages`），供「哪段数据改动最频繁/最危险」定位。

### 2.3 parentId 父子传播（折扣 0.6，正负信号都传播）

```
credit(u) = signal(u) + 0.6 · Σ credit(child)
```

decision/field/statement 单元可挂在 atom 下（`parentId`），信用折向 plan/session 根。
实测：`plan ← atom ← statement ← {field, decision}` 树上 `creditWeighted(plan)>1`。

## 3. hook.mjs 发射点（grain=decision / grain=field）

`hook.mjs` 新增惰性单例 `FeedbackBus`（`retain:false` 防长驻泄漏、`flushBatch:128`、
5s 定时 + `process.on('exit')` 落盘），通过 `emitDecision / emitField / emitAtom` 接入，
**默认 open、fail-open**（反馈失败绝不影响决策本身）：

| 决策/改写点 | grain | action | path 示例 |
| --- | --- | --- | --- |
| `call()` 顶层 policy 命中 deny | decision | `deny` | `executeToolBatch` |
| `call()` 顶层 policy 命中 redact | decision | `redact` | `Session.append` |
| `call()` 顶层 policy 命中 audit（放行） | decision | `allow` | `executeToolBatch` |
| `applySandboxRewrite` 沙箱改写 | decision | `rewrite` | `executeToolBatch` |
| `applyArgPolicyRewrite` 参数级 deny | decision | `deny` | `tool.<name>.args` |
| `applyArgPolicyRewrite` 参数级 redact | field | `redact` | `tool.<name>.arguments` |
| `applyArgPolicyRewrite` subagent 裁剪 | field | `prune` | `tool.<name>.tools` |
| `applyCallRules` allow / deny | decision | `allow`/`deny` | `tool.<name>.<matchField>` |
| `applyCallRules` set/rewrite/redact/truncate | field | `<action>` | `tool.<name>.<key>` |
| `applyOneRule` 元素 deny/disable | decision | `deny`/`disable` | `<matchField>` |
| `applyOneRule` 叶值 set/rewrite/redact/truncate/replace/order | field | `<action>` | `<actField>` |

- decision 携带 `domain/action/path/score/cost.ms`，field 携带 `domain/path/action/score`。
- 采样是**总线职责**：hook 无条件 `submitDecision/Field`，总线按 grain 采样率决定是否落盘
  （长驻进程 `retain:false` 不保留内存单元，只走采样 + 环形缓冲，热路径零聚合开销）。
- 环境开关：`MEMBRANE_FEEDBACK=0` 关闭；`MEMBRANE_FEEDBACK_LOG` 覆盖落盘；
  `MEMBRANE_FEEDBACK_SAMPLE=N`（0..1）覆盖各 grain 采样率（测试取证用）。

## 4. 采样 / 元反馈 / 环形缓冲

### 4.1 各 grain 独立采样（`DEFAULT_SAMPLE_RATES`）

| grain | 默认采样率 | 高价值全量 |
| --- | --- | --- |
| decision | **0.01**（1/100） | 否（纯采样率） |
| field | **0.01**（1/100） | 否 |
| atom / operator | **0.1**（1/10） | 是（`fail`/`errorType`/极端 score 全量，保持 task-56 语义） |
| statement | **0.001**（1/1000） | 否 |
| token | **0**（off） | 否 |

`_shouldPersist(unit) = _isHighValue(unit) || rng() < sampleRates[unit.grain]`；
高价值全量只对 atom/operator 生效，decision/field/statement/token 走纯 grain 采样率。

### 4.2 元反馈 `metaFeedback(adjust?)`

`adjust(weights, thresholds, sampleRates, grainWeights)` 可同时调四组参数；**默认 no-op**
（不传函数 → 四组都不变、`changed=false`）。测试可开：`(w,t,sr,gw)=>{ w.score=2;
t.highValueScore=0.8; sr.decision=0.5; gw.statement=2 }`。

### 4.3 环形缓冲 + 批量落盘

- `submit()` 通过采样门的单元进 `_ring`；`_ring.length >= flushBatch` 时一次 `appendFileSync`
  写整批；`flush()` 手动清空残余（退出/定时/测试手动调用）。
- `stats()/flush()` 返回 `sampled`（进缓冲）、`skipped`（被采样跳过）、`buffered`（待写）、
  `persisted`（已落盘），便于取证。
- 内存有界：`maxUnits`（>0 时超出丢最老单元）、`retain:false`（hook 用，不保留内存单元）。

## 5. 证据（测试）

`node control/feedback-bus.test.mjs` → **84 passed / 0 failed**，关键证据：

- grain/path 聚合：`aggregate('grain')` 4 类（atom×2 + statement + field + decision）、
  `aggregate('path')` `messages[2].content` calls=3、`pathRollup()` `messages` 祖先 calls=3。
- 层级 rollup：`operator` 含 `op.a`、`plan` 含 `p1`、`session` 含 `s1`、`total.roots=1`。
- 父子传播：全 ok 链 `credit(A)=1.96`；失败子拉低 `credit(A)=1.6`（负信号穿透 + 折扣）。
- 采样门：可编程 rng 序列验证 decision(0.005<0.01 采)/field(0.5 跳)/atom(0.5 跳)/
  statement(0.0005<0.001 采)/token(0 跳) → `sampled=2, skipped=3`。
- 环形缓冲：`flushBatch=3` 未达阈值不落盘、达阈值自动落盘、`flush()` 后 persisted=4。
- 元反馈：`sampleRates.decision→0.5`、`grainWeights.statement→2`、`before` 快照保留原值。
- hook 发射（构造调用）：`membrane.call(executeToolBatch, {command:'cat /etc/passwd'})`
  命中 thinking 档 deny → 返回 `denyReturn`、原函数未调用、feedback.jsonl 出现
  `grain=decision, action=deny`；`membrane.emitField({action:'rewrite'})` → `grain=field` 行。

## 6. 限制

1. **AST statement 级仅保留字段与 PoC 说明，不实现**：`statement` grain 已有发射器
   `submitStatement` + 采样（1/1000）+ 层级位置（token→statement→atom），但没有 AST
   statement 采集器——真实 statement 级需要解析 LLM 输出/工具结果的 AST 并逐句对齐
   path（如 `messages[2].content[3]`），本阶段只保留 schema 字段与 `submitStatement` PoC。
2. **field 发射依赖配置**：fine-grained 字段改写（`applyOneRule`/`applyCallRules`）与
   arg-policy redact 只在 `control/hooks/*.json` 或 `policy-matrix.json` 配了启用规则时才
   触发；当前仓库配置为宽松默认（fine 规则全 `enabled:false`、matrix 无 redact），故真实
   field 发射需启用相应规则后才会出现（测试用 `membrane.emitField` 直接驱动同一 helper）。
3. **采样是「落盘采样」而非「决策采样」**：总线内存聚合（`retain:true` 时）看到的是全部
   决策，采样只影响 JSONL；hook 用 `retain:false` 只落盘不聚合，故 hook 侧无内存聚合视图。
4. **折扣/权重是启发式**：`discount=0.6`、`grainWeights` 全 1 是经验默认，未做在线学习；
   `metaFeedback` 是扩展点（no-op），真正自适应调整需后续接入学习器。
5. **未改 vendor/app/start/pack**：发射只发生在 hook.mjs 已包装的 WRAP_TABLE / 刀 B/刀 C/刀 D
   路径；未包装的 export 不产生 feedback。默认 open、fail-open，不影响既有行为。
