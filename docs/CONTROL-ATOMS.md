# CONTROL-ATOMS — 控制原子总表（单一事实源）

> 状态：v1（2026-12-10）。本表是「控制原子」的唯一索引：**先有原子，再谈策略/实现/借鉴**。
> 数据来源：`docs/CONTROL-INVENTORY.md`（860 个 JS 可包装导出点）、`docs/DATA-MEMBRANE.md`（已包装 13 个）、
> 本机真机探测（Node Permission Model / cgroup v1 / seccomp / ptrace / FUSE / iptables，见 §9）。
>
> 用户定案：**借鉴顶级论文/项目放到本表之后**（§11 只列候选，不做展开）；先按本表把控制做成原子级。

---

## 0. 约定

### 0.1 原子 ID 语法

```
d<depth>.<class>.<subject>[.<field>]

depth  : 0=JS 模块  1=Node 内部  2=libc  3=内核
class  : algo | ctx | tool | value | trace | fs | net | proc | res | dev
subject: 模块/工具/事件/路径/主机/syscall/控制器 等
field  : 可选，参数路径或字段（如 path、host、argv[0]）
```

例：`d0.tool.arg.fs_write.path`、`d1.node.fs.write`、`d2.libc.openat.path`、`d3.seccomp.execve`、
`d3.cgroup.pids.max`、`d3.rlimit.nofile`、`d3.ptrace.openat.path`、`d3.iptables.owner.uid`。

### 0.2 深度（D0–D3）

| 深度 | 机制 | 能看到什么 | 覆盖范围 | 开销 | 绕过条件 | 本机 |
|---|---|---|---|---|---|---|
| **D0** | JS 模块钩子（`module.registerHooks` 尾部重绑定） | 模块/导出/调用/参数字符串 | 仅 node 进程内 JS | +105ms（已测） | 改声明形态/压缩名；CJS/native 不覆盖 | ✅ 已实现 |
| **D1** | Node 内部：Permission Model、`internalBinding`/`process.binding`、`import-in-the-middle`、`diagnostics_channel`、`async_hooks` | 每次 fs/net/child_process/http 调用、异步因果链 | 整个 node 进程（所有 JS，不限某个工具） | 低（核心内） | `--allow-child-process` 后子进程不受约束；native addon | 🟡 已实测可用 |
| **D2** | `LD_PRELOAD` libc interpose | `openat/connect/execve/...` 的路径/host/参数 | node + bash + curl 等动态链接进程 | 中 | 静态链接、裸 syscall（`svc #0`） | 🟡 PoC |
| **D3** | 内核：seccomp / cgroup v1 / rlimit / ptrace / FUSE / iptables / chroot | syscall 号、资源、设备、路径（仅 ptrace/FUSE） | 整棵进程树（含子进程） | 低（cgroup/rlimit）～高（ptrace） | seccomp 无路径；ptrace 需权限 | 🟡 逐项实测 |

**硬边界**：seccomp 静态过滤器不能解引用用户指针 → **不能按路径**；本机无 Landlock、无 namespace、
无 fanotify、无 seccomp USER_NOTIF、无 KVM、SELinux Disabled（§9 实测）。

---

## 1. 原子类

| 类 | 说明 | 典型原子 |
|---|---|---|
| `algo` 算法原子 | 循环/步骤/LLM 调用/工具批次/压缩/委派/插件生命周期/事件 | `d0.algo.step` `d0.algo.llm.call` `d0.algo.tool.batch` `d0.algo.compaction` `d0.algo.subagent.delegate` `d0.algo.plugin.load` `d1.async.step` |
| `ctx` 上下文原子 | system/message/tool_result/attachment/memory/摘要/session 事件/落盘/spill | `d0.ctx.message[i]` `d0.ctx.tool_result` `d0.ctx.compaction.summary` `d0.session.event` `d2.libc.write` |
| `tool` 工具原子 | 工具调用/参数/单个工具执行/注册/可见性 | `d0.tool.call.{name}` `d0.tool.arg.{name}.{path}` `d0.tool.registry` `d3.proc.toolcall` |
| `value` 数据值原子 | 标签（confidential/untrusted）、provenance、intent contract | `d0.value.label` `d0.value.provenance` `d0.value.intent` |
| `trace` 时间轨迹原子 | 预算/冷却/顺序/跨调用状态 | `d0.trace.budget.calls` `d0.trace.cooldown` `d1.async.causal` |
| `fs` 文件原子 | 路径级读/写/删/移 | `d1.node.fs.read` `d2.libc.openat.path` `d3.ptrace.openat.path` |
| `net` 网络原子 | host/port/协议 | `d1.node.http.request` `d2.libc.connect.host` `d3.iptables.owner.uid` |
| `proc` 进程原子 | exec/spawn/worker | `d3.seccomp.execve` `d2.libc.execve` `d0.tool.exec` |
| `res` 资源原子 | CPU/内存/pids/blkio | `d3.cgroup.pids.max` `d3.cgroup.memory.max` `d3.rlimit.nofile` |
| `dev` 设备原子 | /dev 访问 | `d3.cgroup.devices` |

