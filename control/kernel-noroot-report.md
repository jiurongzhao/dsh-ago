# 无 root 安装内核：下载校验后调系统安装器（task-26）

最终口径：**默认完全按无 root；用户界面不主动提 root、不引导**。root 已缓存 GRANTED → 静默安装；
否则一律走系统安装器（FileProvider `content://` + `ACTION_VIEW`，不弹 su、界面不提 root）。
日期：2026-12-10 · 作者：kernel-noroot（Agent Teams）· 不 commit、不装真机（真机由 lead 验）。

---

## 0. 结论

1. **无 root 不再拒绝安装。** 旧的 `KernelActivity.doApply` 里 `RootBootstrap.su("id")` 门禁已删除
   （源码已无 `RootBootstrap.su(` 调用）；下载 + sha256 校验照常，之后按可用的安装路径分流。
2. **两条安装路径**：root 缓存 GRANTED（或 agent 显式 `--ez use_root true` 且 su 授权成功）
   → 静默 `pm install -r --user 0`；否则 → FileProvider `content://` + 系统安装器。
   界面按钮文案只有「系统安装器」/「静默安装」两种，**不含 root 字样**；root/forceNoRoot/useRoot 只写 logcat。
3. **未知来源先跳设置页**：API 26+ 且 `canRequestPackageInstalls()==false` 时先跳
   `android.settings.MANAGE_UNKNOWN_APP_SOURCES`（`package:<本包名>`）；用户授权后返回本页，
   `onResume` **自动继续打开系统安装器**（挂起的 APK 是已校验好的成品，不重下）。
4. **安装后必须校验**：从系统安装器返回 → `KernelUpdater.verifyUserInstall` 用 PackageManager 比对
   `versionName`，匹配才写 `kernel.browser.package` prefs + 预置 FRE；不一致/未装上按「失败原文」展示，不静默成功。
5. 构建通过：`/home/sfghhb/apkbuild-kernel/com.dshago.apk`（apksigner v3 verify 通过）。
   静态校验（编译后清单 / APK 内 dex / 源码审计）全部通过，证据见第 4、5 节。

---

## 1. 改动清单（3 改 + 2 新增 + 本报告）

| 文件 | 改动 |
| --- | --- |
| [KernelUpdater.kt](</home/sfghhb/work/dsh-ago/app/src/main/java/com/dshago/KernelUpdater.kt>) | `ApplyResult` 增 `needsUserInstall`/`installerIntent`/`apkPath`/`requiresUnknownSourcesPermission`/`manifest`（L103–111）；无 root 工具组：`forceNoRoot` L146、`setForceNoRoot` L154、`providerAuthority` L165、`canInstallPackages` L177、`unknownSourcesIntent` L181、`installerIntent` L198、`verifyUserInstall` L216、`markInstalled` L233；`apply(..., useRoot)` L323 + 路径决策 L356–358 + 无 root 分支 L361–386 + 静默分支改走 `RootBootstrap.runAsRootOut` L392 |
| [KernelActivity.kt](</home/sfghhb/work/dsh-ago/app/src/main/java/com/dshago/KernelActivity.kt>) | 删旧的 su 门禁；`modeLabel`/`silentPathAvailable`/`refreshInstallMode` L234–252（中性按钮文案）；`onNeedsUserInstall` L413、`clearPending` L427、`launchUnknownSourcesSettings` L435、`launchSystemInstaller` L461、`resumePendingUserInstall` L503、`verifyAfterUserInstall` L526、`onResume` L590；intent extras `use_root`/`force_no_root` L104–108 / L605–606 |
| [AndroidManifest.xml](</home/sfghhb/work/dsh-ago/app/src/main/AndroidManifest.xml>) | `<uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES"/>` L36（API 26+ 必需，否则本 App 不出现在「安装未知应用」列表、`canRequestPackageInstalls()` 恒 false）；`<provider .KernelFileProvider>` L103–111（`authorities=com.dshago.fileprovider`、`exported=false`、`grantUriPermissions=true`、meta-data `android.support.FILE_PROVIDER_PATHS` → `@xml/file_paths`） |
| [KernelFileProvider.kt](</home/sfghhb/work/dsh-ago/app/src/main/java/com/dshago/KernelFileProvider.kt>) ⚠️新增（字面 writeScopes 外） | 极简 FileProvider：`getUriForFile` L153、`openFile`(只读) L68、`query`/`getType` L76/L97、`resolve`(canonical 越界校验) L118、`loadRoots`(解析 file_paths.xml) L196。**原因：本工程手工构建链没有 androidx（`dependencies` 已删 androidx，kotlinc classpath 只有 android.jar），`androidx.core.content.FileProvider` 不可用**；语义与 androidx 对齐（含 `org.xmlpull` 解析 meta-data、`content://<authority>/<name>/<rel>`、只读、前缀校验） |
| [file_paths.xml](</home/sfghhb/work/dsh-ago/app/src/main/res/xml/file_paths.xml>) 新增 | `<cache-path name="kernel_cache" path="kernel/"/>`（`KernelUpdater.download()` 的落盘点）+ `<files-path name="kernel_files" path="."/>`（预留） |
| [kernel-noroot-report.md](</home/sfghhb/work/dsh-ago/control/kernel-noroot-report.md>) | 本报告 |

