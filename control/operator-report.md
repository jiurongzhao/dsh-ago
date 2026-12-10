# 算子 registry 与 runtime 报告（阶段 1：task-51 / task-52）

本报告由两个任务共同维护：

- **task-52（`operator-registry`，registry.json 与本节已完成）**：`control/operators/registry.json`（28 域写死 manifest）+ 「28 域算子清单与字段说明」一节。
- **task-51（`operator-runtime`，进行中）**：`control/operator-runtime.mjs`（IR / 调度器）与其后续章节（IR schema、调度器、测试证据、限制）。

分工约定：各自只写自己的章节；后写者一律**追加**，不重写整份文件、不删除他人章节。registry 是唯一 manifest 来源（`entries` 扁平列表 + `domains` 域元数据），runtime 直接装载，不要各写死一份。

---

## 28 域算子清单与字段说明（task-52 写死 manifest）

本节由 task-52 拥有，只描述 `control/operators/registry.json`（纯 manifest）；IR schema / 调度器 / 测试证据 / 限制见本报告其余章节（task-51）。

### 计数口径（28 vs 29）

- 任务标题写 28 域，但任务描述的域枚举含 **29** 个名字；本 registry 采用 **29 域 = 28 核心域 + 1 可选域（`self-extension`，`optional:true`）**。
- 若把 memory 四子域（working / episodic / semantic / procedural）合并为一个 `memory` 域，则为 26 域；所以「28」只在「29 个枚举名减去可选 self-extension」这一口径下成立。两种口径都写入 `registry.countingNotes`，避免歧义。
- 条目数 **89**：L0 = 59，L1(meta) = 30；每域 2–4 条，且每域至少 1 条 L1（校验脚本强制）。

### 域清单

| # | domain | 中文 | 条目 | L0 | L1 | 可选 |
|---|---|---|---|---|---|---|
| 1 | `input` | 输入域 | 3 | 2 | 1 |  |
| 2 | `attention` | 注意力域 | 3 | 2 | 1 |  |
| 3 | `observation` | 观察域 | 3 | 2 | 1 |  |
| 4 | `working-memory` | 工作记忆域 | 3 | 2 | 1 |  |
| 5 | `episodic-memory` | 情景记忆域 | 3 | 2 | 1 |  |
| 6 | `semantic-memory` | 语义记忆域 | 3 | 2 | 1 |  |
| 7 | `procedural-memory` | 程序记忆域 | 3 | 2 | 1 |  |
| 8 | `skill` | 技能域 | 4 | 2 | 2 |  |
| 9 | `goal` | 目标域 | 3 | 2 | 1 |  |
| 10 | `planning` | 规划域 | 3 | 2 | 1 |  |
| 11 | `reasoning` | 推理域 | 3 | 2 | 1 |  |
| 12 | `reflection` | 反思域 | 3 | 2 | 1 |  |
| 13 | `verification` | 验证域 | 3 | 2 | 1 |  |
| 14 | `action-tool` | 行动/工具域 | 4 | 3 | 1 |  |
| 15 | `context` | 上下文域 | 3 | 2 | 1 |  |
| 16 | `retrieval` | 检索域 | 3 | 2 | 1 |  |
| 17 | `learning` | 学习域 | 3 | 2 | 1 |  |
| 18 | `social` | 社交域 | 3 | 2 | 1 |  |
| 19 | `self-model` | 自我模型域 | 3 | 2 | 1 |  |
| 20 | `governance` | 治理域 | 3 | 2 | 1 |  |
| 21 | `motivation` | 动机域 | 3 | 2 | 1 |  |
| 22 | `world-model` | 世界模型域 | 3 | 2 | 1 |  |
| 23 | `temporal` | 时间域 | 3 | 2 | 1 |  |
| 24 | `resource` | 资源域 | 3 | 2 | 1 |  |
| 25 | `uncertainty` | 不确定域 | 3 | 2 | 1 |  |
| 26 | `creativity` | 创造域 | 3 | 2 | 1 |  |
| 27 | `orchestrator` | 编排域 | 3 | 2 | 1 |  |
| 28 | `meta` | 元域 | 3 | 2 | 1 |  |
| 29 | `self-extension` | 自我扩展域 | 3 | 2 | 1 | 是 |

