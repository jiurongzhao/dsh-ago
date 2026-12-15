# 未完成计划与已知限制（BACKLOG）

> 基线：**APK 1,500,631,048 B / sha256 `79d9ee53…197d34`**，`runtime-20261222`（DSH 0.3.0-rc.2）。
> 真机验收：e2e 9 PASS/2 SKIP/0 FAIL、gateway-contract 16 PASS、gateway2 OK、6 插件 + 7 连接器 + IM 飞书/QQ、node-pty PTY、插件市场安装成功。
> 本清单记录**尚未完成/明确不可用/仅未受支持路径可用**的事项，按优先级排列；验收完成前不要当作已交付能力。

## P0 — 官方平台限制（当前无 Android 方案）

### 1. Computer Use (CUA)
- **限制**：官方 `ui-cua` 仅 macOS/Windows（`process.platform !== darwin && !== win32` 即 disabled），只有 `dsh-cua-macos` / `dsh-cua-windows` 助手；Android 无助手程序。
- **影响**：官方 CUA 在云手机不可用，不能点/看桌面应用。
- **计划**：跟踪官方是否发布 Android/Linux 助手；若产品确需，另立 Android 无障碍/ADB 自动化方案（**非官方功能**，需单独评审、权限与安全评估）。
- **验收**：官方支持后：插件页启用 CUA → 完成一次真实点击/输入任务；或替代方案完成等价验收。

### 2. Telegram IM
- **限制**：0.3.0-rc.2 无 `@deepseek-ai/dsh-im-connector-telegram`（npm 404）；仅 `dsh-im-telegram-store`，无 adapter/connector 包。
- **现状**：IM 仅飞书/Lark、QQ 可用（`dsh-im-bundle`）。
- **计划**：跟踪官方发版；出现官方 connector 包后加入 profile 与 `connectors/` 文档；用测试机器人验证收发。
- **验收**：Telegram 机器人可绑定并收发消息。

## P1 — 未受支持路径 / 未端到端验证

### 3. 企微 / 钉钉 / 腾讯会议连接器（官方只声明 macOS/Windows）
- **现状**：通过内置 CLI 适配可用——企微 `wecom-cli 1.3.4`（static arm64）、腾讯会议 `tmeet 1.1.4`（static arm64）、钉钉 `dws 1.0.71`（glibc + 自包含 `ld-linux` wrapper + 库 + skills），`connectors-provision.js` 同步 `files/connectors` 并 seed `binDir/skillsDir`。
- **限制/风险**：官方不受支持平台；官方升级可能改产物/依赖；dws 首跑自下载 payload、可能自升级；tmeet GUI 安装涉及 `pendingBuilds` 批准；**真实账号扫码/授权登录未端到端验证**（仅验证版本输出、`--no-browser` 授权链接格式与插件激活）。
- **计划**：每个 DSH/连接器升级后重跑 7 连接器激活冒烟；用测试账号走一遍扫码/授权 + 拉取一条数据；固定 CLI 版本（禁用 dws 自升级）；给 tmeet 明确 `pendingBuilds` 批准说明。
- **验收**：企微/钉钉/腾讯会议各完成一次真实登录与连接器调用。

### 4. node-pty 终端
- **现状**：Android arm64 `pty.node`（636,592 B，静态 libc++，NEEDED 仅 libc/libm/libdl）；真机 `spawn('/system/bin/sh')` → `PTY_OK` + `/dev/pts/0`；CI `build-node-pty-android.yml` 成功。
- **未验证**：resize/SIGWINCH、Ctrl-C/信号、长输出/UTF-8、DSH 终端 UI 完整交互、多次会话/退出清理。
- **计划**：在 DSH 侧栏终端做一轮交互 E2E（resize、Ctrl-C、粘贴中文、退出）；DSH/node 升级时同步重编 `pty.node` 并重跑；失败回滚：删除 `node-pty/prebuilds/android-arm64` 即回 pipe。
- **验收**：终端 UI 交互 E2E 通过并记录。

