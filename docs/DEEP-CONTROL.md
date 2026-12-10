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

- **FUSE**：未接；root 下路径级由 ptrace 覆盖，FUSE 需额外挂载/libfuse，暂不做；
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
