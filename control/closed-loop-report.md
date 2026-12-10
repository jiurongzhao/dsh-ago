# ClosedLoop 闭环调度器 —— 反馈驱动 plan→verify→reflect→replan（task-58）

> 与 `control/closed-loop.mjs`（实现）、`control/closed-loop.test.mjs`（38 测试）配套。
> 零修改 vendor/app、runtime/aios/start/pack；不 commit、不装真机、不碰 3080/8080。
> 只读依赖：`control/operator-runtime.mjs`（算子 IR 调度）、`control/feedback-bus.mjs`（反馈总线）。

## 0. 概览

| 项 | 值 |
| --- | --- |
| 状态机 | `plan→execute→verify→(fail→reflect→replan | success→memory.write→learn)` |
| 终止 | `done`（verify pass）/ `budget_exhausted`（tokens\|ms）/ `max_iterations` / `loop_detected` / `cancelled` |
| 反馈接入 | `feedback-bus.mjs`：submit 结果、`aggregate('opId')` 读聚合、`choose`（UCB/ε）选算子、`reallocateBudget` 预算再分配、`failureAttribution` 驱动 replan |
| 执行器 | 可注入 `executor`，默认接 `operator-runtime.call` |
| 调用树 | `iteration → plan/step/verify/reflect/replan/memory/learn`，每步挂算子子调用（`parentId` 闭合） |
| 预算 | `{maxIterations, maxTokens, maxMs}`，累计 tokens/ms 跨迭代 |
| 测试 | 38 passed / 0 failed（`node control/closed-loop.test.mjs`） |

## 1. 状态机图

```
                     ┌────────────────────────────────────────────┐
                     │               budget_exhausted             │
                     │         max_iterations / cancelled         │
                     │              （任一尝试边界检查）             │
                     └──────────────▲─────────────▲───────────────┘
                                    │             │
   ┌──────┐    ┌─────────┐    ┌──────────┐   ┌────────┐
   │ plan │───▶│ execute │───▶│  verify  │──▶│  pass  │──▶ memory.write ──▶ learn ──▶ done
   └──────┘    └─────────┘    └──────────┘   └────────┘      (success)
                   ▲               │ fail
                   │               ▼
                   │         ┌─────────┐     ┌─────────┐
                   └─────────│ replan  │◀────│ reflect │
                             └─────────┘     └─────────┘
                                  │
                                  ▼
                          planHash 已见 → loop_detected
```

- 每次「尝试（iteration）」= 一次 `execute→verify`；`reflect→replan` 是失败尝试的尾部，
  replan 产出的新计划直接进入下一次尝试的 `execute`（不重复走 `plan`）。
- `plan` 状态仅在首个尝试出现一次；`replan` 复用 `planner`（注入 `reflection` 上下文）。
- 终止在尝试边界集中检查：`max_iterations`（`iterationIndex+1 >= maxIterations`）、
  `cancelled`（`cancelToken.cancelled`）、`budget_exhausted`（`spent.tokens >= maxTokens`
  或 `spent.ms >= maxMs`）。

## 2. 接口

### 2.1 工厂 / 类

```js
import { ClosedLoop, createClosedLoop } from './closed-loop.mjs';

const loop = new ClosedLoop({
  bus: new FeedbackBus({ jsonlPath: null }),   // 反馈总线（缺省新建内存态）
  executor,       // async (opId, input, ctx) => 算子节点；缺省 operator-runtime.call
  planner,        // (goal, ctx) => {goal, why, steps:[{op|opId, input, candidates?}]}
  verifier,       // (goal, results) => {pass, score, reason}
  reflector,      // (failure, plan, results) => {hypothesis, avoid, retry}
  learner,        // (plan, results, feedback) => {lessons, updated}
  memory,         // {write, read, all, size}
  budget,         // {maxIterations, maxTokens, maxMs}
  tokenCost,      // (opId, input) => tokens（缺省 0）
  sessionId, planId,
});
const res = await loop.run(goal, opts); // opts 可覆盖 planner/verifier/…/budget/cancelToken
```

