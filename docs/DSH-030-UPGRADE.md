# DSH-030 升级记录：runtime 内置 DSH 0.2.3-alpha.4 → 0.3.0-rc.2

> **状态：已实施并真机验证通过（2026-12-15）**——按本报告应用 `scripts/gen-atoms.mjs` 改名 + 重生成 `control/atoms.json`（863 条，原 860）；vendor 换 0.3.0-rc.2；补齐 Android 原生扩展（`node-addon-require-builtin`，NDK 交叉编译）与 koffi 3.5.0；真机 `/apply` 从 0.2.3 升级到 0.3.0 成功。

## 结论
**可升级，低风险。** 试跑 `npm install @deepseek-ai/dsh@0.3.0-rc.2` 成功（665 包，`--version`=0.3.0-rc.2）。
唯一实质代码改动 = `scripts/gen-atoms.mjs` 2 个改名包 + 重新生成 `control/atoms.json`。
主要阻塞 = 4 个 npm install-scripts 未允许，原生绑定（koffi/node-pty）可能未构建。

## 试跑环境
- 产物：`/home/444/work/dsh030/vendor-0.3.0-rc.2/`（全新 install）
- `dsh --version` → `0.3.0-rc.2`；命令 `web/headless/tui/rescue/plugin` 全在
- 21 vulns：15 moderate / 6 high

## 破坏面（升级指南语义：vT 节 = 离开版本的主破坏面）
需审计 = `v0.2.3-alpha.4`(22) + `v0.3.0-alpha.1`(1) + `v0.3.0-rc.1`(1) = 24 条。
（`v0.3.0-rc.2` 自身 1 条 `cua-native-cleanup` 属「离开 rc.2」，不涉及目标。）

### 实际影响 dsh-ago：仅 1 条
- **exec-host-rename**（v0.2.3-alpha.4）：`dsh-tool-environment`→`dsh-tool-exec-host`、
  `dsh-fs-env`→`dsh-fs-exec-host`。仓库 `scripts/gen-atoms.mjs` 硬编码这 2 个旧包名
  （L91/L165/L360/L441），`control/atoms.json` 相应有 8+1 条 stale atom。
  **不处理 → 通用膜（genericIndex）对这 2 包的导出静默失效（不报错、不包裹）。**
  修复：改 4 处包名 + 重跑 `node scripts/gen-atoms.mjs` 再生 atoms.json。
  补丁见 `patches/gen-atoms-rename.patch`。

### 其余 23 条：对 dsh-ago 无直接冲击（已 grep 确认）
- repo 无 `ctx.agents`/`config.agents`/`createAgent`/`exec-env`/`workspace-root`/
  `working-directory`/`chat-import`/`rewind`/`cua`/`computer`/`app-cast`/`projection` 引用。
- session 相关包 `dsh-session-data`/`dsh-session-projection(-cache)` 等在 rc.2 仍存在；
  export 级改名（session-data-service-binding / session-state-map / session-projection-*）
  由 gen-atoms 动态枚举导出自动吸收，无需手改 atoms.json。
- cua/forge/ptc/pi-ai/app-cast 条目属 web gateway 不启用的特性。

## 已实测零回归（无需改动）
- web app flags 全兼容：`--host/--port/--no-open/--public-url/--trusted-host`(repeat)/
  `--tls-cert/--tls-key`，`--port 0` = OS 自选端口。
- `dsh web --port 0` 实测打印 `dsh web: http://127.0.0.1:<port>/?token=…`，
  `server/start.js` L1921 端口回填格式完全匹配。
- 4 个 web bundle（dsh-base/dsh-web-app/dsh-read-aloud-bundle/
  dsh-experimental-voice-input-bundle）全部存在于 rc.2。
- client slot `settings.general.group.display.item` 仍存在；插件
  `ctx.slots.inject(SLOT, () => ctx.slots.register({name,id,order}, Row))` 签名兼容。
- 膜 WRAP_TABLE 9 包 14 binding 全部 `declared()` 命中、方法在 prototype；
  `executeToolBatch` 在 `dsh-tools/pipeline` 子路径 re-export、`async function` 声明命中。

