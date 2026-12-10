# DEEP-CONTROL — 深控落地总览（2026-12-10）

> 本轮把「推理模型」四档真正接到运行时：档位 → 控制膜/PM/cgroup/rlimit/seccomp/ptrace；
> 全部零修改官方后端（vendor 未动），无 root 也能安静降级。详细实测见 `control/` 下各报告。

## 1. 档位 → 控制栈

| 档位 | profile 规则 | 通用采样 | Node PM | cgroup | rlimit | seccomp | ptrace |
|---|---|---|---|---|---|---|---|
| 即时 Instant | audit（5 条） | off | off | off | off | off | off |
| 思考 Thinking（默认） | 9 条（1 deny/1 redact） | 1/200 | off | off | off | off | off |
| 专业 Pro | 13 条 | 1/200 | **on** | off | off | off | off |
| 深度研究 Deep Research | 18 条 | 1/200 | **on** | **仅 root=GRANTED** | **on（无需 root）** | **on（addon）** | **on（无需 root）** |

- 启动链：`server/start.js` 读 `<runtime>/control/profile.json` → 给 dsh 子进程设 `NODE_OPTIONS=--import hook.mjs`（seccomp shim 在**第一个** token）、`MEMBRANE_PROFILE`；pro 追加 `--permission` allowlist；deep 额外 rlimit/cgroup/seccomp/ptrace；
- 采样默认 **1/200**（boot +1.4–1.9s；1/50 曾 +9.5s 被否）；
- 所有深控失败 **fail-open + 日志**，不影响启动。

## 2. 无 root 行为（默认）

- App 启动 node 用 `ProcessBuilder`（app uid），**0 su、0 弹窗**（真机实测：node 进程 uid=10102、logcat 无 uid 10102 的 su 请求）；
- cgroup 需 root → 未 GRANTED 时**安静跳过**（`[deep] cgroup skipped: root not granted`），不调 su/不提示；
- **rlimit / seccomp / ptrace 不需要 root**，照常生效；
- root 三态 UNKNOWN/GRANTED/DENIED 仅在用户触发的 root 操作里推进，用户不提就永远不查。

## 3. 实测数字（容器/真机）

| 项 | 结果 |
|---|---|
| 四档 boot（3084） | 基线 3.01s；instant 3.13s、thinking 4.40s、pro 4.63s、deep 4.95s |
| Node PM（pro） | 越界读写/spawn/worker/dlopen → `ERR_ACCESS_DENIED` |
| cgroup（deep + root） | pids.max=512/内存/cpu 三控制器 attach；无 root 时成员 0 且无 su |
| rlimit（deep 无 root） | `ulimit -n 64`、EMFILE、`/proc/pid/limits` nofile 8192（默认 32768） |
| seccomp（deep） | `Seccomp: 2`、mount/ptrace/kexec → `EACCES`，python 子进程继承 |
| ptrace fastpath（deep，无需 root） | seccomp RET_TRACE 快路径：openat **23.4µs**/次（syscall 回退 51.8、基线 2.2）、node 启动 **33ms**（49/30）；deep boot **6.58s**（回退 10.32s、ptrace off 4.76s）；connect 可 enforce（`DSHAGO_PTRACE_CONNECT_MODE=enforce`） |
| per-session bash 沙箱（deep/pro） | 仅 bash/shell/terminal/exec 工具命令改写过 `control/sandbox-exec.sh`（rlimit nofile 8192/nproc 4096 + 尝试 cgroup `dsh-<session>`，cgroup 需 root）；其它工具仍在进程内执行 |
| 无 root 装内核 | 系统安装器（FileProvider + 未知来源引导），安装回来校验版本；UI 不主动提 root |
| 启动 su | 冷启动/二次启动 **0**（`[root] su#` 0 行；app uid 无 su 请求） |

## 4. per-session 档位

- `control/session-tiers.json`：按 sessionId 覆盖 tier（hook 热更新；`/__dshago/tier` 提供写接口）；
- 只切**策略层**（audit/deny/redact）；PM/cgroup/rlimit/seccomp/ptrace 是进程级，仍由全局档位决定（边界如实记录）；
- **per-session bash 沙箱**：deep-research/pro 会话的 bash/exec 工具命令在 `executeToolBatch` 前被改写成「先过 `control/sandbox-exec.sh`」（子进程级套 rlimit 8192/4096 + 尝试 cgroup `dsh-<session>`，cgroup 需 root 且 cgroupfs 可写才生效），instant/thinking 不改写；仅 bash/shell/terminal/exec 走子进程沙箱，其它工具仍在 dsh 进程内（deny/redact 策略层照旧兜底）。

## 5. 明确没做/不可用

