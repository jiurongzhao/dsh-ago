# CONTROL-DEEP-GAPS — 无 root 的 rlimit-only + seccomp denylist 集成（实测报告）

> 产物：`scripts/deep-cgroup.sh`（+`--rlimit-only`）、`control/seccomp-shim.mjs`（新）、`server/start.js`、
> `scripts/pack-runtime.sh`、`scripts/release-runtime.sh`、本文件。
> 日期：2026-12-10。基线 HEAD `f844afc`（未 commit）。环境：Android aarch64 **容器**（uid 1000 cortex，无 caps），
> 实例 proxy **3084** → upstream **7084**（未碰 3080 / 8080），未上真机安装、未改 vendor / app、未 commit。
> 原始日志（不入库）：`/tmp/deep-gaps/out/`（`boot-deep*.log`、`summary-*.txt`、`seccomp-probe.txt`、`pack2.log`）。
>
> **2026-12-10 追加（§2.6，真机反馈驱动）**：真机 deep 档报 `[deep] rlimit=off (deep-cgroup.sh 起不来：
> spawn bash EACCES)` —— Android 只有 `/system/bin/sh`(mksh)，**既无 bash 也无 `prlimit`**，原实现（起
> bash 脚本）在真机上必然失效。已改为「能力判定 + POSIX sh 包装」两条路（容器仍走原脚本路径），
> 并把默认值从 65536 改成 8192/4096（旧默认在两处都超过硬限 32768 → 根本设不上）。

一句话结论：deep 档**在没有 root 时**也能拿到两层真实约束——`rlimit-only` 把 dsh 子进程整棵树的
`nofile/nproc` 打到 `/proc/<pid>/limits` 可见的值（并实测树内 `ulimit -n=64` 时第 55 个 fd 就 EMFILE），
早期 `--import` 装的 seccomp denylist 让 `mount/ptrace/kexec_load` 从「基线 `EPERM`/`ptrace` 成功」
变成一律 `EACCES`；两种失败面（开关关闭、addon 缺失）都是 fail-open 且 **boot 200**。

## 0. 概览

| 项 | 值（全部实测） |
| --- | --- |
| deep 无 root boot | proxy **200** / upstream 401，boot **5333–13324 ms**（关掉 ptrace supervisor 那层是 **5333 ms**，其余是另一层的开销，见 §2.6.4） |
| `[deep] rlimit=` | **on（脚本）**：容器/bash+prlimit 走 `deep-cgroup.sh --rlimit-only`；**on（sh 包装）**：Android 无 bash/prlimit 时走 `/bin/sh -c 'ulimit …; exec "$0" "$@"'`（§2.6） |
| rlimit 默认值 | `--nofile 8192 --nproc 4096`（**改过**：旧默认 65536 > 容器/真机硬限 32768 → prlimit/ulimit 都 EPERM，等于没设，§2.6.2） |
| rlimit 真值 | `/proc/<dsh child>/limits`：`Max open files 8192`（默认 32768）、`Max processes 4096` |
| rlimit 功能验证 | 树内自测：`ulimit_n=64`、`opened_fds=54`（第 55 个 fd 起 EMFILE，64 上限被真正执行） |
| `[deep] seccomp=` | **on**（`import=<root>/control/seccomp-shim.mjs`） |
| seccomp 真值 | `/proc/<dsh child>/status`：`NoNewPrivs: 1 | Seccomp: 2 | Seccomp_filters: 1` |
| seccomp 拒绝 | `mount` → `EACCES(13)`、`ptrace(TRACEME)` → `EACCES(13)`、`kexec_load` → `EACCES(13)`；对照 `getpid` 正常 |
| seccomp 线程覆盖 | main + **4/4 libuv-worker** 已过滤；4 个 V8 平台线程 + DelayedTaskScheduler 未过滤（node bootstrap 先于任何 `--import`，见 §5.1） |
| root 授予时 | rlimit-only 与 cgroup attach **同时**生效：`/proc/<pid>/cgroup` 三个控制器都是 `/dsh-cgroup` |
| fail-open | `DSHAGO_SECCOMP=off` → `[seccomp] skip: DSHAGO_SECCOMP=off`；addon 缺失 → `[seccomp] skip: addon 不存在（…）`；两次 boot 都 200 |
| 打包 | pack-runtime「深控条目 = 2（期望 2）」；release tar 内含 `control/seccomp-shim.mjs` + `native/seccomp-shim/build/android-arm64/seccomp_shim.node`，清单 `contents` 同步 +2 行 |
| 回归 | pro 档 boot 200，`[deep]`/`[seccomp]` 行 **0**，`NODE_OPTIONS` 仍只有 `--import hook.mjs --import pm-shim.mjs --permission …`（无 seccomp 层） |

