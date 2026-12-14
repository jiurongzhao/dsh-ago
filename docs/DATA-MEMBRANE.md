# DATA-MEMBRANE — L2 数据膜（字段级控制）

> 状态：已实现并实测（零修改 vendor/app）。所有日志、数字均取自本机真实运行。
> 版本：DSH `0.2.3-alpha.4`（`vendor-current`），Node `/opt/node26/bin/node` v26.14.0。

---

## 1. 三个文件 + 两条约束

最终形态只有三个文件（外加本说明文档）：

```
control/hook.mjs      唯一代码：L2 模块钩子（复用 control/hook.mjs 的 registerHooks 机制）
control/policy.json   唯一配置：规则（module + export + action + pattern）
control/audit.jsonl   自动产生：append-only 审计（本文件由 hook.mjs 运行时写入）
```

启动方式（**不需要** Cordis 插件包、`cordis.patch.yml`、`dsh plugin add`）：

```bash
NODE_OPTIONS="--import /home/sfghhb/work/dsh-ago/control/hook.mjs" \
  /opt/node26/bin/node vendor-current/node_modules/@deepseek-ai/dsh/lib/bin.js web --port 3081
```

两条**硬约束**（代码里没有提供任何放宽通道）：

1. **审计 append-only**：`hook.mjs` 只用 `appendFileSync` 追加 JSONL，没有任何删除/改写接口。
   事件一旦写入 `audit.jsonl` 就只能追加。
2. **kill switch**：`control/policy.json` 不存在 ⇒ 下一轮热更新即**全部放行**（`rules=[]`）。
   `rm control/policy.json` 就是紧急熔断。

其余全部开放：规则无审批、无签名、无版本快照；agent 可以直接用自带文件工具改
`policy.json`（`fs.watch` 热更新，见 §6）。

---

## 2. 包装表（覆盖 CONTROL-INVENTORY.md Top 10）

机制：`load` 钩子拿到每个 ESM 模块的源码，用**声明检测**（`function/var/let/class <name>`）
判断该模块是否真正声明了目标绑定，然后在源码尾部追加自包含包装，经 `globalThis.__dshMembrane.call()`
统一派发。所有包装都在 `try/catch` 里，失败只打 stderr、绝不影响启动。

| 模块 | 绑定 | 包装点 | 安全动作 |
| --- | --- | --- | --- |
| `@deepseek-ai/dsh-tools` | `executeToolBatch`（函数，mutable binding） | 全工具批量执行唯一咽喉 | audit / **deny** / **redact** |
| `@deepseek-ai/dsh-tools` | `ToolsService`（class） | `execute` `register` `visible` `guard` | audit |
| `@deepseek-ai/dsh-agent-loop` | `ReactLoopAgent`（class，非导出顶层绑定） | `turn` `step` `prepareRequest` `buildRequest` | audit |
| `@deepseek-ai/dsh-llm-deepseek` | `DeepSeekAdapter`（class） | `stream` `prepareCall` `resolveModel` | audit |
| `@deepseek-ai/dsh-llm` | `LlmAdapter`（class） | `resolveModel` `listModels` `providerInfo` | audit |
| `@deepseek-ai/cordis` | `EventsService`（class） | `emit` `serial` `parallel` `waterfall` `bail` | audit |
| `@deepseek-ai/cordis` | `RegistryService`（class） | `plugin` `inject` `resolve` `intercept` | audit |
| `@deepseek-ai/cordis` | `Fiber`（class） | `_execute` `_reload` `_unload` | audit |
| `@deepseek-ai/dsh-subagent` | `SubagentRuntime`（class，`let` IIFE 绑定） | `prompt` `sendMessage` `listDescendants` `interrupt` `waitForTreeWork` | audit |
| `@deepseek-ai/dsh-session-store` | `Session`（class） | `append` | audit / **redact**（data 参数） |
| `@deepseek-ai/dsh-session-store` | `SessionStore`（class） | `prepare` `flush` `get` | audit |
| `@deepseek-ai/dsh-compaction-basic` | `BasicCompactionEngine`（class） | `compactIfNeeded` `compactPressure` `compactNow` `summarize` | audit |

**动作语义**：

- `audit`：记录 `args` + `result` 摘要后原样放行（零行为改变）。
- `deny`：只有 `executeToolBatch` 提供语义等价的空结果 `{results:[],additionalContexts:[],concluded:false}`；
  其它导出**没有安全 deny 返回值**，命中 deny 时记录 `deny-unsupported` 并原样放行（不腐坏循环）。
