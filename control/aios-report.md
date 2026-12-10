# AIOS 最小内核报告（task-54）

> 目标：在既有 `control/operator-runtime.mjs`（call/run/预算/循环/调用树）与
> `control/operators/registry.json` 之上，实现 AIOS 论文思路的最小内核：
> Scheduler + Context/Memory/Storage/Tool Managers + Syscall。
> 全部经 operator-runtime 的预算/循环/调用树；managers 暴露为 L1 算子。
> 只新增 `control/aios-kernel.mjs`、`control/operators/handlers/*`、`control/aios-kernel.test.mjs`、本报告；不碰 start.js/pack/vendor/app。

---

## 1. 架构

```
                        ┌─────────────────────────────────────────────┐
                        │                 AIOS Kernel                 │
                        │   control/aios-kernel.mjs (createKernel)    │
                        └───────┬──────────┬──────────┬──────────────┘
                                │          │          │
                    ┌───────────▼──┐  ┌────▼─────┐  ┌─▼─────────────┐
                    │  Scheduler   │  │ Managers │  │   Syscall     │
                    │ FIFO/优先级/  │  │ context  │  │ sys.op.call   │
                    │ 抢占/取消     │  │ memory   │  │ sys.context.* │
                    │ 并发上限     │  │ storage  │  │ sys.memory.*  │
                    │ agent进程ctx │  │ tool     │  │ sys.storage.* │
                    └───────┬──────┘  └────┬─────┘  │ sys.tool.list │
                            │   fn(ctx)     │        └───────┬───────┘
                            │               │ 闭包注入状态     │ rt.call()
                            │               ▼                ▼
                    ┌───────┴─────────────────────────────────────────┐
                    │        operator-runtime.mjs (createRuntime)     │
                    │  预算(maxDepth/maxCalls/tokens)·循环检测·取消·调用树 │
                    └───────┬─────────────────────────────────────────┘
                            │  handlers (L0) + manager.* (L1)
                ┌───────────┴───────────────┐
        control/operators/handlers/*        control/operators/registry.json
        tool-bash / memory / context-       (89 条目，未改；synthetic 条目
        assemble / retrieval-web /          memory.*/context.assemble/retrieval.web/
        verification-check / managers       manager.* 运行时并入)
```

数据流（示例）：

```
sys.memory.write → rt.call('manager.memory',{action:'append'})   [L1]
        └─ manager.memory handler 返回 {op:'memory.append'}       (runtime 递归)
                └─ memory.append (L0) → MemoryManager.append      (短期环+长期 JSONL)
调用树: manager.memory(depth0) → memory.append(depth1, parent=manager.memory)
```

---

## 2. 接口

### 2.1 内核工厂

```js
import { createKernel } from './control/aios-kernel.mjs';
const k = createKernel({
  context: { maxTokens: 4096, system: '...', messages: [...] },
  memory:  { root: '.dsh/aios/memory', pageSize: 10, shortCap: 20 },
  storage: { whitelist: ['/allowed/dir'], readonly: false },
  tool:    { allow: ['tool.bash', 'memory.read'] },   // 省略 = 全部放行 ('*')
  scheduler:{ maxConcurrent: 2, mode: 'fifo'|'priority', preempt: true },
  enforceCanCall: false,
});
// 返回 { registry, runtime, managers, handlers, scheduler, syscall, call, run, stats }
```

### 2.2 Scheduler

- `submit({sessionId, priority, fn, cancelToken})` → process ctx（agent 进程；每会话一个）
- `cancel(id)`、`wait()`、`session(sessionId)`、`events()`、`stats()`
- 模式：`fifo`（提交序）/ `priority`（优先级降序）；`preempt:true` 时高优先级协作式抢占
  运行中的低优先级任务（置其 cancelToken 令其 yield，`runs+1` 重新入队恢复）
- 并发上限 `maxConcurrent`；取消通过 `cancelToken.cancelled` 协作式生效

### 2.3 Managers

