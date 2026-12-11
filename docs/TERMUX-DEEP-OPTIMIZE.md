# DSH AGO：Termux 深度优化版（正式方向）

> 状态：路线图（2026-12-11）。目标：把 Termux 生态（prefix + proot + rootfs）内嵌进 App，
> 并做深度优化；DSH 与 Linux 共用入口。无 root、仅 Android。

## 1. 定位

- **不是**"App 里带一个 Linux"，而是**一个深度优化的 Termux 发行版**：
  - Termux prefix（bionic 工具链）内嵌，免 bootstrap；
  - proot + rootfs 提供完整 Linux（apt/gcc/python/node）；
  - DSH 的 bash/终端/工具链直接使用该环境；
  - 默认前台服务保活，无需用户手动 wakelock。

## 2. 借鉴（思路，不抄代码）

| 项目 | 借鉴点 |
|---|---|
| Termux / proot-distro | prefix + proot + rootfs 的标准布局与 RUNPATH 机制 |
| ZeroTermux | 内置容器管理、X11、文件管理、一键环境、中文 UI |
| Tmoe | 国内镜像源、一键换源/装包、美化与配置 |
| Termux-X11 | 后续 GUI Linux 显示方案 |
| AidLux | 一体化体验、Android/Linux 文件互通 |
| Andronix / UserLAnd | rootfs 分发/安装器流程 |

许可证：Termux 及多数包为 GPL/BSD/Apache；分发需附 LICENSE/NOTICE 与源码获取方式。

## 3. 架构

```
APK assets
├─ termux-prefix.tar.zst   ← usr/{bin,lib,...}（bash、git、python、proot、libtalloc…）
├─ linux-rootfs.tar.zst    ← Alpine（默认）/ Debian（可选）
└─ runtime.tar.zst         ← DSH（bionic node）
App（targetSdk 28）
├─ 首启解压 prefix → files/termux/usr（带 RUNPATH，库同 prefix）
├─ rootfs → files/linux/rootfs
└─ 启动：PATH=prefix/bin，proot -0 -r rootfs -b /dev -b /proc -b /sdcard
```

## 4. 深度优化项

1. 免 bootstrap：prefix 随 APK，离线可用；
2. 预装常用包（git/python/node/clang），减少首次安装；
3. 国内镜像源预配置（清华/中科大）；
4. 前台服务 + wakelock 默认常驻；
5. 启动优化：prefix 解压一次、shim、PATH 预热；
6. 存储：内部存储 prefix/rootfs；/sdcard 绑定共享；
7. 统一入口：DSH bash/terminal → Linux 环境（解决官方 terminal 的 Android 限制）；
8. 包缓存与去重；按需 rootfs（内置/下载二选一）；
9. 中文界面与文档；
10. 后续：Termux-X11 图形桌面。

## 5. 阶段

### Phase 1：PoC（App uid 下 proot 可运行）
- 把 proot + libtalloc + libandroid-shmem + Alpine rootfs 部署到 **App 私有目录**；
- 以 **App uid** 执行（不是 adb shell）；
- 验收：`uname -a`、`apk add nodejs`、`node -v` 成功。

### Phase 2：基准
- proot vs bionic：启动、HTTP、IO、编译；
- 产出报告，确定 rootfs 选型（Alpine vs Debian）。

### Phase 3：集成
- prefix/rootfs 进 APK assets；
- 首启解压 + 前台服务；
- 设置页"Linux 环境"管理（状态/重装/换源）。

### Phase 4：体验优化
- 预装包、镜像源、中文、文件互通、X11。

## 6. 指标

| 项 | 目标 |
|---|---|
| APK 增量 | ≤ 120MB（prefix+Alpine） |
| prefix 解压 | ≤ 5s |
| proot 启动 sh | ≤ 300ms |
| proot 内 node 启动 | ≤ 2× bionic |
| 包安装（git） | ≤ 30s（国内源） |
| 后台存活 | 锁屏 30 分钟仍可用 |

## 7. 风险

- Android 11 SELinux/ptrace 限制（需真机实测）；
- App uid 执行/切换工具链的限制（云手机无 passwd 条目，需 App 内触发）；
- 双 libc 环境隔离；
- 体积与许可证合规。

## 8. PoC 进展（2026-12-11）

- [x] Alpine rootfs 下载（3.8MB 压缩）；
- [x] Termux proot + libtalloc + libandroid-shmem 获取；
- [x] 部署到 App 私有目录（chown 10104）；
- [ ] **App uid 执行**：云手机 adb root 下 `su 10104`/`setpriv` 均受限（无 passwd 条目 / CAP_SETGID 不足），
      需由 **App 进程内**启动（下一步：加临时调试入口或由 App 启动脚本触发）。

> 结论：linker 问题已定位为"执行环境/uid"，不是 proot 本身；下一步必须在 App 进程内验证。

## 9. PoC 更新（2026-12-11 晚）

### 已突破
- 通过 App 内临时调试接口（`/linux-probe`，App uid 执行），Termux proot **成功启动**：
  - 不再有 `libtalloc.so.2 not found`（linker 问题确认是"adb shell 环境"导致）；
  - proot 以 App uid 运行、读取 App 私有目录正常。