---

## 2. 860 个盘点点 → 原子族

`CONTROL-INVENTORY` 的九个域（105 包 / 308 ESM 模块 / 860 导出点）按原子类归并：

| 域 | 包 | 导出点 | 主要原子族 |
|---|---|---|---|
| 1 工具 | 31 | 224 | `tool.*`、`algo.tool.batch` |
| 2 步骤/循环 | 2 | 15 | `algo.step/turn`、`algo.llm.call` |
| 3 上下文/压缩 | 5 | 22 | `ctx.compaction.*`、`algo.compaction` |
| 4 记忆/存储 | 12 | 83 | `ctx.session_event`、`fs.*`、`ctx.persist` |
| 5 模型层 | 6 | 143 | `algo.llm.*`、`net.http.request` |
| 6 会话 | 24 | 189 | `ctx.*`、`d1.async.event` |
| 7 插件生命周期 | 11 | 93 | `algo.plugin.load` |
| 8 子智能体 | 3 | 34 | `algo.subagent.*`、`proc.subagent` |
| 9 沙箱/文件 | 11 | 57 | `fs.*`、`res.*`、`dev.*` |

**现状**：只包装了 13 个绑定（Top 10 表），其余 847 个是「可包装但未包装」；D1–D3 的原子来源不在 860 里（见 §3）。

---

## 3. 15 个优先点 × 深度（本表核心）

| # | 控制点 | D0 原子（现状） | 更深原子（本机可行） | 最深可行 | 状态 |
|---|---|---|---|---|---|
| 1 | `executeToolBatch` | `d0.algo.tool.batch` → `d0.tool.call` → `d0.tool.arg.*` | 把工具执行搬进受限 worker/子进程：`d3.proc.toolcall`（Node PM + seccomp + cgroup + LD_PRELOAD 约束） | **D3（执行隔离）** | 🟡 方案已定，未实现 |
| 2 | `ToolsService` | `d0.tool.registry` / `d0.tool.visible` / `d0.tool.guard` | 执行面同 #1；注册面只有 D0 | D0（注册）+ D3（执行） | 🟡 |
| 3 | `ReactLoopAgent` | `d0.algo.step/turn`、`d0.algo.llm.call` | `d1.async.step`（异步因果链）；请求 wire 见 #4 | **D1** | ⬜ |
| 4 | `DeepSeekAdapter` | `d0.algo.llm.call`、`d0.ctx.message[i]` | `d1.node.http.request`（请求体/头/TLS）；出站 `d3.net.egress` / `d2.libc.connect` | **D1（wire）** | ⬜ |
| 5 | `LlmRuntime/LlmAdapter` | `d0.llm.route` | 路由/凭证只有 D0；网络出口 D2 | D0 + D2 | ⬜ |
| 6 | `EventsService` | `d0.algo.event.{name}` | `d1.async.event`（每个事件的因果父/子） | **D1** | ⬜ |
| 7 | `RegistryService/Fiber` | `d0.algo.plugin.load/reload/unload` | 插件加载的落盘 I/O：`d2.libc.openat` | D0 + D2 | ⬜ |
| 8 | `SubagentRuntime` | `d0.algo.subagent.delegate/message` | 每个子智能体独立进程/资源组（架构改动）：`d3.proc.subagent` | D0（默认）→ D3（可选） | ⬜ |
| 9 | `Session/SessionStore` | `d0.session.event.{type}`、`d0.ctx.history.load` | 落盘写入：`d2.libc.write` / `d3.ptrace.write` | **D2/D3** | ⬜ |
| 10 | `BasicCompactionEngine` | `d0.algo.compaction`、`d0.ctx.compaction.summary` | 消息段/摘要块原子（无内核语义） | D0 | ⬜ |
| 11 | 30 个 `dsh-tool-*` 的 `apply` | `d0.tool.registry.{name}` | 执行面同 #1 | D0 + D3 | ⬜ |
| 12 | `LocalFileSystem` | `d0.tool.arg.*.path` | `d1.node.fs.*`（Node PM）→ `d2.libc.openat.path` → `d3.ptrace.openat.path` / `d3.fuse.path` | **D3（ptrace/FUSE）** | 🟡 D1 已实测 |
| 13 | `JsonlSessionPersistence` | `d0.ctx.persist` | `d2.libc.write` / `d3.ptrace.write` | **D3** | ⬜ |
| 14 | `LocalSpillStore` | `d0.ctx.spill` | 同 #13 | **D3** | ⬜ |
| 15 | `SandboxPolicyService`/`LocalSandboxProvider` | `d0.sandbox.confine` | `d3.cgroup.*` + `d3.rlimit.*`（内核强制） | **D3** | 🟡 cgroup 已实测 |