## 1. 变更清单

| 文件 | 变更 |
| --- | --- |
| `scripts/deep-cgroup.sh` | 新增 `--rlimit-only`：只对目标 pid 树 `prlimit`，**跳过**控制器发现与特权探测（因此不需要 root、也不会触发 tsu/sudo/su）；支持 `--rlimit-only attach PID [--tree]` 与省略 `attach` 的写法；逐 pid 打印 `/proc/<pid>/limits` 真值；返回码按成功数（0 个成功才非 0） |
| `control/seccomp-shim.mjs`（新，10 KB） | `node --import` 入口：解析 addon（`DSHAGO_SECCOMP_ADDON` > `native/seccomp-shim/build/android-arm64/seccomp_shim.node` > host 构建，逐候选 try-load）、按架构过滤未知 syscall 名、`prctl` 失败自动 `raw` 重试、装完打印 `[seccomp] installed=1 …path=… rules=… action=… kernel[Seccomp: 2…]`；**任何失败只 log，不抛**（fail-open），并导出 `installFromEnv()` 供探针直接调用 |
| `server/start.js` | deep 档：`TIER_PLANS['deep-research']` +`rlimit: true, seccomp: true`；`buildDshEnv()` 把 seccomp `--import` 放在**第一个** token（依据 §2.3 的线程覆盖实测）；`attachDeepCgroup(pid)` 改为纯 cgroup 三层（不再重复打 rlimit）；抽出 `resolveDeepCgroupScript()/splitArgs()/runDeepCgroupStep()`（`onDone` 保证只回调一次，且 bash **用解析出的绝对路径**）；plan 行 +`rlimit=`/`seccomp=`；新增 `[deep] rlimit=on/off`、`[deep] seccomp=on/skip`、`[deep] ptrace=on(seccomp denylist)`。**2026-12-10 追加**：`planRlimitExecution()`/`whichBinary()`/`buildShRlimitWrapper()`/`verifyRlimits()` —— 三样能力探测决定「脚本 / sh 包装 / off」，spawn 时按需包 `sh -c '…; exec "$0" "$@"'`（§2.6），wrapper 分支带 `spawnSync` 上机自检，两条路都用 `/proc/<pid>/limits` 内核真值报 `[deep] rlimit=on/off` |
| `scripts/pack-runtime.sh` | 必需文件 +`control/seccomp-shim.mjs`，新增必需产物 `native/seccomp-shim/build/android-arm64/seccomp_shim.node`（缺失直接失败）；staging/loose 都复制；tar entries +`native`；体积表 +「seccomp addon」行；tar 统计 +「深控条目」（ptrace 那层加入后期望值现为 3）；`--check` 抽查深控产物 |
| `scripts/release-runtime.sh` | 同上（必需文件、staging 复制、tar entries +`native`、清单 `contents` +2 行）；`--no-manifest` 本次实测未动 `runtime/manifest.json` |

## 2. 实测

### 2.1 `--rlimit-only`：无 root、无 cgroup

