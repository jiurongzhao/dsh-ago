# DSH AGO

> **非官方衍生工程**（2026-12-09 创建）· 把 **DeepSeek Harness（DSH）** agent 运行环境与本地小模型装进 Android 手机。
> 仓库：[jiurongzhao/dsh-ago](https://github.com/jiurongzhao/dsh-ago) · 包名：`com.dshago`
> 与 DeepSeek 官方无关，不代表官方立场。许可证与第三方来源见 [`LICENSE`](LICENSE) 与 [`NOTICE`](NOTICE)。

---

## 项目简介

**DSH AGO** 是一个 Android 应用与配套工程仓库，目标是在手机本地跑起一套可用的 DSH agent 环境：

- **Web 控制台**：App 内嵌 Chromium（或降级系统 WebView）加载本机 DSH 官方 Web 界面；DSH 官方内置 sidebar 终端插件随 Web 界面提供，8080 反代支持其 WebSocket 升级（终端实际显示/交互以真机为准）。
- **本地小模型**：全内置包携带 **Qwen3-1.7B-Instruct UD-Q4_K_XL**，用作长会话压缩/本地辅助，并支持动态驻留与空闲卸载。
- **LLM 网关**：App 内提供 OpenAI 兼容网关（`127.0.0.1:18091`），支持多模式压缩、预算控制、令牌桶、精确/语义缓存、共享计划、监督者与压缩引擎。
- **DSH agent 插件**：`@dshago/dshago-reasoning-modes`（推理档位）与 `@dshago/dshago-linux`（内嵌 Linux 环境）+ 4 个离线库 bundle（tool-rag/skills/team/context-curator，空 `apply()` 可加载），以及运行时控制膜 `control/`（membrane）。
- **自包含运行时与自愈**：私有目录内的 bionic Node 运行时、事务式运行环境升级、90s 健康检查、失败回滚、插件自动投放、按需权限（启动零弹窗）。

当前最新**全内置 APK** 由三部分构成：

```
全内置 APK = runtime（release runtime-20261222，DSH 0.3.0-rc.2 + Android 原生扩展 + 连接器/PTY）
           + 模型 Qwen3-1.7B-Instruct UD-Q4_K_XL（release llm-qwen3-1.7b）
           + 应用（Android 壳 + 服务端 + 插件 + 控制膜）
```

> 本仓库是**非官方衍生工程**。`app/`、`server/`、`scripts/`、`plugin/`、`control/` 等自研内容与上游 DeepSeek Harness 无隶属关系；`vendor/` 中的 DSH 发布包由脚本按需拉取，**不入库**（见 [`.gitignore`](.gitignore) 与 `scripts/update-vendor.sh`）。

### 仓库内容一览

| 路径 | 说明 |
| --- | --- |
| `app/` | Android 壳工程（Kotlin，`com.dshago`）：初始化、Web 容器、本地推理引擎、LLM 网关、控制面、更新与权限层 |
| `server/` | Node 反向代理与 DSH 子进程管理（`start.js`）、控制面鉴权、限流、熔断、测试 |
| `plugin/` | `@dshago` DSH 插件：推理档位、Linux 环境 + 4 个离线库 bundle（tool-rag/skills/team/context-curator）；`plugin-sdk/` 最小插件 SDK |
| `control/` | 控制膜 `hook.mjs`、策略矩阵、审计、operator/反馈/闭环等深控运行时组件 |
| `native/` | seccomp / ptrace / preload / fuse / zstd 等原生模块与构建脚本 |
| `scripts/` | 构建、打包、发布、运行时更新、vendor 更新、编译校验脚本 |
| `tools/` | DSH hybrid provider 配置模板、llama.cpp 工具调用 schema/校验工具 |
| `runtime/` | 运行时更新清单（`manifest.json` 与签名） |
| `configs/`、`kernel/` | 终端调优配置、浏览器内核清单 |
| `docs/` | 约 115 篇设计与实测文档（总索引见 [`docs/INDEX.md`](docs/INDEX.md)） |
| `LICENSE`、`NOTICE` | 第三方代码许可证全文、来源/版本/非官方声明 |

> **仓库不存放体积产物**：`vendor/`、`node_modules/`、`runtime.tar.gz/.zst`、模型 GGUF 等都在 `.gitignore` 中，由构建脚本或 Release 资产提供；详见 [`docs/BUILD.md`](docs/BUILD.md)、[`docs/MANUAL-BUILD.md`](docs/MANUAL-BUILD.md)。

---

## 核心亮点

| 亮点 | 说明 |
| --- | --- |
| **全内置、装完即用** | 最新全内置 APK 同时包含 runtime（`runtime-20261222`，内置 **DSH 0.3.0-rc.2** + Android `require-builtin` 原生扩展 + koffi 3.5.0 + 连接器 CLI/PTY）、Qwen3-1.7B-Instruct UD-Q4_K_XL（`llm-qwen3-1.7b`）与应用；首启自动解压并启动本地服务 |
| **本地小模型动态驻留** | `localResidency=off / ondemand / always`（默认 `ondemand`）：首次请求约 0.6s 规则回退并后台拉起，就绪约 2.7s；空闲 10 分钟自动卸载 |
| **长会话显著省 token** | 混合压缩下，长会话云端 prompt 可从 **2552** 降到 **254–390（−85%～−90%）**；规则压缩约 **−47%**；短会话不压缩 |
| **LLM 网关省钱/压缩/缓存** | 模式 `auto/lean/frugal/hybrid/custom` 等 + 能力瓦片；USD/token/wall 预算与令牌桶；精确 + 近似/语义缓存；共享计划；监督者；压缩引擎 |
| **agent 侧增强** | 官方设置页「推理模型」四档位（`instant/thinking/pro/deep-research`）、自动档位预览/开关、`/__dshago/health` 观测；`@dshago/dshago-linux` 提供内嵌 proot + Alpine Linux 环境 |
| **DSH 0.3.0-rc.2 底座升级** | vendor 0.2.3-alpha.4 → **0.3.0-rc.2**（665 包）；补 Android arm64 原生扩展 `node-addon-require-builtin`（NDK 交叉编译）+ koffi 3.5.0；真机 `/check`→`/apply` 从 0.2.3 升级 0.3.0 成功，失败自动回滚；`atoms.json` 863 条 |
| **官方 0.3.0 功能** | 连接器 **7/7 可用**（飞书/Notion/腾讯文档/Linear/企微/钉钉/腾讯会议，企微/钉钉/腾讯会议用内置 CLI+skills 与 binDir 适配）；IM 飞书/QQ；插件市场安装修复（pnpm worker.js + `.npmrc` ignore-scripts）；node-pty Android PTY；CUA 官方仅 macOS/Windows；Telegram IM 0.3.0-rc.2 无 connector（详见 `docs/CONNECTORS-ANDROID.md`、`docs/OFFICIAL-FEATURES-030.md`） |
| **控制膜（membrane）** | `control/hook.mjs` 以 `--import` 注入 DSH 子进程，提供分档策略、审计、文件/网络策略与沙箱；不改动 vendor |
| **自愈与事务升级** | `.initialized` 标记校验 runtime 完整性；启动/升级健康检查 90s；失败先停服务再安全回滚；`@dshago` 插件自动投放；5s 看门狗守护 |
| **按需权限** | 启动与后台零权限弹窗、零 `su` 探测；权限入口只在需要时由用户点击触发；无障碍服务默认空实现 |
| **平台化（Wave4）** | 控制面 v1（`/__dshago/v1/capabilities|health|mode` + 统一错误，旧路由兼容）；最小插件 SDK（manifest schema/校验器/mock host/示例/8 测试）；6 个插件 bundle 全部可被 DSH 正常加载 |
| **压缩算法可切换** | `compressAlgo=legacy|submod|qaware`（默认 legacy 不变；次模 CELF / Query-aware + 预算 DP 已接入 `ContextEngine`，`/llm/config` 校验回显、`stats` 可观测、可回滚） |
| **安全加固** | CaMeL 红队加固：membrane 45/45、误伤 0/11、单测 13/13；注入评测 45 条；static 34/34 |
| **网关第二批接线** | LocalVerifier 守门/压缩保真、SPRT/AdaptiveRouter 路由策略（off/sprt/bandit）、CacheIndex、OTel JSONL 追踪、RAPTOR/MemoryOS 记忆 API（`/llm/memory/add|retrieve`）；**全部默认关闭、可回滚、`stats` 可观测** |

### 旗舰算法与评测底座（①–⑰）

> 由第三方子智能体实现、root 逐项验收；三态：**✅已验收**（已接网关/真机实测）、**⚠️离线库**（纯 Kotlin/ESM 库已提交并评测、尚未接进网关）、**🔄进行中**。实测汇总见 [`docs/HIGHLIGHTS.md`](docs/HIGHLIGHTS.md)。

| # | 旗舰 | 实测 / 验收 | 状态 |
| --- | --- | --- | --- |
| ① | 验证型语义缓存 vCache | LlmGateway 已接：top1/top2 边际 + 极性签名；默认 `semanticVerify=true, minSim=0.92, margin=0.04`；probe/cache 计数与 config 持久化 | ✅已验收 |
| ② | 免训练投机解码 + KV 量化 | KV 量化 q8_0/q4_0 + ubatch 512 + threads 6 默认开启，真机 health=200；Prompt Lookup 当前设备二进制不支持、默认关闭 | ✅已验收 |
| ③⑥ | RAPTOR + Memory OS | top-1 召回 3/3、token −91%（267→25） | ⚠️离线库 |
| ④ | CaMeL 能力控制膜 | capability-engine + policy + hook 接入已提交（10 单测）；security-eval 基线 11/17、6 个漏拦由 harden 策略加固中 | ⚠️已提交（加固中） |
| ⑤ | 评测底座 | `scripts/evals` dry-run 通过；bench 套件 custom 2159 / lean −49% / frugal −44% / hybrid −78%；本地 prefill 109–126、decode 24 tok/s | ✅已验收 |
| ⑦ | Context Curator + Radix | 稳定前缀 84.7–91.6% vs 重排 8–9%；token 节省 1505–6530 | ✅已验收 |
| ⑧ | Tool RAG + DAG | top-3 命中 5/5，token 节省 70% | ✅已验收 |
| ⑨ | 技能库 | 5/5 命中，测试 5/5 | ✅已验收 |
| ⑩ | Bandit 路由 + Sentinel | LinUCB 净奖励 0.679 vs fixed-cloud 0.651；Sentinel 拦截 10/10、误伤 0/10 | ✅已验收 |
| ⑪ | Contract Net 多智能体 | makespan −17.9%、成本 −20% | ✅已验收 |
| ⑫ | OTel 可观测性 | 6/6 断言、成本归因、CUSUM 漂移检出 | ✅已验收 |
| ⑬ | 次模压缩 | CELF 覆盖率 60.3% vs 首尾截断 35.3%（→1.7×） | ⚠️离线库 |
| ⑭ | 缓存索引与淘汰 | LRU 64.45% → S3-FIFO 67.10% → TinyLFU 70.50%；反极性误命中由①门控补上 | ⚠️离线库 |
| ⑮ | Local Verifier | 事实召回/精确 100%；注入拦截 100%、误伤 0；logprob 校准 | ⚠️离线库 |
| ⑯ | SPRT 级联 + Pacing | 本地 70% 正确时成本 200→55、acc 73.5%；PID 预算超支 +100%→0% | ⚠️离线库 |
| ⑰ | Query-aware 压缩 + 预算 DP | 已提交（query-aware 选句命中 97.5%、冗余 35.6%；预算DP 59.2%/24.3%）；离线库未接线 | ⚠️离线库 |

---

## 功能全景表

| 功能 | 说明 | 关键入口 / 实现 | 相关文档 |
| --- | --- | --- | --- |
| Web 控制台 | 内嵌 Chromium / 系统 WebView 加载 DSH 官方 Web UI；官方 sidebar 终端经 8080 反代（含 WebSocket） | `app/.../MainActivity.kt`、`server/start.js` | [`docs/SELF-CONTAINED.md`](docs/SELF-CONTAINED.md) |
| 反向代理 | 默认 `127.0.0.1:8080` → DSH 上游；服务端持有 DSH 会话 cookie；401/303 自动刷新重试；熔断/限流 | `server/start.js` | [`docs/FEATURES.md`](docs/FEATURES.md) |
| 自包含运行时 | 私有目录 bionic Node（App uid）；`targetSdk 28` 允许私有目录 exec；root 仅显式高权限操作使用 | `RootNodeLauncher.kt`、`FirstRunInitializer.kt`、`TarGzExtractor.kt`、`ZstdNative.kt` | [`docs/SELF-CONTAINED.md`](docs/SELF-CONTAINED.md) |
| 首启与引擎升级 | 优先 zstd 解压、回退 gzip；事务换入 `runtime.next`/`runtime.prev`；健康检查 90s；失败回滚 | `FirstRunInitializer.kt` | [`docs/FIRST-RUN.md`](docs/FIRST-RUN.md)、[`docs/ENGINE-UPGRADE.md`](docs/ENGINE-UPGRADE.md) |
| 本地小模型 | Qwen3-1.7B-Instruct UD-Q4_K_XL；`llama-server` 管理；`files/llm/`；动态驻留/空载卸载/内存守卫 | `LlmEngine.kt`、`FirstRunInitializer.ensureBundledModel` | [`docs/LOCAL-RESIDENCY.md`](docs/LOCAL-RESIDENCY.md)、[`docs/MODES.md`](docs/MODES.md) |
| App 内 LLM 网关 | OpenAI 兼容入口 `/llm/gateway/v1/chat/completions`；路由、预算、限速、缓存、共享计划、监督者 | `LlmGateway.kt`、`UpdateControlServer.kt` | [`docs/DSH-HYBRID-PROVIDER.md`](docs/DSH-HYBRID-PROVIDER.md)、[`docs/SUPERVISOR.md`](docs/SUPERVISOR.md) |
| 验证型语义缓存 | top1/top2 边际 + 极性签名门控；默认 `semanticVerify=true, minSim=0.92, margin=0.04`；probe/cache 计数与 config 持久化 | `LlmGateway.kt`、`UpdateControlServer.kt` | [`docs/VERIFIED-CACHE.md`](docs/VERIFIED-CACHE.md) |
| 投机解码 + KV 量化 | KV 量化 q8_0/q4_0 + ubatch 512 + threads 6 默认开启；Prompt Lookup 当前设备二进制不支持、默认关闭 | `LlmEngine.kt` | [`docs/SPECULATIVE-DECODE.md`](docs/SPECULATIVE-DECODE.md) |
| 推理档位插件 | 官方设置页四档「推理模型」选择器；持久化 `control/profile.json`；自动判定预览与开关 | `plugin/dshago-reasoning-modes/`、`server/start.js` | [`docs/REASONING-MODES.md`](docs/REASONING-MODES.md)、[`docs/AGENT-AUTO-MODE.md`](docs/AGENT-AUTO-MODE.md) |
| Linux 环境 | 内嵌 `proot + Alpine` rootfs；设置页状态行与重置；Linux 探测/基准接口 | `plugin/dshago-linux/`、`LinuxEnvironment.kt`、`linux-payload.tar.gz` | [`docs/PROOT-DEEP-OPTIMIZE.md`](docs/PROOT-DEEP-OPTIMIZE.md) |
| 控制面 v1 + 插件 SDK | `/__dshago/v1/*`（capabilities/health/mode、统一错误）；`plugin-sdk/`（manifest schema、校验器、mock host、hello-plugin、契约测试） | `server/start.js`、`plugin-sdk/` | [`docs/PLATFORM-V1.md`](docs/PLATFORM-V1.md)、[`docs/PLUGIN-BUNDLES.md`](docs/PLUGIN-BUNDLES.md) |
| 压缩算法接线 | `compressAlgo=legacy|submod|qaware` + `compressAlgoAutoFallback`；ContextEngine 分派、`/llm/config` 校验回显、stats 观测 | `LlmGateway.kt`、`UpdateControlServer.kt` | [`docs/INTEGRATION-COMPRESS.md`](docs/INTEGRATION-COMPRESS.md)、[`docs/SUBMODULAR-COMPRESS.md`](docs/SUBMODULAR-COMPRESS.md)、[`docs/QUERY-AWARE-COMPRESS.md`](docs/QUERY-AWARE-COMPRESS.md) |
| 架构 / 手册 / 验收 | 架构总览、操作手册、QA 报告、E2E/契约/安全评测、云电脑探索归档 | `docs/`、`scripts/e2e`、`scripts/gateway-contract`、`scripts/security-eval` | [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)、[`docs/PLAYBOOK.md`](docs/PLAYBOOK.md)、[`docs/E2E.md`](docs/E2E.md)、[`docs/CLOUD-PC-EXPLORATION.md`](docs/CLOUD-PC-EXPLORATION.md) |

| 控制膜 / 深控 | 四档策略、审计轮转、文件/网络策略、per-session 沙箱、ptrace/seccomp/rlimit/cgroup/fuse | `control/`、`server/start.js` | [`control/README.md`](control/README.md)、[`docs/DEEP-CONTROL.md`](docs/DEEP-CONTROL.md)、[`docs/DATA-MEMBRANE.md`](docs/DATA-MEMBRANE.md) |
| 控制面 / 可观测性 | 能力协商、状态、更新检查、APK 更新、root 探测/执行、健康/Metrics、会话导出、暂停/恢复 | `UpdateControlServer.kt`、`server/start.js` | [`docs/CONTROL-API.md`](docs/CONTROL-API.md) |
| 更新通道 | 应用内 runtime 更新、APK 更新、浏览器内核更新；`runtime/manifest.json` 含 size/sha256 | `RuntimeUpdater.kt`、`AppUpdater.kt`、`KernelUpdater.kt` | [`docs/RUNTIME-UPDATE.md`](docs/RUNTIME-UPDATE.md)、[`docs/UPDATE.md`](docs/UPDATE.md)、[`docs/KERNEL-UPDATE.md`](docs/KERNEL-UPDATE.md) |
| 权限与保活 | 按需申请悬浮窗/无障碍/电池白名单/通知；前台服务 + 5s 看门狗 + 开机自启；启动零弹窗 | `PermissionGate.kt`、`DshServerService.kt`、`BootReceiver.kt` | [`docs/PERMISSIONS.md`](docs/PERMISSIONS.md) |
| 构建与发布 | 本地构建脚本、CI 护栏、APK/runtime 发布、回滚演练、离线冒烟 | `scripts/`、`.github/workflows/` | [`docs/BUILD.md`](docs/BUILD.md)、[`docs/RELEASE.md`](docs/RELEASE.md)、[`docs/VERIFY.md`](docs/VERIFY.md) |

---

## 架构图

```text
┌────────────────────────── Android 设备（默认仅 127.0.0.1 回环）──────────────────────────┐
│                                                                                          │
│  ┌──────────────────┐       ┌────────────────────────────────┐      ┌─────────────────┐  │
│  │ 内嵌 Chromium /  │ ────► │ 反向代理 server/start.js        │ ───► │ DSH 子进程       │  │
│  │ 系统 WebView      │ ◄──── │ 默认 127.0.0.1:8080             │ ◄─── │ 官方 Web UI     │  │
│  │ （DSH 官方 Web UI）│       │ • 代理 HTTP + WebSocket         │      │ agent / 官方终端 │  │
│  └──────────────────┘       │ • 服务端持有 dsh 会话 cookie     │      │ 经 NODE_OPTIONS │  │
│                             │ • 同源 /__dshago/* 控制面路由    │      │ 加载 control/ 膜 │  │
│                             └────────────────┬───────────────┘      └─────────────────┘  │
│                                              │ /__dshago/ctl/*（Unix socket 或 TCP+token）│
│  ┌───────────────────────────────────────────▼───────────────────────────────────────┐   │
│  │ App 控制面 / LLM 网关：127.0.0.1:18091（占用时顺延 18091..18111）                  │   │
│  │ UpdateControlServer / LlmGateway / LlmEngine                                      │   │
│  │ • OpenAI 兼容：/llm/gateway/v1/chat/completions、/llm/gateway/v1/models            │   │
│  │ • 配置/观测：/llm/config、/llm/status、/llm/metrics、/llm/gateway/stats 等         │   │
│  │ • 模式与瓦片、预算/令牌桶、精确/语义缓存、共享计划、监督者、压缩引擎               │   │
│  └───────────────┬──────────────────────────────────────────┬────────────────────────┘   │
│                  │                                          │                            │
│        ┌─────────▼──────────────┐                 ┌─────────▼──────────────┐             │
│        │ 本地 llama-server       │                 │ 云端 LLM API（可配置）  │             │
│        │ Qwen3-1.7B UD-Q4_K_XL   │                 │ URL + API Key          │             │
│        │ 动态驻留 / 10 分钟卸载  │                 │ 预算与令牌桶约束         │             │
│        └─────────────────────────┘                 └────────────────────────┘             │
│                                                                                          │
│  数据：filesDir/runtime（运行环境） · filesDir/dsh-home（用户数据） · filesDir/llm（模型）  │
│        filesDir/linux（proot + Alpine） · filesDir/runtime/dshago-bridge.json（控制端口/token）│
└──────────────────────────────────────────────────────────────────────────────────────────┘
```

**端口与路径约定**

| 项 | 值 / 说明 |
| --- | --- |
| 反向代理 | 默认 `http://127.0.0.1:8080`；实际端口写入 `files/runtime/proxy-port.json`，App 通过 `ProxyPort` 发现，兼容 8080 被占用的情况 |
| DSH 上游 | 单独运行默认 `7070`；App 启动时传 `--port 0` 由系统分配，避免端口冲突 |
| App 控制面 / 网关 | 基址 `127.0.0.1:18091`，占用时尝试 `18091..18111`；端口与 token 写入 `files/runtime/dshago-bridge.json` |
| 控制面鉴权 | TCP 控制面使用 `X-DSHAGO-TOKEN: <token>`；8080 侧 `/__dshago/*` 使用控制票据（`X-Dshago-Ctrl` 或 `?ctrl=`），`/__dshago/health` 与 `/__dshago/metrics` 只读开放 |
| 用户数据 | `filesDir/dsh-home`（与 runtime 解耦，升级/回滚不丢会话） |
| 运行环境 / 模型 / Linux | `filesDir/runtime`、`filesDir/llm`、`filesDir/linux` |

---

## 下载安装与校验

### 最新全内置 APK

| 项 | 值 |
| --- | --- |
| 下载地址（GitHub，权威） | <https://github.com/jiurongzhao/dsh-ago/releases/download/apk-latest/com.dshago.apk> |
| 镜像地址（可能滞后，**以 GitHub 为准**） | <http://39.106.131.12/com.dshago.apk> |
| 大小 | **1,500,631,048 字节** |
| SHA-256 | `79d9ee53d289e0873a0e2fe363ab09f1a2639f6d37bcacc9dba6a13b7f197d34` |
| 安装所需空闲空间 | **≥ 3 GB** |

### 校验并安装

```bash
# 1) 下载
curl -fL --retry 3 -o com.dshago.apk \
  https://github.com/jiurongzhao/dsh-ago/releases/download/apk-latest/com.dshago.apk

# 2) 校验大小与 SHA-256
ls -l com.dshago.apk
# 期望：1500631048 字节
sha256sum com.dshago.apk
# 期望：79d9ee53d289e0873a0e2fe363ab09f1a2639f6d37bcacc9dba6a13b7f197d34
```

Windows 可用 `certutil -hashfile com.dshago.apk SHA256` 校验。

```bash
# 3) 安装（设备需开启 USB 调试；也可以直接把 APK 传到手机点击安装）
adb install -r com.dshago.apk
```

安装前请确认设备剩余空间 **≥ 3 GB**；目标设备为 **arm64 Android 10+**（项目主要在 Android 10 / arm64 真机验证）。全内置包首次启动需要释放 runtime 与本地模型，耗时取决于设备存储性能；请保持应用在前台并耐心等待初始化进度页完成。

> 镜像 `http://39.106.131.12/com.dshago.apk` 可能滞后于 GitHub 的 `apk-latest`。无论使用哪个来源，都请以 GitHub Release 的大小和 SHA-256 为准进行校验。

---

## 快速开始

1. **首次启动**：打开 **DSH AGO**，初始化页会完成运行环境解压、完整性校验、服务启动与就绪探测（健康检查最长 90s），随后自动进入 DSH 官方 Web 控制台。
2. **登录 / 模型配置**：登录、账号与云模型 API 配置由 **DSH 官方界面**负责；本 APK 不收集、不存储、不注入凭据。
3. **使用本地模型与网关**：默认 `mode=auto` + `localResidency=ondemand`，无需手动切换：
   - 短会话走 `lean`，不压缩；
   - 长会话 + 本地可用走 `hybrid`，按需后台拉起 Qwen3-1.7B；
   - 本地不可用（`localResidency=off` 或模型缺失）退回 `frugal` 规则压缩。
4. **可选：把 DSH 接到 App 内网关**（DSH 的 `hybrid` provider）：参考 [`tools/dsh-hybrid/cordis.patch.template.yml`](tools/dsh-hybrid/cordis.patch.template.yml)，把模板追加到 `$DSH_HOME/profiles/<name>/cordis.patch.yml`，将 `<控制票据>` 替换为 `files/runtime/dshago-bridge.json` 中的 `token`，然后重启对应 profile。**重启会中断当前会话**，详见 [`docs/DSH-HYBRID-PROVIDER.md`](docs/DSH-HYBRID-PROVIDER.md)。
5. **从电脑访问本机回环端口（可选）**：

   ```bash
   adb forward tcp:8080 tcp:8080
   curl -s http://127.0.0.1:8080/__dshago/health
   curl -s http://127.0.0.1:8080/__dshago/mode
   ```
6. **从源码构建 / 参与开发**：构建前置、外部产物与验证清单见 [`docs/BUILD.md`](docs/BUILD.md)、[`docs/MANUAL-BUILD.md`](docs/MANUAL-BUILD.md)；改动前请先读 [`CONTRIBUTING.md`](CONTRIBUTING.md) 与 [`docs/FEATURES.md`](docs/FEATURES.md)。

---

## 本地模型与动态驻留

### 模型与性能

全内置 APK 携带 **Qwen3-1.7B-Instruct UD-Q4_K_XL**（Release 资产 `llm-qwen3-1.7b` 中的 `qwen3-1.7b-ud-q4_k_xl.gguf`，1,132,952,128 字节，约 1.1 GB）：

| 指标 | 实测约值 |
| --- | --- |
| decode 速度 | **约 27 tok/s** |
| prefill 速度 | **约 106 tok/s** |
| 首次长会话 `ondemand` 回退耗时 | **约 0.6 s**（先走规则压缩，后台拉起本地模型） |
| 本地模型就绪时间 | **约 2.7 s** |
| 空闲自动卸载 | **10 分钟**（看门狗每 60s 检查一次） |

模型在首启时从 APK 资产流式释放到 `filesDir/llm/model.gguf`（支持流式 SHA-256 校验，避免一次性读入大文件导致 OOM）。本地推理由 `llama-server` 管理，运行状态可通过 `/llm/status` 与 `/llm/metrics` 观测；启动前有内存守卫（可用内存 < 1.5 GB 时拒绝启动）与单推理进程限制。

> 当前内置小模型为 Qwen3-1.7B-Instruct UD-Q4_K_XL；旧 7B/1.5B 本地模型方案已不再随包。详细对比见 [`docs/MODES.md`](docs/MODES.md) 与 [`docs/LOCAL-RESIDENCY.md`](docs/LOCAL-RESIDENCY.md)。

### `localResidency` 三档

通过 `POST /llm/config` 设置 `localResidency`（大小写不敏感，非法值返回 400 且不落盘；配置持久化，App 重启后恢复）：

| 值 | 行为 | 适用场景 |
| --- | --- | --- |
| `off` | 永不自动启动；只能手动 `POST /llm/start` | 严格省内存、完全手工控制 |
| `ondemand`（**默认**） | 需要本地且未运行时，后台启动、不阻塞本次请求；本次继续走回退，下次请求通常已就绪 | 日常使用，兼顾延迟与内存 |
| `always` | 需要本地且未运行时，后台启动并等待就绪（最多 15s）；超时仍走回退 | 对本地压缩质量敏感、可接受首包延迟 |

“需要本地”的判定：省钱模式/预算耗尽、`mode=local/hybrid`、能力瓦片包含 `local`，或请求体显式 `"force":"local"`。普通云端请求不会触发自动拉起。

```bash
# 控制端口与 token 从 files/runtime/dshago-bridge.json 读取（字段 port / token）
CTL=http://127.0.0.1:<控制端口>
AUTH="X-DSHAGO-TOKEN: <token>"

# 查看当前本地驻留配置与累计自动启动次数
curl -s "$CTL/llm/metrics" -H "$AUTH" | grep -o '"localResidency":"[^"]*"'
curl -s "$CTL/llm/metrics" -H "$AUTH" | grep -o '"localAutoStarts":[0-9]*'

# 切换策略；同时调整空闲卸载（示例：30 分钟）
curl -s -X POST "$CTL/llm/config" -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"localResidency":"ondemand","idleUnloadMs":1800000}'
```

---

## 网关模式与压缩

App 内网关监听 `127.0.0.1:18091`（基址，占用时顺延），提供 OpenAI 兼容入口：

- `POST /llm/gateway/v1/chat/completions`（支持 `stream=true` 的 SSE 透传）
- `GET /llm/gateway/v1/models`
- 配置：`POST /llm/config`；观测：`GET /llm/gateway/stats`、`GET /llm/gateway/health`、`GET /llm/status`、`GET /llm/metrics`
- 启停/控制：`POST /llm/start`、`POST /llm/stop`、`POST /llm/gateway/drain`、`POST /llm/gateway/resume`、`POST /llm/cache/clear`
- 共享计划/本地控制：`GET /llm/plan`、`GET /llm/local/status`、`POST /llm/local/control`

所有控制面请求使用 `X-DSHAGO-TOKEN` 鉴权（`/healthz`、`/readyz`、`/metrics` 为公开探针）。

### 模式与能力瓦片

默认 `mode=auto`：

| 条件 | 生效预设 | 行为 |
| --- | --- | --- |
| 短会话（消息 ≤ 8 条且字符 ≤ 2000） | `lean` | 不压缩，保留工具与前缀缓存，延迟最低 |
| 长会话 + 本地可用 | `hybrid` | 本地 Qwen3-1.7B 压缩；`ondemand` 自动拉起本地模型 |
| 长会话 + `localResidency=off` 或模型缺失 | `frugal` | 规则压缩（<1s），避免等待 |

可用模式（`POST /llm/config {"mode":"..."}`，显式配置优先于持久化旧值；`stats` 中的 `lastModeReason` 会给出选择原因）：

| 模式 | 瓦片组合（摘要） | 适用场景 |
| --- | --- | --- |
| `auto`（默认） | 按请求规模与本地可用性自动选择 | 开箱即用 |
| `cache` | prefix + cache | 日常短对话、最快 |
| `memory` | prefix + cache + plan | 需要跨轮记住目标/决策 |
| `compress` | prefix + cache + middle + rule | 长历史、离线可跑 |
| `frugal` | prefix + cache + middle + tools + rule | agent 会话（工具输出多） |
| `lean` | prefix + cache + tools + middle + shrink_tools + shrink_sys + rule | agent 多轮（推荐，保住前缀缓存） |
| `chat` | prefix + cache + shrink_sys + tools_off + middle + rule | 一次性问答（剥离工具 schema） |
| `hybrid` | prefix + cache + middle + tools + facts + plan + rule + local + cloudsum | 极致省 token |
| `local` | prefix + middle + rule + local | 纯本地/离线兜底 |
| `custom` | 通过 `tiles` 自由组合 | 自定义流水线 |

能力瓦片：`prefix`（保持 system+工具前缀稳定，命中云端 prefix cache）、`cache`（本地缓存）、`tools`（工具结果裁剪：只留最近 2 条完整输出，其余截断）、`middle`（中间历史压缩）、`facts`（结构化事实表：路径/标识/数值/约束/决策）、`plan`（共享计划注入）、`rule`（TextRank+BM25+MMR 规则摘要）、`local`（本地 Qwen 压缩）、`cloudsum`（云端 map-reduce 摘要）、`shrink_tools`（工具 schema 精简）、`shrink_sys`（系统提示去重归一）、`tools_off`（纯问答轮剥离工具 schema）。

### 实测：压缩效果

| 场景 | 云端 prompt / token | 变化 | 说明 |
| --- | --- | --- | --- |
| 混合压缩（长会话，本地 Qwen3-1.7B） | **2552 → 254–390** | **−85%～−90%** | 本地压缩后送云端；`hybrid` 长会话路径 |
| 规则压缩 | 基准上约 **−47%** | 约 −47% | `frugal`/规则路径，<1s，不依赖本地模型 |
| 短会话 | 不压缩 | — | `auto` 判定为短会话时走 `lean` |

> 数值来自项目真机实测记录，实际收益取决于会话长度、工具输出占比与本地模型状态；详见 [`docs/MODES.md`](docs/MODES.md) 与 [`docs/COMPRESS-TUNING.md`](docs/COMPRESS-TUNING.md)。

### 预算、限速与缓存

- **预算控制**：支持全局与会话级（按 `session`/`user` 字段，缺省 `default`）的 **token / USD / wall-clock** 预算；支持 `priceInPerM`、`priceOutPerM` 单价配置；预算使用达到 90% 进入 `savingMode`（优先本地），耗尽（`exhausted`）后只允许本地；`resetBudget: true` 清空累计与预算耗尽状态。
- **令牌桶限速**：`tokensPerMin` 控制云端 token 速率，超速进入省钱模式；网关看门狗周期自检云端可达性与本地健康。
- **缓存**：精确缓存（请求体带 `"cache": true` 时启用；规范化键 + 负缓存，默认 TTL 10 分钟、上限 32、TinyLFU 近似淘汰）+ 近似缓存（MinHash-LSH / Jaccard）+ 语义缓存（`bge-small-zh-q8.gguf` embedding 余弦相似度，阈值 0.92，按需启动、空闲 5 分钟停止）。`GET /llm/gateway/stats` 暴露 `cacheHits`/`cacheMisses`/`semanticCache` 等指标。
- **共享计划（Shared Plan）**：云端与本地共用的目标/步骤/决策摘要；6 小时半衰、去重、top-8 注入，持久化到 SharedPreferences；可通过 `local_model_control` 的 `plan_add`/`plan_get`/`plan_clear` 或 `GET /llm/plan` 操作。
- **监督者（Supervisor）**：开启 `supervisorEnabled` 后，网关向云端请求注入隐藏工具 `local_model_control`，云端可查看/修改本地模型状态、提示词、记忆、参数、工具链并 `invoke` 本地推理；支持动作白名单、审计环（60 次/分钟）、快照与 `rollback`，最多 4 轮工具回填。
- **配置持久化**：模式、瓦片、预算/限价、缓存、驻留策略、压缩与路由开关等经 `/llm/config` 写入并持久化，App 重启后加载；当前加载以 `cfg.mode` 优先，旧 `mode` 键仅作兼容回退。

---

## agent 侧增强

### 1. 推理档位：`@dshago/dshago-reasoning-modes`

- 在 DSH 官方设置页「通用设置 → 对话偏好」增加独立的「推理模型」四档选择器：**即时 (`instant`) / 思考 (`thinking`，默认) / 专业 (`pro`) / 深度研究 (`deep-research`)**。
- 它只控制**控制细腻度 / 控制膜档位**，不改用户官方的推理等级（`Off/Low/High/Max`）；档位描述中的推荐推理等级只是提示文案。
- 持久化到 `control/profile.json`（`DSHAGO_PROFILE_FILE` 可覆盖；删文件回默认 `thinking`）；插件 Host 为空壳，仅让 Client 行加载，不修改官方后端。
- 自动判定预览/开关与健康观测（均走 8080 同源路由）：
  - `GET /__dshago/mode`：读取当前档位与推荐等级；`POST /__dshago/mode {"tier":"..."}` 原子写入。
  - `GET /__dshago/mode/auto?messageLength=&hasCodeBlock=&toolSteps=&consecutiveFailures=`：按 4 个便宜信号预览建议档位（不写 `tier`）；`POST /__dshago/mode/auto {"enabled":true|false}` 只切自动开关。
  - `GET /__dshago/health`：返回 `mode`、`autoEnabled`、`lastDecision`、`reason`、时间戳等只读观测（无需控制票据）。
- 自动档位阈值摘要：`instant` 零命中；`thinking` 消息 ≥600 / 有代码块 / 工具 ≥2 步 / 连续失败 ≥1；`pro` 消息 ≥4000 / 代码块且（消息 ≥2000 或工具 ≥4）/ 工具 ≥6 / 连续失败 ≥2；`deep-research` 消息 ≥12000 / 工具 ≥12 / 连续失败 ≥3。

详见 [`docs/REASONING-MODES.md`](docs/REASONING-MODES.md) 与 [`docs/AGENT-AUTO-MODE.md`](docs/AGENT-AUTO-MODE.md)。

### 2. Linux 环境：`@dshago/dshago-linux`

- 仓库自带 `app/src/main/assets/linux-payload.tar.gz`（proot + Alpine rootfs），首启后解压到 `filesDir/linux`。
- 在 DSH 官方设置页提供「Linux 环境」状态行与重置按钮；同源接口 `GET/POST /__dshago/linux` 查询状态或重置（下次启动重新解压）。
- 提供 Linux 探测与基准接口（`/linux-probe`、`/linux-bench`、`/linux-prootbench` 等）以及 `rootfast` 相关脚本。

详见 [`docs/PROOT-DEEP-OPTIMIZE.md`](docs/PROOT-DEEP-OPTIMIZE.md) 与 [`docs/FEATURES.md`](docs/FEATURES.md)。

### 3. 控制膜（membrane）与深控

- 入口：`control/hook.mjs` 经 `NODE_OPTIONS=--import` 在 DSH 子进程最早阶段加载；不修改 `vendor/`，缺少 `control/` 时自动降级为「无膜」，不影响启动。
- 四档策略：`instant`（仅审计）、`thinking`（默认，策略+密钥脱敏）、`pro`（更严规则 + Node PM 白名单 + per-session 沙箱）、`deep-research`（叠加 cgroup/rlimit/seccomp/ptrace/fuse 等，按环境与 root 状态自动降级）。
- 审计轮转默认 16MB × 3；`/__dshago/tier` 支持 per-session 档位覆盖（策略层，热生效）；进程级收紧在 DSH 子进程下次 spawn 时生效。
- 定位是**合作式治理与审计入口，不是强安全边界**；控制目录对 agent 可读写，详见 [`control/README.md`](control/README.md)、[`docs/DEEP-CONTROL.md`](docs/DEEP-CONTROL.md)。

### 4. 其他 agent 侧接口

- `/__dshago/metrics`：启动打点与运行时指标（Node 版本、端口、tier、boot 耗时、审计大小、RSS 等），只读开放。
- `/__dshago/bridge.json`、`/__dshago/ctl/*`：页面插件访问 App 控制面的桥接；有本机 Unix socket（`SO_PEERCRED` 校验同 App uid/root）时优先走 socket，否则回退 TCP + token。
- `/__dshago/session/markdown`、`/__dshago/session/export`：会话回放/导出。
- `/__dshago/flags`、`/__dshago/pause`、`/__dshago/resume`：特性开关与引擎暂停/恢复。
- `/__dshago/operator`、`/__dshago/operator/list`：能力算子调用与列表。
- 完整控制面端点与约定见 [`docs/CONTROL-API.md`](docs/CONTROL-API.md)。

---

## 初始化、自愈与更新

- **`.initialized` 标记自愈**：标记不仅校验版本/资产长度，还校验 `runtime/server/start.js`（存在且 >1000 字节）以及 `bin/node` 或 `node_modules` 至少其一；不通过则丢弃标记并重新解压，修复“标记在、runtime 没了”的假已初始化状态。
- **健康检查 90s**：启动/升级事务换入后等待服务就绪，最长 90s（覆盖冷启动 30–60s）；失败时先停止旧服务并确认进程退出，再换入回滚目录，避免破坏运行中进程；首次安装无旧 runtime 时保留当前目录并报告。
- **事务式升级**：新 runtime 先解压到 staging，校验后原子换入 `runtime`，旧目录保留为 `runtime.prev`；失败移动到 `runtime.bad` 并回滚。用户数据独立在 `filesDir/dsh-home`，不随引擎替换丢失。
- **插件自动投放**：启动时把 `runtime/node_modules/@dshago` 复制到 DSH 解析根（`dsh-home`、`dsh-home/profiles/web`、runtime、vendor-current），修复全新安装后 `@dshago` 插件找不到的问题。
- **服务守护与秒开**：`DshServerService` 前台服务 + 5s 看门狗；`BootReceiver` 开机自启；`InitActivity` 先做轻量探测，已就绪直接进入 Web 容器。
- **更新**：应用内 runtime 更新（`runtime/manifest.json` 提供 size/sha256/requiredFreeBytes）、APK 自更新（`/apk-check`）、浏览器内核更新（`KernelActivity`，需 root）；相关流程见 [`docs/RUNTIME-UPDATE.md`](docs/RUNTIME-UPDATE.md)、[`docs/UPDATE.md`](docs/UPDATE.md)、[`docs/KERNEL-UPDATE.md`](docs/KERNEL-UPDATE.md)、[`docs/UPDATE-DRILL.md`](docs/UPDATE-DRILL.md)。

---

## 权限与安全

### 权限策略

- **启动零弹窗**：启动与后台路径不做 `su` 探测、不跳系统设置、不弹权限框；`InitActivity` 仅在服务未就绪时显示可选按钮：**开启悬浮终端 / 启用无障碍服务 / 忽略电池优化（保活）/ 重试**，只有点击才会申请或跳转。
- **按需 root**：默认以 App uid 运行私有 runtime 内的 Node，不依赖 root；root 仅在显式高权限操作时使用（如 `root-probe`/`root-exec`、deep 档部分进程级收紧、浏览器内核静默安装）。无 root 时相关能力自动跳过并记日志，不阻塞启动。
- **无障碍服务**：`DshAccessibilityService` 仅声明读取窗口内容/上报 view id；`onAccessibilityEvent` 默认空实现，不自动点击、不自动授权；用户可随时在系统设置关闭。
- **前台服务/保活**：`DshServerService` 常驻通知；悬浮窗、通知、全文件访问、电池优化白名单等按 Android 版本与 root 状态按需授予，版本不足时安全跳过。

### 安全边界（务必阅读）

- 默认所有本地服务只监听 `127.0.0.1`，**不要将端口暴露到局域网或公网**；如使用可选的远程访问配置，请自行确保网络与 TLS 安全（见 [`docs/REMOTE-ACCESS.md`](docs/REMOTE-ACCESS.md)）。
- 在 Android 上回环端口不是进程隔离边界：**同机其它 App 也能连接本地端口**。8080 反代会在服务端持有 DSH 会话 cookie，等同已认证的 DSH UI 通道；控制面 token 存放在 `dshago-bridge.json`，控制票据保护 `/__dshago/*`（`/__dshago/health`、`/__dshago/metrics` 只读开放），但这些都不是强安全边界。
- 显式触发 root 初始化会执行一次性合并脚本（可能包含关闭 SELinux、授予存储/悬浮窗/无障碍/电池白名单等权限），这会降低系统隔离强度；只在可重置的专用设备上使用。
- 因此本项目适合**可信的专用设备**；不要在存有重要账号、密钥或敏感数据的设备上安装。完整代价与限制请阅读 [`docs/KNOWN-LIMITS.md`](docs/KNOWN-LIMITS.md) 与 [`SECURITY.md`](SECURITY.md)。
- 内嵌浏览器/内核产物及其许可证需自行核对；本仓库不对第三方浏览器产物的许可状态作声明。
- 本仓库不提供任何账号、API Key、控制令牌或密钥；请勿在日志、issue、截图中泄露 `dshago-bridge.json`、控制票据或云模型 API Key。

---

## 常见问题（FAQ）

### 1. 服务一直显示“未就绪”怎么办？

- 首次启动需要解压 runtime 与模型，耗时取决于存储速度；请保持前台并等待进度页完成。
- 健康检查最长等待 **90s**；超时失败会自动回滚（有旧 runtime 时）并显示兜底按钮，可点击 **重试**。
- 确认设备剩余空间 **≥ 3 GB**；空间不足会导致解压/释放失败。
- 可在电脑上抓取日志排查：`adb logcat -s dshago`。相关自愈逻辑见 [`docs/FIRST-RUN.md`](docs/FIRST-RUN.md)。
- 若 8080 被其它应用占用，`start.js` 会自动改用系统分配端口并把实际端口写入 `files/runtime/proxy-port.json`，App 会自动发现。

### 2. 安装包异常 / 安装失败？

- 先校验文件大小与 SHA-256 是否与上文一致；从 GitHub Release 重新下载。
- 出现 `INSTALL_FAILED_INSUFFICIENT_STORAGE` 时，清理出 ≥ 3 GB 空间后重试。
- 若与已安装版本的签名冲突，需要先备份数据再卸载旧版后安装；卸载会清除应用私有数据（runtime、模型、`dsh-home` 会话数据等）。
- `apk-latest` 是滚动构建（prerelease）；镜像可能滞后于 GitHub，以 GitHub 为准。

### 3. 下载很慢或超时？

- GitHub 直连可能受网络影响，可重试并使用断点续传：

  ```bash
  curl -fL --retry 3 -C - -o com.dshago.apk \
    https://github.com/jiurongzhao/dsh-ago/releases/download/apk-latest/com.dshago.apk
  ```
- 也可使用镜像 `http://39.106.131.12/com.dshago.apk`，但镜像**可能滞后**；下载完成后仍须按 GitHub 的大小与 SHA-256 校验。

### 4. 存储空间需要多少？

- 全内置 APK 本体 **1,500,631,048 字节**（约 1.50 GB），安装与首次释放 runtime、模型需要额外空间，设备至少预留 **3 GB 空闲空间**。
- 安装完成后可删除下载目录中的 APK 副本以释放空间；应用私有目录中的 runtime、模型与会话数据请勿随意删除。

### 5. 无障碍服务是必需的吗？

- 不是。基础启动与 Web 控制台不要求开启无障碍；它只在需要自动确认弹窗等可选能力时使用。
- 该服务默认 `onAccessibilityEvent` 为空实现，不自动点击/授权；可随时在系统设置中关闭。

### 6. 本地模型首次长会话为什么没有立刻用上？

- 默认 `localResidency=ondemand`：首次需要本地压缩时，本次请求约 0.6s 先走规则回退，同时在后台拉起本地模型（就绪约 2.7s）；下一次长会话请求通常会使用本地模型。
- 如需首次请求就等待本地就绪，可设 `localResidency=always`（最多等待 15s，超时仍回退）；若想完全关闭自动拉起，设 `off`。
- 本地模型空闲 10 分钟后自动卸载释放内存；后续需要时会再次按策略拉起。

### 7. 需要 root 吗？

- 基础链路不依赖 root：Node 运行在 App 私有 runtime 内（App uid），启动与后台不会请求 root。
- root 只用于显式高权限功能（如部分 deep 档进程级收紧、`/v1/root-exec`、浏览器内核静默安装等）；无 root 时这些能力会跳过或降级，不影响主界面启动。

---

## 文档索引

完整文档总索引见 **[`docs/INDEX.md`](docs/INDEX.md)**（收录 `docs/` 下全部 94 篇 Markdown 文档，按主题分类并标注 `active` / `legacy` / `deprecated` 状态；以下为精选快捷入口）。

**上手与限制**

- [`docs/FIRST-RUN.md`](docs/FIRST-RUN.md)：首次启动、初始化流程、失败降级与登录边界
- [`docs/KNOWN-LIMITS.md`](docs/KNOWN-LIMITS.md)：**上手前必读**，体积、权限、安全与未验证项
- [`docs/PERMISSIONS.md`](docs/PERMISSIONS.md)：权限层与 Android 版本矩阵
- [`SECURITY.md`](SECURITY.md)：安全模型与漏洞报告方式
- [`CONTRIBUTING.md`](CONTRIBUTING.md)：参与开发与文档贡献指南

**本地模型与网关**

- [`docs/MODES.md`](docs/MODES.md)：模式、能力瓦片、真机对比与默认 `auto` 策略
- [`docs/LOCAL-RESIDENCY.md`](docs/LOCAL-RESIDENCY.md)：`localResidency` 三档、配置与验收命令
- [`docs/COMPRESS-TUNING.md`](docs/COMPRESS-TUNING.md)：本地压缩调优参数、前后对比与回退
- [`docs/LLAMA-TUNING.md`](docs/LLAMA-TUNING.md)、[`docs/LLAMA-WORKFLOW.md`](docs/LLAMA-WORKFLOW.md)：llama.cpp 调优与工具调用
- [`docs/DSH-HYBRID-PROVIDER.md`](docs/DSH-HYBRID-PROVIDER.md)：把 DSH 接到 App 内网关
- [`docs/SUPERVISOR.md`](docs/SUPERVISOR.md)：云端深控本地模型（监督者协议）
- [`docs/PROTOCOL-SCP.md`](docs/PROTOCOL-SCP.md)：共享上下文协议

**旗舰算法与评测底座**

- [`docs/HIGHLIGHTS.md`](docs/HIGHLIGHTS.md)：①–⑰ 旗舰亮点与实测/三态总览
- [`docs/VERIFIED-CACHE.md`](docs/VERIFIED-CACHE.md)、[`docs/SPECULATIVE-DECODE.md`](docs/SPECULATIVE-DECODE.md)：语义缓存、投机解码 + KV 量化（✅已接网关）
- [`docs/MEMORY-OS.md`](docs/MEMORY-OS.md)、[`docs/SPRT-CASCADE.md`](docs/SPRT-CASCADE.md)、[`docs/CACHE-INDEX.md`](docs/CACHE-INDEX.md)、[`docs/LOCAL-VERIFIER.md`](docs/LOCAL-VERIFIER.md)、[`docs/SUBMODULAR-COMPRESS.md`](docs/SUBMODULAR-COMPRESS.md)：离线库（已提交并评测、尚未接网关）
- [`docs/CONTEXT-CURATOR.md`](docs/CONTEXT-CURATOR.md)、[`docs/TOOL-RAG.md`](docs/TOOL-RAG.md)、[`docs/SKILLS-LIBRARY.md`](docs/SKILLS-LIBRARY.md)、[`docs/SENTINEL-BANDIT.md`](docs/SENTINEL-BANDIT.md)、[`docs/MULTIAGENT-TEAM.md`](docs/MULTIAGENT-TEAM.md)、[`docs/OBSERVABILITY.md`](docs/OBSERVABILITY.md)：已验收旗舰
- [`docs/EVAL-HARNESS.md`](docs/EVAL-HARNESS.md)、[`docs/BENCH-SUITE.md`](docs/BENCH-SUITE.md)：评测底座与统一基准套件
- [`docs/SECURITY-EVAL.md`](docs/SECURITY-EVAL.md)、[`docs/QUERY-AWARE-COMPRESS.md`](docs/QUERY-AWARE-COMPRESS.md)：提示注入评测 / Query-aware 压缩（进行中）

**agent 侧与控制膜**

- [`docs/REASONING-MODES.md`](docs/REASONING-MODES.md)：推理模型四档位
- [`docs/AGENT-AUTO-MODE.md`](docs/AGENT-AUTO-MODE.md)：自动档位判定、预览与健康观测
- [`docs/DEEP-CONTROL.md`](docs/DEEP-CONTROL.md)、[`docs/DATA-MEMBRANE.md`](docs/DATA-MEMBRANE.md)：深控与控制膜
- [`control/README.md`](control/README.md)：控制目录交接与运行组件索引
- [`docs/CONTROL-API.md`](docs/CONTROL-API.md)：控制面 API 与鉴权
- [`docs/AGENT-MEMORY.md`](docs/AGENT-MEMORY.md)：agent 记忆相关设计

**运行时、构建与更新**

- [`docs/SELF-CONTAINED.md`](docs/SELF-CONTAINED.md)：Android 自包含运行时（bionic node）
- [`docs/ENGINE-UPGRADE.md`](docs/ENGINE-UPGRADE.md)、[`docs/RUNTIME-UPDATE.md`](docs/RUNTIME-UPDATE.md)、[`docs/UPDATE.md`](docs/UPDATE.md)：事务升级与更新通道
- [`docs/DOWNLOAD-MIRRORS.md`](docs/DOWNLOAD-MIRRORS.md)：GitHub 下载加速源实测与 `scripts/fetch-github-asset.sh`（并行分片/校验）
- [`docs/BUILD.md`](docs/BUILD.md)、[`docs/MANUAL-BUILD.md`](docs/MANUAL-BUILD.md)：从零构建 APK
- [`docs/VERIFY.md`](docs/VERIFY.md)、[`docs/REGRESSION.md`](docs/REGRESSION.md)：冒烟验证与回归记录
- [`docs/RELEASE.md`](docs/RELEASE.md)：GitHub 发布流程
- [`docs/FEATURES.md`](docs/FEATURES.md)：功能 → 入口文件 → 验证命令速查
- [`docs/REFERENCES.md`](docs/REFERENCES.md)、[`docs/ROADMAP.md`](docs/ROADMAP.md)：参考与路线图

---

## 许可证与致谢

- **许可证与来源**：`vendor/deepseek-ai/` 下的第三方 DSH 代码遵循 **MIT**，许可证全文见 [`LICENSE`](LICENSE)，来源、版本、复制日期与非官方声明见 [`NOTICE`](NOTICE)。本仓库的 Android 工程、服务端、脚本、插件与文档同样是**非官方**内容，与 DeepSeek 官方无关，不代表官方立场；不对可用性、安全性、合规性、数据完整性作任何担保。
- **致谢**：
  - **DeepSeek Harness (DSH) authors**：DSH 运行时、Web 界面、官方终端与插件生态；
  - **Qwen 团队**：Qwen3-1.7B-Instruct 本地小模型；
  - **llama.cpp**：本地推理（`llama-server`）与量化/约束解码生态；
  - **Termux / bionic node、Alpine Linux、proot、Cordis** 等开源项目与社区；
  - 以及所有为本项目提供实测、文档与反馈的贡献者。

> 第三方组件与模型遵循各自许可证；使用与再分发前请自行核对。

---

创建于 2026-12-09 · 非官方衍生工程 · 与 DeepSeek 官方无关