**未改**（按要求/避免冲突）：`RootBootstrap.kt`、`PermissionGate.kt`、`RootNodeLauncher.kt`、`InitActivity.kt`、
`MainActivity.kt`、`BootReceiver.kt`、`ChromiumProvisioner.kt`、`UpdateControlServer.kt`、
`vendor/`、`server/start.js`、`control/` 其它文件、`scripts/`。`RootBootstrap` 只复用公共 API：
`hasRootCached(ctx)`（读缓存，零 su）、`ensure(ctx, force)`（仅 `useRoot` 显式请求时调用）、`runAsRootOut(ctx, cmd, timeout)`。

---

## 2. 无 root 安装流程（时序）

```
用户点「安装内核更新」（按钮文案 = 系统安装器 / 静默安装，不含 root）
  └─ KernelActivity.doApply → KernelUpdater.apply(ctx, manifest, force, useRoot=false)
       ├─ 复用 check 的清单（URL 未变时）→ 下载（Range 续传）→ size + sha256 校验（不通过即中止并删分片）
       └─ 路径决策  rootReady = !forceNoRoot && (hasRootCached || (useRoot && ensure))
            ├─ rootReady=true → 静默 `pm install -r --user 0 <apk>`（日志 root 缓存命中）
            │     └─ 装后 PackageManager 校验 versionName（兜底 dumpsys）→ markInstalled
            └─ rootReady=false（默认）
                 ├─ canInstallPackages()==false（API 26+）→ ApplyResult(needsUserInstall, intent=MANAGE_UNKNOWN_APP_SOURCES, apkPath)
                 │     └─ Activity startActivity(设置页)；用户返回 onResume：
                 │          未授权 → 保持挂起并提示（pendingUnknownSources 仍 true）
                 │          已授权 → 自动 launchSystemInstaller()（不重下）
                 └─ canInstallPackages()==true → ApplyResult(needsUserInstall, intent=ACTION_VIEW,
                       data=content://com.dshago.fileprovider/kernel_cache/<pkg>-<ver>.apk,
                       type=application/vnd.android.package-archive, FLAG_GRANT_READ_URI_PERMISSION)
                      └─ Activity startActivity(系统安装器)；用户装完返回 onResume：
                           verifyUserInstall()：versionCmp(已装 versionName, 清单 version)==0
                             ├─ 是 → markInstalled（写 kernel.browser.package + ChromiumProvisioner.prepareSync）
                             │        UI：安装成功，重新打开 App 生效
                             └─ 否 → 未装上/取消 → 琥珀色「尚未完成安装」；装了别的版本 → 红色 + 失败原文
```

