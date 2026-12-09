# 内核更新（KERNEL-UPDATE）

> 组件：`kernel/manifest.json` + `scripts/update-kernel.sh`
> 目标：按清单检查并升级内置 Chromium 内核（Cromite），不重装我们的 APK

## 清单驱动

```json
{
  "schema": 1,
  "channel": "stable",
  "version": "153.0.8010.37",
  "package": "org.cromite.cromite",
  "url": "https://gh-proxy.com/https://github.com/.../arm64_ChromePublic.apk",
  "size": 323809949,
  "sha256": "..."
}
```

- 清单放仓库里维护，同时可托管到 Gitee raw 供设备拉取
- `sha256` 若填写则**必须**校验通过，否则中止（防止投毒：本套以 root 运行）
- 上游不可达时**保持现状**，绝不让 App 起不来

## 命令

| 命令 | 行为 |
|---|---|
| `update-kernel.sh --check` | 读已装版本（`tsu -c "dumpsys webviewupdate"`）+ 清单版本，输出「已装 / 清单 / 是否需更新」 |
| `update-kernel.sh --apply` | 下载（支持 `-C -` 断点续传）→ 校验 size/sha256 → `tsu -c "pm install -r --user 0"` → 复查版本 |
| `update-kernel.sh --rollback` | 保留上一版 APK 并重装回去 |

`--check` 实测输出（2026-12-09）：

```text
已装：125.0.6422.165（来源：system-webview:com.android.webview）
清单：153.0.8010.37（channel=stable，包名=org.cromite.cromite）
是否需更新：是（125.0.6422.165 < 153.0.8010.37）
```

## 能力边界

| 设备 | 能更新内核吗 |
|---|---|
| 有 root | ✅ 自动（`pm install` 静默安装） |
| 无 root（容器模式） | ❌ 需要手动安装 |

## 为什么不做「无 root 安装尝试链」（决策记录）

曾计划五级 fallback（tsu → su → cmd → `am start INSTALL_PACKAGE` → 无障碍自动点确认），
实测后放弃，依据：

1. **本机 `android.intent.action.INSTALL_PACKAGE` 没有解析目标**（无系统安装器注册该 action）。
2. 退而用 `VIEW + application/vnd.android.package-archive` 时，该 intent **被第三方应用接走**
   （实测解析到 `com.wuying.devinfo.SplitApkInstallActivity`）——既不可靠，也有被恶意应用劫持的风险。
3. 第④/⑤级在**有 root 的机器上无法端到端验证**，在无 root 机器上也只能「看起来实现了」。

结论：保持单一逻辑——有 root 用 `pm install`，无 root 明确报错提示手动安装。
不做无法验证的 fallback，避免「声称支持但实际不通」。

## 体积与代价

- Cromite arm64 APK 约 **305–324MB**，每次更新要下载 + 安装期双倍磁盘
- 签名一致性：Cromite → Cromite 可覆盖升级；换内核品牌必须先卸载旧包

---

## 实测记录（2026-12-09，真机首次跑通 `--apply`）

> 环境：云手机 SM-S711U1 / Android 10（API 29）/ arm64；真 root 用 `tsu`。
> 在此之前 `--apply` **从未真跑过**（只跑过 `--check`）；本次把「下载 → 校验 → 静默安装 → 复查」全部跑完。

### 1. 镜像实测（同一出口网络，各拉 4–8 MB 取样）

| 地址 | 结果 | 速度 |
|---|---|---|
| `github.com/...` 直连 | 25s 内无响应 | 不可用 |
| `gh-proxy.com/...` | 200，能下 | **≈90 KB/s**（308 MB 约 1 小时） |
| **`ghfast.top/...`** | 206，能下 | **≈0.85–1.4 MB/s**（实测峰值 1.7 MB/s） |
| `gh-proxy.net/...` | 200 但只有 195 B（错误页） | 不可用 |
| `hub.gitmirror.com` / `ghproxy.cc` / `gh.llkk.cc` | 连接失败/超时 | 不可用 |

据此把 `kernel/manifest.json` 的 `url` 改为 `ghfast.top`，`mirrors` 保留 `gh-proxy.com` 与 GitHub 直连（换网络环境时按序重试）。

### 2. 下载 + 校验（真实数字）