<details><summary>每域条目 id（点击展开）</summary>

- `input`：`input.ingest`、`input.normalize`、`input.router`
- `attention`：`attention.focus`、`attention.salience`、`attention.budget`
- `observation`：`observation.observe`、`observation.diff`、`observation.summarize`
- `working-memory`：`working-memory.push`、`working-memory.recall`、`working-memory.compact`
- `episodic-memory`：`episodic-memory.append`、`episodic-memory.query`、`episodic-memory.replay`
- `semantic-memory`：`semantic-memory.upsert`、`semantic-memory.lookup`、`semantic-memory.consolidate`
- `procedural-memory`：`procedural-memory.record`、`procedural-memory.playback`、`procedural-memory.abstract`
- `skill`：`skill.register`、`skill.invoke`、`skill.compose`、`skill.learn`
- `goal`：`goal.create`、`goal.rank`、`goal.revise`
- `planning`：`planning.decompose`、`planning.schedule`、`planning.replan`
- `reasoning`：`reasoning.deduce`、`reasoning.compare`、`reasoning.strategy`
- `reflection`：`reflection.trace`、`reflection.critique`、`reflection.adjust`
- `verification`：`verification.check`、`verification.crosscheck`、`verification.verdict`
- `action-tool`：`tool.bash`、`tool.fs`、`tool.http`、`tool.dispatch`
- `context`：`context.attach`、`context.window`、`context.prune`
- `retrieval`：`retrieval.match`、`retrieval.fetch`、`retrieval.rank`
- `learning`：`learning.update`、`learning.evaluate`、`learning.curriculum`
- `social`：`social.model`、`social.utter`、`social.negotiate`
- `self-model`：`self-model.capability`、`self-model.limit`、`self-model.update`
- `governance`：`governance.policy`、`governance.audit`、`governance.enforce`
- `motivation`：`motivation.drive`、`motivation.reward`、`motivation.prioritize`
- `world-model`：`world-model.state`、`world-model.predict`、`world-model.simulate`
- `temporal`：`temporal.now`、`temporal.sequence`、`temporal.schedule`
- `resource`：`resource.meter`、`resource.alloc`、`resource.throttle`
- `uncertainty`：`uncertainty.estimate`、`uncertainty.calibrate`、`uncertainty.decide`
- `creativity`：`creativity.generate`、`creativity.mutate`、`creativity.combine`
- `orchestrator`：`orchestrator.spawn`、`orchestrator.join`、`orchestrator.loop`
- `meta`：`meta.registry`、`meta.introspect`、`meta.plan`
- `self-extension`：`self-extension.gap`、`self-extension.scaffold`、`self-extension.install`

</details>

### 字段说明（每个 entry 的 10 个字段）

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | string | 全局唯一 opId；形如 `<domain>.<verb>` 或工具族前缀（`tool.bash`）；89 条 id 实测唯一 |
| `domain` | string | 必须是 `domains[].id` 之一（校验强制） |
| `level` | `"L0"` \| `"L1"` | L0 = 原子算子；L1 = 元算子（`kind:"meta"`），返回 `{op\|plan\|patch}` 供调度器递归 |
| `kind` | string | `perceive` / `observe` / `select` / `store` / `retrieve` / `transform` / `evaluate` / `act` / `meta` |
| `input` | object | `{type, fields[]}`；字段名后缀 `?` 表示可选 |
| `output` | object | `{type, fields[]}`；L1 的输出类型可为 `OpRef` / `OperatorPlan` / `MemoryPatch` / `Patch` 等调度器可消费形态 |
| `canCall` | string[] | 允许调用的 opId 列表；精确引用须存在，通配须至少匹配 1 个已注册 opId（本 registry：101 精确 + 2 通配） |
| `budget` | object | `{maxDepth, maxCalls, tokens?}`；L0 默认 `{1,1}`（不递归），L1 默认 `{4,24,2048}` |
| `impl` | string | `control/operator-runtime.mjs#<opId>`；`status:stub` 时 handler 未实现，调度器返回 `NOT_IMPLEMENTED` |
| `status` | `"stub"` | 本 manifest 全部 89 条均为 stub（manifests 先写死，实现后置） |

### canCall 通配语义

