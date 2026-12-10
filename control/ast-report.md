# AST 逐语句插桩 PoC（statement 级反馈采集）— task-70

> 范围：只新增 `control/ast/**`、`control/ast-loader.mjs`、`control/ast-instrument.test.mjs`、
> 本报告。未改 vendor/app/start/pack，未 commit，未装真机，未碰 3080/8080。

## 0. 结论（TL;DR）

- 用 **acorn 8.19 + acorn-walk**（vendor 已含）做 ESM 源码变换，在每条可插桩语句前后插入
  `__opstmt(before/after)`，函数体包 `try/catch` 捕获异常 → `__opstmt(error)`。
- `control/ast-loader.mjs` 用 `node:module` 的 `registerHooks()` **load 钩子**，仅
  `DSHAGO_AST=on` 且命中白名单才变换，任何失败透传原文（fail-open）。
- 钩子写入 `FeedbackBus` `grain:"statement"`，`path=file:line:col`，`parentId=atom/op`，
  采样 **1/1000 可配**。
- 测试 27/27 通过；`node --check` 通过；微基准：单条语句钩子开销 **≈146 ns**（默认采样），
  端到端 `add()` 由 0.7 ns → 138 ns/次（语义不变）。

## 1. 变换方案

`control/ast/instrument.mjs` 暴露 `instrumentSource(source, {file, parentId, runtimeUrl})`
→ `{ code, report }`：

1. `acorn.parse`（`sourceType:"module"`，`ecmaVersion:"latest"`，`locations+ranges`）。
2. `acorn-walk.full` 全量发现**函数体**（FunctionDeclaration/FunctionExpression/
   带块体的 ArrowFunctionExpression，含对象/class 方法），每个函数体 `{ ... }` 内包一层：
   ```js
   { try { …原语句… } catch (__dshago_e) { __opstmt(2, __dshago_e); throw __dshago_e; } }
   ```
3. 语句遍历：仅对「会正常跑完」的**叶子语句**做 `before+after` 兄弟插入：
   `ExpressionStatement / VariableDeclaration / FunctionDeclaration / ClassDeclaration /
   DebuggerStatement / Export*`。容器（if/for/while/switch/try/block）不插桩，只递归子语句；
   无花括号的单语句体先包 `{ }` 再插桩（防止 `if(c)s` 被拆成两条语句）。
4. 每条插桩语句注入：
   ```js
   __opstmt(0, "sN", "file:line:col", "op.id");   // before
   <原语句>
   ;\n__opstmt(1, "sN", "file:line:col");          // after
   ```
   函数声明/export 声明整体作为一条叶子（语法不可分割，避免 `export __opstmt…` 非法）。
5. 源码头部注入 `import { __opstmt } from "<runtimeUrl>";`（shebang 之后）。
   编辑用「pos 升序 + order 升序」一次性 apply，`order` 化解同位置插入（try{ < block{ <
   before < after < block} < catch}）。

**语义等价性**：只做语句级兄弟插入 + 单语句体加花括号，不重写表达式、不改作用域/控制流；
ESM 严格模式下函数体包 try/catch、单语句体包 `{}` 均无可见语义差异。

## 2. 运行时钩子（control/ast/runtime.mjs）

`__opstmt(phase, id, path, arg)`：

| phase | 含义 | 行为 |
|---|---|---|
| 0 | before | 压栈 `{id,path,parentId,start}` |
| 1 | after | 出栈、算 `ms`，按采样率写 FeedbackBus `status=ok, score=1` |
| 2 | error | 出栈、写 `status=fail, score=0, errorType`（WeakSet 去重同一异常） |

采样由本钩子门控（`rng() < sampleRate`，默认 `0.001`，`DSHAGO_AST_RATE` 覆盖），命中后才
`bus.submitStatement`——把「每条语句建 unit」降到 ~1/1000。因此接入方把 FeedbackBus 的
`sampleRates.statement` 设为 1（钩子已采样，避免双重降采样）。

## 3. FeedbackBus 字段（grain:"statement"）

经 `submitStatement` 归一化后落盘（`control/feedback.jsonl`，环形缓冲批量）：

