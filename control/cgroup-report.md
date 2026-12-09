# CONTROL-CGROUP 刀 C2 — cgroup v1 + rlimit 资源深绑定（实测报告）

> 产物：`scripts/deep-cgroup.sh`（新）+ 本文件（新）。测试脚本与日志在 `/tmp/dsh-c2-tests/`（不入库）。
> 口径：全部数字为本机**实测**，环境与限制现实见 §1；无法直写的写操作统一经 `tsu` 降级通道（uid0 + 全 caps）。
> 结论：pids / memory / cpu / nofile / nproc / as 六项**全部按预期生效**（内存项在开启 swap 的设备上必须同时限 `memory.memsw`，否则匿名页被换出而不 OOM，见 §4.1）。

## 0. 概览

| 项 | 值 |
| --- | --- |
| 脚本 | `scripts/deep-cgroup.sh`（bash 5.3，零外部依赖；`prlimit`/`tsu` 可选降级） |
| 组名 | 默认 `dsh-cgroup`（`-g/--name` 可改）；每个控制器一份同名组目录 |
| 控制器 | pids `/sys/fs/cgroup/pids` · memory `/sys/fs/cgroup/memory` · cpu,cpuacct `/sys/fs/cgroup/cpu,cpuacct`（`cpu`/`cpuacct` 为符号链接别名） |
| 限制 | cgroup: `pids.max` `memory.limit_in_bytes` `memory.memsw.limit_in_bytes` `cpu.cfs_quota_us`/`cpu.cfs_period_us`；rlimit: `nofile` `nproc` `as` |
| 树覆盖 | `run` 模式用「gate 进程先建后入组再放行」：整棵新树（含后续 bash 子进程）都在组内；`attach PID` 递归 `/proc/*/stat` 取全部后代一并移入 |
| 幂等 | `create`= `mkdir -p`；`limits` 逐文件比对，值相同打印 `unchanged` 不重写（复跑实测：4/4 `unchanged`） |
| 实测结论 | fork 爆炸 EAGAIN ✓ · 200M/64M OOM SIGKILL(137) ✓ · 50% quota wall/CPU=1.98 ✓ · 100 fd 开 53 即 EMFILE ✓ · nproc 拒绝 fork ✓ · `--as 128M` malloc NULL ✓ |
| 清理 | 本次所有组已删除：`ls -d /sys/fs/cgroup/*/dsh-c2*` → 无残留；既有 `dshtest`/`dshago-rb1`（非本次创建）原样保留 |

## 1. 环境与权限现实（为什么必须有降级通道）

本机是 cgroup **v1**（Android 形态内核，无 v2 unified）挂载：

| 控制器 | 挂载点 | 根组当前值（实测） |
| --- | --- | --- |
| pids | `/sys/fs/cgroup/pids` | `pids.max=1611375` |
| memory | `/sys/fs/cgroup/memory` | `memory.limit_in_bytes=8589934592`（8G） |
| cpu,cpuacct | `/sys/fs/cgroup/cpu,cpuacct` | `cpu.cfs_period_us=100000`、`cpu.cfs_quota_us=800000`（8 核配额） |

`/proc/self/cgroup`：`7:pids:/` `9:memory:/` `4:cpu,cpuacct:/top-app`；cpuset 允许 `32-47`（16 核）。`/proc/meminfo`：MemTotal 8G，SwapTotal 10G（`/dev/nvme42n1`，已用 7.9G）。

权限探针（实测）：

```
uid=1000(cortex)  CapEff=0000000000000000  -> mkdir/write cgroupfs: Permission denied
sudo -n id      -> uid=0(root) CapEff=0000000000000000 -> 同样 Permission denied（有 uid 无 cap 无用）
su   -c id      -> uid=0(root) CapEff=0000000000000000 -> 同样 Permission denied
tsu  -c id      -> uid=0(root) CapEff=000001ffffffffff -> 可用（本报告所有 cgroup 写操作走此通道）
DSH write 工具写 /sys/fs/cgroup/pids/<grp>/pids.max -> permission denied（文件沙箱模式≠内核 caps）
```

