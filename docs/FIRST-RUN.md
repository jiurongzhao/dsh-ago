# 首次启动自动初始化（装完即用）

本文档描述 `com.dshago` APK 从「首次点开图标」到「WebView 就绪」的完整流程、每一步的失败降级、
无 root 场景用户需要做什么，以及真实体积代价与未验证项。

---

## 一、初始化流程图

```
点开 com.dshago 图标
        │
        ▼
InitActivity（launcher）── 后台线程
        │
        ├─ RootBootstrap.init       关 SELinux / 建目录 / pm grant / 电池白名单（尽力而为）
        ├─ PermissionGate.init      权限层（root 静默授权 / 无 root 跳设置页）
        │
        ▼
FirstRunInitializer.run
        │
   ① 判据：filesDir/.initialized 存在且内容 == versionName？
        │
        ├─ 是 ─────────────────────────────────────────┐
        │                                             │
        ▼ 否                                          │
   ② 解压 assets/runtime/ → filesDir/runtime           │
      （有内置 runtime 才解压；占位 .gitkeep 则跳过）      │
        │                                             │
        ▼                                             │
   ③ 同步到共享位置：                                   │
      - /data/local/tmp/dsh-ago  （root，可 exec）      │
      - /sdcard/dsh-ago          （容器可读；失败跳过）   │
        │                                             │
        ▼                                             │
   ④ 启动服务：                                        │
      - 有 root：su 后台 `nohup ./node server/start.js` │
      - 无 root：交 UI 兜底（复制命令/打开容器终端）       │
        │                                             │
        ▼                                             │
   ⑤ 写 filesDir/.initialized = versionName            │
        │                                             │
        ▼◄────────────────────────────────────────────┘
   ⑥ 轮询 http://127.0.0.1:8080/（最多 60s）
        │
        ├─ 2xx/3xx ──► startActivity(MainActivity) ──► WebView（ActivityView/系统 WebView）
        │
        └─ 超时 ──► 显示兜底按钮：复制启动命令 / 打开容器终端 / 重试
```

`MainActivity` 不再作为 launcher（`exported=false`），只作为就绪后的内部入口；
它内部仍会重复跑 `RootBootstrap / RootNodeLauncher / ChromiumProvisioner / PermissionGate`，
与 InitActivity 的初始化互为幂等保护，不冲突。

---

## 二、每一步的失败降级

| 步骤 | 失败表现 | 降级动作 | 是否阻断 |
|------|----------|----------|----------|
| ① 判据 | 标记文件读取异常 | 视为未初始化，重跑流程 | 否 |
| ② 解压 | assets/runtime 只有 `.gitkeep`（未打包 runtime） | 跳过解压，走「检测已就位 / 兜底」 | 否 |
| ② 解压 | 解压写盘失败（空间不足/权限） | 记录日志，继续尝试同步 | 否 |
| ③ 同步 root | `cp -a` 失败（无 root / 空间不足） | 记录日志，跳过，等待用户侧就位 | 否 |
| ③ 同步 sdcard | 无存储权限 / FAT 不支持 | 记录日志，跳过（sdcard 只是中转） | 否 |
| ④ 启动 | 无 root（`su -c id` 失败） | 返回 false，UI 显示兜底按钮 | 否（进兜底） |
| ④ 启动 | 有 root 但 node/start.js 未就位 | 返回 false，UI 显示兜底按钮 | 否（进兜底） |
| ④ 启动 | `nohup node` 下发成功但 node 是 glibc 二进制、su 是 bionic | node 起不来，轮询 8080 超时 → 兜底 | 否（进兜底） |
| ⑤ 写标记 | 写 filesDir 失败 | 记录日志，下次打开重跑 | 否 |
| ⑥ 轮询 | 60s 内 8080 无 2xx/3xx | 显示兜底按钮 | 是（停在 InitActivity） |
| 跳 MainActivity | startActivity 异常 | 记录日志，停在 InitActivity | 是 |

关键点：**任何一步失败都不会崩溃**，全部用 `runCatching`/`2>/dev/null` 兜住，最终收敛到
「服务就绪 → WebView」或「未就绪 → 可操作提示」两个终态之一。

