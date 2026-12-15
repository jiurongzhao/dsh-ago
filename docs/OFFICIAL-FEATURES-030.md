# DSH 0.3.0-rc.2 官方功能 AGO（Android）兼容评估

> 评估人：official-features（lead 子代理）｜依据：vendor-0.3.0-rc.2 全量包（389 项）+ 线上 web profile + `--dump-config` 实测。范围：官方出厂功能在 Android（arm64/bionic）上的开箱可用性。

## 一、总体结论

1. **硬阻断：`node-addon-require-builtin`** 是 `dsh-app-boot` 的硬依赖（`dependencies`，非 optional），在 profile-resolution 关键路径无条件 require，无 JS 回退/无环境变量降级。其可选预编译仅 9 个平台，**无 android/bionic**；bionic node 的 `process.platform` 为 `android`，loader 走 `runtimeSuffix()=android-arm64`（实测 dsh.log 报 `No usable native binding found for node-addon-require-builtin-android-arm64 (auto)`），会依次找 optional 包 `node-addon-require-builtin-android-arm64`（npm 不存在）与本地 `build/{napi|nodeabi}/{napi-v9|node-v147}-android-arm64/require_builtin.node`。**必须为 Android arm64/bionic 构建**（详见 `docs/NATIVE-DEPS-030.md`）。
2. **CUA（Computer Use）**：`ui-cua.enabled` 默认 false，且 dump-config 实测 `disabled: !!js process.platform !== 'darwin' && process.platform !== 'win32'` —— 仅 macOS/Windows。Android 上不可用、也无需启用。
3. **IM（飞书/QQ/Telegram）**：npm 上存在官方 `@deepseek-ai/dsh-im-connector` / `-lark` / `-qq` / `dsh-client-ui-im-connector`（next=0.3.0-rc.2），但**不在 0.3.0-rc.2 vendor / web profile 默认 bundle 内**；需要单独安装启用（插件市场/npm），非开箱即用。
4. **koffi FFI 系**：vendor 是 koffi 3.1.1，只带 `@koromix/koffi-linux-arm64`（glibc，不能用于 bionic）；**实测升 `koffi@3.5.0` + `@koromix/koffi-android-arm64@3.5.0` 后可在 bionic node 加载成功** → 需在打包时升级/补 Android 包，非启动阻塞。

## 二、Bundle / Profile 模板

- 模板：`acp`=[base,acp-app]、`web`=[base,web-app]、`headless`=[base,headless]、`sdk`=[base,sdk-app]、`sdk-preset`=[…,sdk-preset]、`sdk-minimal`=[sdk-minimal]、`cua-mcp`=[cua-mcp]。
- 可选 bundle（18，出厂携带默认关）：timeline / office-frame-forwarding / session-search / ralph / terminal / badge-skill / session-titles / voice-input / read-aloud / cot-translation / auto-review / inspector-profile / liveshare / plugin-market / tool-worktree / forge / session-auto-resume / client-ui-connectors / client-ui-exec-host。
- 连接器 bundle（7，出厂不带，需单独装）：feishu / wecom / dingtalk / tencent-meeting / notion / tencent-docs / linear。
- 退役：experimental-schedule、agent-team-profile、personalized-recommendations、deepseek-chat-import（`dsh-deepseek-chat-import` 包仍在 vendor 但标记 RETIRED）。

## 三、功能 × Android 兼容速查

| 功能 | 包/bundle | Android 结论 |
|---|---|---|
| Computer Use (CUA) | dsh-cua(-macos/-windows)/computer-use | ❌ macOS/Win only，默认关 |
| 飞书/QQ/Telegram IM | npm `@deepseek-ai/dsh-im-connector`(+lark/qq)/`dsh-client-ui-im-connector`，未入默认 bundle | ⚠️ 需单独安装启用（非开箱）；安装可行性待真机验证 |
| 飞书/企微/钉钉/腾讯会议/Notion/腾讯文档/Linear | CONNECTOR_BUNDLES | ✅ 纯 HTTP，无原生依赖，可单独装 |
| 语音输入 | experimental-voice-input-bundle | ✅（STT 经 API/账号，非本地原生） |
| 朗读/TTS | read-aloud-bundle / text-to-speech | ✅（TTS 经 deepseek API） |
| 本地 STT(SenseVoice) | dsh-experimental-speech-to-text-sensevoice | ⚠️ 本地模型，Android 待验证 |
| 时间线 | dsh-timeline | ✅ |
| 会话自动恢复 | dsh-session-auto-resume | ✅ |
| SQLite 会话持久化 | dsh-session-persistence-sqlite | ⚠️ 依赖 node-addon-system（见 native 清单） |
| 文件系统 | dsh-fs-local | ✅（koffi，Android 就绪） |
| Office 转发/LibreOffice 渲染 | office-frame-forwarding / app-cast | ⚠️ LibreOffice kit 仅 glibc arm64，无 bionic |
| MCP 客户端/exec-host | dsh-mcp-client / dsh-exec-host | ✅（tool-registry-native 为纯 JS execFile） |
| ACP / 远程访问 | dsh-acp(-app) / api-remote-access | ✅ |
| 图片处理(sharp) | dsh-cua/dsh-cua-windows | ❌ 仅随 CUA（本就不可用） |

## 四、配置兼容性（`--dump-config` 实测，1524 行）