- **FUSE**：已接 `native/fuse-guard`（raw `/dev/fuse`，无 libfuse）+ `scripts/deep-fuse.sh`；编译/交叉编译/纯策略自检/打包/start.js 集成全部完成，但 `mount(2)` type=fuse 需 root + `CAP_SYS_ADMIN`：**容器 CapEff=0 → `EPERM`，真机同样 `EPERM`（App 缺 `CAP_SYS_ADMIN`，与容器同）**，`[deep] fuse=skip(...)` 如实记录；只有 root + `CAP_SYS_ADMIN` 才点亮 `fuse=on`（详见 §7.3 / `control/fuse-report.md`）；
- **Android LD_PRELOAD**：bionic 会静默丢弃，真机不可用；用 seccomp（syscall 号）+ptrace（路径）兜底；
- **ptrace 快路径有回退**：默认 seccomp RET_TRACE（只对 openat/openat2/connect/execve/execveat 停一次），装不上/收不到 `PTRACE_EVENT_SECCOMP` 的老内核自动回退 PTRACE_SYSCALL（`DSHAGO_PTRACE_FASTPATH=0` 强制回退）；
- **connect 默认只审计**（不拦），避免挡 dsh 自身出网；需要拦截显式设 `DSHAGO_PTRACE_CONNECT_MODE=enforce`（按 host:port 白名单）。

## 6. 配置速查

```text
control/profile.json          {"tier":"thinking|instant|pro|deep-research"}
control/session-tiers.json    {"sessions":{"<sessionId>":"deep-research"}}
POST /__dshago/tier           {"sessionId":"...","tier":"deep-research"}
POST /__dshago/mode           {"tier":"deep-research"}   # 全局档位
DSHAGO_ROOT_STATE             由 App 启动 node 时注入（GRANTED/UNKNOWN/DENIED，只读缓存）
DSHAGO_PTRACE=off             关闭 ptrace supervisor
DSHAGO_SECCOMP=off            关闭 seccomp denylist
```


## 7. 真机深控验收（2026-12-10，云手机 Android 10 / arm64）

- 运行时部署最终 asset 后，`POST /__dshago/mode {"tier":"deep-research"}` → 重启 node，日志 plan：
  `tier=deep-research profile=deep-research generic=1/200 pm=on(读 31/写 8) root=UNKNOWN cgroup=skip(root 未授予) rlimit=on(sh 包装)(--nofile 8192 --nproc 4096) seccomp=on preload=skip(无产物) ptrace=on(ptrace-supervisor)`；
- `[deep] ptrace=on`（白名单 read 20/write 6/exec 8/connect audit；审计 `.dsh/ptrace-audit.jsonl` 2.9MB）；
- `[deep] rlimit=on`（`/bin/sh` 包装，`/proc/<pid>/limits` = nofile 8192 / nproc 4096）；
- `[seccomp] installed=1`（`Seccomp:2`、rules=21、ERRNO:EACCES）；
- `[deep] cgroup skipped: root not granted (DSHAGO_ROOT_STATE=UNKNOWN)`（默认无 root，不调 su）；
- `[deep] FUSE skipped: not integrated`（路径级由 ptrace 覆盖）；
- **启动/重启 app uid su 次数 = 0**（`logcat` 中 uid=10102 的 su 请求 0 条）；
- 审计：`.dsh/membrane-audit.jsonl` 14.9MB、`.dsh/ptrace-audit.jsonl` 2.9MB（采样 1/200）。

### 7.1 root 授权后同一台云手机的 deep 档（2026-12-10，v0.1.2）

前置：Magisk 已给 uid 10102 allow（root 三态 = GRANTED）；`POST /__dshago/mode {"tier":"deep-research"}` → 重启 node。

- 启动 plan（root 授权后 cgroup 不再是 skip）：
  `[start] 控制膜：tier=deep-research profile=deep-research generic=1/200 pm=on(读 31/写 8) root=GRANTED cgroup=on rlimit=on(sh 包装)(--nofile 8192 --nproc 4096) seccomp=on preload=skip(无产物) ptrace=on(ptrace-supervisor)`；
- **无 bash 修复**：本机 Android 只有 `/system/bin/sh`（mksh），既无 bash 也无 prlimit，原来 cgroup 只能「跳过」；
  现在 `attachDeepCgroupViaSu()` 用**一条 `su -c`** 跑 POSIX sh：建 pids/memory/cpu(cpuacct) 三个 v1 组 →
  写 `pids.max=512`、`memory.limit_in_bytes=1G`、`cpu.cfs_quota_us=50000`（period 100000，即 50%）→
  把 dsh pid 写进三个 `cgroup.procs`（此后 fork 的子进程继承）。日志：
  `[start] cgroup：本机没有 bash，已用 su -c 把 pid=<dsh pid> 放入 dsh-cgroup（pids 512 / memory 1G / cpu 50%）`；
- 内核真值：`su -c 'cat /proc/<dsh pid>/cgroup'` → memory / pids / cpu,cpuacct **三行都在 `/dsh-cgroup`**；
- 同时复核反代：`curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8080/` → `200`；
- fail-open：`su -c` 非 0 或未打印 `ok`（例如某控制器未挂）只 `console.warn` 一行，**不阻塞启动**；
  `node --check server/start.js` 通过（v0.1.2 提交前复核）；
- 默认（未授权 root=UNKNOWN/DENIED）不变：整段 `su -c` 分支**不会走到**（不调 su、不弹框），
  cgroup 安静跳过 `[deep] cgroup skipped: root not granted`，rlimit / seccomp / ptrace 照常生效（见 §7 上半）。

### 7.2 v0.1.3 新增：ptrace fastpath + per-session bash 沙箱（2026-12-10）

