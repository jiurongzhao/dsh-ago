# native/fuse-guard — 刀 D3：raw /dev/fuse 路径级文件视图

deep 档 D3 的「ptrace/FUSE」之一：把 backing 目录以 **passthrough** 方式挂到视图目录，
只对「视图内 / 前缀白名单命中」的路径放行读写，视图外/越界路径一律拒绝：

- 读越界 → `ENOENT`（不暴露）；写越界 → `EACCES`；
- 每一次策略判定写成审计 JSONL。

**不依赖 libfuse**：直接 `open("/dev/fuse")` + `mount(2)`（type=`fuse`）+ 手写 FUSE 协议头
（`<linux/fuse.h>`）。挂载需要 root / `CAP_SYS_ADMIN`。

```
                         ┌─── fuse-guard（守护进程，root/CAP_SYS_ADMIN）───┐
start.js ──spawn──▶ fuse-guard ── open /dev/fuse + mount("fuse") ──▶ 视图目录
                         │  只读循环：READ /dev/fuse → 解析请求 → 策略判定 → WRITE 回复
                         │  视图内/前缀命中 → 转发 backing 的真实 syscall
                         │  越界 → ENOENT(读) / EACCES(写) + 审计 JSONL
                         └── DESTROY / SIGTERM → umount2(MNT_DETACH) ──┘
```

## 构建

```bash
native/fuse-guard/build-host-glibc.sh      # 本机容器（aarch64 glibc）+ 纯策略自检
native/fuse-guard/build-android-arm64.sh   # NDK sysroot → build/android-arm64/fuse-guard（bionic PIE）
scripts/deep-fuse.sh build [--android]     # 上面两个的封装
```

产物：`build/fuse-guard`（host glibc）、`build/android-arm64/fuse-guard`（bionic/arm64 PIE，
约 33 KB，随 runtime 发布）。Android 交叉编译复用 ptrace-supervisor 同一套 NDK 工具链
（`clang --target=aarch64-linux-android28 --sysroot=/tmp/android-sysroot -fuse-ld=lld` +
crtbegin/crtend + compiler-rt builtins + `-nostdlib`）。

## 用法

```bash
scripts/deep-fuse.sh selftest      # 纯策略自检（不 mount）：读放行/写拒绝/越界拒绝/control 可写
scripts/deep-fuse.sh probe         # mount(2) 可行性探测（mount 成功即 unmount）
scripts/deep-fuse.sh info          # /dev/fuse / CapEff / uid / 产物
scripts/deep-fuse.sh evidence      # 完整验收矩阵 → native/fuse-guard/test-output/
scripts/deep-fuse.sh run -- cat README.md    # 挂载视图 → 跑 CMD → unmount

# 直接调用
build/fuse-guard --mount /path/fuse-view --backing /path/workspace --foreground --audit /tmp/f.jsonl
build/fuse-guard --probe-mount --mount M --backing S
build/fuse-guard --selftest --print-config --version
```

CLI/env：`--mount/--backing/--audit/--read/--write/--mode(enforce|audit)/--foreground/
--probe-mount/--selftest/--print-config/--quiet/--version/--help`；
`DSHAGO_FUSE_READ_ALLOW/WRITE_ALLOW`（`:`/`;` 分隔前缀，`=` 精确匹配）、
`DSHAGO_FUSE_MOUNT/BACKING/AUDIT/MODE/QUIET/CONTROL_DIR`。

## 策略语义（一句话：视图内放行，越界拒）

- 白名单是**前缀**：`/tmp` 命中 `/tmp/x`；`=/etc/hostname` 是精确匹配。
- **视图根（backing）永远在 READ/WRITE 白名单里**（视图内读写放行）；`/` 会被丢弃（等于不管）。
- 读：命中 READ_ALLOW 或 builtin 设备 → 放行；否则 `ENOENT`（不暴露）。
- 写：命中 WRITE_ALLOW 或 builtin 设备 → 放行；否则 `EACCES`。
- 写意图判定（与 ptrace-supervisor 一致）：`O_WRONLY/O_RDWR/O_CREAT/O_TRUNC/O_APPEND` 任一位即写。
- 越界 = realpath 解析后（软链逃逸、`..`）不在任何前缀内 → 拒绝。
- builtin 安全网：`/dev/null`、`/dev/zero` 读写永放行；`/dev/urandom`、`/dev/random`、`/proc/self/`
  读永放行（进程 fd 自举不被打死，见 ptrace 的 `/dev/null` 同类坑）。

## 默认前缀（start.js `buildFusePolicy`，agent 自己必须全开放）

```
READ_ALLOW  = backing + runtime 根 + control/ + .dsh + workspace + /tmp + /data/local/tmp
              + /proc + /dev + /system + /apex
WRITE_ALLOW = backing + runtime 根 + control/ + .dsh + workspace + /tmp + /data/local/tmp
              + /proc + /dev
```

`control/policy.json`、`control/profile.json`、`control/session-tiers.json` 都落在 `control/`
前缀内，热更新写不会被 FUSE 挡。

## 最小 opcode 集

INIT / LOOKUP / GETATTR / OPEN / READ / WRITE / CREATE / MKDIR / UNLINK / RENAME / READDIR /
RELEASE / FLUSH / FSYNC / DESTROY，外加让 node/bash `ls`/软链/truncate 可用的 OPENDIR /
RELEASEDIR / ACCESS / STATFS / READLINK / SETATTR / RMDIR；FORGET/INTERRUPT/BATCH_FORGET 无回复。

## 已知不做 / 局限（如实）

- **单线程、单文件**：node 表 / fh 表是线性查找（O(n)），大目录 `readdir` 会退化；短生命周期视图足够。
- READDIR 用 `seekdir/telldir` 续读，跨进程/跨 fd 的 offset 语义简化处理（小目录无碍）。
- rename/unlink 只做 node 表最小失效，不做 inode 世代/缓存失效（libfuse passthrough 才做全）。
- 写意图在 OPEN/CREATE 拦，已打开的 fd 上的 `write(2)` 若绕过 FUSE（比如 fd 来自别处）不在本层管
  （与 ptrace-supervisor 同一口径，见其 README「已知不做」）。
- 挂载点若在 backing 内会形成递归视图；start.js 默认挂 `<runtime>/fuse-view`，backing 用 workspace/
  runtime 根时需保证挂载点不落在 backing 内（`--mount` 与 `--backing` 由调用方保证）。