---

## 三、无 root 时用户需要做什么

无 root 设备上，APK 无法直接 exec glibc node（Android 原生 shell 是 bionic）。
运行路径是「容器终端」（Cortex 等自带 glibc Linux 用户态的终端），APK 只做 WebView + 初始化：

1. 打开 APK，InitActivity 初始化到「启动服务」一步会检测不到 root，进入兜底界面。
2. 点 **「复制启动命令」**：把下面命令写入剪贴板：
   ```bash
   bash /sdcard/dsh-ago/container-bootstrap.sh
   ```
3. 点 **「打开容器终端」**（拉起 `org.cortex.terminal`；未安装则手动打开任意容器终端），粘贴执行。
4. 容器内脚本会就位 runtime 并后台启动 `server/start.js`（监听 127.0.0.1:8080）。
   容器与本机共享网络命名空间，APK 的 WebView 可直接访问 127.0.0.1:8080。
5. 回到 APK 点 **「重试」**：轮询 8080 就绪后自动进入 WebView。

> 剪贴板命令里的 `/sdcard/dsh-ago/container-bootstrap.sh` 由 `pack-runtime.sh` 打入
> `assets/runtime/container-bootstrap.sh`，首次初始化时同步到 `/sdcard/dsh-ago/`。
> 若无内置 runtime，此文件不会存在，需由用户自行准备（见 docs/CONTAINER.md）。

---

## 四、体积估算（全量，不缩水）

实测（`scripts/pack-runtime.sh --check` 输出，`du -sbL` 按「实际字节」计，即打进 APK 的真实体积）：

| 组成 | 体积 |
|------|------|
| node 二进制（glibc, v26.14.0） | 146.02 MB |
| server/（start.js + panel.js + static/ + package.json + node_modules） | 62.74 MB |
| vendor-current/（node_modules + deepseek-ai 审计树，全保留） | 881.39 MB |
| 容器兜底脚本（container-bootstrap.sh + scripts/container-run.sh） | 14.46 KB |
| **runtime 原始合计** | **约 1.06 GB** |

APK 体积取决于 aapt2 对 assets 的压缩策略：
- aapt2 对 assets **不压缩**时，APK ≈ 1.06 GB（+ 壳约 0.6 MB）；
- 若 aapt2 压缩文本/可压缩内容（node 与 `*.node` 已近乎压缩态，收益有限），APK 会明显小于 1.06 GB。

**这是被接受的代价**（用户明确要求全量内置、不裁剪任何包/依赖）。代价与风险：
- `aapt2 link -A` 处理约 1 GB assets 会明显变慢，可能内存吃紧；
- `pm install` 需要磁盘有 2 倍以上可用空间（拷贝 + 解压）；
- 云手机/低端机的 `/data` 空间可能不足以放下 1 GB+ 的 APK。

> 说明：`server/node_modules.bak24`（node v24 备份）、`server/test/`、`server/prebuilt/`、
> `install26.log` 属于构建残留（备份/测试/日志），不是包或依赖，不在「不裁剪」范围内，
> `pack-runtime.sh` 只复制 server 的运行时条目（start.js、panel.js、static/、package.json、node_modules）。

---

## 五、实测结果（本机，2026-12-09）

按 `scripts/pack-runtime.sh`（全量）→ `scripts/manual-build.sh` → `pm install` → `am start` 真跑：

| 项 | 结果 |
|----|------|
| `bash -n scripts/pack-runtime.sh` | 通过 |
| runtime 原始体积（`--check`） | 1.06 GB（node 146.02 MB + server 62.74 MB + vendor-current 881.39 MB + 脚本 14 KB） |
| `pack-runtime.sh` 全量复制 | 成功，assets/runtime = 1.06 GB，63,602 个文件 |
| `manual-build.sh` 出包 | 成功，APK = **378,326,013 字节（约 360.8 MB）** |
| APK 内 runtime 条目 | 63,602 个；node / server/start.js / vendor-current 两处 dsh/lib/bin.js / container-bootstrap.sh 均在；sherpa-onnx / openai / @img / @opentelemetry 均保留 |
| `pm install -r` | Success |
| `am start -n com.dshago/.InitActivity` + `pidof` | 有值（进程存活） |
| 初始化流程（logcat tag=dshago） | 解压 63,602 文件 → root 同步失败 → sdcard 同步失败 → 无 root → 标记已写 → 60s 轮询超时 → 兜底交互 |

