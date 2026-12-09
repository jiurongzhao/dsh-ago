# 首次启动自动初始化（装完即用）

本文档描述 `com.dshago` APK 从「首次点开图标」到「WebView 就绪」的完整流程、每一步的失败降级、
无 root 场景用户需要做什么，以及真实体积代价与未验证项。

---

## 一、初始化流程图

```
点开 com.dshago 图标
        │
        ▼
OnboardingActivity（launcher，原生登录页）── 采集 API Key / 跳过（毫秒级可交互）
        │   │
        │   ├─ 用户填 API Key / 跳过（可交互，与解压并行）
        │   └─ 后台线程
        │       ├─ RootBootstrap.init       关 SELinux / 建目录 / pm grant / 电池白名单（尽力而为）
        │       ├─ PermissionGate.init      权限层（root 静默授权 / 无 root 跳设置页）
        │       └─ FirstRunInitializer.run  解压/同步/启动/就绪检测（进度注入登录页）
        ▼
FirstRunInitializer.run
        │
   ① 判据：filesDir/.initialized 存在且内容 == versionName？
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

`OnboardingActivity` 现在是 launcher（`exported=true`，原生 XML 登录页，见 `docs/ONBOARDING.md`）。
`LoginActivity`（WebView 登录页）与 `InitActivity`（初始化进度页）保留但降为内部入口（`exported=false`，
不再带 LAUNCHER intent-filter），`MainActivity` 只作为就绪后的内部入口（`exported=false`）。
`MainActivity` 内部仍会重复跑 `RootBootstrap / RootNodeLauncher / ChromiumProvisioner / PermissionGate`，
与登录页的初始化互为幂等保护，不冲突。

---

## 二、每一步的失败降级

| 步骤 | 失败表现 | 降级动作 | 是否阻断 |
|------|----------|----------|----------|
| ① 判据 | 标记文件读取异常 | 视为未初始化，重跑流程 | 否 |
| ② 解压 | assets 无 runtime.tar.gz 也无 runtime/（未打包 runtime） | 跳过解压，走「检测已就位 / 兜底」 | 否 |
| ② 解压 | tar.gz 解压写盘失败（空间不足/权限） | 记录日志，继续尝试同步 | 否 |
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
| `am start -W -n com.dshago/.OnboardingActivity` | Status: ok（TotalTime 129ms 冷启 / 178ms 热启，进程存活） |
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

- `app/src/main/java/com/dshago/LoginActivity.kt` — WebView 登录页（内部入口）+ JS 桥 + 凭据落盘
- `app/src/main/assets/login/index.html` — 登录/进度页（单文件，内联 CSS/JS，无外部请求）
- `app/src/main/java/com/dshago/OnboardingActivity.kt` — 原生登录页（launcher，dsh-Go 风格，见 docs/ONBOARDING.md）
- `app/src/main/java/com/dshago/InitActivity.kt` — 初始化进度页（保留，已降为非 launcher 内部入口）
- `app/src/main/java/com/dshago/FirstRunInitializer.kt` — 初始化流程（tar.gz 解压/同步/启动/标记）
- `app/src/main/java/com/dshago/TarGzExtractor.kt` — 单文件 tar.gz 自解压器（零损失，含软链/权限/防越界）
- `app/src/main/AndroidManifest.xml` — OnboardingActivity 为 launcher，LoginActivity/InitActivity/MainActivity 内部入口
- `scripts/pack-runtime.sh` — 把 runtime 打成单个 assets/runtime.tar.gz（默认；`--loose` 保留旧松散行为）
- `scripts/manual-build.sh` — 手工构建 APK
- `docs/CONTAINER.md`、`docs/PERMISSIONS.md` — 容器与权限背景

---

## 八、登录首页（首启等待期 → 可交互登录）

首启耗时集中在 1 GB+ runtime 的解压（本机 63,602 个文件）。过去这段时间用户只能看
`InitActivity` 的空白进度条；现在改为登录首页，打开 App 立即显示可交互的登录/进度页，
用户在填写凭据的同时，后台并行解压 runtime，两者就绪后自动进入 `MainActivity`（DSH 界面）。

> **launcher 现状**：launcher 已由任务 task-23（`docs/ONBOARDING.md`）切换为**原生**
> `OnboardingActivity`（dsh-Go 风格 XML 布局），并明确「替换 LoginActivity、避免两个 launcher」。
> 本节（八）记录的 WebView 版 `LoginActivity` + `login/index.html` 代码完整保留，但降为
> `exported=false` 的内部入口；两者的职责、凭据格式、与 DSH 的关系完全一致，仅实现层不同
> （原生 View vs WebView）。凭据写入代码（`filesDir/credentials.json`，MODE_PRIVATE + 0600）
> 两份实现逐字节一致。

### 8.1 页面结构（纯单文件 HTML，内联 CSS/JS，无任何外部请求）

- **顶部**：`DSH AGO` 标识 + 一行状态文案 + 进度条（由原生侧注入）。
- **中部**：DeepSeek 账号登录卡片 —— API Key 输入框（`type=password`，带「显示/隐藏」切换）、
  「记住凭据」勾选、「登录并继续」按钮、「跳过，稍后配置」链接。
- **底部**：状态区 —— `解压中 N 个条目` / `正在同步运行环境…` / `启动服务…` /
  `就绪，正在进入…`；未就绪时显示兜底按钮「重试 / 复制启动命令 / 打开终端」。

JS 与原生交互：
- 原生 → 页面：`window.__setProgress(step, percent)`（状态文案 + 进度条）、
  `window.__setStatus(text)`（底部状态）、`window.__setFailed(show)`（兜底按钮显隐）、
  `window.__prefill(key, remember)`（回填记住的凭据）。
- 页面 → 原生（`@JavascriptInterface` 桥 `DshBridge`）：`submitCredential(key, remember)`、
  `skip()`、`retry()`、`copyBootstrap()`、`openTerminal()`。

### 8.2 凭据存放位置与格式

- **App 私有记录**：`/data/user/0/com.dshago/files/credentials.json`，`MODE_PRIVATE`（0600）。
  格式 `{"apiKey":"sk-…","remember":true}`；仅当「记住凭据」勾选时落盘，否则只留在内存（本会话）。
- **DSH 凭据（尽力而为）**：`LoginActivity` 同时用 `su` 把 `DEEPSEEK_API_KEY` 写入
  `$DSH_HOME/.credentials.yaml`（`version: 1` + `refs.DEEPSEEK_API_KEY`）与 `$DSH_HOME/.env`。
  `FirstRunInitializer.startService` 启动 node 时设置 `DSH_HOME=/data/local/tmp/dsh-ago/.dsh`，
  dsh 经 `dsh-credentials-local` 读取该文件；无 root 时这步失败，凭据仍保留在
  `filesDir/credentials.json` 等待后续容器/用户流程使用。

> 说明：`FirstRunInitializer` 目前启动 node 时**不**注入 `DEEPSEEK_API_KEY` 环境变量（该文件由
> 其他 agent 维护，本任务只调用不修改），因此本实现通过写 `$DSH_HOME/.credentials.yaml` 达到
> 等效的「把 key 交给 node/dsh」效果；`.yaml` 写入时机在凭据提交时，早于或等于 node 启动，
> 且 `dsh-credentials-local` 支持外部编辑热加载，两种时序都能生效。

### 8.3 与 DSH 自身登录的关系

登录首页只负责**采集并把 API Key 交给 DSH**，不替代 DSH 自己的鉴权：
- 本页写入的 `DEEPSEEK_API_KEY` 会被 `@deepseek-ai/dsh-deepseek-auth` 当作官方 API Key 读取
  （`DEEPSEEK_API_KEY` 是官方 API 的默认凭据引用，无连接路由时直接发送到 `https://api.deepseek.com`）。
