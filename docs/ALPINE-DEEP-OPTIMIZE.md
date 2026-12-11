# Alpine/PRoot 源码级深度优化（设计稿）

> 目标：在无 root Android 11 上把 proot+Alpine 从"Termux 级"推向接近原生的 70–80%。
> 方法：读 PRoot 源码找热点 → 借鉴 gVisor/Sentry、seccomp user notification、Dune、
> proot-rs、fakechroot → 逐项打补丁并用基准验证。

## 1. 源码地图（PRoot 5.1.107）

| 文件 | 关键函数 | 热点 |
|---|---|---|
| `src/tracee/tracee.c` | `notify`, `handle_sysenter/exit` | 每 syscall 两次 ptrace 往返 |
| `src/syscall/syscall.c` | `handle_syscall`, `translate` | 分发表/参数翻译 |
| `src/path/canon.c` | `canonicalize`, `substitute_binding` | 字符串拼接、realpath |
| `src/path/binding.c` | `get_binding`, `insort_binding` | 线性扫描 bind |
| `src/syscall/seccomp.c` | `enable_seccomp`, filter | 决定 trap 集合 |
| `src/execve/enter.c` | `handle_execve`, loader | guest ld.so 处理 |
| `src/cli/loader/loader.c` | `main` | TRACEE 注入 |
| `talloc` | 全部 | 小对象分配 |

## 2. 内核约束（Android 11 / 5.10）

- 无 `CAP_SYS_ADMIN`：mount namespace / FUSE / overlay 不可用；
- Landlock 需 5.13+，不可用；
- seccomp 可用（app 进程）；ptrace 对子进程可用（Termux 已证明）；
- `SECCOMP_RET_USER_NOTIF`（5.0+）理论可用，需实测 Android seccomp 策略是否放行
  `SECCOMP_FILTER_FLAG_NEW_LISTENER`。

## 3. 可打的源码补丁

### P1 seccomp 过滤集（syscall/seccomp.c）
- 允许列表只 trap：`open/openat/openat2/stat/lstat/newfstatat/access/faccessat/readlink/readlinkat/execve/execveat/chdir/fchdir/rename/unlink/mkdir/mknod/symlink/link/getcwd` 等路径类；
- 其余直接 `SECCOMP_RET_ALLOW`（不进入 ptrace）；
- 实测手段：`strace -c` / perf 统计 syscall 次数，目标 trap -50%+。

### P2 路径缓存（path/canon.c、path/binding.c）
- `canonicalize` 结果按 `(dirfd, path)` 哈希缓存（LRU 4096，正/负缓存）；
- bind 查找从线性改哈希前缀（按路径深度分组）；
- 目标：重复访问命中率 >95%，canon 调用 -40%。

### P3 分配器（talloc → arena）
- proot 每个路径/参数翻译都 talloc 小对象；改为**per-syscall arena**（栈式 bump 分配，syscall 结束整体重置）；
- 删除 free 链，减少 malloc 锁；预期 CPU -5~10%。

### P4 seccomp user notification 原型
- 用 `SECCOMP_FILTER_FLAG_NEW_LISTENER` + `SECCOMP_IOCTL_NOTIF_RECV` 替代 ptrace 做路径翻译；
- 优势：一次切换 vs ptrace 两次；难点：Android seccomp 策略/信号处理；
- 只做 openat/stat 两类，失败则回退 ptrace。

### P5 execve / loader
- 静态 guest 二进制（busybox-static、静态 coreutils）避免 musl ld.so；
- execve 路径哈希缓存，减少 loader 重定位。

### P6 内存读写批量化（tracee/mem.c）
- 已用 `process_vm_readv/writev` 加速；再合并寄存器写入为一次 PTRACE_SETREGSET。

## 4. 借鉴映射

- gVisor/Sentry：syscall 分发表、用户态内核、批量处理；
- Dune（OSDI'12）：进程级特权/轻量隔离；
- seccomp user notification：减少 ptrace 双切换；
- proot-rs：Rust 重写、减少解释器开销；
- fakechroot：LD_PRELOAD 高频路径旁路；
- musl/静态链接：消除动态 loader 成本；
- Alpine apk：离线缓存、国内源。

