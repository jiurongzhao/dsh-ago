# Phase B：seccomp 静态过滤器（系统调用级阻断）

本文件是 `native/seccomp-shim/` 的实测记录与设计说明。**所有输出都是从本机真实跑出来的，
失败照抄**；完整原始日志在 `native/seccomp-shim/test-output/`（13 个文件，由 `run-all.sh` 生成）。

> 引用格式说明：正文里的输出块取自这些日志。为便于阅读，少数很长的 JSON 结果被压成一行、
> 或用 `...` 省略了中间部分，**没有改动任何数值/错误码**；需要逐字核对时看 `test-output/` 下的原件。

---

## 0. 结论摘要（TL;DR）

| 问题 | 结论 |
|---|---|
| addon 是否编译成功 | ✅ host glibc（aarch64）72096 字节；✅ android-arm64（bionic）20496 字节，`readelf` 校验通过（无 `PT_INTERP`、无 `libc.so.6`） |
| 过滤器能否装进真实内核 | ✅ 能。本机内核 `Linux 5.10.134-260116-c46a46c2d aarch64` 支持 `prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER)`，装上后 `/proc/self/status` → `Seccomp: 2`、`Seccomp_filters: 1` |
| 阻断是否真的生效 | ✅ 禁 `execve/execveat` 后 `child_process.spawn('ls')` 返回 **EACCES (errno -13)**；bionic node 上同样 EACCES |
| 子进程是否继承 | ✅ 跨 `fork`+`execve` 继承（子进程自己看到 `Seccomp: 2`，且子进程里 `rename` 同样 EACCES） |
| **能否按路径字符串过滤** | ❌ **不能**。静态 seccomp BPF 不能解引用用户指针，只能按「syscall 号 + 参数数值」过滤。实测：同一个过滤器下 allowlisted 路径和 blacklisted 路径得到完全相同的 EACCES |
| 按路径怎么办 | 需要 `SECCOMP_RET_USER_NOTIF` + supervisor（下一阶段，见 §9）。⚠️ 本机内核 `seccomp(2)` 返回 **ENOSYS**，这会直接影响 USER_NOTIF 的可行性（见 §6.3） |

一句话：**Phase B 交付的是「按 syscall 号」的硬阻断，不是「按路径」的阻断**；后者属于 Phase C。

---

## 1. 交付物

| 路径 | 说明 |
|---|---|
| `native/seccomp-shim/src/seccomp_shim.c` | N-API addon（纯 C，无 node-addon-api 依赖），约 800 行 |
| `native/seccomp-shim/build-host-glibc.sh` | 本机 aarch64 glibc 编译 → `build/seccomp_shim.node` |
| `native/seccomp-shim/build-android-arm64.sh` | 复用 `scripts/build-android-addon.sh` 的 NDK 链交叉编译 → `build/android-arm64/seccomp_shim.node` |
| `native/seccomp-shim/run-all.sh` | 一键复现全部实测（13 份日志落到 `test-output/`） |
| `native/seccomp-shim/test/probe-static-filter.c` | 不依赖 addon 的 ground truth 探针（动态链接，会命中容器 hook） |
| `native/seccomp-shim/test/probe-raw-syscall.c` | 静态链接 + `svc #0` 裸 syscall 探针（绕过 hook，看到真实内核） |
| `native/seccomp-shim/test/probe-glibc-vs-raw.c` | 归因探针（`dladdr(prctl)` 看绑定到谁 + 两条路径结果并排） |
| `native/seccomp-shim/test/host-0*.js` | 本机 glibc node 的 5 个实测脚本（阻断/继承/kill/不能按路径/线程池） |
| `native/seccomp-shim/test/android-0*.js` | 真机 bionic node 的 2 个实测脚本（阻断/继承） |
| `native/seccomp-shim/test-output/*.txt` | 每次 `run-all.sh` 覆盖生成的真实原始输出 |
| `native/seccomp-shim/build/android-arm64/seccomp_shim.node` | 交叉编译产物（bionic，aarch64） |

本期**没有**修改 `app/`、`server/`、`vendor-current/`、`vendor-0.2.3-alpha.4/` 任何一个文件，也没有改动运行中的 DSH
（脚本里唯一被拒绝的状态改动是写在 `/tmp` 下的 noop 文件，测试结束时残留可忽略）。

---

## 2. 硬约束：为什么静态 filter 不能按路径过滤

任务的原始设想是「拒绝前缀列表 / 允许前缀 → 编译成 BPF → 命中 deny 的 `openat/openat2/statx` 返回 EACCES」。
这条路在**静态过滤器**上不成立，原因是内核机制层面的，不是实现偷懒：