### 5. 应用内更新（RuntimeUpdater）
- **5.1 同版本重装无回滚点**：target 目录名按清单 version（`runtime-<ver>`）；同版本重装时 target 与当前相同 → 无上一版可回滚（正常跨版本升级 0.2.3→0.3.0 有回滚点，已实测两次自动回滚）。计划：target 唯一化/保留 active；验收：同版本 apply 失败可回滚。
- **5.2 下载源单点**：`runtime/manifest.json` 的资产 URL 指向镜像 `39.106.131.12`；GitHub Release 已上传 `runtime-20261222.tar.gz` 作为备份，但 RuntimeUpdater 无资产级多 URL 回退。计划：清单支持 `urls[]` 回退或在清单来源切换时同步切换资产源；验收：镜像不可达时仍能完成更新。
- **5.3 残留分片**：旧 `runtime-download/*.part` 会导致 sha 不一致（已自动删坏分片；本次手工清理）；计划：启动/更新前清过期分片。
- **5.4 健康检查 45s**：0.3.0+连接器/IM 冷启动约 10–20s，已由 10s 调至 45s；验收/监控：不同设备冷启动耗时统计。

### 6. 插件市场与 pnpm
- **现状**：`worker.js` 缺失根因已修；`profiles/*/.npmrc` seed `ignore-scripts=true`（绕过 `@larksuite/cli` 拒绝 android-arm64 的 postinstall）；真机 `dsh plugin add` 成功。
- **限制**：`ignore-scripts=true` 会跳过所有依赖 postinstall，需要原生编译的插件（非预编译）需单独处理/NDK 构建；`start.js` 只对启动时已存在的 profile seed `.npmrc`，**启动后新建的 profile** 需下次启动生效；未做真实 UI 点击安装（走 CLI 等价路径）。
- **计划**：GUI 插件页实际点击安装一次；对带 native postinstall 的插件建立白名单/构建文档；新 profile 创建后补 seed。
- **验收**：GUI 安装连接器/IM 成功且重启后配置保留。

## P2 — DSH 0.3.0 功能降级 / 原生缺口

| 能力 | 现状 | 计划 |
|---|---|---|
| sharp 图片处理 | 无 Android 预编译 → 降级（仅 CUA 用） | 如启用 CUA/图片功能再交叉编译 libvips；否则不处理 |
| sherpa-onnx 本地语音 | 无 Android 预编译 → 本地 STT/TTS 不可用 | 当前语音走 DeepSeek API 可用；如需本地模型再编 |
| SQLite 会话持久化 | `@deepseek-ai/node-addon-system` 无 bionic 构建 → jsonl 兜底 | 需要时 NDK 编 `system.node`；验收重启后会话完整 |
| LibreOffice 渲染 | 无 bionic 包 → Office 预览不可用 | 低优先；文档已注明 |
| Landlock / flock | bionic 无 syscall/加锁降级（`flock-shim`） | 并发锁/沙箱强度受限，记录在 `docs/NATIVE-DEPS-030.md` |
| 文档/验收覆盖 | 连接器未做真实登录；fetch 脚本"全新网络下载"与普通用户权限拒绝分支未验证；e2e 默认 SKIP 云聊天/本地启停 | 补测试：真实账号登录、fetch 冷启动、非 root 权限、`--with-local` 本地聊天闭环 |

## P3 — 发布与运维

- **镜像可能失效**：`39.106.131.12` 与云手机同生命周期，可能下线；权威源为 GitHub Releases（APK `apk-latest`、`runtime-20261222` 含 `.tar.zst`/`.tar.gz`/connectors 归档/校验和）。已补：`scripts/fetch-github-asset.sh`（并行 Range + 加速源回退 + size/sha256 校验）与 `docs/DOWNLOAD-MIRRORS.md`（实测可用性、校验清单）。计划：把 `runtime/manifest.json` 资产 URL 多源回退做到 GitHub；文档中明确镜像仅加速。
- **资产归档**：`connectors-android-arm64.tar.zst` 与 `runtime-20261222.tar.gz` 已补传 GitHub Release；`server/prebuilt/connectors/` 仍不入库（用 `scripts/fetch-connectors-android.sh` 重建，缓存/网络依赖需验证）。
- **未完成的功能级需求**（如后续用户提出）：CUA 替代方案、Telegram IM、原生图片/语音、S3-FIFO/RAPTOR 树检索接线（记录于 `docs/INTEGRATION-GATEWAY2.md`）。
