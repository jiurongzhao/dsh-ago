# CognitiveScheduler 认知调度器 —— 目标栈/注意力/预算/反思（task-71）

> 与 `control/cognitive-scheduler.mjs`（实现）、`control/cognitive-scheduler.test.mjs`（54 测试）配套。
> 零修改 vendor/app/start/pack；不 commit、不装真机、不碰 3080/8080。
> 只读依赖：`control/feedback-bus.mjs`（选算子/信用/预算）、`control/closed-loop.mjs`（`normalizeOpNode` 归一化）。
> 可选注入：`aios-kernel.mjs`（`sys.op.call` / `sys.loop.run`，executor 鸭子类型）、`closed-loop.mjs`（replan 委托）。

## 0. 概览

| 项 | 值 |
| --- | --- |
| 状态机 | `observe→attend→select→execute→verify→(fail→reflect→update | success→update)`，update 回 observe |
| 终止 | `done`（目标栈空）/ `budget_exhausted`（tokens\|ms\|calls\|iterations）/ `loop_detected`（算子签名\|子目标深度）/ `cancelled`（cancelToken\|abandon） |
| 认知组件 | GoalStack（压栈/完成/回退）、WorkingMemory（容量/激活淘汰）、Attention（focus/优先级）、Budget（tokens/ms/calls/iterations） |
| 策略 | UCB（`bus.choose`）/ 规则（`ruleSelect`）/ LLM 注入（`llmSelect`）+ 可注入函数 |
| 反馈接入 | `bus.submit` 算子/verify/reflect 结果（iteration 为父节点形成信用树）、`bus.choose` 选算子、`bus.reallocateBudget` 预算再分配、`bus.failureAttribution` 驱动 reflect |
| 集成 | executor 默认走注入 kernel 的 `sys.op.call`；replan 可委托 injected `closedLoop.run` |
| 测试 | 54 passed / 0 failed（`node control/cognitive-scheduler.test.mjs`） |

## 1. 状态机图

```
                    ┌────────────────────────────────────────────┐
                    │   budget_exhausted / cancelled             │
                    │   （observe 边界与 update 集中检查）          │
                    └──────────────▲───────────▲─────────────────┘
                                   │           │
   ┌─────────┐   ┌────────┐   ┌────────┐   ┌─────────┐
   │ observe │──▶│ attend │──▶│ select │──▶│ execute │
   └─────────┘   └────────┘   └────────┘   └─────────┘
        ▲                                      │
        │                                      ▼
        │                                ┌─────────┐
        │                     fail       │ verify  │──pass──┐
        │              ┌─────────────────┴─────────┘        │
        │              ▼                                     │
        │        ┌─────────┐                                │
        └────────│ update  │◀─────── reflect（fail）◀────────┘
                 └─────────┘
                      │
                      ▼
            goals.size===0 → done
```

- 每轮 iteration = 一次完整 `observe→…→update`；`verify` fail 走 `reflect→update`（replan 在 reflect 内
  完成，不单独占状态），`verify` pass 完成当前目标（`GoalStack.complete`）后走 `update`。
- 终止在「observe 边界（`beginIteration`）」与「update 集中检查」两处统一判定，避免漏检。
- `reflect` 三态决策：`abandon`（取消）→ `rollback`（回退目标）→ 否则 `_replan`（子目标分解
  decompose / 原地精化 refine / 委托 closed-loop）。

## 2. 架构

```
CognitiveScheduler.run(goal, opts)
 ├─ GoalStack      push/peek/complete/rollback/pop —— 目标/子目标栈（父链+深度+children）
 ├─ WorkingMemory  write/read/decayAll —— 容量上限 + 激活×(decay^age) 淘汰最低激活项
 ├─ Attention      focus/current/reset —— salience×relevance 打分，保留前 maxFocus
 ├─ Budget         spend/exhausted/remaining —— tokens/ms/calls/iterations 四维
 ├─ 策略          _select —— UCB(bus.choose) / rule(ruleSelect+avoid) / llm(llmSelect) / 注入函数
 ├─ 反馈          bus.submit（算子/verify/reflect/iteration 信用树）+ aggregate + failureAttribution
 └─ 集成          executor(默认 kernel.syscall('sys.op.call')) / _replan(可委托 closedLoop.run)
```

