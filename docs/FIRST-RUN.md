# 首次启动自动初始化（装完即用）

> **2026-12-09 注**：本文写于首启流程刚落地时；其中「未验证」的项，现已被 `HANDOFF.md`、
> `KERNEL-UPDATE.md`（§5）、`STARTUP-LEVERS.md`（§9.6）、`RUNTIME-UPDATE.md`（真机记录）的实测取代。
> 当前实现已改为 **Android 自包含（系统 sh + 可选 Magisk su）**：私有 runtime 直接 exec bionic node
> （App uid），本文提到的 /data/local/tmp 同步、root 启动与容器终端兜底均已停用。

本文档描述 `com.dshago` APK 从「首次点开图标」到「WebView 就绪」的完整流程、每一步的失败降级、
无 root 场景用户需要做什么，以及真实体积代价与未验证项。

---

## 一、初始化流程图

```
点开 com.dshago 图标
        │
        ▼
InitActivity（唯一 launcher，纯进度页）── 只显示初始化进度，不采集任何凭据
        │   └─ 后台线程
        │       ├─ RootBootstrap.init       关 SELinux / 建目录 / pm grant / 电池白名单（尽力而为）
        │       └─ FirstRunInitializer.run  解压/同步/启动/就绪检测（进度回调刷新本页）
        ▼
FirstRunInitializer.run
        │
   ① 判据：filesDir/.initialized 存在、内容/资产长度一致，
      且 runtime 关键文件完整（server/start.js 存在且 > 1000 字节、
      node_modules 目录非空、vendor-current 若存在须含 node_modules）？
      （标记存在但 runtime 不完整 → 记录日志「[init] 标记存在但 runtime
       不完整，丢弃标记重新初始化」，删除 .initialized，按「否」继续）
        │
        ├─ 是 ─────────────────────────────────────────┐
        │                                             │
        ▼ 否                                          │
   ② 解压 assets/runtime.tar.gz → filesDir/runtime      │
      （优先单文件 tar.gz 自解压；回退旧多文件 runtime/）  │
        │                                             │
        ▼                                             │
   ③ 同步到共享位置：                                   │
      - /data/local/tmp/dsh-ago  （root，可 exec）      │
        │                                             │
        ▼                                             │
   ④ 启动服务（RootNodeLauncher.launch）：                │
      - 有 root：su 后台 `<ROOT_DIR>/bin/node server/start.js` │
      - 无 root：ProcessBuilder 从 filesDir 直接 exec     │
        （bionic node，app uid；targetSdk 28 豁免限制）      │
        │                                             │
        ▼                                             │
   ⑤ 写 filesDir/.initialized = versionName            │
        │                                             │
        ▼◄────────────────────────────────────────────┘
   ⑥ 轮询 http://127.0.0.1:8080/（最多 60s）
        │
        ├─ 2xx/3xx ──► startActivity(MainActivity) ──► WebView（ActivityView/系统 WebView）
        │
        └─ 超时 ──► 显示兜底按钮：悬浮终端 / 无障碍 / 电池优化 / 重试
```

`InitActivity` 是**唯一 launcher**（`exported=true`，带 MAIN/LAUNCHER intent-filter）：纯进度页，
只展示解压/同步/启动/就绪检测，不采集凭据，也**不**跳转系统设置页（权限层留给就绪后的 `MainActivity`，
避免把进度页挡住）。`MainActivity`（DSH 官方 Web 界面）是就绪后的内部入口（`exported=false`）。

自研的 `OnboardingActivity`（原生登录页）与 `LoginActivity`（WebView 登录页）已于 2026-12-09 整体删除：
**登录由 DSH 官方界面负责，本 APK 不收集凭据**（见 §八）。`docs/ONBOARDING.md` 记录的是已删除的实现，
仅作历史留档。

---

## 二、每一步的失败降级