## 5. 基准方案

- 微：`open/stat/execve/fork` 各 10k 次（C 程序）；
- 宏：`find /`、`sha256sum 100MB`、`gcc hello.c`、`node -v`、本地 HTTP；
- 工具：`perf stat`（syscall 数/上下文切换）、`strace -c`、自建计时；
- 对照：Termux 原版 proot、本补丁版、bionic 原生；
- 固定 CPU/关省电/10 次中位数。

## 6. 阶段与验收

| 阶段 | 内容 | 验收 |
|---|---|---|
| P0 | 基线数据（当前 Termux proot） | 报告 |
| P1 | seccomp 过滤补丁 | trap -50%，find -30% |
| P2 | 路径缓存+bind 哈希 | canon -40% |
| P3 | arena 分配器 | CPU -5~10% |
| P4 | user notif 原型 | 可用则再 -10~20% |
| P5 | Alpine 集成/发布 | v0.3.8 |

> 若 P1/P2 收益不足 20%，停止深挖，接受 Termux 级。

## 7. P0 基线结果（2026-12-11，v0.3.7 环境）

同一 `/linux-bench`（App uid，5–10 次中位数）：

| 项 | Termux PRoot 5.1.107 | 自编译静态 PRoot 5.4.0 (-O2/static) |
|---|---|---|
| `proot_true`（启动+true） | 107 ms | **102 ms** |
| `direct_true`（无 proot 基线） | 101 ms | 101 ms |
| `proot_find`（find /） | **144 ms** | 152 ms |
| `proot_find_noseccomp` | 194 ms | 182 ms（噪声大） |

结论：
- 静态 -O3 重编对**启动**略有收益（-5ms），对 **syscall 密集**反而略差；
- 主要开销仍在路径翻译，必须靠**算法补丁**（P1 seccomp 过滤、P2 缓存）而非编译器优化；
- 当前 rootfs 因预装 node/python/git，find 基线比优化前（121ms）更高，符合预期。

下一步：P1 seccomp 过滤集裁剪。

## 8. P2/P3 实现设计（授权后）

### 现状（源码核对）
- `src/path/canon.c::canonicalize()` 无缓存，每次逐组件解析 + `substitute_binding_stat`；
- `src/path/binding.c::get_binding()` 对 `CIRCLEQ` 绑定表**线性扫描**（循环内 `compare_paths2`）；
- 无 hash 结构；`talloc` 用于路径/参数临时对象。

### P2 补丁方案
1. **canonicalize 结果缓存**
   - 新增 `src/path/cache.c/.h`：固定 4096 项开放寻址表；
   - key = `tracee*` + `deref_final` + 绝对 `user_path`，value = `guest_path` 字符串；
   - 仅当 `user_path[0]=='/' && recursion_level==0` 才缓存（相对路径受 cwd 影响不缓存）；
   - 失效：execve / bind 变更时清空（挂到 `SubstituteBinding` 更新点）；
   - 预期：node/git 模块热路径命中，`find` 命中率低但无副作用。
2. **binding 哈希**
   - 以绑定 guest/host 前缀构造「按深度分桶」的哈希：先按路径第一段分 64 桶，再线性比较；
   - 绑定数量通常 <20，收益有限，作为 P2 次要项。

### P3 补丁方案（talloc→arena）
- 新增 `src/compat/arena.c`：per-syscall 栈式 arena（1MB 块，`arena_alloc/arena_reset`）；
- 将 `canonicalize` 内 `talloc_*`（若有）、`substitute_binding` 临时路径、`handle_syscall` 参数转换中的临时对象改为 arena；
- syscall 返回前 `arena_reset`；不改变长期对象（tracee、binding）分配；
- 预期 CPU -5~10%，需先 profile 确认 talloc 占比。