### 2.1 接口（工厂 / 类）

```js
import { CognitiveScheduler, createCognitiveScheduler } from './cognitive-scheduler.mjs';

const sched = new CognitiveScheduler({
  bus: createFeedbackBus({ jsonlPath: null }), // 反馈总线（缺省新建内存态）
  kernel,          // 可选：鸭子类型 { syscall.call }，executor 缺省走 sys.op.call / run
  closedLoop,      // 可选：{ run }，replan 委托目标
  executor,        // async (opId, input, ctx) => 算子节点；可注入
  verifier,        // (goal, result, ctx) => { pass, score, reason }
  reflector,       // (failure, goal, result, ctx) => { avoid, replan, rollback, abandon, subgoals }
  observer,        // (goal, ctx) => { items:[{id,content,priority,salience,relevance}] }
  strategy,        // 'ucb' | 'rule' | 'llm' | function(candidates, ctx)
  ruleSelect,      // (candidates, ctx) => candidate；默认 defaultRuleSelect
  llmSelect,       // async (candidates, ctx) => candidate；strategy==='llm' 必填
  loopThreshold,   // 算子签名重复阈值（默认 3）
  maxSubgoalDepth, // 子目标深度上限（默认 3）
  budget,          // { maxTokens, maxMs, maxCalls, maxIterations }
  workingMemory,   // { capacity, decay }
  attention,       // { maxFocus }
});

const res = await sched.run({ goal: 'demo', operators: ['bad.op', 'good.op'] }, {});
// res: { state, reason, success, history, iterations, goals, attention,
//        workingMemory, budget, feedback:{aggregates,attribution}, trace, stats }
```

### 2.2 候选来源优先级

`_candidates` 依序取：`opts.operators` → `opts.candidates` → `goal.operators/candidates`（goal 为对象）→
`activeGoal.meta.operators`（子目标分解时注入）→ 注意力 focus 中携带 `op/opId/operator` 的项。候选可为
字符串（`'op'`）或对象 `{ id, opId, input, cost, priority, domain }`，统一经 `normalizeCandidate` 归一。

## 3. 算法

### 3.1 目标栈（SOAR goal stack）

- `push(goal, {parentId, avoid, operators})`：新目标压栈，`depth = top.depth+1`，维护父链与 `children`。
- `complete(id)`：从栈顶到 `id`（含）整体出栈，全部标记 `achieved` 归档 —— 子目标完成即吸收进父目标。
- `rollback(id)`：同区间出栈标记 `aborted` —— 失败回退；`pop()` 弹栈顶并标记 `aborted`。
- `snapshot()`：active/completed/aborted 三视图。

### 3.2 工作记忆（ACT-R 激活扩散 + 容量）

- 容量 `capacity` 满时淘汰「最低激活」项：`activation × decay^(age/1000)`，`priority` 作次要 tie-break。
- `write` 幂等（同 id 覆盖并刷新 LRU 序），`decayAll` 每轮按 `decay` 衰减，模拟激活扩散随时间的遗忘。

### 3.3 注意力（focus 集合）

- 打分 `priority = salience × relevance`（显式 `priority` 优先），降序保留前 `maxFocus`，
  输出 `focus` 集合与 `priorities` 映射，供 select 作为候选/优先级来源。

### 3.4 预算（AIOS 资源预算）

- 四维累计 `{tokens, ms, calls, iterations}`，各自可选上限；`exhausted()` 任一超限即终止，
  `reason()` 给出具体维度。`allocateBudget()` 委托 `bus.reallocateBudget` 按「边际收益/成本」迁移
  预算（从最低边际迁往最高边际，`shift` 比例 + `threshold` 门限）。

### 3.5 策略选择（多臂老虎机 + 规则 + LLM）

- **UCB**：`bus.choose(candidates, { level:'op', budget:剩余tokens })`，UCB1 = `avgSignal + c·√(ln N/(n+1))`，
  未采样候选（n=0）获得探索奖励；剩余 token 预算过滤不可负担候选。
- **规则**：`ruleSelect` 依 `avoid` 过滤 → `priority` 降序 → `cost` 升序 → 反馈 `avgSignal` 降序 → id 序。
- **LLM 注入**：`strategy:'llm'` 时调用 `llmSelect(candidates, ctx)`；`strategy` 亦可是任意 `async` 函数。