```
$ scripts/deep-cgroup.sh --rlimit-only --nofile 4096 --nproc 1024 attach <sleep pid> --tree
[rlimit-only] pid=38803 uid=1000 tree_size=1
[rlimit-only] pid=38803 Max processes             1024                 1024                 processes
[rlimit-only] pid=38803 Max open files            4096                 4096                 files
[rlimit-only] pid=38803 Max address space         unlimited            unlimited            bytes
[rlimit-only] applied --nofile=4096:4096 --nproc=1024:1024（ok=1 fail=0，cgroup=none root=not-required）  # exit=0
```

- 树覆盖：目标 bash + 2 个子进程 → `tree_size=3`，三个 pid 的 `Max open files` 全部 2048（`ok=3 fail=0`）。
- **功能**证据（不是只看 `/proc`）：让一个已在运行的 bash 等在 gate 文件上，脚本对它的树打完 `--nofile 64` 后放行：

```
$ ... --rlimit-only --nofile 64 attach <pid> --tree   # ok=2 fail=0
树内自测输出：ulimit_n=64 / opened_fds=54             # 第 55 个 fd 起 EMFILE
```

- 无 root：全程 `uid=1000(cortex)`，日志里既没有 `[deep-cgroup] warn: DSH_CGROUP_PRIV` 也没有控制器探测输出（该模式在 `find_controllers`/`select_priv` 之前就 return，见脚本第 383–389 行）。
- deep 实例内的真值（`DSHAGO_CGROUP_RLIMITS='--nofile 8192 --nproc 4096'`）：

```
子进程 /proc/39477/limits:  Max processes 4096 / Max open files 8192 / Max address space unlimited
[deep] rlimit=on pid=39477（含后代；--nofile 8192 --nproc 4096，无 cgroup / 无需 root）
```

### 2.2 seccomp denylist：mount / ptrace / kexec_load 被拒

同一把过滤器下由 **python3 子进程**发真实 syscall（子进程同时是「过滤器被 fork/exec 继承」的取证）：

| syscall | A. 基线（无过滤器） | B. denylist（`ERRNO:EACCES`） | C. `DSHAGO_SECCOMP_KILL=1` |
| --- | --- | --- | --- |
| `mount(2)` #40 | `(-1, 1)` EPERM（容器无 CAP_SYS_ADMIN） | **`(-1, 13)` EACCES** | 子进程被 **SIGSYS** 杀掉（无输出） |
| `ptrace(PTRACE_TRACEME)` #117 | `(0, 0)` **成功** | **`(-1, 13)` EACCES** | — |
| `kexec_load` #104 | `(-1, 1)` EPERM | **`(-1, 13)` EACCES** | — |
| `getpid` #172（对照） | `(40617, 0)` | `(40625, 0)` 正常 | — |

- `ptrace` 那一行是最干净的判据：基线**成功返回 0**，装过滤器后是 `EACCES`——不是「本来就没权限」。
- 过滤器自报 + 内核自报一致：`applied rules=21`、`kernel[NoNewPrivs: 1 | Seccomp: 2 | Seccomp_filters: 1]`。
- 容器里走的是 `raw-svc`（`prctl` 被 libcortex-hook 伪造 → 自动重试策略生效，日志 `[seccomp] note: prctl 路径失败、raw 重试成功`）；真机 bionic 是默认 `prctl` 路径。
- deep 档 dsh 子进程本身（不是探针）：`/proc/40370/status` → `NoNewPrivs: 1 | Seccomp: 2 | Seccomp_filters: 1`，
  子进程日志 `[seccomp] installed=1 pid=40370 addon=…/build/seccomp_shim.node path=raw-svc rules=21 action=ERRNO:EACCES`。

### 2.3 `--import` 顺序：决定了 libuv threadpool 能不能被覆盖

seccomp 是 **per-thread** 的。三种顺序各跑一次（每次外部读 `/proc/<pid>/task/*/status`）：

| 顺序 | 线程总数 | `Seccomp: 2` | `Seccomp: 0` |
| --- | --- | --- | --- |
| A. `--import seccomp-shim` → `--import <async-fs 模块>` | 11 | **5**（main + **4/4 libuv-worker**） | 6（4 V8Worker + DelayedTaskSche + SignalInspector） |
| B. `--import <async-fs 模块>` → `--import seccomp-shim` | 11 | 1（仅 main） | 10（**4/4 libuv-worker 逃逸**） |
| C. 只有 `--import seccomp-shim` | 7 | 1（仅 main） | 6（threadpool 尚未创建） |

