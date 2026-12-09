# native/preload — 刀 C3：LD_PRELOAD 深控 + seccomp 子进程 denylist

用 `LD_PRELOAD` 在**不改 vendor / app / start.js / hook** 的前提下，给受约束的进程树加一层
用户态策略（路径 / host / exec），并在构造函数里装上内核级 syscall denylist（fork+execve 继承）。

| 文件 | 作用 |
| --- | --- |
| `src/dshago_preload.c` | 唯一实现。拦截 `open/open64/openat/openat64/creat/connect/execve`，策略全走环境变量 |
| `build-host-glibc.sh` | 编 host aarch64 glibc 库 + 3 个探针（`probe_libc` / `probe_raw` / `probe_bench` + `probe_raw.static`） |
| `build-android-arm64.sh` | NDK r27c 交叉编 bionic 产物 `build/android-arm64/libdshago_preload.so` |
| `test/probe_libc.c` | 经 libc 符号的探针（read/write/fopen/stat/connect/exec） |
| `test/probe_raw.c` | 裸 `svc` 探针（openat/mount/ptrace/status）+ 静态版 |
| `test/probe_bench.c` | 开销探针（libc / lexical / realpath / 裸 svc 五种模式） |
| `test/node-preload.js` | node 本体 + 子进程 + 孙进程覆盖，并复用 `native/seccomp-shim` 的 `getSeccompStatus()` |
| `test/android-so-runtime.{sh,js}` | 在容器 Android 运行时（`/system/bin/linker64` + bionic node）检验 Android 产物 |
| `test/android-seccomp-shim.js` | 在 bionic 运行时里复用 `seccomp_shim.node` 装 denylist 并验证继承 |
| `test-output/` | `scripts/deep-preload.sh evidence` 的全量原始日志 + `README.txt` + `*-audit.log` |

> 设计、覆盖矩阵、实测数字与已知边界见 [`control/preload-report.md`](../../control/preload-report.md)；
> 一键入口是 [`scripts/deep-preload.sh`](../../scripts/deep-preload.sh)。

## 用法

```bash
cd /home/sfghhb/work/dsh-ago

bash native/preload/build-host-glibc.sh       # 或 scripts/deep-preload.sh build
bash native/preload/build-android-arm64.sh    # 或 scripts/deep-preload.sh build --android

bash scripts/deep-preload.sh fixture          # 造 fixture（$HOME/.dshago-preload/fixture）
bash scripts/deep-preload.sh stage            # 把 .so 暂存到 ld.so 接受的目录并做 canary
bash scripts/deep-preload.sh run \
  --allow-read  "$HOME/.dshago-preload/fixture/allow" \
  --allow-write "$HOME/.dshago-preload/fixture/allow:/dev/tty" \
  --no-seccomp -- bash -c 'cat /etc/hostname; cat $HOME/.dshago-preload/fixture/allow/ok.txt'
bash scripts/deep-preload.sh evidence         # 全量验收矩阵 → native/preload/test-output/
bash scripts/deep-preload.sh bench 200000     # 开销
```

手工用（不经脚本）：

```bash
LD_PRELOAD="$HOME/.dshago-preload/libdshago_preload.so" \
DSHAGO_READ_ALLOW="$HOME/.dshago-preload/fixture/allow" \
DSHAGO_SECCOMP='mount,ptrace,openat' DSHAGO_STATS=1 \
bash -c 'cat $HOME/.dshago-preload/fixture/allow/ok.txt'
```

## 环境变量（构造函数里解析一次，子进程靠 env 继承）