- `redact`：只在声明了 `redactArgIndexes` 的导出上生效——`executeToolBatch` redact 其第 0 个参数
  （`input.calls`），`Session.append` redact 其第 1 个参数（事件 `data`）；命中规则的字符串被
  替换为 `[REDACTED]`（深拷贝，不改原对象）。其它导出命中 redact 时记录 `redact-unsupported` 并放行。

---

## 3. policy.json 规则格式

```json
{
  "logPath": "audit.jsonl",
  "rules": [
    { "module": "@deepseek-ai/dsh-session-store", "export": "Session.append", "action": "audit", "pattern": ".*" },
    { "module": "@deepseek-ai/dsh-session-store", "export": "SessionStore.prepare", "action": "audit", "pattern": ".*" },
    { "module": "@deepseek-ai/dsh-session-store", "export": "SessionStore.get", "action": "audit", "pattern": ".*" },
    { "module": "@deepseek-ai/dsh-agent-loop", "export": "ReactLoopAgent.step", "action": "audit", "pattern": ".*" },
    { "module": "@deepseek-ai/dsh-tools", "export": "executeToolBatch", "action": "audit", "pattern": ".*" }
  ]
}
```

- `module`：`@deepseek-ai/<pkg>`；`export`：函数名或 `类.方法`。
- `action`：`audit` | `deny` | `redact`。
- `pattern`：正则（对**入参摘要 JSON 字符串**做匹配）；缺省 = 匹配全部。这就是**字段级**粒度：
  例如 `"pattern": "api[_-]?key|secret|token"` 只审计/拒绝/redact 包含敏感字段的调用。
- `logPath`：审计文件路径；相对路径按 `control/` 解析；环境变量 `MEMBRANE_LOG` 优先级最高（测试隔离用）。

默认 `policy.json` 只启用 5 条 `audit` 规则（安全、无行为改变），保证「触发一次会话必有审计记录」。

---

## 4. 为什么方法级包装而不是 Proxy

任务要求的三个包装点里，`SessionStore.get` 最容易诱使人用 Proxy 返回「受控视图」。这里**没有用 Proxy**，
原因是它破坏对象身份判等，会把会话搞崩：

- `SessionStore.get(id)` 返回的 `session` 与内部 `store.get(entry.id) !== entry`、`attachments.get(session)`
  等**身份判等**直接相关（`dsh-session-store` 源码里有多处 `this.store.get(entry.id) !== entry`
  与 `this.ctx.agents.get(id) !== agent`）。
- 一旦在 `get` 外包一层 Proxy/浅拷贝，`store.get(id) === session` 这类比较就失败，DSH 会当作
  「会话未挂载/已被处置」而抛错或进入错误的处置路径。

因此对 `get`/`prepare` 采用**方法级包装 + 原对象原样返回**（身份不变），只审计入参与结果摘要；
字段级 `redact` 下沉到**数据入口**（`Session.append` 的 `data` 参数）和工具入口（`executeToolBatch`
的 `input`）去改值，而不是改「引用对象」。函数绑定（`executeToolBatch`）则利用 ESM 活绑定直接
重绑定（`function` 声明是可变绑定，见 `docs/MODULE-HOOK.md` §2.4）。

一句话：**包方法、不改身份；改数据、不包对象。**

---

## 5. 热更新 + kill switch（实测）

`hook.mjs` 用 `fs.watch(control目录)` 监听 `policy.json`，60ms 防抖后重载 `rules` 并重建
`module→export` 索引。`fs.watch` 已 `unref()`，不会拖住 `--version` 这类短命进程。

实测（loop 脚本每 800ms 调一次 `executeToolBatch`，`MEMBRANE_LOG=/tmp/dm-loop-audit.jsonl`）：

```
# 初始 audit
{"action":"audit","export":"executeToolBatch", ...}       # 多条
# 编辑 policy.json → deny（无需重启）
{"event":"policy-reload","reason":"changed","rules":1, ...}
{"action":"deny","export":"executeToolBatch", ...}        # 之后全部变 deny
# rm control/policy.json → kill switch
{"event":"policy-reload","reason":"missing","rules":0,"note":"kill-switch: policy.json absent, all allow"}
（之后不再产生任何 audit 记录 —— 全部放行）
```

同一时刻跑着的第二实例（web，端口 3081）也各自触发了 reload，证明热更新对真实服务进程同样生效。

---