```bash
KERNEL_STAGE_DIR=/data/local/tmp/dsh-ago/kernel-cache \
  bash scripts/update-kernel.sh --apply \
  --url 'https://ghfast.top/https://github.com/uazo/cromite/releases/download/v153.0.8010.37-.../arm64_ChromePublic.apk'
```

- 先用 `gh-proxy.com` 下到 **16,707,584 B** 后换镜像，`ghfast.top` 断点续传 **307,102,365 B / 218.5 s**（平均 **1.37 MB/s**）
- 最终文件 **323,809,949 B**（清单 size 一致）
- sha256 **`9db12af1af021f42b4371e76d0e9fe476a7085bbbbc76bc410a538d028bf6071`** = 清单值
- 日志：`logs/update-kernel-20261209-145745.log`

### 3. 静默安装（真机）

```text
[tsu] pm install -r --user 0 /data/local/tmp/dsh-ago/kernel-cache/org.cromite.cromite-153.0.8010.37.apk
  [pm] Success
安装后复查：已装 153.0.8010.37（来源 package:org.cromite.cromite）
```

`dumpsys package org.cromite.cromite`：

```text
versionCode=801003702 minSdk=29 targetSdk=36
versionName=153.0.8010.37
```

安装后脚本把 APK 移为 `kernel-cache/current.apk` 并写 `current.json`（`savedAt=2026-12-09 15:01:27`）。
首次更新没有上一版 → 没有 `previous.apk`，这次失败无法自动回滚（脚本已在安装前警告）。

### 4. 复查命令的真实输出

```text
$ bash scripts/update-kernel.sh --check
已装：153.0.8010.37（来源：package:org.cromite.cromite）
清单：153.0.8010.37（channel=stable，包名=org.cromite.cromite）
是否需更新：否（153.0.8010.37 >= 153.0.8010.37）

$ bash scripts/update-kernel.sh --rollback
错误：没有可回滚的上一版 APK：.../previous.apk（脚本只能回滚它自己下载过的版本）
# 注意脚本 exit 1；若管道 `| tail` 取 $? 会得到 tail 的 0
```

### 5. App 侧已经用上这个内核（当天晚些时候修完并实测）

第 5 节最初记录的三道墙，当天全部修掉并真机验证：

| # | 问题 | 修法 | 验证 |
|---|---|---|---|
| 1 | `ChromiumProvisioner.PKG` 写死 `org.chromium.chrome.browser`，与清单装的 `org.cromite.cromite` 不符 → `isAvailable()` 恒 false | 改成按已装包动态解析（`ChromiumProvisioner.installedPackage`，prefs `kernel.browser.package` 可覆盖） | App 走 `ActivityView`：`dumpsys display` 出现 `Display 16`（虚拟显示），截图显示嵌入式 Cromite 加载 8080 的 DSH 界面 |
| 2 | Cromite 首次启动停在 FRE（Welcome 页），本机无法点击 | 预置 `shared_prefs/<pkg>_preferences.xml` 与 `shared_prefs/ChromePrefs.xml` 的 `first_run_flow=true`（`ChromiumProvisioner.prepareSync` + `update-kernel.sh` 安装后都做）；实测「app_chrome + shared_prefs 全清」的空状态下先写两份 XML 再启动 → 直接进 `chrome.Main` | logcat：`[kernel] 已预置首次运行状态：org.cromite.cromite（160ms）` |
| 3 | Cromite 默认不存 cookie → 反代 303 死循环 | 反代自己完成握手、**服务端持有 dsh 会话 cookie**（浏览器无需 cookie，WS upgrade 同样） | `curl` 无 cookie：**200 / 0 重定向**；伪造 `Cookie: dsh-auth-bogus=v1` 仍 200；WS `/api/remote.mux` → **101 Switching Protocols**；Cromite 截图显示 DSH UI |

最终形态（fresh install 实测，2026-12-09 23:40）：

```text
安装 261,710,741 B 的 zstd APK → pm clear → 清空 Cromite 数据 → 点图标
[init] 解压 assets/runtime.tar.zst（zstd）→ filesDir/runtime
[init] 解压完成 4820ms（zstd，71433 条目）
[init] 已 exec node（/data/user/0/com.dshago/files/runtime）
[init] 服务就绪：http://127.0.0.1:8080/
[kernel] 已预置首次运行状态：org.cromite.cromite（160ms）
[warm] MainActivity 容器已启动（164ms）
dumpsys display → Display 16（ActivityView 虚拟显示）
截图 → 嵌入式 Cromite 显示 DSH「预览版说明」界面（非 Welcome、非登录页）
```

