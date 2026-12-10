# CONTROL-PTRACE 刀 C4 — 路径级 ptrace supervisor（实测报告）

> 产物：`native/ptrace-supervisor/`（C 源 + host/Android 两套构建 + 静态测试目标）、`scripts/deep-ptrace.sh`、本文件。
> 原始证据：`native/ptrace-supervisor/test-output/`（每次 `scripts/deep-ptrace.sh evidence` 覆盖刷新）。
> 结论：**在本容器（uid=1000、CapEff=0、无 root、SELinux Disabled、内核未开 yama）下可用** ——
> 自检通过、18 项验收矩阵全绿（failopen 全 0）、拒绝以 `EACCES(13)` 交付给目标程序、
> node 真实目标在严格白名单下能起来且越界写真的被拒；已接进 `server/start.js` 的 deep 档并随 runtime 打包。
>
> **v1.1（2026-12-10）**：补上 seccomp `SECCOMP_RET_TRACE` 快路径 + 完整白名单语义
> （read/write/exec/connect 四类，前缀 + `=` 精确条目；connect `audit|enforce`）。
> 快路径**本容器可用**（探针通过、`PTRACE_EVENT_SECCOMP` 正常投递）；不可用时自动回退
> `PTRACE_SYSCALL`。openat 放行 ≈52 → **23.4 µs/次**、node 启动 +19 → **+3 ms**、
> deep 档 boot **10.3 s → 6.6 s**（同 boot 的 ptrace stop **30.4 万 → 1.24 万次**）。

## 0. 概览

| 项 | 值 |
| --- | --- |
| 控制层 | `openat(56)` / `openat2(437)` / `open=1024` / `connect(203)` / `execve(221)` / `execveat(281)` |
| 判定 | 白名单匹配：**前缀**（目录）或 `=` **精确**（单文件）；**规范路径（realpath）优先**，字面命中而规范不命中 ⇒ `symlink-escape` 拒绝 |
| 交付 | 拒绝时 `x8=-1` + `x0=-EACCES(13)`；快路径在 seccomp-stop 上改、再用一次 PTRACE_SYSCALL 的 exit-stop 钉 `x0`（挡住内核 `-ENOSYS` 覆写） |
| 快路径 | **seccomp `RET_TRACE`**：filter 只对 5 个目标 syscall 返回 TRACE、其余 ALLOW；父进程 `PTRACE_O_TRACESECCOMP` ⇒ 每个目标 syscall 只停 1 次。探针失败自动回退 `PTRACE_SYSCALL` 全停 |
| 权限 | **不需要 root**：fork + 子进程 `PTRACE_TRACEME`，父子同 uid 即可 attach（容器内实测通过） |
| 覆盖率 | 线程/子进程/孙进程自动跟随（`TRACECLONE`/`TRACEFORK`/`TRACEVFORK`）；多级 exec 后被跟 pid 自动迁移 |
| 产物 | host glibc ~74 KB（取证用）、`build/android-arm64/ptrace-supervisor` 42376 B（bionic PIE，随 runtime 发布） |
| 开关 | `DSHAGO_PTRACE=off` 关整层；`DSHAGO_PTRACE_MODE=audit` 只看不拦；`DSHAGO_PTRACE_FASTPATH=0` 强制回退 syscall 路径；connect 默认 `audit`（`DSHAGO_PTRACE_CONNECT_MODE=enforce` 真拦） |
| 验收 | `scripts/deep-ptrace.sh {build,selftest,bionic,info,evidence,bench,run}` |

## 1. 环境（`scripts/deep-ptrace.sh info` 实测）

| 项 | 值 | 对本层的影响 |
| --- | --- | --- |
| uname | Linux 5.10.134 aarch64（Cortex 终端容器 + glibc 兼容层） | ptrace 走内核原生 ABI，与宿主机同构 |
| uid/gid | 1000/1000（cortex） | 靠父子关系 attach，不靠 CAP_SYS_PTRACE |
| CapEff | `0000000000000000` | 无任何 capability，仍然可用（关键结论） |
| Seccomp | 0（当前进程） | 与 seccomp 层正交。**`seccomp(2)` 在本容器是 `ENOSYS`**，但 `prctl(PR_SET_SECCOMP)` 可用；快路径经它装 filter，且 `PTRACE_EVENT_SECCOMP` 实测正常投递（`status>>16==7`） |
| yama ptrace_scope | 无该 sysctl（内核未开 yama 或容器视图不可见） | 有 yama 的真机上 `scope=1` 也允许「父子」关系；`scope=2`/`3` 才是问题（见 §7） |
| SELinux | Disabled | 无法在本容器验证 `deny ptrace` 的机型；start.js 用 `--selftest` 门控，遇到即安静降级 |
| `/proc/<pid>/mem` | 可读（同 uid 同父） | 读路径参数靠它；读失败一律 fail-open |
| libc `ptrace()` | **被容器 hook 伪造成 EPERM** | 一律 `syscall(SYS_ptrace=117)`，不经过 libc 包装（真机同样正确） |

