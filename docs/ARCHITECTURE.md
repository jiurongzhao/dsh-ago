# DSH AGO 架构总览（开发者向）

> 定位：`dsh-ago` 是 DSH（DeepSeek Harness）官方客户端之外的非官方自研衍生工程（包名 `com.dshago`），
> 目标是把「DSH 官方 Web 控制台 + 本地 LLM + 受限 Linux 沙箱」打包进**单机全内置 APK**，在 8GB 级手机上离线可用。
> 本文面向二次开发/验收者，只描述架构与扩展点，不改任何既有文档。路线图见 [docs/INDEX.md](INDEX.md) 与 [docs/HIGHLIGHTS.md](HIGHLIGHTS.md)。

## 1. 总览：四层与数据流

```
┌─ ① Android 层  app/src/main/java/com/dshago
│   InitActivity(首启解压/进度) ─ MainActivity(内嵌 Chromium WebView + 降级 WebView)
│   DshServerService(前台常驻, 保持 node 存活) │ FloatingTerminalService(悬浮终端)
│   DshAccessibilityService │ BootReceiver │ RootBootstrap/RootNodeLauncher(su+nohup)
│   PermissionGate(启动零弹窗/按需授权) │ AssetExtractor/TarGzExtractor/ZstdNative
│   RuntimeUpdater/AppUpdater/KernelUpdater/ManifestVerifier ─ UpdateControlServer(控制面)
│     │ 拉起/喂参数
├─ ② Runtime 层  server/start.js（反代 + 控制面 + 健康/回滚）+ vendor-current/DSH 0.3.x
│   prebuilt/bionic-node, prebuilt/pnpm.cjs(shim) │ plugin/(6 bundle) │ control/(控制膜)
│   linux-payload.tar.gz + proot + Alpine(受限 Linux) │ llama-server + Qwen3-1.7B(UD-Q4_K_XL)
│     │ :8080 反向代理(含 WS 升级)          │ :18091 LLM 网关
├─ ③ 网关层  LlmGateway(路由/瓦片/压缩/缓存/预算/SharedPlan/监督者) + LlmEngine(本地模型)
│   路由模式 auto|direct|scp|rule|local|cloud|hybrid → 能力瓦片(prefix/cache/middle/…)
│   localResidency off|ondemand|always(默认 ondemand) │ UpdateControlServer /v1/* /llm/*
│     │ OpenAI 兼容 /v1/chat/completions
└─ ④ Agent 层  DSH 官方 Web UI（会话/工具/subagent/acme-gateway）
      控制膜 control/hook.mjs 以 NODE_OPTIONS=--import 注入 + reasoning-modes/linux 插件
      离线算法库(RAPTOR/MemoryOS·次模压缩·缓存索引·Local Verifier·SPRT·Query-aware)
```

**数据流（一次请求）**：Web 请求 → `:8080` 反代(补 token/剥 cookie) → DSH 子进程 → 工具/bash 走 `bin/pnpm` shim → proot+Alpine 执行；
LLM 请求 → `LlmGateway` 按模式/瓦片/预算路由 → 本地 `llama-server`(动态驻留) 或云端 → 压缩/缓存/事实表 → 返回。
**观测**：`/__dshago/health`、`/__dshago/metrics`、`/__dshago/v1/capabilities`；控制面走 `127.0.0.1` + 票据。

## 2. 组件职责表