## 阻塞 / 风险
1. ⚠ 4 个 install-scripts 未允许（环境禁用 approval）：`@deepseek-ai/dsh-subprocess-local`、
   `koffi`(FFI)、`node-pty`(原生)、`protobufjs`。→ koffi/node-pty 原生绑定可能未构建，
   影响终端/IM/Computer Use；基础 web boot 已实测不受影响。
   需在允许 install-scripts 的环境重装，并在 ARM64+bionic 上验证原生绑定加载。
2. 21 vulns（15 moderate/6 high）需安全评审。
3. `--profile web` 在空 DSH_HOME 报「select a profile only once」= 测试产物（无 profile），
   真实 DSH_HOME 已装 web profile，非 flag 兼容问题。

## 需改文件（仅 2 个）
- `scripts/gen-atoms.mjs`：L91/L165/L360/L441 包名改名（exec-host-rename）
- `control/atoms.json`：重跑 gen-atoms.mjs 再生（自动）

## 工作量估算
- gen-atoms 改名 + 再生 atoms.json：0.5h
- 重装（允许 install-scripts）+ 原生绑定/终端/IM/CUA 验证：1–2h
- 全量回归（web boot + 会话/子代理/工具 + 膜策略 + 端口回填）：2–4h
- **合计约 4–6.5h（≤1 人日）**

## 其它
- 不 commit/push、不改 runtime/、不改 repo 现有文件、不重建 APK（本任务约束）。
- 旧版对照 tarball：`/home/444/work/dsh030/old-023/package/lib/index.js`（0.2.3-alpha.4）。


---

## 真机实施结果（2026-12-15，云手机 Android 10 / arm64 / bionic node v26.14.0）

### 产物
| 项 | 值 |
|---|---|
| runtime | `runtime-20261222`：`.tar.zst` 221,462,949 B / sha256 `fce1971c…`；in-app 更新用 `.tar.gz` 305,229,079 B / sha256 `fc8cc11c…` |
| APK | **1,500,631,048 B / sha256 `79d9ee53…197d34`**（`runtime_mode=bundled`，含 `runtime-20261222`） |
| 原生扩展 | `vendor-current/node_modules/node-addon-require-builtin/build/napi/napi-v9-android-arm64/require_builtin.node`（NDK r27c 交叉编译，见 `docs/ANDROID-ADDONS.md`） |
| koffi | 3.5.0 + `@koromix/koffi-android-arm64@3.5.0`（bionic 加载 OK） |

### 升级通道（`/check` → `/apply`，经 0.2.3 App 实测）
- `/check`：拉镜像清单（ECDSA 验签通过）→ `runtimeUpdateAvailable:true`；
- `/apply`：下载 305MB tar.gz（~3MB/s，~1.5min）→ sha256 校验 → 解压 32800 文件/688MB → 切换软链 → 重启 → **健康检查通过** → `runtime.version=0.3.0-rc.2`、`runtimeUpdateAvailable:false`；
- 失败自动回滚也实测两次：① 缺 addon（启动失败）；② 目标目录有 root 残留（EACCES）→ 均自动回滚到 0.2.3，设备可继续用；
- 注意：`RuntimeUpdater` 内置解压器只支持 **gzip**；manifest 必须指向 `.tar.gz`（`.tar.zst` 会 `Not in GZIP format`）。
- 旧缓存分片会导致 `完整性校验失败`（sha 不一致）：更新前清理 `files/runtime-download/` 即可复现/规避。