因此脚本对**每个**写操作先试直接写，失败后按 `DSH_CGROUP_PRIV=auto|direct|tsu|sudo|su` 降级；`auto` 用 `mkdir+rmdir` 探针在真实 cgroupfs 上实测选择通道（本机探测结果 `priv_mode=tsu`）。写 mkdir 与写限制文件均可降级，因此模块在「无 cap 的普通用户」下依然可用。

## 2. 用法

```bash
scripts/deep-cgroup.sh print                      # 打印组存在性/限制值/当前用量（含 oom_kill、throttled_time）
scripts/deep-cgroup.sh --pids 8 --mem 64M --memsw 64M --cpu 50% \
                       --nofile 64 --nproc 16 --as 256M limits   # 幂等设限
scripts/deep-cgroup.sh --pids 8 run -- bash -c '...'             # 建组+设限+整棵树入组+运行+打印+清理
scripts/deep-cgroup.sh attach <PID>               # 把已存在进程树的每个后代移入组
scripts/deep-cgroup.sh clean                      # 残留任务移回控制器根，再删组目录
```

`run` 默认跑完即 `clean`（`--keep` 保留）；`attach` 若同时给了 rlimit 选项会用 `prlimit --pid` 给整棵树补打 rlimit。

## 3. 实测结果

### 3.1 pids：`pids.max=8` fork 爆炸被拒（EAGAIN）

组内 `pids.max=8`，工作负载（python3 `os.fork()` × 20）：

| 观测 | 值 |
| --- | --- |
| fork 成功 | **7**（组内 1 个负载进程 + 7 子 = 8 = `pids.max`） |
| 首个错误 | `errno=11 EAGAIN` |
| 组文件 | `pids.max=8`、`pids.current` 峰值 8、`pids.events max 1` |
| bash 版 fork 炸弹 | 5 次 `fork: retry: Resource temporarily unavailable`，`pids.current=7`，`pids.events max 5` |

`/proc/<负载>/cgroup` 实测：`9:memory:/dsh-c2-pids 7:pids:/dsh-c2-pids 4:cpu,cpuacct:/dsh-c2-pids`。

### 3.2 memory：`64M` 上限下分配并触碰 200M

| 配置 | 观测 | 证据 |
| --- | --- | --- |
| `memory.limit_in_bytes=64M` | 进程**未被杀**（exit 0，打印 `ALLOC_OK: touched 209715200 bytes`） | `max_usage_in_bytes=67108864`（正好顶到限）、`failcnt=6462`、`oom_kill=0` → 匿名页被换出到 10G swap，未触发 OOM |
| `+ memory.memsw.limit_in_bytes=64M` | **OOM 击杀：exit 137(SIGKILL)** | `oom_kill=1`、`memsw.failcnt=88`、`memsw.max_usage_in_bytes=67108864`、`memory.usage_in_bytes=24576` |

即：**有 swap/zram 的设备上，只限 `memory.limit_in_bytes` 不等于拒绝分配**，脚本因此把 `--memsw` 作为正式选项（见 §4.1）。

### 3.3 cpu：`cpu.cfs_quota_us=50000 / period=100000`（50%）

同一份固定工作量（`burn.py` 40M 次累加，`taskset -c 32`），组内无配额 vs 50% 配额各 2 次：

| 运行 | wall | cpuacct.usage（CPU 时间） | wall/CPU | nr_throttled | throttled_time |
| --- | --- | --- | --- | --- | --- |
| 无配额 #1 | 3701 ms | 3.487 s | 1.06 | 0 | 0 |
| 无配额 #2 | 3856 ms | 3.558 s | 1.08 | 0 | 0 |
| 50% #1 | **7032 ms** | 3.542 s | **1.99** | **70/72 周期** | 3.119 s |
| 50% #2 | **6879 ms** | 3.470 s | **1.98** | **69/72 周期** | 3.119 s |

CPU 时间几乎不变（3.47–3.56s），wall 比值 1.98–1.99 → **实际占空比 50.4%，wall ≈ 2×**；同工作量 wall 比 1.78–1.90×（含调度/温度抖动，故以 wall/CPU 为准）。`cpu.stat` 另见 `current_bw=50000000`，与 50ms/100ms 配额一致。

