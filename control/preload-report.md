# 刀 C3 — LD_PRELOAD 路径/host/exec 拦截 + 子进程 seccomp denylist（实测报告）

> 产物：`native/preload/`（新）+ `scripts/deep-preload.sh`（新）+ 本文件（新）。
> 口径：全部数字为**本机实测**，原始日志逐条保存在 `native/preload/test-output/`（`scripts/deep-preload.sh evidence` 可一键复跑）。
> 约束：**未 commit**；本次写入只落在 `native/preload/**`、`scripts/deep-preload.sh`、`control/preload-report.md`
> （工作区里 vendor / app / `server/start.js` / `control/hook.mjs` 的改动来自队友，不是本刀）；未碰 3080 / 8080；`native/seccomp-shim` 只读复用、未改一行。
> 一句话结论：动态链接的整棵进程树（含 node、bash、孙进程）的**读/写/connect/exec 已受策略约束并有审计**；
> 静态程序、裸 `svc`、`openat2` 绕过用户态拦截，但被构造函数里装上的**内核级 seccomp denylist**按 syscall 号兜住（32 条规则，`Seccomp: 2`）。

## 0. 概览

| 项 | 值 |
| --- | --- |
| 实现 | `native/preload/src/dshago_preload.c`（单文件，glibc 与 bionic 同源；无第三方依赖） |
| 拦截点 | `open` `open64` `openat` `openat64` `creat` `connect` `execve`（PLT 拦截；`dlsym(RTLD_NEXT)` 调链上下一个实现，解析失败回退裸 syscall） |
| 策略来源 | 全部环境变量（构造函数解析一次，fork/execve 靠 env 继承，无需再传参）——见 §3 |
| host 产物 | `native/preload/build/libdshago_preload.so` **72336 B**（aarch64 glibc，`gcc -O2 -Wall -Wextra -std=gnu11 -shared -fPIC -pthread`；导出 7 个拦截符号已逐个校验） |
| Android 产物 | `native/preload/build/android-arm64/libdshago_preload.so` **24640 B**，`ELF 64-bit LSB shared object, ARM aarch64 … for Android 28`，无 `PT_INTERP`，`NEEDED=libc.so/libm.so/libdl.so`（NDK r27c） |
| seccomp | 构造函数装 denylist：先 `seccomp(2)+TSYNC`，失败回退 `prctl`；默认 **32 条**规则，动作 `SECCOMP_RET_ERRNO(EACCES)`（`DSHAGO_SECCOMP_KILL=1` 可改 KILL_PROCESS） |
| 端到端 | DSH 本体（`dsh/lib/bin.js --version`）在 preload + 32 条 denylist 下正常：`0.2.3-alpha.4`、106 opens 检查零误拒（`17-dsh-smoke.txt`） |
| 实测拒绝 | 越界读/写 → `EACCES`；白名单内放行；软链绕不过（resolved 到 `/etc/hostname` 被拒）；connect 白/黑名单精确生效；bash/孙进程/node 全命中 |
| 实测兜底 | 裸 `svc mount/ptrace` 在装完 denylist 后从 `EPERM/0` 变 `-EACCES`，子进程同（filter 继承）；静态程序仍能读（LD_PRELOAD 天然不生效）——两件事都写进 §6/§9 |
| 开销 | openat：canonical **10.98 µs/次** vs 不加载本库 **2.06 µs/次**（其中 realpath 7.97 µs）；`DSHAGO_RESOLVE=lexical` 只要 **2.43 µs/次**。启动 `/bin/true`：基线 1.6–1.8 ms → 装 32 条 denylist **+0.27 ~ +0.53 ms**（四次实测，见 §8） |
| 关键环境事实 | ①`LD_PRELOAD` 只接受 `$HOME`（`/data/user/0/…/files/**`）下的 .so；②本容器 `seccomp(2)+TSYNC` 可用，但 libc `prctl` 被 hook 欺骗，只有裸 svc 可信；③容器自带 `libcortex-hook.so` 会被拼在链上，本库用 RTLD_NEXT 保留其路径转译 |

## 1. 环境与三条硬约束（决定了实现形态）