实测 logcat 片段（原样）：
```
I dshago : [init] FirstRunInitializer 开始，version=0.1.0
I dshago : [init] 解压 assets/runtime → filesDir/runtime
I dshago : [init] 解压完成：/data/user/0/com.dshago/files/runtime
I dshago : [init] root 同步：ok=false
I dshago : [init] sdcard 同步失败（可能无存储权限或空间不足），跳过
I dshago : [init] 同步结果：root=false sdcard=false
I dshago : [init] 无 root（su -c id 失败），不直接启动，交 UI 容器兜底
I dshago : [init] 启动尝试：started=false
I dshago : [init] 已写标记 .initialized=0.1.0
I dshago : [init] 服务未就绪，进入兜底交互
I dshago : [init] 未就绪，显示兜底交互 detail=embedded-staged
```

「服务就绪 → WebView」路径已单独验证（node 在容器里跑起后）：
```
I dshago : [init] FirstRunInitializer 开始，version=0.1.0
I dshago : [init] 已初始化（版本标记一致），跳过解压/同步，直接检测服务
I dshago : [init] 服务就绪：http://127.0.0.1:8080/
I dshago : [init] 就绪，进入 WebView
（ActivityTaskManager: START u0 {cmp=com.dshago/.MainActivity}）
```
此时 `curl http://127.0.0.1:8080/` 返回 `303`（dsh token 重定向），Android 侧经 `tsu` 同样可达（容器与本机共享 netns）。

---

## 六、哪些步骤未验证 / 已知限制

本仓库在无 Gradle、无 androidx 的手工构建链（`scripts/manual-build.sh`）下产出 APK。
以下是**已知未验证 / 待验证**项，以构建日志与实测为准：

1. **「装完即用」的最后一公里（APK 自动把服务拉起来）在本机不可达**：实测 `su -c id`
   从 App 进程返回失败（APK 无 root），且 runtime 里的 node 是 **glibc** 二进制，只能在
   Cortex 等 glibc 容器里跑，Android 原生 shell 是 bionic 无法 exec。因此本机实测走到
   「解压完成 → 兜底交互」即停；真正的自动启动需要 (a) Android 侧有 root（Magisk/KernelSU
   的 `su`）**且** (b) 提供 bionic/静态 node，或 (c) 走容器路径由用户/容器拉起 node。
2. **无 root 容器兜底路径未真机点按验证**：`org.cortex.terminal` 的 launcher Intent、
   剪贴板命令是否能在目标云手机上真正拉起终端并跑通 `container-bootstrap.sh`，未实测。
3. **WebView/ActivityView 就绪后的实际渲染**：本机 shell 阶段未含 Chromium APK，
   进入 MainActivity 后走系统 WebView 降级；Chromium 内嵌渲染未在真机确认。
4. **Kotlin 未经 Gradle 编译**：仅经手工链 `kotlinc` 编译通过（本机 Gradle 被 Cortex 钩子
   破坏）。手工链报 0 error（仅曾有一处未用参数 warning，已修）。
5. **开机自启 / 服务守护**：`BootReceiver` + `RootNodeLauncher` 与新 InitActivity 流程的
   联动未做重启验证。

---

## 七、相关文件

- `app/src/main/java/com/dshago/InitActivity.kt` — 启动页 + 进度 + 兜底按钮
- `app/src/main/java/com/dshago/FirstRunInitializer.kt` — 初始化流程（解压/同步/启动/标记）
- `app/src/main/AndroidManifest.xml` — InitActivity 为 launcher，MainActivity 内部入口
- `scripts/pack-runtime.sh` — 全量打包 runtime 进 assets（不裁剪）
- `scripts/manual-build.sh` — 手工构建 APK
- `docs/CONTAINER.md`、`docs/PERMISSIONS.md` — 容器与权限背景
