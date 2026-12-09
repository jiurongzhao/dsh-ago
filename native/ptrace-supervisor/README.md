# native/ptrace-supervisor — 刀 C4：ptrace 路径级 supervisor

deep 档的「路径级」控制层：不是 seccomp 那种 syscall **黑名单**，而是对
`openat / openat2 / connect / execve / execveat` 做**白名单**判定，命中不了就把这次调用
拒绝掉（寄存器层面把返回值改成 `-EACCES`），并把每一次判定写成审计 JSONL。

它**不需要 root**：父进程 fork 出子进程，子进程 `PTRACE_TRACEME` 后把自己停下来，
父进程 `PTRACE_SETOPTIONS` + `PTRACE_SYSCALL` 开始跟，子进程再 exec 目标程序。
所以只要「同 uid 的父子关系」就成立 —— 容器里 uid=1000、CapEff=0、没有 yama 也能用。

```
                         ┌──────────── supervisor（父） ────────────┐
start.js ──spawn──▶ ptrace-supervisor ──fork──▶ 子进程 PTRACE_TRACEME + SIGSTOP
                         │  SETOPTIONS(TRACECLONE|FORK|VFORK|EXEC|SYSGOOD|EXITKILL)
                         │  PTRACE_SYSCALL 循环：每次 stop 看 x8 + 参数
                         └── allow ⇒ 原样放行 ／ deny ⇒ x8=-1 + x0=-EACCES
                                                    └── execve 目标（node 本体）
```

## 构建

```bash
native/ptrace-supervisor/build-host-glibc.sh      # 本机容器（aarch64 glibc）+ 静态取证目标
native/ptrace-supervisor/build-android-arm64.sh   # NDK sysroot → build/android-arm64/ptrace-supervisor
scripts/deep-ptrace.sh build [--android]          # 上面两个的封装
```

产物：`build/ptrace-supervisor`（host glibc，取证用）、
`build/android-arm64/ptrace-supervisor`（bionic/arm64 PIE，随 runtime 发布，约 35 KB）。
`build-android-arm64.sh` 复用 `native/seccomp-shim/build-android-arm64.sh` 的那套
NDK 工具链（`clang --target=aarch64-linux-android28 --sysroot=/tmp/android-sysroot -fuse-ld=lld`
+ `crtbegin_dynamic.o`/`crtend_android.o` + compiler-rt builtins，`-nostdlib` 绕开 `-lgcc`）。

## 用法

```bash
scripts/deep-ptrace.sh selftest                 # 能不能 attach / 改寄存器 / 交付 EACCES
scripts/deep-ptrace.sh bionic                   # 在**真 bionic**（/system/bin/linker64）下自检 android 产物
scripts/deep-ptrace.sh bionic -- --read /system:/apex -- /system/bin/sh -c 'echo hi'
scripts/deep-ptrace.sh info                     # ptrace_scope / CapEff / SELinux / 产物
scripts/deep-ptrace.sh evidence                 # 完整验收矩阵 → native/ptrace-supervisor/test-output/
scripts/deep-ptrace.sh bench 20000               # 开销（每 syscall 停一次 + node 启动）
scripts/deep-ptrace.sh run --read /etc:/tmp --audit /tmp/a.jsonl -- /bin/cat /etc/hostname

# 直接调用
build/ptrace-supervisor --read /tmp --write /tmp/out --connect 127.0.0.1:45990 -- node app.js
build/ptrace-supervisor --selftest /tmp/selftest.tmp
build/ptrace-supervisor --print-config
```

CLI：`--read/--write/--exec/--connect/--connect-audit/--audit/--mode/--audit-allow/--quiet/--verbose/
--selftest [PATH]/--print-config/--version/--help`（`--read` 等也接受 `:`/`;` 分隔的多个前缀）。

## 语义（一句话：配了哪类才管哪类）

| 类别 | 不配 | 配了 |
| --- | --- | --- |
| READ | 读不限制 | 读默认拒，命中前缀才放行 |
| WRITE | **写意图一律拒** | 写意图命中前缀才放行 |
| EXEC | exec 不限制 | exec 必须命中前缀 |
| CONNECT | 连接不限制 | 连接必须命中规则；`--connect-audit` / `DSHAGO_PTRACE_CONNECT=audit` = 只审计不拦 |

- **写意图**：`O_WRONLY/O_RDWR/O_CREAT/O_TRUNC/O_APPEND` 任一位置位即视为写（`openat2` 从
  `struct open_how` 里读 flags，不是寄存器 x2 的指针值）。
- **路径判定 = 规范路径优先**：`realpath` 成功就只看规范路径（软链、`..`、别名都已解析）；
  失败（目标还不存在）退回字面量；字面命中而规范不命中 ⇒ 判 `symlink-escape` 并拒绝。
- **fail-open**：任何解析失败（`/proc/<pid>/mem` 读不到、地址族不认识、路径为空）都放行并记
  `reason`，绝不让「取证失败」变成「业务挂掉」。
- **引导期豁免**：目标 exec 成功（`PTRACE_EVENT_EXEC`）之前一律放行 —— 否则 supervisor 自己的
  `execvp` PATH 搜索、目标那次 execve 都会被自己的白名单拒掉，连目标都起不来。
- env：`DSHAGO_PTRACE_READ/WRITE/EXEC`（`:`/`;` 分隔）、`DSHAGO_PTRACE_CONNECT`（`,`/`;`/空白）、
  `DSHAGO_PTRACE_MODE=enforce|audit`、`DSHAGO_PTRACE_AUDIT`、`DSHAGO_PTRACE_AUDIT_ALLOW=0`、
  `DSHAGO_PTRACE_QUIET=1`。