| 步骤 | 失败表现 | 降级动作 | 是否阻断 |
|------|----------|----------|----------|
| ① 判据 | 标记文件读取异常 | 视为未初始化，重跑流程 | 否 |
| ① 判据 | 标记存在但 runtime 目录为空/缺失/关键文件不完整（如清理存储后残留标记） | 记录 `[init] 标记存在但 runtime 不完整，丢弃标记重新初始化`，删除 `.initialized`，重跑完整解压流程 | 否 |
| ② 解压 | assets 无 runtime.tar.gz 也无 runtime/（未打包 runtime） | 跳过解压，走「检测已就位 / 兜底」 | 否 |
| ② 解压 | tar.gz 解压写盘失败（空间不足/权限） | 记录日志，继续尝试同步 | 否 |
| ③ 同步 root | `cp -a` 失败（无 root / 空间不足） | 记录日志，跳过，等待用户侧就位 | 否 |
| ④ 启动 | 无 root（`su -c id` 失败） | 返回 false，UI 显示兜底按钮 | 否（进兜底） |
| ④ 启动 | 有 root 但 node/start.js 未就位 | 返回 false，UI 显示兜底按钮 | 否（进兜底） |
| ④ 启动 | `nohup node` 下发成功但 node 是 glibc 二进制、su 是 bionic | node 起不来，轮询 8080 超时 → 兜底 | 否（进兜底） |
| ⑤ 写标记 | 写 filesDir 失败 | 记录日志，下次打开重跑 | 否 |
| ⑥ 轮询 | 60s 内 8080 无 2xx/3xx | 显示兜底按钮 | 是（停在 InitActivity） |
| 跳 MainActivity | startActivity 异常 | 记录日志，停在 InitActivity | 是 |

关键点：**任何一步失败都不会崩溃**，全部用 `runCatching`/`2>/dev/null` 兜住，最终收敛到
「服务就绪 → WebView」或「未就绪 → 可操作提示」两个终态之一。

### 标记有效性自愈

`isInitialized(ctx)` 不再只信 `files/.initialized` 标记：除版本/资产长度外，还校验 runtime
关键文件完整——`runtime/server/start.js` 必须存在且 length > 1000；`runtime/node_modules`
必须是目录且非空；`runtime/vendor-current` 若存在则必须含 `node_modules`（真机 DSH 实际从
`vendor-current/node_modules` 加载核心）。不再强制要求 `bin/node`（下载模式 node 由 jniLibs
提供）。若标记存在但 runtime 不完整（典型场景：清理存储/重装后残留 `.initialized`，
runtime 目录为空或 node_modules 被清空），记录日志

```
[init] 标记存在但 runtime 不完整，丢弃标记重新初始化
```

并删除 `.initialized`，`isInitialized` 返回 false，`run()` 随即走既有的内置 zstd/gzip 解压
或下载流程，完成后重新写回标记。这样不会再出现「标记在、runtime 没了 → 跳过解压 →
8080 永远起不来」的假已初始化状态。

---

## 三、无 root 也能自包含运行

App 是 **Android 自包含（系统 sh + 可选 Magisk su）**，不再依赖 Cortex/容器终端的 glibc node：

- 内置 runtime 的 node 是 **bionic**（Termux node + `$ORIGIN` 重定位，`/system/bin/linker64`），
  可直接从 `filesDir/runtime/bin/node` 以 App uid exec（targetSdk 28 豁免 exec-from-data 限制）。
- 无 root 设备无需任何手动命令：`RootNodeLauncher.launch()` 用 ProcessBuilder 直接 exec，
  轮询 `127.0.0.1:8080` 就绪后自动进入 WebView。
- 有 root（Magisk/KernelSU `su`）时可选走 `su + nohup bin/node` 的 root 路径。
- 详见 [SELF-CONTAINED.md](SELF-CONTAINED.md) 真机验证记录。

---

## 四、体积（全量，不缩水，单文件 tar.gz）

