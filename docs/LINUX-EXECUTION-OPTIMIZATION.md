# 完整 Linux 执行优化设计与基准方案

> 状态：设计稿（2026-12-11），先 PoC 后改代码。
> 目标：在无 root Android 上提供"完整 Linux"能力，尽可能接近原生性能；不承诺达到服务器容器（Cortex Terminal）水平。

## 1. 目标与非目标

### 目标
- 无 root 运行完整 Linux 用户态（apt/gcc/python/node 等）；
- DSH 自身主路径保持 Android bionic 原生性能（不因 Linux 模块变慢）；
- 给出可量化指标与基准方法，按数据决策。

### 非目标
- 不追求真 VM / 内核级隔离；
- 不要求 root；
- 不把 Cortex Terminal 的服务器级性能当作手机端目标。

## 2. 约束

- 设备：OPPO Reno4 5G（SDM765G，8GB，Android 11，ColorOS）；
- 无 root、无 CAP_SYS_ADMIN、无 mount namespace；
- SELinux 限制 ptrace/exec 部分路径（Termux proot 可用的子集）；
- APK 体积敏感（当前 186MB）；
- 后台受 ColorOS 省电策略限制。

## 3. 基线（已实测）

| 指标 | 数值 |
|---|---|
| 8080 `GET /` | 11ms，48KB |
| 主 JS bundle | 7.92MB（gzip 2.10MB），TTFB 3ms |
| node 空闲 CPU | 0% |
| node RSS | 79–88MB（100 并发后） |
| 40 并发 GET | 40×200 |
| 恶意 10MB body | 返回 100（未 413，官方行为已恢复） |

结论：**服务端不是瓶颈**；感知慢来自冷启动、前端 JS、进程被杀。

## 4. 方案矩阵

| 方案 | syscall 开销 | root | APK 增量 | 兼容性 | 结论 |
|---|---|---|---|---|---|
| Android bionic 原生 | 0 | 否 | 0 | Android 专用 | **DSH 主路径** |
| PRoot（Termux 同款） | 10–50% | 否 | ~15MB | 高（Termux 生态） | **Linux 默认** |
| proot + seccomp user notifier | 5–20% | 否（受内核限制） | +0 | 中 | PoC 验证 |
| fakechroot / LD_PRELOAD | 低（命中时） | 否 | 小 | 中低（glibc 局限） | 加速补充 |
| gVisor（runsc） | 中 | 否 | 大 | 移植难 | 不采用 |
| pKVM / AVF 真 VM | 接近 0 | 否 | 大 | Android 13+ | 本机不可用 |
| QEMU user | 高 | 否 | 中 | 高 | 不采用 |
| LXC/Waydroid | 0 | 是 | — | 需 root | 不采用 |

## 5. 推荐架构（混合双路径）

```
DSH server/agent ── Android bionic node（原生，默认）
Linux 工具/用户 shell ── PRoot + Alpine rootfs（默认）
                         ├─ seccomp-bpf 预过滤（减少 ptrace 陷入）
                         ├─ 路径翻译缓存（正/负缓存）
                         └─ LD_PRELOAD 路径 shim（可选加速）
```

- ELF interpreter 自动路由：`/system/bin/linker64` → 原生；`ld-musl`/`ld-linux` → proot；
- 两套 node 各管各的：DSH 用 bionic；Linux 内 node 用 musl/glibc；
- 前台服务统一保活。

## 6. 借鉴来源

- PRoot：ptrace 路径翻译与缓存（Termux 基础）；
- proot-rs：Rust 重写，降低启动/翻译开销；
- fakechroot：LD_PRELOAD 用户态路径改写；
- seccomp user notification：以用户态通知替代 ptrace（内核 5.0+）；
- gVisor / Sentry：用户态 syscall 拦截与多路复用设计；
- Landlock LSM：无 root 文件访问限制；
- Dune（OSDI'12）：进程级特权隔离思路；
- Alpine/musl：小体积、快启动；
- pKVM/AVF：未来真 VM 方向。

## 7. PoC 步骤