**结论**：15 个里 #12–#15 有真正内核层对应；#1–#11 是语义层，能下探的最近底层是：
工具执行→D3 进程隔离（#1/#2/#11）、模型→D1 HTTP wire（#4）、循环/事件/会话→D1 async 因果 + D2 落盘（#3/#6/#9）、
其余（#5/#7/#8/#10）只能 D0（+#2 网络/文件副作用）。

---

## 4. 深原子源清单（不在 860 盘点内）

### 4.1 D1 Node 内部（实测可用）
- **Permission Model**：`--permission`、`--allow-fs-read=...`、`--allow-fs-write=...`、`--allow-child-process`、
  `--allow-worker`、`--allow-addons`、`--allow-net`、`--allow-wasi`、`--allow-fs-vfs`、`--allow-inspector`。
  实测：`--allow-fs-read=/data/local/tmp` 时读 `/system/build.prop` → `ERR_ACCESS_DENIED`。
  注意：允许 child_process 后，**子进程不受该模型约束**。
- 插桩：`import-in-the-middle`（ESM builtins）、`process.binding/internalBinding`（fs/net/child_process）、
  `diagnostics_channel`（http/undici）、`async_hooks`（因果/标签传播）。
- 原子：`d1.node.fs.*`、`d1.node.net.*`、`d1.node.proc.*`、`d1.node.http.*`、`d1.async.*`。

### 4.2 D2 libc（LD_PRELOAD，PoC）
`open/openat/openat2/creat/rename/renameat/renameat2/unlink/unlinkat/rmdir/mkdir/mkdirat/chmod/fchmodat/
truncate/ftruncate/symlink/link/readlink/stat/lstat/statx/access/faccessat/execve/execveat/fork/clone/
socket/connect/bind/listen/sendto/recvfrom/getaddrinfo/...`（约 25 个入口）。

### 4.3 D3 内核
- **seccomp（prctl，Seccomp:2 实测）**：shim 提供 **65 个 syscall 名**（`native/seccomp-shim`），
  `denySyscalls`、子进程/新线程继承；**不能按路径**；无 TSYNC（`seccomp(2)` ENOSYS）。
- **cgroup v1**（实测可建组/attach）：`cpu`（cfs_quota/period）、`cpuacct`、`cpuset`、`memory`（limit/memsw）、
  `pids.max`、`blkio`（throttle）、`devices`（allow/deny）、`net_cls`/`net_prio`、`freezer`。
- **rlimit**：`NOFILE/NPROC/AS/CPU/FSIZE/CORE/STACK/MEMLOCK`。
- **ptrace**（`strace -f -e openat` 实测可用）：`PTRACE_SEIZE`、syscall-stop、`PTRACE_O_TRACEFORK/CLONE/VFORK/EXEC`、
  读寄存器/`/proc/pid/mem` → 路径/参数级仲裁。
- **FUSE**（`/dev/fuse` 在、`mount` 可用）：路径视图/内容过滤；**chroot + setpriv**：进程树路径视图。
- **iptables**：`-m owner --uid-owner`（实测可用）；无 cgroup match。
- **不可用**：Landlock（5.10 无）、mount/user namespace（`unshare` ENOSYS；`bwrap` 失败）、fanotify（未编译）、
  seccomp USER_NOTIF（`seccomp(2)` ENOSYS）、KVM（`/dev/kvm` 无）、SELinux（Disabled）。

---

