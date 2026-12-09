# 权限层说明（PERMISSIONS）

本 APK 的「按需申请全部权限」权限层。所有权限申请都**按 Android 版本（`Build.VERSION.SDK_INT`）判断**，
低版本安全跳过，绝不因 API 不存在而崩溃。优先 root 静默授予，无 root 才回退 Intent 跳转 / 运行时申请。

目标机为 **Android 10（API 29）**，此路径已实测；其余版本仅代码适配，**未实测**。

## 0. 版本矩阵（实现依据）

| 权限/能力 | API < 30 | API 30–32 | API 33 | API 34+ |
|---|---|---|---|---|
| 存储读 | READ_EXTERNAL_STORAGE | 同左 | 同左 | 同左 |
| 存储写 | WRITE_EXTERNAL_STORAGE | 同左 | 同左 | 同左 |
| 全文件 | ❌ 无此权限（走旧模型） | MANAGE_EXTERNAL_STORAGE + isExternalStorageManager() | 同左 | 同左 |
| 通知 | 默认有（无需申请） | 同左 | POST_NOTIFICATIONS 运行时申请 | 同左 |
| 前台服务 | FOREGROUND_SERVICE | 同左 | 同左 | 加 FOREGROUND_SERVICE_DATA_SYNC |
| 悬浮窗 | SYSTEM_ALERT_WINDOW | 同左 | 同左 | 同左 |
| 电池优化 | REQUEST_IGNORE_BATTERY_OPTIMIZATIONS | 同左 | 同左 | 同左 |
| 开机自启 | RECEIVE_BOOT_COMPLETED | 同左 | 同左 | 同左 |
| 无障碍 | BIND_ACCESSIBILITY_SERVICE | 同左 | 同左 | 同左 |

代码实现要点（对应 `PermissionGate.kt` / `FloatingTerminalService.kt`）：

- 每个能力申请前用 `Build.VERSION.SDK_INT >= Build.VERSION_CODES.XXX` 判断，低版本安全跳过。
- 通知：`SDK_INT >= 33` 才申请 `POST_NOTIFICATIONS`；`< 33` 直接视为已授予。
- 全文件：`SDK_INT >= 30` 才用 `Environment.isExternalStorageManager()` /
  `ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION`；`< 30` 走旧存储权限。
- 前台服务类型：`SDK_INT >= 34` 才在启动时显式传 `FOREGROUND_SERVICE_TYPE_DATA_SYNC`
  （Manifest 里 `foregroundServiceType="dataSync"` 属性自 API 29 起存在，dataSync 值自 API 29 起存在，
  低版本声明无害，实测不崩）。

## 1. 各权限用途与申请方式

> 说明：root 静默授予走 `RootBootstrap.su()`（`Runtime.getRuntime().exec(arrayOf("su","-c",cmd))`）。
> 无 root 时走 `Intent` 跳系统设置页，或 `Activity.requestPermissions()`（运行时权限）。

| 权限 | 用途 | root 静默 | 无 root 回退 | 被拒后的降级 |
|---|---|---|---|---|
| READ_EXTERNAL_STORAGE | 读取外部存储（旧存储模型） | `pm grant` | `requestPermissions()` | 只读能力受限，不影响启动 |
| WRITE_EXTERNAL_STORAGE | 写外部存储（旧存储模型） | `pm grant` | `requestPermissions()` | 写能力受限，日志落盘改用私有目录 |
| MANAGE_EXTERNAL_STORAGE（30+） | 全文件访问（Android 11+） | `appops set MANAGE_EXTERNAL_STORAGE allow` | `ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION` | <30 无此权限，走旧存储模型 |
| POST_NOTIFICATIONS（33+） | 发通知（含前台服务常驻通知） | `pm grant` + `appops set POST_NOTIFICATION allow` | `requestPermissions()` | <33 默认已授予；33+ 被拒则无通知，前台服务仍可运行 |
| SYSTEM_ALERT_WINDOW | 悬浮窗 | `appops set SYSTEM_ALERT_WINDOW allow` | `ACTION_MANAGE_OVERLAY_PERMISSION` | 悬浮窗服务启动前检查，无权限直接停服 |
| FOREGROUND_SERVICE | 前台服务 | 无需（系统权限，安装即得） | 同左 | 无法常驻后台 |
| FOREGROUND_SERVICE_DATA_SYNC（34+） | dataSync 类型前台服务 | 无需（安装即得） | 同左 | <34 无此权限；34+ 缺省会抛异常，已按版本分派 |
| REQUEST_IGNORE_BATTERY_OPTIMIZATIONS | 后台不受限 | `cmd deviceidle whitelist +com.dshago` | `ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` | 可能被系统省电策略杀后台 |
| QUERY_ALL_PACKAGES | 探测 Chromium/Shizuku 等包 | 无需（安装即得） | 同左 | 无法探测其它包 |
| BIND_ACCESSIBILITY_SERVICE | 无障碍服务绑定 | `settings put secure enabled_accessibility_services ...` | `ACTION_ACCESSIBILITY_SETTINGS` | 无障碍能力不可用，自动确认弹窗失效 |
| RECEIVE_BOOT_COMPLETED | 开机自启 | 无需（安装即得） | 同左 | 开机不自启，需手动打开 |

## 2. 无障碍服务安全说明

- `DshAccessibilityService` 仅声明「可读取窗口内容 + 上报 view id」，`onAccessibilityEvent` **默认为空实现**：
  不自动点击、不自动授权、不读取敏感内容。
- 配置见 `app/src/main/res/xml/accessibility_service_config.xml`；服务在 Manifest 里声明
  `android:permission="android.permission.BIND_ACCESSIBILITY_SERVICE"`（仅系统可绑定）。
- 用户可在「设置 → 无障碍」随时关闭；关闭后 `DshAccessibilityService.enabled` 立即置 false。
- 若未来需要「自动确认弹窗」，应在 `onAccessibilityEvent` 里按 `packageName`/`className` 白名单匹配后再动作。

## 3. 悬浮窗安全说明

- `FloatingTerminalService` 启动前先检查 `Settings.canDrawOverlays()`，无权限直接停服，不崩溃。
- 悬浮窗使用 `TYPE_APPLICATION_OVERLAY`（API 26+，本项目 minSdk 29 安全）。
- 悬浮按钮仅「拖动 + 点开跳转 MainActivity」，无其它能力。

## 4. 开机自启

- `BootReceiver` 收到 `BOOT_COMPLETED` / `QUICKBOOT_POWERON` 后，依次：
  1. `RootBootstrap.init(context)` —— 重建工作目录、授予存储、加电池白名单；
  2. `PermissionGate.init(context)` —— 开机后重跑一遍权限，补回被系统回收的授权；
  3. `RootNodeLauncher.ensure(context)` —— 拉起 Node 守护进程。
- 每步独立 `runCatching`，任何一步失败不影响其余步骤。

## 5. 未实测项

- 目标机为 Android 10（API 29），已验证：安装、启动、root 静默授权（存储/无障碍/悬浮窗/电池白名单）、
  无障碍服务注册。**API 30–32 / 33 / 34 的分支仅代码适配，未实测**，属预期。
- 无 root 的 Intent 跳转 / `requestPermissions` 回退路径在本机（root 可用）未走到，未实测。