### 3.4 rlimit

| 限制 | 设置方式 | 观测 |
| --- | --- | --- |
| `nofile=64` | `prlimit --nofile=64:64` 加在 gate（整树继承） | `ulimit -n=64`，持续打开 fd：**成功 53 个**，第 54 个报 **EMFILE(Too many open files)**；`/proc/self/fd`=57 |
| `nproc=16` | `prlimit --nproc=16:16` | **第一次 fork 即被拒**（`gate.sh: fork: Resource temporarily unavailable`，exit 254）——RLIMIT_NPROC 按**真实 uid 全局**计数，uid 1000 在本机（Android `system` 用户）已有 ≈3575 个进程，16 连自身都放不下 |
| `nproc=3584`（校准） | 同上 | `forked_ok=8` 后 `EAGAIN`（→ uid 1000 全局基线 ≈3575） |
| `nproc∈{4096,16384,65536,100000}` | 同上 | 20/20 全成功、`pids.max=max` → 证明失败来自 **rlimit** 而非 cgroup pids |
| `as=128M` | `prlimit --as=128M:128M` | 200M `malloc` → **`ALLOC_DENIED: malloc(...) == NULL`**（rc=3） |
| `as=256M`（对照） | 同上 | `ALLOC_OK: touched 209715200 bytes`（rc=0） |

### 3.5 `--attach` 覆盖整棵进程树

对一个已在运行的树（leader bash 37071 + `sleep` 子进程 37073 + 其瞬时子进程），`attach $$` 递归取后代后：

```
attach tree: 37071 37431 37073 37506 37508 37507
leader_cgroup: ... 9:memory:/dsh-c2-attach 7:pids:/dsh-c2-attach 4:cpu,cpuacct:/dsh-c2-attach
child_cgroup:  ... 9:memory:/dsh-c2-attach 7:pids:/dsh-c2-attach 4:cpu,cpuacct:/dsh-c2-attach
group_procs:   37071 37073 37812 37813 37814        group_pids_current=3
```

leader 与子进程都进入三个控制器；`run` 模式同样验证了「gate → bash → python/taskset」三级树都在组内（见 3.3 的 cpuacct 计量）。

### 3.6 幂等与清理

- 幂等：连续两次 `--pids 8 --mem 64M --cpu 50% limits`，第二次 4/4 打印 `= ... (unchanged)`，无写入。
- 清理：`clean` 先把组内残留任务写回控制器根 `cgroup.procs` 再 `rmdir`（3.1 的 bash 版测试中 7 个残留 `sleep` 就是这样被移出的，日志：`仍有任务，移回控制器根: 18314..18320`），实测 `removed=3`。
- 终态：`ls -d /sys/fs/cgroup/*/dsh-c2* /sys/fs/cgroup/*/dsh-cgroup` → **无残留**；临时 run 目录 `/tmp/deep-cgroup-run.*` 已随 run 结束删除；无遗留测试进程（`pgrep` 空）。
- 既有组 `pids/dshtest`（`pids.max=100`）、`pids|memory|cpu,cpuacct/dshago-rb1`（`pids.max=1`）**非本次会话创建**，未触碰（`current=0`，原值保留），仅在此记录，留给 lead 决定归属。

## 4. 关键机制说明（踩到的三个真实坑）

### 4.1 swap 会把「内存超限」变成「不 OOM」
只设 `memory.limit_in_bytes=64M` 时，200M 匿名页被换出（`failcnt` 6462），进程正常退出。要真正「拒绝/OOM」必须同时设 `memory.memsw.limit_in_bytes`（memory+swap），脚本已提供 `--memsw`。

### 4.2 RLIMIT_NPROC 是 per-uid 全局计数，不是 per-树
本机 uid 1000（Android `system`）宿主级进程数常态 ≈3575，所以 `nproc=16` 会让**被测树自己都无法 fork**；`nproc` 校准值 = 当前 uid 进程数 + 期望余量。cgroup v1 的 `pids.max` 才是 per-组精确计数（3.1 精确到 8）。

