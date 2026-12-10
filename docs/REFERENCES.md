# REFERENCES — 方案借鉴点与差异对照

> 本文件把 dsh-ago 深控（控制膜/算子运行时/AIOS 内核/沙箱）在设计上参考过的
> 论文、框架、系统与上游方案，逐条标注「我们借鉴了什么」与「我们与它的差异」。
> 目的是让后续维护者快速定位某一设计决定的出处与边界；非学术综述，也不声称严格对齐。

---

## 1. 认知架构与智能体

### 1.1 CoALA（Cognitive Architectures for Language Agents，2023）

| 项 | 内容 |
|---|---|
| 借鉴点 | 把智能体拆成 **记忆（working/episodic/semantic/procedural）+ 决策循环（planning/action）+ 动作空间** 的分层架构。`control/operators/registry.json` 的 **32 域 / 106 条目**（L0 73 + L1 33，`kind:perceive/observe/select/store/retrieve/transform/evaluate/act/meta`）即按 CoALA 的模块分解落地；`orchestrator.loop` / `meta.plan` 对应其决策循环的「计划 → 行动 → 观察」 |
| 我们差异 | CoALA 是**概念框架**（无实现约束），我们把它落成**可执行的 IR + 调度器**：每个域是 manifest 条目，L1 元算子返回 `{op|plan|patch}` 供 `createRuntime` 递归调度，并带预算/循环/调用树硬约束 |

### 1.2 Generative Agents（Stanford，2023）

| 项 | 内容 |
|---|---|
| 借鉴点 | **记忆流（memory stream）+ 反思（reflection）+ 计划（planning）** 三分。`control/aios-kernel.mjs` 的 `MemoryManager`（短期环缓冲 + 长期 JSONL 分页）对应记忆流；`reflection.*` 域（`reflection.trace/critique/adjust`）对应反思 |
| 我们差异 | 原论文用 embedding 检索 + 重要性/最近性/相关性打分做记忆检索；我们只做**分页 + 环缓冲**（无 embedding/索引/检索），`reflection` 目前是 `status:stub` 的 manifest 声明，未接真实逻辑 |

### 1.3 Reflexion（2023）

| 项 | 内容 |
|---|---|
| 借鉴点 | **失败后自我批评并重试**的循环。registry 里 `reflection.*`、`verification.*` 两域（`verification.check/crosscheck/verdict`）即为此预留；`control/operators/handlers/verification-check.mjs` 已接线的 `verification.check`（minLength/maxLength/contains/notContains/regex → ok + violations）是 Reflexion「验证器」的最小实现 |
| 我们差异 | Reflexion 的反思是**模型生成的自然语言记忆**；我们把它结构化成**算子断言 + 结构化 violations**，反思文本由模型在工具层完成，不由内核强推。v0.2.0 起 `control/closed-loop.mjs` 落地完整闭环状态机 `plan→execute→verify→(fail→reflect→replan | success→memory.write→learn)`，失败归因（`failureAttribution`）+ UCB/ε 选算子驱动 replan，是 Reflexion「失败→反思→重试」的结构化调度实现（见 `control/closed-loop-report.md`） |

### 1.4 Voyager（2023，Minecraft 技能库）

| 项 | 内容 |
|---|---|
| 借鉴点 | **技能库（skill library）+ 技能复用/组合**。registry 的 `skill.*` 域（`skill.register/invoke/compose/learn`）与 `procedural-memory.*`（`record/playback/abstract`）即 Voyager 的技能抽象 |
| 我们差异 | Voyager 是代码生成 + 执行反馈驱动的终身学习；我们的 `skill.*` 目前是 manifest 声明（stub），尚未接代码生成/检索/组合逻辑 |

---

## 2. 提示工程 / 模型编程

### 2.1 DSPy（Stanford）