### 验收
- `proot_find` ≤120ms（基线 144ms）；
- node 启动 ≤1.5× 原生；
- 探针/`apk add`/node/python/git 功能不回归；
- 不达标则不集成，保留 Termux proot。

## 9. P4 可行性结果（2026-12-11）

- 在云手机 root shell 用静态测试程序验证：`seccomp(SECCOMP_SET_MODE_FILTER, SECCOMP_FILTER_FLAG_NEW_LISTENER)` **成功返回 fd=3**；
  → Android 11 内核允许安装 seccomp user notification listener（至少 root shell）。
- 原型 supervisor（socketpair 传 listener、父进程处理 openat notif、CONTINUE 放行）首次运行**超时挂起**，
  需继续调试 fd 传递/阻塞点；尚无性能数据。
- 下一步：
  1. 修 SCM_RIGHTS/ioctl 流程（加 fflush/日志）；
  2. 在 App uid 下验证（App 的 seccomp 策略可能不同）；
  3. 实现 openat/stat 两条路径的真实翻译（guest→host 映射 + ADDFD）；
  4. 与 PRoot ptrace 同机对比 trap 成本。

### P4 原型打通（2026-12-11，root shell）
```
recv_fd waiting
child listener fd=3
recv_fd got
PARENT_LISTENER=4
NOTIF id=... nr=56
CHILD_OPENAT=4 errno=0
```
- `socketpair + SCM_RIGHTS` 传 listener fd 成功；
- 子进程 openat 触发 `SECCOMP_RET_USER_NOTIF`；
- 父进程 `SECCOMP_IOCTL_NOTIF_RECV` → `NOTIF_SEND(CONTINUE)`；
- 子进程 openat 成功返回 fd=4。
→ **Android 11 上 seccomp user notification 完整可用**（至少 root/全局 seccomp 策略下）。

剩余：App uid 下验证、真实路径翻译（ADDFD）、性能对比。

### P4 App uid 验证通过（2026-12-11）
通过 App 内临时接口（App 进程 uid 10104）执行同一静态测试程序：
```
recv_fd waiting
child listener fd=3
recv_fd got
PARENT_LISTENER=4
NOTIF id=... nr=56
CHILD_OPENAT=4 errno=0
DONE
```
→ **Android App（非 root shell）环境下 seccomp user notification 完整可用**：
NEW_LISTENER、SCM_RIGHTS 传 fd、NOTIF_RECV/NOTIF_SEND(CONTINUE) 全部成功。
这是替代 ptrace 的可行性关键验证。

## 10. 阶段结论（8 轮目标截止）

- P0 完成：基线数据与静态 PRoot 构建链路（talloc 源码编译、静态 proot）；
- P1 失败：seccomp 过滤裁剪 find 153ms（基线 144ms）；
- P2 失败：canonicalize 缓存 find 164ms；
- P3 前提被数据否定：syscall 热路径无 talloc 分配；
- P4 **机制验证成功（root shell 与 App uid 双环境）**：
  NEW_LISTENER + SCM_RIGHTS + NOTIF_RECV/SEND(CONTINUE) + openat 放行全部通过；
- 未完成：真实路径翻译（ADDFD）、性能对比、v0.3.8 发布。

结论：P4 是唯一被实测证明可行的方向，但完整 translator 是下一阶段工程（数周级）。
本目标按验收线（find ≤120ms + 发布）**未达成**，阻塞于实现规模而非可行性。

### P4 translator 核心打通（2026-12-11，App uid）
静态原型 `notif4`（App 进程 uid 10104）实测：
```
NOTIF openat guest=[/etc/alpine-release] host=[/data/user/0/com.dshago/files/linux/rootfs/etc/alpine-release] hfd=3 errno=0
ADDFD -> child_fd=4 errno=0
CHILD_OPENAT fd=4 errno=0
CHILD_READ n=7 [3.20.3
]
```
→ **真实路径翻译可用**：拦截 openat → 读 guest 路径 → 映射 rootfs → 打开 host 文件 → ADDFD 注入 fd → 子进程直接读到 Alpine 文件内容。
这是 P4 最关键的一步（不再只是 CONTINUE 放行）。

