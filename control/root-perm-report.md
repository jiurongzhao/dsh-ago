# 根治 su 弹框 + 权限状态机 + 按需权限接线（task-25 / task-27）

最终口径：**默认当成没有 root**——启动/resume/后台 0 su、0 权限申请、0 探测；只在用户/智能体
明确触发的操作里按需弹一次；拒绝下次触发再问；深控无 root 自动降级、不提示用户。
**用户可见零 root 文案/入口**：App 不主动提 root、不引导、不检查、不弹；只有用户自己说起 root 时才解释/尝试。
日期：2026-12-10 · 作者：root-perm（Agent Teams）· 不 commit、不装真机。

---

## 0. 结论

1. **启动 / resume / 后台：不初始化 root、不调 su、不申请权限、不探测。** `RootBootstrap.init` /
   `PermissionGate.init` 已从 `InitActivity` / `MainActivity` / `BootReceiver` 删除；`MainActivity`
   启动期的 `ChromiumProvisioner.prepareSync/ensure` 也已移除；`RootNodeLauncher.launch`（后台 5s
   监控线程每轮都调）与 root 完全解耦。
2. **只有用户触发的操作会申请**：`PermissionGate.require/requireSpecial` 是唯一入口，全部调用点都在
   用户手势/按钮回调里（见 §5）。**不触发就永远没有弹窗。**
3. **拒绝不封死**：`perm.<name>.attempted` 只做「一次触发动作内防连弹」，系统框结果返回或进入新前台
   流程即清 → 下次再触发会再弹一次。
4. **root 三态**（UNKNOWN 默认 / GRANTED / DENIED）：成功即缓存并复用；GRANTED 下操作失败（被撤销）
   → 恢复 UNKNOWN，不探测、不立即重试；下次触发再试。
5. **深控（cgroup 等）无 root 自动降级**：App 把 `DSHAGO_ROOT_STATE` 经 env 传给 `server/start.js`，
   非 GRANTED 时 cgroup attach 直接跳过并写 `[deep] cgroup skipped: root not granted`，不提示用户。
6. **用户可见零 root 文案/入口**：启动页已**移除「重试 root 授权」按钮**及全部 root toast/文案；
   全 App 用户可见字符串（`text=`/`toast()`/`setText()`/`strings.xml`）**零 root/超级用户/Magisk 字样**
   （唯一例外是 task-26 的 `KernelActivity` 无 root 安装流程，不属本任务写范围、未改动）。
   内部三态与触发式逻辑**完整保留**，只是不再有任何用户可见的 root 入口。

> **一次 su 调用 ≠ 一次 Magisk 弹框**：Magisk 记住 uid 后，后续 su 不再弹框。下文「su 次数」=
> `logcat -s dshago | grep '\[root\] su#'` 的 spawn 行数，「弹框」才是用户看到的次数。

---

## 1. 改动清单

### 1.1 task-25（启动期根治，7 个 App 文件）