- `*` = 全部已注册 opId（本 registry 暂未使用，校验器支持）。
- `<prefix>.*` = **前缀匹配 opId**（不是域名匹配）：`tool.*` 命中 `tool.bash` / `tool.fs` / `tool.http` / `tool.dispatch`；`attention.*` 命中该域 3 条。
- 不允许指向不存在的 opId，也不允许匹配不到任何 opId 的通配（两者都由校验脚本判错）。

### 预算默认值

| level | maxDepth | maxCalls | tokens |
|---|---|---|---|
| L0 | 1 | 1（个别检索/汇合类为 4–8） | 不适用（L0 不递归调用） |
| L1 | 4 | 24 | 2048（可选；29/30 条 L1 带 tokens，`governance.enforce` 故意省略以覆盖可选字段） |

### 已知环（给调度器的声明级 fixture）

canCall 图除下列一条外无环：

```
planning.schedule  ->  temporal.schedule  ->  planning.schedule
```

- 保留原因：排程需要查时间线，时间线排程需要查任务表：真实系统里的一对互指依赖。保留它作为调度器循环检测的声明级 fixture。
- 调度器契约：调度器必须在同一调用链重复进入同一 opId 时以 LOOP_DETECTED 终止（或由 maxDepth/maxCalls 预算先触发），不得无限递归。除这一条外，canCall 图无环（校验脚本实测 cycle edges = 1，且路径等于本条）。

### 校验（`node -e`，可复现）

```bash
export PATH=/opt/node26/bin:$PATH
# 读 control/operators/registry.json：JSON.parse + 字段完整性 + id 唯一 + 域覆盖 +
# 每域 2–4 条且 ≥1 条 L1 + canCall 精确引用存在/通配可解析 + counts 自洽 + 环检测
```

实测结果（registry 重新生成后重跑）：JSON parse OK，bytes = 66713，domains = 29，entries = 89（L0 59 / L1 30），unique ids = 89，canCall 精确 101 + 通配 2 = 103 条边，每域 L1 覆盖 OK，cycle edges = 1（等于上面那条已知环），errors = 0 → `VALIDATION: PASS`。

`node -e` 核心四项（parse / id 唯一 / canCall 引用存在含通配 / 每域 ≥1 L1）实测输出：

```json
{"parse":"ok","domains":29,"entries":89,"uniqueIds":true,"canCallRefs":103,"danglingRefs":0,"deadWildcards":0,"L1count":30,"domainsWithoutL1":0,"violating2to4":0}
```

复现用的三个脚本都在仓库外、未提交（如 /tmp 被清理，可按本节的字段与计数口径重写）：

- manifest 生成器：`/tmp/gen52.mjs` → `node /tmp/gen52.mjs` 确定性重写 `control/operators/registry.json`；
- 完整校验器：`/tmp/validate52.mjs` → `node /tmp/validate52.mjs`（输出 `errors=0`、`cycles=["planning.schedule -> temporal.schedule -> planning.schedule"]`，与 `knownCycles` 声明一致 → `VALIDATION: PASS`）；
- 本节渲染器：`/tmp/sec52.mjs` → `/tmp/sec52.md`（表格/计数由 registry 现算，避免与 JSON 漂移）。

### 与 operator-runtime 的接口约定

- 期望 runtime 装载 `control/operators/registry.json`：`entries`（扁平、每条带 `domain`）适合按 id 建索引，`domains`（含 `entryIds`）适合按域列举；两者已由校验保证自洽，勿再各写死一份。
- `budget` 是调度器递归上限的唯一来源；`status:stub` 的条目由 runtime 的 stub handler 返回 `NOT_IMPLEMENTED`，不应导致启动失败。
- 先接线的三个实现：`tool.bash`、`orchestrator.loop`、`meta.plan`（handler 由 task-51 的 `control/operator-runtime.mjs` 提供；其余 86 条保持 `status:stub` → `NOT_IMPLEMENTED`）。

---

## 算子 runtime 与调度器（task-53 实现 / operator-runtime2）

本节由 task-53 拥有，描述 `control/operator-runtime.mjs`（IR / 调度器）与 `control/operator-runtime.test.mjs`（测试）。
registry 是唯一 manifest 来源，runtime 直接 `loadRegistry` 装载，未另写一份清单。