- DSH 界面内仍可打开 Models/Settings 页配置凭据；本页只是把「首次配置」提前到等待期。
- 账号/密码（`account` 类凭据）本页**不采集**，按任务要求仅实现最简的 API Key 路径；
  账号登录请在进入 DSH 后完成。

### 8.4 跳过登录的后果

点「跳过，稍后配置」不会阻塞进入 DSH：runtime 就绪后照常切到 `MainActivity`。
后果是本次会话 DSH 没有 API Key，需要模型调用时会提示在 Models/Settings 页配置；
`filesDir/credentials.json` 不会被写入（也不回填），无安全遗留。

### 8.5 安全说明

- 凭据文件 `filesDir/credentials.json` 用 `MODE_PRIVATE` 写入并显式收紧为 0600（owner 读+写，
  group/other 无权限），位于 App 沙箱私有目录，其他 App 无法读取。
- `$DSH_HOME/.credentials.yaml` / `.env` 写入后 `chmod 600`。
- 日志**脱敏**：只打印前后各 4 位（`sk-1…xyz` 形式），任何路径不打印完整 key。
- API Key 输入框默认 `type=password` 且 `autocomplete=off`；「显示」切换仅在用户主动点击时生效。
- 页面 `allowFileAccess=false`、`file:///android_asset` 加载、无外部请求，杜绝注入第三方资源。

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