## 2. 自检（start.js 的可用性判据）

```
$ scripts/deep-ptrace.sh selftest
{"selftest":true,"trace":true,"get_syscall_info":true,"exit":13,"expected_exit":13,
 "decisions":8,"denies":1,"failopens":0,"arch":"aarch64","version":"1.0.0"}
```

自检做的是一次**真跟**：fork 子进程 → `TRACEME` → 写一个预先确认可写、但被刻意排除在
WRITE 白名单外的临时文件（子进程用 `--selftest-child` 再跑一次自己）→ 必须拿到 `EACCES(13)`。
所以「无 root / 缺 CAP_SYS_PTRACE / yama 拦 / 内核不支持 / 产物架构不对 / SELinux 拦 ptrace」
**全部**在这里表现为自检失败，start.js 于是打 `[deep] ptrace=skip (<原因>)` 并正常启动（不阻塞业务）。

## 3. 验收矩阵（`scripts/deep-ptrace.sh evidence`，18 组全绿）

`test-output/summary.json`（本次运行）：`failopen` 全 0，`bootstrap` 全是引导期豁免。

| 用例 | 目标 | 白名单 | 结果 | 退出码 |
| --- | --- | --- | --- | --- |
| deny-open | 静态 `target-openat` 读 `/etc/hostname` | 只给 test 目录 | `fd=-1 errno=13` | 13 |
| allow-open | 同上 | 加 `/etc` | `fd=4 errno=0` | 0 |
| read-exact-allow | 同上 | `=/etc/hostname` 精确条目 | `fd=4 errno=0` | 0 |
| read-exact-deny | 同上读 `/etc/shadow` | 同上（精确只放 hosts） | `fd=-1 errno=13` | 13 |
| deny-openat2 | 静态 `target-openat2`（`openat2(437)` + `open_how`） | 只给 test 目录 | `fd=-1 errno=13` | 13 |
| deny-write | 静态目标写 `/tmp/dshago-ptrace-should-not-exist.tmp` | READ 有 `/tmp`、**WRITE 为空** | `fd=-1 errno=13`（`no-write-allowlist`） | 13 |
| write-exact-allow | 静态目标写 `$CORTEX_ROOT/tmp/dshago-ptrace-exact-write.tmp` | WRITE 只有 `=<该文件>` | `fd=4 errno=0` | 0 |
| write-exact-deny | 同上（换成另一个精确条目） | WRITE `=…/other-name.tmp` | `fd=-1 errno=13` | 13 |
| symlink-escape | 软链 `escape-link → /etc/hostname` | 只给 test 目录 | `fd=-1 errno=13`（`rule=symlink-escape`） | 13 |
| child-follow | `sh -c "target-openat /etc/hostname r"` | 只给 test 目录 | 2 个 pid 被跟，后代那次 open 被拒 | 13 |
| threads | 4 线程各自 `openat` | 只给 test 目录 | `threads=4 denied=4 allowed=0` | 13 |
| connect-allow | 静态 `target-connect` 连 127.0.0.1:45997 | `--connect 127.0.0.1:45997` | `rc=0 errno=0` | 0 |
| connect-deny | 同上连 45996（未在白名单） | 同上 | `rc=-1 errno=13` | 13 |
| connect-audit | 连 45996（未在白名单） | `--connect-audit`（只审计） | `rc=-1 errno=111`（ECONNREFUSED，未被拦） | 111 |
| connect-enforce-allow | 连 45997 | `DSHAGO_PTRACE_CONNECT=enforce` + `_ALLOW=127.0.0.1:45997` | `rc=0 errno=0` | 0 |
| connect-enforce-deny | 连 45996 | 同上 | `rc=-1 errno=13` | 13 |
| exec-exact-allow | `sh -c target-openat …`（sh 再 exec 目标） | `--exec =<目标路径>` | 目标内 open 正常（`fd=4`） | 0 |
| exec-exact-deny | 同上 | `--exec =/nonexistent/...` | `sh: Permission denied` | 126 |
| fastpath-deny-open | 同 deny-open | 默认 fastpath | `errno=13`，`stops=8`/`seccomp_events=6` | 13 |
| syscall-deny-open | 同 deny-open | `DSHAGO_PTRACE_FASTPATH=0` | `errno=13`，`stops=104`/`seccomp_events=0` | 13 |
| fastpath-deny-connect | 同 connect-deny | 默认 fastpath | `errno=13`，`stops=8` | 13 |
| syscall-deny-connect | 同 connect-deny | `DSHAGO_PTRACE_FASTPATH=0` | `errno=13`，`stops=114` | 13 |
| dev-null-allow | 静态目标写 `/dev/null` | READ 只给 test 目录、**WRITE 完全不配** | `fd=4 errno=0`，审计 `rule=builtin-dev-null` | 0 |
| node-supervised | **真 node** `-e '读+越界写'` | 25 条严格 READ/WRITE，**不含虚拟根** | `node-ok v26.14.0`；越界写 `EACCES` | 0 |
| static-deny | **裸 svc 目标**（`target-svc.s`，无 libc、无 loader） | test 目录 + `/tmp` | `errno=13` | 13 |