### API

| 导出 | 签名 | 说明 |
|---|---|---|
| `loadRegistry(file)` | `(file) => {meta, entries, domains, knownCycles, byId, byDomain, counts}` | 读 JSON，校验 id 唯一 / `level∈{L0,L1}` / `domain∈domains`，索引 id→entry、domain→entries |
| `createRuntime(registry, opts)` | `(reg, {traceFile, handlers, now, enforceCanCall}) => runtime` | 调度器工厂；`handlers` 可注入/覆盖内置 handler（测试用） |
| `runtime.call(opId, input, opts)` | `=> {opId, domain, level, status, code, result, children, trace, durationMs}` | 调度单个 op；`opts.budget={maxDepth,maxCalls,tokens?}`、`opts.cancelToken` |
| `runtime.run(plan, opts)` | `=> {status, count, steps}` | 顺序 + 条件执行 plan；`step={op,input,when?,if?}` |
| `runtime.stats()` / `getTrace()` | | 89 条 / 29 域计数、内存调用树 |

`status` ∈ `ok` / `stub`(NOT_IMPLEMENTED) / `loop`(LOOP_DETECTED) / `budget_depth|budget_calls|budget_tokens`(BUDGET_EXCEEDED) / `cancelled` / `unknown_op` / `not_allowed` / `error`；`code` 是稳定错误码（`ERR.*`）。调用方拿到 `code` 即可判断，不依赖中文文案。

### 调度语义

- **L0**：有 handler → 执行；无 handler（manifest `status:stub` 或未接线）→ `NOT_IMPLEMENTED`。runtime 以「是否有内置 handler」为准，registry 的 `status:stub` 只是 manifest 生成时刻的标注。
- **L1**：handler 返回 `{op|plan|patch|result}`；`{op}` → 递归调度单子，`{plan}` → 按步骤调度，`{patch}` / `{result}` → 终态。`{op}` / `{plan}` 引用校验：opId 必须存在（否则 `unknown_op`），`plan.steps` 必须是数组。
- **循环检测**：同一调用链上重复「opId + input sha1(12hex)」→ `loop`；同 opId 但 input 变化**不**判环（测试已反证）。命中 `knownCycles` 声明的路径时 trace 记 `cycle:{known:true,path,reason}`，仍按契约以 `LOOP_DETECTED` 终止。

### 预算

| 字段 | 语义 | 耗尽状态 |
|---|---|---|
| `maxDepth` | 本子树允许的嵌套层数；根取 `entry.budget.maxDepth`（或 `opts.budget`），子调用逐层减 1 | `budget_depth` |
| `maxCalls` | 共享计数器，每次调度减 1，跨子树共享 | `budget_calls` |
| `tokens` | 可选；handler 用 `ctx.consumeTokens(n)` 消耗，<0 触发 | `budget_tokens` |

调用树每条 `budget` 字段 = **本节点开始时的剩余预算**（`{maxDepth,maxCalls,tokens?}`）。

### 调用树 JSONL

`control/operator-trace.jsonl` 每条一 JSON，字段：`opId/parent/root/depth/domain/level/kind/status/argsHash/durationMs/budget/ts`（+ 可选 `cycle` / `error` / `result` 摘要）。`durationMs` 即「耗时（毫秒）」，`budget` 即「预算剩余」。每次顶层 `call` / `run` 截断重写。

### 示例实现（3 条接线）

- `tool.bash`（L0）：spawn `<shell> -c <cmd>`；shell 解析顺序 `DSH_OPERATOR_SHELL` → `DSHAGO_SANDBOX_SHELL` → `/system/bin/sh` → `/bin/sh` → `/bin/bash`。`DSH_OPERATOR_TOOL_MODE=sandbox`（或 `input.mode:'sandbox'`）切到 `control/sandbox-exec.sh --tier operator --session … <base64>`。
- `orchestrator.loop`（L1）：循环 `ctx.dispatch('tool.bash', …)` 直到 stdout 含 `until`（默认 `DONE`）或预算/取消终止；可选每轮 `ctx.consumeTokens(tokenPerIter)`。
- `meta.plan`（L1）：把 goal 拆成 3 步 `meta.registry(stub) → tool.bash(ok) → orchestrator.loop(递归)`。