实测（`scripts/pack-runtime.sh` 输出，`du -sbL` 按「实际字节」计）：

| 组成 | 体积 |
|------|------|
| node 二进制（glibc, v26.14.0） | 146.02 MB |
| server/（start.js + package.json + node_modules） | 62.35 MB |
| vendor-current/（node_modules + deepseek-ai 审计树，全保留） | 881.39 MB |
| 容器兜底脚本（container-bootstrap.sh + scripts/container-run.sh） | 14.46 KB |
| **runtime 原始合计** | **约 1.06 GB** |
| **assets/runtime.tar.gz（tar -czf）** | **345,580,023 字节（约 329.57 MB）** |
| **APK（aapt2 装入 tar.gz）** | **346,260,229 字节（约 330.22 MB）** |

打包方式从「松散复制进 assets/runtime/」改为「单个 assets/runtime.tar.gz」：
- `tar -czf` 保留完整路径、文件模式、符号链接、点文件；aapt2 只看到一个普通文件，不再跳过
  `.` 开头 / 无扩展名文件（旧松散方案实测丢 96 个）。
- 首启时由 `TarGzExtractor`（GZIPInputStream + 自写 tar 解析）解压到 filesDir/runtime。

**这是被接受的代价**（用户明确要求全量内置、不裁剪任何包/依赖）。代价与风险：
- `pm install` 需要磁盘有 2 倍以上可用空间（APK 拷贝 + 首启解压出约 1.06 GB）；
- 首启解压约 11–13s（本机两次实测 13.24s / 10.92s），期间 UI 停在「正在解压运行环境…」。

> 说明：`server/node_modules.bak24`（node v24 备份）、`server/test/`、`server/prebuilt/`、
> `install26.log` 属于构建残留（备份/测试/日志），不是包或依赖，不在「不裁剪」范围内，
> `pack-runtime.sh` 只打包 server 的运行时条目（start.js、package.json、node_modules）；
> 自研的 panel.js / static/ 已于 2026-12-09 随注入式终端一并删除，不再入包。

---

## 五、实测结果（本机，2026-12-09）

按 `scripts/pack-runtime.sh`（tar.gz）→ `scripts/manual-build.sh` → `pm install` → `am start` 真跑：

| 项 | 结果 |
|----|------|
| `bash -n scripts/pack-runtime.sh` | 通过 |
| runtime 原始体积 | 1.06 GB（node 146.02 MB + server 62.35 MB + vendor-current 881.39 MB + 脚本 14 KB） |
| `pack-runtime.sh` 打包 | 成功，assets/runtime.tar.gz = **345,580,023 字节（约 329.57 MB）** |
| tar 内条目 | **71,359**（文件 63,678 / 目录 7,668 / 软链 13）；`tar -tzf | wc -l` = 71,359 |
| `manual-build.sh` 出包 | 成功，APK = **346,260,229 字节（约 330.22 MB）** |
| `pm install -r --user 0` | Success |
| `am start -W -n com.dshago/.OnboardingActivity`（历史，当时 launcher 仍是登录页） | Status: ok（TotalTime 129ms 冷启 / 178ms 热启，进程存活） |
| 首启解压（logcat tag=dshago） | 「tar.gz 解压完成，71359 个文件」；解压耗时 13.24s（首轮）/ 10.92s（重打包后） |

**零损失比对**（`python3 /tmp/verify_tar.py`：从 APK 取 `assets/runtime.tar.gz`，与源目录逐文件比对）：