点几个关键含义：

- **只配了哪类才管哪类**：`deny-write` 里 READ 有 `/tmp` 却仍拒绝写 —— 因为 WRITE 未配置时写意图一律拒；
  `allow-open` 里同一个调用加了 `/etc` 就放行。
- **`openat2` 的 flags 在 `struct open_how` 里**（x2 是指针），早期实现读指针值导致「写意图」判错，已修。
- **真 node 那条是「严格白名单」**：早期版本 READ 里带了 `$CORTEX_ROOT`，而本容器 `realpath($CORTEX_ROOT)`
  就是虚拟根 `/`，等于全盘放行 —— 那条证据是假的（已被 `list_add()` 的「不许自动加 `/`」守卫 + 脚本改为逐目录
  给白名单修掉）。现在 25 条目录级白名单下 node 能正常启动，同时 `/etc/dshago-ptrace-should-not-exist.tmp`
  被拒（node 自己捕获 `EACCES`）。
- **裸 svc 证明拦的是内核 syscall 入口**：`PTRACE_SYSCALL` 不看 libc 包装，静态链接 / 无 libc / 自己 `svc #0`
  一样被拦；seccomp 装没装也无关。
- **快路径不改变判定语义**：上面 `fastpath-*` 与 `syscall-*` 是同一用例的两条路径，拒绝都是
  `EACCES(13)`；差别只在 stop 次数（8 vs 104/114）——这就是 4.1/§4 性能差距的来源。

### 3.1 审计 JSONL 摘录（`test-output/deny-open.jsonl`）

```json
{"ts":1796849363323,"pid":43570,"syscall":"openat","nr":56,"class":"open",
 "target":"/etc/hostname","access":"read","decision":"deny","rule":"none",
 "reason":"not-in-read-allowlist","mode":"enforce","errno":13}
```

```json
{"ts":1796849363360,"pid":43583,"syscall":"openat","nr":56,"class":"open",
 "target":"/home/sfghhb/work/dsh-ago/native/ptrace-supervisor/test/escape-link",
 "access":"read","decision":"deny","rule":"symlink-escape","reason":"symlink-escape","mode":"enforce","errno":13}
```

`rule` 在放行时是**命中的那条前缀**（例：`rule:/opt`、`rule:/usr`、`rule:connect:127.0.0.1:45997`），
诊断「白名单写太宽」最有用；`--print-config` 会把最终条目逐条打印。

## 4. 开销（实测，`scripts/deep-ptrace.sh bench`；原始输出 `test-output/bench.txt`）

**v1.1 快路径 vs 回退路径**（同一台容器、同一 workload；fastpath 用默认 probe，回退路径用
`DSHAGO_PTRACE_FASTPATH=0` 强制）：

