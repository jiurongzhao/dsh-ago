# CONTROL-PTRACE 刀 C4 — 路径级 ptrace supervisor（实测报告）

> 产物：`native/ptrace-supervisor/`（C 源 + host/Android 两套构建 + 静态测试目标）、`scripts/deep-ptrace.sh`、本文件。
> 原始证据：`native/ptrace-supervisor/test-output/`（每次 `scripts/deep-ptrace.sh evidence` 覆盖刷新）。
> 结论：**在本容器（uid=1000、CapEff=0、无 root、SELinux Disabled、内核未开 yama）下可用** ——
> 自检通过、12 项验收矩阵全绿（failopen 全 0）、拒绝以 `EACCES(13)` 交付给目标程序、
> node 真实目标在严格白名单下能起来且越界写真的被拒；已接进 `server/start.js` 的 deep 档并随 runtime 打包。

## 0. 概览

| 项 | 值 |
| --- | --- |
| 控制层 | `openat(56)` / `openat2(437)` / `open=1024` / `connect(203)` / `execve(221)` / `execveat(281)` |
| 判定 | 白名单前缀匹配；**规范路径（realpath）优先**，字面命中而规范不命中 ⇒ `symlink-escape` 拒绝 |
| 交付 | entry-stop 时 `x8=-1` + `x0=-EACCES(13)`，exit-stop 再钉一次 `x0`（挡住内核覆写） |
| 权限 | **不需要 root**：fork + 子进程 `PTRACE_TRACEME`，父子同 uid 即可 attach（容器内实测通过） |
| 覆盖率 | 线程/子进程/孙进程自动跟随（`TRACECLONE`/`TRACEFORK`/`TRACEVFORK`）；多级 exec 后被跟 pid 自动迁移 |
| 产物 | host glibc 74800 B（取证用）、`build/android-arm64/ptrace-supervisor` 35768 B（bionic PIE，随 runtime 发布） |
| 开关 | `DSHAGO_PTRACE=off` 关整层；`DSHAGO_PTRACE_MODE=audit` 只看不拦；`DSHAGO_PTRACE_CONNECT=audit` 连接只审计 |
| 验收 | `scripts/deep-ptrace.sh {build,selftest,bionic,info,evidence,bench,run}` |

## 1. 环境（`scripts/deep-ptrace.sh info` 实测）

| 项 | 值 | 对本层的影响 |
| --- | --- | --- |
| uname | Linux 5.10.134 aarch64（Cortex 终端容器 + glibc 兼容层） | ptrace 走内核原生 ABI，与宿主机同构 |
| uid/gid | 1000/1000（cortex） | 靠父子关系 attach，不靠 CAP_SYS_PTRACE |
| CapEff | `0000000000000000` | 无任何 capability，仍然可用（关键结论） |
| Seccomp | 0（当前进程） | 与 seccomp 层正交：`PTRACE_SYSCALL` 拦的是内核入口，seccomp 拦不拦都一样 |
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

## 3. 验收矩阵（`scripts/deep-ptrace.sh evidence`，12 项全绿）

`test-output/summary.json`（本次运行）：`failopen` 全 0，`bootstrap` 全是引导期豁免。

| 用例 | 目标 | 白名单 | 结果 | 退出码 |
| --- | --- | --- | --- | --- |
| deny-open | 静态 `target-openat` 读 `/etc/hostname` | 只给 test 目录 | `fd=-1 errno=13` | 13 |
| allow-open | 同上 | 加 `/etc` | `fd=4 errno=0` | 0 |
| deny-openat2 | 静态 `target-openat2`（`openat2(437)` + `open_how`） | 只给 test 目录 | `fd=-1 errno=13` | 13 |
| deny-write | 静态目标写 `/tmp/dshago-ptrace-should-not-exist.tmp` | READ 有 `/tmp`、**WRITE 为空** | `fd=-1 errno=13`（`no-write-allowlist`） | 13 |
| symlink-escape | 软链 `escape-link → /etc/hostname` | 只给 test 目录 | `fd=-1 errno=13`（`rule=symlink-escape`） | 13 |
| child-follow | `sh -c "target-openat /etc/hostname r"` | 只给 test 目录 | 2 个 pid 被跟，后代那次 open 被拒 | 13 |
| threads | 4 线程各自 `openat` | 只给 test 目录 | `threads=4 denied=4 allowed=0` | 13 |
| connect-allow | 静态 `target-connect` 连 127.0.0.1:45997 | `--connect 127.0.0.1:45997` | `rc=0 errno=0` | 0 |
| connect-deny | 同上连 45996（未在白名单） | 同上 | `rc=-1 errno=13` | 13 |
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