### 启动与回归
- DSH 0.3.0-rc.2 在 bionic 启动成功：8080=200；dsh.log 无 fatal；6 个 `@dshago` 插件全部 `插件已启用`；控制膜正常 wrap 0.3.0 新包（tools/session/subagent/llm 等）；
- `require('node-addon-require-builtin').requireBuiltin('internal/modules/cjs/loader')` 返回 object；`require('koffi').version` = 3.5.0；
- APK 升级重解压：zstd 49122 条目 / 3.7s，换入后启动 ~10s；
- 回归：e2e **9 PASS / 2 SKIP / 0 FAIL**；gateway-contract `--live` **16 PASS**；gateway2-tests `--live` **OK**；`runtimeUpdateAvailable:false`；
- 默认开关迁移：新增 `LlmGateway.migrateWave4Defaults()`——老 prefs 的旧默认组合（guard/compressVerify/cacheIndex=false, routePolicy=off）一次性迁移到新默认（true/true/true/sprt），用户自定义值不覆盖。

### 官方功能在 Android 的实测结论（详见 `docs/OFFICIAL-FEATURES-030.md`）
- **可用**：连接器 **飞书 / Notion / 腾讯文档 / Linear**（纯 HTTP，npm 安装后激活）；IM **飞书/Lark、QQ**（`@deepseek-ai/dsh-im-bundle` 激活；Telegram 0.3.0-rc.2 无 connector 包）；语音输入/朗读/TTS（经 API）、时间线、会话恢复、MCP/ACP；
- **不可用**：Computer Use（官方 `ui-cua` 仅 macOS/Windows；无 Android 助手）；企微/钉钉/腾讯会议连接器（官方 CLI 无 android-arm64 二进制）；LibreOffice 渲染；sharp 图片处理；node-pty 终端（降级 pipe）；本地 sherpa 语音；
- **插件市场安装注意**：0.3.0 的 `dsh plugin add` 走 pnpm；在 bionic 上 pnpm 9/10/8 对 `@deepseek-ai/*` workspace 安装出现 `Worker pnpm#N exited with code 1`（未定位到根因）；本次连接器/IM 用 **npm install 到 profile + 手写 bundles 列表** 完成安装并验证；后续需修 pnpm 或提供预装脚本。


---

## 第二轮（2026-12-15 晚）：runtime-20261222 / APK 79d9ee53

> 目标：把"官方 0.3.0 功能可用"补齐。产物：runtime `.tar.zst` 249,217,327 B / sha `19b6980e…`；in-app `.tar.gz` 339,008,530 B / sha `67353026…`；APK **1,500,631,048 B** / sha256 `79d9ee53…197d34`。

### 插件市场修复（pnpm worker.js 缺失）
- 根因：`pnpm.cjs` 非自包含，tarball 解包 worker pool 按 `__dirname` 找同目录 `worker.js`；旧 runtime 只打 `pnpm.cjs` 漏 `worker.js` → 任何 `pnpm add` 必报 `Worker pnpm#N exited with code 1`（与 bionic 无关）。
- 修复：`scripts/fetch-pnpm.sh` 同时解出并校验 `worker.js`；`scripts/pack-runtime.sh` 打进 `<runtime>/bin/worker.js`；`server/start.js` 缺文件时告警；`server/prebuilt/pnpm/{worker.js,SHA256SUMS,README.md}` 入库。
- 次生问题：`@larksuite/cli`（feishu 传递依赖）postinstall 显式拒绝 `android-arm64`；`start.js` 新增 `ensureProfileNpmrc()` 幂等 seed `profiles/*/.npmrc`（`ignore-scripts=true`）。
- 真机验证：`dsh plugin add -w @deepseek-ai/dsh-feishu`（不带 `--ignore-scripts`）EXIT=0；IM/企微/钉钉/腾讯会议同法安装成功（21s 装 4 包）。

### 连接器 7/7 + IM
- 新增 `scripts/fetch-connectors-android.sh` → `server/prebuilt/connectors/connectors`（~89MB，不入库）：企微 `wecom-cli 1.3.4`（static arm64）、腾讯会议 `tmeet 1.1.4`（static arm64）、钉钉 `dws 1.0.71`（glibc 动态 + 自包含 `ld-linux` wrapper + glibc 库）、三套 skills、SHA256SUMS。
- `server/connectors-provision.js`：`start.js` 启动时把 `<runtime>/connectors` 同步到 `files/connectors`（保留 dws 自下载缓存），仅当对应 bundle 已安装时把 `binDir/skillsDir` seed 进 profile `cordis.patch.yml`（幂等、不覆盖用户配置）。
- 真机：profile 安装 飞书/Notion/腾讯文档/Linear/企微/钉钉/腾讯会议 + `dsh-im-bundle` 后重启，**7 连接器 + IM 全部激活，无 `did not activate`**；`--dump-config` 确认配置生效。Telegram 无官方 connector 包（404）。
- 认证需真实账号扫码/浏览器授权（`--no-browser` 链接），未做端到端登录。