| 场景 | 基线（不跟） | fastpath（seccomp RET_TRACE） | syscall 回退（旧行为） |
| --- | --- | --- | --- |
| `openat` 5000 次（放行） | 2.2 µs/次 | **23.4 µs/次** | 51.8 µs/次 |
| `openat` 5000 次（拒绝） | 2.2 µs/次 | 34.8 µs/次 | 33.7 µs/次 |
| 同一 5000 openat 的 **ptrace stop 次数** | — | **5006（5005 个 seccomp event）** | 20106 |
| `node -e 1` 启动（9 次取最小） | 30 ms | **33 ms（+3 ms）** | 49 ms（+19 ms） |
| `node -e 1` 的 **stop 次数** | — | **35** | 1458 |
| `/bin/true` 启动（9 次取最小） | 3 ms | 7 ms | 7 ms |
| `node -e 1` 决策条数 | — | 21 条 | 21 条 |

**为什么快**：`PTRACE_SYSCALL` 会让被跟进程在**每个** syscall 停两次（entry + exit），
代价与「进程做了多少 syscall」线性相关；快路径只在 5 个目标 syscall 的 seccomp event 上停**一次**。
放行时 `PTRACE_CONT` 直接走，拒绝时为了把返回值从内核的 `-ENOSYS` 钉成 `-EACCES`，
才临时用一次 `PTRACE_SYSCALL` 收 exit-stop（所以**拒绝**的 µs 开销与旧路径接近，**放行**大幅下降）。

> 注意：容器里 `seccomp(2)` 是 `ENOSYS`（gVisor 系），快路径的 filter 走 `prctl(PR_SET_SECCOMP)` 安装；
> 探针（`probe_seccomp_fastpath()`）先验证「装得上 + 收得到 `PTRACE_EVENT_SECCOMP`」，任一条不成立
> 就回退旧路径（`[ptrace] fastpath=off (...)`，`--selftest` 的 JSON 里 `"fastpath":false`）。

### 4.1 deep 档真实 boot（`server/start.js`，deep-research 档，本容器，端口 7095/3095）

同一份 runtime/白名单，分别 `DSHAGO_PTRACE=off` / 默认 fastpath / `DSHAGO_PTRACE_FASTPATH=0`，
boot = 从 spawn 到反代 `GET /` 返回 200 的墙钟时间；原始日志在
`native/ptrace-supervisor/test-output/deep-boot/`（`boot-off.log` / `boot-fastpath.log` /
`boot-syscall.log` / `boot-connect-enforce.log` + `summary.txt`）：

| 配置 | boot（min） | ptrace 层开销 | ptrace stop 次数（这次 boot） |
| --- | --- | --- | --- |
| `DSHAGO_PTRACE=off` | **4.76 s** | — | — |
| fastpath（默认） | **6.58 s** | +1.8 s | **12 368**（12 307 个 seccomp event） |
| syscall 回退 | **10.32 s** | +5.6 s | 303 551 |
| connect enforce（本地端口白名单，默认 fastpath） | **6.66 s** | +1.9 s | 12 367 |

即 deep boot **10.3 s → 6.6 s（−36%）**，ptrace stop **30.4 万 → 1.24 万（1/24.6）**。
boot 期间 `denies=39~47`，全部是容器自身账本/加载器探测的路径
（`$CORTEX_ROOT/var/lib/cortex/owners|hardlinks`、`/lib/libdl.so`、`run/cortex/listening/<port>`），
与 dsh 功能路径无关（`failopens=0`，反代 200、上游 401＝未配模型凭据的预期行为）。
`connect enforce` 那次 boot 同样 200 —— 证明 start.js 传的本地端口白名单（7070/8080 或实际端口）
足够让 dsh 与自己的上游/反代完成握手，切 enforce 不会把自己挡死。

## 5. 与 dsh 的集成（`server/start.js`，已落地）

- `TIER_PLANS['deep-research']` 增加 `ptrace: true`；档位汇总行新增 `ptrace=` 字段
  （`on(<产物名>)` / `skip(<原因>)` / `off`）。
- 产物解析 `resolvePtraceCandidates()`：显式 `DSHAGO_PTRACE_BIN` > 平台优先（Android 先
  `build/android-arm64/`，否则先 host 产物）> 两个根（`RUNTIME_ROOT`、仓库根）。
- **可用性唯一判据 = `--selftest`**（`spawnSync`，6s 超时，正常 <30 ms）：架构不对/内核不支持/无权限
  全在自检暴露，失败即 `[deep] ptrace=skip (<原因>)`，**不阻塞启动**。实测发现 host 容器上
  android 产物会 `invalid ELF header` 失败 → 自动落到 host 产物，dev/test 环境同样能用。