`native/preload/test-output/00-environment.txt`：

```
uname: Linux 5.10.134-260116-c46a46c2d aarch64
uid:   uid=1000(cortex) gid=1000(cortex) groups=1000(cortex),27(sudo)     CapEff=0000000000000000
node:  v26.14.0 (arm64)          LD_PRELOAD(环境自带)=…/cortex/usr/lib/libcortex-hook.so
```

1. **`LD_PRELOAD` 路径限制**：`.so` 放在仓库路径或 `/tmp` 时，ld.so 报
   `object … cannot be preloaded (cannot open shared object file): ignored.`；同一文件复制到
   `$HOME`（`/data/user/0/org.cortex.terminal/files/**`）即可正常 preload。因此脚本自动 stage 到
   `${DSHAGO_STAGE:-$HOME/.dshago-preload}/libdshago_preload.so`，并用
   `DSHAGO_STATS=1 /bin/true | grep STATS` 做 canary 确认真被加载。
2. **路径别名**：`/data/user/0/org.cortex.terminal/files/cortex/home` 与 `/home` 是同一目录，只有 libc 层的
   `libcortex-hook` 会转译。本库因此 ①真实调用走 `dlsym(RTLD_NEXT)`（保留 hook 转译）；
   ②**策略规则与目标路径两侧都做 `realpath` 归一**（否则白名单写 `…/cortex/home/…`、进程给出 `…/home/…` 会互相不匹配，实测踩到过：白名单目录里的文件被误拒）；
   ③审计文件若裸 syscall 打不开，回退链上的 `open` 走 hook 转译。
3. **seccomp 状态必须走裸 svc**：本容器里 `prctl(PR_GET_SECCOMP)` 被 hook 伪造为 0，而裸
   `seccomp(2)+TSYNC` 真实可用（返回 0）。`native/seccomp-shim` 文档里「容器里 `seccomp(2)` ENOSYS」的结论
   在**本容器**已不成立——实测以裸 svc 为准（详见 §6）。`/tmp` 下工具创建的文件是 `root:600`、裸 syscall 打不开，
   故 fixture 放在 `$HOME/.dshago-preload/fixture`（`DSHAGO_FIXTURE` 可覆盖）。

## 2. 构建与产物校验（日志 01 / 02）

```bash
bash native/preload/build-host-glibc.sh         # → build/libdshago_preload.so + 4 个探针
bash native/preload/build-android-arm64.sh      # → build/android-arm64/libdshago_preload.so
```

- host：`01-build-host-glibc.txt` —— 产物 72336 B；导出符号逐个校验 `OK open / open64 / openat / openat64 / creat / connect / execve`；探针 `probe_libc 71576`、`probe_raw 71144`、`probe_bench 70976`、`probe_raw.static 712680`。
- android：`02-build-android-arm64.txt` ——
  `ELF 64-bit LSB shared object, ARM aarch64, version 1 (SYSV), dynamically linked, for Android 28, built by NDK r27c …`；
  `--- PT_INTERP（应为空）--- (无 PT_INTERP —— 通过)`；`NEEDED: [libc.so] [libm.so] [libdl.so]`，`(无 glibc 库名 —— 通过)`。

## 3. 拦截点与策略变量

| 变量 | 语义（实现细节） |
| --- | --- |
| `DSHAGO_READ_ALLOW` / `READ_DENY` | `:` 分隔前缀；白名单「存在即默认拒绝」未命中 → `EACCES`；黑名单优先 |
| `DSHAGO_WRITE_ALLOW` / `WRITE_DENY` | 同上，写判定覆盖 `O_WRONLY/O_RDWR/O_CREAT/O_TRUNC/O_APPEND/O_TMPFILE` |
| `DSHAGO_CONNECT_ALLOW` / `CONNECT_DENY` | **逗号**分隔（`host:port` 自身含冒号）：`host:port` `host:*` `*:port` `*:*` `unix:/path` `unix:*`；host 用数值地址，不做 DNS；`DENY` 优先 |
| `DSHAGO_EXEC_ALLOW` / `EXEC_DENY` | `execve` 白/黑名单 |
| `DSHAGO_RESOLVE` | `canonical`（默认）走 `realpath`（解软链，策略规则同侧归一）/ `lexical` 纯词法（快 8 µs/次） |
| `DSHAGO_AUDIT_FILE` `AUDIT_ALLOW` `STATS` `VERBOSE` `TAG` | 审计文件（append；裸 syscall → 回退 libc open）/ 放行也记 / 退出打印计数器 / 打印 seccomp 结果 / 审计标签 |
| `DSHAGO_SECCOMP` `SECCOMP_KILL` `SECCOMP_TSYNC` `SECCOMP_FORCE` | denylist（逗号分隔 syscall 名或 `none`）/ 命中 KILL_PROCESS / 关 TSYNC / 已有 filter 也再装一层 |