| 字段 | 值 |
|---|---|
| `grain` | `statement` |
| `path` | `file:line:col`（数据局部性层级，col 1-based） |
| `parentId` | atom/op id（白名单配置，如 `ast.fixture`） |
| `status` | `ok` / `fail` |
| `score` | 1 / 0 |
| `cost.ms` | before→after 耗时 |
| `errorType` | 失败时异常 `name` |
| `id/ts/argsHash/sessionId/planId/confidence` | 归一化补齐（session/plan 暂 null） |

## 4. 测试与验证

`control/ast-instrument.test.mjs`（`node --no-warnings`，27/27 通过）：

- **A 纯变换**：`report.ids` 含 `m.mjs:2:3`（file:line:col）、注入 import/`__opstmt`、
  `try/catch`；生成代码 `node --check` 通过；非法源码解析抛错（供 fail-open）。
- **B/C/D 端到端**（子进程 `--import ast-loader.mjs` + `DSHAGO_AST=on`，白名单 fixture）：
  `add(1,2)===3` 语义不变；`boom()` 抛 `boom-fixture` 语义不变；`before/after` 计数 >0
  （statement 行生成）；`error` 计数 >0（异常被记录）。
- **E fail-open**：`DSHAGO_AST` 关 → `before===0` 且 `add(1,2)===3`；白名单外 / 变换异常 →
  原文透传（`instrumented=false`）。
- **F 采样**：默认 `0.001`；`sampleRate=0/1` 可配；`grain=statement` 单元 path/parentId/
  errorType 正确。
- 额外稳健性：6 个真实 handler（reflection/tool-bash/memory/retrieval-web/thinking/skills）
  变换后 `node --check` 全部通过（statement 覆盖 3→52 条）；含 `if/else-if/for` 单语句体的
  模块插桩后运行输出与原文完全一致。

## 5. 微基准开销（Node 26.14.0，同一进程 500 万次）

| 场景 | 耗时 | 每语句/次 |
|---|---|---|
| 空循环基线 | 17.3 ms | 3.5 ns |
| 钩子 before+after（无 bus，1/1000 采样） | 730 ms | **≈146 ns** |
| 钩子 before+after（bus，`sampleRate=1` 每条都写） | 12184 ms | ≈2.44 µs |
| 端到端 `add()` 原文 | — | 0.7 ns |
| 端到端 `add()` 插桩 | — | **138 ns**（一致） |

即：默认采样下每条语句约 **+146 ns**；最坏（每条都写 bus）约 **+2.4 µs**。热路径高频循环
模块不建议白名单（可对循环体/热点降采样或排除）。

## 6. 限制

1. **`module.register` 在本机 Node 26.14 不可用**：`register()`（异步 loader，DEP0205）在
   bootstrap 阶段即抛 `ERR_UNSUPPORTED_RESOLVE_REQUEST`（最小用例复现）。故 PoC 改用
   `registerHooks()` 同步 load 钩子（语义等价，且与 control/hook.mjs、flock-loader.mjs
   同一条同步链 LIFO 共存）。若要求字面 `module.register`，需降 Node 或改用异步链并重验链序。
2. `return/throw/break/continue` 不插 `after`（否则栈失衡），其异常由函数级 catch 记录；
   顶层（模块级）异常不记录（Program 不包 try/catch，因 import/export 必须位于顶层）。
3. `import` / `export * …` 声明不插桩；表达式体箭头函数（`x => x+1`）无语句块，不插桩。
4. 单语句体会被包成 `{ }`（`if(c)s` → `if(c){…}`；`else if` → `else { if … }`），语义等价
   但源码形变（影响行号/断点观感）。
5. 注入符号 `__opstmt` / `__dshago_e` 可能与白名单模块内同名符号冲突（需避开）。
6. 白名单为 url 子串匹配（PoC 简化）；生产应改精确 url/路径匹配 + 去重 + 排除 node_modules。
7. 采样由 runtime 门控（1/1000），FeedbackBus 需 `sampleRates.statement=1` 以免双重降采样。
8. 依赖 acorn/acorn-walk（vendor 已含）；未引入 esbuild/babel 全量 codegen（仅做 offset 拼接，
   不重写表达式）。
