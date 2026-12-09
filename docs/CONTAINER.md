# 容器终端模式（CONTAINER）

> 无 root 设备的运行方案。本文件是 task-15 三次收敛后的最终定案：
> **proot 方案**与**bionic-node/targetSdk-28 方案**均已放弃，采用**容器终端 + 已申请权限**。

## 0. 结论速览

| 设备 | 运行方式 | 入口 |
|---|---|---|
| **有 root** | `su`/`tsu` 直接 `exec node server/start.js`（现状，未变） | `scripts/container-run.sh`（自动选到 root 分支） |
| **无 root** | 在 **Cortex 类容器终端**（自带 glibc Linux 用户态）里直接 `exec node`；APK 侧配已申请权限 | `scripts/container-bootstrap.sh`（一键准备）+ `scripts/container-run.sh`（前台） |

两个被放弃的方案及原因：

- **proot**：需要自带 rootfs + 静态 proot 二进制；proot 是 **GPL-2.0**（作为独立程序聚合分发有合规负担）；且 ptrace 拦截每个 syscall，预计慢 15–40%。而容器终端**本身就有 glibc 用户态**，node 直接原生跑，无需 rootfs、无需伪 root、无 ptrace 开销。
- **bionic node + targetSdk 28**：需要 Termux 构建的 bionic node，其解释器/库路径硬编码在 Termux 前缀（`/data/data/com.termux/files/usr/...`），换到 App 的 dataDir 后 `linker64` 与 `.so` 依赖路径要逐一重定位，脆弱；且 targetSdk 28 会失去 Android 10+ 的 exec 限制之外的一系列新行为。放弃。

## 1. 为什么「容器终端」能跑

仓库/APK 携带的 node 是 **glibc** 构建（见 `docs/BUILD.md`、`docs/NODE-UPDATE.md`）。裸 Android 只有 bionic（`/system/bin/linker64`），无法 exec glibc node；而 Cortex 这类容器终端自带完整 glibc Linux 用户态（`/lib/ld-linux-aarch64.so.1`、glibc 2.43、bash、node 等），所以 glibc node 在容器里**原生运行**，无需任何伪装。

实测（本机 = Android 10 / aarch64 云手机的 Cortex 容器，2026-12-09）：

```text
$ ldd --version
ldd (Ubuntu GLIBC 2.43-2ubuntu2.7) 2.43          # 容器内是 glibc，不是 bionic

$ ls -la /lib/ld-linux-aarch64.so.1
.../ld-linux-aarch64.so.1 -> aarch64-linux-gnu/ld-linux-aarch64.so.1   # glibc 动态链接器

$ /opt/node26/bin/node --version
v26.14.0                                          # glibc node 在容器内可直接跑
```

## 2. 容器 ↔ Android 侧网络（决定 WebView 能否连上，已实测）

**结论：互通。** 容器与 Android 本机**共享网络命名空间**，`127.0.0.1` 是同一个 loopback；APK 的 WebView 加载 `http://127.0.0.1:8080` 能直接连到容器里的 node。

实测证据（三处独立验证）：

```text
# 证据 A：网络命名空间相同（容器进程 == init/pid1）
$ readlink /proc/self/ns/net
net:[4026537791]
$ tsu -c 'readlink /proc/1/ns/net'
net:[4026537791]            # 同一个 netns

# 证据 B：容器内起 http 服务，Android 侧工具能访问（HTTP 200）
$ python3 -m http.server 18099 --bind 127.0.0.1 &
$ curl -s -o /dev/null -w 'HTTP %{http_code}\n' http://127.0.0.1:18099/          # 容器内 curl
HTTP 200
$ tsu -c "curl -s -o /dev/null -w 'HTTP %{http_code}\n' http://127.0.0.1:18099/" # root（Android 侧）
HTTP 200
$ /system/bin/curl -s -o /dev/null -w 'HTTP %{http_code}\n' http://127.0.0.1:18099/  # Android 的 BoringSSL curl
HTTP 200
```

因此**无需**「绑 0.0.0.0 + 局域网 IP」或「unix socket 转发」这类绕行：loopback 直接共享。

> 安全提醒：正因为 loopback 共享，任何同机 App 都能访问 `127.0.0.1:8080`，而反代会对
> 未带 `dsh-auth-*` cookie 的请求自动补 dsh token → 它们能拿到 dsh 会话（含官方终端）。
> 这与 root 模式的风险一致，详见 `docs/KNOWN-LIMITS.md` 第 3 节。

## 3. 两条运行路径

### 3.1 有 root（现状，优先）