- **ptrace 快路径**：默认 seccomp RET_TRACE，真机 bionic 内核支持时启动/结束日志带 `[ptrace] fastpath=seccomp`
  （`start` 行 `fastpath=seccomp`；`done` 行 `… stops=… seccomp_events=… fastpath=seccomp syscall_info=yes`）；
  装不上 RET_TRACE 的仿真层自动回退 `[ptrace] fastpath=off (…) → PTRACE_SYSCALL`（`DSHAGO_PTRACE_FASTPATH=0` 强制回退）。
  本容器 deep 档 boot：ptrace off **4.76s**、fastpath **6.58s**（stops≈12.4k、seccomp_events≈12.3k）、
  syscall 回退 **10.32s**（stops≈303.6k）——行为一致，仅 syscall 回退慢 ~3.7s；微基准 openat 23.4µs vs 51.8µs、
  node 启动 33 vs 49ms（原始 `control/ptrace-report.md` §4 / `native/ptrace-supervisor/test-output/bench.txt`、`deep-boot/`）。
- **connect enforce**：`DSHAGO_PTRACE_CONNECT_MODE=enforce` 把 connect 从「只审计」改为按 host:port 白名单拦截
  （本地端口白名单 6 条），避免误伤 dsh 自身出网；默认仍 audit。
- **per-session bash 沙箱**：deep-research/pro 会话的 bash/shell/terminal/exec 工具命令在 `executeToolBatch` 前被
  `control/hook.mjs` 改写成「先过 `control/sandbox-exec.sh`」（子进程套 rlimit nofile 8192 / nproc 4096，并尝试 cgroup
  `dsh-<session>`，cgroup 需 root 且 cgroupfs 可写才生效）；instant/thinking 不改写；**仅 bash/exec 类工具**走子进程沙箱，
  其它工具仍在 dsh 进程内（deny/redact 策略层照旧兜底）。详细见 `control/session-sandbox-report.md`。

### 7.3 v0.1.4 新增：覆盖矩阵 + FUSE + 宽松默认（2026-12-10）

- **覆盖矩阵（刀 C D0 arg-policy）**：`control/policy-matrix.json` 覆盖 **16 工具 / 23 规则**，
  由 `control/hook.mjs` 在 `executeToolBatch` 内做参数级细策略（deny/redact/audit + 子智能体裁剪）。
  16 工具：`read/read_image/write/edit/apply_patch/glob/grep/present/web_fetch/web_search/mcp_call/
  bash/terminal_send/subagent/subagent_fork/workflow`；23 规则表见 `control/coverage-report.md` §2。
  执行沙箱 execTools 5 个（`bash/shell/exec/terminal/terminal_send`），subagentTools 4 档默认 `null`（不裁剪）。
- **per-session 沙箱 18ms**：`control/sandbox-exec.sh` 经 task-38 优化后，容器实测 20×true
  **~18ms/次**（无 cgroup；cgroup 可用且缓存后亦 18ms/次，首次 su 建组仅一次 42ms），
  相对优化固定 fork 数从 ~21 降到 ~6（`control/session-sandbox-report.md` §5.2）。
- **FUSE（刀 D3）**：`native/fuse-guard` raw `/dev/fuse`（无 libfuse）+ `scripts/deep-fuse.sh`。
  容器 mount `EPERM`（CapEff=0、无 `CAP_SYS_ADMIN`，`sudo root` 亦同）；纯策略自检 **7/7 全绿**
  （`{"selftest":true,"checks":7,"failed":0}`）；Android 产物 `fuse-guard` **33712 B**（bionic PIE）。
  `[deep] fuse=on`（有 root + CAP_SYS_ADMIN）/ `fuse=skip(...)`（默认无 root）。详见 `control/fuse-report.md`。
- **宽松默认**：读全放行（`readDenyPrefixes=[]`）、写仅拒 `/system /vendor /product /apex
  /data/data /data/system`（`/data/local/tmp /sdcard /storage /tmp workspace control/ .dsh` 全放行）、
  网络未知 host 默认 audit 放行、子智能体默认不裁剪；危险命令仍拦 `mkfs/insmod/reboot/shutdown/dd if=/rm -rf /`。
  收紧开关见 `control/coverage-report.md` §7。
- **ptrace 白名单**：`[deep] ptrace 白名单：read=20 write=6 exec=8 connect=audit(白名单 6 条含本地端口 6 条)`
   （目录级粗白名单 + `/dev/null` 等 builtin + `/apex` 软链补丁；connect 默认 audit、`enforce` 才拦）。

### 7.4 v0.1.4 四档验收（2026-12-10，设备 App 级启动）

同一台 Magisk-GRANTED 云手机（见 §7.1），`POST /__dshago/mode {"tier":"<id>"}` → 重启 node，
四档 `[start] 控制膜` plan 行与 **App 级启动耗时**（含 App 启动；instant 10.4 / thinking 13.3 /
pro 13.3 / deep-research 11.8 ms）：