原来的实现把 seccomp 追加在 `NODE_OPTIONS` 末尾（`hook.mjs`、`pm-shim.mjs`、PM flags 之后），deep 实测
**4 个 libuv-worker 全是 `Seccomp: 0`**（异步 fs 会绕过 denylist）。因此改成**第一个** `--import`：
同一个 deep 档重跑后 `seccomp=2: 5 threads / seccomp=0: 5 threads`，4/4 libuv-worker 已覆盖。

> 口径说明：任务要求「通过第二个 `--import` 注入」——本实现仍然是**在原有 `--import` 之外新增一个**（不替换
> `hook.mjs`/`pm-shim.mjs`），只是把它排在最前。deep 档最终 `NODE_OPTIONS` 顺序 =
> `--import seccomp-shim.mjs → --import hook.mjs → --import pm-shim.mjs → --permission …`。
> 依据就是上表：排在 hook 之后时 threadpool 已经存在，等于白装 4 个线程。

### 2.4 boot 状态与安静降级（3084）

| 场景 | plan 行关键字段 | proxy/upstream | `[deep]` 关键行 |
| --- | --- | --- | --- |
| deep，`DSHAGO_ROOT_STATE` 未设置 | `root=未设置 cgroup=skip(root 未授予) rlimit=on(无需 root) seccomp=on` | **200 / 401** | `[deep] rlimit=on …`、`[deep] seccomp=on (import=…)`、`[deep] cgroup skipped: root not granted (DSHAGO_ROOT_STATE 未设置)` |
| deep，`DSHAGO_SECCOMP=off` | 同上 | **200 / 401** | 子进程 `[seccomp] skip: DSHAGO_SECCOMP=off`（rlimit 仍 on） |
| deep，addon 路径不存在 | 同上 | **200 / 401** | 子进程 `[seccomp] skip: addon 不存在（候选：/tmp/deep-gaps/nonexistent.node）` |
| deep，`DSHAGO_ROOT_STATE=GRANTED` | `root=GRANTED cgroup=on rlimit=on(无需 root) seccomp=on` | **200 / 401** | `[deep] rlimit=on …` + `[start] cgroup：pid=41051 已放入 dsh-cgroup（…cgroup 限值 --pids 512；rlimit 见 [deep] rlimit= 那一行）` |
| pro（回归） | `cgroup=off rlimit=off seccomp=off` | **200 / 401** | `[deep]`/`[seccomp]` 行数 = **0**，`NODE_OPTIONS` 仍是 `--import hook.mjs --import pm-shim.mjs --permission …`（该档不经过新增代码） |

GRANTED 那次的 `/proc/<pid>/cgroup` 取证（三个控制器都在组内）：

```
10:cpuset:/top-app   9:memory:/dsh-cgroup   7:pids:/dsh-cgroup   4:cpu,cpuacct:/dsh-cgroup
```

跑完已 `scripts/deep-cgroup.sh clean`：`removed=3`（pids / memory / cpu,cpuacct），`ls -d /sys/fs/cgroup/*/dsh-cgroup` → 无残留。

### 2.5 打包

```
pack-runtime.sh --zstd --zstd-level 1 --out /tmp/deep-gaps/pack.tar.zst
control        : 25.69 MB  (… + seccomp-shim.mjs)
seccomp addon  : 20.02 KB  (native/seccomp-shim/build/android-arm64/seccomp_shim.node)
   总条目 71484 / 压缩后 ≈331 MB
   深控条目   : 3（期望 3）   ← 含 ptrace supervisor（另一层）；本任务的两条是下面两行
tar 列表：scripts/deep-cgroup.sh · control/seccomp-shim.mjs · native/seccomp-shim/build/android-arm64/seccomp_shim.node
```