## 6. 实测结果（真实数字）

### 6.1 第二实例加载 hook → 不崩

用独立 `DSH_HOME=/tmp/dsh-membrane-home`、端口 3081 起第二实例，加载 hook：

```
[membrane] wrapping @deepseek-ai/dsh-session-store: Session.append (…dsh-session-store/lib/index.js)
[membrane] wrapping @deepseek-ai/dsh-session-store: SessionStore.prepare, SessionStore.flush, SessionStore.get (…)
[membrane] wrapping @deepseek-ai/dsh-tools: executeToolBatch (…dsh-tools/lib/shared-DzeEFgIh.js)
[membrane] wrapping @deepseek-ai/dsh-agent-loop: ReactLoopAgent.turn, ReactLoopAgent.step, … (…)
[membrane] wrapping @deepseek-ai/dsh-llm-deepseek: DeepSeekAdapter.stream, … (…)
[membrane] wrapping @deepseek-ai/dsh-compaction-basic: BasicCompactionEngine.compactIfNeeded, … (…)
[membrane] wrapping @deepseek-ai/cordis: EventsService.* / RegistryService.* / Fiber.* (…)
[membrane] wrapping @deepseek-ai/dsh-subagent: SubagentRuntime.* (…)
dsh web: http://127.0.0.1:3081/?token=…         # 正常监听
```

服务保持运行（`curl /api/health` 返回 `401` = 需要认证，而非连接被拒），**未崩溃**。

### 6.2 触发一次会话 → 会话正常 + 审计有记录

`dsh headless "Say hello in one word."`（同一 hook，默认写 `control/audit.jsonl`）产生 **29 条**
审计记录，覆盖完整会话生命周期：

```
SessionStore.prepare   ×1   （捕获 header.id/cwd/isSeeded、storage.config.root 等字段）
SessionStore.get       ×9   （捕获 session 引用；循环引用以 [Circular] 标注）
Session.append         ×17  permission/preset, sandbox/mode, approval/policy,
                            agent/inbox/spliced(含用户文本 "Say hello in one word."),
                            user/message, request/context, request/header, system/message,
                            assistant/attempt, turn/start, step/start, step/end, turn/end, session/title
ReactLoopAgent.step    ×1   （agent 循环真的走了一步）
```

示例（真实记录）：

```json
{"ts":1796826972484,"module":"@deepseek-ai/dsh-session-store","export":"Session.append","action":"audit","args":"[\"agent/inbox/spliced\",{\"target\":\"next-turn\",\"start\":0,\"inserted\":[{\"content\":[{\"type\":\"text\",\"text\":\"Say hello in one word.\"}],\"source\":{\"kind\":\"user\"},\"role\":\"user\",\"id\":\"814ee3cd-…\"}]}]","event":"audit","ok":true,"result":"{\"type\":\"agent/inbox/spliced\",\"seq\":3,\"time\":1796826972484,\"data\":{…}}","durationMs":1}
```

会话本体正常（事件 seq 顺序追加、`turn/start`→`step/start`→`turn/end` 齐整）；因第二实例未配
`DEEPSEEK_API_KEY`，模型调用按预期在 `turn/end` 处报 `MISSING_CREDENTIAL`（这是**凭证问题**，
不是数据膜造成的崩溃）。

### 6.3 启动耗时对比（真实，warm boot，ready = 打印 `dsh web: http…`）

| 轮次 | 不加载 hook | 加载 hook |
| --- | --- | --- |
| 1 | 2539 ms | 2705 ms |
| 2 | 2644 ms | 2644 ms |
| 3 | 2585 ms | 2645 ms |
| 4 | 2415 ms | 2589 ms |
| 5 | 2480 ms | 2529 ms |
| **中位数** | **2539 ms** | **2644 ms** |

结论：加载 hook 中位数多 ~105 ms（~4%），且两次样本区间重叠（2415–2644 vs 2529–2705），
在测量噪声内。开销来自对每个 `@deepseek-ai/*` 模块做一次源码声明检测 + 启动时 1 条
`policy-reload` 审计追加 + 少量 stderr 诊断；**运行时无规则命中的路径是单次 Map 查找 + 透传**。

### 6.4 deny / redact（真实）

- deny（`executeToolBatch`，pattern `.*`）：返回 `{"results":[],"additionalContexts":[],"concluded":false}`，
  审计记录 `event:"deny"`，入参摘要里可见敏感字段 `"api_key":"<REDACTED>"`（示例密钥已脱敏）被拦截。
