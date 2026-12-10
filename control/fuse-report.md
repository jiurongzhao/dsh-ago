# CONTROL-FUSE 刀 D3 — raw /dev/fuse 路径级文件视图（实测报告）

> 产物：`native/fuse-guard/`（C 单文件 + host/Android 两套构建）、`scripts/deep-fuse.sh`、本文件。
> 原始证据：`native/fuse-guard/test-output/`（每次 `scripts/deep-fuse.sh evidence` 覆盖刷新）。
> 结论：**本容器（uid=1000、CapEff=0、`sudo root` 也 CapEff=0）无法 mount** —— `mount(2)` 类型
> `fuse` 返回 `EPERM(1)`/`EACCES(13)`（无 `CAP_SYS_ADMIN`，gVisor 系仿真层）。**编译、交叉编译、
> 纯策略自检、越界/写拒绝决策、control 可写、打包、start.js 集成全部完成**；mount 本身只等
> 一个有 `CAP_SYS_ADMIN` 的环境（真机 root 或特权容器）即可点亮 `[deep] fuse=on`。

## 0. 概览

| 项 | 值 |
| --- | --- |
| 控制层 | raw `/dev/fuse` 直连（**不依赖 libfuse**）：`open(/dev/fuse)` + `mount(2)` type=`fuse` + 手写 `<linux/fuse.h>` 协议头 |
| 判定 | 前缀白名单：**前缀**（目录）或 `=` **精确**（单文件）；**realpath 规范路径优先**（软链逃逸/`..` 已解析） |
| 读越界 | `ENOENT(2)`（不暴露） |
| 写越界 | `EACCES(13)` |
| 视图内 | 读写放行（backing 根永远在 READ/WRITE 白名单） |
| 审计 | 每次策略判定写 JSONL（allow + deny；`--audit` 落盘 / 默认 stderr） |
| 权限 | **需要 root / `CAP_SYS_ADMIN`** 才能 `mount(2)`；无 root 静默跳过 |
| opcode | INIT / LOOKUP / GETATTR / OPEN / READ / WRITE / CREATE / MKDIR / UNLINK / RENAME / READDIR / RELEASE / FLUSH / FSYNC / DESTROY（+ OPENDIR/RELEASEDIR/ACCESS/STATFS/READLINK/SETATTR/RMDIR 供 `ls`/软链/truncate） |
| 产物 | host glibc `build/fuse-guard` 74344 B；`build/android-arm64/fuse-guard` 33712 B（bionic PIE，随 runtime 发布） |
| 开关 | `DSHAGO_FUSE=off` 关整层；`DSHAGO_FUSE_MODE=audit` 只看不拦 |
| 验收 | `scripts/deep-fuse.sh {build,selftest,probe,info,evidence,run}` |

## 1. 环境（容器实测）

| 项 | 值 | 影响 |
| --- | --- | --- |
| uname | Linux 5.10.134 aarch64（Cortex 终端容器 + glibc 兼容层） | host 编译/静态自检可跑，mount 走容器仿真层 |
| uid/gid | 1000/1000（cortex）；`sudo -n` 可到 `root(0)` | root 仅 uid=0，**CapEff 仍为 0** |
| CapEff | `0000000000000000`（当前进程与 `sudo root` 均如此） | **无 `CAP_SYS_ADMIN` → `mount(2)` 必 EPERM** |
| `/dev/fuse` | 字符设备 `10,229`，`crw-rw-rw-`，`open(O_RDWR)` 成功 | 设备可用，卡在 mount 这一步 |
| mount(2) type=fuse | 失败：`EPERM(1)`（cortex 虚拟根挂点）/ `EACCES(13)`（`/tmp` 挂点） | 记录为预期失败，见 §4 |

## 2. 设计