审计行格式（`*-audit.log` 与 stderr 同文）：

```
[deep-preload] DENY read open path=/etc/hostname resolved=/etc/hostname flags=0x0 pid=17025 comm=ld-linux-aarch6 tag=ev-allow
[deep-preload] ALLOW connect connect fd=4 dest=127.0.0.1:45999 pid=17024 comm=ld-linux-aarch6 tag=ev-allow
[deep-preload] STATS tag=ev-allow opens=1 deny_read=1 deny_write=1 connects=0 deny_connect=0 execs=0 deny_exec=0 seccomp=disabled rules=0
```

（`comm=ld-linux-aarch6` 是正常的：容器里动态程序实际由 `ld-linux-aarch64.so.1` 启动。）

## 4. 覆盖矩阵（实测）

| 场景 | 结果 | 证据 |
| --- | --- | --- |
| 动态链接进程经 libc `open/openat/creat`（bash/coreutils） | ✅ 拦 | `03-allowlist-bash.txt` |
| 同上但经探针直接调 libc 符号 | ✅ 拦 | `04-allowlist-probe-libc.txt` |
| fork 子进程 / 孙进程（`bash→bash→sh→cat`） | ✅ 拦（env 继承） | `06-child-grandchild.txt` |
| node 本体（`node:fs` → `open64`） | ✅ 拦 | `07-node-coverage.txt` |
| node 的 `child_process` 子进程 / 孙进程 | ✅ 拦 | `07-node-coverage.txt` |
| `connect`：白名单命中的 `host:port` 放行 | ✅ 放行 | `08-connect-policy.txt` |
| `connect`：黑名单命中 / 不在白名单 | ✅ `EACCES`（不是 ECONNREFUSED） | `05` / `08` |
| `execve` 白/黑名单 | ✅ 生效（黑名单命中 `cat` → `rc=126`，同 shell 的 `ls` 不受影响） | `16-exec-policy.txt` |
| 白名单目录内软链指向 `/etc/hostname` | ✅ 拒（`resolved=/etc/hostname`） | `03-allowlist-bash.txt` [3] |
| 静态链接程序 | ❌ 用户态拦不住（LD_PRELOAD 不加载） | `12-static-binary.txt` |
| 裸 `svc` / `syscall()` 直发 | ❌ 用户态拦不住；✅ seccomp 按号兜 | `09` / `10` / `12` |
| glibc 内部不经 PLT 的调用（`fopen`→`__open64`） | ❌ 不拦（实测 `fopen /etc/hostname` 成功） | `04-allowlist-probe-libc.txt` |
| `openat2` / `stat` / `unlink` / `rename` / `mkdir` | ❌ 不拦（未拦截这些符号/syscall） | 报告 §9 |
| 内核级 denylist（mount/ptrace/…） | ✅ 对动态、静态、裸 svc、子孙进程一律生效（静态程序里 `openat` 仍成功但裸 `mount` 被拒） | `10-seccomp-denylist.txt` |

## 5. 拒绝与放行证据摘录

白名单模式（`--allow-read $FIX/allow --allow-write $FIX/allow:/dev/tty`，`03-allowlist-bash.txt`）：