- spawn 变成 `[supervisor --audit <DSH_HOME>/ptrace-audit.jsonl --mode <mode> -- <node> <dshArgs...>]`，
  白名单经 env 传入（`DSHAGO_PTRACE_READ/WRITE/EXEC/CONNECT* /MODE/FASTPATH`），默认**目录级粗白名单**；
  `DSHAGO_PTRACE=off` 一键回到旧行为。
- **connect 白名单带本地端口**（v1.1）：`buildPtracePolicy()` 总是把 dsh 自己的
  `127.0.0.1:<DSH_PORT>`、`127.0.0.1:<PROXY_PORT>`（默认 7070/8080，另含 `localhost`/`[::1]`
  写法）放进 connect 白名单，**默认模式仍是 `audit`（只审计不拦）**；`DSHAGO_PTRACE_CONNECT_MODE=enforce`
  （或旧的 `DSHAGO_PTRACE_CONNECT=<host:port,…>`）才真拦 —— 这样切 enforce 时不会把自己挡死。
  启动日志会打印模式与条数（`connect=audit(只审计不拦，白名单 6 条含本地端口 6 条)` /
  `connect=enforce(按 host:port 拦截，…)`）。
- **fastpath 如实汇报**：`--selftest` 的 JSON 增加 `fastpath`/`stops`/`seccomp_events` 字段，
  start.js 用自检结果打印 `fastpath=seccomp(RET_TRACE 快路径)` 或 `fastpath=syscall(PTRACE_SYSCALL 回退)`；
  supervisor 自己的 start/done 行也带 `fastpath=`、`stops=`、`seccomp_events=`，便于线上核对。
- **信号**：`dshChild.pid` 现在是 supervisor 的 pid。supervisor 把 `SIGTERM/SIGINT/SIGHUP/SIGQUIT`
  转发给 node（`PTRACE_O_EXITKILL` 兜底），退出码/信号原样透传（实测：node 装 `SIGTERM` handler
  时 supervisor 退出码 = 7，无 handler 时 = 143）。
- 替换了旧的假文案（`[deep] ptrace=on(seccomp denylist)；FUSE skipped`）：
  现在 ptrace 的状态与 seccomp/preload 各自独立如实汇报。

### 5.1 端到端验收（真实 deep 档 boot，本容器，端口 7095/3095 避开 3080/8080）

v1.1 实测（`server/start.js` 真实 deep-research 档，`/tmp/ptrace-boot/boot.sh` 跑法见 §4.1）：

```
[start] 控制膜：tier=deep-research ... seccomp=on preload=skip(无产物) ptrace=on(ptrace-supervisor)
[deep] ptrace=on（路径级 supervisor，只拦 openat/openat2/connect/execve/execveat；fastpath=seccomp(RET_TRACE 快路径)）
[deep] ptrace 白名单：read=20 条 write=6 条 exec=8 条 connect=audit(只审计不拦，白名单 6 条含本地端口 6 条)
[deep] ptrace 审计：<DSH_HOME>/ptrace-audit.jsonl；模式 enforce；connect 模式 audit；关掉它：DSHAGO_PTRACE=off
[ptrace] start mode=enforce fastpath=seccomp read=23 write=8 exec=9 connect=audit(6) audit=…
[ptrace] fastpath=seccomp (RET_TRACE：只对这 5 个 syscall 停一次)
[ptrace] enforcement on (target exec'd pid=4584)
[ptrace] done exit=0 decisions=12307 denies=39 failopens=0 stops=12368 seccomp_events=12307 fastpath=seccomp syscall_info=yes
```

反代 `GET /` = 200、上游 = 401（未配模型凭据的预期行为）；boot 6.58 s。
同一环境 `DSHAGO_PTRACE_FASTPATH=0`：`stops=303551`、boot 10.32 s（行为一致，仅慢）。

### 5.2 假 dsh + 真 deep 档全家桶（上一轮验收，保留）

```
[start] 控制膜：tier=deep-research ... seccomp=on preload=skip(无产物) ptrace=on(ptrace-supervisor)
[deep] ptrace=on（路径级 supervisor，只拦 openat/openat2/connect/execve/execveat；fastpath=seccomp(RET_TRACE 快路径)）
[deep] ptrace 白名单：read=21 条 write=7 条 exec=9 条 connect=audit(只审计不拦，白名单 6 条含本地端口 6 条)
[ptrace] enforcement on (target exec'd pid=44762)
[seccomp] installed=1 ... rules=21 action=ERRNO:EACCES
[membrane] registerHooks installed; policy=... profile=deep-research rules=18
fake-dsh: pid=44762 node=v26.14.0 port=45990
fake-dsh: write-allowed ok
fake-dsh: write-forbidden blocked ERR_ACCESS_DENIED
[ptrace] done exit=0 decisions=107 denies=8 failopens=0 stops=… seccomp_events=… fastpath=seccomp syscall_info=yes
```