| 项 | 内容 |
|---|---|
| 借鉴点 | **把「提示」从「手写字符串」提升为「可优化、可编程的模块」**。我们的 `control/hooks/*.json`（字段级 hook：`set/rewrite/redact/truncate/replace/order/deny/disable`）在**字段路径**层面提供等价于 DSPy 模块化的可编程改写能力——不改 vendor，只改 `DeepSeekAdapter.stream` / `SystemPrompt.assemble` 的字段 |
| 我们差异 | DSPy 用**编译器 + 自动优化器**（few-shot 检索、BootstrapFewShot 等）优化提示；我们**不做自动优化**，只提供确定性的字段级策略引擎（规则命中即改写，fail-open），优化仍靠人工写规则 |

### 2.2 字段级 Hook 与上游差异

字段路径语法（点分 / `[*]` 数组展开 / 数字下标）参考了 JSONPath/jq 的直觉，但刻意**只做数组遍历不做对象遍历**、**只做叶值/元素两式规则**，避免图灵完备的路径引擎带来的复杂性与失控面。规则命中一律 `invokeSandboxed`，与刀 C arg-policy / 沙箱改写同分派点协同（见 `control/hooks-report.md`）。

---

## 3. Agent 操作系统 / 多智能体编排

### 3.1 AIOS（LLM Agent Operating System，2024）

| 项 | 内容 |
|---|---|
| 借鉴点 | **把 LLM 智能体当「进程」管理**：Agent Scheduler、Context/Memory/Storage/Tool Managers、Access Manager、`sys.*` 系统调用。`control/aios-kernel.mjs` 是最小实现：Scheduler（FIFO/优先级/协作式抢占/取消 + 并发上限）+ 四个 Manager（L1 算子）+ `sys.op.call/sys.context.*/sys.memory.*/sys.storage.*/sys.tool.list`（全部经 operator-runtime 的预算/循环/调用树） |
| 我们差异 | AIOS 是完整 OS（含调度器、内存、存储、工具、访问控制与 LLM 内核调度）；我们只做**最小内核 + 合成算子**（114 条目 = 106 manifest + 8 synthetic，synthetic 条目运行时并入、不回写 registry），抢占是**协作式**（依赖任务查 `cancelToken`），token 预算用 `ceil(len/4)` 估算，无真实 tokenizer |

### 3.2 MetaGPT（2024，多智能体 SOP）

| 项 | 内容 |
|---|---|
| 借鉴点 | **把软件公司 SOP 编码成多智能体协作流水线**。我们的 `meta.plan` / `orchestrator.loop` 把「目标拆成步骤 → 顺序/条件执行」的编排思想固化进 L1 算子，`run(plan)` 支持 `when`/`if` 条件步骤 |
| 我们差异 | MetaGPT 是**多 agent 角色**（PM/架构师/工程师/QA）+ 产物文档流；我们是**单进程内的算子编排**（IR 调度），角色/产物流由 dsh 上游的 subagent 机制承担，不在内核层 |

### 3.3 AutoGen（Microsoft）

| 项 | 内容 |
|---|---|
| 借鉴点 | **多智能体会话 + 人类可介入**。对齐点是「把工具调用作为一等公民、让模型在对话中编排」；`action-tool.*`（`tool.bash/fs/http/dispatch`）与 `manager.tool`（`sys.op.call` 权限门禁）即工具一等公民的落地 |
| 我们差异 | AutoGen 强调对话式多 agent + 群聊；我们**不实现多 agent 会话内核**，把工具/算子作为单进程调度单元，agent 间的协作交给 dsh 的 Agent Teams（subagent 机制），深控只做执行面策略与算子调度 |

### 3.4 LangGraph（LangChain）

| 项 | 内容 |
|---|---|
| 借鉴点 | **把智能体流程建模为图 + 状态机**，节点=动作、边=转移、条件边=分支。我们的 `canCall` 图（106 条条目 + 103 条边）、`run(plan)` 的条件步骤、`orchestrator.loop` 的 `until` 条件，是同一思想的静态/受限表达 |
| 我们差异 | LangGraph 是**通用图执行框架**（循环、分支、检查点、人机回环）；我们**不做通用 DAG 拓扑排序**，`run(plan)` 只做顺序+条件，`canCall` 默认不强制（仅可选 `enforceCanCall`），循环检测靠「同 op + 同 input hash」而非图分析 |