### 2.2 `run(goal)` 返回结构

```js
{
  goal, sessionId, planId,
  state,          // done|budget_exhausted|max_iterations|loop_detected|cancelled
  reason,         // 终止原因文本
  success,        // bool（= verify pass）
  history,        // 状态序列（供断言状态机路径）
  iterations,     // [{index, planHash, status, steps, verify, reflect, replan, memory, learn}]
  budget,         // {...budget, spentTokens, spentMs, iterations}
  feedback,       // {aggregates, attribution}（bus.feedbackSnapshot）
  tree, trace,    // 调用树（根节点 + 扁平 trace，parentId 闭合）
  stats,          // {bus, memorySize}
}
```

### 2.3 反馈驱动选择 / 预算再分配

- `selectOperator(candidates, {budget})` → 委托 `bus.choose(candidates, {level:'op'})`：
  步骤声明 `candidates` 数组时，执行阶段用 UCB1（默认）或 ε-greedy 从中选算子，
  并记录 `selectedBy='feedback'` 与 `chosen {id, value, n}`。
- `reallocateOperatorBudget({total, items, shift, threshold})` → 委托
  `bus.reallocateBudget`：以聚合 `avgScore/avgSignal` 为 `benefit`、`avgCost.ms` 为
  `cost`（无成本观测回退 1），按 `marginal = benefit/cost` 在候选间迁移预算。
- `feedbackSnapshot()` → `{aggregates: bus.aggregate('opId'), attribution: bus.failureAttribution()}`。

### 2.4 反馈提交

每步 `submit(opId, status, score, parentId, cost, {errorType})` 写入总线，形成
`iteration → plan/step/verify/reflect/replan/memory/learn` 的信用树（`parentId` 链路），
供 `credit()` 折扣传播与 `failureAttribution()` 归因。

## 3. 算法 / 关键点

- **失败归因驱动 replan**：verify fail 后 `failureAttribution()` 按 `(opId)::errorType`
  聚合失败，`reflector` 输出 `{hypothesis, avoid}`；`planner` 以 `reflection` 为上下文
  生成规避失败算子的新计划（defaultPlanner 用 `avoid` 替换步骤）。
- **循环检测（两级）**：算子级——执行器返回 `status='loop'`（operator-runtime 的
  LOOP_DETECTED）→ 立即 `loop_detected`；计划级——`hashPlan(steps)`（sha256 前 16 hex，
  对 `{op,input}` 稳定序列化）命中 `seenPlans` → 无进展，`loop_detected`。
- **预算**：`tokenCost()` 估计 + 执行器 `durationMs` 累计进 `spent`；在每步执行前与
  每次尝试边界检查 `spent.tokens >= maxTokens` / `spent.ms >= maxMs`。

## 4. 引用（设计来源）

| 来源 | 借鉴点 |
| --- | --- |
| **Reflexion** (Shinn et al., 2023) | 口头自反记忆 + 失败归因驱动重试：`verify→reflect→replan` 对应其「生成→自评→自我反思→重试」循环；`failureAttribution()` 提供反思所需的失败信号。 |
| **PRM / 过程奖励模型** (Lightman et al., 2023) | 逐步奖励 + 信用分配：verify 每步记分、沿调用树 `parentId` 折扣传播（复用 feedback-bus 的 `credit = signal + discount·Σchild`）。 |
| **CoALA** (Sumers et al., 2023) | 模块化认知架构：`plan`（决策/规划）、`execute`（动作空间）、`reflect`（内部反馈）、`memory.write`（情景记忆）、`learn`（过程记忆）的模块边界与信息流。 |
| **AIOS** (Mei et al., 2024) | 智能体 OS：调度器（本状态机）+ 记忆管理（memory）+ 资源预算（tokens/ms 上限、预算再分配）——闭环调度器作为其 agent scheduler 的反馈增强版。 |
| **UCB1 / ε-greedy** (Auer et al., 2002) | 多臂老虎机探索-利用：算子选择沿用 feedback-bus 的 UCB1（默认）/ ε-greedy。 |

