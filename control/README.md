# control/ — 深控交接（Deep Control Handoff）

> 本目录是「深控」的全部运行时控制面：四档策略、细策略矩阵、文件/网络策略、
> 审计、以及 per-session 沙箱执行器。**全部零修改 vendor/app**，通过
> `NODE_OPTIONS=--import control/hook.mjs` 在进程最早阶段注入；缺 `control/` 时
> 只降级为「无膜」，不影响启动。
>
> 详细设计、实测数字与复现命令见 `docs/DEEP-CONTROL.md`、`docs/DATA-MEMBRANE.md`
> 与本目录下各 `*-report.md`。

## 0. 四档含义

| 档位 | 标识 | 默认 | 控制栈 |
|---|---|---|---|
| 即时 Instant | `instant` | — | audit（5 条），无 PM/cgroup/rlimit/seccomp/ptrace |
| 思考 Thinking | `thinking` | **是** | 9 条（1 deny/1 redact），通用采样 1/200 |
| 专业 Pro | `pro` | — | 13 条，Node PM on，per-session 沙箱 on |
| 深度研究 Deep Research | `deep-research` | — | 18 条，PM/cgroup(需 root)/rlimit/seccomp/ptrace 全 on |

- 全局档位：`control/profile.json` 的 `tier`（运行时可写状态，**不打进包**）。
- 单会话覆盖：`control/session-tiers.json` 按 sessionId 覆盖 tier（只切策略层，
  PM/cgroup/rlimit/seccomp/ptrace 是进程级、仍由全局档位决定）。
- 所有深控失败 **fail-open + 日志**，不影响启动。

## 0.1 审计轮转（2026-12-11）

- `audit.jsonl` / `hooks-audit.jsonl` 由 `control/audit-rotate.mjs` 写入：**按大小滚动，默认 16MB × 3 份**；
- 环境变量覆盖：`MEMBRANE_AUDIT_MAX_BYTES`、`MEMBRANE_AUDIT_KEEP`；
- 滚动文件：`audit.jsonl.1`（最新）、`.2`、`.3`；写入失败 fail-open（只 diag，不影响启动）；
- 实现与单测：`control/audit-rotate.mjs`、`control/audit-rotate.test.mjs`（`node --test`）。

## 1. 配置文件

| 文件 | 作用 |
|---|---|
| `hook.mjs` | 唯一实现（L2 ESM 膜 + 刀 C arg-policy 引擎）。经 `--import` 加载，维护模块导出包装表，按规则 audit/deny/redact；刀 C 在 `executeToolBatch` 做参数级细策略 |
| `profile.json` | 全局档位 `{"tier":"instant|thinking|pro|deep-research"}`（运行时可写，不打包） |
| `session-tiers.json` | 单会话档位覆盖 `{"sessions":{"<sid>":"deep-research"}}`（运行时可写） |
| `policy.json` | 旧 L2 模块级规则集（整批 audit/deny/redact），热更新（fs.watch），缺失=全放行 |
| `policy-matrix.json` | 刀 C 细策略矩阵：23 条规则 + 16 工具映射 + execTools 5 + subagentTools 4 档 |
| `file-policy.json` | 文件路径前缀 allow/deny（写越界前缀 + 读永远放行） |
| `net-policy.json` | host 白名单/黑名单（`allowAll:true`，未知 host 默认 audit 放行） |
| `atoms.json` | 刀 B 原子注册表 |
| `pm-shim.mjs` | pro/deep 的 PM 垫片 |
| `seccomp-shim.mjs` | deep 档第二个 `--import`：早期装 seccomp denylist（fail-open） |
| `flock-shim.mjs` + `flock-loader.mjs` + `flock-hooks.mjs` | Android 上把 `@deepseek-ai/node-addon-system/flock` 短接成 no-op（`registerHooks()`，**非** `register()`），解除会话写租约阻断；loader 是第一个 `--import`，容器/linux 透传官方 addon |
| `sandbox-exec.sh` | per-session 沙箱执行器（`/system/bin/sh`；deep/pro 的 bash/exec 命令改写经过它） |
| `operator-runtime.mjs` | 算子 IR 调度器（`loadRegistry` / `createRuntime` / `call` / `run(plan)`；预算/循环/调用树）。**43 测试** |
| `aios-kernel.mjs` | AIOS 最小内核（Scheduler + Context/Memory/Storage/Tool Managers + `sys.*`），复用 operator-runtime。**33 测试** |
| `feedback-bus.mjs` | 原子级反馈总线（5 粒 grain / 折扣信用分配 / UCB·ε 选择 / 采样 / 元反馈）。**84 测试** |
| `closed-loop.mjs` | 闭环调度器（plan→execute→verify→reflect→replan，反馈驱动）。**38 测试** |
| `ast-loader.mjs` | AST 逐语句插桩 load 钩子（`registerHooks()` 同步 load；`DSHAGO_AST=on` 才变换，fail-open）。**实验性、未接主路径** |
| `ast/instrument.mjs` + `ast/runtime.mjs` + `ast/fixture.mjs` | AST 源码变换（acorn/acorn-walk）与 `__opstmt` 运行时（`grain:"statement"` 反馈）。**27 测试** |
| `cognitive-scheduler.mjs` | 认知调度器（observe→attend→select→execute→verify→reflect→update；GoalStack/WorkingMemory/Attention/Budget）。**54 测试**。**实验性、未接主路径** |

## 1b. 算子 / AIOS / 反馈 / 闭环 / hooks 配置索引（v0.2.0 更新）

