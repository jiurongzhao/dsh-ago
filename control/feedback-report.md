# FeedbackBus 刀 D — 原子级反馈总线（task-56）

> 与 `control/feedback-bus.mjs`（实现）、`control/feedback-bus.test.mjs`（49 测试）配套。
> 零修改 vendor/app，不 commit、不装真机、不碰 3080/8080。
> 数据源只读：`control/atoms.json`（860 原子）、`control/operators/registry.json`（89 算子）。

## 0. 概览

| 项 | 值 |
| --- | --- |
| 原子映射源 | `control/atoms.json`，860 原子（`atomId = d0.export.<package>.<export>`） |
| 算子映射源 | `control/operators/registry.json`，89 算子（`opId = <domain>.<name>`） |
| 信用折扣系数 | `discount`，默认 **0.6**（沿调用树向上传播） |
| 选择策略 | UCB1（默认）或 epsilon-greedy（`epsilon=0.1`） |
| 采样率 | 默认 **1/10** 原子落盘；高价值（失败/极端分数）全量 |
| 落盘 | `control/feedback.jsonl`（append-only，可选采样） |
| 测试 | 49 passed / 0 failed（`node control/feedback-bus.test.mjs`） |

## 1. Schema（FeedbackUnit）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | string | 单元 id（缺省自动 `u-*`） |
| `atomId` | string? | 原子 id（`d0.export.<package>.<export>`）；与 `opId` 至少一 |
| `opId` | string? | 算子 id（`<domain>.<name>`） |
| `parentId` | string? | 父单元 id（调用树信用传播） |
| `sessionId` | string? | 会话 |
| `planId` | string? | 计划/D0 执行 |
| `argsHash` | string? | 参数 sha256 前 16 hex |
| `status` | `ok\|fail\|partial` | 归一化状态（`success/done→ok`，`error/failed/timeout→fail`，其余→partial） |
| `score` | number(0..1)? | 质量分（clamp 到 [0,1]） |
| `confidence` | number(0..1)? | 置信度 |
| `cost` | `{tokens, ms}` | 代价（缺省 0） |
| `errorType` | string? | 失败类型（缺省 `fail` 时 `unknown`） |
| `ts` | string | ISO 时间戳（缺省 now） |

- `signal(unit)`：有 `score` → `2*score-1`；否则 `ok→+1`、`fail→-1`、`partial→0`。得到有符号信号 ∈ [-1,+1]。

## 2. 算法

### 2.1 聚合 `aggregate(by)`（by ∈ atomId|opId|planId|sessionId）
每键输出 `calls / successRate(=ok/calls) / avgScore / avgCost{tokens,ms} / avgConfidence / avgSignal / ok / fail / partial`，按 calls 降序。

### 2.2 信用分配（沿调用树向上传播，折扣 0.6）
递归式（discounted return，PRM/RL 口径）：

```
credit(u) = signal(u) + discount · Σ credit(child)
```

- 叶节点 `credit = signal`；父节点叠加折扣后的子信用；正/负信号**都**向上传播。
- 实测（全 ok, score=1）：`credit(C)=1`、`credit(B)=1+0.6=1.6`、`credit(A)=1+0.6·1.6=1.96`；
  给 B 再加一个失败子（signal=-1）后 `credit(A)=1.6`（负信号穿透两层、折扣生效）。
- `credit(id)` 返回 `{signal, inherited, total, children, depth}`，带缓存、`maxCreditDepth=128` 防环。

### 2.3 失败归因 `failureAttribution()`
按 `(atomId|opId)::errorType` 分组，输出 `count / firstTs / lastTs / planIds / sessionIds / sampleIds`，按 count 降序——把失败定位到「哪个原子 + 哪类错 + 哪些会话/计划」。

### 2.4 选择 `choose(candidates, {budget, level})`
- **UCB1**：`value = avgSignal + c·sqrt(ln(N+1)/(n+1))`（`c=√2`，n=0 时探索奖励无穷 → 强制探索）。
- **epsilon-greedy**：以 `epsilon` 概率随机探索，否则选 `avgSignal`（平局看 successRate，再平局看 n）。
- **预算**：先滤掉 `cost > budget` 的候选；全不可负担时退回最便宜者。
- 返回 `{chosen, candidates(含 value/n/avgSignal), explored, strategy, level, budget}`。

### 2.5 预算再分配 `reallocateBudget({total, items, ...})`
`marginal = benefit / cost`；找最低/最高边际，若 `Δmarginal > threshold`，把最低边际项的 `shift`（默认 20%）预算迁往最高边际项（不低于 `minPerItem`）。返回 `{alloc, moved, from, to, marginals, rationale}`。

### 2.6 元反馈 `metaFeedback(adjust?)`
保留接口：默认**不动**（返回 `changed:false` + 当前 `weights/thresholds`）；传 `adjust(weights, thresholds)` 才可调。默认权重/阈值：
`weights={successRate:1, score:1, confidence:1, cost:0.3}`、`thresholds={highValueScore:0.9, lowValueScore:0.1, minSuccessRate:0.5}`。