- **107 条决策 / 8 条拒绝**，8 条全是**容器自身账本**（`$CORTEX_ROOT/var/lib/cortex/owners|hardlinks`）
  与 loader 的 `/lib/libdl.so` 回退探测 —— 也就是说这套目录级白名单**没有挡住 dsh 的任何功能路径**
  （membrane / seccomp / pm-shim / 插件 patch 全部照常装上，node 正常启动退出）。
- 跟了 3 个 pid（node 主线程 + 它起的线程），退出码与 node 一致（0）。

## 6. 绕过与不做

- **静态链接 / 裸 `svc` / 无 libc 目标**：拦得住 —— 拦的是内核 syscall 入口（§3 `static-deny`）。
  seccomp 装没装、目标是不是动态链接，都无关。
- **`fork` 后 exec 的子孙**：`TRACEFORK/VFORK/CLONE` 自动跟随；多级 exec 后 pid 不变（容器实测 2 pid 被跟）。
- **`vfork` + `execve` 组合、`clone3`**：跟随靠 `TRACECLONE`（含 CLONE_THREAD/CLONE_VM），容器实测 4 线程全部被跟。
- **不做（明确）**：
  1. 只覆盖 5 个 syscall：已打开 fd 上的 `write/sendto`、`rename/unlink/mkdir`、`chmod`、`mmap` 等
     没有路径级判定（写意图靠 open 拦，但 `O_RDONLY` 打开的 fd 上的 `write` 不会拦）。
  2. 不做 FUSE、不做网络 payload 检查（`connect` 只看目标地址）。
  3. 容器不遵守 `PTRACE_O_TRACESYSGOOD`（所有 syscall-stop 都是 `sig=5`、`status>>16==0`，
     `PTRACE_GET_SYSCALL_INFO` 恒 `op=NONE`）→ 靠自适应判据区分真假 `SIGTRAP`；
     真内核走 `0x80`/`GET_SYSCALL_INFO` 快路径（未在真机回归，见 §7 风险）。
  4. 快路径的 **`RET_TRACE` 依赖 seccomp 可用**：Android 上 `prctl(PR_SET_SECCOMP)` 从 API 28
     起对 App 可用；更老/被裁剪的内核会在探针或安装处失败并自动回退（不影响功能，只回到旧性能）。

## 7. 设备（Android）可行性与风险

- **交叉产物已就绪**：`build/android-arm64/ptrace-supervisor` 42376 B，AArch64 PIE，
  `INTERP=/system/bin/linker64`，`NEEDED libc.so/libm.so`（NDK r27c sysroot + lld + compiler-rt builtins，
  `-nostdlib` 绕开 `-lgcc`）。打包已接进 `scripts/pack-runtime.sh` / `scripts/release-runtime.sh`
  （`--check` 实测：深控条目 3/3、可执行位 `-rwxr-xr-x` 保留）。
- **快路径在真 bionic 下同样工作**：`scripts/deep-ptrace.sh bionic`（真 `/system/bin/linker64`）
  自检 JSON：`{"selftest":true,...,"exit":13,"stops":21,"seccomp_events":19,"fastpath":true}`
  —— 与 host 产物行为一致（`prctl` 安装 filter、seccomp event 正常投递）。
- **不需要 root**：本容器 uid=1000、CapEff=0、无 yama 都能 attach。真机只要「App 进程 fork 出的子进程」
  就满足父子关系，不需要 `CAP_SYS_PTRACE`、不需要 su。
- **风险 1（SELinux）**：本容器 `Disabled`，**无法验证** Android 的 `deny ptrace` 机型
  （`/system/bin/linker64` 下的 bionic 目标 + SELinux 的 `ptrace` 权限检查）。判据只有自检：
  被拦 = `--selftest` 失败 = `[deep] ptrace=skip`，不阻塞业务。
- **风险 2（yama/`ptrace_scope`）**：`scope=1`（Android 常见默认）允许父子，OK；`scope=2/3` 要求
  `CAP_SYS_PTRACE`，会失败并降级。