关键日志（`logcat -s dshago`，均可 grep `[kernel]`）：
`intent action=… use_root=… force_no_root=…` → `安装按钮文案=…` → `安装路径 root=…（forceNoRoot=… useRoot=… rootCached=…）`
→ `未知来源未授权（API 28）→ 跳 ACTION_MANAGE_UNKNOWN_APP_SOURCES` → `已跳转未知来源设置 action=android.settings.MANAGE_UNKNOWN_APP_SOURCES data=package:com.dshago`
→ `未知来源已授权 → 自动继续打开系统安装器` → `已打开系统安装器 apk=… action=android.intent.action.VIEW data=content://com.dshago.fileprovider/kernel_cache/…`
→ `user-install verify ok=true installed=…` → `已记录内核包名 …`

`apply` 在各分支的返回（供控制接口/自动化解析）：
`ok / version / installed / error / relaunchNeeded` + `needsUserInstall / requiresUnknownSourcesPermission / apkPath / installerIntent / manifest`。

---

## 3. 产品口径（本次新增，已落到代码）

- **默认完全按无 root**：UI 不主动提 root、不引导；按钮只有「安装内核更新（系统安装器）」
  或 **root 已缓存时**「安装内核更新（静默安装）」；页面描述写「安装方式：系统安装器（若已授权则静默安装）」。
- 用户可见的所有 stage/result 文案（`onProgress`、`stageView`、`resultView`、`text()`）**不含 "root"/"无 root"**；
  root、`forceNoRoot`、`useRoot`、`rootCached`、`pm install` 命令只出现在 `Log.i(TAG=…"dshago")` 与错误原文里。
- **不弹 su**：UI 路径 `useRoot=false`，从不调用 `RootBootstrap.ensure`；只有 agent 自动化入口
  `--ez use_root true`（文件头有注释说明）才会尝试一次 su 授权，UI 永不传它。
- `force_no_root` 开关（`DSHAGO_FORCE_NO_ROOT=1` / `-Ddshago.forceNoRoot=1` / prefs）仅用于验证分支，不在 UI 暴露。

---

## 4. 构建结果

```
BUILD_DIR=/home/sfghhb/apkbuild-kernel OUT_APK=/home/sfghhb/apkbuild-kernel/com.dshago.apk \
  bash scripts/manual-build.sh          # exit 0
```

| 项 | 值 |
| --- | --- |
| APK | `/home/sfghhb/apkbuild-kernel/com.dshago.apk` |
| 大小 / sha256 | 261,946,322 B（≈249.8 MiB，主要是 assets 里的 runtime）／`7ff5c9407bbda3e4181c1eca4aabbbe225b018f6b626b0a1ae87da8074ede837` |
| 签名 | `apksigner verify` → Verifies；v3 scheme=true（v1/v2=false，与本仓库既有手工构建一致）；keystore `/home/sfghhb/dshago.keystore` |
| kotlinc | 仅 2 条警告：`Intent.ACTION_INSTALL_PACKAGE` deprecated（**故意的兜底分支**）、`UpdateActivity` inline 提示（既有） |
| classes.dex | 2,284,532 B |
| 其它 | aapt2 compile/link、javac R.java、d8、组包（含 `lib/arm64-v8a/libzstddsh.so` STORED）全部通过 |

---

## 5. 静态校验（编译产物 + 源码）

**A. FileProvider 注册（`aapt2 dump xmltree --file AndroidManifest.xml <apk>`，编译后的真实清单）**

```
E: provider (line=103)
  A: android:name = ".KernelFileProvider"
  A: android:exported = false
  A: android:authorities = "com.dshago.fileprovider"
  A: android:grantUriPermissions = true
  E: meta-data
    A: android:name = "android.support.FILE_PROVIDER_PATHS"
    A: android:resource = @0x7f040001
A: android:name = "android.permission.REQUEST_INSTALL_PACKAGES"   # 第 36 行
resource 0x7f040001 xml/file_paths  (file) res/xml/file_paths.xml type=XML
  E: cache-path  name="kernel_cache" path="kernel/"
  E: files-path  name="kernel_files" path="."
```