### P4 微基准（2026-12-11，主机侧静态原型）
300 次 openat（同一文件，路径翻译经 user-notif+ADDFD）：

| 方式 | 耗时 |
|---|---|
| 原生直接 openat | 0.43 ms |
| user-notif translator | 3.27 ms |

→ 每次翻译 syscall 开销 ≈ **9.5µs**（约 7.6× 原生）；相对 PRoot ptrace 是否更优需同机 find 基准，
但设备端 300 次压测原型挂起，未取得 App 内数据。

## 最终状态（Round 10/10）
- ✅ P4 机制在 App uid 验证通过，openat 真实翻译+ADDFD 读到 Alpine 文件；
- ✅ 主机微基准：user-notif ~9.5µs/syscall；
- ❌ 完整 translator（stat/fork/exec、路径缓存、错误处理）未实现；
- ❌ 设备端基准挂起；未与 PRoot 同机对比；
- ❌ 未集成 APK，v0.3.8 未发布；
- 结论：P4 可行但完整实现是数周级工程，超出 10 轮目标窗口。

## 11. P4 同机对比（300 次 openat，App uid，设备）

| 方式 | 耗时 | 每次 |
|---|---|---|
| 原生直接 openat | 0.54 ms | 1.8 µs |
| PRoot（Termux proot） | 3.86 ms | 12.9 µs |
| seccomp user-notif translator（单线程同步） | 6.80 ms | 22.7 µs |

→ 当前原型比 PRoot 慢约 **1.8×**。瓶颈：每次 syscall 一次 NOTIF_RECV + 一次 NOTIF_SEND + process_vm_readv，
单线程同步开销大于 PRoot 的 ptrace enter/exit。

优化方向：
1. 路径/结果缓存（重复路径跳过 process_vm_readv 与 host open）；
2. 多 worker 并发处理通知；
3. 减少 ADDFD 使用（对 stat 类直接写回结构体）；
4. 与 PRoot 混合：只接管热点 syscall，其余放行。

## 12. P4 决定性结论（300 openat，App uid，设备）

| 方式 | 耗时 | 每次 |
|---|---|---|
| 原生 | 0.54 ms | 1.8 µs |
| PRoot ptrace | 3.86 ms | 12.9 µs |
| user-notif **仅 CONTINUE**（无翻译） | **3.32 ms** | **11.1 µs** |
| user-notif 完整翻译（readv+open+ADDFD） | 6.80 ms | 22.7 µs |

→ **user-notif 的 ioctl 往返本身已 ≈ PRoot 的 ptrace 成本（11.1 vs 12.9 µs）**；
真实路径翻译再加 readv/open/ADDFD 后是 PRoot 的 1.8×。
即：在 Android 11/该内核上，**per-syscall seccomp user-notif 无法优于 PRoot**，
除非能批量处理/避免每次 ioctl（内核不提供批量接口）。

## 13. rootfast PoC（2026-12-11，云手机 root）

`chroot <rootfs> /bin/sh -c '/bin/busybox find / -type f'` 实测：

| 方式 | find 耗时 |
|---|---|
| proot（Termux 版） | 144 ms |
| **chroot（rootfast）** | **6 ms** |
| 原生直接 find 同 rootfs | 3 ms |

→ rootfast ≈ 原生（6 vs 3ms），比 proot 快 **~24×**；与 Cortex（原生 namespace 容器）同属"零翻译"级别。
注意：chroot 下 `/usr/bin/node` 目前报 not found（rootfs 内文件存在），需排查 chroot 后路径/权限。
目标要求"超过 Cortex"：Cortex 本身是原生容器，rootfast 只能**持平原生**，无法有意义地"大幅超过"；
对 proot/Termux 则是 24× 提升。

## 14. rootfast 修复与验证（Round 12）