| 文件 | 改动 |
| --- | --- |
| [RootBootstrap.kt](</home/sfghhb/work/dsh-ago/app/src/main/java/com/dshago/RootBootstrap.kt>) | 三态状态机（`State` / `state()` L129 / `ensure` L250 / `noteSuSuccess` L209 / `invalidate` L307）+ 单次 su 合并脚本（`buildEnsureScript` L379）+ `[root] su#n` 日志（`suExec` L179）+ 触发式入口（`runAsRoot` L330 / `runAsRootOut` L344 / `retryRoot` L296）+ `cachedStateName` L171（只读缓存传 env） |
| [PermissionGate.kt](</home/sfghhb/work/dsh-ago/app/src/main/java/com/dshago/PermissionGate.kt>) | 触发式权限层：`onFlowStart` L74（零申请/零 su）、`require` L99、`requireSpecial` L107、`onRequestResult` L141、`isGranted` L176、`requestRuntime` L218、`grantSpecial` L242 |
| [RootNodeLauncher.kt](</home/sfghhb/work/dsh-ago/app/src/main/java/com/dshago/RootNodeLauncher.kt>) | `launch` L83 与 root 解耦（后台 0 su）；显式入口 `launchWithRoot` L114；`hasRoot(ctx)` L56 读缓存；root 路径 su 收敛为 3 次且全走状态机（`launchRoot` L177）；**env 传 `DSHAGO_ROOT_STATE`**（L217 su 路径 / L274 ProcessBuilder 路径） |
| [InitActivity.kt](</home/sfghhb/work/dsh-ago/app/src/main/java/com/dshago/InitActivity.kt>) | 删 `RootBootstrap.init` → `onFlowStart`；**产品口径收紧后已删除「重试 root 授权」按钮与 `retryRoot()` 方法**（无任何 root 入口/文案）；按钮只剩 复制启动命令 / 打开容器终端 / 开启悬浮终端 / 启用无障碍服务 / 忽略电池优化 / 重试；`onResume`/`onRequestPermissionsResult` 转发 |
| [MainActivity.kt](</home/sfghhb/work/dsh-ago/app/src/main/java/com/dshago/MainActivity.kt>) | 删 root/权限 init 与启动期 Chromium 预置；改 `onFlowStart` |
| [BootReceiver.kt](</home/sfghhb/work/dsh-ago/app/src/main/java/com/dshago/BootReceiver.kt>) | 开机只做 `onFlowStart` + 启动前台服务 |
| [ChromiumProvisioner.kt](</home/sfghhb/work/dsh-ago/app/src/main/java/com/dshago/ChromiumProvisioner.kt>) ⚠️scope 外最小改动（lead 已确认保留） | `prepareSync` L76 / `ensure` L151 加 GRANTED 门禁，未 GRANTED 不 spawn su；静默预置/`pm install` 走 `runAsRoot*` |

### 1.2 task-27（按需接线 + 深控降级）

| 文件 | 改动 |
| --- | --- |
| [FloatingTerminalService.kt](</home/sfghhb/work/dsh-ago/app/src/main/java/com/dshago/FloatingTerminalService.kt>) | 用户打开悬浮终端时按需申请悬浮窗：`start()` L153-155 与 `onStartCommand` L44 都走 `PermissionGate.requireSpecial(Need.OVERLAY)`；缺权限 → 提示/跳设置页后本次停服（不卡死） |
| [InitActivity.kt](</home/sfghhb/work/dsh-ago/app/src/main/java/com/dshago/InitActivity.kt>) | 新增三个**用户触发**入口：`enableFloatingTerminal` L280（OVERLAY + 33+ NOTIFICATIONS）、`enableAccessibility` L292（ACCESSIBILITY）、`requestBatteryWhitelist` L299（BATTERY） |
| [UpdateActivity.kt](</home/sfghhb/work/dsh-ago/app/src/main/java/com/dshago/UpdateActivity.kt>) | `doApply` L345-356：「开始更新」前 `require(Need.STORAGE)`（读写运行环境文件的操作）；新增 `onRequestPermissionsResult` L470 / `onResume` L480 转发 |
| [server/start.js](</home/sfghhb/work/dsh-ago/server/start.js>) | **本次无需改动**：task-23（app-membrane）已落地该契约（L444-453 读 `DSHAGO_ROOT_STATE`，L756-761 非 GRANTED 跳过 cgroup 并写日志）。我只补了 App 侧 env 传递 |

`KernelActivity.kt` 未改：它正被 task-26（kernel-noroot，in_progress）占用；内核安装的 root 需求它已有
明确提示（「需要 root 才能静默安装内核…」），存储/未知来源安装由 task-26 处理。

---

## 2. 零启动请求（静态审计，可复现）