| 比对项 | 结果 |
|--------|------|
| 源条目总数 | 71,358（不含 `server/` 目录条目本身） |
| tar 条目总数 | 71,359 |
| 缺失（源有 tar 无） | **0** |
| 多余（tar 有源无） | **0**（唯一 1 条差异是 tar 内的 `server/` 目录条目，源侧统计未登记该目录） |
| 类型不一致 | 0 |
| sha256 不一致（文件） | **0** |
| 软链目标不一致 | **0** |
| 点号文件（`.npmignore` / `.travis.yml` / `.gitattributes` / `.package-lock.json` 等） | 34 个，全在 |
| 软链（`node_modules/.bin/*`） | 13 个，全部 `lrwxrwxrwx` 相对软链，全在 |
| `node` 可执行位 | 源 0o755 == tar 0o755 |

> 另有 28 个 `*.node` 原生模块在打包时被 `chmod 755`（源为 644/600，属预期：保证解压后可加载），
> 内容 sha256 全部一致，不构成损失。

设备侧落地抽查（`tsu -c` 直查 filesDir/runtime）：
- `.bin` 目录存在且 `cordis -> ../@deepseek-ai/cordis/bin.js` 是**真软链**，目标文件可达；
- `server/node_modules/http-proxy/` 下 `.auto-changelog`、`.gitattributes` 存在；
- `vendor-current/node_modules/debug/` 下 `.npmignore`、`.travis.yml` 存在；
- `node` 可执行位 `755`；`find files/runtime | wc -l` = 71,360（71,359 条目 + 根目录本身）；
- `find -type l | wc -l` = 13；`find -name '.*' -type f | wc -l` = 34。