---

## 4. 沙箱 / 系统隔离

### 4.1 gVisor（Sentry 用户态内核）

| 项 | 内容 |
|---|---|
| 借鉴点 | **用户态重实现 syscall 的隔离思路**——不依赖内核 patch 即可截获系统调用。我们的 seccomp denylist（`native/seccomp-shim`）+ ptrace supervisor（`native/ptrace-supervisor`）在「截获 syscall 并做决策」上与 gVisor 的 Sentry 同源 |
| 我们差异 | gVisor 是**完整用户态内核**（MB 级运行时、完整 syscall 语义）；本容器本身就是 gVisor 系（`seccomp(2)`=ENOSYS、FUSE `EPERM`），我们**不引入完整用户态内核**，只做 `SECCOMP_RET_TRACE` + ptrace 快路径的**路径/connect 级决策**（openat 23.4µs/次），够用且轻量 |

### 4.2 Landlock（Linux LSM）

| 项 | 内容 |
|---|---|
| 借鉴点 | **无特权文件路径自限**（进程自己声明可访问的文件集）。这是「文件级硬隔离」最省 CPU 的候选，我们的 `file-policy.json`（前缀 allow/deny）在策略语义上与之对齐 |
| 我们差异 | 本容器内核 **5.10 无 Landlock**（需 5.13+，6.7+ 才加 TCP connect）；Android on-device 也不可用。我们改用 **seccomp(静态 denylist) + ptrace(路径/connect) + rlimit + cgroup + 策略矩阵** 在无 root 下等价实现，`Landlock` 仅记录为「有内核时的候选」（`docs/DEEP-CONTROL.md` §8） |

### 4.3 seccomp / seccomp user-notify

| 项 | 内容 |
|---|---|
| 借鉴点 | **BPF 过滤 syscall**。`native/seccomp-shim`（N-API addon）装 `seccomp(2)` denylist（mount/ptrace/kexec 等 → `EACCES`），`control/seccomp-shim.mjs` 作为 deep 档第二个 `--import` 早期装载，fail-open |
| 我们差异 | `SECCOMP_RET_USER_NOTIF`（把决定交给 supervisor）在本内核 ENOSYS、`prctl` 不接受 `NEW_LISTENER`；我们走 **`SECCOMP_RET_TRACE` + ptrace 快路径**（只对 openat/openat2/connect/execve/execveat 停一次，`PTRACE_EVENT_SECCOMP`）等价实现路径决策，见 `control/ptrace-report.md` |

### 4.4 OpenAI Codex sandbox / Claude Code sandbox

| 项 | 内容 |
|---|---|
| 借鉴点 | **工具级 deny + 命令 allowlist + 文件/网络权限**。我们的 `policy-matrix.json`（16 工具 / 23 规则）+ `file-policy.json` / `net-policy.json` + 危险命令拦截（`mkfs/insmod/reboot/shutdown/dd if=/rm -rf /`）对齐这两个产品的策略面 |
| 我们差异 | Codex 是**服务端远程执行**（容器/gVisor 隔离），Claude Code 是 **macOS seatbelt / Linux bubblewrap-like + 弹窗**；我们在 **Android on-device** 本地执行，无 user-ns/bwrap/Landlock/fanotify，只能用 seccomp + ptrace + rlimit + cgroup（需 root）+ 矩阵组成等价物，且**零修改 vendor/app** |

### 4.5 Bubblewrap（bwrap）与 user namespace