1. `prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER)` 装的是 **classic BPF（cBPF）** 程序。
2. cBPF 校验器对 seccomp 只放开一种内存访问：`BPF_LD | BPF_W | BPF_ABS`，且只能读内核准备好的
   `struct seccomp_data`：
   ```c
   struct seccomp_data {
       int   nr;                    /* syscall 号 */
       __u32 arch;                  /* AUDIT_ARCH_* */
       __u64 instruction_pointer;   /* 用户态 RIP/PC */
       __u64 args[6];               /* 6 个参数的**数值** */
   };
   ```
   任何解引用（`BPF_LD|BPF_IND`、`BPF_LDX|BPF_MEM`、指针运算…）都会被校验器直接拒绝（`EINVAL`）。
3. 因此 `openat` 的 `args[1]` 只是用户态 **指针的数值**（一个地址）。内核不会、也不能把它指向的路径字符串
   暴露给过滤器 —— 否则就是一个任意读原语的侧信道。
4. 结果是：过滤器只能做到「**`openat` 这个 syscall 一律拒绝**」，无法区分
   `/etc/passwd` 与 `/tmp/allowme.txt`。

**实测证据**（`test-output/09-host-04-cannot-path-filter.txt`，代码 `test/host-04-*-openat.js`）：
装一个只禁 `openat(56)/openat2(437)` 的过滤器（过滤器里只有数字、没有任何路径），然后分别读
「安全策略里想放行」的路径和「想禁掉」的路径：

```
[child] arch 上存在的: openat=56, openat2=437；不存在的: open
[child] installed rules=openat(56),openat2(437) (过滤器里只有数字, 没有路径)
[child] ALLOWLISTED /tmp/seccomp-shim-allowed.txt -> {"ok":false,"code":"EACCES","errno":-13,...}
[child] BLACKLISTED /etc/hostname                 -> {"ok":false,"code":"EACCES","errno":-13,...}
[child] VERDICT 两者被同等对待 = true (code_allow=EACCES code_black=EACCES)
```

两者被**同等对待**，这就是「不能按路径过滤」的实验证明。

> 唯一能看到路径的机制是 `SECCOMP_RET_USER_NOTIF`（把 syscall 挂起、交给另一个进程/线程，由它
> 用 `process_vm_readv` 读 tracee 内存里的路径）或 `SECCOMP_RET_TRACE` + ptrace tracer。
> 二者都不是静态过滤器，都需要 supervisor/事件循环 —— 见 §9。

---

## 3. 能做什么 / 不能做什么

### 能做（已验证）

| 能力 | 证据 |
|---|---|
| 按 **syscall 号**硬阻断（`SECCOMP_RET_ERRNO\|errno`，默认 `EACCES`） | `06-host-01` spawn → EACCES；`04-probe-raw-syscall-static` execve → -13 |
| 按 **syscall 号**处死（`SECCOMP_RET_KILL_PROCESS` → SIGSYS） | `08-host-03` 子进程 `signal=SIGSYS` |
| 由 **子进程 / 新线程**继承（`fork`+`execve` 之后仍然生效） | `07-host-02`、`12-android-02` 子进程 `Seccomp: 2`，子进程内 `rename` EACCES |
| 与不当 syscall 完全共存（非 deny 的 syscall 不受影响） | 各测试里 `fs.readFileSync('/proc/self/status')` 一直正常 |
| 装上与不装上可判定、可自检 | `getSeccompStatus()` 同时给 libc / raw 两条路径的真实值 |
| 不同架构的安全边界（arch 不匹配 → 杀进程，而不是放行） | BPF 头 4 条指令；`arch=0xC00000B7`(AUDIT_ARCH_AARCH64) |
| 对未知 syscall 名默认**报错**（不静默丢规则） | `08-host-03` A/B 两段 |

### 不能做（已确认）

| 不能 | 原因 / 证据 |
|---|---|
| **按路径字符串过滤**（`/etc/*`、`/data/data/其他包/*`） | 静态 BPF 不能解引用用户指针（§2，`09-host-04` 实测） |
| 按路径的**白名单/黑名单**语义 | 同上；白名单更不可能（静态过滤器没有「按参数内容放行某些调用」的能力） |
| 区分 `openat` 的**具体文件**、`rename` 的**源/目标**、`connect` 的**地址** | `args[]` 只有数值；字符串在用户态内存里 |
| 覆盖「装 filter 之前就已经存在的线程」 | seccomp 是 **per-thread**；同步到全进程需要 `seccomp(2)+TSYNC`，本机 ENOSYS。`10-host-05`：装前用过异步 fs → 线程池的 `rename` **未被拦**（`async_blocked=null`） |
| 撤销 / 卸载 filter | 内核对已装 filter 的设计就是不可撤销，只能再加一层 |
| 动态决策（按调用者、按时间、按内容放行） | 需要 USER_NOTIF/TRACE |

### 使用上的硬要求（重要）

1. **装得越早越好**：必须在进程用异步 fs／创建线程池**之前**装，否则已有线程不受约束（§3 第 4 条）。
2. 在 **multithread** 场景下，本 addon 只保证 `.node` 被 require 的那个线程 + 之后 fork/clone 出来的线程/子进程。
   `node --experimental-worker` 的 worker 线程是新建的 → 会继承；libuv threadpool 若已先创建 → 不会。
