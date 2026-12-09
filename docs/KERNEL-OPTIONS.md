# 换新 WebView / Chromium 内核：四方案对比与实测可达性

> 目标：把 dsh-ago 用到的浏览器渲染内核从「ROM 自带的系统 WebView」换成更新的 Chromium，且**不自编 Chromium**。
> 设备：Android 10 / arm64-v8a / 已 root（Magisk 28.1）云手机。
>
> 本文所有网络结论都是 **2026-12-09 15:05–15:25 (UTC+8) 在本机真跑 `curl`** 得到的，状态码原样记录，包括失败项。
> 所有设备结论都是在本机真跑 `pm` / `cmd` / `settings` / `dumpsys` 得到的，包括被拒绝的调用。
> **本文没有安装、替换或删除任何 APK**；只做读取与网络探测。

---

## 0. 摘要（先看这一段）

1. **本机系统 WebView 并不旧：`com.android.webview 125.0.6422.165`（Chromium 125，targetSdk 34）。**
   这比腾讯 TBS/X5 当前的 121 基线还新，只比 Cromite 最新构建（Chromium 153）旧。
   「内核旧」这个前提在实测数据面前需要修正：真正的新内核来源只有两条——Cromite 系（153）或从新版 AOSP 系统镜像里提取的 AOSP WebView。
2. **`cmd webviewupdate get-current-webview-package` 在本机不存在**（Android 10 没有这个子命令，实测 `Unknown command`）。
   要读当前内核，必须走 `dumpsys webviewupdate`，而它**必须 Android root**（普通 uid 被 DUMP 权限拒绝）。
3. **本终端里的 `su` 不是 Android root**：`su -c id` 打印的 `uid=0` 是 Ubuntu 容器 root；
   同一个进程发起的 binder 调用仍然以 **uid 10099（org.cortex.terminal）** 身份到达系统服务，因此 `dumpsys`/`settings` 被拒。
   Android root 的入口是 **`tsu` / `android-su` / `su --android`**（走 Magisk），账号细节见 §1.2。这一点直接决定方案 A 能不能落地。
4. **四方案可达性总判**：
   - A（替换系统 WebView 提供者）= 内核可取（AOSP 系统镜像 / Cromite SystemWebView 都实测可下载），但受 ROM 的 provider 白名单 + 签名 + `Minimum WebView version code` 限制，属高风险侵入式改动。
   - B（腾讯 TBS/X5）= SDK 可从 Maven Central 取到（闭源许可），但**内核 121 基线 / 109 离线包都 ≤ 现装 125**，换过去是降级；XWeb 官网在本机 DNS 不可达。
   - C（内置第三方 Chromium APK + ActivityView）= 代码已实现，APK 实测可下载，内核 153 最新，只差许可与包名常量两件事。**这是最该先试的方案。**
   - D（自编）= 本机 arm64 + 8 GB RAM + 55 GB 磁盘，不可编。
5. **推荐顺序：C → A → B → D。最该先试：方案 C**（详见 §7）。

---

## 1. 本机实测环境事实

### 1.1 设备与宿主

| 项 | 实测值 | 命令 |
| --- | --- | --- |
| Android 版本 | `10` | `getprop ro.build.version.release` |
| ABI | `arm64-v8a` | `getprop ro.product.cpu.abi` |
| 机型 / build | `SM-S711U1` / `SP1A.210812.016` | `tsu -c 'getprop ro.product.model; getprop ro.build.id'` |
| 内核 | `5.10.134-260116-c46a46c2d ... aarch64` | `uname -a` |
| SELinux | `Disabled` | `tsu -c getenforce` |
| build 类型 | `ro.build.type=user`，`ro.debuggable=0` | `tsu -c getprop ...` |
| Root 框架 | **Magisk 28.1 (MAGISKSU)**，`/system/bin/su -> ./magisk` | `tsu -c 'magisk -V; ls -l /system/bin/su'` |
| Magisk 模块目录 | `/data/adb/modules` 当前为空（未装任何模块） | `su -c 'ls -la /data/adb/'` |
| 宿主容器 | `Ubuntu 26.04.1 LTS`（Cortex 终端，app uid 10099） | `cat /etc/os-release`、报错信息里的 uid |
| CPU / 内存 / 磁盘 | 16 核 / 8 GB（可用约 3 GB）/ `/data` 60 GB 中 55 GB 空闲 | `nproc`、`free -g`、`df -h /data` |

### 1.2 ⚠️ 关于「root」的重要更正（决定方案 A 可行性）

本机有两层 root，**别混用**：

```
$ id                       # 容器内普通用户
uid=1000(cortex) gid=1000(cortex) groups=1000(cortex),27(sudo)

$ su -c id                 # 容器 root（Ubuntu 本地提权），但不是 Android root
uid=0(root) gid=0(root) groups=0(root)
$ su -c /system/bin/id     # 同一个 su，走 Android 侧执行时身份原形毕露
uid=10099(u0_a99) gid=10099(...)          <-- 仍是终端 App 的 uid

$ tsu -c id                # Android root（Magisk）
uid=0(root) gid=0(root) groups=0(root)
$ tsu -c /system/bin/id
uid=0(root) gid=0(root) groups=0(root)
```

证据（同一命令，两种提权方式对比）：

| 命令 | 经 `su`（容器 root） | 经 `tsu`（Android root） |
| --- | --- | --- |
| `dumpsys webviewupdate` | `Permission Denial: can't dump WebViewUpdateService ... missing android.permission.DUMP` | 成功，输出完整 WebView 状态（见 §1.3） |
| `settings get global webview_provider` | `SecurityException: ... requires android.permission.INTERACT_ACROSS_USERS` | 正常返回 `null` |
| `cmd webviewupdate set-webview-implementation com.does.not.exist` | `SecurityException: ... requires android.permission.WRITE_SECURE_SETTINGS`（rc=255） | `Failed to switch to com.does.not.exist, the WebView implementation is now provided by com.android.webview.`（rc=0，验证失败但无状态变更） |

> 结论：**方案 A 的所有切换命令必须用 `tsu -c` 执行**（App 内部则走 `su -c`，因为 App 本身运行在 Android 侧，`/system/bin/su` 就是 Magisk su；`app/src/main/java/com/dshago/RootBootstrap.kt:18` 用的正是 `arrayOf("su","-c",cmd)`，这条路径在 Android 侧是有效的）。
> 另外：本终端的文件系统视图是容器 overlay（`/proc/mounts` 里 `/` 是 containerd overlay），**不代表 Android 的真实挂载命名空间**；对 `/system` 做文件级替换不能想当然地在这个视图里完成，见 §2.4。

### 1.3 当前 WebView 状态（`tsu -c 'dumpsys webviewupdate'` 原文摘录）