### 测试证据

`node --check` 两文件通过；`node control/operator-runtime.test.mjs` → **43 passed, 0 failed**。覆盖：

- loadRegistry：89 条 / L0 59 / L1 30 / 29 域 / id→entry 索引 / knownCycles 载入；
- 递归 L1→L0：`orchestrator.loop → tool.bash`（parent/depth 正确）；
- 预算终止：`maxCalls=2` 时出现 `budget_calls` 节点且 `budget.maxCalls=0`；
- 深度限制：`maxDepth=3` 时 depth=3 触发 `budget_depth`、最深 ok 在 depth=2；
- 循环检测：同 op + 同 hash → `loop` 且 `cycle.known=true`；同 op 变 input 不判环；
- 调用树父子：`meta.plan` 3 步 plan + `orchestrator.loop` 的子 `tool.bash`（depth=2）；
- `run(plan)` 顺序 + 条件（`when:false` → skipped 不落 trace）、嵌套 plan 递归、取消。

demo（`node control/operator-runtime.mjs`）落盘调用树 5 条：

```
meta.plan(d0,ok)
├─ meta.registry(d1,stub→NOT_IMPLEMENTED)
├─ tool.bash(d1,ok)
└─ orchestrator.loop(d1,ok)
   └─ tool.bash(d2,ok)
```

### 限制

- canCall 默认**不强制**（registry 的 canCall 图已由 task-52 校验：无环 + 1 已知环）；可 `createRuntime(reg,{enforceCanCall:true})` 开启精确/通配校验。因此 meta.plan 的示例 plan 里 `tool.bash` 不在其 `canCall` 内仍可跑（示例以演示调度语义为准）。
- tokens 仅作下限检查（+ `orchestrator.loop` 可选每轮消耗）；3 条接线 handler 默认不消耗 token。
- 已知环 `planning.schedule(L0) ↔ temporal.schedule(L1)` 是**静态 canCall 图**上的环；两条目前都是 stub → 运行时不递归，故不会在 runtime 触发 loop。运行时循环检测用合成自环 + `knownCycles` 声明验证（见测试 §5）。
- `run(plan)` 只做**顺序 + 条件**（`when`/`if`），不做完整 DAG 拓扑排序。
- `tool.bash` 默认直接 `<shell> -c`；`sandbox-exec.sh` 为 opt-in（需设备 su/cgroup 才真正沙箱，本机容器验证 `/system/bin/sh` 可用）。

---

## IR schema（task-51）

本节定义 runtime 消费/产出的结构。manifest 的 10 字段见上节；这里补充 runtime 侧的三个契约。

### 1. 算子引用（impl 解析）

`impl` 形如 `control/operator-runtime.mjs#<opId>`。runtime 解析 `#` 之后的 `<opId>`，在 `HANDLERS` 映射里查找：

- **handler 存在** → 执行该 handler（视为已实现，即使 manifest `status:"stub"`）。
- **handler 缺失 / `impl:"stub"`** → 返回 `{ status:"NOT_IMPLEMENTED", opId, domain, level }`，不崩溃。

本阶段接线 3 个 handler：`tool.bash`（包 `sandbox-exec`（若存在）否则 `sh -c` 执行命令）、`orchestrator.loop`（循环调用 `tool.bash` 直到条件/预算）、`meta.plan`（返回 `{plan}` 供递归）。其余 86 条为 NOT_IMPLEMENTED。

### 2. L1 返回值（递归调度契约）

L1 handler 可返回以下任一形态，调度器据此递归：

| 返回 | 调度行为 |
|---|---|
| `{op, input}` | 单步递归调用 `op`（受 canCall/深度/预算/循环约束） |
| `{plan: [{op,input},...]}` | 顺序执行 plan 内每步（`OperatorPlan` 的 `steps` 亦被 `run()` 接受） |
| `{patch}` | 终态指令，仅记录不继续调度 |
| 其它普通值 | 视为终态结果（handler 自行用 `ctx.call` 完成递归的情况，如 `orchestrator.loop`） |

### 3. 调用树 trace（`control/operator-trace.jsonl`）

每次算子执行追加一行 JSONL（后序：子树完成后才落父节点行；用 `seq` 字段可恢复先序）：