```
release-runtime.sh --no-node --no-manifest --out /tmp/deep-gaps/rel2.tar.gz   # 2026-12-10 复跑（改完 start.js 之后）
control/seccomp-shim.mjs                                      (10 KB)
native/seccomp-shim/build/android-arm64/seccomp_shim.node     (20496 B, chmod 755)
scripts/deep-cgroup.sh
1. 本地产物：/tmp/deep-gaps/rel2.tar.gz（327.03 MB，sha256=7becbc2bdbe1fcce5d716ff5872927869fbfa5fbf3156550e098cc38cf4dd9f0）
      size=342918041 sha256=7becbc2bdbe1fcce5d716ff5872927869fbfa5fbf3156550e098cc38cf4dd9f0
```

两个产物跑完 `git status --porcelain runtime/ app/src/main/assets/` 为空（未动 assets、未动清单）。
`control/seccomp-shim.mjs` 的仓库权限已设为 0644（打包前是 0600，避免 App 侧只读部署时的可读性风险）。

### 2.6 真机（Android 无 bash / 无 prlimit）：改用 POSIX sh 包装（2026-12-10 追加）

**真机事实**（`tsu` 只读探测，未安装任何东西）：

| 探测 | 结果 |
| --- | --- |
| `/system/bin/sh` | mksh（299616 B）—— **唯一的 shell** |
| `/system/bin/bash`、`prlimit` | **都不存在**（dev 上的 `prlimit` 只有容器/glibc 环境有） |
| App 自己的挂载命名空间（读 `/proc/<app dsh pid>/root/…`） | `/bin → /system/bin`（所以 `/bin/sh` = mksh）、`/usr/bin/sh` 不存在、`bash`/`prlimit` 三种路径全 **ABSENT** |
| mksh `ulimit -a` | `-n: nofiles(descriptors) 32768`、**`-p: processes unlimited`**（即 `-p` = `RLIMIT_NPROC`） |
| App 的 dsh node（`/data/data/com.dshago/files/runtime/bin/node`） | `Max open files 32768/32768`、`Max processes unlimited`、`Max address space unlimited` |

**真机机制验证**：把 start.js 生成的那段包装用**真机的 `/system/bin/sh`** 跑一遍（exec 目标换成 `/system/bin/cat` 读自己的 limits）：

```
== 1) ulimit -p 语义:      Max processes  4096  4096  processes   ← -p 确实是 RLIMIT_NPROC
== 2) ulimit -n 语义:      Max open files  8192  8192  files
== 3) 完整包装(exec 后读): Max open files  8192  8192  files
                           Max processes   4096  4096  processes
== 4) exec "$0" "$@" 参数传递: ok:1:2
== 5) 更小请求不回弹:      ulimit -n 1024 → Max open files 1024
```

**判定与执行**：`planRlimitExecution()` —— 对 **bash / prlimit / scripts/deep-cgroup.sh** 三样做存在性探测
（`DSHAGO_BASH`/`DSHAGO_PRLIMIT`/`DSHAGO_SH` 一旦显式给出就**只认它**，便于自测与运维指定）：

| 场景 | 方式 | 说明 |
| --- | --- | --- |
| 三样齐全（容器/桌面） | **script** | 保持原路径：`deep-cgroup.sh --rlimit-only attach <pid> --tree` |
| 缺任一样（Android 真机） | **wrapper** | `spawn(/system/bin/sh, ['-c', <包装文本>, node, ...dshArgs])`，限制在 **exec 前**设好 |
| 显式关闭 / 参数解析不出 / 找不到 shell / **包装自检失败** | **off** | 只打印原因，**绝不阻塞 dsh 启动** |

包装文本（默认值，实际由 `buildShRlimitWrapper()` 生成；逐项**只下调**，请求值 ≥ 当前值就不动，绝不尝试提限）：