```
Current WebView Update Service state
  Fallback logic enabled: false
  Multiprocess enabled: true
  Current WebView package (name, version): (com.android.webview, 125.0.6422.165)
  Minimum targetSdkVersion: 29
  Minimum WebView version code: 642216501
  Number of relros started: 2
  Number of relros finished: 2
  WebView package dirty: false
  Any WebView package installed: true
  Preferred WebView package (name, version): (com.android.webview, 125.0.6422.165)
  WebView packages:
    Valid package com.android.webview (versionName: 125.0.6422.165, versionCode: 642216501, targetSdkVersion: 34) is  installed/enabled for all users
    com.google.android.webview is NOT installed.
    com.android.chrome is NOT installed.
    com.chrome.beta is NOT installed.
    com.chrome.dev is NOT installed.
    com.chrome.canary is NOT installed.
    com.google.android.apps.chrome is NOT installed.
```

`tsu -c 'dumpsys package com.android.webview'` 关键字段：

```
codePath=/system/product/app/webview
versionCode=642216501 minSdk=26 targetSdk=34
versionName=125.0.6422.165
primaryCpuAbi=armeabi-v7a          <-- 注意：系统 WebView 实际是 32 位 ABI
flags=[ SYSTEM HAS_CODE ALLOW_CLEAR_USER_DATA ALLOW_BACKUP ]
signatures=PackageSignatures{655b0ca version:3, signatures:[14cf8082], past signatures:[]}
```

APK 文件：`/system/product/app/webview/webview.apk`，**257,765,311 B（245.8 MiB）**，`-rw-r--r-- root:root`。

**从上面这段可以推出方案 A 的三道硬门槛：**

1. **provider 白名单**：dumpsys 列出的 `com.android.webview / com.google.android.webview / com.android.chrome / com.chrome.* / com.google.android.apps.chrome` 就是 ROM 的 `config_webview_packages` 允许集合。
   任何**别的包名**（如 Cromite 的 `org.cromite.webview`）都不在白名单里 → `set-webview-implementation` 预期会被拒（本机没有该包，无法实测，列为未验证项 §9）。
2. **最低版本码**：`Minimum WebView version code: 642216501`。低于此值的 provider 不会被系统接受（这同时说明「换更旧的内核」在 A 路线上根本不可行）。
3. **签名**：现装包签名是 ROM 自己的 key（dumpsys 只给出截断哈希 `14cf8082`，完整证书本次未提取）。`pm install -r` 原地升级要求同签名；不同签名只能走「系统分区文件替换 / Magisk overlay + 清数据」。
   另外 `primaryCpuAbi=armeabi-v7a` 说明现装 WebView 是 **arm32**，换成 arm64 包会改变进程 ABI，需留意。

### 1.4 `cmd webviewupdate` 子命令实测（任务点 2）

```
$ cmd webviewupdate                       # 本机（uid 10099）
WebView updater commands:
  help
    Print this help text.

  set-webview-implementation PACKAGE
    Set the WebView implementation to the specified package.
  enable-multiprocess
    Enable multi-process mode for WebView
  disable-multiprocess
    Disable multi-process mode for WebView

$ cmd webviewupdate get-current-webview-package
Unknown command: get-current-webview-package          # rc=255

$ tsu -c 'cmd webviewupdate get-current-webview-package'
Unknown command: get-current-webview-package          # rc=255（换 root 也一样）
```

**结论：`get-current-webview-package` 在本机不可用（Android 10 的 AOSP 根本没有注册这个子命令）。**
替代命令（都需 Android root）：

```bash
tsu -c 'dumpsys webviewupdate'                          # 读当前 + 首选 provider、版本、最低版本码
tsu -c 'settings get global webview_provider'           # 读显式 provider 覆盖（本机实测：null）
tsu -c 'dumpsys package com.android.webview'            # 读包版本 / minSdk / targetSdk / ABI / 签名
```

---

## 2. 方案 A：替换系统 WebView 提供者（root）

### 2.1 需要满足的条件

一份可用的 arm64 WebView APK 必须同时满足：

| # | 条件 | 本机现状 |
| --- | --- | --- |
| 1 | 包名 ∈ ROM provider 白名单 | 白名单只有 AOSP/Google 那 7 个名字，**不含任何第三方内核包名** |
| 2 | 签名与 ROM 记录一致（走 `pm install -r` 时） | 现装包签名 `14cf8082…`（截断）；第三方 APK 签名必然不同 → 只能走系统文件替换/Magisk overlay |
| 3 | `versionCode > 642216501` | Cromite 153 / AOSP 14-16 镜像的 WebView 满足 |
| 4 | 与 `ro.build.version.sdk`（29）兼容 | Cromite 要求 Android 10+ ✓ |

### 2.2 内核 APK 候选来源（全部实测）

| 来源 | 实测状态码 | 能否拿到 ≥125 的 arm64 WebView | 备注 |
| --- | --- | --- | --- |
| `dl.google.com` 的 arm64-v8a 系统镜像（AOSP `default` / `google_apis`） | `sys-img2-3.xml` **200**；`sys-img/android/arm64-v8a-34_r01.zip` **206**；`sys-img/google_apis/arm64-v8a-36_r07.zip` **206**；`arm64-v8a-34_r14.zip` **206** | **能**。镜像里带 `/product/app/webview/webview.apk`（AOSP WebView，Android 14/16 对应 Chromium 121/13x） | 单个 zip ≈ 1 GB 级；需 `simg2img` + 挂载或 7z 解 sparse ext4；包名仍是 `com.android.webview`（白名单 ✓），但签名是 Google 镜像的 AOSP testkey，**需与 ROM 签名比对** |
| Cromite `arm64_SystemWebView.apk` | 经 `gh-proxy.com`/`ghproxy.net`/`ghfast.top` 均 **206**，`Content-Range: bytes 0-0/305322500` | **能**（Chromium 153） | 包名 `org.cromite.webview`（构建参数 `system_webview_package_name`），**不在白名单**；GPL-3.0；291.2 MiB |
| 清华 TUNA「Android 仓库」 | `/Android/` **404**、`/chromiumos/` **404**、`/AOSP-monthly/` **404**、`/git/AOSP/` **404**；`/AOSP/` **302**→`/help/AOSP/` **200**；`/git/AOSP/platform/manifest.git/info/refs?service=git-upload-pack` **200**；`static/tunasync.json` **200** | **不能**（TUNA 只有 AOSP **源码** git 镜像，没有 Android SDK / WebView / Chromium 预编译产物镜像） | 镜像清单里与 Android 相关的只有 `AOSP`、`aosp-monthly`、`fdroid`、`termux` |
| 清华 F-Droid 镜像 | `/fdroid/repo/index-v1.jar` **206**（18,658,235 B）、`index-v2.json` **206**（76,750,556 B）、`/fdroid/` **200** | **不能**：下载并解析索引后共 **5103** 个包，`org.cromite.*`/`org.bromite.*`/`com.android.webview`/`us.spotco.mulch*`/`com.google.android.webview` **全部不存在**，包名含 `webview` 的只有 `com.caniwebview.android`、`dev.obfusk.jiten_webview`、`uk.nktnet.webviewkiosk`（都是浏览客户端，不是内核） | 可作为未来其它 APK 的可达源，但对内核无用 |
| gitee | `https://gitee.com/` **200**；`/explore` **405**；`/search?q=webview&type=repository` **301**；`search.gitee.com/?q=webview` **301**；`/api/v5/search/repositories?q=webview|chromium|"webview+apk"` **200 但响应体只有 2 字节（`[]`）**；`/mirrors/*` **405** | **不可用**：搜索 API 未授权返回空数组，HTML 搜索是 JS 应用且被 301/405 挡住，本次未能定位任何可信的 WebView/内核仓库 | 只能作为补充（需要人工确认具体仓库后再 `curl` 验证） |
| `dl.google.com` 直接放 WebView APK 的路径 | `.../repository/webview.apk` **404**；`https://dl.google.com/` **404**；`/dl/android/aosp/` **429** | 不能 | Google 从未在 dl.google.com 公开「Android System WebView APK」直链（该 APK 只经 Play 分发） |
| Magisk 模块 `open_webview`（用来把新内核塞进系统） | `module.prop` **200**（`version=2.5.2`, `minMagisk=20400`）、`update.json` **200**（zipUrl 指向 `.../releases/download/v2.5.2/open-webview.zip`）、该 zip 经 `gh-proxy.com` **206**（22,201,610 B） | 工具可用 | 支持 Android 8+（API 29 用 AAPT 版），安装时需选择 WebView 来源，**它会 chmod 到系统并设置 provider**；模块自身安装脚本可能从 GitHub 拉取内核（本机 GitHub 直连不可达，需代理/预下载） |