```json
{"seq":1,"ts":1796884901538,"opId":"meta.plan","domain":"meta","level":"L1","kind":"meta",
 "parent":null,"root":"meta.plan","depth":0,"calls":1,"tokensUsed":1,
 "status":"ok","resultType":"value","result":{"ok":true,"count":1},"durationMs":6}
```

字段：`seq`（全局单调，先序键）、`ts`、`opId`、`domain`、`level`、`kind`、`parent`（调用方 opId，根为 null）、`root`（整棵树的根 opId，贯穿不变）、`depth`（根=0）、`calls`/`tokensUsed`（累计消费）、`status`（`ok` | `NOT_IMPLEMENTED` | 错误码）、`resultType`（`op|plan|patch|value|not_implemented`）、`result`（截断摘要）、`durationMs`。

### 4. 错误码与 plan 形态

错误码（`ERR`）：`OPERATOR_NOT_FOUND` / `NOT_IMPLEMENTED`（结果，非异常）/ `DEPTH_EXCEEDED` / `BUDGET_EXCEEDED` / `LOOP_DETECTED` / `CALL_NOT_ALLOWED` / `CANCELLED` / `INVALID_PLAN` / `INVALID_OP_OUTPUT` / `IMPL_FAILED`。

`run(plan)` 接受：`{op,input}`、`{ops:[...]}`、`{plan:[...]}`、`{steps:[...]}`、或裸数组 `[...]`。

---

## 调度器（task-51）

`control/operator-runtime.mjs` 导出 `createRuntime(options)`、`loadRegistry()`、`canCallAllows()`、`HANDLERS`、`ERR`、`OperatorError`。`createRuntime()` 返回 `{ call, run, getTrace, getOperator, operators, stats, canCallAllows, ERR }`。

### 执行管线（每个 `execute(opId, input, ctx, caller)` 依次校验）

1. **manifest 查找**：`operators.get(opId)` 缺失 → `OPERATOR_NOT_FOUND`。
2. **canCall 校验**：存在调用方时，`canCallAllows(caller, opId)` 判定；支持精确引用、`*`、`<prefix>.*`（前缀匹配 opId，非域名匹配）；空 `canCall` 不允许任何调用 → `CALL_NOT_ALLOWED`。
3. **循环检测**：`ctx.ancestors` 已含 `opId` → `LOOP_DETECTED`（附当前调用链）。
4. **深度限制**：`depth > maxDepth` → `DEPTH_EXCEEDED`（根 depth=0）。
5. **预算·调用次数**：`calls >= maxCalls` → `BUDGET_EXCEEDED`（reason `maxCalls`）。
6. **预算·tokens**（可选）：`tokensUsed + tokenCost > tokens` → `BUDGET_EXCEEDED`（reason `tokens`；默认每次 1，可用 `input.tokenEstimate` 覆盖）。
7. **取消**：`cancelToken.cancelled` → `CANCELLED`。
8. 消费预算（`calls += 1`）、入栈/入祖先、`depth += 1`，执行 handler，L1 若返回 `{op|plan|patch}` 则递归 `schedule`；`finally` 出栈并写 trace。

### 运行时预算

默认 `DEFAULT_BUDGET = {maxDepth:4, maxCalls:24, tokens:2048}`，与 registry `budgetDefaults.L1` 对齐；`call(opId, input, opts)` / `run(plan, opts)` 的 `opts`（`maxDepth/maxCalls/tokens/cancelToken`）可覆盖。per-op `budget.maxDepth/maxCalls` 作为 manifest 声明保留（子域粒度的强制留待后续阶段）。

### API

- `call(opId, input, opts)`：单算子入口。
- `run(plan, opts)`：plan 入口（多步共享同一预算/取消上下文）。
- `getTrace()`：返回内存调用树（供测试断言）；`writeTrace:true`（默认）时同步追加到 `control/operator-trace.jsonl`，每次 `call/run` 先截断文件。

### 示例接线（3 个 handler + 3 个 shell 参考）