```
$ cd app/src/main/java/com/dshago
$ grep -n "PermissionGate\.\|RootBootstrap\." InitActivity.kt MainActivity.kt BootReceiver.kt
InitActivity.kt:46:   PermissionGate.onFlowStart(this)              # 惰性：清标记 + attach ctx
InitActivity.kt:255:  RootBootstrap.retryRoot(this)                 # 只在「重试 root 授权」按钮回调
InitActivity.kt:275+: onRequestResult / onFlowStart 转发（无申请逻辑）
MainActivity.kt:61/67: PermissionGate.onFlowStart(this)             # onCreate + onResume
MainActivity.kt:77:    PermissionGate.onRequestResult(this, requestCode)
BootReceiver.kt:30:    PermissionGate.onFlowStart(context)

$ grep -rn "PermissionGate.require" app/src/main/java/com/dshago/*.kt | grep -v PermissionGate.kt
FloatingTerminalService.kt:44   (onStartCommand：服务由用户按钮启动)
FloatingTerminalService.kt:155  (start(ctx)：用户/桥显式打开悬浮终端)
InitActivity.kt:281/286/293/300 (三个按钮回调)
UpdateActivity.kt:350           (「开始更新」按钮回调)
```

- `onFlowStart` 只做 `attach(ctx)` + 清 `perm.*.attempted` + 重置本次触发的去重窗口：不读 root、不 spawn
  进程、不申请权限。
- `RootNodeLauncher.launch`（MainActivity 与 `DshServerService` 监控线程每 5s 调用）：私有 runtime 存在 →
  App-uid `ProcessBuilder`（0 su）；缺失 → 无 root 路径（0 su）。函数内无 `hasRootCached/ensure/su`。
- `RootNodeLauncher` 启动 node 时读一次 root **缓存**（`cachedStateName`，只为传 env）——这是唯一被
  lead 授权的例外：**纯 prefs 读取，0 su、0 弹窗、不探测**，用于深控自动降级。
- 其余 root 调用点（`FirstRunInitializer.syncToRoot/syncToSdcard`）是死代码（`stagedToRoot=false` 恒定，
  无调用方），不可达。

**结论：冷启动 su 调用点 = 0，权限申请点 = 0。**

---

## 3. 三态状态机

```
                       用户/agent 触发「需要 root 的操作」
   ┌─────────────┐   ──────────────────────────────────────────────┐
   │  UNKNOWN    │                                                 ▼
   │ （默认值）  │                        尝试 1 次 su（合并脚本，最多弹 1 次授权框）
   └─────────────┘                                        │              │
          ▲                                           成功 │              │ 失败/被拒
          │  GRANTED 下操作 su 失败                        ▼              ▼
          │  （疑似被撤销）→ 恢复 UNKNOWN          ┌─────────────┐  ┌─────────────┐
          └────────────────────────────────────────│   GRANTED   │  │   DENIED    │
                     不探测、不立即重试             └─────────────┘  └─────────────┘
                                                    后续 root 操作     下次触发该操作
                                                    直接用缓存、不再弹   再尝试 1 次（不封死）
```

| 迁移 | 触发条件 | 代码 |
| --- | --- | --- |
| UNKNOWN → GRANTED | 触发的操作里合并脚本成功（marker），或任意 `su` 退出码 0 | `markGranted`（`ensure` 成功 / `noteSuSuccess`） |
| UNKNOWN → DENIED | 触发的操作里合并脚本失败/被拒（无 marker） | `markDenied`（`ensure` 失败） |
| DENIED → GRANTED | 下次触发再试一次并成功 | 同上 |
| GRANTED → UNKNOWN | GRANTED 下 su 失败（=被撤销）→ `invalidate` | `markUnknown` L438（`runAsRoot`/`runAsRootOut` 调用 L307） |
| 任何 → UNKNOWN | 旧版只有 `root.done` 时迁移默认 | `state()` L129 |

持久化（`dshago_root`）：`root.state`（权威）、`root.done`（GRANTED 镜像）、`root.schema`(=2)、
`root.at`（上次成功时间）、`root.deniedAt`、`root.failedAt`。写内存态只发生在 3 个 `mark*` 函数里。

---

## 4. su 次数矩阵

### A. 有 root