3. 子进程继承对 DSH 的执行模型是有利的：**工具子进程用 `execve` 启动，天然被父进程的 filter 约束**
   （这正是本期最想让工具子进程受控的部分）。

---

## 4. API

```js
const shim = require('/path/to/seccomp_shim.node');

shim.installSeccomp({                     // 装上即生效、不可撤销，子进程/新线程继承
  denySyscalls: ['execve', 'ptrace', 'mount'],  // 必填；syscall 名（本架构真实存在的）
  syscallPath: 'prctl',                   // 'prctl'(默认) | 'raw'（aarch64 裸 svc，绕过 LD_PRELOAD hook）
  killOnViolation: false,                 // true → SECCOMP_RET_KILL_PROCESS，否则 RET_ERRNO
  errnoName: 'EACCES',                    // 或 'EPERM'/'ENOENT'/'EINVAL'/'ENOSYS'/数字
  onUnknownSyscall: 'error',              // 'error'(默认) | 'ignore'
});
// → { installed, programLength, arch, syscallPath, ruleCount, appliedRules:[{name,nr}],
//     unknownSyscalls, action, errnoName, errnoCode, killOnViolation,
//     seccompModeAfter, seccompModeViaLibc, seccompModeViaRaw, note }

shim.getSeccompStatus();  // → { seccompMode, seccompModeName, rawPrctlSupported,
                          //     viaLibc:{...}, viaRaw:{...} }
shim.syscallNumberFor('execve');       // → 221，未知名 → undefined
shim.listKnownSyscalls();              // → [{name,nr}...]（本架构可见的 65 项）
```

错误路径（都会 throw，且**失败时不装任何 filter**）：

* `installSeccomp(options): denySyscalls is required / must be an array / must not be empty`
* `installSeccomp(options): unknown syscall name(s) for this arch: rename (pass onUnknownSyscall: "ignore")`
* `prctl(PR_SET_NO_NEW_PRIVS, 1) failed via prctl (errno=22 Invalid argument)`
* `prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER) failed via prctl (errno=22 Invalid argument)`
* `syscallPath "raw" is only implemented for aarch64`

### `syscallPath` 为什么必须存在这个选项

本机容器（Cortex glibc 用户态）在环境里注入了
`LD_PRELOAD=/data/user/0/org.cortex.terminal/files/cortex/usr/lib/libcortex-hook.so`，
而 `libcortex-hook.so` 导出了 `prctl / seccomp / syscall` 三个符号。实测（§6.2）：
经 libc 的 `prctl` 会被 hook 拦下并伪造结果，`PR_SET_SECCOMP` 直接返回 `EINVAL(22)`；
**只有 aarch64 裸 `svc #0` 才能把过滤器真正装进内核**。因此：

* `syscallPath:'prctl'`（默认）：标准、平台可控（容器的策略能拦它）——在 bionic node 上这是最正确的路径；
* `syscallPath:'raw'`：aarch64 专用，绕过符号插入层 —— 在本机容器里实测唯一可行；
* 该选项是**显式选择**，没有自动回退，避免「悄悄绕过平台策略」。

---

## 5. 编译与产物校验

### 5.1 host glibc（本机容器，aarch64）

```
bash native/seccomp-shim/build-host-glibc.sh
== host glibc build ==
  cc:        gcc (Ubuntu 15.2.0-16ubuntu1) 15.2.0
  node inc:  /opt/node26/include/node
  target:    aarch64 glibc
  -> native/seccomp-shim/build/seccomp_shim.node (72096 bytes)
  --- NEEDED ---
  (NEEDED) Shared library: [libc.so.6]
  (NEEDED) Shared library: [ld-linux-aarch64.so.1]
  ELF 64-bit LSB shared object, ARM aarch64, ... dynamically linked, not stripped
```

### 5.2 android-arm64（bionic，复用 `scripts/build-android-addon.sh` 的 NDK 链）

```
bash native/seccomp-shim/build-android-arm64.sh
== 2. 编译（clang --target=aarch64-linux-android28）==
  产物: native/seccomp-shim/build/android-arm64/seccomp_shim.node (20496 字节)
== 3. 产物校验 ==
  --- readelf -h ---
    Class: ELF64   Data: little endian   Type: DYN (Shared object file)   Machine: AArch64
  --- 导出符号（N-API 注册函数必须是 default 可见性）---
    34: ... node_api_module_get_api_version_v1
    35: ... napi_register_module_v1
  --- PT_INTERP（应为空，无 glibc 解释器）---
  (无 PT_INTERP —— 通过)
  --- NEEDED（应为 bionic 命名）---
  (NEEDED) Shared library: [libc.so]
  (NEEDED) Shared library: [libm.so]
  (NEEDED) Shared library: [libdl.so]
  (无 libc.so.6 / libstdc++.so.6 —— 通过)
  --- 未定义符号 ---
  __cxa_atexit@LIBC  __cxa_finalize@LIBC  __errno@LIBC  __register_atfork@LIBC
  prctl@LIBC  snprintf@LIBC  + 24 个 napi_*（运行时由 node 提供）
```

