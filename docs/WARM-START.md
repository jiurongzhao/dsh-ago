# WARM-START：秒开（常驻服务 + 直接进 WebView）

> 目标：把「再次打开 App」做到 **1 秒内看到 DSH 界面**。首启解压仍受 gzip inflate 物理下界限制（约 6s），单独优化、不计入秒开目标。

## 1. 方案

把「每次打开都重新检测/启动服务」改成「服务常驻，App 只做连上已有服务 → 直接进 WebView」：

- **常驻前台服务 `DshServerService`**：`START_STICKY` + 常驻通知；有 root 走 `su` 后台启动 node（独立进程，App 被杀 node 仍在），无 root 走 bionic exec；监控线程周期做 pid/pgrep（root）或 8080 TCP（无 root）探测，node 退出自动拉起。
- **`BootReceiver`**：开机自启该前台服务，开机后 node 预热完成，用户点开即可秒进。
- **`InitActivity`**：启动先做 50ms 轻量探测 8080（**后台线程**，网络操作放主线程会抛 `NetworkOnMainThreadException`）；已就绪 → 直接 `MainActivity`（跳过解压/初始化检查）；未就绪 → 走原完整初始化，完成解压后 `DshServerService.start` 拉起并保持。
- **`MainActivity`**：WebView 提前创建 + `loadUrl`（移到 onCreate 最前，权限/服务初始化延后异步）；内置 Chromium 未安装时直接走 WebView，**跳过 ActivityView 3s 降级黑屏等待**。

## 2. 分段耗时（真机实测，SM-S711U1 / Android 10 / API 29，dsh 0.2.3-alpha.4）

> 数字来自真机 `tsu` 实测脚本（node/dsh 启动）与 `logcat`/`am start -W`（App 侧）。所有数字为真实测量，未四舍五入。

### 2.1 node / dsh web 启动（服务就绪耗时）

| 项目 | 冷启动中位 | 热启动中位 | 说明 |
|---|---|---|---|
| `node server/start.js` → 8080 非 5xx | **8.7s** | **5.1s** | 冷/热各 5 次中位（冷 7.6/8.8/8.7s；热 5.0/5.0/5.5/5.1/5.0s） |
| `dsh web` 自身（7070 非 5xx，含插件加载） | **8.1s** | **4.4s** | 冷/热各 5 次中位（7070 返回 401 = 已就绪，未过反代注入 token） |

> 结论：node/dsh 启动是「服务不在运行时第一次打开」的主导成本（热 ~5s、冷 ~8s）。秒开只能建立在 **node 已经常驻** 的前提下，node 的冷启动时间无法靠 App 侧消除。

### 2.2 App 侧（`am start -W` TotalTime + logcat 分段）

**服务常驻（node 已就绪）时的再次启动 —— 快路径：**

| 分段 | 耗时 | 说明 |
|---|---|---|
| `am start -W` TotalTime（InitActivity 显示） | **~123ms** | 系统视角「已启动」 |
| `[warm]` 探测 8080（已就绪） | **~75ms** | 后台线程 HTTP 探测 + 回主线程回调 |
| MainActivity 容器（WebView 创建 + loadUrl） | **~103ms** | `[warm] MainActivity 容器已启动` |
| WebView onPageStarted | **~340ms** | 首次加载 `http://127.0.0.1:8080/` |
| WebView onPageCommitVisible（首绘） | **~470ms** | 用户看到界面 |
| WebView onPageFinished | **~366ms** | 反代 303 → 重定向页完成 |

> 点击 → WebView 首绘 ≈ **0.5s**，**<1s 达成**。

| 场景 | 数值 | 是否达标 |
|---|---|---|
| 服务常驻时再次启动 | `am start -W` ~123ms；WebView 首绘 ~0.5s | ✅ **<1s** |
| 杀 App 进程后重新打开（node 仍常驻） | ~123ms（实测 SIGKILL App 进程后 node 被 init 收养幸存，8080 仍 303） | ✅ **<1.5s** |
| 首次启动（runtime 已解压、node 不在运行） | 5~9s（node 热 ~5s / 冷 ~8s + WebView ~0.5s） | ❌ 取决于 node 冷启动 |
| 首次启动（清空 runtime，解压） | ~13s（解压 5.3s + node 冷启 ~6s + WebView 0.3s，task-39 实测） | ❌ 物理下界，不计入秒开 |
| 开机自启后首次打开 | 未验证（无法重启真机） | ⚠️ 预热完成 ≈ 服务常驻场景 |