> ⚠️ **authority 用的是字面量 `com.dshago.fileprovider`，不是 `${applicationId}.fileprovider`**：
> 手工链的 aapt2 **不展开占位符**（实测 dump 出来是 `(Raw: "${applicationId}.fileprovider")`），
> 而本工程 `package`/`applicationId`/`namespace` 均为 `com.dshago`，二者等价。
> 代码侧 `KernelUpdater.providerAuthority()` 先读 `ProviderInfo.authority`（真实注册值），
> 读不到才回落 `packageName + ".fileprovider"`，将来换成 Gradle 构建/改 applicationId 也不会失配。

**B. Intent 代码（源码 grep，KernelUpdater.kt）**

| 检查点 | 结果 |
| --- | --- |
| `FileProvider.getUriForFile` 等价调用 | `KernelUpdater.kt:195 KernelFileProvider.getUriForFile(ctx, providerAuthority(ctx), apk)` |
| `ACTION_VIEW` + APK MIME | L196–198 `Intent(ACTION_VIEW).setDataAndType(uri, "application/vnd.android.package-archive")` |
| `FLAG_GRANT_READ_URI_PERMISSION` | L198（主路径）、L203（`ACTION_INSTALL_PACKAGE` 兜底 + `FLAG_ACTIVITY_NEW_TASK` + `EXTRA_RETURN_RESULT`） |
| 兜底逻辑 | L199 `queryIntentActivities(view)` 为空时才用 `ACTION_INSTALL_PACKAGE` |
| `ACTION_MANAGE_UNKNOWN_APP_SOURCES` | L184 `Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES` + `Uri.parse("package:<pkg>")`（<API 26 回落 `ACTION_SECURITY_SETTINGS`） |
| `canRequestPackageInstalls` | L177–178 `SDK<26 \|\| pm.canRequestPackageInstalls()` |

**C. 无 root 分支（源码/产物）**

- 决策式（KernelUpdater.kt:356–358）：`rootReady = !forceNoRoot(ctx) && (hasRootCached(ctx) || (useRoot && ensure(ctx, true)))`；
  UI 恒 `useRoot=false`（KernelActivity.kt:374），故 **UI 路径不会调 su**。
- 静默分支改用状态机入口 `RootBootstrap.runAsRootOut`（L392/L403）；无 root 分支不再返回「需要 root」类错误。
- APK 内 dex 字符串池（python 解出 33,053 条 UTF-8 串）确认新代码已进包：
  `Lcom/dshago/KernelFileProvider;`、`getUriForFile`、`openFile`、`loadRoots`、`providerInfo`、`.fileprovider`、
  `installerIntent`、`verifyUserInstall`、`canInstallPackages`、`unknownSourcesIntent`、`providerAuthority`、
  `forceNoRoot`、`setForceNoRoot`、`launchSystemInstaller`、`launchUnknownSourcesSettings`、
  `resumePendingUserInstall`、`verifyAfterUserInstall`、`modeLabel`、`silentPathAvailable`、
  `android.support.FILE_PROVIDER_PATHS`、`正在准备系统安装器`、`正在静默安装`、`系统安装器`、`静默安装`。
- 文案审计（脚本扫 `text()`/`stageView`/`resultView`/`onProgress`/`ApplyResult.error` 全部字面量）：
  **0 处含 root / 无 root**；两个源文件里出现的 `root` 全部是标识符（变量/API 名）或 `Log.` 诊断行。
  （APK 里其它含「无 root」的串来自并行任务的 `PermissionGate`/`UpdateActivity`/`ChromiumProvisioner` 日志，非本 task 范围。）
- `grep 'RootBootstrap.su(' KernelActivity.kt` → 已无（旧门禁删除）；KernelActivity 对 `RootBootstrap`
  只剩 `hasRootCached`（读 prefs，零 su）。