| 场景 | su 次数 | Magisk 弹框 |
| --- | --- | --- |
| 冷启动 / 二次冷启动 / 后台监控 | **0** | 0 |
| 首次触发 root 操作（重试 root / 内核安装 / 用 root 部署 node） | **1–2**（ensure 1 + 操作 1；单条命令操作=1） | **1** |
| GRANTED 后再触发 root 操作 | 每操作 1（ensure 命中缓存 0 次） | **0** |
| GRANTED 下操作失败（被撤销） | **1**（失败即止，不重试） | 0～1 |
| 撤销后下次再触发 | 1（ensure 再试）；成功恢复 GRANTED | 1 |
| 拒绝后同一触发动作内再触发 | 0（30s 动作内去重窗口） | 0 |
| 触发运行时权限（存储/通知） | 0（GRANTED 时 1 次静默 `pm grant`） | 0 |
| 触发特殊权限（悬浮窗/全文件/电池/无障碍） | GRANTED：1（静默 `appops`/`settings put`）；未 GRANTED：先 ensure 1 + 操作 1 | 0 / 首次 1 |

### B. 无 root

| 场景 | su 次数 | 弹框 |
| --- | --- | --- |
| 冷启动 / resume / 后台 | **0** | 0 |
| 首次触发 root 操作 | 1（无 su 二进制时 `IOException` **立即**失败，不卡 15–30s） | 有 Magisk 时 1，否则 0 |
| 同一触发动作内再触发 | 0（去重窗口，只提示） | 0 |
| 下次触发（新动作） | 1 | 同上 |
| 触发运行时权限（如「开始更新」的存储） | 0 | 系统框 1 次 |
| 触发特殊权限（悬浮窗/无障碍/电池） | 1（root 静默尝试失败） | 0（直接设置页 + Toast） |

---

## 5. 触发点矩阵（全部已接线）

| 用户/agent 操作（入口） | 需要 | 调用点 | 缺失时行为 | 拒绝/取消后再触发 |
| --- | --- | --- | --- | --- |
| ~~启动页「重试 root 授权」按钮~~ | root | **已按最终口径移除**：`RootBootstrap.retryRoot` 保留为内部 API，但**无任何用户可见入口**（用户自己说起 root 时才由 agent/调试调用） | — | — |
| 启动页「开启悬浮终端」按钮 | OVERLAY（+33+ NOTIFICATIONS） | `require(Need.OVERLAY)` L281 → `FloatingTerminalService.start` L153（内部再兜底 `requireSpecial`） | 首次只跳「显示在其他应用上层」设置页 + Toast，不启动 | 授权后再点一次即开启；被拒则下次再跳 |
| 直接 start 悬浮服务（桥/其它调用方） | OVERLAY | `onStartCommand` L44 `requireSpecial(Need.OVERLAY)` | 同上；本次 `stopSelf()`，不崩 | 下次再触发再弹 |
| 启动页「启用无障碍服务」按钮 | ACCESSIBILITY | `require(Need.ACCESSIBILITY)` L293 | GRANTED：静默 `settings put`（合并服务列表）；否则跳无障碍设置页 + Toast | 再点 → 再跳一次 |
| 启动页「忽略电池优化（保活）」按钮 | BATTERY | `require(Need.BATTERY)` L300 | GRANTED：`cmd deviceidle whitelist +pkg`；否则跳电池优化页 + Toast | 再点 → 再跳一次 |
| 更新页「开始更新」（读写运行环境文件） | STORAGE | `require(Need.STORAGE)` L350 | 首次弹系统框一次（GRANTED 时静默 `pm grant`），并提示「授权后再点一次」 | `onRequestPermissionsResult` 清 attempted → 下次再点可再弹 |
| 用 root 部署 node（老部署显式入口） | root | `RootNodeLauncher.launchWithRoot` L114 | 失败返回 false + 日志（默认走 App-uid 路径） | 再次调用 → 再试 |
| 内核安装（`KernelActivity.doApply`，task-26 范围） | root | 现有 `RootBootstrap.su("id")` + 明确文案（成功会自动置 GRANTED） | 「需要 root 才能静默安装内核…」 | 再点 → 再试 |
| 33+ 内核/运行环境更新的通知可见性 | NOTIFICATIONS | 与悬浮终端同一入口（前台服务通知） | 只影响通知可见，不影响功能 | 下次触发可再弹 |