### 2.7 采样 + JSONL
- 高价值（`status=fail` 或 `errorType` 或 `score≥0.9` 或 `score≤0.1`）→ **全量**落盘。
- 其余按 `rng() < sampleRate`（默认 0.1 = 1/10）落盘；内存聚合不受采样影响（全量在内存）。
- `control/feedback.jsonl` 一行一 JSON（append-only）。

## 3. 原子接入（不修改 vendor）

- `loadAtoms(ATOMS_PATH)` 建 `byId / byPackage / byExport` 三张映射；`getAtom(atomId)` 取 `{package,module,effect_class,wrappability,status}`。
- `wrapAtom(bus, atomId, fn, opts)` / `wrapOp(bus, opId, fn, opts)`：返回 `async (...args)` 包装，自动计时 `cost.ms`、算 `argsHash`、成功记 `score=1`（可覆盖）、失败记 `score=0 + errorType` 并原样重抛；透传返回值，不改原函数语义。
- hook 接入点（示例，见 `feedback-bus.mjs` 末尾注释）：
  1. **executeToolBatch**：`wrapOp(bus,'tool.bash',handler,{sessionId,planId})` —— 工具调用结果记分；
  2. **Session / llm adapter**：`wrapAtom(bus,'d0.export.<pkg>.<export>',adapterCall,{cost:{tokens}})` —— 单次 LLM 调用即一个原子信号；
  3. **D0 计划执行**：父原子 + 子算子用 `parentId` 串成调用树 → 信用沿树传播。

## 4. 引用（设计来源）

| 来源 | 借鉴点 |
| --- | --- |
| **Reflexion** (Shinn et al., 2023) | 口头自反记忆：失败归因（atomId+errorType）→ 供后续计划规避；本实现 `failureAttribution()` 对应其「episodic/self-reflective」失败记忆。 |
| **PRM / 过程奖励模型** (Lightman et al., 2023) | 逐步奖励 + 信用分配：`signal + discount·Σchild` 的递归 credit 即过程奖励向上传播。 |
| **Voyager** (Wang et al., 2023) | 技能库 + 自检反馈：原子/算子级正负信号 + `choose` 选技能，对应其 skill library 的验证与复用。 |
| **UCB1 / Thompson** (Auer et al., 2002) | 多臂老虎机探索-利用：UCB1 默认策略（`ε-greedy` 备选），Thompson 记为未来扩展。 |

## 5. 证据（测试结果）

`node control/feedback-bus.test.mjs` → **49 passed, 0 failed**，覆盖：

- atoms.json 映射：860 原子、`d0.export.cordis-plugin-group.default → package=cordis-plugin-group, effect_class=ctx`；
- 正负信号：`ok→+1`、`fail→-1`、`score=0.9→+0.8`；聚合 `calls=3 / successRate=2/3 / avgScore / avgCost`；
- 父子信用：`C=1, B=1.6, A=1.96`；失败子把 `A` 拉低到 `1.6`（折扣 0.6 + 负信号传播）；
- 失败归因：`x.fn::TypeError count=2`、session 上下文；
- UCB1 选历史更好者；epsilon exploit/explore 分叉；预算内选便宜者；
- 预算再分配：`from=b to=a moved=1`；低于阈值不迁移；
- 采样：rng=0.5 时普通原子跳过、失败/高分全量；`sampleRate=1` 全量；JSONL 行可解析；
- 元反馈：默认 `changed=false`，`adjust` 后 `weights/thresholds` 变；
- wrapAtom：正/负路径透传返回值/原样抛错、记 `score/errorType/argsHash`。

复算命令：
```
node --check control/feedback-bus.mjs && node --check control/feedback-bus.test.mjs
node control/feedback-bus.test.mjs
node control/feedback-bus.mjs   # 演示：stats/aggregate/choose/reallocate
```

## 6. 限制（如实记录）

- **信号是启发式**：score/confidence 需由上层（PRM/验证器/hook 记分）供给，总线自身不产真奖励。
- **信用只按 `parentId` 显式链路传播**：未接 hook 时不自动建调用树；D0/hook 需显式传 `parentId`。
- **UCB1 用有符号 avgSignal**（非 [0,1] 收益），与经典 reward∈[0,1] 有差异；`signal=2·score-1` 是其线性映射。
- **采样用注入 `rng`**：默认 `Math.random`，不可复现；测试用固定 rng 验证确定性。
- **`metaFeedback()` 默认 no-op**：只留扩展点，未接在线学习；Thompson 采样未实现。
- **JSONL 只在 `submit` 时落盘**：无重放/去重/压缩；内存聚合随进程生命周期，不跨进程持久。
- **信用缓存**：每次 submit 清缓存，深度受 `maxCreditDepth=128` 限制，超深或成环树会被截断。
- **不改 vendor/app**：接入点仍是「钩子包裹」方案，未改执行引擎；生产启用需在 hook.mjs 显式装配。