| 项 | 内容 |
|---|---|
| 借鉴点 | **无特权 user-namespace 沙箱**（挂新命名空间 + 只读根 + 最小可写目录）。是最接近「完整隔离」的无 root 方案 |
| 我们差异 | 本机 `unshare` ENOSYS、`bwrap` 失败；**Android 默认禁用 App user-ns**，无 root 不可用。因此深控放弃 bwrap 路线，退化到「进程内 PM + 子进程 rlimit/cgroup + seccomp/ptrace」的组合 |

---

## 5. 沙箱方案取舍总表

| 方案 | 机制 | DSH 取舍（`docs/DEEP-CONTROL.md` §8） |
|---|---|---|
| Landlock | 无特权 LSM，进程自限文件路径 | 本容器 5.10 无 Landlock；有内核时是更省 CPU 的文件层候选 |
| seccomp user-notify | `SECCOMP_RET_USER_NOTIF` 交 supervisor | 本内核 ENOSYS；改走 RET_TRACE + ptrace 快路径 |
| gVisor | 用户态内核重实现 syscall | 完整隔离但 MB 级运行时，on-device App 太重 |
| Bubblewrap | 无特权 user-namespace | 本机 unshare ENOSYS；Android 默认禁 App user-ns |
| Codex sandbox | 服务端远程执行 | DSH 本地执行，对齐点只在「策略矩阵 + 工具 deny」 |
| Claude Code sandbox | seatbelt / bubblewrap-like + allowlist | Android 用 seccomp + ptrace + rlimit + cgroup + 矩阵组成等价物 |

---

## 6. 反馈与闭环（v0.2.0 新增）

### 6.1 FeedbackBus 信用分配（`control/feedback-bus.mjs`）

| 项 | 内容 |
|---|---|
| 借鉴点 | **过程奖励模型 / RL credit assignment 的「折扣回报」口径**（`credit(u) = signal(u) + 0.6·Σ credit(child)`，正负信号都沿调用树向上传播）+ **UCB1 / ε-greedy** 多臂老虎机选择。5 粒 grain（`token/statement/atom/decision/field`）的聚合层级 `token→statement→atom→operator→plan→session` 与 RL 的轨迹分层对齐 |
| 我们差异 | 没有真实 tokenizer/embedding，token/statement 粒仅保留 schema + 发射器；`score` 是启发式（clamp 到 [0,1]，`signal=2·score-1`），`discount=0.6`/`grainWeights=1` 是经验默认，`metaFeedback` 是 no-op 扩展点（未接在线学习）。采样是「落盘采样」而非「决策采样」，hook 侧 `retain:false` 只落盘不内存聚合 |

### 6.2 ClosedLoop 闭环调度（`control/closed-loop.mjs`）

| 项 | 内容 |
|---|---|
| 借鉴点 | Reflexion（失败→反思→重试）与 Self-Refine 的「计划→执行→验证→修正」循环。状态机 `plan→execute→verify→(fail→reflect→replan | success→memory.write→learn)` 是同一思想的结构化实现；`failureAttribution` + `reallocateBudget` 把失败信号转成下一次尝试的预算/算子选择 |
| 我们差异 | 终止条件硬化为 `done / budget_exhausted / max_iterations / loop_detected / cancelled`（尝试边界集中检查）；执行器可注入（默认接 `operator-runtime.call`），反思/重规划由注入的 `planner(plan, reflection)` 产出，不由内核生成自然语言；循环检测靠「同 op + 同 input hash」而非语义比对 |

---

## 7. AST 逐语句 + 认知调度（v0.2.2 新增，实验性）

### 7.1 AST 逐语句插桩（`control/ast/**` + `control/ast-loader.mjs`）