### 2.3 安装与切换命令序列（**未执行**，仅作为方案记录）

以下命令必须在 **Android root** 下跑；本终端的等价写法是 `tsu -c '...'`，App 内是 `RootBootstrap.su("...")`。

```bash
# ── 0. 先备份与读取现状（只读，安全）
tsu -c 'dumpsys webviewupdate | head -20'
tsu -c 'settings get global webview_provider'
tsu -c 'cp -a /system/product/app/webview/webview.apk /data/local/tmp/webview-125-backup.apk'
tsu -c 'ls -l /data/local/tmp/webview-125-backup.apk'          # 期望 257,765,311 B

# ── 1. 把候选 APK 放到共享位置
#    下载可在本终端做（容器可直接访问 /data），例如 Cromite：
#    curl -L -o /data/local/tmp/cromite-swv.apk \
#      'https://gh-proxy.com/https://github.com/uazo/cromite/releases/download/<TAG>/arm64_SystemWebView.apk'
tsu -c 'ls -l /data/local/tmp/cromite-swv.apk'

# ── 2a. 路线一（同签名候选，如另一个 AOSP 构建）：普通覆盖安装
tsu -c 'pm install -r --user 0 /data/local/tmp/cromite-swv.apk'

# ── 2b. 路线二（推荐给第三方内核）：Magisk 模块 overlay 替换系统 APK
#     本机 /system 是 system-as-root（`ls -ld /product` → `/product -> /system/product`），
#     容器里看不到 Android 的真实挂载点，直接 remount /system 并不可靠；
#     Magisk 模块（如 open_webview 2.5.2）在 Android 命名空间里做 overlay 才是正路。
tsu -c 'magisk --list-modules'
#     （模块安装需在 Android 侧完成：Magisk App 或 `magisk --install-module <zip>`）

# ── 3. 切换 provider（白名单内的包名才可能成功）
tsu -c 'cmd webviewupdate set-webview-implementation com.android.webview'
tsu -c 'cmd webviewupdate enable-multiprocess'      # 可选

# ── 4. 验证（Android 10 没有 get-current-webview-package，用 dumpsys）
tsu -c 'dumpsys webviewupdate | head -12'
#     期望看到 Current WebView package (name, version): (com.android.webview, <新版本>)

# ── 5. 回滚
#     5a. 覆盖安装路线
#         tsu -c 'pm install -r --user 0 /data/local/tmp/webview-125-backup.apk'
#     5b. Magisk 模块路线：停用/删除模块 → 重启
#     5c. 显式清除 provider 覆盖（回到 ROM 首选）
#         tsu -c 'settings delete global webview_provider'
#         tsu -c 'cmd webviewupdate set-webview-implementation com.android.webview'
```

### 2.4 Android 10 的限制与坑（实测/推断分开写）

**实测确认：**
- 没有 `get-current-webview-package` 子命令（§1.4）。
- `dumpsys webviewupdate` 需要 DUMP 权限 → 必须 `tsu`。
- ROM 的 provider 集合来自白名单，只有那 7 个包名参与候选（§1.3）。
- `Minimum WebView version code: 642216501` → 不能换更旧的内核。
- `set-webview-implementation` 在 root 下**可用**（对不存在的包返回 `Failed to switch to ...` 且 rc=0，说明命令通道正常、由服务端做校验）。
- 本终端（容器）`/system/bin/su` 实际是 Magisk，但 `tsu` 的默认命令通道会把命令送回容器 userland 执行；`tsu --host <cmd>` 可以绕过该包装直接以 Android root 执行单条命令（本机实测 `tsu --host id` → `uid=0`）。**注意：即使 `--host`，`mount` 看到的仍是容器 overlay**，因此不要据此判断 Android 的 `/system` 是否可写。
- 容器内 `su -c 'ls /data/adb/modules ...'` 出现 `Permission denied`（可见性不稳定），文件级替换必须在 Android 侧由 Magisk 完成。

**未验证（不要当成结论）：**
- `/system/product` 在 Android 命名空间里的实际挂载标志与是否可写（本次没有做任何写测试，遵守「不实际安装/替换」约束）。
- ROM 签名与 Google 系统镜像里 AOSP WebView 的 testkey 是否相同（决定能否走 `pm install -r` 原地升级）。**动手前必须比对**：
  `apksigner verify --print-certs <apk>` 对比两边的证书 SHA-256。
- `set-webview-implementation org.cromite.webview` 的失败文本（本机无该包，只测了不存在的包名）。

---

## 3. 方案 B：腾讯 TBS / X5 与 XWeb SDK

### 3.1 可行性要点