| 文件 / 目录 | 职责 | 关键入口 / 路由 | 验证 |
|---|---|---|---|
| `app/.../InitActivity.kt` | 首启解压引导、探活 8080、跳转 Main | `FirstRunInitializer.run`、`probeReady` | 真机首启 <— 秒开 |
| `app/.../FirstRunInitializer.kt` | 解压 runtime/模型/插件、`.initialized` 校验、统一拉起 | `run`/`isInitialized` | 首启日志 |
| `app/.../DshServerService.kt` | 前台常驻服务，node 意外退出自动拉起 | `startMonitor`/`start` | 杀 node 观察自愈 |
| `app/.../RootNodeLauncher.kt` | root 下 `su+nohup` 起独立 node 进程 | 经 DshServerService 调用 | root 机型验证 |
| `app/.../EmbeddedChromium.kt` + `ChromiumProvisioner.kt` | 内嵌 Chromium，降级系统 WebView | MainActivity 加载 | Web 控制台可用 |
| `app/.../LlmGateway.kt` | LLM 统一网关：路由/瓦片/压缩/缓存/预算/SharedPlan/监督者 | `route(ctx,body)`、`applyTiles` | `/llm/gateway/stats` |
| `app/.../LlmEngine.kt` | 本地 llama-server 启停/参数/状态 | `start/stop/status/stateSave` | `/llm/status` |
| `app/.../UpdateControlServer.kt` | 控制面 HTTP 服务(回环 + Unix socket) | `route()`、`/status /check /apply /tier /v1/* /llm/*` | `GET /v1/capabilities` |
| `app/.../RuntimeUpdater.kt` | runtime 下载/校验/解压/切换/回滚 | `check`/`apply`/`verifyLayout` | `POST /check` |
| `app/.../AppUpdater.kt` + `KernelUpdater.kt` | APK/kernel 下载与安装意图 | `check`/`install` | `GET /v1/apk-check` |
| `server/start.js` | dsh 子进程管理/握手/反代/401-303 重试 + 控制面 | `handshakeOnce`、`forwardHttp`、`serveHealth` | `node server/start.js` |
| `server/control-auth.js` / `rate-limit.js` / `circuit-breaker.js` / `single-flight.js` / `flags.js` | 控制票据、限流、熔断、单飞、开关 | `makeCtrlGate`、`featureFlags.resolve` | `node --test server/test` |
| `control/hook.mjs` | L2 ESM 控制膜，`--import` 注入 dsh 子进程 | 顶部 import `capability-engine.mjs`，matrix deny 后追加 `capabilityDecision` | `node --test control/test/capability-engine.test.mjs`(11/11) |
| `control/policy.json` / `policy-matrix.json` / `capability-policy.json` | 分档策略(instant/thinking/pro/deep-research)与能力矩阵 | `defaultProfile:"thinking"` | 加固后拦截 17/17 |
| `control/*-shim.mjs`(pm/seccomp/flock) | PM 垫片、seccomp denylist、Android 写租约解除 | 第二 `--import` 注入 | 无 root fail-open |
| `plugin/*/cordis.patch.yml` | 6 个 bundle 的 Cordis 声明(insert id/name) | reasoning-modes/linux/context-curator/skills/team/tool-rag | `pnpm run dev:web` 重建 |
| `runtime/manifest.json` | runtime 清单(schema/version/size/sha256/url) | 强校验缺一不可 | 校验 sha256 |

## 3. 扩展点

- **plugin bundle**：`plugin/<name>/` 内含 `cordis.patch.yml`（`insert: [{id,name}]`），由 plugin_manager 链接进 profile 的 `node_modules`；
  应用期用 `server/start.js` 的 `pluginPatchFiles()` 收集为 `--patch` 覆盖层。新增 bundle = 新建目录 + 写 patch + 在 profile 安装。
- **控制策略热重载**：`control/policy.json` / `policy-matrix.json` 等为唯一配置源，`hook.mjs` 顶部加载 `capability-engine.mjs`
  （`loadCapability`/`fs.watch`）；改完重载即可，无需改代码。新增能力档：扩 `profiles` + matrix 的 `tiers`。
- **`server/start.js` 控制面**：`/__dshago/*` 路由（bridge/ctl/linux/pause/resume/tier/mode/operator/session/metrics/v1/health）。
  新增观测/运维端点在此层挂载，配合 `control-auth.js` 票据门 + `rate-limit`。
- **`LlmGateway` 配置项**：`mode`、`tiles`（prefix/cache/middle/tools/shrink_*/tools_off/facts/plan/rule/local/cloudsum）、
  `semanticVerify/minSim/margin`、`budgetTokens/budgetUsd/budgetWallMs`、`supervisorEnabled`、`localResidency`；
  `LlmEngine` 的 `kvQuant(--cache-type-k q8_0 -v q4_0)`、`lookup(--lookup-cache-dynamic)`、`ubatch=512`、`-t 6`。
  均可经 `POST /llm/config` 热改（`UpdateControlServer` 解析）。