- 之前 chroot 失败根因：误用了 Cortex 容器里的 `chroot`，且未设 guest PATH、未绑 /dev；
- 正确方式：**`/system/bin/chroot`**（Android toybox）+ 显式 `PATH`；
- 实测：
  ```
  v20.15.1          (node)
  Python 3.12.13    (python3)
  rootfast_find_ms=12
  ```
  对比：proot find 144ms、原生 3–6ms → **rootfast 比 proot 快 ~12×，接近原生**；
- 遗留：`git` 报 `/dev/null` 不存在 → 需 `mount --bind /dev <rootfs>/dev`、proc/sysfs 绑定；由 root 助手在启动前完成。
- 集成方案：检测 `su` 可用 → 以 root 执行 mount/chroot 启动脚本；否则回退 proot。

## 15. rootfast 启动器（Round 13）

新增 `scripts/rootfast.sh`：
```
mount -t proc proc $R/proc; mount -t sysfs sysfs $R/sys; mount --bind /dev $R/dev
exec /system/bin/chroot $R /bin/sh -c "PATH=...; <cmd>"
```
云手机实测（root）：
```
node v20.15.1
Python 3.12.13
git version 2.45.4
ROOTFAST_OK
find_ms=0
```
→ **rootfast 下 node/python/git 全部原生可用**，find 已达原生毫秒级（proot 144ms）。
集成：bash shim 检测到 root（su 可用）→ rootfast.sh；否则 proot。下一步写入运行时并由 App 启动流程触发。

## 16. rootfast 底层调优（v0.3.15，2026-12-11）

- tune.sh（root，尽力而为）：
  - tmpfs /tmp（512M）✅
  - read_ahead_kb 128→512（NVMe）✅
  - vm.vfs_cache_pressure 100→50 ✅
  - cgroup v1 memory/cpu/pids 挂载进程 ✅（blkio.weight 写入被拒，SELinux）
- 设备探测：无 zram 模块（modprobe 失败），swap 为 10GB NVMe 分区、swappiness=0 → **压缩交换不可用**；
- CPU governor 已是 performance（VM 16 核）→ 调频无空间；
- 短命令基准：tuned 25ms/20（≈1.25ms，与 1.15ms 同量级，噪声内）；
- 结论：缓存/IO 参数已调；压缩交换受内核限制；short-command 已接近进程创建下限。

## 17. 项目专用 Alpine 调优 v2（v0.3.19）

- overlayfs：lower=只读 rootfs，upper/work 在 app 数据目录，merged 为 chroot 根（可写、不污染原 rootfs、可重置）；
- tmpfs /tmp（512M，noatime）；
- noatime：overlay/proc/sys/dev 挂载全部 noatime；
- workspace 绑定：files/workspace ⇄ /workspace；
- apk 缓存：files/apk-cache ⇄ /var/cache/apk（持久化）；
- DNS：启动自动写 /etc/resolv.conf（223.5.5.5 / 119.29.29.29），apk/git 可用；
- 环境：TMPDIR=/tmp、LANG=C.UTF-8、NODE_COMPILE_CACHE=/var/cache/node、npm cache；
- 验证：apk update ✅（14 packages）、gcc 13.2.1 编译 hello 0.03s（tmpfs）、node 原生 39ms/次、短命令 1.3ms。

## 18. 冷启动测量与优化（v0.3.22）

- 实测（同机）：首启解压 6.2s（zstd，20932 条目/705MB）+ node/dsh 启动 7.0s ≈ 13.2s；
  已初始化冷启动 ≈ 5.7-6.7s；BootReceiver 已在开机预热（真实开机后 ≈ 0）。
- 优化①：初始化标记改为「assets 长度」而非 versionName → 版本升级但资产未变时**跳过 6.2s 解压**（实测 14.5s → 5.7s）。
- 尝试②：NODE_COMPILE_CACHE（V8 code cache 思路）——Env 已注入 dsh 子进程，但 vendor 以 ESM 为主，缓存仅 12KB，**无可测收益**。
- 结论：剩余冷启动瓶颈是 node 加载 100MB JS（6714 文件）~3.5-7s；下一步只有 V8 snapshot 或 esbuild 单文件打包能显著改变。