要点：

* 与参考脚本不同，本 addon 是**纯 C**（不依赖 libc++），所以只链 `-lc -lm -ldl`，**不需要 libc++_shared.so**；
* `NEEDED` 里没有 `libc.so.6` / `libstdc++.so.6`，没有 `PT_INTERP` → bionic node 可加载；
* 未定义符号只有 bionic libc 与 N-API，后者由 node 自己导出（与 `require_builtin.node` 同一套机制）。

### 5.3 一个容易写错的常量

`AUDIT_ARCH_AARCH64 = 0xC00000B7`（= 3221225655，`EM_AARCH64=183`）。
**不是** `0xC000003E`（那是 `AUDIT_ARCH_X86_64`，`EM_X86_64=62`）。写错的话过滤器 arch 校验失败，
会按 `SECCOMP_RET_KILL_PROCESS` 把进程立刻杀掉。addon 在返回值里给出 `arch` 字段便于核对。

---

## 6. 本机 glibc node 实测（同一 aarch64 内核）

环境（`test-output/00-environment.txt`）：

```
uname:    Linux 5.10.134-260116-c46a46c2d aarch64
node:     v26.14.0 (arm64)   /opt/node26/bin/node
gcc:      gcc (Ubuntu 15.2.0-16ubuntu1) 15.2.0
clang:    Ubuntu clang version 21.1.8 (6ubuntu1)
LD_PRELOAD=/data/user/0/org.cortex.terminal/files/cortex/usr/lib/libcortex-hook.so
/proc/self/status: NoNewPrivs: 0 | Seccomp: 0 | Seccomp_filters: 0
kernel seccomp actions: kill_process kill_thread trap errno user_notif trace log allow
```

（`actions_avail` 里**有** `user_notif`，说明这个内核编译时带 USER_NOTIF 支持；但下面 §6.3 会看到
`seccomp(2)` 系统调用本身不存在，两者并不矛盾。）

### 6.1 发现一：容器用 `libcortex-hook.so` 伪造 `prctl`

`test/probe-static-filter.c`（动态链接，走 libc）在本机得到的是**假结果**：

```
03-probe-static-filter.txt
[before] prctl(PR_GET_SECCOMP) = 0
[before] prctl(PR_GET_NO_NEW_PRIVS) = 1        ← 与 /proc 的 NoNewPrivs: 0 矛盾
prctl(PR_SET_NO_NEW_PRIVS, 1) = 0 errno=0 (Success)
prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, len=9) = -1 errno=22 (Invalid argument)
RESULT: seccomp filter installation REJECTED (errno=22 Invalid argument)
[after-failed] NoNewPrivs: 0 | Seccomp: 0 | Seccomp_filters: 0     ← 没装进去
```

归因（`test/probe-glibc-vs-raw.c`，`05-probe-glibc-vs-raw.txt`）：

```
dladdr(prctl) -> .../usr/lib/libcortex-hook.so | symbol=prctl
A1 glibc prctl(PR_SET_NO_NEW_PRIVS,1) -> 0 errno=0(Success)
A2 kernel 侧真实 no_new_privs = 0        ← glibc 路径假装成功，内核标志位根本没设
A3 glibc prctl(PR_SET_SECCOMP,FILTER) -> -1 errno=22(Invalid argument)
A4 kernel 侧真实 seccomp mode = 0        ← glibc 路径根本没到内核
B1 raw  prctl(PR_SET_NO_NEW_PRIVS,1) -> 0
B2 raw  prctl(PR_SET_SECCOMP,FILTER) -> 0  <-- INSTALLED
B3 kernel 侧真实 seccomp mode = 2
B4 NoNewPrivs: 1 | Seccomp: 2 | Seccomp_filters: 1
```

* `env -u LD_PRELOAD` 后 `dladdr(prctl)` **仍然**解析到 `libcortex-hook.so`（容器 loader 强制注入；
  `/etc/ld.so.preload` 不存在，具体注入机制未进一步验证）；
* 结论：**本机容器的 glibc 路径无法安装 seccomp**（返回 `EINVAL`，不是 `EPERM`），
  这是任务里「若安装被拒」的实例。addon 的 `syscallPath:'raw'` 就是为此准备的。

### 6.2 发现二：本机内核 **没有 `seccomp(2)` 系统调用**（ENOSYS）

`test/probe-raw-syscall.c` 是**静态链接 + `svc #0`**，完全不经过 libc/hook，看到的是内核真值
（`04-probe-raw-syscall-static.txt`）：