| 档位 | `[start] 控制膜：` plan 行 | App 级启动 |
|---|---|---|
| instant | `tier=instant profile=instant generic=off pm=off root=GRANTED cgroup=off rlimit=off seccomp=off preload=off ptrace=off fuse=off` | 10.4 ms |
| thinking（默认） | `tier=thinking profile=thinking generic=1/200 pm=off root=GRANTED cgroup=off rlimit=off seccomp=off preload=off ptrace=off fuse=off` | 13.3 ms |
| pro | `tier=pro profile=pro generic=1/200 pm=on(读 31/写 8) root=GRANTED cgroup=off rlimit=off seccomp=off preload=off ptrace=off fuse=off` | 13.3 ms |
| deep-research | `tier=deep-research profile=deep-research generic=1/200 pm=on(读 31/写 8) root=GRANTED cgroup=on rlimit=on(sh 包装)(--nofile 8192 --nproc 4096) seccomp=on preload=skip(无产物) ptrace=on(ptrace-supervisor) fuse=skip(...)` | 11.8 ms |

- **deep 档四件套全 on**：`cgroup=on`（root=GRANTED，`su -c` 建组）、`rlimit=on(sh 包装)`、
  `seccomp=on`（rules=21 / ERRNO:EACCES）、`ptrace=on`（**fastpath=seccomp**，RET_TRACE 快路径，见 §7.2）；
  `fuse=skip`（真机缺 `CAP_SYS_ADMIN`，`mount(2)` EPERM，如实记录，见 §5）。
- **thinking 档启动 0 su**：app uid 10102 无 su 请求、无弹窗（进程级收紧只在 deep 档走到 su 分支，
  且仅 root=GRANTED 时；instant/thinking/pro 的 `cgroup=off` 根本不进 su 分支）。
- App 级启动耗时与 boot 中位（§3 的 3.1–5.0s）是**两个不同口径**：本表是 App 级启动 ms，
  §3/APP-CONTROL.md 是 node 子进程 boot 中位。

## 8. 方案引用与开销口径

**同类沙箱方案对比**（Android on-device 硬边界下为何选 seccomp+ptrace+rlimit+cgroup+矩阵）：

| 方案 | 机制 | DSH 取舍 |
|---|---|---|
| **Landlock** | 无特权 LSM，进程自限文件路径（5.13+；6.7+ 才加 TCP connect） | 本容器 5.10 无 Landlock；需原生 addon + 内核 5.13+，且不覆盖网络/进程。有内核时是更省 CPU 的文件层候选 |
| **seccomp user-notify** | `SECCOMP_RET_USER_NOTIF` 交 supervisor 决定 | 本内核 `seccomp(2)`=ENOSYS、`prctl` 不接受 `NEW_LISTENER`；DSH 走 RET_TRACE + ptrace 快路径（openat 23.4µs/次）等价实现路径决策 |
| **gVisor** | 用户态内核（Sentry）重实现 syscall | 本容器就是 gVisor 系（`seccomp(2)` ENOSYS、FUSE `EPERM`）；完整隔离但 MB 级运行时，on-device App 太重 |
| **Bubblewrap (bwrap)** | 无特权 user-namespace 沙箱 | 本机 `unshare` ENOSYS、`bwrap` 失败；Android 默认禁用 App user-ns，无 root 不可用 |
| **OpenAI Codex sandbox** | 服务端远程执行，容器/gVisor 隔离 | DSH 本地执行，不能依赖远端；对齐点是「策略矩阵 + 工具级 deny」而非隔离层 |
| **Claude Code sandbox** | macOS seatbelt / Linux bubblewrap-like，命令 allowlist + 文件权限弹窗 | DSH 在 Android 用 seccomp + ptrace(路径/connect) + rlimit + cgroup(需 root) + 矩阵组成等价物 |

结论：Android 无 Landlock（5.10）/无 user-ns/无 fanotify/无 KVM/SELinux Disabled 的硬边界下，
DSH 的「seccomp 静态 denylist + ptrace 路径/connect + rlimit + cgroup + 策略矩阵」是**唯一零 root 也能生效**的组合
（`control/coverage-report.md` §6）。

**深控开销口径**：深控是**运行时策略层**（改工具调用参数/审计/子进程沙箱），
**不增加模型 token、不改变模型/推理档位**——模型可见的 tool/call 事件 arguments 不变，
仅执行结果在 deny/redact 命中时被替换；四档只影响「策略 + 进程级隔离」，与模型选择正交。

## 9. token 平价结构论证与基准报告

### 9.1 token 平价：深控不碰模型/prompt/effort

四档（instant/thinking/pro/deep-research）只切换「控制栈」（规则集粗细 + 进程级
PM/cgroup/rlimit/seccomp/ptrace），**不修改模型选择、不注入 prompt 文本、不强制 effort**。
`server/start.js` 的 `MODE_TIERS`（`instant→low / thinking→high / pro→max / deep-research→max`）
只是 `recommendedEffort` **推荐值**，由 `plugin/dshago-reasoning-modes` 在官方设置页展示/应用，
属于「推理档位选择器」特性，不是控制膜的动作（见 `control/README.md` §5）。

hook 只包**执行面**，不改模型请求（代码路径证据）：

- `control/hook.mjs` 的 `WRAP_TABLE`（L137–L170）里，真正能**改值**的只有带
  `denyReturn`/`redactArgIndexes` 的条目（L130–L134）：`executeToolBatch`（deny+redact）
  与 `Session.append`（redact）。其余（`ReactLoopAgent.prepareRequest/buildRequest`、
  `DeepSeekAdapter.stream/prepareCall`、`LlmAdapter.resolveModel`、`SubagentRuntime.prompt` 等）
  **只审计、不改值**：命中 deny/redact 规则时回落为「放行 + unsupported 审计」，不重写模型请求体。