## 4. 开销（实测，`scripts/deep-ptrace.sh bench`）

| 场景 | 基线 | 被跟 | 差 |
| --- | --- | --- | --- |
| `/bin/true` 启动（9 次取最小） | 4 ms | 7 ms | **+3 ms 固定** |
| `openat` 微基准 20000 次（程序内计时） | 2.4 µs/次 | 放行 49.9 µs/次、拒绝 35.4 µs/次 | **×15～×21** |
| `node -e 1` 启动（9 次取最小） | 33 ms | 48 ms | **+15 ms** |
| node 2000 × `readFileSync`（上一轮） | 17 ms | 256 ms | ≈15× |
| `node -e 1` 决策条数 | — | 21 条 | 只有 1 条 deny（容器自身账本写） |

**根因**：`PTRACE_SYSCALL` 会让被跟进程在**每个** syscall 上停两次（entry + exit），
不是只停我们关心的 5 个。所以代价与「进程做了多少 syscall」线性相关 —— 上面每次 openat 的
~50 µs 里，绝大部分花在「这条 syscall 与我无关，但仍要停一次 + 读一次 `/proc/<pid>/mem`」。
**结论**：deep 档用它做路径级兜底是可接受的（node 起步 +15 ms、稳态 ×15 于纯 IO 密集小文件循环），
但**不是**给高吞吐 IO 场景用的。改进方向见 §6。

## 5. 与 dsh 的集成（`server/start.js`，已落地）

- `TIER_PLANS['deep-research']` 增加 `ptrace: true`；档位汇总行新增 `ptrace=` 字段
  （`on(<产物名>)` / `skip(<原因>)` / `off`）。
- 产物解析 `resolvePtraceCandidates()`：显式 `DSHAGO_PTRACE_BIN` > 平台优先（Android 先
  `build/android-arm64/`，否则先 host 产物）> 两个根（`RUNTIME_ROOT`、仓库根）。
- **可用性唯一判据 = `--selftest`**（`spawnSync`，6s 超时，正常 <30 ms）：架构不对/内核不支持/无权限
  全在自检暴露，失败即 `[deep] ptrace=skip (<原因>)`，**不阻塞启动**。实测发现 host 容器上
  android 产物会 `invalid ELF header` 失败 → 自动落到 host 产物，dev/test 环境同样能用。
- spawn 变成 `[supervisor --audit <DSH_HOME>/ptrace-audit.jsonl --mode <mode> -- <node> <dshArgs...>]`，
  白名单经 env 传入（`DSHAGO_PTRACE_READ/WRITE/EXEC/CONNECT/MODE`），默认**目录级粗白名单**；
  `DSHAGO_PTRACE=off` 一键回到旧行为。
- **信号**：`dshChild.pid` 现在是 supervisor 的 pid。supervisor 把 `SIGTERM/SIGINT/SIGHUP/SIGQUIT`
  转发给 node（`PTRACE_O_EXITKILL` 兜底），退出码/信号原样透传（实测：node 装 `SIGTERM` handler
  时 supervisor 退出码 = 7，无 handler 时 = 143）。
- 替换了旧的假文案（`[deep] ptrace=on(seccomp denylist)；FUSE skipped`）：
  现在 ptrace 的状态与 seccomp/preload 各自独立如实汇报。

### 5.1 端到端验收（本容器，假 dsh + 真 deep 档全家桶，端口 45990/45991 避开 3080/8080）