- `acme-gateway`（openai-completions, baseURL chat.duoyuanx.com/api/codex/v1, apiKeyEnv ACME_GATEWAY_KEY, models deepseek-v4-pro/v4.1-flash/glm-5.4/kimi-k3）—— **存在并注入**（dump L85-100）。
- `subagent-model-selection-settings`：enabled=true，allowedModels=4（acme-gateway），default acme-gateway/deepseek-v4-pro —— **存在**（L502-516）。
- `agent-default-model`：deepseek-account/deepseek-v4-pro/reasoningEffort=max —— **存在**（L57-63）。
- `ui-cua`：`disabled: !!js process.platform !== 'darwin' && process.platform !== 'win32'` —— **确认仅 macOS/Win**（L809-812）。
- `dsh-im` / `im-connector` / `ui-im`：**dump-config 零命中** → IM 不在 web profile 配置，证实「IM 不进 bundle」。
- `ctx.agents`：为运行时上下文键（v0.2.3-alpha.4 后 agent 创建/launcher 标识迁入），非 config 键，dump 不含属正常。
- 机制：`--dump-config` 走 include 插件 patch 算法合成，**不 boot、不触发 require-builtin**（实测 exit=0）；仅 `--dump-config-schema` 会走 `collectConfigSchemas` 触发原生拦截。

## 五、Android 开箱清单（建议交付口径）

- **可用**：核心会话/agent/LLM、koffi 系文件系统、连接器（飞书/企微/钉钉/腾讯会议/Notion/腾讯文档/Linear）、语音输入/朗读/TTS、时间线、会话恢复、MCP/exec-host、ACP/远程访问。
- **不可用（官方平台限制）**：CUA（`ui-cua` 仅 darwin/win32；无 Android/Linux 助手）、LibreOffice 渲染、sharp 图片处理。
- **需安装启用（官方包在 npm，未进默认 bundle）**：连接器（feishu/wecom/dingtalk/tencent-meeting/notion/tencent-docs/linear）、IM 连接器。
- **需 bionic 原生构建（仅此两项为硬门槛）**：`node-addon-require-builtin`、`@deepseek-ai/node-addon-system`。详见 `native-deps-bionic.md`。


---

## 附：与原报告的口径校正（2026-12-15，root 按实测修正）

- **loader 落位**：bionic node `process.platform=android` → 路径是 `android-arm64`（不是 `linux-arm64-musl`）；见 `docs/NATIVE-DEPS-030.md` 真机日志。
- **koffi**：vendor 3.1.1 的 glibc 包不可用；需升级 `koffi@3.5.0` + `@koromix/koffi-android-arm64@3.5.0`（真机实测可加载）。
- **连接器 / IM**：官方 npm 包存在（`next=0.3.0-rc.2`），定位为「需安装启用」而非「不可用」；CUA 才是官方平台锁死（仅 macOS/Windows）。
- 权威原生依赖结论以 `docs/NATIVE-DEPS-030.md` 为准。


---

## 真机启用结果（2026-12-15，DSH 0.3.0-rc.2 + runtime-20261222）

- profile（`dsh-home/profiles/web`，npm 安装 + bundles 列表）启用：`dsh-feishu`、`dsh-notion`、`dsh-tencent-docs`、`dsh-linear`、`dsh-im-bundle`、`dsh-client-ui-connectors`；
- 真机启动：`--dump-config` 1491 行含 `feishu/notion/tencent-docs/linear`、`im-http/im-core/im-markdown/im/im-session-commands/im-connector/im-connector-ui/im-connector-lark/im-connector-qq`、`client-ui-connectors`；8080=200、无 `did not activate` 警告；
- 不可激活（官方缺 Android 二进制）：`dsh-wecom`（`@wecom/cli-android-arm64` npm 不存在）、`dsh-dingtalk`（`dws` 无 android-arm64 archive）、`dsh-tencent-meeting`（`@tencentcloud/tmeet` 无 android 可执行）→ 已从本机 profile 移除；
- IM：`@deepseek-ai/dsh-im-bundle@0.3.0-rc.2` 自带 lark/qq adapter；Telegram 无 connector 包（仅 `dsh-im-telegram-store`），0.3.0-rc.2 不可用；
- CUA：`ui-cua` 在 `process.platform` 非 darwin/win32 时 `disabled`；Android 无法启用（官方限制，非配置问题）；
- 插件市场安装：`dsh plugin add` 依赖 pnpm，bionic 上 pnpm workspace 安装 `@deepseek-ai/*` 会 worker 崩溃；本次用 npm 安装绕过（后续需修）。


---

## 第二轮补齐结果（2026-12-15 晚，runtime-20261222 / APK 79d9ee53）

- **连接器 7/7**：飞书、Notion、腾讯文档、Linear、企微、钉钉、腾讯会议全部真机激活（企微/钉钉/腾讯会议通过 `connectors/` 内置 CLI+skills 与 profile `binDir/skillsDir` 配置；详见 `docs/CONNECTORS-ANDROID.md`）；此前"企微/钉钉/腾讯会议缺 Android CLI"已被适配解决。
- **IM**：飞书/Lark、QQ 可用（`dsh-im-bundle`）；Telegram 仍无 connector 包（npm 404）。
- **插件市场**：修复 pnpm `worker.js` + seed `.npmrc ignore-scripts=true`；真机 `dsh plugin add` 成功安装 feishu/IM/企微/钉钉/腾讯会议（详见 `docs/PLUGIN-INSTALL-ANDROID.md`）。
- **终端**：node-pty Android `pty.node` 真机 `spawn` 输出 `PTY_OK` + `/dev/pts/0`，终端恢复 PTY（详见 `docs/NODE-PTY-ANDROID.md`）。
- **CUA**：仍不可用（官方平台限制：`ui-cua` 仅 macOS/Windows，无 Android 助手）。