注意：ActivityView 嵌入的是 Cromite 的完整 UI（有地址栏），不是无边框页面；当前没有隐藏浏览器 UI 的开关。

### 6. 仍未做/环境限制

- 浏览器 UI 的**交互**没法自动验证：本机不接受合成输入（`input tap/swipe/keyevent` 退出码 0 但界面不变，
  见 `docs/KNOWN-LIMITS.md` 12.1），只能做到截图证明渲染正确；真人通过云手机客户端仍可正常操作。
- 内核回滚（`--rollback`）没跑过：第一次 `--apply` 前没有 `previous.apk`，脚本会正确拒绝
  （已实测：`错误：没有可回滚的上一版 APK`，exit 1）。真正回滚需要先有第二次 `--apply`。
- Cromite 的「Cromite is loading… stability and security may be affected」提示仍会出现（root/嵌入场景），
  不影响加载。

---

## 7. App 内内核更新（用户点击，2026-12-09 实测）

以前内核只能在命令行跑 `scripts/update-kernel.sh --apply`（root）。现在 App 里也有入口，
**只在用户点击时执行**，没有任何后台/定时自动更新：

- 入口 1：长按桌面图标 →「检查内核更新」→ `KernelActivity`
- 入口 2：`UpdateActivity`（运行环境更新页）底部 →「内核（浏览器）更新…」

行为：

1. 「检查内核更新」：只拉清单（5s 超时）+ 读 PackageManager，不下载；
2. 「安装内核更新」：磁盘预检 → 下载 APK（cacheDir，支持 Range 续传）→ **sha256 必须匹配**
   → root `pm install -r --user 0` → 校验已装 versionName == 清单 version
   → 记录内核包名 + 预置「跳过首次运行」prefs（否则 ActivityView 会停在 Welcome 页）；
3. 失败一律展示真实错误（不把失败说成成功）；无 root 时明确提示需要 root。

真机实测（同一天）：

| 项 | 结果 |
|---|---|
| check（本地清单，已装=清单版本） | `installed=153.0.8010.37 remote=153.0.8010.37 available=false`，6ms |
| **force 重装同版本**（完整链路） | `apply ok=true version=153.0.8010.37 installed=153.0.8010.37 cost=5711ms`；下载 308.8MB（本机回环）、sha256 0.26s、`pm install` 2.9s、版本校验 + FRE 预置通过 |
| 失败路径（sha256 全 0） | `apply ok=false error=sha256 不一致：实际 9db12af… / 清单 000…（已删除损坏分片）`，3277ms；`dumpsys` 版本仍是 153.0.8010.37（未安装） |
| UI | 截图见 `/home/sfghhb/kernel-ui.png`（已装/远端版本、清单 URL、检查/安装/强制重装、进度与说明） |

自动化（本机无法注入触摸，用显式 intent；等于「用户点击」的测试替身）：

```bash
am start -n com.dshago/.KernelActivity --es action kernel_check \
  --es manifest_url http://127.0.0.1:18080/manifest.json
am start -n com.dshago/.KernelActivity --es action kernel_apply \
  --es manifest_url http://127.0.0.1:18080/manifest.json --ez force true
# logcat: [kernel] check ... / [kernel] progress ... / [kernel] apply ok=...
```

限制：
- 清单 URL 默认是 `REPLACE_ME` 占位（`kernel/manifest.json` 的 `manifestUrl` 同理），
  正式使用要先改成自己的 raw 地址（页面里可编辑并持久化到 `dshago/kernel.manifest.url`）；
- 安装需要 root；无 root 只能走 `scripts/update-kernel.sh` 或手动装 APK；
- 安装的是「独立浏览器 APK」，安装后需要重新打开 App 才会用新内核（ActivityView 在启动时解析包名）；
- 这与官方桌面更新 UI 无关：那个是 desktop profile 专用、更新桌面应用安装包，在 `dsh web` 里不渲染。