### node-pty Android PTY
- `scripts/build-node-pty-android.sh` + `scripts/node-pty-android/{pty.h,android-pty-shim.cc}`（bionic 缺 openpty/forkpty/login_tty 的 shim）+ `.github/workflows/build-node-pty-android.yml`；NDK r27c 交叉编译、静态链接 libc++/libc++abi/libunwind。
- 产物 `pty.node`：636,592 B，ELF64 AArch64，NEEDED 仅 `libc.so/libm.so/libdl.so`；落位 `node-pty/prebuilds/android-arm64/pty.node`。
- 真机：`require('node-pty').spawn('/system/bin/sh', ['-c','echo PTY_OK; tty'])` → `PTY_OK` + `/dev/pts/0`（真实 PTY）；DSH 终端不再降级 pipe。

### 仍不可用 / 限制
- **Computer Use (CUA)**：官方 `ui-cua` 仅 macOS/Windows；Android 无助手，无法启用。
- **Telegram IM**：0.3.0-rc.2 无 connector 包。
- 连接器 CLI 官方 README 均声明仅 macOS/Windows 受支持；本方案为实测可用但不受支持的路径，后续官方升级可能变更。
- 连接器需真实账号扫码/授权；dws 首跑会自下载 runtime payload（binDir 需可写，`files/connectors` 已保留缓存）。


### 第三轮（最终）：runtime-20261222 / APK 79d9ee53

- 真机 `/apply` 实测：首轮中间包 `runtime-20261221` 升级成功（下载 339MB/3MB/s、解压 37600 文件/816MB、切换、健康检查通过）；`runtime-20261222` 复测时 **10s 健康检查超时误判**（DSH 实际约 10–20s 就绪，随后 8080=200、e2e 9/2/0），且同名 target 导致无回滚点 → 已将 `RuntimeUpdater.HEALTH_TIMEOUT_MS` 由 **10s → 45s**（`onProgress` 文案同步），并重新构建 APK。
- `runtime-20261222` 内容核对：`server/start.js` sha `0fc08d3b…`、`connectors-provision.js` sha `6d0c1d95…` 与仓库一致；`bin/worker.js`、`connectors/SHA256SUMS`、`node-pty/prebuilds/android-arm64/pty.node` 均在包内。
- 真机验证（runtime-20261222）：7 连接器 + IM 激活无 `did not activate`；`node-pty` spawn `/system/bin/sh` → `PTY_OK` + `/dev/pts/0`；`dsh plugin add -w @deepseek-ai/dsh-notion`（shipped runtime）→ EXIT=0；e2e **9 PASS/2 SKIP/0 FAIL**。
- 最终 APK：**1,500,631,048 B** / sha256 `79d9ee53…197d34`，已真机安装：zstd 解压 37600 文件→新 runtime 健康检查约 20s→8080=200；`.initialized` runtimeLen=249219045；6 插件 + 7 连接器 + IM 全激活、无 `did not activate`；`runtime-20261222` `.tar.gz` 339,024,269 B / sha `485e2a88…`；`.tar.zst` 249,219,045 B / sha `ebb12b85…`。
- 说明：`RuntimeUpdater` 以清单 version 命名 target；对"同版本重装"（version 相同）无回滚点；正常跨版本升级（0.2.3→0.3.0）有回滚点，已实测两次自动回滚。连接器首次启动/重启后生效；`.npmrc` seed 仅影响 `profiles/*`（跳过 `node_modules`）。