```
cur=$(ulimit -n 2>/dev/null || echo unlimited); if [ "$cur" = unlimited ] || [ "$cur" -gt 8192 ] 2>/dev/null; then ulimit -n 8192 2>/dev/null || true; fi; cur=$(ulimit -p 2>/dev/null || echo unlimited); if [ "$cur" = unlimited ] || [ "$cur" -gt 4096 ] 2>/dev/null; then ulimit -p 4096 2>/dev/null || true; fi; grep -q "^Max processes .*4096" /proc/self/limits 2>/dev/null || ulimit -u 4096 2>/dev/null || true; exec "$0" "$@"
```

`ulimit -p` 是 mksh/Android 的 RLIMIT_NPROC；bash 的 `-p` 是管道缓冲、RLIMIT_NPROC 才是 `-u` →
包装里用 `/proc/self/limits` 自检，没设上再补 `-u`（所以两种 shell 都能设对）。
包装加在**最外层**（ptrace supervisor 之外），因此 supervisor → node → 工具子进程**整棵树继承**。

shell 候选顺序 `/bin/sh → /usr/bin/sh → /system/bin/sh → sh`（`DSHAGO_SH` 显式值权威）：真机 App 命名空间里
`/bin/sh` 若不存在会自然落到 `/system/bin/sh`(mksh)；容器里 `/bin/sh` 是 dash，因此不会被「mksh 在 glibc
环境下 exec node 失败」绊倒（见下方自检）。

**上机自检（防「rlimit 把 dsh 拖死」）**：spawn 之前先用**真正的 exec 目标**（`process.execPath -e …`）
跑一次同一个包装，失败就降级 off。实测正是它挡住了容器里的坑：

| 场景 | 修复前 | 修复后 |
| --- | --- | --- |
| `DSHAGO_SH=/system/bin/sh`（mksh 在容器里 exec glibc 的 node） | `proxy=DEAD`（实例被拖死，676 ms 退出） | `[deep] rlimit=off (sh 包装自检失败（/system/bin/sh exec node：exit 127）)`，**proxy 200 / upstream 401** |

**容器里对 Android 判定路径的等价复现**（把 bash/prlimit 显式指成不存在 → auto 判定应走 wrapper）：

```
$ DSHAGO_BASH=/nonexistent DSHAGO_PRLIMIT=/nonexistent bash /tmp/deep-gaps/boot-deep.sh
[start] … cgroup=skip(root 未授予) rlimit=on(sh 包装)(--nofile 8192 --nproc 4096) seccomp=on
[deep] rlimit=注入中 (/bin/sh -c '…; exec "$0" "$@"'，脚本方式不可用（缺 bash/prlimit）→ 改用 sh 包装；上机自检通过)
[deep] rlimit=on pid=52463（sh 包装 /bin/sh（exec 前设限、整棵树继承）；请求 --nofile 8192 --nproc 4096；
       内核真值 nofile=8192(请求 8192) nproc=4096(请求 4096)）        → proxy=200 upstream=401
进程树真值：pid=52463 nofile=8192 nproc=4096（supervisor）；pid=52483 nofile=8192 nproc=4096（node 本体）
```

**容器原路径回归**：auto 且 bash+prlimit 齐全 → `rlimit=on(脚本)(--nofile 8192 --nproc 4096)`、
`[deep:rlimit] applied --nofile=8192:8192 --nproc=4096:4096（ok=2 fail=0，cgroup=none root=not-required）`、
`内核真值 nofile=8192(请求 8192) nproc=4096(请求 4096)`、proxy 200；`GRANTED` 那次 `cgroup=on` 与 rlimit
同时生效（`/proc/<pid>/cgroup` 三个控制器都在 `/dsh-cgroup`），跑完 `clean removed=3`、设备侧无残留。
其余分支（**都 boot 200**）：`DSHAGO_RLIMIT_MODE=off` → `off(DSHAGO_RLIMIT_MODE=off)`；
`DSHAGO_CGROUP_RLIMITS=' '` → `off(DSHAGO_CGROUP_RLIMITS 为空)`；`--nofile`（缺值）→
`off(无法解析 rlimit 参数（--nofile）)`。pro 档回归：200、`rlimit=off`、`[deep]`/`[seccomp]` 行 0。