## 5. 证据（测试结果）

`node control/closed-loop.test.mjs` → **38 passed, 0 failed**，覆盖：

- **失败→reflect→replan→成功**：`state=done / success`，`planner` 恰好被调 2 次
  （initial + replan），调用序列 `bad.op → good.op`，history 含 `plan,execute,verify,reflect,replan`，
  迭代 2 次（`iterations[0]=verify_fail`、`iterations[1]=success`），memory 写 1 条含 goal/planId，
  `failureAttribution` 归因到 `bad.op`。
- **成功→memory/learn**：无 reflect，history 含 `memory.write`/`learn`，learner 被调、
  verify `score=0.95` 传播进 memory。
- **预算终止**：token 预算（单步 5，上限 9）与 ms 预算（单步 4ms，上限 6）均 `budget_exhausted`。
- **最大迭代**：`maxIterations=3` → `max_iterations`，`iterations.length===3`。
- **循环检测**：计划级（replan 产出已见 planHash）与算子级（executor 返回 `status='loop'`）
  均 `loop_detected`；`hashPlan` 稳定且对 input 敏感。
- **反馈统计影响选择**：预填 good/bad 信号后 `selectOperator` 选 `good.op`（UCB1），
  闭环内 `step.candidates` 走到 `selectedBy='feedback'`；`reallocateOperatorBudget` 从 `bad.op` 迁往 `good.op`。
- **调用树**：根 `root`，含 `iteration/plan/verify/reflect/replan/memory/learn` 全部 kind，
  算子子调用挂到 step（`steps[0].children[0].opId==='sub.op'`），所有节点 `parentId` 闭合（无孤儿）。

复算命令：
```
node --check control/closed-loop.mjs && node --check control/closed-loop.test.mjs
node control/closed-loop.test.mjs
node control/closed-loop.mjs   # 演示：默认 executor（operator-runtime）跑一次安全 echo
```

## 6. 限制（如实记录）

- **信号/分数是注入的启发式**：verifier 的 `score` 与 bus 的 `avgSignal` 由上层供给；
  闭环自身不产真奖励，只用它们做 UCB/边际收益与预算再分配。
- **计划级循环检测偏保守**：确定性 planner（无论反思都返回同一计划）会被判 `loop_detected`，
  即便该计划可能是合法重试；测试里预算/最大迭代场景用「每轮变化 input」规避此判据。
- **默认 executor 复用 operator-runtime 的调用树**：`children` 嵌套来自 operator-runtime；
  若注入自定义 executor，其返回的 `children` 直接决定算子子树形态。
- **token 预算依赖 `tokenCost()` 注入**：operator-runtime 不统计 tool.bash 的 token，
  默认 `tokenCost=0`，需要 token 预算时须注入估算函数（或改接 LLM adapter 记 token）。
- **记忆是进程内数组**（`createMemory`），不跨进程持久；生产需接 `.dsh/aios/memory/*.jsonl`
  （handlers/memory.mjs 的 MemoryManager）。
- **`reallocateOperatorBudget` 在无成本观测时回退 `cost=1`**：此时边际收益退化为纯
  benefit 排序，仍可迁移但不再按「收益/成本」严格加权。
- **调用树 `trace` 为扁平数组 + 嵌套 `tree`**：均含 parentId 可重建；节点 id 带时间戳，
  不可跨进程复现（测试只断言结构/关系，不断言 id）。
- **零修改 vendor/app**：接入仍是「注入 executor/hook」方案，未改执行引擎；生产启用需在
  hook.mjs 显式把真实算子的结果提交进 FeedbackBus。