| opId | level | handler 行为 | shell 参考文件 |
|---|---|---|---|
| `tool.bash` | L0 | 执行命令（`sandbox-exec` 优先，否则 `sh -c`），返回 `{ok,exitCode,stdout,stderr}` | `control/operators/tool.bash` |
| `orchestrator.loop` | L1 | 循环 `ctx.call('tool.bash',…)` 直到 `until` 条件或 `maxIters`/预算，返回 `{ok,iters,results}` | `control/operators/orchestrator.loop` |
| `meta.plan` | L1 | 生成 `{plan:[{op,input},…]}`（默认指向 `orchestrator.loop`） | `control/operators/meta.plan` |

---

## 测试证据（task-51）

测试文件：`control/operators/operator-test.mjs`（`node control/operators/operator-test.mjs`）。运行环境 `node v26.14.0`。

```text
结果：PASS 34 / FAIL 0
```

| 用例 | 断言 | 结果 |
|---|---|---|
| registry 装载 | 89 条目、id 唯一、59 L0 / 30 L1、29 域、knownCycles fixture 存在、runtime 索引 89 | PASS |
| L0/L1 stub | `input.ingest`(L0)、`input.router`(L1) → `NOT_IMPLEMENTED` | PASS |
| 递归 + 调用树 | `meta.plan`→`orchestrator.loop`→`tool.bash`：trace 含 3 算子；`orchestrator.loop.parent==meta.plan`、`tool.bash.parent==orchestrator.loop`、root 贯穿 `meta.plan`、`tool.bash` 循环 2 次 | PASS |
| 预算终止 | 12 级链、`maxCalls=5` → 第 6 次抛 `BUDGET_EXCEEDED`，trace 恰好 5 条 | PASS |
| 深度限制 | 6 级链、`maxDepth=2` → `DEPTH_EXCEEDED`，报错 `depth=3`，进入 d0/d1/d2 即停 | PASS |
| 循环检测 | `a→b→a` → `LOOP_DETECTED` | PASS |
| 取消 | `cancelToken.cancelled=true` → `CANCELLED` | PASS |
| canCall | `*` / `tool.*` 前缀 / 精确引用 / 空列表；`gate(canCall:allow.*)` 调 `deny.x` → `CALL_NOT_ALLOWED` | PASS |
| 落盘 JSONL | `control/operator-trace.jsonl` 行数 == 内存条数，每行含 opId/parent/depth，父子关系正确 | PASS |

静态检查：`node --check control/operator-runtime.mjs` 与 `node --check control/operators/operator-test.mjs` 均通过。演示入口 `node control/operator-runtime.mjs` 跑通 `meta.plan`→…→`tool.bash` 并写出 4 行 trace（parent/root/depth 正确）。三个 shell 参考脚本 `tool.bash` / `orchestrator.loop` / `meta.plan` 手工实测输出正确 JSON（`orchestrator.loop` 的 `until.stdout=="tick"` 一次即停，`iters:1`）。

---

## 限制（task-51）

- **P1 全 stub**：89 条 manifest 中 86 条仍为 `NOT_IMPLEMENTED`；只接线 `tool.bash`/`orchestrator.loop`/`meta.plan`。真实算子逻辑后置。
- **budget 子域粒度未强制**：调度器只强制 run 级 `maxDepth/maxCalls/tokens`（`DEFAULT_BUDGET` 对齐 L1 默认）；per-op `budget.maxDepth/maxCalls` 作为 manifest 声明，未逐子树钳制。
- **tokens 简化**：每次调用固定消耗 1 token（可 `input.tokenEstimate` 覆盖），未与真实 tokenizer 或 per-op `budget.tokens` 上限联动。
- **knownCycles 是声明级 fixture**：`planning.schedule↔temporal.schedule` 两条均为 stub（L0/L1），运行时不会真正递归触发该环；循环检测的运行时路径由注入的 `a→b→a` 用例证明。
- **trace 为后序**：父行在子树完成后才落盘（JSONL 天然 append-only）；用 `seq` 字段可恢复先序。
- **`sandbox-exec` 依赖**：Linux 上通常无 `/usr/bin/sandbox-exec`，handler 与 shell 脚本兜底为 `sh -c`；未做真正沙箱隔离。
- **取消非抢占**：取消令牌在算子边界检查，不中断已在执行的 `spawnSync` bash 子进程。
- **未提交、不碰真机**：所有产物未 `git commit`；未触碰 `vendor/app`、`server/start.js/pack`、3080/8080。