```
[1] bash: cat /etc/hostname（越界读）
DENY read open path=/etc/hostname resolved=/etc/hostname flags=0x0 pid=15574   → cat: Permission denied  rc=1
[2] bash: cat …/fixture/allow/ok.txt（允许读）
ALLOW read open path=…/fixture/allow/ok.txt resolved=/home/.dshago-preload/fixture/allow/ok.txt → ALLOWED-CONTENT rc=0
[3] bash: cat …/fixture/allow/symlink-to-etc-hostname（软链指向 /etc/hostname）
DENY read open path=…/symlink-to-etc-hostname resolved=/etc/hostname            → rc=1（软链绕不过）
[4] bash: echo x > /etc/dshago-probe（越界写）          DENY write open … flags=0x241 → rc=1
[5] bash: echo x > …/fixture/allow/out.txt（允许写）    ALLOW write open …             → rc=0
```

exec 策略（`16-exec-policy.txt`）：

```
[1] /usr/bin/cat 在 DSHAGO_EXEC_DENY
DENY exec execve path=/usr/bin/cat resolved=/usr/bin/gnucat pid=22448 tag=ev-exec
bash: line 1: /usr/bin/cat: Permission denied            cat rc=126        # stats: execs=1 deny_exec=1
[2] 同一 shell 里的其它程序不受影响
ALLOW exec execve path=/usr/bin/ls resolved=/usr/bin/gnuls                 ls rc=0
```

（`resolved=/usr/bin/gnucat` 是容器的 coreutils 符号链接：规则侧也做 realpath 归一，所以写 `/usr/bin/cat` 能命中真实路径 `gnucat`。）

黑名单模式（`05-denylist-mode.txt`）：`/etc/hostname` 拒、`/etc/hosts` 放行、`/etc/dshago-probe` 写拒、
`127.0.0.1:45998`（deny 规则）拒，而 `127.0.0.1:45999`（不在 deny 列表）放行 —— 证明「只切目标、其余不误伤」。

node（`07-node-coverage.txt`，同时开 seccomp）：

```
read /etc/hostname            -> {"ok":false,"code":"EACCES"}        write …/fixture/deny/x -> EACCES
child  cat /etc/hostname      -> status=1 stderr="DENY read … \ncat: /etc/hostname: Permission denied"
grand  bash->sh->cat /etc/hostname -> status=1（孙进程同样命中）
grand  bash->cat allowed      -> status=0 stdout="ALLOWED-CONTENT"
```

## 6. seccomp denylist（内核级兜底）

`10-seccomp-denylist.txt`：

```
[deep-preload] seccomp path=seccomp(TSYNC) rules=32 errno=0
  list=mount,umount2,ptrace,kexec_load,kexec_file_load,init_module,finit_module,delete_module,reboot,
       swapon,swapoff,pivot_root,setns,chroot,bpf,userfaultfd,perf_event_open,open_by_handle_at,
       mount_setattr,fsopen,fspick,fsconfig,fsmount,move_mount,process_vm_readv,process_vm_writev,
       acct,quotactl,settimeofday,clock_settime,adjtimex,clock_adjtime        # 共 32 条
Seccomp: 2   Seccomp_filters: 1   NoNewPrivs: 1
raw mount  -> {"ok":false,"errno":-13,"code":"Permission denied"}      # 基线（09）为 EPERM
raw ptrace -> {"ok":false,"errno":-13,"code":"Permission denied"}      # 基线（09）ret=0
[child] bash -> probe_raw mount（filter 继承） -> Permission denied
[static] LD_PRELOAD 不生效的静态探针（同一父进程带 filter）：
         raw-openat /etc/hostname -> ok:true（用户态策略确实不生效）
         raw-mount                -> Permission denied（内核 filter 照样继承生效）
```

- 基线对照（`09-seccomp-baseline.txt`）：`Seccomp: 0`、裸 mount `EPERM`、裸 ptrace 成功。
- node 内复用 `native/seccomp-shim` 的 `getSeccompStatus()`（`07`）：`viaLibc.seccompMode=0`（被 hook 骗）
  但 **`viaRaw.seccompMode=2 / "filter"`** —— 这条就是「必须走裸 svc」的现场证据；
  node 的子进程 `probe_raw status` → `Seccomp: 2 Seccomp_filters: 1`，`mount/ptrace` → `-EACCES`。