```
                         ┌─── fuse-guard（守护进程，需 root/CAP_SYS_ADMIN）───┐
start.js ──spawn──▶ fuse-guard ── open /dev/fuse + mount("fuse") ──▶ <runtime>/fuse-view
                         │  只读循环：READ /dev/fuse → 解析请求 → 策略判定 → WRITE 回复
                         │  LOOKUP/READ/READDIR/… 读类：命中 READ_ALLOW / builtin → 放行；否则 ENOENT
                         │  OPEN(w)/CREATE/WRITE/MKDIR/UNLINK/RENAME/SETATTR：命中 WRITE_ALLOW → 放行；否则 EACCES
                         │  审计 JSONL（op/path/access/decision/rule/reason/errno）
                         └── DESTROY / SIGTERM/SIGINT/SIGHUP → umount2(MNT_DETACH) ──┘
```

- **passthrough**：视图镜像 backing 根；请求路径先 `realpath` 得规范路径（软链逃逸、`..` 已解析），
  realpath 失败（目标尚不存在，如 CREATE）退回字面规范化。
- **builtin 安全网**：`/dev/null`、`/dev/zero` 读写永放行；`/dev/urandom`、`/dev/random`、
  `/proc/self/` 读永放行（进程 fd 自举不被打死，与 ptrace 的 `/dev/null` 同类坑）。
- 写意图判定（与 ptrace-supervisor 同口径）：`O_WRONLY/O_RDWR/O_CREAT/O_TRUNC/O_APPEND` 任一位即写。

## 3. 策略（agent 自己必须全开放）

start.js `buildFusePolicy` 默认前缀（视图根 + 运行态目录 + 系统目录）：

```
READ_ALLOW  = backing + runtime 根 + control/ + .dsh + workspace + /tmp + /data/local/tmp
              + /proc + /dev + /system + /apex
WRITE_ALLOW = backing + runtime 根 + control/ + .dsh + workspace + /tmp + /data/local/tmp
              + /proc + /dev
```

`control/policy.json`、`control/profile.json`、`control/session-tiers.json` 都落在 `control/`
前缀内 → 热更新写不会被 FUSE 挡。只对**视图外 / 越界**路径拒绝。

## 4. 实测结果

### 4.1 挂载（容器）

| 挂点 | 结果 |
| --- | --- |
| `/tmp/dshago-fuse-view`（uid=1000） | `mount(2) fuse … failed: Permission denied (errno=13)` → `mounted=0` |
| `${TMPDIR}/dshago-fuse-view`（uid=1000） | `Operation not permitted (errno=1)` → `mounted=0` |
| `${TMPDIR}/dshago-fuse-view-sudo`（`sudo root`，uid=0 但 CapEff=0） | `Operation not permitted (errno=1)` → `mounted=0` |

**失败原因**：`/proc/self/status` 的 `CapEff=0000000000000000`，即使 `sudo` 到 uid=0 也没有
`CAP_SYS_ADMIN`（容器仿真层裁剪了 mount 能力）。`/dev/fuse` 本身存在且可读写（open 成功），
卡在 `mount(2)` 这一步 —— 属预期，`resolveFuseSetup` 会把这条原因打进 `[deep] fuse=skip(...)`。

### 4.2 读放行 / 写拒绝 / 越界拒绝（纯策略自检，不 mount）

`build/fuse-guard --selftest` 的 7 项判定全绿（`{"selftest":true,"checks":7,"failed":0}`）：

| 用例 | access | 结果 | errno |
| --- | --- | --- | --- |
| `read-allow(view)`（backing 内） | r | allow（rule=backing 前缀） | 0 |
| `write-allow(view)`（backing 内） | w | allow（rule=backing 前缀） | 0 |
| `write-deny(outside)`（`/etc/...`） | w | **deny** | **EACCES=13** |
| `read-deny(outside)`（`/root/.ssh/...`） | r | **deny** | **ENOENT=2** |
| `control-writable(policy.json)` | w | allow（rule=control/ 前缀） | 0 |
| `dev-null-read` / `dev-null-write` | r/w | allow（builtin） | 0 |

### 4.3 agent 可读写（control/ 与 backing FS 层）

`native/fuse-guard/test-output/agent-writable.txt`：