## 5. 策略 schema v2（原子选择器 + minDepth）

```json
{
  "version": 2,
  "rules": [
    { "atom": "d0.tool.call.*", "action": "audit" },
    { "atom": "d0.tool.arg.*.path", "minDepth": 2, "action": "deny",
      "not_glob": "/sdcard/work/**" },
    { "atom": "d2.libc.connect.host", "minDepth": 2, "action": "deny",
      "not_in": ["api.example.com"] },
    { "atom": "d1.node.fs.write", "minDepth": 1, "action": "deny",
      "not_glob": "/sdcard/work/**" },
    { "atom": "d0.ctx.tool_result", "action": "label", "labels": ["untrusted"] },
    { "atom": "d0.value.label", "action": "deny_if", "labels": ["confidential"],
      "sink": "d2.libc.connect" },
    { "atom": "d3.cgroup.pids.max", "action": "set", "value": 128 },
    { "atom": "d3.seccomp.execve", "action": "allow" }
  ]
}
```

语义：`minDepth` = 该规则必须由 ≥ 深度的机制保证；D0 只能 audit 的规则会被标注 `audit-only`。
`action` ∈ `audit | deny | redact | ask | allow | label | set`。

## 6. 审计记录 schema（每原子一条）

```json
{"ts":"2026-12-10T01:40:00+08:00","atom":"d2.libc.openat.path","depth":2,
 "session":"...","call_id":"...","arg_path":"path","value":"/data/.env",
 "labels":["untrusted"],"rule":"r12","action":"deny","reason":"path not in allowlist"}
```

追加写、append-only、kill switch（`rm control/policy.json` 全放行）。

---

## 7. 覆盖矩阵（控制维度 × 深度）

| 维度 | D0 | D1 | D2 | D3 |
|---|---|---|---|---|
| 文件读/写 | 工具参数级 | `d1.node.fs.*`（Node PM，覆盖所有 JS） | `d2.libc.openat.path`（含子进程） | `d3.ptrace.openat.path` / `d3.fuse.path` |
| 网络 host/port | 工具参数级 | `d1.node.http.request` | `d2.libc.connect.host` | `d3.iptables.owner.uid` |
| 进程 exec | 工具调用 | `d1.node.proc` | `d2.libc.execve` | `d3.seccomp.execve` |
| 资源 CPU/内存/pids/IO | — | — | — | `d3.cgroup.*` / `d3.rlimit.*` ✅ |
| 设备 /dev | — | — | — | `d3.cgroup.devices` |
| 数据/上下文语义 | `d0.ctx.*`/`d0.value.*` | `d1.async` 因果 | ❌ 无内核语义 | ❌ |
| 轨迹/预算/冷却 | `d0.trace.*` | `d1.async` | 部分（ptrace） | 部分（cgroup/freezer） |

---

## 8. 现状与证据

| 项 | 状态 | 证据 |
|---|---|---|
| D0 膜（13 个导出，audit/deny/redact） | ✅ | `docs/DATA-MEMBRANE.md`；+105ms；`control/audit.jsonl` 29 条 |
| Node PM（D1 fs 读写） | 🟡 实测 | `--allow-fs-read=/data/local/tmp` → 读 `/system/build.prop` = `ERR_ACCESS_DENIED` |
| cgroup v1（D3 资源） | 🟡 实测 | 建 `pids` 组、`pids.max=100`、attach（`pids.current=2`） |
| seccomp shim（D3 syscall） | 🟡 已建 | `Seccomp:2`；65 个 syscall 名；TSYNC 不可用 |
| ptrace（D3 路径） | 🟡 实测 | `strace -f -e openat /system/bin/true` 正常 |
| FUSE / chroot（D3 路径视图） | 🟡 可用 | `/dev/fuse` 在；`mount -t tmpfs` 成功；`chroot` 可用 |
| LD_PRELOAD（D2） | 🟡 PoC | 历史 PoC（`docs/` 记录）；静态/裸 syscall 可绕 |
| iptables owner（D3 net） | 🟡 可用 | `-m owner --uid-owner` 存在；无 cgroup match |
| ns/Landlock/fanotify/notify/KVM/SELinux | ❌ | §4.3 实测 |

## 9. 路线图（刀 × 覆盖的原子）