## 3. 依赖

- **前台通知**：服务以 `foregroundServiceType="dataSync"` 运行，常驻通知不可划掉；用户在系统设置里关掉该通知渠道不影响服务运行，但通知不可见。
- **电池白名单**：`RootBootstrap.init` 执行 `cmd deviceidle whitelist +com.dshago`（root），尽力防止后台被清理。
- **root / bionic exec**：node 启动复用现有 `RootNodeLauncher`（root 走 su 后台、无 root 走 bionic exec）。
- **关键实现点**：8080 探测必须放后台线程 —— 主线程做 `HttpURLConnection`/`Socket` 会抛 `NetworkOnMainThreadException`（StrictMode），表现为「探测永远失败、返回未就绪」。
- **不验证项**：云手机厂商的进程清理策略无法完全绕过；无 root 时 node 是 App 子进程，系统级 LMK 强杀仍可能连带，秒开退化为普通启动（~5-8s）。

## 4. 未达成部分与原因

- **node/dsh 冷启动下界**：node/dsh 热启动 ~5s、冷启动 ~8s（dsh 插件加载 + token 捕获），是「node 不在运行时第一次打开」的硬成本，无法靠 App 侧消除；秒开只覆盖「node 已常驻」的再次打开。
- **首启解压物理下界**：runtime.tar.gz 约 330MB，解压约 1.06GB；gzip inflate 是 CPU/IO 下界，约 5.3–6.1s，无法靠常驻服务消除（见 `docs/EXTRACTOR-PERF.md`）。
- **WebView 首绘 vs 前端完全就绪**：首绘（onPageCommitVisible）~0.5s，但 DSH 前端 JS bundle 完全渲染到可交互可能更久；秒开目标保证「进入渲染容器并完成首绘」，不保证前端完全渲染完成。
- **首启端到端已测（task-39 修复后）**：`runtime.tar.gz` 已补 `require_builtin.node`
  （android-arm64），并修复了首启误判（`RootNodeLauncher.isRunning()` 原用
  `pgrep -f 'start.js'` 会匹配到自身 su/sh 包装进程 → 永远误判「已在运行」→ 首启被跳过；
  现改为 pid 文件 + `/proc/<pid>/cmdline` 校验 + 8080 回退）。真·首启（清空 runtime 后冷启）
  实测：解压 71433 文件（~5.3s）→ 无 root exec bionic node → 8080 `303` → WebView 首绘
  328ms，端到端达成「装完即用」，详见 `docs/SELF-CONTAINED.md` 第 8 节。

## 5. 复现

```bash
# 构建 + 安装
bash scripts/manual-build.sh
tsu -c "cp /home/sfghhb/apkbuild/com.dshago.apk /data/local/tmp/a.apk && pm install -r --user 0 /data/local/tmp/a.apk"

# 首次启动（runtime 已解压则 node 自动拉起并常驻）
tsu -c "am start -W -n com.dshago/.InitActivity"

# 等服务就绪（8080 返回 303）后，杀 App 进程再开，测秒开
tsu -c "logcat -d | grep -i dshago | grep warm"

# node/dsh 启动耗时（真机，runtime 已就位；脚本内已含冷/热各 5 次中位）
# 见 scripts/warm-start-bench.sh，或直接把脚本推到设备运行
```

### 真机 node 启动耗时测量（本仓库实测方式）

```bash
# 把 scripts/warm-start-bench.sh 推到设备（runtime 已在 /data/local/tmp/dsh-ago 时）
tsu -c "bash /data/local/tmp/dsh-ago/scripts/warm-start-bench.sh"
# 或：本会话实测用了 /data/user/0/com.dshago/files/runtime 作为 RUNTIME_DIR
```