- 刀 C 参数级策略与 per-session 沙箱改写**只在 `executeToolBatch` 生效**
  （`hook.mjs` L986、L1017–L1018、L1240），不触碰 `prepareRequest`/`stream` 等模型请求路径。
- 审计走 append-only JSONL（`control/audit.jsonl`、`.dsh/*-audit.jsonl`）落盘，**不塞进模型上下文**。

结论：**token 不变**——深控不增 token；极端 deny/redact 场景只会移除/精简 tool call（token 只减不增）。

### 9.2 基准报告（BLOCKED：设备未登录模型）

四档 token/耗时/能力对照的**实测基准未测得**：`127.0.0.1:8080` 官方 Web GUI 处于
「未登录 / 暂无可用模型」状态（首屏弹「登录 DeepSeek 账号，或添加 API Key」），无真实模型往返
就无法产生四档 token/耗时、effort 表。现场证据、计划方法与**重跑前置条件**见
`control/benchmark-report.md`（§4：① 登录官方账号/配 API Key ② 确认 `GET /__dshago/mode` 档位
③ 重派任务，报告可覆盖）。重跑前 token 平价仅有上文 §9.1 的静态结论，无实测数据。

> **v0.1.6 已补测**：设备登录后（账号 `190******43`、模型 `DeepSeek-V4.1-Flash`）四档与
> effort 三档**全部真正完成**，基准表见 §10.2（§9.2 的 BLOCKED 就此解除）。

## 10. v0.1.6：底层修复 + 字段级 hook + operator runtime + AIOS 最小内核（2026-12-10）

### 10.1 三项底层修复（真机验证）

1. **flock 短接**：Android（bionic node，`platform==='android'`）上官方
   `@deepseek-ai/node-addon-system/flock` 抛 `ERR_FLOCK_UNSUPPORTED_PLATFORM`，
   导致**每一次会话落盘前失败**。新增三件套 `control/flock-shim.mjs`（`tryLockExclusive` no-op，
   单进程与官方 browser-worker 桩一致）+ `flock-hooks.mjs`（`registerHooks()` 短接，**非**
   `register()`——后者另起异步链会把 `pm-shim.mjs` 的 existsSync 降级挤出链外，pro 档 fatal）
   + `flock-loader.mjs`（start.js 作为**第一个** `--import` 注入，日志 `[flock] shim=on`）。
   零 vendor/app 改动。详见 `control/flock-fix-report.md`。
2. **bash 工具 EACCES**：真机无 bash（仅 `/system/bin/sh` mksh），`dsh-tool-bash` 固定
   `spawn bash -c` 沿 PATH 找 bash → 全落空 EACCES。修复 = `<runtime>/bin/bash` shim
   （`#!/system/bin/sh` + `exec /system/bin/sh "$@"`）+ PATH 前置（`server/start.js` 自愈式生成，
   仅 Android）。四档+三档 effort 共 7 次 P1 全部真实执行、写读 `ok`。详见 `control/bash-fix-report.md`。
3. **PM 白名单缺口**：`buildPmAllowlist()` 写白名单补齐 `nodeDir`（`<runtime>/bin`）、
   `<runtime>/tmp`、`/data/local/tmp` 等；读白名单新增 `ancestorChain(RUNTIME_ROOT/nodePrefix)`
   （工作区祖先链到 `/`）——pro/deep 建会话不再报 `ensure project directory` / `cannot resolve .git`。
   白名单档位 `读 31/写 8` → `读 40/写 11`。

### 10.2 四档 / Effort 真实基准（设备登录后首次测通，effort=High 恒定隔离膜效应）

任务：`用 bash 创建 /tmp/bench.txt 写入 ok 并读回，报告内容`（`/tmp` 为 root:0700 → 模型改落
`$TMPDIR`/`su` 完成写读，正文字节级核对）。**0 EACCES、0 UNSUPPORTED_CONTENT、0 pm/flock 错误**。

| 档位 | wall | 步数 | token(总) | tok/s | 结果 |
|---|---|---|---|---|---|
| instant | 15.3s | 5 | 56.2K（1.16K in / 1.53K out） | 230 | **完成** |
| thinking | 17.8s | 6 | 69.7K（1.63K in / 1.53K out） | 259 | **完成** |
| pro | 20.3s | 5 | 57.7K（1.44K in / 1.50K out） | 245 | **完成**（PM on 无 fs/child 拦截） |
| deep-research | 17.8s | 6 | 70.2K（1.73K in / 1.50K out） | 248 | **完成**（ptrace/seccomp/cgroup 无阻塞） |

| effort（thinking 档） | wall | 步数 | token(总) | tok/s | 结果 |
|---|---|---|---|---|---|
| Low | 20.4s | 7 | 83.3K（1.87K in / 1.66K out） | 251 | **完成** |
| High | 17.8s | 5 | 57.3K（1.31K in / 1.51K out） | 247 | **完成** |
| Max | 25.5s | 7 | 85.6K（1.99K in / 2.30K out） | 233 | **完成**（经 `su` 写 `/tmp` + `$TMPDIR` 对照） |