**未接线项（保留默认无提示）**：`DshServerService` 的前台服务通知不是用户触发的操作，按口径**不申请**
（33+ 缺 POST_NOTIFICATIONS 时服务照常运行，只是通知不可见）。

---

## 6. 深控无 root 自动降级（env 契约）

- **App 侧（本次新增）**：启动 node 的两条路径都把 root 缓存状态传下去——
  - App-uid 路径：`RootNodeLauncher.startFrom` → `env["DSHAGO_ROOT_STATE"]`（L274）；
  - root 路径：`launchRoot` 的 su 命令行内联 env（L217）。
  取值来自 `RootBootstrap.cachedStateName(ctx)`（L171）= `GRANTED|DENIED|UNKNOWN`，**只读 prefs，0 su**。
- **start.js 侧（task-23 已实现，本次未改）**：L452-453 读 env → `ROOT_GRANTED`；
  L756-761：`if (ROOT_GRANTED && pid) attachDeepCgroup(pid); else console.log('[deep] cgroup skipped: root not granted (DSHAGO_ROOT_STATE=…)')`，
  并打印 `[deep] ptrace/FUSE skipped: not integrated`；启动摘要里 `cgroup=skip(root 未授予)`。
- **不依赖 root 的部分照常**：LD_PRELOAD 只按「产物是否存在」注入（L661 `[deep] preload skipped: artifact missing`），
  不受 root 状态影响；膜（audit/generic）、Node PM（pro 档）同样与 root 无关。
- **已知缺口（需 lead 指派，不在本任务写范围）**：rlimit（nofile/nproc/as）目前由 `deep-cgroup.sh`
  在 cgroup attach 同一条路径里施加，非 GRANTED 时被一起跳过。若希望「无 root 也保留 rlimit」，
  需要 task-22 的 `deep-cgroup.sh` 增一个只做 `prlimit` 的子命令（同 uid 降低上限不需要 root），
  再由 start.js 在非 GRANTED 分支调用。本报告如实标注，未自行改他人文件。
- **生效前提**：运行中的 node 用的 runtime 需重新打包（`scripts/pack-runtime.sh`）才会带上改过的
  `server/start.js`；App 侧 APK 已含 env 传递。

---

## 7. 单次 su 合并脚本（一次 `su -c`）

`setenforce 0` → `mkdir -p /data/local/tmp/dsh-ago; chmod 777` → `pm grant READ/WRITE_EXTERNAL_STORAGE`
→（API30+）`appops set MANAGE_EXTERNAL_STORAGE allow` →（API33+）`pm grant POST_NOTIFICATIONS` +
`appops set POST_NOTIFICATION allow` → `appops set SYSTEM_ALERT_WINDOW allow` →
`cmd deviceidle whitelist +pkg` → **无障碍合并写入**（不覆盖系统/其它 App）→
`settings put secure accessibility_enabled 1` → `echo __DSH_ROOT_OK__`。
判定 = 输出里是否有 marker；每条命令独立 `2>/dev/null` 容错。
日志：`[root] su#<n>: <cmd>`、`[root] ensure: GRANTED 缓存命中（不调用 su）`、
`[root] ensure: 尝试 1 次 su（state=UNKNOWN, …）`、`[root] invalidate: GRANTED→UNKNOWN（…）`。

---

## 8. 验证记录（容器内可复现）

1. **构建**（改动全部落地后）：`BUILD_DIR=/home/sfghhb/apkbuild-rootperm OUT_APK=…/com.dshago.apk bash scripts/manual-build.sh`
   → `exit 0`，8 步全过，仅 1 条与本任务无关的 kotlinc 警告。
   产物 `261,946,322 B`；`sha256 807b3b938a08bfef35f17ca33c82086127b97f96bbb286add4c0f3eff4727e2c`；
   APK Signature Scheme v3 verified。