| 路径 | 说明 |
|---|---|
| `operators/registry.json` | 算子唯一 manifest：**32 域 / 106 条目（L0 73 / L1 33）**；10 字段/条目；`knownCycles` 1 条已知环 |
| `operators/handlers/index.mjs` | 汇总 L0 handler（能力算子 + tool-bash / memory / context-assemble / retrieval-web / verification-check） |
| `operators/handlers/managers.mjs` | L1 元算子（manager.context/memory/storage/tool） |
| `operators/handlers/{_opresult,verification-ai,thinking,reflection,retrieval-pipeline,memory-paging,context-pack,skills}.mjs` | **19 能力算子** handler（统一 OperatorResult + 反馈接入） |
| `operators/handlers/{memory,context-assemble,retrieval-web,verification-check,tool-bash}.mjs` | 各 L0 算子实现 |
| `operators/{meta.plan,orchestrator.loop,tool.bash}` | 3 个 shell 参考脚本（handler 的 shell 参考，非运行时加载） |
| `operators/operator-test.mjs` | registry 静态校验测试（`node control/operators/operator-test.mjs`） |
| `operators/capability-ops.test.mjs` | 能力算子自测（**102 PASS / 0 FAIL**） |
| `operator-runtime.test.mjs` | 调度器测试（43 passed）；`aios-kernel.test.mjs` 内核测试（33 passed） |
| `closed-loop.test.mjs` | 闭环调度器测试（38 passed）；`feedback-bus.test.mjs` 反馈总线测试（84 passed） |
| `ast-report.md` | AST 逐语句插桩 PoC 报告（变换方案 / 运行时钩子 / 采样 / 微基准 / 限制） |
| `cognitive-scheduler-report.md` | 认知调度器报告（状态机 / 目标栈 / 工作记忆 / 注意力 / 预算 / 策略 / 理论引用） |
| `operator-trace.jsonl` | 调用树审计（运行时重写；`MEMBRANE_*` 可改路径） |
| `hooks/thinking.json` | thinking 域（LLM 请求字段：`stream(options)` 的 request） |
| `hooks/system.json` | system 域（`SystemPrompt.assemble` 的 sections + systemUpdates） |
| `hooks/memory.json` | memory 域（`Session.append` / `SessionStore.prepare` 事件 data） |
| `hooks/tools.json` | tools 域（`executeToolBatch` 的 call/result 字段） |
| `hooks/retrieval.json` | retrieval 域（web/fetch/search/MCP 的 url/host） |
| `hooks-audit.jsonl` | 字段级 hook 运行时审计（调用树 JSONL） |

> 字段级 hook 的规则 schema / 两式规则 / 各域动作 / fail-open 语义见 `hooks-report.md`；
> 算子 IR schema / 调度语义 / 预算见 `operator-report.md`；AIOS 内核接口见 `aios-report.md`；
> 反馈总线（grain/信用/采样/元反馈）见 `feedback-atomic-report.md`；闭环调度器见
> `closed-loop-report.md`；能力算子（19 个，OperatorResult）见 `capability-ops-report.md`；
> AST 逐语句插桩（实验性）见 `ast-report.md`；
> 认知调度器（实验性）见 `cognitive-scheduler-report.md`。

## 2. 审计文件（全部 append-only）

| 路径 | 内容 |
|---|---|
| `control/audit.jsonl` | 刀 C arg-policy 事件（deny/redact/audit/subagent-prune） |
| `.dsh/membrane-audit.jsonl` | 模块级膜审计（运行时） |
| `.dsh/ptrace-audit.jsonl` | ptrace supervisor 路径/connect 判定 |
| `.dsh/session-sandbox-audit.jsonl` | per-session bash 沙箱执行审计（默认落 runtime 根 `.dsh/`） |

审计只追加、无删除/改写接口；`rm control/policy.json` 后下一轮热更新即全部放行（kill switch）。

## 3. 宽松默认（默认策略口径）

- **读**：`read/read_image/glob/grep/present` **全放行**（`readDenyPrefixes=[]`），
  仅显式危险（`/data/data`、`/proc/sys` 等）审计。
- **写**：默认放行，**仅拒极危险目标** `/system` `/vendor` `/product` `/apex`
  `/data/data`(其他应用) `/data/system`；`/data/local/tmp` `/sdcard` `/storage`
  `/tmp` workspace `control/` `.dsh` 一律放行。
- **网络**：默认放行所有 host（audit 记录）；仅显式黑名单（云元数据端点）拒绝。
- **子智能体**：默认放行全部工具，不按 tier 裁剪（只审计）。
- **危险命令**：仍拦 `mkfs/insmod/reboot/shutdown/dd if=/rm -rf /`（pro/deep，矩阵与 `policy.json` 双保险）。

收紧方式见 `coverage-report.md` §7。

## 4. 限制（如实记录）

- **cgroup 需 root**：无 root 时安静跳过（`cgroup skipped: root not granted`），不调 su/不弹窗。
- **FUSE 需 `CAP_SYS_ADMIN`**：`native/fuse-guard` 已编译/自检/打包，但 `mount(2)` type=fuse
  需要 root + `CAP_SYS_ADMIN`；本容器 CapEff=0 → `EPERM`，`[deep] fuse=skip(...)`。真机 root 才点亮 `fuse=on`。
- **per-session 沙箱仅 bash 类**：只 `bash/shell/terminal/exec` 工具命令走 `sandbox-exec.sh`
  （子进程 rlimit + 尝试 cgroup）；其它工具仍在 dsh 进程内（deny/redact 策略层兜底）。
- **agent 可读写 `control/`**：FUSE 策略与 backing FS 都放行 `control/` 前缀，agent 改策略/写文件不被挡。

## 5. 不自动进上下文

`control/` 是**配置与代码**，不是给 agent 的指令集：文件不会自动塞进模型上下文。
agent 只在需要核对/修改策略时按需 `read`/`write` 本目录；模型可见的 token 与推理档位
**都不受深控影响**（深控不增 token、不改模型）。