- **token 平价坐实**：膜不注入 token；trivial 各档 ~10.3K，P1 差异来自模型对 `/tmp` 权限的
  重试/诊断步数，非膜本身（`control/benchmark-report.md` §6）。
- **速度损耗可忽略**：deep 档（cgroup/rlimit/seccomp/ptrace）与 thinking/pro 无实质差异
  （17.8s vs 15~20s），ptrace 主管未见额外阻塞。

### 10.3 字段级 hook（刀 D，`control/hooks/*.json`）

`control/hook.mjs` 新增刀 D 引擎：字段路径（点分 / `[*]` / 数字下标）、叶值动作
（`set/rewrite/redact/truncate/replace/order`）+ 元素动作（`deny/disable/enable/allow`），
五个域 `thinking/system/memory/tools/retrieval` 均以 `invokeSandboxed` 与既有刀 C arg-policy、
沙箱改写在同一分派点协同（互不遮蔽）。随包例规全部 `"enabled": false`（默认 open、零改动）；
fail-open 原则（缺文件/坏 JSON/深度预算耗尽 → 纯 pass-through + 审计）。15 项验收 PASS，
冒烟实例 `fine-hooks: off (no active rules; pure pass-through)`。详见 `control/hooks-report.md`。

### 10.4 operator runtime（`control/operator-runtime.mjs`）

算子 IR 调度器：`loadRegistry` / `createRuntime` / `call` / `run(plan)` / `stats`。
L1 返回 `{op|plan|patch}` 递归、`{result}` 终态；预算（maxDepth/maxCalls/tokens）、
循环检测（同 op + 同 input hash → `LOOP_DETECTED`，命中 `knownCycles` 记 `cycle.known`）、
调用树 JSONL（`control/operator-trace.jsonl`）。registry 29 域 / 89 条目（L0 59 / L1 30），
接线 3 handler（`tool.bash` / `orchestrator.loop` / `meta.plan`）。测试
`node control/operator-runtime.test.mjs` → **43 passed, 0 failed**。详见 `control/operator-report.md`。

### 10.5 AIOS 最小内核（`control/aios-kernel.mjs` + `control/operators/handlers/*`）

在 operator-runtime 之上实现 AIOS 论文最小内核：Scheduler（FIFO/优先级/协作式抢占/取消 +
并发上限）+ Context/Memory/Storage/Tool Managers（L1）+ `sys.*` 系统调用（全部经 rt.call 的
预算/循环/调用树）。新增 synthetic 算子后 registry **97 条目（L0 63 / L1 34 / 31 域）**。
测试 `node control/aios-kernel.test.mjs` → **33 passed, 0 failed**（retrieval.web 用 `data:`
URL 离线确定，不触网）。详见 `control/aios-report.md`。

### 10.6 打包与交付

`scripts/pack-runtime.sh` 必需清单与复制清单补齐 `control/hooks/*.json`、
`control/operators/**`（registry.json + handlers/）、`control/operator-runtime.mjs`、
`control/aios-kernel.mjs`、`control/flock-{shim,loader,hooks}.mjs`、`control/README.md`；
`--check` 与源目录一致性 **0 缺失 / 0 多余**。运行时 zstd -9 产物 `app/src/main/assets/runtime.tar.zst`。
新增 `docs/REFERENCES.md`（借鉴点/差异对照），`control/README.md` 补算子/AIOS/hooks 配置索引。

## 11. v0.2.0：FeedbackBus 原子化 + 闭环调度 + 19 能力算子 + 桌面 Linux 包（2026-12-10）

### 11.1 FeedbackBus 原子化（grain/atomic，`control/feedback-bus.mjs`）

在 task-56 原子级反馈总线之上，把反馈粒度再细分到 **grain / path / parentId** 三层：

- **5 粒 grain**：`token | statement | atom | decision | field`（各 grain 独立采样：decision/field 1/100、
  atom 1/10、statement 1/1000、token off）；聚合层级 `token → statement → atom → operator → plan → session`
  （折扣 0.6 + grain 权重加权）；path 前缀滚动聚合（`messages[2].content → messages[2] → messages`）。
- **发射器**：`submitAtom / submitDecision / submitField / submitStatement`；`hook.mjs` 接入
  `emitDecision / emitField / emitAtom`（decision/field 携带 domain/action/path/score/cost，默认 open、fail-open）。
- **元反馈**：`metaFeedback(weights, thresholds, sampleRates, grainWeights)`（默认 no-op）；
  环形缓冲 + 批量落盘 `control/feedback.jsonl`（`flushBatch` 触发 + `flush()` 手动/退出）。
- **信用分配**：`credit(u) = signal(u) + 0.6 · Σ credit(child)`（正负信号都向上传播）；UCB1/ε-greedy
  `choose()`、`failureAttribution()` 失败归因、`reallocateBudget` 预算再分配。
- 测试：`node control/feedback-bus.test.mjs` → **84 passed / 0 failed**。详见 `control/feedback-atomic-report.md`。

### 11.2 19 能力算子（capability operators，`control/operators/handlers/*`）

- **19 个能力算子**（17 新增 registry 条目 + `verification.check`/`context.prune` 两处既有条目接线），
  统一返回 **OperatorResult** `{status,score,confidence,cost{tokens,ms},artifacts,error}`；
  `emitFeedback(bus, opId, result, ctx)` 直接把结果归一为 FeedbackUnit 提交（bus 未注入则跳过）。