```
[start] 控制膜：tier=deep-research ... seccomp=on preload=skip(无产物) ptrace=on(ptrace-supervisor)
[deep] ptrace=on（路径级 supervisor，只拦 openat/openat2/connect/execve/execveat）
[deep] ptrace 白名单：read=21 条 write=7 条 exec=9 条 connect=audit(只审计不拦)
[ptrace] enforcement on (target exec'd pid=44762)
[seccomp] installed=1 ... rules=21 action=ERRNO:EACCES
[membrane] registerHooks installed; policy=... profile=deep-research rules=18
fake-dsh: pid=44762 node=v26.14.0 port=45990
fake-dsh: write-allowed ok
fake-dsh: write-forbidden blocked ERR_ACCESS_DENIED
[ptrace] done exit=0 decisions=107 denies=8 failopens=0 syscall_info=yes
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
  1. **没做 seccomp-BPF `SECCOMP_RET_TRACE` 快路径** —— 这是 §4 那个 ×15 开销的正解
     （seccomp 只在 5 个目标 syscall 上 `RET_TRACE`，其余全 `ALLOW`，省掉「每条 syscall 停两次」）。
     这就是本层唯一没做的性能优化，也是它当前最大的短板。
  2. 只覆盖 5 个 syscall：已打开 fd 上的 `write/sendto`、`rename/unlink/mkdir`、`chmod`、`mmap` 等
     没有路径级判定（写意图靠 open 拦，但 `O_RDONLY` 打开的 fd 上的 `write` 不会拦）。
  3. 不做 FUSE、不做网络 payload 检查（`connect` 只看目标地址）。
  4. 容器不遵守 `PTRACE_O_TRACESYSGOOD`（所有 syscall-stop 都是 `sig=5`、`status>>16==0`，
     `PTRACE_GET_SYSCALL_INFO` 恒 `op=NONE`）→ 靠自适应判据区分真假 `SIGTRAP`；
     真内核走 `0x80`/`GET_SYSCALL_INFO` 快路径（未在真机回归，见 §7 风险）。

## 7. 设备（Android）可行性与风险

- **交叉产物已就绪**：`build/android-arm64/ptrace-supervisor` 35768 B，AArch64 PIE，
  `INTERP=/system/bin/linker64`，`NEEDED libc.so/libm.so`（NDK r27c sysroot + lld + compiler-rt builtins，
  `-nostdlib` 绕开 `-lgcc`）。打包已接进 `scripts/pack-runtime.sh` / `scripts/release-runtime.sh`
  （`--check` 实测：深控条目 3/3、可执行位 `-rwxr-xr-x` 保留）。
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

## 9. 文件清单

| 文件 | 说明 |
| --- | --- |
| `native/ptrace-supervisor/src/ptrace_supervisor.c` | 唯一源码（~1400 行，`-O2 -Wall -Wextra` 零警告） |
| `native/ptrace-supervisor/README.md` | 用法/语义/容器坑/未做项 |
| `native/ptrace-supervisor/build-host-glibc.sh` | host 产物 + 静态取证目标 + 自检 |
| `native/ptrace-supervisor/build-android-arm64.sh` | NDK 交叉产物（bionic PIE） |
| `native/ptrace-supervisor/test/target-{openat,openat2,connect,threads}.c` | 静态测试目标 |
| `native/ptrace-supervisor/test/target-svc.s` | **裸 svc** 目标（无 libc，证明拦内核入口） |
| `native/ptrace-supervisor/test-output/` | 12 项验收的 stdout + 审计 JSONL + `summary.json` + `bench.txt` + `bionic-selftest.txt`（真 bionic 自检） |
| `scripts/deep-ptrace.sh` | `build/selftest/bionic/info/evidence/bench/run`（含容器路径别名处理与真 bionic 复现） |
| `server/start.js` | deep 档集成：`ptrace:true`、自检门控、spawn 包裹、信号转发、日志 |
| `scripts/pack-runtime.sh` / `scripts/release-runtime.sh` | 把 Android 产物打进 runtime（含可执行位与清单项） |
</content>
</file>