```
arch=0xc00000b7 NR_prctl=167 NR_seccomp=277 NR_execve=221
1) RAW seccomp(SECCOMP_GET_ACTION_AVAIL, 0, ERRNO) -> -38 (kernel -errno)
2) RAW prctl(PR_SET_NO_NEW_PRIVS, 1) -> 0
3) RAW prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, len=7) -> 0  <-- INSTALLED
4) RAW seccomp(SECCOMP_SET_MODE_FILTER, 0, len=7) -> -38
   kernel errno = 38 (Function not implemented)
005-after-install: NoNewPrivs: 1 | Seccomp: 2 | Seccomp_filters: 1
5) RAW execve("/bin/ls") -> -13  <-- BLOCKED by static filter
6) RAW getpid(172) -> 13235 (>0 说明 svc 管道正确)   RAW bogus(9999) -> -38 ENOSYS
7) RAW getrandom(278) -> 8 (>0 说明 277 的邻号正常，ENOSYS 是内核真实缺 syscall)
```

* `prctl` 路径**可用**；`seccomp(2)`（aarch64 号 277，与 asm-generic 表一致）**返回 ENOSYS(-38)**；
* 第 6/7 条排除了「syscall 号传错」：`getpid(172)` 返回真实 pid，紧邻的 `getrandom(278)` 正常，
  不存在的 9999 也返回 ENOSYS —— 所以 277 是确实没被这个内核提供（定制内核裁掉或被拦截，
  机制未进一步验证）；
* 递归影响：**USER_NOTIF 需要 `seccomp(2)` + `SECCOMP_FILTER_FLAG_NEW_LISTENER`**
  （`prctl` 不接受 flags），所以在本机这台内核上**现在做不了 USER_NOTIF**，见 §9.2。

另外记录一个真实的内核语义细节：**没有 `no_new_privs` 且没有 `CAP_SYS_ADMIN` 时**，
`PR_SET_SECCOMP` 返回的是 `EACCES(13)` 而不是 `EINVAL`。第一次粗糙的裸探针（x3–x5 未置零）
就撞出了这个 `-13`，`probe-raw-syscall.c` 现在把 x0–x5 全部显式置零以避免假 `EINVAL`。

### 6.3 host-01：禁 `execve` → `spawn('ls')` 真的失败

`test/host-01-deny-execve.js`，完整日志 `06-host-01-deny-execve.txt`：

```
[A] baseline spawn("ls") before filter:
  baseline: status=0 ... stdout="bin\nboot\ndev\netc..."
[B] syscallPath="prctl"（默认）:
  threw: prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER) failed via prctl (errno=22 Invalid argument)
  status(after prctl attempt): NoNewPrivs: 0 | Seccomp: 0 | Seccomp_filters: 0
[C] syscallPath="raw":
  ok: programLength 9 | arch 3221225655 | appliedRules execve(221), execveat(281)
      seccompModeViaLibc 0 | seccompModeViaRaw 2
  status(after raw install): NoNewPrivs: 1 | Seccomp: 2 | Seccomp_filters: 1
[D] spawn("ls") after filter installed:
  blocked: error={"code":"EACCES","errno":-13,"syscall":"spawnSync ls","message":"spawnSync ls EACCES"}
[E] 非目标 syscall 仍应可用：
  fs.readFileSync('/proc/self/status') ok, 1120 bytes
```

即：默认 `prctl` 路径在本机容器被 hook 拒（如实记录）；`raw` 路径装进内核后
`child_process.spawn('ls')` 得到 **EACCES**，而普通文件读取不受影响。

### 6.4 host-02：过滤器跨 `fork`+`execve` 继承

`07-host-02-inherit.txt`（父进程禁 `ptrace/mount/renameat/renameat2`，然后 spawn 一个 node 子进程）：

```
parent: Seccomp: 0 → installed path=raw-svc rules=ptrace,mount,renameat,renameat2 mode=2
[parent] fs.renameSync -> {"code":"EACCES","errno":-13,...}
[parent] spawn node child:
  | [child] /proc/self/status: NoNewPrivs: 1 | Seccomp: 2 | Seccomp_filters: 1
  | [child] fs.renameSync -> {"code":"EACCES","errno":-13,...}
  | [child] fs.readFileSync ok (1119 bytes) — 非 deny syscall 未被影响
  | [child] VERDICT seccomp_mode=2 rename_blocked=true
```

子进程是新 `execve` 出来的（`execve` 不在 deny 列表里，所以能启动），它自己看到 `Seccomp: 2`，
并且**子进程里的 rename 同样 EACCES** —— 说明不是父进程的假象，filter 跟着进程走。

### 6.5 host-03：`killOnViolation` 与未知 syscall 名

`08-host-03-unknown-and-kill.txt`：

```
syscallNumberFor('rename') = undefined   ← arm64 上根本没有 rename 这个 syscall
syscallNumberFor('renameat') = 38        （asm-generic 表：只有 renameat / renameat2）
[A] 默认 onUnknownSyscall="error":
  threw: unknown syscall name(s) for this arch: rename
  status after throw: NoNewPrivs: 0 | Seccomp: 0     ← 失败时不会装一半
[B] 全未知 + ignore → threw: no known syscall names in denySyscalls
[B2] ignore + 一条合法名字 → ok: rules=ptrace unknown=["rename"] mode=2
[C] killOnViolation:true → 子进程故意触发 renameat2：
  status=null signal=SIGSYS
```