- 覆盖 `verification.*`（check/llm_judge/self_consistency）、`thinking.*`、`reflection.*`、
  `retrieval-pipeline.*`、`memory-paging.*`、`context-pack.*`、`skills.*` 等域；
  离线依赖（model/judge/scorer/verifier/fetch）默认走 STUB 确定性桩。
- registry 最终规模：**106 条目（L0 73 / L1 33 / 32 域）**。
- 测试：`node control/operators/capability-ops.test.mjs` → **PASS 102 / FAIL 0**。详见 `control/capability-ops-report.md`。

### 11.3 ClosedLoop 闭环调度器（`control/closed-loop.mjs`）

- 状态机 `plan → execute → verify → (fail → reflect → replan | success → memory.write → learn)`；
  终止：`done` / `budget_exhausted` / `max_iterations` / `loop_detected` / `cancelled`。
- 反馈接入：submit 结果、`aggregate('opId')`、`choose`（UCB/ε）选算子、`reallocateBudget`、
  `failureAttribution` 驱动 replan；调用树 `iteration → plan/step/verify/reflect/replan/memory/learn`。
- 测试：`node control/closed-loop.test.mjs` → **38 passed / 0 failed**。详见 `control/closed-loop-report.md`。

### 11.4 AIOS 集成（`control/aios-kernel.mjs`）

- `createAiosKernel({ feedbackBus, closedLoop })` 为正式入口（`createKernel` 保留向后兼容别名）；
  未注入时自动建仅内存 `feedbackBus + closedLoop`（`jsonlPath:null`，不落盘）。
- `sys.op.call` → OperatorResult（附 `opResult` 字段）+ 提交反馈（拒绝路径 `deny()` 显式提交）；
  `sys.loop.run(goal, plan)` → ClosedLoop（executor 接 kernel runtime，复用同一 feedbackBus）。
- kernel registry：**114 = 106 manifest + 8 AIOS 合成算子**（`memory.append/read`、`context.assemble`、
  `retrieval.web`、`manager.{context,memory,storage,tool}`）。
- 测试：`node control/aios-kernel.test.mjs` → **33 passed / 0 failed**。详见 `control/aios-report.md` / `control/v02-report.md`。

### 11.5 同源 operator 路由（`server/start.js`）

- `GET /__dshago/operator/list` → `{ok,count,l0,l1,domains,operators:[...]}`（count=114）；
  `POST /__dshago/operator {opId,input,budget}` → 内部 `runtime.call`。
- 错误码映射：`OK`→200、`OPERATOR_NOT_FOUND`→400、`BUDGET_EXCEEDED`→429、`CALL_NOT_ALLOWED`→403、
  `NOT_IMPLEMENTED`→501、坏 body→400、未授权→401（配了 `DSHAGO_OPERATOR_TOKEN` 时）。
- 内核懒加载，加载失败只 500 该路由、不阻塞启动。容器 HTTP 实测 **9/9 通过**（list / call / 未知算子 /
  超预算 / 坏 body，见 `control/v02-report.md` §3）。

### 11.6 测试数与打包

| 测试 | 结果 |
|---|---|
| `node --check`（control 5 个核心 .mjs） | 通过 |
| operator-runtime.test.mjs | 43 passed, 0 failed |
| aios-kernel.test.mjs | 33 passed, 0 failed |
| closed-loop.test.mjs | 38 passed, 0 failed |
| feedback-bus.test.mjs | 84 passed, 0 failed |
| capability-ops.test.mjs | PASS 102 / FAIL 0 |

`scripts/pack-runtime.sh` 必需清单补齐 `feedback-bus.mjs` / `closed-loop.mjs` 与 8 个能力算子 handler，
`--check` 退出码 0（tar 内 vs staging 条目 **0 缺失 / 0 多余**）。

### 11.7 桌面三平台包（`scripts/pack-desktop.sh`）

- 新增桌面三平台（linux/darwin/win）发行脚本，用 nodejs.org 官方 glibc/mac/win node（非 bionic node），
  桌面端深控（seccomp/cgroup/ptrace/FUSE）按 platform guard 静默降级。
- **如实记录**：5 个目标 tar.gz 均已交叉打包（`dist/desktop/0.2.3-alpha.4/`），
  **仅 `linux-arm64` 本机运行时验证**（同构、原生闭包完整）：
  `dsh-ago-linux-arm64.tar.gz` = **344,275,387 B（≈329 MB）**，sha256
  `8de180a988388473ea0fafaf30c8c77e4da9352a153d9c44feff2f7a537bb720`；
  其余 4 个（linux-x64 / darwin-x64 / darwin-arm64 / win-x64）为**交叉产出、未在对应平台本机验证**
  （原生可选依赖仍是本机 linux-arm64 构建）。详见 `control/desktop-report.md`。

## 12. v0.2.2：AST 逐语句插桩 + 认知调度器（2026-12-10，实验性、未接主路径）