- **插件 SDK**：本工程未提供独立 SDK；能力复用 DSH 官方 Cordis 插件机制（`dsh.client`/Loader 行），第三方子智能体通过 `acme-gateway` 接入验收。

## 4. 启动 / 升级 / 自愈时序

- **首次安装**：安装 APK → `InitActivity` → `FirstRunInitializer` 解压 runtime(slim tar.zst)+Qwen3 模型+插件 → 写 `.initialized`
  → 拉起 `DshServerService` → `node server/start.js` → 握手上游 token → `:8080` 就绪 → 进 MainActivity(Web 控制台)。
- **APK 升级**：`AppUpdater.check` 读 GitHub Release → 下载到 `cache/apk-update` → 安装意图 → 新 APK 启动时
  处理旧服务残留/重解压/停旧服务，`:8080` 恢复约 11s。
- **CaMeL 8c/8d 自愈**：`.initialized` 校验 + 90s 健康检查 + 回滚 + 5s 看门狗；失败自动退回兜底交互。
- **runtime 回滚**：`RuntimeUpdater` 保留 `runtime.previous`，新版本校验(size+sha256)或启动健康检查失败即回滚
  （ENGINE-UPGRADE 机制，见 [docs/ENGINE-UPGRADE.md](ENGINE-UPGRADE.md)）。

## 5. 开发与验收流程

- **第三方子智能体**：通过 `acme-gateway`（见 [docs/ACCEPTANCE-acme-gateway.md](ACCEPTANCE-acme-gateway.md)）接入，root 环境逐项验收。
- **测试/评测/真机**：单元测试 `node --test server/test` 与 `control/test`；评测底座已验收（HIGHLIGHTS ⑤）；
  真机基线 = APK 1,433,817,096 字节、decode≈27 tok/s、40 并发 40/40。
- **契约/QA 脚本**：`server/test/`（19 文件，含 smoke/update-check/warmup）、`control/test/`；回归见 [docs/REGRESSION.md](REGRESSION.md)。
- **约束**：不训练模型、不调用官方 API、面向 8GB 手机；验收以 root 真机为准，构建/校验见 [docs/BUILD.md](BUILD.md) / [docs/VERIFY.md](VERIFY.md)。

## 6. 已知限制与下一步

- 离线算法库（HIGHLIGHTS ⚠️）尚未接入网关主链路：RAPTOR/MemoryOS、次模压缩、缓存索引、Local Verifier、SPRT、Query-aware。
- Prompt Lookup 投机解码当前设备不支持，默认关闭（`lookupEnabled=false`，可回滚开关）。
- 控制膜为启发式边界：首 token 白名单、前缀匹配、参数级 taint 仅进程内（详见 [docs/CAMEL-MEMBRANE.md](CAMEL-MEMBRANE.md)）。
- 单设备本地架构，无远程协同/多端；权限按需申请（启动零弹窗）。其余见 [docs/KNOWN-LIMITS.md](KNOWN-LIMITS.md)。

## 7. 文档地图

- 入门：`FIRST-RUN` → `KNOWN-LIMITS` → `FEATURES`（INDEX 建议阅读序）。
- 特性/旗舰三态：`HIGHLIGHTS`、`FEATURES`、`MODES`、`LOCAL-RESIDENCY`、`SELF-CONTAINED`。
- 安全与膜：`CAMEL-MEMBRANE`、`REFERENCES`、`SECCOMP-SHIM`（INDEX 架构类）。
- 内存/离线库：`MEMORY-OS`。
- 升级/构建/验收：`ENGINE-UPGRADE`、`BUILD`、`VERIFY`、`REGRESSION`、`ACCEPTANCE-acme-gateway`、`PERMISSIONS`。
- 规划：`ROADMAP`。全量索引见 [docs/INDEX.md](INDEX.md)。