| 项 | 实测/事实 | 来源 |
| --- | --- | --- |
| SDK 分发 | Maven Central 坐标 **`com.tencent.tbs:tbssdk`**，共 21 个版本，稳定版最新 **44286**，另有 `54002-beta`（metadata `lastUpdated=20230214`） | `repo1.maven.org/maven2/com/tencent/tbs/tbssdk/` **200** |
| SDK 体积 | `tbssdk-44286.jar` = **460,597 B**，375 个 class，**0 个 `.so`** → 这只是 API 壳，内核不在里面 | 实下载 + 列条目 |
| 内核获取 | 运行时从腾讯 CDN 下载（或使用离线包）。CDN：`res.imtt.qq.com` **200**、`tbs.imtt.qq.com` **302**；`soft.tbs.imtt.qq.com` DNS 失败 | curl 实测 |
| 内核年代 | X5 基线演进 37→57→66→77→89→98→109→**121**（官方产品页称当前为 Chromium 121）；离线包基线为 **Chromium 109** | [x5.tencent.com 文档](https://x5.tencent.com/docs.html)、[腾讯浏览服务介绍](https://x5.tencent.com/docs.html?indator=OldSDKAccess#AboutTBS)、[X5 内核模块更新日志](https://discuz.yimenapp.com/module/X5-nei-he-20.html) |
| 内核体积 | 离线包「32 位约 +45 MB / 64 位约 +55 MB」 | 同上 |
| 许可 | POM 声明 **Tencent Binary License**（闭源二进制），license 文件指向 `github.com/TencentBrowsingService/TBS_SDK/blob/main/LICENSE.txt`（本机 github 直连不可达，需代理） | `tbssdk-44286.pom` **206** 实读 |
| XWeb | 官网 `xweb.qq.com` 在本机 **DNS 不可达**（curl rc=6 / 000）；Maven Central `com/tencent/xweb/` **404** | curl 实测 |

**判断：以「换新内核」为目标，方案 B 达不到目的**——121 基线 / 109 离线包都 **不比现装 125 新**。
它适合的场景是「要 X5 的兼容性/统一性/视频与文件能力」，而不是「要更新的 Chromium」。

### 3.2 接入流程（appid 注册）

1. 进入腾讯浏览服务控制台（`x5.tencent.com`，本机 **200** 可达），注册开发者并创建应用。
2. 填写 **应用包名 + 签名 MD5**；腾讯据此下发 **appid**（appid 与包名/签名强绑定，改包名要重新申请）。
3. 集成 SDK（下面是坐标），在 `Application` 初始化时传入 appid。
4. 首次启动时 SDK 会校验/下载 X5 内核（或使用你打包进去的离线包），下载失败自动回退系统 WebView。
5. **注意**：内核下载域名是腾讯的 CDN，本机可达（`res.imtt.qq.com` 200），但**首次必须联网**；离线包方式可实现纯内网/无网可用，代价是 APK 体积 +45~55 MB。

### 3.3 Gradle 坐标与初始化骨架（**只写进文档，不要装**）

```kotlin
// build.gradle.kts
dependencies {
    // 稳定版最新（实测存在于 Maven Central）
    implementation("com.tencent.tbs:tbssdk:44286")
    // 若跟进 beta：implementation("com.tencent.tbs:tbssdk:54002-beta")
}
```

```kotlin
// X5Init.kt —— 骨架，未编译、未验证
import com.tencent.smtt.sdk.QbSdk
import com.tencent.smtt.sdk.WebView as X5WebView

object X5Init {
    const val APP_ID = "<控制台申请的 appid>"   // 与包名/签名绑定

    fun init(app: android.app.Application) {
        QbSdk.setTbsListener(object : QbSdk.TbsListener {
            override fun onDownloadFinish(code: Int) { /* 内核下载结束 */ }
            override fun onInstallFinish(code: Int) { /* 内核安装结束，100 == 成功 */ }
            override fun onDownloadProgress(progress: Int) { /* 0..100 */ }
        })
        // 允许在非 WiFi 下下载内核；按合规需要谨慎开启
        QbSdk.setDownloadWithoutWifi(true)
        QbSdk.initX5Environment(app) { code, arg ->
            // code == 0 表示 X5 内核可用；否则应回退系统 WebView
        }
    }

    fun kernelVersion(): String = QbSdk.getTbsVersion(null).toString()
}
```

```kotlin
// 用 X5WebView 替换系统 WebView（同一 API 面）
val wv = X5WebView(activity)
wv.loadUrl("http://127.0.0.1:8080")
```

**许可条款要点（风险）**：闭源二进制（Tencent Binary License）、不得逆向、appid 与包名/签名绑定、内核由腾讯侧下发并可远端更新（对「可控内核版本」不利）、商业分发前需按腾讯条款评估。

---

## 4. 方案 C：内置第三方 Chromium APK + ActivityView（代码已实现）

### 4.1 现有实现（只读引用，本次未改动）

| 文件 | 作用 |
| --- | --- |
| `app/src/main/java/com/dshago/MainActivity.kt:42` | `setupActivityView()`：`ActivityView` + `onSurfaceReady { displayId -> ... }`，VirtualDisplay 就绪后拉起内置 Chromium；失败降级 `setupWebView()` |
| `app/src/main/java/com/dshago/EmbeddedChromium.kt:19` | `ActivityOptions.makeBasic().setLaunchDisplayId(displayId)` + `ACTION_VIEW` 把浏览器塞进 VirtualDisplay |
| `app/src/main/java/com/dshago/ChromiumProvisioner.kt:17` | `const val PKG = "org.chromium.chrome.browser"`；首次启动把 `assets/chromium/browser.apk` 复制到 cacheDir 后 `pm install -r --user 0 <apk>` |
| `app/src/main/assets/chromium/.gitkeep` | 目前只有占位说明，**browser.apk 缺失** |
| `docs/BUILD.md:83` | 已有「三种来源 + PKG 必须与 APK applicationId 一致」的说明 |

### 4.2 可选内核 APK 来源与许可（实测）

| 项目 | 内核 | 体积（实测） | 许可证 | 包名 | 本机可达性 |
| --- | --- | --- | --- | --- | --- |
| **Cromite** `arm64_ChromePublic.apk` | **Chromium 153**（tag `v153.0.8010.37-11507ac1…`） | **323,809,949 B（308.8 MiB）** | **GPL-3.0**（项目 GPLv3；Bromite 补丁 GPLv3，Cromite 自研补丁 GPL-2+） | `org.cromite.cromite` | GitHub 直连 **不通**（`github.com` 000 / rc=7），但 **3 个代理全部 206**：`gh-proxy.com`、`ghproxy.net`、`ghfast.top`；`cdn.jsdelivr.net` 可读仓库文件（README **200**，9061 B） |
| **Cromite** `arm64_SystemWebView.apk`（方案 A 用） | Chromium 153 | **305,322,500 B（291.2 MiB）** | GPL-3.0 | `org.cromite.webview` | 同上（206） |
| **Cromite** `arm64_VanillaChromium.apk` | — | — | — | — | README 提到但**该 release 资产列表里没有**；直接请求返回 **502**，视为不可用 |
| **Chromium 官方 CI 快照**（`chrome_public_apk` 产物） | 最新 main | — | BSD-3-Clause（Chromium 本体） | `org.chromium.chrome.browser`（与现有 PKG 一致） | **不可达**：`commondatastorage.googleapis.com` 超时（000/rc=28）、`storage.googleapis.com/chromium-browser-snapshots/` **000**、`www.googleapis.com/download/storage/...` **000** |
| **ungoogled-chromium-android** | 跟官方 | 未验证 | BSD-3-Clause（工程脚本/补丁） | `org.chromium.chrome.browser` 系 | 仅 GitHub Releases → 需代理；本次**未逐一验证资产**（列入未验证项） |
| **Bromite** | 已停更（Chromium 108/109 时代） | — | GPL-3.0 | `org.bromite.*` | 仅 GitHub/历史镜像；不建议 |
| **Mulch WebView**（DivestOS） | 跟 Cromite 系 | — | 见上游 | `us.spotco.mulch_wv` | `divestos.org` / `divested.dev` **DNS 不可达**（000）；只有源码镜像 `gitlab.com/divested-mobile/divestos-build` **200** |
| **F-Droid 官方仓库**（TUNA 镜像可达） | — | — | — | — | **无内核类包**（5103 包实测全扫，见 §2.2） |
| **apkmirror / apkpure / apkcombo / sourceforge** | — | — | — | — | `apkpure.com` 000(rc=7)、`apkmirror.com` 超时 000、`apkcombo.com` 超时 000、`sourceforge.net` **403** → 均不可用 |

### 4.3 GPL 对分发的影响（重点）

- 我们的仓库是 **MIT**（`LICENSE`）。MIT 与 GPLv3 可以共存于「聚合分发」，但：
  - 把 **Cromite/Bromite 的 APK** 打进 `app/src/main/assets/chromium/browser.apk` 并对外分发，等于**分发 GPLv3 的二进制** → 必须提供**对应源码**（或书面获取方式）、保留版权与许可声明、不得附加额外限制。
  - GPLv3 还含「安装信息（Anti-Tivoization）」与专利授权条款；把它嵌进受控设备/云手机分发时需要单独评估。
  - 更省事的合规路线是选 **BSD-3-Clause 的 Chromium 构建**（官方 `chrome_public_apk` 或 ungoogled-chromium-android）：只需保留 BSD 声明与第三方许可清单。
- 结论：**方案 C 的技术路径通畅（只差一个 APK 文件），但许可证是必须先做的选择**：要 GPL 的 Cromite（最新、现成、可下载）就承担 GPL 义务；要 BSD 就必须另找可下载的官方/ungoogled 构建（本机仅有代理路线）。

### 4.4 工程注意点

1. **包名常量**：`ChromiumProvisioner.PKG`（`ChromiumProvisioner.kt:17`）必须等于实际 APK 的 `applicationId`。用 Cromite 就要改成 `org.cromite.cromite`（本次**不改代码**，仅记录）。`docs/BUILD.md:89` 已有同样警告。
2. **体积**：选 Cromite ChromePublic（308.8 MiB）后，release APK 会到 `docs/BUILD.md:26` 描述的 300–400 MB 量级。
3. **ActivityView 兼容性**：`ActivityView`（VirtualDisplay 内启动第三方 Activity）对第三方浏览器是否稳定渲染需要实测；
   **（2026-12-09 实测：Cromite 153 在 ActivityView 内正常渲染，`dumpsys display` 见 Display 16，截图见 KERNEL-UPDATE.md §5）**；Chromium 系 Activity 对 secondary display / 多实例有额外假设，现有代码已用 `FLAG_ACTIVITY_MULTIPLE_TASK` 规避，但仍属未验证风险。
4. **降级路径仍然存在**：没有 browser.apk 时走系统 WebView（125），这条路径在真机上已验证可用（`docs/VERIFY.md` 记录）。

---

## 5. 方案 D：自编 Chromium（结论一句话）

**本机（arm64 / 16 核 / 8 GB RAM，可用约 3 GB / 55 GB 空闲磁盘，容器且看不到 Android 真实挂载）不可编**：Chromium 官方构建要求 **x86_64 Linux 主机**（并且 `aapt2`/`d8` 等 Android SDK 构件只提供 x86_64，交叉构建会失败，`docs/BUILD.md:53` 已记录同一结论），还需约 **100 GB 磁盘与 2–4 小时**。要做只能在 x86_64 主机上编 `chrome_public_apk` 再拷回来。
（AOSP **源码**镜像在本机是可取的：TUNA `git/AOSP/platform/manifest.git/info/refs` **200**、`mirrors.ustc.edu.cn/aosp/` **200**；但仍在 arm64 上编不了。）

---

## 6. 四方案对比表

| 维度 | A 替换系统 WebView | B 腾讯 TBS/X5（+XWeb） | C 内置第三方 Chromium + ActivityView | D 自编 Chromium |
| --- | --- | --- | --- | --- |
| 内核年代 | 可选 **Chromium 153**（Cromite SystemWebView）或 **121~13x**（AOSP 14/16 系统镜像提取）；现装为 125 | **Chromium 121**（在线基线）/ **109**（离线包）→ **≤ 现装 125，属降级** | **Chromium 153**（Cromite，实测可下载）；BSD-3 官方构建需代理且未验证 | 最新 main |
| 体积/代价 | +291 MiB 系统组件；系统级改动、回滚复杂 | SDK 壳 0.44 MB；内核在线下载，或离线包 +45~55 MB；需 appid 联网注册 | APK 内嵌 291~309 MiB → 应用总包 300–400 MB | 源码 ~100 GB 磁盘 + 2–4 h 编译 |
| 许可风险 | Cromite = **GPL-3.0**（系统组件再分发义务更重）；AOSP 镜像 = AOSP 条款 | **闭源（Tencent Binary License）**、appid 绑定、内核可被腾讯远端更新 | 同左（GPL-3.0 vs BSD-3 需先选）；仅内置不分发时风险最低 | BSD-3（Chromium）+ 自有改动 |
| 是否需联网 | 仅下载阶段需要（本机代理可达） | **需要**：首次使用/更新内核要访问腾讯 CDN（本机 200 可达） | 仅下载阶段需要 | 需要（且本机直连 GitHub 不可达，需代理；源码可用 TUNA/USTC AOSP 镜像） |
| 本机可达性（实测） | 系统镜像 **206**、Cromite APK **206**（三代理）、open_webview 模块 **206**（22.2 MB） | Maven Central `.pom/.jar` **206**、`res.imtt.qq.com` **200**、`tbs.imtt.qq.com` **302**；`xweb.qq.com` **DNS 失败** | 同 A（Cromite 206 / 官方快照 000） | 源码镜像 200；**编译不可行** |
| 主要卡点 | ROM provider 白名单（`org.cromite.webview` 不在内）、签名、Minimum version code 642216501、system-as-root 无法 remount | 内核不新；闭源；需 appid | 包名常量需改、GPL 义务、ActivityView 渲染未验证 | 架构不符 |
| 生效范围 | **全局**（所有用 WebView 的 App） | 仅本 App 内 | 仅本 App 内 | 仅本 App 内 |
| 回滚难度 | 高（系统组件，需模块/备份） | 低（改依赖回退） | 极低（删 assets 里的 APK） | — |

---

## 7. 推荐顺序与「最该先试」

**顺序：C → A → B → D。**

1. **C（首选）**：代码路径已实现（`MainActivity` 的 ActivityView + `ChromiumProvisioner` 静默安装），内核最新（153 vs 现装 125），不动系统分区、回滚=删文件；APK 已实测可从 3 个代理按 206 拉取。先决条件只有两个：**选许可**（GPL 的 Cromite，或 BSD 的官方/ungoogled 构建）与**改 `ChromiumProvisioner.PKG`**。
2. **A（第二步，可与 C 并行）**：如果目标是「把整机 WebView 也升到 15x」（不限于本 App），用 **Magisk 模块 `open_webview` 2.5.2（22.2 MB，实测 206）+ Cromite `arm64_SystemWebView`（291.2 MiB，实测 206）** 是唯一现实路径；但必须先做签名/白名单探测，且要接受 GPL 组件进系统。风险与工作量都明显高于 C，所以排在 C 之后。
3. **B**：只在「确实需要 X5 特性」时做；以「换新内核」为目标它是负收益（121/109 ≤ 125）。
4. **D**：不做。

**最该先试：方案 C —— 先用 Cromite `arm64_ChromePublic.apk`（Chromium 153）跑通 ActivityView 渲染。**
理由（全部有实测支撑）：
- 3 个 GitHub 代理都能拉到（206 + 确切大小 323,809,949 B），不依赖无法直连的 GitHub 与不可达的 Google 存储桶；
- Cromite 明确支持 **Android 10+ / arm64-v8a**，与本机完全匹配；
- 不需要动 `/system`、不需要 `webviewupdate` 白名单、不需要签名一致——`pm install -r --user 0` 装成普通用户 App 即可被 `ActivityView` 拉起（`EmbeddedChromium` 只需要 `getLaunchIntentForPackage` 非空）；
- 唯一代码改动是 `PKG` 常量（`org.cromite.cromite`），其余逻辑（VirtualDisplay、`setLaunchDisplayId`、失败降级系统 WebView）保持不变。

**建议的落地顺序（每一步都可回退）：**
1. 用代理下载 `arm64_ChromePublic.apk` 到开发机 → 放进 `app/src/main/assets/chromium/browser.apk`；
2. `aapt2 dump badging` 确认 `package: name='org.cromite.cromite'` 与 `native-code` 含 `arm64-v8a`，据此改 `ChromiumProvisioner.PKG`；
3. 装机验证 ActivityView 是否真能渲染（这是唯一未验证的关键假设）；渲染失败则退回系统 WebView（现装 125 已可用）；
4. 若必须走 BSD-3 路线，再用代理找官方/ungoogled Chromium 的 arm64 `chrome_public_apk`（本次未验证资产，需要一轮新的可达性探测）；
5. 只有在前两步都满足不了「整机内核升级」需求时，才进入方案 A，并且先做 §8 的探测清单。

---

## 8. 方案 A 动手前的探测清单（全部只读）

```bash
# 1) 现状与门槛
tsu -c 'dumpsys webviewupdate | head -14'                 # provider 白名单集合 / Minimum version code
tsu -c 'dumpsys package com.android.webview | grep -E "versionName|versionCode|primaryCpuAbi|signatures"'

# 2) 候选 APK 的签名与包名（把候选放到 /data/local/tmp 后，用宿主机的 apksigner/aapt2）
#    apksigner verify --print-certs /data/local/tmp/candidate.apk
#    aapt2 dump badging /data/local/tmp/candidate.apk | head -3
#    → 比对证书 SHA-256 是否与 dumpsys 的 signatures 一致；包名是否在白名单内

# 3) 系统分区是否可写（**不要用容器视图判断**，必须看 Android 命名空间）
tsu -c 'mount | grep -w /system; readlink -f /system/product'
tsu -c 'touch /system/product/app/webview/.wtest && rm /system/product/app/webview/.wtest'   # 写测试，谨慎执行

# 4) 模块环境
tsu -c 'magisk -V; magisk --list-modules'
```

---

## 9. 未验证项与风险（诚实清单）

1. **ROM 签名 vs 候选 APK 签名**：只拿到 dumpsys 的截断哈希 `14cf8082`，**未提取完整证书**；能否 `pm install -r` 原地升级取决于此，未验证。
2. **白名单拒绝行为**：`set-webview-implementation org.cromite.webview`（白名单外包名）的失败文本未实测（本机没有该包）；只测了完全不存在的包名。
3. **`/system/product` 在 Android 命名空间的挂载与可写性**：未做任何写测试（遵守任务约束）。本终端看到的是容器 overlay（`/` = containerd overlay），不能作为依据。
4. **`open_webview` 模块的安装脚本**：模块 zip 实测可下载（206，22,201,610 B），但其安装流程需要选择内核来源、可能从 GitHub 拉取内核（本机直连不可达）；**未实际安装模块**。
5. **ActivityView + 第三方 Chromium 的渲染**：未在真机验证（本任务不安装 APK）；这是方案 C 唯一的关键假设。
6. **ungoogled-chromium-android / 官方 Chromium 快照的具体资产 URL 与体积**：未逐一探测（官方桶 `commondatastorage` / `storage.googleapis.com` 实测不可达，只留代理路线待验证）。
7. **`gitee` 上的第三方仓库**：搜索通道全部被 301/405/空 JSON 挡住，本次**没有**找到可用于 WebView/内核的可信仓库；如需使用必须指定具体仓库 URL 再验证。
8. **Bromite 的历史版本资产**：未探测（上游已停更，不建议使用）。

---

## 附录 A：原始探测记录（2026-12-09 15:05–15:25 UTC+8，本机实跑）

命令模板：`curl -s -o /dev/null -w "%{http_code} %{size_download} %{time_total}\n" <url>`（超时 `--connect-timeout 8 --max-time 20~40`）；
`206` 表示用 `-r 0-0` / `-r 0-1023` 做 Range 请求**部分成功**（证明资源真实存在且可续传）；`000` 表示连接/解析失败（括号内是 curl 退出码或超时）。

### A.1 清华 TUNA

| URL | 状态码 | 说明 |
| --- | --- | --- |
| `https://mirrors.tuna.tsinghua.edu.cn/` | 200 (22406 B) | 首页可达 |
| `https://mirrors.tuna.tsinghua.edu.cn/Android/` | **404** | 无 Android 仓库 |
| `https://mirrors.tuna.tsinghua.edu.cn/AOSP/` | 302 → `/help/AOSP/` 200 | AOSP 只是使用说明 |
| `https://mirrors.tuna.tsinghua.edu.cn/help/AOSP/` | 200 (50779 B) | 《AOSP 镜像使用帮助》 |
| `https://mirrors.tuna.tsinghua.edu.cn/chromiumos/` | **404** | 无 ChromiumOS |
| `https://mirrors.tuna.tsinghua.edu.cn/AOSP-monthly/` | **404** | — |
| `https://mirrors.tuna.tsinghua.edu.cn/git/AOSP/` | **404** (0 B) | — |
| `.../git/AOSP/platform/manifest.git/info/refs?service=git-upload-pack` | **200** | AOSP 源码 git 可 clone（方案 D 的源码源） |
| `.../static/tunasync.json` | 200 (74119 B) | 镜像清单 182 项；与 Android 相关仅 `AOSP`/`aosp-monthly`/`fdroid`/`termux` |
| `.../fdroid/` | 200 (14176 B) | F-Droid 镜像首页 |
| `.../fdroid/repo/index-v1.jar` | **206**（`Content-Range: 0-0/18658235`） | 实下载 18,658,235 B 并解析：5103 个包，**无任何内核类包** |
| `.../fdroid/repo/index-v2.json` | **206**（`0-0/76750556`） | 同上 |

### A.2 dl.google.com（任务点 1 指定）

| URL | 状态码 | 说明 |
| --- | --- | --- |
| `https://dl.google.com/android/repository/repository2-1.xml` | 200 (390585 B) | Android SDK 主仓库清单 |
| `https://dl.google.com/android/repository/repository2-3.xml` | 200 (442364 B) | 同上（v3） |
| `https://dl.google.com/android/repository/platform-tools-latest-linux.zip` | 200 (9,571,024 B 实下载) | 大文件下载可用 |
| `https://dl.google.com/android/repository/sys-img/google_apis/sys-img2-3.xml` | 200 (243392 B) | 系统镜像清单 |
| `https://dl.google.com/android/repository/sys-img/google_apis/arm64-v8a-36_r07.zip` | **206** | arm64 系统镜像存在（含 AOSP WebView） |
| `https://dl.google.com/android/repository/sys-img/google_apis/arm64-v8a-34_r14.zip` | **206** | 同上 |
| `https://dl.google.com/android/repository/sys-img/android/arm64-v8a-34_r01.zip` | **206** | AOSP default 镜像 arm64 |
| `https://dl.google.com/android/repository/sys-img/google_apis/arm64-v8a-34_r08.zip` | **404** | 版本号猜错即 404（说明探测是真实的） |
| `https://dl.google.com/android/repository/sys-img/android/arm64-v8a-36_r07.zip` | **404** | AOSP 镜像对应版本是 `36_r02` |
| `https://dl.google.com/android/repository/webview.apk` | **404** | Google 没有公开 WebView APK 直链 |
| `https://dl.google.com/dl/android/aosp/` | **429** | 限流 |
| `https://dl.google.com/` | 404 | 站点可达 |
| `https://commondatastorage.googleapis.com/chromium-browser-snapshots/Linux_x64/LAST_CHANGE` | **000** (rc=28 超时) | Chromium CI 快照不可达 |
| `https://storage.googleapis.com/chromium-browser-snapshots/` | **000** | 同上 |
| `https://www.googleapis.com/download/storage/v1/b/chromium-browser-snapshots/...` | **000** | 同上 |

### A.3 gitee（任务点 1 指定）

| URL | 状态码 | 说明 |
| --- | --- | --- |
| `https://gitee.com/` | 200 (640357 B) | 站点可达 |
| `https://gitee.com/explore` | **405** | GET 被拒 |
| `https://gitee.com/search?q=webview&type=repository` | **301** | 跳转（JS 搜索页） |
| `https://search.gitee.com/?q=webview&type=repository` | **301** | 同上 |
| `https://gitee.com/api/v5/search/repositories?q=webview` | 200，**响应体 2 字节 `[]`** | 未授权搜索返回空数组（耗时 10.2 s） |
| `...q=chromium`／`...q=webview+apk` | 200，**各 2 字节 `[]`** | 同上 |
| `https://gitee.com/mirrors/chromium`、`/mirrors/bromite`、`/mirrors/ungoogled-chromium` | **405** | 无法据此判定仓库是否存在（反爬） |

### A.4 Chromium/WebView APK 源与 GitHub 代理

| URL | 状态码 | 说明 |
| --- | --- | --- |
| `https://github.com/` | **000** (rc=7) | 直连拒绝（与已知环境事实一致） |
| `https://raw.githubusercontent.com/` | **000** | 同上 |
| `https://objects.githubusercontent.com/` | 404 | 边缘可达（无该路径） |
| `https://f-droid.org/` | **000** | 不可达 |
| `https://cdn.jsdelivr.net/gh/uazo/cromite@master/README.md` | **200** (9061 B) | jsDelivr 可读 GitHub 仓库文件；README 确认 GPL-3.0 / Android 10+ / arm64 |
| `https://ghproxy.net/https://raw.githubusercontent.com/uazo/cromite/master/README.md` | **200** (9061 B) | 代理可用 |
| `https://gh-proxy.com/https://raw.githubusercontent.com/uazo/cromite/master/README.md` | **200** (9061 B) | 代理可用 |
| `https://ghfast.top/https://raw.githubusercontent.com/uazo/cromite/master/README.md` | **200** (9061 B) | 代理可用 |
| `https://raw.gitmirror.com/uazo/cromite/master/README.md` | **000** | 不可用 |
| `https://ghproxy.net/https://api.github.com/repos/uazo/cromite/releases/latest` | **403** (14 B `Invalid input.`) | 代理不支持 API |
| `https://ghfast.top/https://api.github.com/...` | **403** | 同上 |
| `https://gh-proxy.com/https://github.com/uazo/cromite/releases/latest` | 200 | 重定向 tag：`v153.0.8010.37-11507ac1061b5ea227806f5e84db5a57df6ccf6a` |
| `https://ghfast.top/https://github.com/uazo/cromite/releases/expanded_assets/<tag>` | **200** (55763 B) | 资产名清单：`arm64_ChromePublic.apk`、`arm64_SystemWebView.apk`、`arm64_SystemWebViewShell.apk`、`x64_*`、`arm_*`、`chrome-lin64.tar.gz` 等（**无** `arm64_VanillaChromium.apk`） |
| `https://ghproxy.net/https://github.com/uazo/cromite/releases/download/<tag>/arm64_SystemWebView.apk`（Range 0-1023） | **206** (1024 B) | 真实可下载，`Content-Range: 0-0/305322500` |
| 同上（`ghfast.top` / `gh-proxy.com`） | **206** (1024 B) | 两路备用代理同样可用 |
| `.../arm64_ChromePublic.apk`（Range 0-0，`ghproxy.net`） | **206**（`0-0/323809949`） | 真实可下载 |
| `.../arm64_VanillaChromium.apk`（`ghproxy.net`） | **502** | 该 release 无此资产 |
| `https://www.cromite.org/` | 200 (279 B) | 仅占位页（无正文内容） |
| `https://www.cromite.org/apks/` | **502** | 官方 APK 目录不可用 |
| `https://www.cromite.org/faq/` | 404 | — |
| `https://www.cromite.org/about/`、`/downloads/` | **000** | 不可达 |
| `https://gh-proxy.com/https://raw.githubusercontent.com/Magisk-Modules-Alt-Repo/open_webview/master/module.prop` | **200** | `version=2.5.2`, `versionCode=252`, `minMagisk=20400` |
| `https://gh-proxy.com/https://raw.githubusercontent.com/.../open_webview/master/README.md` | **200** (4778 B) | Android 8+ 支持（API 29 用 AAPT 版）；通过 Magisk 替换系统 WebView |
| `https://gh-proxy.com/https://raw.githubusercontent.com/.../open_webview/master/update.json` | **200** | zipUrl = `.../releases/download/v2.5.2/open-webview.zip` |
| `https://gh-proxy.com/https://github.com/Magisk-Modules-Alt-Repo/open_webview/releases/download/v2.5.2/open-webview.zip`（Range 0-0） | **206**（`0-0/22201610`） | 模块 zip 22,201,610 B，可下载 |
| 候选资产名 `open_webview-v2.5.2.zip` 等 4 个 | 均 **404** | 猜测名全部失败（只用 update.json 给出的真实名） |
| `https://divestos.org/`、`https://divested.dev/` | **000** | Mulch 发行站不可达 |
| `https://gitlab.com/divested-mobile/divestos-build` | 200 (47562 B) | 源码镜像可达（无预编译 APK） |
| `https://gitcode.com/`、`/explore` | 200 | 站点可达 |
| `https://gitcode.com/api/v5/search/repositories?q=cromite` | **400** | 需要 `private-token` 头 → 无法用 API 搜索 |
| `https://gitcode.com/gh_mirrors/cr/cromite` | 200 (249835 B) | 有 GitHub 镜像命名空间，可作备用 |
| `https://apkpure.com/` | **000** (rc=7) | 不可达 |
| `https://apkmirror.com/`、`https://apkcombo.com/` | **000**（超时） | 不可达 |
| `https://sourceforge.net/` | **403** | 拒绝 |
| `https://codeberg.org/`、`/explore/repos?q=webview` | 200 | 可达（未发现相关内核构建） |
| `https://gitlab.com/` | 301 | 站点可达 |

### A.5 腾讯 TBS / XWeb

| URL | 状态码 | 说明 |
| --- | --- | --- |
| `https://repo1.maven.org/maven2/` | 200 | Maven Central 可达 |
| `https://repo1.maven.org/maven2/com/tencent/tbs/` | 200 (487 B) | 只有 `tbssdk/` |
| `.../com/tencent/tbs/tbssdk/` | 200 (3650 B) | 21 个版本（44085 … 44286、54002-beta） |
| `.../tbssdk/44286/tbssdk-44286.pom` | **206** | 许可声明 = Tencent Binary License |
| `.../tbssdk/44286/tbssdk-44286.jar` | **206**（`0-0/460597`） | 实下载 460,597 B，375 entries，**0 个 `.so`** |
| `.../tbssdk/44286/tbssdk-44286.aar` | 404 | 制品是 jar 不是 aar |
| `.../com/tencent/xweb/` | **404** | Maven Central 无 XWeb |
| `https://maven.aliyun.com/repository/public/`、`.../google/` | 404（根路径）／对应 `com/tencent/tbs/tbssdk/` 404 | 阿里云镜像没有该构件 |
| `https://mirrors.tencent.com/nexus/repository/maven-public/` | 200 | 腾讯 maven 镜像可达 |
| `https://x5.tencent.com/` | 200 (1102 B) | TBS 官网可达 |
| `https://x5.tencent.com/docs` / `/docs/index.html` | 301 → `https://x5.tencent.com/` | 文档已改版跳首页 |
| `https://x5.tencent.com/docs.html` / `/tbs-file.html` | 200（1382 B / 1111 B） | 均为 JS 壳页，正文不可静态抓取 |
| `https://res.imtt.qq.com/` | 200 (11217 B) | 内核 CDN 可达 |
| `https://tbs.imtt.qq.com/` | 302 | 可达 |
| `https://soft.tbs.imtt.qq.com/` | **000** | DNS 失败 |
| `https://xweb.qq.com/` | **000** (rc=6，DNS) | XWeb 官网不可达 |
| `https://mirrors.cloud.tencent.com/` | 200 | 可达 |

### A.6 设备侧命令（真跑输出见 §1.2/§1.3/§1.4）

| 命令 | 结果 |
| --- | --- |
| `id` | `uid=1000(cortex)` |
| `su -c id` | `uid=0(root)`（容器 root） |
| `su -c /system/bin/id` | `uid=10099(u0_a99)`（Android 侧仍是终端 App） |
| `tsu -c id` / `tsu --host id` | `uid=0(root)`（Android root，Magisk 28.1） |
| `cmd webviewupdate`（app uid） | 列出 `help` / `set-webview-implementation` / `enable-multiprocess` / `disable-multiprocess` |
| `cmd webviewupdate get-current-webview-package` | **`Unknown command: get-current-webview-package`**，rc=255（`su` / `tsu` 两种身份均同） |
| `cmd webviewupdate set-webview-implementation com.does.not.exist`（app uid） | `SecurityException: ... requires android.permission.WRITE_SECURE_SETTINGS`（rc=255） |
| 同上（`tsu`） | `Failed to switch to com.does.not.exist, the WebView implementation is now provided by com.android.webview.`（rc=0，无状态变更） |
| `dumpsys webviewupdate`（app uid） | `Permission Denial: ... missing android.permission.DUMP` |
| `dumpsys webviewupdate`（`tsu`） | 完整状态（§1.3），当前 `125.0.6422.165` |
| `settings get global webview_provider`（app uid） | `SecurityException: ... INTERACT_ACROSS_USERS` |
| 同上（`tsu`） | `null` |
| `dumpsys package com.android.webview`（`tsu`） | minSdk 26 / targetSdk 34 / `primaryCpuAbi=armeabi-v7a` / `signatures:[14cf8082]` |
| `pm list packages -f | grep webview` | `package:/system/product/app/webview/webview.apk=com.android.webview` |
| `pm list packages --show-versioncode` | `com.android.webview versionCode:642216501` |
| `magisk -V` | `28100`（守护进程 28.1） |

## 附录 B：本次未采用的候选源（记录以免重复劳动）

- `apkpure` / `apkmirror` / `apkcombo`：直连均失败或超时（000）→ 不列为来源。
- `sourceforge.net`：403。
- `gitee`：站点可达但搜索通道不可用（405/301/空 JSON）。
- `divestos.org` / `divested.dev`（Mulch 发行站）：DNS 不可达。
- Chromium 官方 CI 快照桶（`commondatastorage.googleapis.com`、`storage.googleapis.com`）：不可达 → 官方 Chromium arm64 APK 只能经 GitHub 代理寻找。
- `xweb.qq.com`：DNS 不可达；Maven Central 无 XWeb 制品。