- `11-seccomp-custom.txt`（`DSHAGO_SECCOMP=mount,ptrace,openat`）证明 denylist 只能按 syscall 号、不能按路径：
  bash 内建重定向 `read < /etc/hostname` → `Permission denied`（进程内 `openat` 被内核拒）；
  而**任何新进程都起不来**：`cat /etc/hostname` → `cannot execute: required file not found`（新程序的 loader 自己也要 `openat`）。
- 每层 exec 不再叠加：子进程构造函数检测到已有 filter → `seccomp=inherited-skip`（`07` 子进程 STATS 可见）。

## 6b. 端到端：DSH 本体在 preload + 32 条 denylist 下正常

`17-dsh-smoke.txt`（最容易「装上就崩」的场景）：

```
[deep-preload] seccomp path=seccomp(TSYNC) rules=32 errno=0
0.2.3-alpha.4                                   # node .../dsh/lib/bin.js --version
[deep-preload] STATS tag=- opens=106 deny_read=0 deny_write=0 connects=0 execs=0 seccomp=seccomp-tsync rules=32
```

⇒ 106 次受检 open **零误拒**，seccomp 装成功，DSH 输出与不加 preload 时一致（未起 server、不涉 3080/8080）。

## 7. Android 侧（交叉产物与运行时现实）

- 产物校验见 §2（`02`）：aarch64 / Android 28 / 无 `PT_INTERP` / 仅 bionic 库名。
- 运行时检验（`14-android-so-runtime.txt`，用容器自带的 `/system/bin/linker64` + `server/prebuilt/bionic-node`）：
  三次运行（无 `LD_PRELOAD` / `LD_PRELOAD=/nonexistent/libnope.so` / `LD_PRELOAD=本库 android 产物`）结果**完全一致**：
  进程内 `LD_PRELOAD=<unset>`、`read /etc/hostname -> OK（未被拦截）`、`Seccomp: 0`、`/proc/self/maps` 中**没有本库**。
  ⇒ 本容器 Android linker **静默丢弃 `LD_PRELOAD`**（对照用的不存在路径也不报错），因此 Android 侧无法在这里验证 LD_PRELOAD 路径；
  需要真机（可调试 app 或 `adb shell` 命名空间）复验。用 `process.dlopen` 加载本库得到的
  `Module did not self-register` 说明 **bionic 动态链接器能正常加载/重定位该产物**（只是它不是 node addon）。
- 因此 Android 的 denylist 走**已有** `native/seccomp-shim` 的 android-arm64 addon（未改一行）：
  `15-android-seccomp-shim.txt` —— bionic node 里 `installSeccomp({denySyscalls:[mount,ptrace,kexec_load]})` →
  `installed:true ruleCount:3 seccompModeAfter:2`；子进程 `NoNewPrivs: 1 Seccomp: 2 Seccomp_filters: 1`；
  基线 `strace -f /system/bin/true` → `rc=0`，装 filter 后 → `rc=1  strace: ptrace(PTRACE_TRACEME, ...): Permission denied`。

## 8. 开销（`13-overhead.txt`，各 200000 次 / ns per op）

| 模式 | 本轮 ns/次 | 三次实测范围 | 说明 |
| --- | --- | --- | --- |
| libc `openat`（本库拦截，`RESOLVE=canonical` 默认） | **10984.7** | 10.7–11.1 µs | 含 `realpath` |
| libc `openat`（本库拦截，`RESOLVE=lexical`） | **2433.8** | 2.43–2.49 µs | 与基线基本持平 |
| libc `openat`（不加载本库，仍受容器 hook 影响） | 2055.2 | 2.06–2.15 µs | 基线 |
| 只跑 `realpath` | 7971.6 | 7.97–8.12 µs | canonical 模式的主要成本来源 |
| 裸 `svc openat`（无任何拦截） | 2003.5 | 1.96–2.00 µs | 真实 syscall 成本 |

启动开销（每种 100 次 `/bin/true`，5 轮 × 20 次顺序轮转、整块计时；四次独立实测）：