| 刀 | 内容 | 覆盖 |
|---|---|---|
| 0 | 本表（文档） | 全部索引 |
| 1 | D1 Node PM + D3 cgroup/rlimit | #12–#15、全局资源 |
| 2 | D2 LD_PRELOAD + D3 seccomp | #11–#14、bash 子进程 |
| 3 | 工具执行隔离（worker/child 沙箱） | #1/#2/#11 下探到 D3 |
| 4 | ultra 专属：ptrace/FUSE + `node:http` wire + async 因果 | #3/#4/#6/#9/#12–#14 |

## 10. 借鉴（按用户要求，放到本表之后）

下一轮再展开：CaMeL/FIDES（value/IFC）、AgentSpec（规则 DSL）、Progent/IntentFlow/AgentCap（参数/意图/能力）、
Conflux（principal 交集）、ShieldAgent/ACP（轨迹/stateful admission）、CIPO（原子 vs skill）、
AgentCgroup（资源）、minijail（seccomp/rlimit）、ptrace 沙箱、sandboxfs/FUSE、IsolateGPT、OTel GenAI/OpenInference（span 原子）。

---

## 11. 全量原子注册表（刀 A，2026-12-10 生成）

产物：`control/atoms.json`（860 条，458 KB）、`control/atoms-report.md`（统计）、`scripts/gen-atoms.mjs`（生成器，幂等）。

- **总数 860，与 `CONTROL-INVENTORY` 完全一致**；kind：function 384 / class 162 / var-let 14 / const 281 / const-object 11 / forwarded 8；
- wrappability：🟢560 / 🟡292 / 🔴8；
- `depth_ceiling` 分布：**3=256（fs/net/exec）、2=0（D2 是实现深度，不是导出的语义上限）、1=161（ctx/data）、0=443（config/pure）**；
- `effect_class`：fs110 / net98 / exec48 / ctx75 / data86 / config312 / pure131 / res0（资源没有 JS 导出面，只能走 D3 cgroup/rlimit）；
- **深绑定覆盖 417/860**：`js+deep` 409、`deep-only` 8、`js-only` 443；
- 每条字段：`atom / package / module / export / kind / wrappability / effect_class / depth_ceiling / mechanisms / deep_bindings / enforcement / status`；
- 「D0 不可包但深绑定可覆盖」共 8 条（3 fs/net/exec 转发 + 5 ctx/data），报告 §5.1 单列；
- 口径差异：全量 308 模块 1458 个导出名、exports 暴露 165 个入口 940 名；doc 860 只计 108 个声明入口，差 80 个来自 57 个同包辅助模块（类型/typert/client/runner），报告 §0 可复算，未硬凑。

复现：`node scripts/gen-atoms.mjs`（只读扫描，不执行 vendor 模块；跑两次产物 sha 不变）。


---

## 12. 实测：刀 B（通用 D0 包装）与刀 C1/C2（深绑定）— 2026-12-10

- **刀 B**（`control/generic-report.md`）：`MEMBRANE_GENERIC=1` 把 `control/atoms.json` 的 560 个 🟢 原子做成通用包装，
  实际 524 绑定（class 133 / function 383 / var-let 8）+ 562 类方法 = **1086 个原子 ID**；108/108 入口模块导入 0 失败；
  纯包装开销 **+23–52 ns/call（+75%–137%）**；默认 1/50 采样审计 +333–380 ns/call，boot 3.0→9.7 s；
  26 例行为等价逐字节一致；3081 实例 boot 200。建议生产 `MEMBRANE_SAMPLE>=1000` 或审计落 tmpfs。
- **刀 C1**（`control/node-pm-report.md`）：Node Permission Model 启动器 `scripts/deep-node-pm.sh`；
  越界读/写、spawn、worker、dlopen 全部 `ERR_ACCESS_DENIED`；3083 实例 boot 200（基线 2916 ms → PM 3318 ms，**+14%**）；
  **边界**：Node 子进程继承 PM，但 `bash` 子进程与 `env -u NODE_OPTIONS node` 可逃逸。
- **刀 C2**（`control/cgroup-report.md`）：`scripts/deep-cgroup.sh` + prlimit；pids.max=8 → fork EAGAIN；
  memory+memsw 64M → OOM 137（只限 memory 会被 swap 吸收）；cpu 50% → wall/CPU=1.98；nofile=64 → EMFILE；
  nproc=16 → 首个 fork 即拒；`--as 128M` malloc NULL。整棵进程树（含 bash 子进程）入组。
- 三份报告都给出复现命令、环境限制与清理方式；`control/` 全开放不变。