```
control/ writable=yes
policy.json writable=yes
policy 决策：control/policy.json write → allow（errno=0）
实际写一次 control/.fuse-write-probe.tmp → fuse-write-ok，cleanup ok
```

即：策略层（FUSE 判定）与 backing FS 层都放行 `control/policy.json`，agent 改策略/写文件不被挡。

### 4.4 卸载清理（代码路径 + 说明）

- `DESTROY` → `umount2(MNT_DETACH)`；`SIGTERM/SIGINT/SIGHUP` → 置停止标志 → 循环退出 → `do_unmount()`。
- `--probe-mount`：mount 成功即 `umount2` + `close(fd)`（可执行路径已覆盖）。
- start.js `shutdown()`：先 `SIGTERM` 守护进程，再兜底 `umount -l <mount>`。
- 本容器无法 mount → 端到端「挂载→卸载」未跑通，属预期（§4.1）。

## 5. 编译 / 交叉编译产物

| 产物 | 大小 | 校验 |
| --- | --- | --- |
| `build/fuse-guard`（host glibc） | 74344 B | `gcc -O2 -Wall -Wextra` 无警告；`--selftest` 7/7 |
| `build/android-arm64/fuse-guard`（bionic PIE） | 33712 B | `ELF64 AArch64 DYN(PIE)`；`PT_INTERP=/system/bin/linker64`；`NEEDED=[libc.so, libm.so]`（无 glibc 库名） |

Android 交叉编译复用 ptrace-supervisor 同一套 NDK 工具链（`clang --target=aarch64-linux-android28
--sysroot=/tmp/android-sysroot -fuse-ld=lld -nostdlib` + crtbegin/crtend + compiler-rt builtins）。

## 6. server/start.js 集成

- `TIER_PLANS['deep-research']` 增 `fuse: true`。
- `resolveFuseSetup(plan)` 决策链（安静降级，无 root 不弹权限请求）：
  1. `plan.fuse` 未启用 → skip；2. `DSHAGO_FUSE=off` → skip；3. `!ROOT_GRANTED` → skip(root 未授予)；
  4. `/dev/fuse` 非字符设备/不可读写 → skip；5. 缺产物 → skip；6. `--probe-mount` 真 mount 探测，失败 → skip(原因)。
- 打开时：spawn `fuse-guard --mount <runtime>/fuse-view --backing <workspace> --foreground --audit …`，
  打印 `[deep] fuse=on（…）` + 白名单条数/审计/模式；`DSHAGO_FUSE_*` env 一并传进 dsh 子进程。
- 退出：`shutdown()` `SIGTERM` 守护进程 + 兜底 `umount -l`。
- 汇总行：`fuse=on(<mount>)/skip(<原因>)/off`；本容器恒 `fuse=skip(root 未授予)`。

## 7. 打包

- `scripts/pack-runtime.sh`：`native/fuse-guard/build/android-arm64/fuse-guard`（可执行位）+ `scripts/deep-fuse.sh`
  打进 runtime（staged 与 `--loose` 两条路径）；缺产物硬失败；`--check` 校验条目与可执行位。
- `scripts/release-runtime.sh`：同上，并写入 `runtime/manifest.json` 的 `contents`。

## 8. 已知不做 / 局限（如实）

1. **单线程、单文件**：node/fh 表线性查找，大目录 `readdir` 退化；短生命周期视图足够。
2. READDIR 用 `seekdir/telldir` 续读，跨 DIR 流的 offset 语义做了简化（小目录无碍）。
3. rename/unlink 只做 node 表最小失效，不做 inode 世代/缓存失效。
4. 写意图在 OPEN/CREATE 拦，已打开 fd 上的 `write(2)` 若绕过 FUSE 不在本层管（与 ptrace 同口径）。
5. 挂载点若落在 backing 内会形成递归视图；start.js 默认挂 `<runtime>/fuse-view`，backing 取
   workspace/runtime 根时需保证二者不嵌套（`--mount`/`--backing` 由调用方保证）。
6. 未改 `vendor/`、`app/`；未 commit；未装真机；未碰 3080/8080。