2. **合并脚本语法**：API 29 / API 33 两形态落盘后 `sh -n` + `bash -n` 均 OK。
3. **无障碍合并真跑**（假 `settings/pm/appops/cmd/setenforce` shim）：4 种初始态（未设置 / `null` /
   `com.other/.SomeService` / 已含本组件）结果正确且都输出 marker；`com.other` 的服务不被覆盖。
4. **start.js**：`node --check` OK；契约与守卫见 §6（L452-453 / L756-761）。
5. **零启动请求审计**：见 §2（启动入口只有 `onFlowStart`；所有 `require` 都在按钮/服务回调里）。
6. **用户可见零 root 文案审计**：
   ```
   $ grep -rn 'text = "\|toast("\|setText(\|strings.xml' app/src/main | grep -i 'root\|超级用户\|Magisk'
   → 仅命中 KernelActivity.kt:413/415/475（task-26 的「无 root 安装」流程，本任务未改）
     与 res/values*/strings.xml（0 命中）
   $ grep -n 'root' InitActivity.kt
   → 仅内部注释（无 UI 文案、无按钮）
   ```
7. 未做：真机（本任务不装真机，由 lead 验）。

---

## 9. 真机待验项

1. **冷启动 0 su**：`logcat -c; am force-stop com.dshago; am start -n com.dshago/.InitActivity` →
   `logcat -s dshago | grep '\[root\] su#'` 期望**无输出**；无 Magisk/权限弹框。
2. **首次触发恰 1 次弹框**（需用户自己要求/agent 调试触发，App 不主动引导）：任意 root-only 操作或
   `RootBootstrap.retryRoot` → `su#1` + 1 个框 + `ensure: 成功 → GRANTED`；再触发 → 有 `su#n`、**无弹框**。
3. **新增按钮**：开启悬浮终端（先跳悬浮窗设置页 → 再点一次出现小按钮）、启用无障碍（GRANTED 时静默成功）、
   忽略电池优化（`dumpsys deviceidle whitelist` 里出现包名）。
4. **更新页存储权限**：首次「开始更新」弹系统框 + 提示；授权后再点继续下载。
5. **深控降级**：无 root 设备 `logcat | grep '\[deep\] cgroup skipped'` 应出现
   `root not granted (DSHAGO_ROOT_STATE=UNKNOWN)`；GRANTED 设备应出现 cgroup attach 成功日志。
6. **撤销后**：Magisk 撤销 → 触发 root 操作 → 1 条 `su#`（失败）+ `invalidate: GRANTED→UNKNOWN`，
   无自动重试；下次再触发 → 1 次 su（再弹 1 次）。
7. **DENIED 不封死**：首次拒绝 → 同动作内再触发 0 su；重进 App 再触发 → 再试 1 次。
8. **无 su 二进制**：触发 root 操作应立即失败（无 15–30s 卡顿）。
9. **行为变化**：启动期不再预置 Cromite 首次运行 prefs ⇒ ActivityView 可能停在首次运行页
   （仅在 `isAvailable=false` 时才降级 WebView）。若需恢复预置，前提是用户先显式触发 root。
   （`ChromiumProvisioner.prepareSync` 目前只剩 `ensure` 一条调用路径，无 UI 入口。）
10. **真机 mksh**：合并脚本里 `printf '%s' | grep -qF`、`elif [ -z … ]` 在 Android mksh 实测。

---

## 10. 约束遵守

- 未改：`vendor*`、`scripts/`、`plugin/`、`docs/`、`AndroidManifest.xml`、`KernelUpdater.kt`、
  `KernelActivity.kt`（task-26 in_progress 占用）、`DshAccessibilityService.kt`、`DshServerService.kt`、
  `control/`（除本报告）。`server/start.js` 本次**未改动**（契约已由 task-23 落地）。
- 未 commit；未 `pm install`；未触碰 3080/8080；未清设备数据。
- 构建目录独立：`/home/sfghhb/apkbuild-rootperm/`。
- 待 lead 决定：§6 的 rlimit 缺口是否指派给 task-22 owner 补 `deep-cgroup.sh` 的 rlimit-only 入口。