- **风险 3（未在真机回归）**：`PTRACE_O_TRACESYSGOOD` 真路径（`0x80` 判定）、
  `GET_SYSCALL_INFO`、bionic 下 `/proc/pid/mem` 可读性 —— 都只在容器走过 fallback 路径。
  真机首次启用前建议先跑一次 `scripts/deep-ptrace.sh selftest`（Android 产物版）再看 `[deep] ptrace=` 行。
- **风险 4（容器特有行为，已规避）**：本容器 exec hook 会在 `PTRACE_EVENT_EXEC` **之后**再开一次
  **目标 ELF 自身**（多级 exec）；白名单没给目标所在目录时，目标以 `127 cannot open target ELF` 死掉
  （fail-closed，不是崩）。真机 loader 在 exec 完成前映射 ELF，通常无此现象，但真机若同样多级 exec，
  白名单必须包含**目标自己所在目录**。

## 7.1 真机 bionic 实测（Android 10 / SDK 29）—— 修掉一个必崩的坑

**现象（真机，修前）**：`--selftest` 在 `[ptrace] enforcement on` 之后拒绝
`/dev/null`、`/sys/fs/selinux/null` 两次写 open，然后 `done exit=139`
（`{"selftest":false,...,"exit":139}`）—— 目标 SIGSEGV，deep 档整层被自检门控静默跳过。

**根因**：Android 的 linker 在 `execve` 之后、进 `main` 之前会
`open("/dev/null", O_RDWR)`（失败退 `/sys/fs/selinux/null`）来修补 0/1/2 号 fd；
自检把 WRITE 白名单设成「一个必然不存在的目录」＝**全部写意图都拒**，
于是 bionic 的 stdio 起不来，进程当场 SIGSEGV。glibc 上 `ld.so` 不开 `/dev/null`，所以
本容器（host 构建）一直看不到这个问题 —— 是真机专属的**策略**缺陷，不是寄存器/时序缺陷。

**修复**：新增 `is_builtin_dev_allow()`，对 `/dev/null`、`/sys/fs/selinux/null`、`/dev/zero`
的 open **无条件放行**（审计 `rule=builtin-dev-null`），位置在写意图判定**之前**
（「WRITE 未配置 ⇒ 一律拒写」也不能拒空设备）。写空设备没有副作用，永不该拒。

**修复后真机（本容器内用真 `/system/bin/linker64` 复现同一环境）**：

```
$ scripts/deep-ptrace.sh bionic                      # 真 bionic 下跑 android 产物
[ptrace] deny openat pid=… target=…/dshago-ptrace-bionic-selftest.tmp access=write reason=not-in-write-allowlist
[ptrace] done exit=13 decisions=19 denies=1 failopens=0
{"selftest":true,"trace":true,"get_syscall_info":true,"exit":13,"expected_exit":13,
 "decisions":19,"denies":1,"failopens":0,"arch":"aarch64","version":"1.0.0"}
```

真 bionic 目标的端到端（同一环境）：`bionic --read /system:/apex --write /data/local/tmp -- /system/bin/sh -c '…cat /vendor/build.prop…'`
→ `/vendor` 那次读被拒（`EACCES`）、**shell 存活并继续打印**，证明 bionic 下
`x8=-1`+`x0=-EACCES` 的交付是干净的（arm64 没有 x86 的 `orig_ax/orig_x0`，无需额外处理）。

**怎么在本地复现真机问题**（这次全靠它定位）：容器对「动态 ELF 的 exec」会强行套 glibc
`ld-linux`（android 产物直接跑报 `invalid ELF header`），因此
`scripts/deep-ptrace.sh bionic` 会编一个**静态**启动器（静态 ELF 不走 cortex hook）把控制权
直接交给真 `/system/bin/linker64`，于是本地就跑在真 bionic 上。`evidence` 现在也会附带
`test-output/bionic-selftest.txt`。

**已知本机不能组合的场景**：bionic supervisor + 容器里的 glibc node —— glibc node 的
`INTERP=/lib/ld-linux-aarch64.so.1` 在真实文件系统里不存在（容器靠 hook 提供虚拟路径），
execve 直接 ENOENT/127。真机上目标是 bionic node，不存在这个组合，故不影响结论。