### 当前阻塞
```
proot error: execve("/bin/busybox"): No such file or directory
  * the program is an ELF but its interpreter (eg. ld-linux.so) was not found
```
- rootfs 内 `/bin/busybox`、`/lib/ld-musl-aarch64.so.1` 均存在、权限 777；
- 已尝试 `chcon u:object_r:app_data_file:s0`、`TMPDIR/PROOT_TMP_DIR`、`-w /`、改用 `/bin/busybox sh`，仍 ENOENT。

### 下一步假设
1. proot 对 **guest musl loader 的翻译**在 App uid/SELinux 下被拦（需 `strace`/logcat 确认）；
2. rootfs 位于 `/data/data` 符号链接路径，proot 真实路径解析异常（试 `/data/user/0` 绝对路径/搬移）；
3. 改用 **静态 busybox/静态 rootfs** 验证是否 loader 问题；
4. 或采用 Termux 的 **`--link2symlink`/`-0`** 参数组合与 `proot-distro` 的完整启动参数。

> 结论：proot 本身体验已跑通到 exec 阶段，剩余是 rootfs/loader 翻译问题；继续按 2→3→1 顺序排查。

## 10. P1 通过（2026-12-11，重大进展）

### 根因与修复
1. **Termux proot 需要独立 loader**：`$PREFIX/libexec/proot/loader`；不在 PATH 找，默认路径为 Termux 前缀。
   - 修复：把 `loader`/`loader32` 随包，启动时设 `PROOT_LOADER=<dir>/libexec/proot/loader`；
2. **rootfs 内 busybox 绝对符号链接**（`/bin/uname -> /bin/busybox`）在 proot 下解析异常；
   - 修复：打包时改为**相对链接**（`uname -> busybox`）；
3. guest `PATH` 默认空：启动脚本设 `PATH=/bin:/usr/bin`；
4. `TMPDIR/PROOT_TMP_DIR` 指向 App cache，避免 f2fs 探测权限告警。

### 实测
- 以 **App uid** 启动 Termux proot + Alpine 3.20.3 成功：
  ```
  Linux localhost 5.10.134-... aarch64 Linux
  3.20.3
  ```
- 端到端耗时（HTTP 探测：proot 启动 + busybox sh + uname + cat）：**~111ms**（5 次稳定）。

### 剩余
- `id` 等 `/usr/bin` 下的绝对符号链接也要相对化（打包脚本统一处理）；
- 下一步 P2 基准：proot 内 node 启动/HTTP/IO/编译 vs bionic；
- 然后 P3 集成：assets 放 proot+loader+libs+rootfs，App 首启解压、前台服务、设置页管理。

### 产品化要点
- App 自己解压文件 → SELinux 上下文自动为 app_data_file，无需 root/chcon；
- 启动环境：`LD_LIBRARY_PATH`、`PROOT_LOADER`、`TMPDIR`、`PATH`；
- 两个包管理：Termux prefix（bionic）与 Alpine（musl）分开。

## 11. P4：DSH bash 工具落入 proot Linux（2026-12-11）

### 实现
- `server/start.js` 的 `bash` shim（`runtime/bin/bash`）改为：
  - 解析自身路径（兼容 argv0 无目录）；
  - 检测 `files/linux/{proot,.ready}`；
  - 设置 `LD_LIBRARY_PATH`、`PROOT_LOADER`、`TMPDIR/PROOT_TMP_DIR`、`PATH=/bin:/usr/bin`；
  - `proot -r rootfs -w / -b /dev -b /proc -b /sys -b /sdcard -b /storage -b <files> /bin/busybox sh "$@"`；
  - 未就绪时回退 `/system/bin/sh`。

### 验证（云手机 App uid）
`/linux-probe` 直接执行 shim：
```
Linux localhost 5.10.134-... aarch64 Linux
3.20.3
PWD=/
```
→ **DSH 的 bash 工具现在进入 Alpine**，而非 Android sh。

### 已知限制
- guest 工作目录从 `/` 起；宿主 `files/`、`/sdcard`、`/storage` 已绑定；
- Alpine 内暂无 node/python（可按需 `apk add`）；
- 若 Linux 未就绪（首启解压中），自动回退 Android sh。

## 12. P4.1 工作目录映射（v0.3.6，2026-12-11）

- shim 读取当前 `pwd`，作为 `proot -w "$CW"`；
- 同时绑定 `files/`（`/data/user/0/com.dshago/files`）与 `/data/data/com.dshago/files` 两个别名，以及 `/sdcard`、`/storage`；
- 实测（App uid，cwd=files/linux）：
  ```
  Linux localhost 5.10.134-... aarch64 Linux
  3.20.3
  PWD=/data/data/com.dshago/files/linux
  ```
  → DSH bash 工具的工作目录在 guest 内正确保留。

## 13. Alpine 深度优化 + vendor 回滚（v0.3.7，2026-12-11）

- 回滚 DeepSeek adapter 兼容补丁（device 与 pack 流程），恢复官方行为；
- 新增 `scripts/alpine-install.py`：无需 root/chroot，从清华镜像解析依赖并解包安装到 rootfs；
- `pack-linux.sh` 优化：
  - 预装 **nodejs 20.15.1 / python3 / git**（含依赖）；
  - 预置国内 apk 源（清华 main+community）；
  - `/etc/profile.d/dshago.sh` PATH + `/workspace`；
  - 删除 docs/man/apk cache；
- payload：4.6MB → **37MB**；APK：191MB → **225MB**；
- 云手机实测（App uid，无 root）：
  ```
  Linux ... aarch64 Linux
  3.20.3
  v20.15.1
  PWD=/data/data/com.dshago/files/linux
  ```