### P0 环境（已完成一半）
- [x] Alpine minirootfs arm64（3.8MB 压缩 / 9.1MB 解压）；
- [x] Termux `proot` arm64 二进制；
- [ ] 补齐依赖：`libtalloc.so.2`、`libandroid-shmem.so`（从 Termux 包解出，打包进 assets）。

### P1 基础可用性
1. 推送 rootfs + proot + libs 到设备；
2. `LD_LIBRARY_PATH=... proot -0 -r rootfs /bin/sh -c 'uname -a; apk add --no-cache nodejs'`；
3. 验收：能执行、能装包、能跑 node。

### P2 基准（proot vs bionic）
- 启动：冷启 10 次取中位数；
- syscall 微基准（open/stat/exec/fork）；
- HTTP：8080 吞吐（ab/curl 并发）；
- Node：`node -e` 启动、简单 HTTP 服务；
- 编译：`apk add build-base` 后编译小 C 程序；
- IO：dd/tar 解压。

### P3 加速验证
- proot + seccomp-bpf 白名单：只 trap 路径类 syscall；
- 路径缓存命中率统计；
- 可选 LD_PRELOAD shim（open/stat 高频路径）；
- 验收：相对纯 proot 提升 ≥30%，或达到原生 ≥70%。

### P4 集成
- APK assets：`linux/proot`、`libtalloc`、`libandroid-shmem`、`rootfs.tar.zst`；
- 前台服务解压/启动；
- 设置页"Linux 环境"开关（可选下载/内置二选一）。

## 8. 预期指标

| 项 | 目标 |
|---|---|
| Linux 模块 APK 增量 | Alpine ≤ 80MB（含 node） |
| proot 启动（sh） | ≤ 300ms |
| proot 内 node 启动 | ≤ 2× bionic |
| HTTP 吞吐（proot 内 node） | ≥ 70% bionic |
| 文件 IO | ≥ 60% 原生 |
| 编译（小 C） | ≥ 50% 原生 |
| 路径缓存命中率 | ≥ 90% |

> 达不到则退回"仅 DSH 用 bionic，Linux 只做轻量工具"。

## 9. 风险

- Android 11 SELinux 可能禁止 app 对子进程 ptrace（Termux 可用的子集需实测）；
- seccomp user notifier 需要内核支持与权限，可能不可用；
- 双 runtime 增加体积/维护成本；
- 热节流导致基准波动，需固定 CPU 频率/多次取值。

## 10. 交付物

1. 本设计文档；
2. PoC 脚本（`scripts/linux-poc/`）；
3. 基准报告（数据表 + 结论）；
4. 是否集成的 go/no-go 决策。


## 11. P0 执行结果（2026-12-11）

### 已完成
- 下载 Alpine 3.20.3 arm64 minirootfs（3.8MB 压缩 / 9.1MB 解压，Tsinghua 镜像，1.6s）；
- 下载 Termux `proot` 5.1.107 arm64（bionic，NDK r30）；
- 补齐 Termux 依赖：`libtalloc 2.5.0`、`libandroid-shmem 0.7`。

### 阻塞
- 在云手机 `adb shell` 环境直接执行 Termux proot：
  - `CANNOT LINK EXECUTABLE "./proot": library "libtalloc.so.2" not found`
  - 即使 `LD_LIBRARY_PATH` 指向同目录、chmod 755、lib SONAME 正确，bionic linker 仍不加载；
  - 判断为 **Android linker namespace / 执行路径限制**（Termux 二进制依赖 Termux app 的 linker 命名空间）；
- 因此 proot PoC 未能启动 Alpine。

### 下一步
1. **静态 proot**：用 musl/glibc 静态编译 proot（含 talloc 静态库），静态 ELF 不依赖 bionic linker，可绕过该限制；
2. 或使用 **Termux app 内环境**做性能基准（仅验证，不作为产品方案）；
3. 或改用 **proot-rs** 的静态构建（若提供 Android/arm64 静态产物）。

> 基准（P2）在 proot 可运行后再执行；当前无数据。