**D. 改动范围**：`git diff --stat` 仅 3 个受控文件（454 插入 / 44 删除）+ 2 个新增文件；未 commit。

---

## 6. 真机验收建议（lead 执行）

无 root 场景无法在已 root 设备上「撤掉 root」精确模拟，所以提供两条路：

1. **强制无 root 分支**（不改系统、立刻见效）：
```bash
adb shell am force-stop com.dshago
adb shell am start -n com.dshago/.KernelActivity \
  --es action kernel_apply --es manifest_url http://127.0.0.1:18080/manifest.json \
  --ez force true --ez force_no_root true
adb logcat -s dshago | grep '\[kernel\]'
```
   预期：`安装路径 root=false（forceNoRoot=true …）` → 先 `已跳转未知来源设置 …`（若未授权）→
   授权返回后 `未知来源已授权 → 自动继续打开系统安装器` → `已打开系统安装器 … data=content://com.dshago.fileprovider/kernel_cache/…`
   → 系统安装器显示 APK 名并完成安装 → 返回本页 `user-install verify ok=true` + `已记录内核包名 …`。
   验完把开关关掉：`--ez force_no_root false`（否则此后一直走系统安装器）。
2. **真实无 root 设备**（云手机）：直接安装本 APK，未授予 root → 按钮文案应为「系统安装器」，
   全程无 su 弹框（`adb logcat -s dshago | grep '\[root\] su#'` 应为空）。
3. 运行期确认 provider 真的注册了：`adb shell dumpsys package com.dshago | grep -A3 -i fileprovider`
   （应看到 `com.dshago.fileprovider`）；`content read --uri content://com.dshago.fileprovider/...`
   从 shell 读**应当**失败（exported=false、只授予安装器），这是预期安全行为。
4. 静默路径回归：root 已 GRANTED（先授权一次）后点安装 → 按钮文案「静默安装」，日志 `[kernel] 安装路径 root=true`，
   不弹系统安装器，`[kernel] 静默安装（root 缓存命中）：pm install …`。

---

## 7. 风险 / 未验证项 / 后续

1. **未做真机安装验证**（按要求）：FileProvider 读 URI、系统安装器 MIME/action、未知来源跳转回来的
   自动续跑、装后版本比对都只做了静态校验 + 代码审查；第 6 节给了 lead 的验收脚本。
2. **`ACTION_INSTALL_PACKAGE` 已 deprecated**（编译警告）：仅是 `ACTION_VIEW` 解析不到安装器时的兜底，
   保留但不会优先走。
3. **挂起状态是进程内的**（`pendingManifest/pendingApkPath`）：若在设置页/安装器期间 App 进程被杀，
   自动续跑丢失；已下载且校验过的 APK 仍在 `cacheDir/kernel/`，用户再点一次会**复用不重下**。
   若后续要求更强（跨进程恢复），可把这 3 个字段持久化到 prefs。
4. **控制接口路径（`UpdateControlServer.applyKernel`）无法代开系统安装器**：后台服务起 Activity 受
   后台启动限制，且不在本 task 范围；无 root 时它现在会返回 `ok=false` + error
   「已下载并校验内核包（…），请在弹出的系统安装器里确认安装…」而不是旧文案「需要 root」。
   如需在控制接口暴露 `needsUserInstall` 并引导用户打开 `KernelActivity`，建议另开小任务。
5. **新增 `KernelFileProvider.kt` 在 task-26 字面 writeScopes 之外**：本工程无 androidx，
   没有它就无法用 `FileProvider.getUriForFile`（`file://` 在 API 24+ 会抛 FileUriExposedException）。
   该文件是自包含新文件，不与并行任务重叠；如不认可可单独回退（同时需回退 provider 注册与无 root 分支）。
6. **`prepareSync` 的既有语义被复用**：装成功后调 `ChromiumProvisioner.prepareSync(ctx)`，
   它在未缓存 root 时直接跳过（不 spawn su），所以无 root 安装完成后不会弹授权框。
