# v0.2.0 集成报告（feedback-bus / closed-loop / 能力算子 → operator-runtime / AIOS / server）

日期：2026-12-10
范围：control/operator-runtime.mjs、control/operator-runtime.test.mjs、control/aios-kernel.mjs、
server/start.js、scripts/pack-runtime.sh。不改 vendor/app，不 commit，不装真机，不碰 3080/8080。

## 1. 集成架构（接线点）

```
registry.json（106 条目 / L0 73 / L1 33 / 32 域 / knownCycles 1）
        │ loadRegistry()
        ▼
operator-runtime.mjs  createRuntime(registry, { handlers, feedbackBus })
        │  ▲ 新增：loadHandlers(dir) 动态加载 operators/handlers/*.mjs（按 impl `#<opId>` 映射）
        │  │ 新增：normalizeOperatorResult(node) → 统一 OperatorResult{status,score,confidence,cost,artifacts,error}
        │  │ 新增：call() 顶层归一 + 可选 feedbackBus.submit()（emitFeedback）
        ▼
aios-kernel.mjs  createAiosKernel({ feedbackBus, closedLoop })
        │  ▲ sys.op.call → OperatorResult（附 opResult 字段）+ 提交反馈
        │  ▲ sys.loop.run(goal, plan) → ClosedLoop（executor 接 kernel runtime）
        │  ▲ 未注入时自动建仅内存 feedbackBus + closedLoop（jsonlPath:null，不落盘）
        ▼
server/start.js  POST /__dshago/operator {opId,input,budget}
                 GET  /__dshago/operator/list
```

- runtime：`loadHandlers(dir)` 动态 `import()` handlers/*.mjs，取 `create(deps)` 结果合并为
  `{opId → handler}`（跳过 `_opresult.mjs`/`index.mjs` 等无 `create` 的工具模块）；映射键即
  registry `impl` 的 `#<opId>` 后缀。`call()` 结果统一带 `opResult`（OperatorResult 六字段），
  注入 `feedbackBus` 后每次顶层 `call` 归一提交一条反馈（status/score/confidence/cost/errorType）。
- AIOS kernel：`createAiosKernel` 为正式入口，`createKernel` 保留为向后兼容别名。managers 不变；
  `sys.op.call` 允许路径走 `rt.call`（runtime 已反馈 + opResult），拒绝路径 `deny()` 显式提交反馈并带
  opResult；新增 `sys.loop.run(goal, plan)`，`plan` 为 steps 数组或 `{steps}`，注入固定 planner 后走
  `ClosedLoop.run`（executor 接 kernel runtime，复用同一 feedbackBus）。
- server：两条同源路由在 `whenTokenReady()` 之前处理，懒加载 `control/aios-kernel.mjs`，
  加载失败只 500 该路由、不阻塞启动。可选 token（`DSHAGO_OPERATOR_TOKEN`，未设则放行）。
  日志统一 `[operator]`，不打印输入内容/token。

## 2. 路由与错误码

| 路由 | 方法 | 说明 |
|---|---|---|
| `/__dshago/operator/list` | GET/HEAD | `{ok,count,l0,l1,domains,operators:[{id,domain,level,kind,status,impl}]}` |
| `/__dshago/operator` | POST | body `{opId,input,budget}`，校验后内部 `runtime.call` |

错误码映射（`operatorHttpStatus(code)`）：`OK`→200；`OPERATOR_NOT_FOUND`→400；
`BUDGET_EXCEEDED`→429；`CALL_NOT_ALLOWED`→403；`NOT_IMPLEMENTED`→501；其它→500；
坏 body→400；未授权（配了 token 时）→401；方法不符→405。

`GET /operator/list` 返回 kernel registry（114 = 106 目录 + 8 AIOS 合成算子
memory.append/read、context.assemble、retrieval.web、manager.{context,memory,storage,tool}）。

## 3. 测试证据（全绿）

| 测试 | 结果 |
|---|---|
| `node --check`（5 个测试文件 + server/start.js + 3 个 .mjs） | 全部通过 |
| operator-runtime.test.mjs（计数更新为 106/73/33/32） | 43 passed, 0 failed |
| aios-kernel.test.mjs | 33 passed, 0 failed |
| closed-loop.test.mjs | 38 passed, 0 failed |
| feedback-bus.test.mjs | 49 passed, 0 failed |
| capability-ops.test.mjs | PASS 102 / FAIL 0 |

新功能冒烟：`loadHandlers(handlers/)` → 28 个 handler；`sys.op.call('tool.bash')` →
`status=ok opResult.status=ok` 且 `feedbackBus.units=1`；`sys.loop.run('echo-goal',[...])` →
`state=done success=true`。

### 容器 HTTP 路由实测（`server/test/fake-vendor` + 真实 start.js，proxy 3084 / dsh 7070）

```
PASS  operator 路由端口就绪（3084）
PASS  GET /operator/list 200（count=114 l0=77 l1=37 domains=33）
PASS  POST op.call 成功 → 200（stdout=ok-route，opResult.status=ok）
PASS  POST 未知算子 → 400（code=OPERATOR_NOT_FOUND）
PASS  POST 超预算 → 429（code=BUDGET_EXCEEDED，status=budget_calls）
PASS  POST 坏 body → 400
9/9 通过
日志：[operator] tool.bash → ok（HTTP 200）；no.such.op → unknown_op（HTTP 400）；
     tool.bash → budget_calls（HTTP 429）
```

超预算用例：`POST {opId:'tool.bash', input:{command:'echo x'}, budget:{maxCalls:0}}` 直接触发
顶层 `budget_calls`（L1 handler 会吞掉子调用预算信号并返回 `{result}`，故用 L0 顶层触发更确定）。

### pack-runtime `--check`

`CONTROL_REQUIRED_FILES` 新增 feedback-bus.mjs、closed-loop.mjs 与 8 个能力算子 handler
（_opresult/verification-ai/thinking/reflection/retrieval-pipeline/memory-paging/context-pack/skills）。
`--check` 完成、退出码 0，必需文件 0 缺失（tar 内 vs staging 条目一致：0 缺失 / 0 多余）。

## 4. 限制

- 能力算子 handler 的离线依赖（model/judge/scorer/verifier/fetch）默认走 STUB（确定性桩），
  真实 LLM 依赖需在 `createAiosKernel` 注入（本次不接真机/不装真机）。
- `sys.op.call` 的「提交反馈」由 `createRuntime({feedbackBus})` 在顶层 `call` 归一提交；
  handler 自身不再额外注入 `feedback`，避免双重计数（capability-ops 直连测试仍独立注入）。
- L1 handler（orchestrator.loop 等）返回 `{result}` 时子调用预算耗尽不会上抛到顶层 status，
  预算耗尽需靠顶层 `budget:{maxCalls:0}` 或 `maxDepth:0` 触发（见路由实测）。
- `GET /operator/list` 报 kernel registry（114）而非 registry.json（106）——前者才是
  POST 实际可调用集合；registry.json 的 106/73/33/32 由 operator-runtime.test.mjs 锁定。
- server 路由为同源内部接口，默认不鉴权（与 mode/tier/bridge 一致）；可选
  `DSHAGO_OPERATOR_TOKEN` 开启 Bearer/header/query token 校验。