**真机路径坑（顺带发现）**：`/system/lib64/libc.so` 是指向 `/apex/...` 的软链，READ 白名单
只给 `/system` 会把库加载判成 `symlink-escape` 拒掉（现象：`library "libc.so" not found`）。
白名单必须同时给 `/apex` —— `server/start.js` 的默认 READ 已包含 `/system`、`/apex`。

## 8. 容器踩坑清单（改代码前必读）

1. libc `ptrace()` 被 hook 伪造成 EPERM → 一律 `syscall(117)`。
2. `TRACESYSGOOD` 不生效、`GET_SYSCALL_INFO` 恒 `NONE` → 自适应 `classify_stop()`。
3. **多级 exec 后 `/proc/<pid>/mem` 读会 `EIO(5)`**：旧 fd 失效，`read_cstring/read_bytes` 失败时
   **重开一次** mem fd 再读（这条修复才让「孙进程」那次拒绝生效）。
4. **`execvp` 的 PATH 搜索会被自家白名单拒掉** → 引导期豁免（`g_started`，`PTRACE_EVENT_EXEC` 后开闸）。
5. **空设备必须无脑放行**（§7.1）：bionic linker 启动时要写 `/dev/null`，拒了必 SIGSEGV(139)。
6. **路径虚拟化**：`realpath($CORTEX_ROOT/x)` 返回**虚拟**路径（`$CORTEX_ROOT` → `/`），
   白名单要两种写法都给；且 `list_add()` **禁止**自动加入 `realpath == "/"` 的条目
   （`/` 会匹配一切绝对路径 = 全盘放行）。
7. `PTRACE_SETOPTIONS` 的返回值不是 0/1 语义（早期 `return options` 让 main 误判失败）。
8. 容器会上报 `PTRACE_EVENT_EXIT(6)`，已按事件处理。
9. **Android `/system/lib64/*` 是到 `/apex/...` 的软链**，白名单缺 `/apex` ⇒ 库加载被
   `symlink-escape` 拒掉。
10. **`seccomp(2)` 在本容器是 `ENOSYS(38)`**（gVisor 系仿真层）→ 快路径 filter 先试 `seccomp(2)`、
    遇 `ENOSYS` 回退 `prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &prog)`；两条路都先
    `PR_SET_NO_NEW_PRIVS`（容器允许）。**不要**因为 `ENOSYS` 就判快路径不可用 —— 探针要真发
    一次会被 trace 的 `openat` 并确认收到 `PTRACE_EVENT_SECCOMP` 才算可用。
11. 快路径的**拒绝**仍要一次 `PTRACE_SYSCALL` 的 exit-stop（否则返回值是内核覆盖后的 `-ENOSYS`，
    拿不到 `EACCES`）；这是「拒绝 µs 不降、放行 µs 大降」的原因，不是 bug。

## 9. 文件清单

| 文件 | 说明 |
| --- | --- |
| `native/ptrace-supervisor/src/ptrace_supervisor.c` | 唯一源码（~1700 行，`-O2 -Wall -Wextra` 零警告；含 seccomp RET_TRACE 快路径 + 探针/回退） |
| `native/ptrace-supervisor/README.md` | 用法/语义/容器坑/未做项 |
| `native/ptrace-supervisor/build-host-glibc.sh` | host 产物 + 静态取证目标 + 自检 |
| `native/ptrace-supervisor/build-android-arm64.sh` | NDK 交叉产物（bionic PIE） |
| `native/ptrace-supervisor/test/target-{openat,openat2,connect,threads}.c` | 静态测试目标 |
| `native/ptrace-supervisor/test/target-svc.s` | **裸 svc** 目标（无 libc，证明拦内核入口） |
| `native/ptrace-supervisor/test-output/` | 18 项验收的 stdout + 审计 JSONL + `summary.json` + `bench.txt`（fastpath vs syscall）+ `bionic-selftest.txt`（真 bionic 自检） |
| `scripts/deep-ptrace.sh` | `build/selftest/bionic/info/evidence/bench/run`（含容器路径别名处理、fastpath/syscall 对照、精确匹配/connect 模式取证、真 bionic 复现） |
| `server/start.js` | deep 档集成：`ptrace:true`、自检门控（含 fastpath 字段）、本地端口 connect 白名单、spawn 包裹、信号转发、`fastpath/connect 模式`日志 |
| `scripts/pack-runtime.sh` / `scripts/release-runtime.sh` | 把 Android 产物打进 runtime（含可执行位与清单项） |