| Manager | 类 | 能力 |
|---|---|---|
| ContextManager | `control/aios-kernel.mjs` | `estimate/attach/setBudget/assemble({sections,maxTokens,memory})`；token 预算（估算 `ceil(len/4)`）+ 从最旧消息裁剪（非破坏） |
| MemoryManager | 同上 | `append({sessionId,content,role,scope})` 短期环缓冲（shortCap）+ 长期 JSONL（`.dsh/aios/memory/<session>.jsonl`）；`read({page,pageSize,scope})` 分页；`clear` |
| StorageManager | 同上 | `allow/read/write/list`；路径白名单（resolve 后前缀匹配），越界抛 `CALL_NOT_ALLOWED` |
| ToolManager | 同上 | `allowed/resolve/list`；算子查找（byId）+ 权限（allow 集合，`*`=全放行） |

### 2.4 Syscall（全部经 operator-runtime 预算/循环/调用树）

| Syscall | 目标算子 |
|---|---|
| `sys.op.call(opId,input,opts)` | `rt.call(opId)`，先经 ToolManager 权限门禁（未授权 → `not_allowed/CALL_NOT_ALLOWED`） |
| `sys.context.assemble(opts)` | `manager.context` → `context.assemble`(L0) |
| `sys.memory.read(opts)` | `manager.memory` → `memory.read`(L0) |
| `sys.memory.write(opts)` | `manager.memory` → `memory.append`(L0) |
| `sys.storage.read/write/list(opts)` | `manager.storage`(L1 终态) |
| `sys.tool.list()` | `manager.tool`(L1 终态) |

### 2.5 新增 synthetic 算子（运行时并入 registry，不改 registry.json）

- L0：`memory.append`、`memory.read`、`context.assemble`、`retrieval.web`
  （`tool.bash`、`verification.check` 复用 registry 已有条目 + 新 handler）
- L1：`manager.context`、`manager.memory`、`manager.storage`、`manager.tool`
- 合并后 registry：**97 条目（L0=63 / L1=34 / 31 域）**（原 89 / 59 / 30 / 29）

### 2.6 L0 handlers（`control/operators/handlers/*`）

| 文件 | 算子 | 语义 |
|---|---|---|
| `tool-bash.mjs` | `tool.bash` | 复用 `operator-runtime` 的 `BUILTINS['tool.bash']`（sh / sandbox-exec） |
| `memory.mjs` | `memory.append/read` | 短期环 + 长期 JSONL，分页读 |
| `context-assemble.mjs` | `context.assemble` | 拼 system+messages(+memory)，section 开关，token 预算/裁剪 |
| `retrieval-web.mjs` | `retrieval.web` | fetch URL，超时（AbortController）/ 字节预算（maxBytes），支持 `data:` URL 离线 |
| `verification-check.mjs` | `verification.check` | 断言：minLength/maxLength/contains/notContains/regex → ok + violations |
| `managers.mjs` | `manager.*` | L1 元算子：返回 `{op}`（递归）/`{result}`（终态） |
| `index.mjs` | — | 汇总 L0 handlers |

---

## 3. 测试证据

`control/aios-kernel.test.mjs` — 运行：`node control/aios-kernel.test.mjs`

```
结果：33 passed, 0 failed
```

| 测试节 | 断言要点 | 结果 |
|---|---|---|
| Scheduler·并发 | maxConcurrent=3 时并发峰值=3，done=3 | ok |
| Scheduler·FIFO | 串行按提交序（忽略优先级）a,b,c | ok |
| Scheduler·优先级 | blocker 占槽后，出队 hi(9) 先于 lo(1) → blocker,hi,lo | ok |
| Scheduler·抢占 | 高优先级抢占低优先级（hi 先于 lo-done）；被抢占任务 `lo-yield`→`requeue`→`lo-done`，`runs=2`；事件含 `preempt`/`requeue` | ok |
| Scheduler·取消 | `cancel(id)` 生效，任务 `status=cancelled`，事件含 `cancel`+cancelled `finish` | ok |
| Context·预算 | 裁剪后 `tokens<=budget`、`dropped>0`、非破坏；section 开关（关 system/开 memory） | ok |
| Memory·分页 | 10 条→total=10/pages=4；page0 3 条 hasMore、page3 1 条；短期环截断到 shortCap | ok |
| Storage·白名单 | 白名单内读写成功；白名单外写 `CALL_NOT_ALLOWED` | ok |
| L0 handlers | tool.bash 执行、verification.check 通过/失败列 violations、context.assemble 拼段、retrieval.web(data URL) | ok |
| Tool 权限 | `sys.tool.list` 仅返回授权算子；`sys.op.call` 拒绝未授权、放行授权 | ok |
| Syscall 递归 | `sys.memory.write → manager.memory(d0) → memory.append(d1,parent=manager.memory)`；read 读到刚写内容；storage write/read 走 manager.storage；压 `maxCalls=1` 观察预算截断 | ok |