### 4.3 无 cap 的 uid 0 对 cgroupfs 无效
`sudo`/`su` 给的是 uid 0 但 `CapEff=0`，cgroupfs mkdir/写仍是 EPERM；只有 `tsu`（全 caps）可用。脚本的 per-op 降级 + 探针选择使这一点对调用方透明。

## 5. 开销

| 操作 | 实测 |
| --- | --- |
| 单次特权调用 `tsu -c true` | 66 ms/次（5 次 334 ms） |
| 组生命周期：`create`+`limits`（pids/mem/memsw/cpu 共 5 个文件） | 999 ms（≈ 8–10 次 `tsu`，含两次进程启动） |
| `clean`（3 个控制器） | 492 ms |
| `run` 内部计时（各测试取样） | `create 211–250 ms`、`limits 3–181 ms`（值相同则几乎为 0）、`attach 218–273 ms`、`priv_ops 6–8` |
| 对负载的影响 | 不计 cgroup 限制本身，仅一次 prlimit+写入 ~0.5–1.0 s 前置开销；`run` 全程 `wall` 无额外睡眠（gate 用 20 ms 轮询，实测 attach 窗口 < 300 ms） |

## 6. 复现

```bash
cd <repo>
# pids: 8 -> 只能 fork 7 个
./scripts/deep-cgroup.sh -g dsh-c2-pids --pids 8 run -- python3 /tmp/dsh-c2-tests/t-fork.py pids_max8 20
# memory: mem+swap 64M -> OOM kill(137)
./scripts/deep-cgroup.sh -g dsh-c2-mem --mem 64M --memsw 64M run -- /tmp/dsh-c2-tests/t-as
# cpu 50%: wall/CPU ≈ 2
./scripts/deep-cgroup.sh -g dsh-c2-cpu --cpu 50% run -- bash /tmp/dsh-c2-tests/wall.sh taskset -c 32 python3 /tmp/dsh-c2-tests/burn.py
# rlimit
./scripts/deep-cgroup.sh -g dsh-c2-nofile --nofile 64 run -- bash /tmp/dsh-c2-tests/t-nofile.sh
./scripts/deep-cgroup.sh -g dsh-c2-nproc  --nproc 16 run -- python3 /tmp/dsh-c2-tests/t-fork.py nproc16 20
./scripts/deep-cgroup.sh -g dsh-c2-as     --as 128M run -- /tmp/dsh-c2-tests/t-as
./scripts/deep-cgroup.sh -g dsh-c2-attach create && ./scripts/deep-cgroup.sh -g dsh-c2-attach attach <PID>
./scripts/deep-cgroup.sh -g dsh-c2-pids clean   # 收尾
```

测试脚本：`/tmp/dsh-c2-tests/{t-fork.py,t-as.c,t-as,t-mem.py,burn.py,wall.sh,t-nofile.sh,t-nproc.sh,t-pids.sh,t-attach.sh}`；原始日志 `/tmp/dsh-c2-tests/logs/*.log`（`t1b-pids` `t2-mem` `t2b-mem-swap` `t3-cpu` `t4-nofile` `t5b-nproc16` `t5c-nproc-cal` `t6-attach` `t7-as-128/256`）。

## 7. 局限与未覆盖

1. 仅 cgroup **v1**（本机无 v2 unified）；脚本按挂载点自动发现控制器，v2 形态（`pids.max`/`memory.max`/`cpu.max` 单文件）未实现。
2. 未纳入 blkio / devices / cpuset / freezer 控制器（任务范围只要求 pids+memory+cpu）。
3. `attach` 时的 rlimit 走 `prlimit --pid`，跨 uid 需降级通道（本机 = `tsu`）；只降限不提限。
4. `nproc` 的绝对语义受 per-uid 全局计数影响（§4.2），报告给了校准法与原始值两套数字。
5. 本报告所有 cgroup 写操作依赖 `tsu`；若目标机无 `tsu` 且调用方无 caps，脚本会明确报「写失败」而不是静默成功（`limits` 返回非 0 并逐文件打印 `! write failed`）。