实测 logcat 片段（原样，2026-12-09 19:27 重打包后的强制首启；完整片段见 §九）：
```
12-09 19:27:25.640 I dshago : [init] FirstRunInitializer 开始，version=0.1.0
12-09 19:27:25.641 I dshago : [init] 解压 assets/runtime.tar.gz → filesDir/runtime
12-09 19:27:27.051 I dshago : [init] tar.gz 解压中… 2000 个条目
...（每 2000 条目打一行，略）...
12-09 19:27:35.695 I dshago : [init] tar.gz 解压中… 70000 个条目
12-09 19:27:36.557 I dshago : [init] tar.gz 解压完成，71359 个文件
12-09 19:27:37.470 I dshago : [init] root 同步：ok=false
12-09 19:27:38.075 I dshago : [init] sdcard 同步失败（可能无存储权限或空间不足），跳过
12-09 19:27:38.075 I dshago : [init] 同步结果：root=false sdcard=false
12-09 19:27:38.178 I dshago : [init] 无 root（su -c id 失败），不直接启动，交 UI 容器兜底
12-09 19:27:38.178 I dshago : [init] 启动尝试：started=false
12-09 19:27:38.179 I dshago : [init] 已写标记 .initialized=0.1.0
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

1. ~~「装完即用」的最后一公里在本机不可达~~ **已解决**：见 [SELF-CONTAINED.md](SELF-CONTAINED.md)，
   bionic node 已从 `filesDir/runtime` 直接 exec，真·首启「解压 → 启动 → 8080 303 → WebView」全链路已实测通过。
2. ~~无 root 容器兜底路径未真机点按验证~~ **已废弃**：容器终端（Cortex）路径已移除，
   App 不再引导/引用 `container-bootstrap.sh` 与 `/sdcard/dsh-ago`。
3. **WebView/ActivityView 就绪后的实际渲染**：本机 shell 阶段未含 Chromium APK，
   进入 MainActivity 后走系统 WebView 降级；Chromium 内嵌渲染未在真机确认。
4. **Kotlin 未经 Gradle 编译**：仅经手工链 `kotlinc` 编译通过（本机 Gradle 被 Cortex 钩子
   破坏）。手工链报 0 error（仅曾有一处未用参数 warning，已修）。
5. **开机自启 / 服务守护**：`BootReceiver` + `RootNodeLauncher` 与新 InitActivity 流程的
   联动未做重启验证。

---

## 七、相关文件

- `app/src/main/java/com/dshago/InitActivity.kt` — 唯一 launcher：初始化进度页（解压/轮询/就绪/兜底三按钮）
- `app/src/main/java/com/dshago/FirstRunInitializer.kt` — 初始化流程（tar.gz 解压/同步/启动/标记）
- `app/src/main/java/com/dshago/TarGzExtractor.kt` — 单文件 tar.gz 自解压器（零损失，含软链/权限/防越界）
- `app/src/main/AndroidManifest.xml` — InitActivity 为唯一 launcher，MainActivity 为内部入口
- `scripts/pack-runtime.sh` — 把 runtime 打成单个 assets/runtime.tar.gz（默认；`--loose` 保留旧松散行为）
- `scripts/manual-build.sh` — 手工构建 APK
- `docs/SELF-CONTAINED.md`、`docs/PERMISSIONS.md` — 自包含与权限背景（`docs/CONTAINER.md` 为已废弃容器路径留档）

> 已删除（2026-12-09）：`OnboardingActivity.kt`、`LoginActivity.kt`、`assets/login/index.html`、
> `res/layout/activity_onboarding.xml`、`res/values/colors.xml` 及其登录专属 strings。
> `docs/ONBOARDING.md` 描述的是这些已删除的实现，仅作历史留档。

---

## 八、登录：由 DSH 官方负责，本 APK 不收集凭据

2026-12-09 起，APK 不再有自己的登录/欢迎界面。首启只有一条链路：
**纯进度页（`InitActivity`）→ DSH 官方界面（`MainActivity`）**。

已整体删除的实现（详见 §十的删除清单与复核命令）：

- 原生登录页 `OnboardingActivity.kt`（launcher，dsh-Go 风格 XML 布局）
- WebView 登录页 `LoginActivity.kt` + `assets/login/index.html`
- 布局 `res/layout/activity_onboarding.xml`、配色 `res/values/colors.xml`
- 两份实现里的凭据落盘代码（`filesDir/credentials.json`，以及经 `su` 写
  `$DSH_HOME/.credentials.yaml` / `.env` 的逻辑）

现行为：

- **登录 / 账号 / API Key 全部由 DSH 自带的官方前端负责**（侧边栏账号、新会话、插件、工作区等
  均为官方界面；账号显示已截图确认）。用户进到 `MainActivity` 后看到的第一个界面就是官方界面。
- **本 APK 不收集、不存储、不注入任何凭据**：包内无 `credentials.json` 写入代码，也无
  `DEEPSEEK_API_KEY` / `.credentials.yaml` / `.env` 写入逻辑（包内与源码 `grep` 复核见 §十）。
- 不存在「我们把凭据交给 DSH」这一步。凭据怎么存、存在哪里，完全由 DSH 自己决定
  （DSH 自己的凭据文件是 `$DSH_HOME/.credentials.yaml`，由官方 `dsh-credentials-local` 读写）。
- 安全收益：APK 不再经手明文密钥，不再需要审计自研存储 / 回填 / 脱敏逻辑。

> 历史留档：`docs/ONBOARDING.md` 描述的是上面已删除的原生登录页；`git log` 里有
> `LoginActivity` / `assets/login/` 的完整历史。二者都不再是最新行为。

---

## 九、产物重建与验证（2026-12-09 收尾）

背景：改用 DSH 官方内置终端后，删掉了自研注入终端（`server/panel.js`、`server/static/`、
8081 PTY），但 `assets/runtime.tar.gz` 与 `runtime/manifest.json` 还是旧产物。本节记录
**重建后**的真实数字（命令全部真跑，输出原样贴）。

### 9.1 重建命令

```bash
bash scripts/pack-runtime.sh        # 重建 app/src/main/assets/runtime.tar.gz
bash scripts/release-runtime.sh     # 重建 runtime/dist/runtime-<ver>.tar.gz + 刷新 runtime/manifest.json
bash scripts/manual-build.sh        # 重打包 APK（/home/sfghhb/apkbuild/com.dshago.apk）
```

> 注：第一遍 `pack-runtime.sh` 跑在「清理 `container-bootstrap.sh` / `container-run.sh` 里
> `--term-port` 文案」之前，包里带的是旧版兜底脚本；逐条目复核时发现这 2 个文件 sha256 与源
> 不一致，于是**重跑打包**（新 sha256 `bb6effb4…`）并重新出包/装机。下表数字均为重跑后的终值。

### 9.2 tar.gz 与清单（真实值）

| 项 | `assets/runtime.tar.gz`（APK 内置） | `runtime/dist/runtime-0.2.3-alpha.4.tar.gz`（App 内更新用） |
|----|----|----|
| size | **345,580,023 字节（329.57 MB）** | **345,579,669 字节（329.57 MB）** |
| sha256 | **`bb6effb4c1630de4799327105207f7a35ed04257f75649d7427f640d4db7fb79`** | **`542f01fd95ea1f940b37d03480dee1aac4813d7f761e38779053db1e11d91ead`** |
| tar 条目数 | **71,359**（文件 63,678 / 目录 7,668 / 软链 13） | **71,359** |
| 文件字节合计 | 1,142,713,671 | `unpackedBytes = 1,142,713,671` |

`runtime/manifest.json` 写入后由脚本**反查**（清单 vs tar.gz 实际值）通过：

```
==> 反查校验（清单 vs tar.gz 实际值）
  实际 size     : 345579669 (329.57 MB)
  实际 sha256   : 542f01fd95ea1f940b37d03480dee1aac4813d7f761e38779053db1e11d91ead
  记录 size     : 345579669
  记录 sha256   : 542f01fd95ea1f940b37d03480dee1aac4813d7f761e38779053db1e11d91ead