> 完整逐条输出见上；`node --check` 全部通过；`retrieval.web` 用 `data:` URL 离线确定（不触网，符合「不装真机/不碰 3080/8080」）。

---

## 4. AIOS 论文对应

| AIOS 论文组件 | 本内核实现 | 说明 |
|---|---|---|
| **LLM Kernel / Agent Scheduler** | `Scheduler` | FIFO / 优先级 / 抢占 / 取消 + 并发上限；agent 进程模型（每会话一个 process ctx = submit 返回的 proc） |
| **Context Window Manager** | `ContextManager` + `context.assemble`/`manager.context` | token 预算与最旧裁剪（AIOS 的 context management） |
| **Memory Manager（short/long-term）** | `MemoryManager` + `memory.append/read`/`manager.memory` | 短期环缓冲 + 长期持久化，分页读（AIOS 的 memory 抽象） |
| **Storage Manager** | `StorageManager` + `manager.storage` | 路径白名单门禁（AIOS 的文件/存储访问控制） |
| **Tool Manager** | `ToolManager` + `manager.tool` + `sys.op.call` | 算子查找 + 权限（AIOS 的 tool 注册与调用） |
| **Access Manager** | `sys.op.call` 门禁 + Storage 白名单 + enforceCanCall | 权限在 syscall 入口与 storage 层双重把关 |
| **System Calls** | `sys.op.call / sys.context.* / sys.memory.* / sys.storage.* / sys.tool.list` | 对应 AIOS 的 `sys.*` OS 接口 |
| **调度器调用约束（预算/循环/调用树）** | 全部 syscall 走 `operator-runtime` 的 `rt.call` | 预算(maxDepth/maxCalls/tokens)、循环检测、取消、调用树 JSONL 复用 task-53 runtime |

---

## 5. 限制

1. **抢占是协作式**：依赖任务主动检查 `cancelToken.cancelled` 并 yield，非硬性时间片抢占；无真正上下文保存/恢复（yield 后整任务重跑，`runs+1`）。
2. **token 预算为估算**：`ceil(len/4)` 字符级近似，非真实 tokenizer；裁剪只丢最旧消息，无优先级/重要性排序（registry 的 `context.prune/working-memory.compact` 语义未接入）。
3. **memory 持久化为 JSONL 追加**：无索引/检索/embedding；长期读为全量加载后内存分页（大文件效率受限）。
4. **storage 白名单是前缀匹配**：`resolve` 后前缀比对，无符号链接/`..` 的深度防逃逸；readonly 仅拦截 write。
5. **tool 权限 = allow 集合**：未接入 registry 的 `canCall` 图（`enforceCanCall` 默认关闭）；`sys.op.call` 只查 ToolManager.allow。
6. **并发上限内的真实并行未用 worker**：Scheduler 是单线程事件循环上的并发（async），非多进程/多线程。
7. **synthetic 条目未回写 registry.json**（按任务约束不改 registry.json），manifest 的 `status`/计数仍是静态口径；真实接线靠 handler 存在性判定。
8. **`retrieval.web` 真实网络路径未在测试中覆盖**（用 `data:` URL 离线验证），http(s) 分支依赖运行时网络。

---

## 6. 文件清单（本次新增）

- `control/aios-kernel.mjs` — 内核（Scheduler/Managers/Syscall/createKernel）
- `control/aios-kernel.test.mjs` — 测试（33 断言）
- `control/operators/handlers/tool-bash.mjs`
- `control/operators/handlers/memory.mjs`
- `control/operators/handlers/context-assemble.mjs`
- `control/operators/handlers/retrieval-web.mjs`
- `control/operators/handlers/verification-check.mjs`
- `control/operators/handlers/managers.mjs`
- `control/operators/handlers/index.mjs`
- `control/aios-report.md` — 本报告

（未改：`start.js`/`pack`/`vendor`/`app`/`registry.json`/`operator-runtime.mjs`；未 commit；未装真机；未碰 3080/8080。）