| 变量 | 含义 |
| --- | --- |
| `DSHAGO_READ_ALLOW` / `DSHAGO_READ_DENY` | 读白/黑名单，`:` 分隔路径前缀；设了白名单后未命中 → `EACCES`；黑名单优先 |
| `DSHAGO_WRITE_ALLOW` / `DSHAGO_WRITE_DENY` | 写白/黑名单（判定 `O_WRONLY/O_RDWR/O_CREAT/O_TRUNC/O_APPEND/O_TMPFILE`） |
| `DSHAGO_CONNECT_ALLOW` / `DSHAGO_CONNECT_DENY` | 目的地址白/黑名单，**逗号**分隔：`host:port`、`host:*`、`*:port`、`*:*`、`unix:/path`、`unix:*`（host 只做数值地址，不解析 DNS） |
| `DSHAGO_EXEC_ALLOW` / `DSHAGO_EXEC_DENY` | `execve` 路径白/黑名单 |
| `DSHAGO_RESOLVE` | `canonical`（默认，realpath 解析软链；策略规则同样 realpath 归一）或 `lexical`（纯词法，快 ~8µs/次） |
| `DSHAGO_AUDIT_FILE` | 审计文件（append）。路径既可用内核真实路径（裸 syscall 写），也可用容器 hook 视图路径（自动回退 libc open 走转译） |
| `DSHAGO_AUDIT_ALLOW` | `1` → 放行也写审计（默认只记拒绝） |
| `DSHAGO_STATS` / `DSHAGO_VERBOSE` / `DSHAGO_TAG` | 退出打印计数器 / 打印 seccomp 装载结果 / 审计标签 |
| `DSHAGO_SECCOMP` | 逗号分隔 syscall 名；`none` 关闭；不设 = 库内默认 denylist（32 条） |
| `DSHAGO_SECCOMP_KILL` | `1` → `SECCOMP_RET_KILL_PROCESS` 而不是返回 `EACCES` |
| `DSHAGO_SECCOMP_TSYNC` | `0` → 不试 `seccomp(2)+TSYNC`（默认先 TSYNC，`ENOSYS/EINVAL` 回退 `prctl`） |
| `DSHAGO_SECCOMP_FORCE` | `1` → 已有继承 filter 也再装一层（默认检测到就跳过，避免每层 exec 叠加） |

## 本容器里必须知道的两件事

1. **`LD_PRELOAD` 只接受 `$HOME`（`/data/user/0/org.cortex.terminal/files/**`）下的 .so**。
   放在仓库路径或 `/tmp` 时 ld.so 报 `cannot be preloaded (cannot open shared object file): ignored.`，
   所以 `scripts/deep-preload.sh` 会自动 stage 到 `${DSHAGO_STAGE:-$HOME/.dshago-preload}/` 并用 canary 验证。
   同理：审计文件、fixture 也建议放 `$HOME` 下（裸 syscall 看不到容器 hook 的路径别名）。
2. **本容器 `seccomp(2)+TSYNC` 可用**（裸 `svc` 实测返回 0），`/proc/self/status` → `Seccomp: 2 / Seccomp_filters: 1`。
   libc 包装的 `prctl(PR_GET_SECCOMP)` 会被容器 hook 欺骗（显示 0），**判断 seccomp 状态必须走裸 svc 路径**——
   `native/seccomp-shim` 的 `getSeccompStatus().viaRaw` 就是这条路径。

## 覆盖范围（如实）

- ✅ 命中：经 libc 符号 `open/open64/openat/openat64/creat/connect/execve` 的动态链接进程（bash、coreutils、node…），含 fork/execve 继承的整棵树。
- ❌ 不命中：静态链接程序（`LD_PRELOAD` 不加载）、裸 `svc`/`syscall()` 直发、glibc 内部不经 PLT 的调用（如 `fopen→__open64`）、`openat2`、`stat/unlink/rename/mkdir` 等其它路径类 syscall。
- seccomp denylist 是内核级的，对静态程序与裸 syscall 一样生效，但只能按 **syscall 号**，不能按路径；
  连 `openat` 一起禁会让新程序连 loader 都起不来（实测 `cannot execute: required file not found`）。
- Android 侧：交叉编译产物 OK（`ARM aarch64 / for Android 28`，`NEEDED=libc.so,libm.so,libdl.so`，无 `PT_INTERP`），
  但本容器 `/system/bin/linker64` **静默丢弃 `LD_PRELOAD`**（进程内 `LD_PRELOAD=<unset>`，`/proc/self/maps` 无本库），
  所以 Android 的 denylist 走已有 `seccomp_shim.node`（实测在 bionic node 里装成功、子进程 `Seccomp: 2`）。