- redact（`executeToolBatch`，pattern `sk-[0-9A-Za-z]+`）：审计记录同时给出 `args`（原文）与
  `argsRedacted`（`"api_key":"[REDACTED]"`），证明redact 在调用原函数前已改写入参。

---

## 7. 未验证项 / 已知限制（如实）

1. **模型往返未端到端验证**：第二实例无 `DEEPSEEK_API_KEY`，会话在模型调用前按预期
   `MISSING_CREDENTIAL` 终止。`DeepSeekAdapter.stream`、`executeToolBatch`（真实工具调用）、
   `BasicCompactionEngine.*` 的包装已装好、加载无错，但**未被真实模型输出驱动过**。
2. **redact 只改入参**：不回改返回值；只对 `executeToolBatch`(arg 0) 与 `Session.append`(arg 1) 精确生效，
   其它导出 redact 记为 `redact-unsupported` 并放行。
3. **deny 只对 `executeToolBatch` 安全**：其余导出 deny 记为 `deny-unsupported` 并放行（避免腐坏会话/循环）。
4. **摘要是有界的**：深度 ≤6、对象/数组最多 50 键、每条 ≤500 字符（`MEMBRANE_SUMMARY_MAX` 可调），
   大对象会截断——字段级命中靠 `pattern` 对截断前文本匹配，超长对象深处字段可能截断丢失。
5. **检测对字符串假阳性已防御**：`dsh-llm/lib/typert.host.js` 的 typert 类型元数据字符串里含
   `class LlmAdapter {`，会被声明检测误命中；已用 `typeof` 守卫使其静默跳过（早期版本会打一条
   无害的 `wrap-error`，现版本 0 条）。真正声明在 `dsh-llm/lib/index.js`，已正确包装。
6. **fs.watch 依赖 OS 事件**：单目录 `fs.watch`，若文件系统不投递事件（某些网络/overlay FS），
   热更新可能不触发；kill switch 仍可在**下次启动**时通过「文件不存在 ⇒ 全放行」生效。
7. **`Session.append` 批量形式**（`append(array)`）会被审计，但 `redactArgIndexes=[1]` 只针对
   单事件 `append(type, data)` 路径，批量路径不 redact。

---

## 8. 与 L4 seccomp 的分工

| 层 | 技术 | 作用点 | 粒度 | 本项目的角色 |
| --- | --- | --- | --- | --- |
| **L2（本膜）** | `module.registerHooks` | 进程内 JS 模块/导出 | 字段级（module+export+pattern） | 观测与**字段级**审计/拒绝/redact：会话事件、工具入参、agent 循环、模型适配器 |
| L3 | `LD_PRELOAD` | glibc/动态链接 ABI | syscall 级 | （本项目另有 `docs/SECCOMP-SHIM.md`） |
| **L4** | `seccomp`/`seccomp-bpf` | 内核 syscall 入口 | syscall allow/deny，无参数级 JS 语义 | 硬性兜底：禁止危险 syscall（`execve`/`socket`/`open` 白名单等） |

分工：**L2 管「进程内合法调用做了什么、字段里有没有敏感数据」，L4 管「进程能不能碰到内核危险面」。
L2 最细但只覆盖 JS 语义、可被绕过（改压缩名/改声明形态即失效）；L4 最硬但最钝（看不到字段）。
二者互补：数据膜做字段级控制，seccomp 做最终内核级兜底。**

---

## 9. 复现命令

```bash
cd /home/sfghhb/work/dsh-ago

# 1) 只加载 hook，起第二实例（独立 DSH_HOME + 端口，不动当前 3080 会话）
DSH_HOME=/tmp/dsh-membrane-home \
NODE_OPTIONS="--import $PWD/control/hook.mjs" \
/opt/node26/bin/node vendor-current/node_modules/@deepseek-ai/dsh/lib/bin.js web --port 3081 --no-open

# 2) 触发一次会话（headless），审计写 control/audit.jsonl
DSH_HOME=/tmp/dsh-membrane-home \
NODE_OPTIONS="--import $PWD/control/hook.mjs" \
/opt/node26/bin/node vendor-current/node_modules/@deepseek-ai/dsh/lib/bin.js headless "Say hello in one word."

# 3) 热更新：编辑 control/policy.json（add deny/redact 规则）→ 无需重启即生效
# 4) kill switch：rm control/policy.json → 全部放行
# 5) 查看审计：tail -f control/audit.jsonl
```