目标进程侧的退出码/信号原样透传（信号 → `128+sig`）；supervisor 收到
`TERM/INT/HUP/QUIT` 转发给被跟进程（另设 `PTRACE_O_EXITKILL` 兜底）。
新线程/新进程自动跟随（`TRACECLONE/FORK/VFORK` + 自动补 `SETOPTIONS`）。

## 审计 JSONL

```json
{"ts":1796848951071,"pid":42548,"syscall":"openat","nr":56,"class":"open",
 "target":"/etc/hostname","access":"read","decision":"deny","rule":"none",
 "reason":"not-in-read-allowlist","mode":"enforce","errno":13}
```

`rule` 命中白名单时是命中的那条前缀（诊断「白名单写太宽/写错」最有用）；
`reason` 取值：`ok` / `not-in-read-allowlist` / `not-in-write-allowlist` / `not-in-exec-allowlist` /
`no-write-allowlist` / `no-exec-allowlist` / `no-read-allowlist` / `symlink-escape` /
`pre-exec-bootstrap` / `connect-audit` / `fail-open`(`mem-read-failed@0x…`、
`unknown-address-family`)。`--print-config` 会把最终白名单**逐条**打出来，便于核对。

## bionic（真机）上的行为差异 —— **已修**的一类崩溃

Android 的 linker 在 `execve` 之后、进 `main` 之前会 `open("/dev/null", O_RDWR)`（失败再退
`/sys/fs/selinux/null`）来修补 0/1/2 号 fd。**这一步被拒 ⇒ bionic 的 stdio 起不来 ⇒ 目标直接
SIGSEGV（exit 139）**，而 glibc 上完全看不到（`ld.so` 不开 `/dev/null`）。所以：

* `is_builtin_dev_allow()` 对 `/dev/null`、`/sys/fs/selinux/null`、`/dev/zero` 的 open **无条件放行**
  （`rule=builtin-dev-null`）——写空设备没有副作用，永不该拒；这条在写意图判定之前生效，
  「WRITE 未配置 ⇒ 一律拒写」也不例外。
* 真机实测（Android 10 / SDK 29 / bionic）：修前 `exit=139`，修后
  `{"selftest":true,...,"exit":13,"decisions":19}`。
* 容器里想复现真机行为，用 `scripts/deep-ptrace.sh bionic`：容器对动态 ELF 的 exec 会强行套
  glibc `ld-linux`（android 产物直接跑会报 `invalid ELF header`），所以脚本编一个**静态**启动器
  （静态 ELF 不走 cortex hook）把控制权交给真 `/system/bin/linker64`。
* 真机上还有一条**路径**坑：`/system/lib64/libc.so` 等是**指向 `/apex/...` 的软链**，READ 白名单
  只给 `/system` 会把库加载判成 `symlink-escape` 而拒掉（报 `library "libc.so" not found`）。
  白名单必须同时包含 `/apex`（start.js 的默认值已经包含）。

## 容器实测的坑（改代码前先看这里）

1. **libc `ptrace()` 被容器 hook 伪造成 EPERM** —— 一律走 `syscall(SYS_ptrace, …)`（117），
   这也是唯一的调用方式，真机上同样正确。
2. **`PTRACE_O_TRACESYSGOOD` 在本容器不生效**：所有 syscall-stop 都是 `sig=5` 且 `status>>16 == 0`，
   没有 `0x80` 位；`PTRACE_GET_SYSCALL_INFO` 恒返回 `op=NONE`。所以 `classify_stop()` 是自适应的：
   先看 `0x80`；再看 `GET_SYSCALL_INFO`；都不行时按「每 tid entry/exit 交替 + `x8 ∈ [0,1024]`」
   区分真假 `SIGTRAP`。真内核走第一条快路径，不受影响。
3. **多级 exec 之后 `/proc/<pid>/mem` 会 EIO**：容器的 `libcortex-exec.so` 会把 exec 拆成多级
   （中间 exec 一次 `libcortex-exec.so` 自己），旧的 mem fd 会读到 `EIO`。现在读失败会
   **重开一次 `/proc/<pid>/mem` 再读**，仍失败才 fail-open。
4. **路径虚拟化**：容器里 `realpath($CORTEX_ROOT/...)` 返回**虚拟根**路径（`$CORTEX_ROOT` → `/`），
   被 exec 的目标在 tracee 侧看到的是 `${CORTEX_ROOT}` 前缀的规范路径。所以白名单要两种写法
   都给（`scripts/deep-ptrace.sh` 的 `alias_forms()` 自动补）。**注意**：正因为如此，
   `list_add()` 不会自动加 `realpath` 结果等于 `/` 的条目 —— 一旦把 `/` 塞进白名单就等于
   什么都不管了（`entry_match` 里 `/` 匹配一切绝对路径）。
5. 容器不设 `TRACEEXIT` 也会上报 `PTRACE_EVENT_EXIT(6)`，已按事件处理。

## 已知不做 / 未做

- **没做 seccomp-BPF `SECCOMP_RET_TRACE` 快路径**：现在 `PTRACE_SYSCALL` 会在**每个** syscall
  停两次，代价是每 syscall 几十微秒（见 `control/ptrace-report.md` 的实测）。只对 5 个目标
  syscall 停是下一步。
- 只覆盖 5 个 syscall：`read/write/sendto/recvfrom`、`rename/unlink/mkdir` 等没有路径级判定
  （写意图靠 open 拦；已打开的 fd 上的 write 不拦）。
- 不拦静态链接程序里的裸 `svc` 指令？—— 不适用：`PTRACE_SYSCALL` 拦的是**内核 syscall 入口**，
  裸 `svc`、libc 包装、seccomp 无关，静态链接一样被拦（`test/target-*.c` 就是静态目标）。
- 不做 FUSE、不做网络 payload 检查。