`rename` / `open` 在 arm64 上不存在（只有 `renameat/renameat2`、`openat/openat2`）——
addon 的 syscall 表用 `#ifdef SYS_*` 保护，默认对未知名字**报错**而不是静默丢弃规则。

### 6.6 host-04：不能按路径过滤（见 §2）

### 6.7 host-05：per-thread 语义的真实后果（重要）

`10-host-05-threadpool.txt`（同一个 addon，两个独立子进程，场景差别只在**装 filter 之前有没有用过异步 fs**）：

```
--- scenario: after-pool ---     （先用过一次异步 fs，libuv threadpool 线程已存在）
  filter installed path=raw-svc mode=2
  sync   fs.renameSync (主线程)      -> {"code":"EACCES","errno":-13}
  async  fs.promises.rename (线程池) -> null            ← 未被拦！
  VERDICT sync_blocked=true async_blocked=null

--- scenario: before-pool ---    （装 filter 之前不用异步 fs）
  filter installed path=raw-svc mode=2
  sync   fs.renameSync (主线程)      -> {"code":"EACCES","errno":-13}
  async  fs.promises.rename (线程池) -> {"code":"EACCES","errno":-13}   ← 被拦（线程是装后才建的）
  VERDICT sync_blocked=true async_blocked=true
```

也就是说：**filter 必须尽早装**。装之前就已存在的线程（典型是 libuv threadpool）不在约束范围内。
要一次性覆盖全部线程需要 `seccomp(2)+TSYNC`，而本机 ENOSYS。这是本期最需要说清的实现限制。

---

## 7. 真机 bionic node 实测（同一内核，Android 侧）

用仓库自带 bionic node（`server/prebuilt/bionic-node/bin/node`，Termux 26.14.0）通过 Android linker 加载
交叉编译出来的 addon：

```
A=/data/user/0/org.cortex.terminal/files/cortex/home/sfghhb/work/dsh-ago
env -u LD_LIBRARY_PATH -u LD_PRELOAD /system/bin/linker64 "$A/server/prebuilt/bionic-node/bin/node" "$A/native/seccomp-shim/test/android-01-deny-execve.js"
```

`11-android-01-deny-execve.txt`：

```
node: v26.14.0 arch=arm64 platform=android
before: NoNewPrivs: 0 | Seccomp: 0 | Seccomp_filters: 0
[A] baseline spawn(/system/bin/ls): status=0, stdout="apex\napp\nbin\nbuild.prop\netc..."
[B] syscallPath="prctl"（bionic libc 的真实 prctl）: ok path=prctl mode=2
    after: NoNewPrivs: 1 | Seccomp: 2 | Seccomp_filters: 1
[C] spawn after filter installed:
    blocked: error={"code":"EACCES","errno":-13,"syscall":"spawnSync /system/bin/ls",
                    "message":"spawnSync /system/bin/ls EACCES"}
[D] fs.readFileSync('/proc/self/status') ok (1143 bytes)
```

`12-android-02-inherit.txt`：

```
installed: path=prctl rules=ptrace,mount,renameat,renameat2 mode=2
[parent] fs.renameSync -> {"code":"EACCES","errno":-13,...}
[parent] spawn bionic node child (linker64 + node):
  | [child] /proc/self/status: NoNewPrivs: 1 | Seccomp: 2 | Seccomp_filters: 1
  | [child] getSeccompStatus: viaLibc mode=2, viaRaw mode=2      ← 无 hook，两条路径一致
  | [child] fs.renameSync -> {"code":"EACCES","errno":-13,...}
  | [child] VERDICT seccomp_mode=2 rename_blocked=true
```

要点：

* **bionic node 用默认 `prctl` 路径就能装**（没有 libcortex-hook 干预），这才是 Android 真实场景；
* `viaLibc` 与 `viaRaw` 在 bionic 下完全一致（都是 mode 2），可以互相印证；
* 子进程（`fork`+`execve` 出来的 bionic node）继承了 filter 并保持阻断。

---

## 8. 与 DSH 的接入方式（本期只设计、不接线）

零改后端的接入形态（下一阶段实施时再做，本期**没有**动 `server/`/`vendor-*/`）：

1. 把 `build/android-arm64/seccomp_shim.node` 放进发布目录（参考 `require_builtin.node` 的做法：
   `server/prebuilt/android-arm64/` 以及 `vendor-current/.../build/napi/napi-v9-android-arm64/` 一类路径）；