**默认值为什么从 65536 改成 8192/4096**：容器与真机的 `Max open files` 硬限都是 **32768**，
prlimit/ulimit **不能提限** —— 实测容器 `prlimit --pid <pid> --nofile=65536:65536` →
`Operation not permitted`（exit 1）。也就是说旧默认在容器与真机上**都等于没设**。8192 是「确实降下来、
又远高于 node 实际用量」的值（§2.1 的功能取证里 64 才是真紧）；nproc 4096 相对 `unlimited` 是纯收紧。

**启动开销**：rlimit 这层本身几乎为零（script 方式一次 bash+prlimit；wrapper 方式多一次 `spawnSync` node 自检，
只在 wrapper 分支发生，约 50 ms）。本次 deep 实例 boot 11.5–13.3 s 的开销来自 **ptrace supervisor 层**：
同环境 `DSHAGO_PTRACE=off` 实测 **5333 ms**，与本层无关。

**真机端到端仍未验**（本容器不能代替 App 链路）：重新打包部署后，真机预期日志是
`[start] … rlimit=on(sh 包装)(--nofile 8192 --nproc 4096)` +
`[deep] rlimit=注入中 (/system/bin/sh -c '…; exec "$0" "$@"'，…→ 改用 sh 包装；上机自检通过)` +
`[deep] rlimit=on pid=…（sh 包装 /system/bin/sh（exec 前设限、整棵树继承）；…；内核真值 nofile=8192(请求 8192) nproc=4096(请求 4096)）`。

## 3. 复现命令

```bash
bash native/seccomp-shim/build-host-glibc.sh                    # 容器/Host 自测用的 glibc 构建
bash native/seccomp-shim/build-android-arm64.sh                 # 真机 bionic 构建（打包用的那一份）
scripts/deep-cgroup.sh --rlimit-only --nofile 64 attach <PID> --tree          # 无 root rlimit
node --import control/seccomp-shim.mjs native/seccomp-shim/test/host-01-deny-execve.js
bash /tmp/deep-gaps/boot-deep.sh deep                                          # 3084 起 deep 档并取证
node /tmp/deep-gaps/seccomp-probe.mjs                                          # 基线
node --import control/seccomp-shim.mjs /tmp/deep-gaps/seccomp-probe.mjs        # denylist
DSHAGO_SECCOMP_KILL=1 node --import control/seccomp-shim.mjs /tmp/deep-gaps/seccomp-probe.mjs
bash scripts/pack-runtime.sh --zstd --zstd-level 1 --out /tmp/pack.tar.zst
GZIP_LEVEL=1 bash scripts/release-runtime.sh --no-node --no-manifest --out /tmp/rel.tar.gz
```

环境变量：`DSHAGO_SECCOMP=off|<名列表>`、`DSHAGO_SECCOMP_ADDON`、`DSHAGO_SECCOMP_PATH=prctl|raw`、
`DSHAGO_SECCOMP_ERRNO`（默认 EACCES）、`DSHAGO_SECCOMP_KILL=1`、`DSHAGO_SECCOMP_STRICT=1`、
`DSHAGO_SECCOMP_QUIET=1`；deep 档 rlimit 值 `DSHAGO_CGROUP_RLIMITS`（默认 `--nofile 8192 --nproc 4096`）、
执行方式 `DSHAGO_RLIMIT_MODE=auto|script|wrapper|off`、二进制覆盖 `DSHAGO_BASH`/`DSHAGO_PRLIMIT`/`DSHAGO_SH`
（显式值权威：指了不存在的路径就等于「本机没有」，用来复现 Android 判定）、
cgroup 限值 `DSHAGO_CGROUP_LIMITS`（默认 `--pids 512`）。

真机（无 bash/prlimit）路径的复现（容器里等价模拟 + 真机机制探针）：