校验通过：size 与 sha256 均与清单一致 ✅
```

独立复核（不依赖脚本自身逻辑）：

```
$ sha256sum runtime/dist/runtime-0.2.3-alpha.4.tar.gz
542f01fd95ea1f940b37d03480dee1aac4813d7f761e38779053db1e11d91ead  runtime/dist/runtime-0.2.3-alpha.4.tar.gz
$ tar -tzf runtime/dist/runtime-0.2.3-alpha.4.tar.gz | wc -l
71359
$ tar -tvzf runtime/dist/runtime-0.2.3-alpha.4.tar.gz | awk '{s+=$3} END{print s}'
1142713671
```

清单其余刷新项：`requiredFreeBytes = 1,602,564,707`（= 345,579,669 + 1,142,713,671 + 10%）、
`generatedAt = 2026-12-09T11:20:36Z`；`schema`/`channel`/`version`/`minSdk`/`contents`/`url`
（仍是 `REPLACE_ME` 占位）不变。

### 9.3 零损失复核（新 tar × 当前源目录）

用 Python 逐条目比对「tar 成员」与「当前源目录」（node、`server/` 的 start.js + package.json +
node_modules、解析软链后的 `vendor-current/`、两个兜底脚本）：

| 比对项 | 结果 |
|--------|------|
| 源条目总数 | 71,358（不含 `server/` 目录条目本身） |
| tar 条目总数 | 71,359 |
| 缺失（源有 tar 无） | **0** |
| 多余（tar 有源无） | **0**（唯一 1 条差异 = tar 内的 `server/` 目录条目） |
| 类型不一致 | **0** |
| 文件 sha256 不一致 | **0** |
| 软链目标不一致 | **0** |
| 点号文件（basename 以 `.` 开头） | **34 个，全在** |
| 软链（`node_modules/.bin/*`） | **13 个，全在**（如 `cordis -> ../@deepseek-ai/cordis/bin.js`） |
| 文件字节合计 | 1,142,713,671（与清单 `unpackedBytes` 完全一致） |
| `node` 权限 | tar `-rwxr-xr-x`（755）== 源 0o755 |

### 9.4 APK

| 项 | 值 |
|----|----|
| 产物 | `/home/sfghhb/apkbuild/com.dshago.apk` |
| size | **346,260,229 字节（约 330.22 MB）** |
| apksigner verify | `Verifies`；v3 scheme: true（v1/v2: false） |
| 包内 `assets/runtime.tar.gz` | sha256 **`bb6effb4…db7fb79`**、**345,580,023** 字节 —— 与源 tar.gz 逐字节一致 |

> 观察：本轮 APK 与上一轮字节数**恰好同为 346,260,229**，但包内 tar 已换成新的
> （sha256 由 `32a8999…` → `bb6effb4…`，+537 字节）。差值应是签名块/对齐 padding 吸收的
> （**推断**，未拆解签名块逐字节验证）。

### 9.5 安装 / 启动（真机，2026-12-09 19:27）

```
$ tsu -c "pm install -r --user 0 /data/local/tmp/a.apk"
Success
$ tsu -c "dumpsys package com.dshago | grep -E 'versionName|lastUpdateTime'"
    versionName=0.1.0
    lastUpdateTime=2026-12-09 19:27:24
$ tsu -c "am start -W -n com.dshago/.OnboardingActivity"
Starting: Intent { cmp=com.dshago/.OnboardingActivity }
Status: ok
LaunchState: WARM
Activity: com.dshago/.OnboardingActivity
TotalTime: 178
WaitTime: 180
Complete
$ tsu -c "pidof com.dshago"
30728
$ tsu -c "dumpsys activity activities | grep mResumedActivity"
    mResumedActivity: ActivityRecord{a6d7151 u0 com.dshago/.OnboardingActivity t41}
```

上一轮（冷启）：`LaunchState: COLD` / `TotalTime: 129` / `WaitTime: 129` / `pidof` = 29150。

### 9.6 强制重跑首启解压（验证 tar.gz → filesDir 链路）

先删标记与旧产物，再冷启：

```
$ tsu -c "rm -rf /data/user/0/com.dshago/files/runtime /data/user/0/com.dshago/files/.initialized"
$ tsu -c "ls -a /data/user/0/com.dshago/files/"
.
..
$ tsu -c "logcat -c"
$ tsu -c "am start -W -n com.dshago/.OnboardingActivity"
```

logcat 原样（`logcat -d -s dshago:I`）：

```
12-09 19:27:25.640 30728 30846 I dshago  : [init] FirstRunInitializer 开始，version=0.1.0
12-09 19:27:25.641 30728 30846 I dshago  : [init] 解压 assets/runtime.tar.gz → filesDir/runtime
12-09 19:27:27.051 30728 30846 I dshago  : [init] tar.gz 解压中… 2000 个条目
12-09 19:27:27.261 30728 30846 I dshago  : [init] tar.gz 解压中… 4000 个条目
...（每 2000 条目一行，略）...
12-09 19:27:35.475 30728 30846 I dshago  : [init] tar.gz 解压中… 68000 个条目
12-09 19:27:35.695 30728 30846 I dshago  : [init] tar.gz 解压中… 70000 个条目
12-09 19:27:36.557 30728 30846 I dshago  : [init] tar.gz 解压完成，71359 个文件
12-09 19:27:37.470 30728 30846 I dshago  : [init] root 同步：ok=false
12-09 19:27:38.075 30728 30846 I dshago  : [init] sdcard 同步失败（可能无存储权限或空间不足），跳过
12-09 19:27:38.075 30728 30846 I dshago  : [init] 同步结果：root=false sdcard=false
12-09 19:27:38.178 30728 30846 I dshago  : [init] 无 root（su -c id 失败），不直接启动，交 UI 容器兜底
12-09 19:27:38.178 30728 30846 I dshago  : [init] 启动尝试：started=false
12-09 19:27:38.179 30728 30846 I dshago  : [init] 已写标记 .initialized=0.1.0
```

解压耗时：**10.92s**（19:27:25.641 → 19:27:36.557，71,359 条目）。第一轮（兜底脚本尚未清理的
产物）同链路耗时 **13.24s**（19:22:23.332 → 19:22:36.568，解压完成 71,359 个文件）。
两次都完整走完「读 assets → 解压 → 同步 → 写标记」，**没有被跳过**。

### 9.7 注入残留检查（包内 + 设备侧）

| 检查 | 命令 | 结果 |
|------|------|------|
| 解压后 `server/` 顶层 | `ls -a files/runtime/server/` | `. .. node_modules package.json start.js`（**无** `panel.js`、**无** `static/`） |
| server 侧注入资源 | `find files/runtime/server \( -name panel.js -o -name xterm.js -o -name xterm.css -o -name fit.js -o -name webgl.js \)` | **空** |
| 旧静态目录 | `ls -ld files/runtime/server/static` | `No such file or directory` |
| `xterm*` 命中 | `find files/runtime -name 'xterm*'` | 5 条，**全部**位于 `vendor-current/node_modules/@xterm/`（官方依赖 `@xterm/headless`） |
| 非官方 `@xterm` 命中 | `find … -name 'xterm*' \| grep -vc '/@xterm/'` | **0** |
| 包内（tar）`server/` 注入资源 | `tar -tzf runtime.tar.gz \| grep -E '^server/(panel\.js\|static/\|static$)'` | **空** |
| 官方终端插件在场 | `ls -d …/@deepseek-ai/dsh-terminal* …/dsh-client-ui-sidebar-terminal` | `dsh-terminal`、`dsh-terminal-bash`、`dsh-terminal-panel`、`dsh-client-ui-sidebar-terminal` **全部存在** |

> **口径提醒**：任务书给的 `tar -tzf … | grep -E "panel.js|xterm|static/"` 按**全包**匹配时
> **非空（76 条）**，但 76 条**全部**落在 `vendor-current/`，来自官方 npm 包自身：
> `@xterm/headless`、`@xterm/addon-serialize`、`serve-static`、`dsh-host-frontend-static`、
> `dsh-experimental-client-ui-forge/lib/types/panel.js.map`。**`server/` 前缀命中数为 0**，
> 我们自研的 `xterm.js` / `xterm.css` / `fit.js` / `webgl.js` / `panel.js` 一个都不在包里。

设备侧落地计数：`find files/runtime | wc -l` = **71,360**（71,359 条目 + 根目录）、软链 13、
点文件 34、`node` 权限 `-rwxr-xr-x`（755）、标记 `.initialized` = `0.1.0`；
包内兜底脚本已是清理后版本（`grep -c 'term-port' files/runtime/container-bootstrap.sh` = **0**，
`scripts/container-run.sh` 只剩 2 行「已废弃」提示）。

### 9.8 本轮未验证 / 遗留

1. **服务未真正起来**：runtime 里的 node 是 glibc 二进制，App 进程内 `su -c id` 失败 →
   `[init] 启动尝试：started=false`，因此未验证 `http://127.0.0.1:8080/` 页面，也没能验证
   DSH 官方内置 sidebar 终端在真机 Web 界面里的会话/渲染。
2. **无 root 容器路径未端到端跑通**：两个兜底脚本只做了 `bash -n` 与
   `container-run.sh --check`（本机输出 `root 可用: yes（tsu）`、`启动端口: proxy=8080 dsh=7070`），
   真实「Cortex 终端里解压 + 起 node」未点按验证。
3. **APK 内置 tar 与 dist tar 是两次独立打包**（条目数相同、字节数差 354），App 内更新通道的
   下载/校验/切换仍只在 JVM 单测层面验证（见 [RUNTIME-UPDATE](RUNTIME-UPDATE.md) §7）。
4. **Gitee 上传未实测**（无 `GITEE_TOKEN`），清单 `url` 仍是 `REPLACE_ME` 占位。