`scripts/container-run.sh` 三段式检测的第一步：`tsu`（或 `su -c id`）成功 → 走 root 直接模式，
等价于 `scripts/init-root.sh` 的预启动与 `app/RootNodeLauncher.kt` 的做法：

```text
tsu -c "cd /data/local/tmp/dsh-ago && DSH_HOME=... exec ./node server/start.js --port 7070 --proxy-port 8080"
```

### 3.2 无 root（容器终端）

```text
# 1) 把 runtime（node + server + vendor + node_modules）放进容器，例如解压到 ~/dsh-ago
scripts/container-bootstrap.sh /path/to/runtime.tar.gz      # 解压 + chmod + 后台启动 + 打印地址
# 或前台调试：
scripts/container-run.sh                                     # 检测到「容器内」，直接 exec node
```

`container-run.sh` 的三段式检测（优先级从高到低）：

1. **有 root**：`tsu`/`su -c id` 成功 → `exec node`（root 直接模式）。
2. **在容器内**：任一命中即判为容器 → `exec node`（容器内原生）：
   - `/data/data/org.cortex.terminal/files/cortex/usr/bin/bash` 存在（Cortex 特征路径）；
   - `LD_LIBRARY_PATH` 含 `cortex`；
   - glibc 可用（`/lib/ld-linux-aarch64.so.1` 等存在，或 `ldd --version` 含 `GLIBC`）。
3. **都不满足**：打印「需要 Cortex/Termux 等容器终端」并以**非零**退出。

本机 `scripts/container-run.sh --check` 实测（2026-12-09）：

```text
=== dsh-ago container-run 检测 ===
root 可用      : yes（tsu）
容器环境(glibc): yes（cortex-bash）
glibc 可用     : yes（loader:/lib/ld-linux-aarch64.so.1）
选中路径       : root            # root 优先于容器，符合预期
...
```

## 4. 能力边界：容器里能装内核吗？

取决于容器里 **`tsu` 是否可用**（即设备是否本就有 root）。实测：

```text
$ tsu -c 'pm list packages | head -1'
package:com.android.cts.priv.ctsshim
exit=0                            # 本机容器里 tsu 可用，能触达 Android 的 pm
```

| 场景 | 容器里 `tsu` | 装内核 APK（`pm install`） | 说明 |
|---|---|---|---|
| 本机（有 root 的云手机） | ✅ 可用 | ✅ 可行 | 本机 SELinux 已 Disabled，root 直跑即可，无需容器 |
| 无 root 设备 | ❌ 不可用 | ❌ **不行** | 容器内无 `tsu`→ 无法 `pm install`；唯一路径是**无障碍自动点安装**，**未验证** |

也就是说：**容器模式解决的是「node 怎么跑」，不解决「装内核 APK」**。无 root 设备上装内核 APK 仍只能依赖无障碍自动点击（`DshAccessibilityService` 当前为空实现，见 `docs/PERMISSIONS.md`，标注未验证）。

## 5. 与权限层的关系

即便 node 跑在容器里，**APK 侧的能力仍要它自己申请**，二者互不替代：

- 全文件访问、前台服务、悬浮窗、无障碍、电池优化白名单等，由 APK 的权限层负责（已实现，见 `docs/PERMISSIONS.md`）。
- 容器只提供「glibc 用户态 + 共享 loopback」，不提供 Android 侧的权限。
- 开机自启：无 root 时容器终端是否自启、是否自动拉起 node，取决于容器终端自身的设置，**本方案不保证**（root 模式才有 `service.d`/BootReceiver 自启）。

## 6. 体积与性能

- **体积**：无需额外 rootfs（proot 方案要 +100~200MB rootfs + node）。容器终端自带 glibc 用户态；本方案只复用已有的 `assets/runtime/`（node + vendor + node_modules，约 100+MB，与 root 模式相同）。
- **性能**：node 在容器内**原生运行**，无 proot 的 ptrace syscall 拦截，**接近原生**，预计无明显开销（proot 是 15–40% 慢）。

## 7. 脚本

| 脚本 | 作用 |
|---|---|
| `scripts/container-run.sh` | 三段式检测 + 直接 exec node；`--check` 只检测 |
| `scripts/container-bootstrap.sh` | 容器内一键（解压 runtime → chmod → 后台启动 → 打印访问地址）；`--check` 只检测 |

环境变量（两者通用）：`DSH_ROOT`、`NODE_BIN`、`DSH_HOME`、`DSH_VENDOR`、`PORT`、`PROXY_PORT`、`TERM_PORT`。