```bash
DSHAGO_BASH=/nonexistent DSHAGO_PRLIMIT=/nonexistent bash /tmp/deep-gaps/boot-deep.sh   # auto 判定 → sh 包装
timeout 60 tsu -c "$(cat /tmp/deep-gaps/probe-device.sh)"                                # 真机 mksh: -p=nproc + 包装有效性
bash /tmp/deep-gaps/tree-limits.sh <dsh pid>                                             # 整棵树继承（每一层 pid 的真值）
```

## 4. 默认 denylist（21 条，按架构过滤后生效）

`mount umount2 ptrace kexec_load kexec_file_load init_module finit_module delete_module pivot_root chroot
swapon swapoff reboot setns unshare open_by_handle_at bpf perf_event_open userfaultfd add_key keyctl request_key`
（aarch64 上 `kexec_file_load` 不在 addon 的名字表里 → 丢弃并告警，实际 21 条。
**不含** `execve/fork/clone`：deny `execve` 会让 dsh 的工具/子进程全废，属另一档策略，可用 `DSHAGO_SECCOMP` 覆盖。）

## 5. 局限与未覆盖（如实）

1. **V8 平台线程覆盖不到**：`node-V8Worker` ×4 与 `DelayedTaskScheduler` 在 node bootstrap 期就创建，
   早于任何 `--import`；它们仍 `Seccomp: 0`。要全覆盖只能把过滤器做进 node 二进制（或换成
   `SECCOMP_FILTER_FLAG_TSYNC` 的宿主 supervisor），本阶段没有做：这 6 个线程执行的是 JS/GC/定时器，
   不直接发 `mount/ptrace/kexec_load`，但**异步 fs 由 libuv-worker 执行这一点已经被 §2.3 的顺序修正覆盖**。
2. **静态过滤器不能按路径过滤**（cBPF 校验器不许解引用用户指针），所以「只禁 `/dev/block*` 这类路径」
   做不到，只能按 syscall 号；路径级需要 `SECCOMP_RET_USER_NOTIF` + supervisor（native README 的 Phase C）。
3. **真机未验证**：本次全部在容器（glibc + `raw` 路径）实测；`android-arm64/seccomp_shim.node` 只做了
   打包与「加载失败自动回退 host 构建」的路径验证，bionic `prctl` 路径未在本平台上跑（native 阶段
   已有真机 `11-android-01/12-android-02` 输出，但那不是本次集成后的 App 链路）。
4. `--rlimit-only` 只能**降限**、只能作用于同 uid/自己的子进程；跨 uid 的 pid 需要特权通道（原 `attach` 仍保留降级逻辑，行为未变）。
   sh 包装同理：`ulimit` 只能降，降硬限后**不可回弹**（子进程无法再提上去，这正是想要的效果）。
5. `[deep] seccomp=on` 的语义是「父进程注入了这一层」，真实安装结果以子进程 `[seccomp] installed=…` 行为准；
   fail-open 设计下这两行可能不一致（§2.4 的第 2、3 行就是这种情形）。
6. FUSE / USER_NOTIF supervisor 仍未集成（deep 档只打印 `FUSE skipped: not integrated`）。
7. **真机 deep 端到端未验**（§2.6）：包装机制已在真机 `/system/bin/sh` 上逐条验证（`-p`=nproc、exec 前设限、
   参数传递、不可回弹），判定逻辑已在容器用「显式指空 bash/prlimit」等价复现，但「App 重新部署后真的打出
   `[deep] rlimit=on`」需要 lead 重新打包部署后再看一次日志；在此之前只能说到「机制成立 + 容器全路径通过」。
8. 无 bash 时 cgroup attach 也做不了（`deep-cgroup.sh` 是 bash 脚本）：现在会明确打印
   `[start] cgroup：本机没有 bash（deep-cgroup.sh 是 bash 脚本），跳过（不阻塞）`，而不是一句 `spawn bash EACCES`。
9. 未改 `vendor/`、`app/`、`root-perm` 相关文件；未 commit；未在真机安装任何东西（只有 `tsu` 只读探测，
   临时探针 `/data/local/tmp/dshago-rlimit-probe.sh` 用完即删）。