| 模式 | 第 1 轮 | 第 2 轮 | 第 3 轮 | 第 4 轮 |
| --- | --- | --- | --- | --- |
| baseline（含容器 hook） | 1655 µs/次 | 1754 µs/次 | 1619 µs/次 | 1753 µs/次 |
| baseline+hook(显式) | −21 µs | −34 µs | +22 µs | +51 µs |
| preload(`seccomp=none`) | **+144 µs** | **+20 µs** | **+78 µs** | **+117 µs** |
| preload(`seccomp=builtin` 32 条) | **+361 µs** | **+270 µs** | **+509 µs** | **+529 µs** |

⇒ 单次 exec 增量与容器自身噪声同量级（exec 总成本 ~1.7 ms，±200 µs 抖动），可报告为
**不装 seccomp <10%、装 32 条 denylist 约 +15%~+30%**；hot path 想省则设 `DSHAGO_RESOLVE=lexical`（每次 openat 省 ~8.2 µs）。
`DSHAGO_SECCOMP=none` 适合对 exec 成本敏感的短命令场景，代价是放弃内核级兜底。

## 9. 已知边界（如实，未修的部分也写清）

1. **静态程序绕过用户态策略**：`12-static-binary.txt` —— 同一策略下 `probe_raw.static openat /etc/hostname` 返回 `ok:true`（构造函数不跑，LD_PRELOAD 无效），而同策略动态探针 `EACCES`；但 seccomp denylist 对它照样生效（`10` 的 `[static]` 段：裸 `mount` → `EACCES`）。
2. **glibc 内部调用绕过**：`fopen("/etc/hostname")` 成功（glibc 内部 `__open64` 不走 PLT）。
3. **裸 syscall 绕过用户态**：`openat`/`mount`/`ptrace` 直发无可拦；只有 seccomp（按号）能兜。
4. **`openat2` / `stat` 类未覆盖**：本库未拦截 `openat2`、`stat*`、`unlink`、`rename`、`mkdir`、`chdir`；策略是「读/写内容 + 连接 + exec」的闸门，不是完整沙箱。
5. **路径别名要求**：策略路径与审计文件建议用同一套写法（`$HOME` 形式最稳）；两侧都会 canonical 归一，但 `DSHAGO_RESOLVE=lexical` 时不做归一，混用别名会不匹配。
6. **seccomp 只能按 syscall 号**：`openat` 一进 denylist，新程序连 loader 都起不来（§6 实测）；命中动作默认 `EACCES`，`DSHAGO_SECCOMP_KILL=1` 才是杀进程。
7. **Android 侧未闭环**：本容器 linker 静默丢弃 `LD_PRELOAD`（§7），Android 真机上的 LD_PRELOAD 行为、以及 app 命名空间下 `/data/local/tmp` 与 app lib 目录的可加载性需真机复验；Android 的 seccomp 走 `seccomp-shim` addon 已验证可行。
8. **TSYNC 与 ENOSYS 的口径变化**：`native/seccomp-shim` 原文档结论（容器内 `seccomp(2)` ENOSYS）在**本容器**已被裸 svc 实测推翻（TSYNC 返回 0）；本库实现为「先 TSYNC，失败回退 prctl」，两种环境都能工作。

## 10. 复现与不变量

```bash
cd /home/sfghhb/work/dsh-ago
bash native/preload/build-host-glibc.sh && bash native/preload/build-android-arm64.sh
bash scripts/deep-preload.sh fixture
bash scripts/deep-preload.sh evidence          # → native/preload/test-output/（18 份日志 + 7 份 audit + README.txt）
bash scripts/deep-preload.sh bench 200000
```

- 未 commit、未改 vendor / app / start.js / control/hook.mjs / native/seccomp-shim；未占用 3080 / 8080。
- 写入范围仅 `native/preload/**`、`scripts/deep-preload.sh`、`control/preload-report.md`。
- 唯一运行时副作用：fixture 与暂存库在 `$HOME/.dshago-preload/`（可用 `DSHAGO_STAGE` / `DSHAGO_FIXTURE` 改；删除目录即完全回滚）。