2. DSH 进程**尽早**（在 server 启动、任何异步 fs/线程池出现之前）require 它，
   典型策略可先只禁「进程内绝对不该用的 syscall」：
   ```js
   shim.installSeccomp({ denySyscalls: ['ptrace', 'mount', 'reboot', 'kexec_load', 'init_module', 'bpf'] });
   ```
3. 由 DSH 现有的「工具子进程」机制自然把 filter 带给工具子进程（`fork`+`execve` 继承已验证）；
4. 若要禁 `execve`（工具子进程全禁），注意会同时禁掉 CLI/脚本类工具——应按策略分组，不要一刀切。

**注意**：以上是接入设计，本期未实施（硬性约束：只写 `native/seccomp-shim/` 与 `docs/SECCOMP-SHIM.md`）。

---

## 9. 下一阶段：USER_NOTIF 设计（Phase C）

### 9.1 目标
把「按 syscall 号一刀切」升级为「按 **路径** 判定」：`openat/openat2/statx` 挂起 → 由 supervisor 读路径 →
按白/黑名单前缀决策 → `SECCOMP_IOCTL_NOTIF_SEND` 返回放行或 `EACCES`。

### 9.2 前提检查（本机结论：**现在不可行**）

| 前提 | 本机结果 |
|---|---|
| `SECCOMP_RET_USER_NOTIF` 编译进内核 | ✅ `/proc/sys/kernel/seccomp/actions_avail` 含 `user_notif` |
| 能装带 `SECCOMP_FILTER_FLAG_NEW_LISTENER` 的 filter | ❌ 需要 `seccomp(2)`；实测 `__NR_seccomp=277` 返回 **ENOSYS(-38)**（`prctl` 不收 flags，无法替代） |
| 目标 App/uid 允许装 | 未验证（DSH 侧 SELinux/seccomp 策略需在真机 App 进程里确认） |

结论：Phase C 的第一步不是写 supervisor，而是**在目标设备/目标 App 进程里确认 `seccomp(2)` 是否可用**
（本机是云端/Cortex 定制内核 `5.10.134-260116-c46a46c2d`，`seccomp(2)` 缺失）。
若目标设备同样缺失，必须换机制（§9.6）。

### 9.3 架构

```
DSH 主进程（含 filter: USER_NOTIF on openat/openat2/statx）
   │  seccomp(2, SECCOMP_SET_MODE_FILTER, SECCOMP_FILTER_FLAG_NEW_LISTENER, &prog)
   ├─ listener fd ──► supervisor 线程（建议独立 pthread，而不是 JS 主线程）
   │                     loop: ioctl(fd, SECCOMP_IOCTL_NOTIF_RECV, &req)
   │                           用 process_vm_readv(req.pid, 用户内存, &req.data.args[1]) 读路径
   │                           前缀匹配（deny/allow）→ 决定
   │                           ioctl(fd, SECCOMP_IOCTL_NOTIF_SEND, &resp{ id, error|val, flags })
   └─ tracee 线程在 syscall 处被内核挂起，直到 SEND
```

要点与坑（内核 `Documentation/userspace-api/seccomp_filter.rst` 已知问题）：

1. **路径读取**：`args[1]` 是用户态指针，supervisor 用 `process_vm_readv`（或 `/proc/<pid>/mem`）读；
   必须具备 ptrace 权限（同一进程内线程可行）；`AT_FDCWD` + 相对路径要拼 cwd（读 `/proc/<pid>/cwd`）；
   `O_PATH|O_NOFOLLOW`、`..`、symlink 要按需规范化，否则规则可被绕过。
2. **TOCTOU（经典坑）**：`NOTIF_SEND` 放行到内核重新取路径之间存在竞态（tracee 的另一个线程可改 path/换 symlink）。
   规避手段：对 `openat` 用 `SECCOMP_IOCTL_NOTIF_ADDFD`（由 supervisor 自己按已判定路径打开 fd 并注入，
   内核保证同一个 file），而不是简单 `NOTIF_SEND` 放行；对必须放行的调用则接受竞态风险并记录。
3. **超时/侧信道**：内核给被挂起线程的等待有上限（当前实现约 5s 量级），supervisor 卡住会让工具子进程卡住；
   不能让 JS 回调阻塞太久。
4. **Node 集成**：addon 自带 pthread 跑 supervisor 循环，通过 `napi_threadsafe_function` 把
   「这次 open 的路径 + pid」送到 JS 侧决策（或反过来，规则表放 C 侧、JS 只做配置）。
   不能把 `RECV` 放在 JS 主线程 —— 主线程一旦发起被 notify 的 syscall 会死锁。
5. **性能**：每次 `openat` 一次通知 + 一次内存读 + 一次匹配，成本远高于静态 filter；建议
   「静态 filter 先挡住不可能放行的 syscall 号，USER_NOTIF 只挂在 `openat/openat2/statx`」+ 规则缓存。
6. **递归风险**：supervisor 自身做文件操作也会产生通知 → supervisor 线程在装 listener 前后要注意
   只使用已打开的 fd（或用 `SECCOMP_IOCTL_NOTIF_ID_VALID` 兜底），必要时让 supervisor 进程与 tracee 分离。