> **状态**：本节两个组件（`control/ast/**` + `control/ast-loader.mjs`、`control/cognitive-scheduler.mjs`）
> 都是**实验性 PoC**，已打进 runtime（`scripts/pack-runtime.sh` 清单 + 打包后 import 校验），
> 但**未接入主路径**：`server/start.js` 默认不加载 `ast-loader`、不实例化 `CognitiveScheduler`。
> 只在显式 `DSHAGO_AST=on` + `NODE_OPTIONS=--import ast-loader.mjs` 或应用层显式 `createCognitiveScheduler()`
> 时才生效。测试通过、语义等价性已验证，但**未装真机**，反馈写入与真实业务流的联动留待后续接线。

### 12.1 AST 逐语句插桩（`control/ast/**` + `control/ast-loader.mjs`）

- **机制**：`control/ast/instrument.mjs` 用 **acorn 8.19 + acorn-walk**（vendor 已含）解析 ESM，
  在每条「可插桩」叶子语句前后插入 `__opstmt(before/after)`，函数体包 `try/catch` 捕获异常 →
  `__opstmt(error)`；只做语句级兄弟插入 + 单语句体包花括号，不改表达式/作用域/控制流。
- **装载**：`control/ast-loader.mjs` 用 `node:module` 的 `registerHooks()` **load 钩子**
  （非 `register()`：本机 Node 26.14 的异步 loader 在 bootstrap 阶段即抛错，见 `control/ast-report.md` §5），
  仅 `DSHAGO_AST=on` 且命中白名单才变换，任何失败透传原文（fail-open）。
- **运行时**：`control/ast/runtime.mjs` 的 `__opstmt` 写 `FeedbackBus` `grain:"statement"`，
  `path=file:line:col`、`parentId=atom/op`，采样 **1/1000 可配**（`DSHAGO_AST_RATE`）。
- **开销**：默认采样下单条语句钩子 ≈ **146 ns**；端到端 `add()` 0.7 ns → 138 ns/次（语义不变）。
- **测试**：`node control/ast-instrument.test.mjs` → **27 passed / 0 failed**（纯变换 / 端到端语义不变 /
  fail-open / 采样四组）。详见 `control/ast-report.md`。

### 12.2 认知调度器（`control/cognitive-scheduler.mjs`）

- **状态机**：`observe→attend→select→execute→verify→(fail→reflect→update | success→update)`，update 回 observe。
- **认知组件**：`GoalStack`（压栈/完成/回退，SOAR goal stack）、`WorkingMemory`（容量 + 激活扩散淘汰，
  ACT-R）、`Attention`（`salience×relevance` focus 集合）、`Budget`（tokens/ms/calls/iterations 四维）。
- **策略**：UCB（`bus.choose`）/ 规则（`ruleSelect` + `avoid`）/ LLM 注入（`llmSelect`）+ 可注入函数。
- **反馈接入**：`bus.submit` 算子/verify/reflect 结果（iteration 父节点形成信用树）、`bus.choose` 选算子、
  `bus.reallocateBudget` 预算再分配、`bus.failureAttribution` 驱动 reflect；replan 可委托 `closedLoop.run`。
- **只读依赖**：`control/feedback-bus.mjs`、`control/closed-loop.mjs`（`normalizeOpNode`）；可选注入
  `aios-kernel.mjs`（`sys.op.call` / `sys.loop.run`）作 executor。
- **测试**：`node control/cognitive-scheduler.test.mjs` → **54 passed / 0 failed**（目标栈/工作记忆/注意力/
  预算/策略/失败→reflect→replan→成功/循环检测/反馈联动/取消）。详见 `control/cognitive-scheduler-report.md`。

### 12.3 理论引用

| 来源 | 映射 |
|---|---|
| **SOAR** | 目标栈（goal/subgoal 压栈·完成·回退）、算子优先级、僵局（失败）驱动的子目标分解与回退 |
| **ACT-R** | 工作记忆容量与激活扩散淘汰、注意力 focus 集合、产生式选择（规则策略） |
| **CoALA** | 模块化认知架构：记忆/动作空间/决策循环/反思 |
| **AIOS** | 智能体 OS 的调度器 + 资源预算 + `sys.op.call` / `sys.loop.run` |
| **Reflexion** | 失败归因驱动的自反记忆与重规划（reflect→replan） |
| **UCB1 / 多臂老虎机** | 探索-利用平衡的算子选择（经 feedback-bus 信用统计） |
| **acorn / ESTree** | AST 解析与源码变换（逐语句插桩的语法基础，非 babel/esbuild 全量 codegen） |

### 12.4 打包与交付

- `scripts/pack-runtime.sh` 必需清单加入 `ast-loader.mjs` / `cognitive-scheduler.mjs` / `ast/**`；
  runtime 根 `node_modules/` 补 `acorn`/`acorn-walk`（vendor 已含，复制一份供 `control/ast/instrument.mjs`
  向上解析）；`--check` 退出码 0（0 缺失），打包后 import 校验 4 个关键模块（ast-loader / cognitive-scheduler /
  ast/runtime / ast/instrument）全部可 import。
- 测试口径：`ci.yml` 跑 5 个核心测试（operator/aios/closed-loop/feedback/capability）+ `node --check`
  （`find control -name '*.mjs'` 覆盖 ast/cognitive 语法）；ast(27)/cognitive(54) 两组测试依赖
  acorn/acorn-walk（在 gitignore 的 `node_modules`/vendor 里），**本地跑全绿**、不进 CI 用例。