| 项 | 内容 |
|---|---|
| 借鉴点 | **acorn / ESTree** 的 AST 解析 + **源码到源码变换**（source-to-source）思路。用 `acorn.parse`（`sourceType:"module"`，`locations+ranges`）+ `acorn-walk.full` 全量发现函数体，在每条「可插桩」叶子语句前后插入 `__opstmt(before/after)`，函数体包 `try/catch` 捕获异常；只做语句级兄弟插入 + 单语句体包花括号，不重写表达式/作用域/控制流，保证语义等价 |
| 我们差异 | 不用 babel/esbuild 全量 codegen（只做 pos 升序 + order 升序的 offset 拼接，不重写表达式）；装载走 `node:module` 的 `registerHooks()` **同步 load 钩子**（非异步 `register()`，本机 Node 26.14 bootstrap 阶段即抛错）；仅 `DSHAGO_AST=on` 且命中白名单才变换，任何失败 fail-open 透传原文；开销目标是把「每条语句建 unit」降到 ~1/1000 采样（默认 ≈146 ns/语句） |

### 7.2 认知调度器（`control/cognitive-scheduler.mjs`）

| 项 | 内容 |
|---|---|
| 借鉴点 | **SOAR**（目标栈 goal/subgoal 压栈·完成·回退、算子优先级、僵局驱动的子目标分解）+ **ACT-R**（工作记忆容量 + 激活扩散淘汰、注意力 focus 集合、产生式选择）+ **CoALA**（模块化认知架构：记忆/动作/决策循环/反思）+ **AIOS**（调度器 + tokens/ms/calls/iterations 四维预算 + `sys.op.call`/`sys.loop.run`）+ **Reflexion**（失败归因驱动的 reflect→replan）+ **UCB1/多臂老虎机**（探索-利用平衡的算子选择，经 feedback-bus 信用统计） |
| 我们差异 | 状态机 `observe→attend→select→execute→verify→(fail→reflect→update | success→update)` 是把这些认知组件压缩进**单进程内的可注入调度器**；executor 缺省仅返回 `ok` echo（真实运行须注入 `kernel`/`executor`），LLM 策略缺省无实现（须注入 `llmSelect`）；循环检测是启发式（算子签名 = 目标文本+算子+输入哈希；子目标深度护栏），不能证明语义收敛；**未接主路径**，实验性 PoC |

---

## 8. 结论

- **认知架构层**：对齐 CoALA 的分层（记忆/决策/动作），落成可执行的算子 IR；Generative Agents / Reflexion / Voyager / MemGPT 的记忆与反思被抽象成 `memory.*` / `reflection.*` / `skill.*` 域，多数为 stub，逻辑后置。
- **编排层**：AIOS 的「Agent 即进程 + syscall」是最直接的设计源（`control/aios-kernel.mjs`）；MetaGPT/AutoGen/LangGraph 的多智能体/图编排思想被压缩进 `meta.plan` / `orchestrator.loop` / `run(plan)` 的最小表达。
- **反馈与闭环层**：FeedbackBus 的折扣信用分配 + UCB/ε 选择（`feedback-bus.mjs`）与 ClosedLoop 的 plan→verify→reflect→replan（`closed-loop.mjs`）把 PRM/RL credit 与 Reflexion 循环落成运行时组件，能力算子（19 个）统一返回 OperatorResult 并归一提交反馈。
- **认知调度层（v0.2.2，实验性）**：`cognitive-scheduler.mjs` 把 SOAR/ACT-R/CoALA 的目标栈·工作记忆·注意力·预算·多策略选择压缩成 `observe→…→update` 状态机；`ast-loader.mjs` + `ast/**` 用 acorn 逐语句插桩，把 statement 粒度的执行轨迹写进 FeedbackBus（`grain:"statement"`）。两者**未接主路径**，仅实验性交付。
- **沙箱层**：gVisor/Landlock/seccomp/bwrap/Codex/Claude 全部评估后，在 **Android 无 root、无 user-ns、无 Landlock、无 fanotify、无 KVM、SELinux Disabled、gVisor 系内核（seccomp ENOSYS / FUSE EPERM）** 的硬边界下，选择「seccomp 静态 denylist + ptrace 路径/connect + rlimit + cgroup + 策略矩阵」这一**唯一零 root 也能生效**的组合。