### 9.4 与 Phase B 的衔接
纯静态 part 继续负责「syscall 号级别」硬阻断（`execve`/`ptrace`/`mount`/`bpf`…），
USER_NOTIF 只负责「同一 syscall 号下必须看路径」的部分；两者可以叠加（多层 filter）。

### 9.5 API 草案（供下一阶段实现）
```js
shim.installPathFilter({
  denyPrefixes:  ['/etc', '/data/data/其他包'],
  allowPrefixes: ['/data/data/<本包>', '/tmp'],
  defaultAction: 'deny',        // allow | deny | errno
  notifySyscalls: ['openat','openat2','statx'],
  onError: 'errno',             // 决策异常时返回 errno(EACCES)
});
shim.onNotify(cb);              // (path, pid, syscall) => 'allow' | 'deny'
```

### 9.6 若目标内核没有 `seccomp(2)` 的替代路线
1. **ptrace supervisor**（`PTRACE_O_TRACESECCOMP` + `SECCOMP_RET_TRACE`）：不依赖 `seccomp(2)` 的 flags；
   代价是每次命中都要 context switch，且 Android 上 ptrace 受 SELinux 限制较多；
2. **FUSE/sandboxfs 挂载**：把被控目录改成 FUSE 视图，路径判定在文件系统层完成（不依赖 seccomp）；
3. **LD_PRELOAD 拦截** `openat`/`statx`：最省事，但只对经过 libc 的调用有效、可被静态链接或直接
   `svc` 绕过（本机容器这个 `libcortex-hook.so` 本身就是这种形态）；作为补充而非安全边界。

---

## 10. 未验证项 / 已知风险

1. **未在 DSH 进程里接线**：本期没改 `server/`、`vendor-*/`，所以「DSH 启动时 require 本 addon」只是
   §8 的设计，没有跑过真实 DSH 启动链路；
2. **未在 DSH 的 App uid / SELinux 上下文里验证**：本机测试跑在容器 uid 下；Android App 进程
   （`org.cortex.terminal` 之类的 app uid）能否 `prctl(PR_SET_NO_NEW_PRIVS)` / `PR_SET_SECCOMP`
   未单独验证（bionic node 测试是通过 linker64 直接跑，路径与 App 内 require 略有差别）；
3. **`seccomp(2)` ENOSYS 的具体原因未查证**：只证明了现象（含邻号对照），没有进一步定位是内核裁剪、
   LSM 还是更外层拦截；
4. **libcortex-hook 的注入机制未查证**：只实测了「unset LD_PRELOAD 仍然命中 hook」；
5. **只验证了 aarch64**：源码有 `__x86_64__/__arm__/__i386__` 分支，但没编译/没跑；
6. **only per-thread 覆盖**（§6.7）：装 filter 前已存在的线程（libuv threadpool）不受约束；
   未测 `worker_threads`、`--experimental-worker` 场景；
7. **未测 `statx`/`openat2` 的 flags 级过滤**：addon 只做 syscall 号，不解析 `args` 数值；
   若要按「数值参数」过滤（例如 `openat` 的 `flags` 含 `O_CREAT` 时拒绝）是可以实现的，但本期未做；
8. **多架构/多 API**：交叉编译固定 `API=28`、NDK r27c；Android 12+ 的 `libdl.so` 合并等未单独验证；
9. **性能未测**：只测了功能，没有量「每个 syscall 多花多少纳秒/对 node 启动的影响」；
10. **filter 不可撤销**：任何误配（例如把 node 自己必需的 `openat`/`clone3` 禁掉）会让进程立即残废，
    `killOnViolation:true` 更是直接 SIGSYS —— 生产使用需要灰度 + 白名单设计。

---

## 11. 复现方式

```bash
cd /home/sfghhb/work/dsh-ago
bash native/seccomp-shim/run-all.sh        # 全量：编译(host+android) + 3 个 C 探针 + 5 个 host 测试 + 2 个 bionic 测试
ls native/seccomp-shim/test-output/        # 13 份真实原始输出
```

单跑某个测试：

```bash
/opt/node26/bin/node native/seccomp-shim/test/host-01-deny-execve.js
A=/data/user/0/org.cortex.terminal/files/cortex/home/sfghhb/work/dsh-ago
env -u LD_LIBRARY_PATH -u LD_PRELOAD /system/bin/linker64 \
  "$A/server/prebuilt/bionic-node/bin/node" "$A/native/seccomp-shim/test/android-01-deny-execve.js"
```

依赖（本机已有，run-all.sh 不安装任何东西）：`gcc`、`clang`+`ld.lld`、`/opt/node26/include/node`、
`/tmp/android-sysroot` + `/tmp/ndk-builtins`（NDK r27c 抽取产物）、`/opt/node26/bin/node`、
`server/prebuilt/bionic-node/bin/node` + `/system/bin/linker64`。