### 3.6 循环检测（算子签名 + 子目标深度）

- 算子级：`signature = goalText(activeGoal) + '|' + opId + '|' + sha256(input)`，同签名重复 ≥ `loopThreshold`
  即 `loop_detected` —— 捕获「同目标同算子同输入」的无进展重试（原地 refine 不改 goalText，故能命中）。
- 结构级：reflect 要 decompose 时若 `active.depth >= maxSubgoalDepth`，直接终止 `loop_detected`，防无限子目标分解。
- 算子节点本身返回 `status:'loop'/'cancelled'` 也映射为对应终止。

### 3.7 失败反射重规划（Reflexion）

`reflector` 返回 `{ avoid, replan, rollback, abandon, subgoals }`：
- `abandon` → 取消；`rollback` → 回退当前目标（栈空则取消）。
- 否则 `_replan`：有 `subgoals` → decompose（压入精化子目标，携带 `avoid` 与 `operators`）；
  无子目标 → 原地 refine（当前目标 `meta.avoid` 追加失败算子，下一轮 select 避开）；注入 `closedLoop`
  且 `reflection.delegate===true`（或 `delegateReplan===true`）→ 委托 `closedLoop.run` 复计划。

## 4. 理论引用

| 来源 | 映射 |
| --- | --- |
| SOAR | 目标栈（goal/subgoal 压栈·完成·回退）、算子优先级、僵局（失败）驱动的子目标分解与回退 |
| ACT-R | 工作记忆容量与激活扩散淘汰、注意力 focus 集合、产生式选择（规则策略） |
| CoALA | 模块化认知架构：记忆（工作/长期）、动作空间（算子）、决策循环（observe→…→update）、反思 |
| AIOS | 智能体 OS 的调度器 + 资源预算（tokens/时间/调用数）+ 系统调用（sys.op.call / sys.loop.run） |
| Reflexion | 失败归因驱动的口头自反记忆与重规划（reflect→replan） |
| UCB1 / 多臂老虎机 | 探索-利用平衡的算子选择（经 feedback-bus 信用统计） |

## 5. 证据（实测）

```
$ node --check control/cognitive-scheduler.mjs   # 通过
$ node --check control/cognitive-scheduler.test.mjs   # 通过
$ node control/cognitive-scheduler.test.mjs
结果：54 passed, 0 failed
```

覆盖：目标栈（压/弹/完成/回退 + 快照归档）、工作记忆（容量淘汰/衰减/遗忘）、注意力（focus/优先级/reset）、
预算（tokens/ms/calls 耗尽 + 边际收益再分配）、策略（UCB 探索与利用、规则注入与 avoid、LLM 注入）、
失败→reflect→replan→成功（调用序列 `bad.op→good.op` + 状态机路径断言）、循环检测（算子签名重复 3 轮 +
子目标深度保护）、feedback 统计联动（`bad.op` fail=1 / `good.op` ok=1、失败归因、iteration 信用树、
失败算子 avgSignal < 成功算子）、取消（cancelToken）。

## 6. 限制（如实记录）

- **executor 缺省能力弱**：未注入 kernel 时默认 executor 仅返回 `ok` echo；真实运行须注入 `executor`
  或 `kernel`（`aios-kernel` 的 `sys.op.call`）。LLM 策略缺省无实现，须注入 `llmSelect`。
- **循环检测是启发式**：算子签名基于「目标文本+算子+输入哈希」，语义等价但文本不同的目标不会被识别为
  同环；子目标深度是粗粒度护栏，不能证明语义收敛。
- **工作记忆淘汰近似**：`age` 以毫秒计，同毫秒写入时靠 `priority` 次键打破平局；未做真实激活扩散图。
- **反馈统计依赖 `retain`**：默认 `bus.retain===true` 才保留内存单元供 `aggregate/choose`；长驻进程
  若设 `retain:false`，UCB/规则策略将退化为冷启动（全 n=0）。
- **closed-loop 委托默认关闭**：需显式 `delegateReplan:true` 或 `reflection.delegate:true`，否则 replan
  走本地 decompose/refine；两者语义不同（委托重走 plan→verify 状态机，本地只做目标栈操作）。
- **未接真机/3080/8080**：本实现与测试为纯内存/进程内，不触发网络或设备资源。
