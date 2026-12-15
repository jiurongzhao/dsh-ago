# 文档总索引（docs/INDEX）

本索引收录 `docs/` 下的全部 119 篇 Markdown 文档（不含本索引自身），按主题分为 10 类，每篇给出一句话说明与状态标签。内容概括均依据各文档正文或文档头部的状态说明，未做推测性补充。

## 状态标签说明

- `active`：描述当前实现、现行约定或仍可执行的流程/清单，阅读与维护时应以它为准。
- `legacy`：历史记录、阶段性方案或尚未落地的设计稿；部分结论可能已被后续方案取代，适合追溯背景，不确定时按 `legacy` 处理。
- `deprecated`：文档涉及的实现/路线已明确删除或废弃，仅作历史留档，不要再照做。

> 脱敏说明：文档与报告中的第三方 API Key、测试样例密钥等敏感值已统一替换为 `<REDACTED>`，并保留“密钥已脱敏”说明。

## 建议阅读顺序

1. 先读 **入门与总览**：`FIRST-RUN.md` → `KNOWN-LIMITS.md` → `FEATURES.md`，快速了解项目边界与当前功能入口。
2. 需要运行/构建/排障时，按需查 **运行时、初始化与自愈**、**构建、发布与更新**、**测试、验收与排障**。
3. 需要改代码或扩展能力时，读 **架构与设计**、**agent 插件与控制膜**、**本地模型与网关**、**旗舰算法与评测底座**。
4. 评估或复现旗舰算法时，读 **旗舰算法与评测底座** 的三态标注（已验收 / 离线库未接线 / 进行中），接线状态以 `HIGHLIGHTS.md` 与各文档正文为准。
5. **历史与实验** 仅在追溯旧方案、旧决策或被废弃实现时阅读，不要作为当前行为依据。

---

## 1. 入门与总览

- [FIRST-RUN.md](FIRST-RUN.md) — 首次启动自动初始化流程、失败降级、登录边界与当前自包含实现说明。 `active`
- [FEATURES.md](FEATURES.md) — 功能 → 入口文件 → 关键实现 → 最小验证命令速查表。 `active`
- [KNOWN-LIMITS.md](KNOWN-LIMITS.md) — 上手前必读：体积、权限、安全模型、已知限制与未验证项。 `active`
- [PERMISSIONS.md](PERMISSIONS.md) — 按需权限层的设计、Android 版本矩阵与降级行为。 `active`
- [MODES.md](MODES.md) — LLM 网关模式、能力瓦片组合、真机对比与默认 `auto` 策略。 `active`
- [LOCAL-RESIDENCY.md](LOCAL-RESIDENCY.md) — 本地模型动态驻留 `off/ondemand/always` 三档语义、配置与验收命令。 `active`
- [COMPRESS-TUNING.md](COMPRESS-TUNING.md) — 本地压缩（`ContextEngine.localCompress`）调优参数、前后对比与回退。 `active`
- [REMOTE-ACCESS.md](REMOTE-ACCESS.md) — 官方远程连接能力与启动器 `web-access.json` 透传配置、安全边界。 `active`
- [ROADMAP.md](ROADMAP.md) — 2026-12-12 复核后的后续路线图、优先级与验收状态。 `active`

## 2. 架构与设计

- [ARCHITECTURE.md](ARCHITECTURE.md) — 四层架构总览（Android/Runtime/网关/Agent）、数据流、组件职责表、扩展点、启动/升级/自愈时序、验收流程与限制。 `active`
- [REFERENCES.md](REFERENCES.md) — 深控/算子运行时/AIOS 内核/沙箱等设计的论文与项目借鉴来源及差异对照。 `active`
- [SECCOMP-SHIM.md](SECCOMP-SHIM.md) — `native/seccomp-shim/` 静态系统调用过滤器的设计、实测记录与边界。 `active`
- [DSH-GO-LESSONS.md](DSH-GO-LESSONS.md) — 从 dsh-Go 借鉴设计与思路的调研笔记（含 AGPL 法务边界）。 `legacy`
- [PROTOCOL-SCP.md](PROTOCOL-SCP.md) — 本地⇄云端共享上下文协议 DSH-SCP v0.1 的帧格式、路由与监督设计。 `legacy`
- [LINUX-EXECUTION-OPTIMIZATION.md](LINUX-EXECUTION-OPTIMIZATION.md) — 无 root Android 上“完整 Linux 执行”的优化设计与基准方案（设计稿）。 `legacy`

## 3. 运行时、初始化与自愈

- [SELF-CONTAINED.md](SELF-CONTAINED.md) — targetSdk 28 + 私有目录 bionic node 的自包含运行时架构与真机端到端验证。 `active`
- [BIONIC-NODE.md](BIONIC-NODE.md) — Termux bionic node 包验证、RUNPATH 重定位与集成方案。 `active`
- [ENGINE-UPGRADE.md](ENGINE-UPGRADE.md) — `runtime.next`/`runtime.prev` 事务式引擎升级、健康检查与回滚。 `active`
- [WARM-START.md](WARM-START.md) — 常驻前台服务 + 直接进入 WebView 的“秒开”方案与启动探测。 `active`
- [STARTUP-PERF.md](STARTUP-PERF.md) — 冷/热启动实测数据、并发解压、端口动态分配与快速失败取舍。 `active`
- [STARTUP-LEVERS.md](STARTUP-LEVERS.md) — ART AOT、zstd 容器与 Node 快照三类启动优化方案的落地与实测取舍。 `active`
- [EXTRACTOR-PERF.md](EXTRACTOR-PERF.md) — `TarGzExtractor` gzip 解压性能剖析与优化（后续部分方案被 zstd/并行解压取代）。 `legacy`
- [PROOT-DEEP-OPTIMIZE.md](PROOT-DEEP-OPTIMIZE.md) — 内嵌 PRoot+Alpine 深度优化设计、P1–P3 集成与设置页管理实测。 `active`
- [ALPINE-DEEP-OPTIMIZE.md](ALPINE-DEEP-OPTIMIZE.md) — Alpine/PRoot 源码级优化设计、基准结果与 rootfast 调优记录。 `active`
- [TERMUX-DEEP-OPTIMIZE.md](TERMUX-DEEP-OPTIMIZE.md) — Termux 深度优化版/内嵌 Linux 的早期路线图与 PoC 记录（后续由 PROOT/ALPINE 文档落地）。 `legacy`

## 4. 本地模型与网关

- [INTEGRATION-GATEWAY2.md](INTEGRATION-GATEWAY2.md) — 网关第二批接线：LocalVerifier 守门/压缩保真、SPRT/AdaptiveRouter 路由策略、CacheIndex、OTel JSONL、RAPTOR 记忆 API（默认全关、stats 回显）；含 /llm/memory/add|retrieve。 `active`
- [GATEWAY2-AB.md](GATEWAY2-AB.md) — 网关第二批接线离线 A/B 评估（gw2-ab）：本地确定性模拟三策略 legacy/suggested/aggressive，复用 SPRT/LinUCB/LRU/checkFacts/RAPTOR。 `active`
- [INTEGRATION-COMPRESS.md](INTEGRATION-COMPRESS.md) — 压缩算法接线：`compressAlgo=legacy|submod|qaware`（默认 legacy 不变）、`compressAlgoAutoFallback`、`/llm/config` 校验与 stats 回显。 `active`
- [LLAMA-TUNING.md](LLAMA-TUNING.md) — 云手机 CPU 上 llama.cpp 的调参、量化与真机实测基线。 `active`
- [LLAMA-WORKFLOW.md](LLAMA-WORKFLOW.md) — 本地小模型前缀缓存、工具调用等工作流层优化。 `active`
- [DSH-HYBRID-PROVIDER.md](DSH-HYBRID-PROVIDER.md) — 把 DSH 接到 App 内 mini 网关的 hybrid provider 配置与协议验证。 `active`
- [SUPERVISOR.md](SUPERVISOR.md) — 云端深控本地模型的监督者协议：隐藏工具注入与执行控制。 `active`
- [HYBRID-CLOUD.md](HYBRID-CLOUD.md) — 手机优先、云协助的 Agent 混合部署方案与阶段实测。 `legacy`
- [HYBRID-CLOUD-ALGO.md](HYBRID-CLOUD-ALGO.md) — HYBRID-CLOUD 各阶段的论文/项目与算法映射。 `legacy`
- [HYBRID-MODELS.md](HYBRID-MODELS.md) — 面向 Android CPU 的混合/线性注意力模型候选调研清单。 `legacy`
- [FUSION.md](FUSION.md) — 三轨混合本地小模型栈的综合架构与实测结论（含已否决路线）。 `legacy`
- [MAMBA-IZE.md](MAMBA-IZE.md) — 把二次复杂度组件替换为常量状态/扫描结构的设计稿。 `legacy`
- [A1-BITMASK-DESIGN.md](A1-BITMASK-DESIGN.md) — 文法约束解码位集掩码加速的可行性设计与实现草图。 `legacy`
- [ALGO-EXTRA.md](ALGO-EXTRA.md) — 云手机 CPU 推理的数据结构与算法再优化清单。 `legacy`
- [OPTIMIZATION-200.md](OPTIMIZATION-200.md) — 200 条云手机本地推理性能加强清单与可行性标注。 `legacy`
- [PLAN-200.md](PLAN-200.md) — 基于 200 条清单的分波执行计划、验收证据与状态。 `legacy`

## 5. 旗舰算法与评测底座（①–⑰）

- [LOCAL-BENCH.md](LOCAL-BENCH.md) — 真机本地基准：prefill 75.57 tok/s、decode 23.93 tok/s、3.6KB 压缩 43.9s；离线压缩 A/B：baseline 命中 0/8 vs 次模 8/8（全程不调云端 API）。 `active`
> 三态：**已验收**（已接网关 / 真机实测）、**离线库未接线**（纯 Kotlin/ESM 库已提交并评测，尚未接进网关）、**进行中**（实现/评测在跑）。本类全部标 `active`，接线状态以本段与各文档正文为准；①–⑰ 实测汇总见 [`HIGHLIGHTS.md`](HIGHLIGHTS.md)。

**总览与草稿**

- [HIGHLIGHTS.md](HIGHLIGHTS.md) — ①–⑰ 旗舰亮点与论文/项目映射，含实测数字与三态汇总。 `active`
- [README-HIGHLIGHTS-DRAFT.md](README-HIGHLIGHTS-DRAFT.md) — README「核心亮点」重写草稿（已同步为已验收版本）。 `active`

**已验收（已接网关 / 真机实测）**

- [VERIFIED-CACHE.md](VERIFIED-CACHE.md) — ① 验证型语义缓存 vCache：top1/top2 边际 + 极性签名，默认 `semanticVerify=true, minSim=0.92, margin=0.04`；LlmGateway 与 UpdateControlServer 端点已提交。 `active`
- [SPECULATIVE-DECODE.md](SPECULATIVE-DECODE.md) — ② 免训练投机解码 + KV 量化：q8_0/q4_0 + ubatch 512 + threads 6 默认开启，真机 health=200；Prompt Lookup 当前设备二进制不支持、默认关闭。 `active`
- [CONTEXT-CURATOR.md](CONTEXT-CURATOR.md) — ⑦ Context Curator + Radix 前缀缓存：稳定前缀 84.7–91.6% vs 重排 8–9%，token 节省 1505–6530。 `active`
- [TOOL-RAG.md](TOOL-RAG.md) — ⑧ Tool RAG + 工具调用 DAG：top-3 命中 5/5，token 节省 70%。 `active`
- [SKILLS-LIBRARY.md](SKILLS-LIBRARY.md) — ⑨ 技能库 `@dshago/dshago-skills`：5/5 命中，测试 5/5。 `active`
- [SENTINEL-BANDIT.md](SENTINEL-BANDIT.md) — ⑩ Bandit 路由 + Local Sentinel：LinUCB 净奖励 0.679 vs fixed-cloud 0.651；Sentinel 拦截 10/10、误伤 0/10。 `active`
- [MULTIAGENT-TEAM.md](MULTIAGENT-TEAM.md) — ⑪ Contract Net 多智能体：makespan −17.9%、成本 −20%（vs 静态均分）。 `active`
- [OBSERVABILITY.md](OBSERVABILITY.md) — ⑫ OTel GenAI 可观测性：6/6 断言、成本归因、CUSUM 漂移检出。 `active`
- [EVAL-HARNESS.md](EVAL-HARNESS.md) — ⑤ 评测底座 `scripts/evals`：dry-run 通过；本地 prefill 109–126 tok/s、decode 24 tok/s。 `active`
- [BENCH-SUITE.md](BENCH-SUITE.md) — ⑤ 统一基准套件 `scripts/bench`：custom 2159 / lean −49% / frugal −44% / hybrid −78% dry-run。 `active`

**离线库未接线（已提交并评测）**

- [MEMORY-OS.md](MEMORY-OS.md) — ③⑥ RAPTOR + Memory OS：top-1 召回 3/3、token −91%（267→25）；`RaptorMemory.kt` 已提交、尚未接进网关。 `active`
- [CACHE-INDEX.md](CACHE-INDEX.md) — ⑭ 缓存索引与淘汰：LRU 64.45% → S3-FIFO 67.10% → TinyLFU 70.50%；反极性误命中已由①语义/极性门控补上。 `active`
- [LOCAL-VERIFIER.md](LOCAL-VERIFIER.md) — ⑮ Local Verifier：事实召回/精确 100%、注入拦截 100%、误伤 0、logprob 校准；离线库未接线。 `active`
- [SUBMODULAR-COMPRESS.md](SUBMODULAR-COMPRESS.md) — ⑬ 次模压缩 `SubmodularCompressor.kt`：CELF 覆盖率 60.3% vs 首尾截断 35.3%（→1.7×）；离线库未接线。 `active`
- [SPRT-CASCADE.md](SPRT-CASCADE.md) — ⑯ SPRT 级联 + 预算 Pacing：本地 70% 正确时成本 200→55、acc 73.5%；PID 预算超支 +100%→0%；离线库未接线。 `active`

**进行中**

- [QUERY-AWARE-COMPRESS.md](QUERY-AWARE-COMPRESS.md) — ⑰ Query-aware 压缩 + 预算 DP：已提交，离线库未接线（选句 97.5%/冗余 35.6%，预算DP 59.2%/24.3%）；与⑬次模覆盖互补。 `active`
- [SECURITY-EVAL.md](SECURITY-EVAL.md) — 提示注入防御评测 `scripts/security-eval`：static 17/17、membrane 基线 11/17，6 个漏拦策略加固中（harden）。 `active`

## 6. agent 插件与控制膜

- [PLUGIN-TOOLS.md](PLUGIN-TOOLS.md) — 离线库插件注册真实 DSH 工具（ctx.tools.register）：tool_rag_select/plan_dag、skill_add/search/extract、team_dispatch、cache_savings/stable_prefix_check 共 8 个工具；含 schema/契约测试与限制。 `active`
- [PLUGIN-BUNDLES.md](PLUGIN-BUNDLES.md) — 6 个插件 bundle 分类（2 官方 UI + 4 离线库）；离线库加空 `apply()` 以便 DSH 加载；打包进 runtime 说明与契约测试。 `active`
- [CAMEL-MEMBRANE.md](CAMEL-MEMBRANE.md) — ④ CaMeL 能力/数据流隔离膜：capability-engine/policy/hook 接入、10→11 单测、membrane 17/17 与加固记录、局限。 `active`
- [PLATFORM-V1.md](PLATFORM-V1.md) — 控制面 v1（/__dshago/v1/capabilities|health|mode + 统一错误，旧路由兼容）与最小插件 SDK（manifest schema/校验器/mock host/示例）。 `active`
- [REASONING-MODES.md](REASONING-MODES.md) — 官方设置页「推理模型」四档位插件及其与官方推理等级分离的设计。 `active`
- [AGENT-AUTO-MODE.md](AGENT-AUTO-MODE.md) — 推理档位自动判定纯函数、预览/开关接口与健康观测。 `active`
- [AGENT-MEMORY.md](AGENT-MEMORY.md) — E/F 借鉴清单落地：MCP/ACP、控制面 schema 与记忆/上下文设计。 `active`
- [AGENT-TEAM.md](AGENT-TEAM.md) — 本项目使用子智能体（Agent Teams）派活、失败复盘与验收的实战手册。 `active`
- [SUBAGENT-TASKS.md](SUBAGENT-TASKS.md) — 指向 acme-gateway 的一次性子智能体任务书（agent 侧与本地模型侧）。 `legacy`
- [CONTROL-API.md](CONTROL-API.md) — 本机控制面 API、8080 同源票据鉴权与端点/路由说明。 `active`
- [CONTROL-ATOMS.md](CONTROL-ATOMS.md) — 控制原子总表（单一事实源）：原子分类、现状与深度绑定规划。 `active`
- [CONTROL-INVENTORY.md](CONTROL-INVENTORY.md) — DSH vendor 可包装导出点（L2 模块钩子）的源码盘点。 `active`
- [DATA-MEMBRANE.md](DATA-MEMBRANE.md) — L2 数据膜（字段级 deny/redact/audit）的实现、实测与限制。 `active`
- [DEEP-CONTROL.md](DEEP-CONTROL.md) — 深控落地总览：四档策略到审计、PM、cgroup、rlimit、seccomp、ptrace。 `active`
- [MODULE-HOOK.md](MODULE-HOOK.md) — L2 控制层实验性 PoC：Node ESM 加载钩子包装 vendor 导出点。 `active`

## 7. 构建、发布与更新

- [DOWNLOAD-MIRRORS.md](DOWNLOAD-MIRRORS.md) — GitHub 下载加速源实测（ghfast/gh-proxy/直连/并行 Range）、`scripts/fetch-github-asset.sh` 用法、校验清单与安全限制。 `active`
- [CONNECTORS-ANDROID.md](CONNECTORS-ANDROID.md) — 官方连接器（企微/钉钉/腾讯会议/飞书/Notion/腾讯文档/Linear）在 Android/bionic 的 CLI 适配、binDir/skillsDir 配置、运行时 provisioning；Telegram 无包。 `active`
- [NODE-PTY-ANDROID.md](NODE-PTY-ANDROID.md) — node-pty Android arm64 交叉编译（NDK r27c、静态 libc++、bionic openpty shim）、落位与验证。 `active`
- [PLUGIN-INSTALL-ANDROID.md](PLUGIN-INSTALL-ANDROID.md) — Android 插件市场 pnpm 修复（worker.js 缺失根因）与 profile `.npmrc` ignore-scripts seed。 `active`
- [ANDROID-ADDONS.md](ANDROID-ADDONS.md) — Android 原生扩展构建：GitHub Actions + NDK 交叉编译 `node-addon-require-builtin`（静态 libc++，napi-v9，落位 `build/napi/napi-v9-android-arm64/require_builtin.node`），供 DSH 0.3.0 在 bionic 启动。 `active`
- [NATIVE-DEPS-030.md](NATIVE-DEPS-030.md) — DSH 0.3.0 原生依赖在 Android bionic 的实测：require-builtin 为唯一启动硬阻塞；koffi 可升 3.5.0+android 包；node-pty 需 NDK 重编；sharp/sherpa 无 android 降级；install-scripts 白名单。 `active`
- [BUILD.md](BUILD.md) — 从零构建并安装 APK 的完整步骤、外部产物准备与验证清单。 `active`
- [MANUAL-BUILD.md](MANUAL-BUILD.md) — 不使用 Gradle 的手工 APK 构建流程与踩坑记录。 `active`
- [TOOLCHAIN.md](TOOLCHAIN.md) — 本机 Android 构建工具链安装与验证记录。 `active`
- [ANDROID-ADDON-BUILD.md](ANDROID-ADDON-BUILD.md) — bionic/arm64 原生扩展（`require_builtin.node`）交叉编译与集成。 `active`
- [RELEASE.md](RELEASE.md) — GitHub Release 发布流程、校验与资产约定（Gitee 已弃用）。 `active`
- [RELEASE-NOTES-v0.3.36.md](RELEASE-NOTES-v0.3.36.md) — v0.3.36 相对 v0.3.22 的发布说明存档。 `legacy`
- [RELEASE-NOTES-v0.3.39.md](RELEASE-NOTES-v0.3.39.md) — v0.3.39 相对 v0.3.22 的发布说明存档。 `legacy`
- [UPDATE.md](UPDATE.md) — `scripts/update-vendor.sh` + 启动检查的 vendor 自我更新机制。 `active`
- [RUNTIME-UPDATE.md](RUNTIME-UPDATE.md) — 应用内 runtime 更新通道：清单校验、事务切换、回滚与未验证项。 `active`
- [KERNEL-UPDATE.md](KERNEL-UPDATE.md) — 清单驱动的内置 Cromite 内核检查/升级流程与实测。 `active`
- [NODE-UPDATE.md](NODE-UPDATE.md) — node 与 vendor 成对更新管线、ABI 矩阵、回滚与磁盘预算。 `active`
- [NODE.md](NODE.md) — 早期将本机 node 升级到 v26.14.0 的记录。 `legacy`
- [CLEANUP.md](CLEANUP.md) — 版本清理策略与 `scripts/prune-versions.sh` 的用法及幂等性说明。 `active`
- [UPDATE-DRILL.md](UPDATE-DRILL.md) — `update-vendor.sh` 链路历史演练实测存档（含旧终端注入上下文）。 `legacy`
- [KERNEL-OPTIONS.md](KERNEL-OPTIONS.md) — 更换 WebView/Chromium 内核的四方案对比与网络/设备实测可达性记录。 `legacy`

## 8. 测试、验收与排障

- [CI-TESTS.md](CI-TESTS.md) — 离线 CI 测试流水线 `.github/workflows/tests.yml`：无需真机/联网的 job 与命令清单。 `active`
- [E2E.md](E2E.md) — 真机端到端验收集 `scripts/e2e`：11 用例（默认只读；云聊天/启停本地模型需显式开关）；含控制票据获取说明。 `active`
- [GATEWAY-CONTRACT.md](GATEWAY-CONTRACT.md) — `/llm/*` API 契约测试（mock+live 15 PASS/1 SKIP/0 FAIL）：鉴权、stats 字段、语义参数回环、probe、drain/resume。 `active`
- [QA-REPORT.md](QA-REPORT.md) — 全仓 QA 扫描（node --check 84/84、bash -n 38/38、eval dry-run 18/18、node --test 13/13）与待办。 `active`
- [REDTEAM-MEMBRANE.md](REDTEAM-MEMBRANE.md) — CaMeL 控制膜红队审计：绕过矩阵、已修/残留风险与回归测试。 `active`
- [VERIFY.md](VERIFY.md) — `server/start.js` 反代链路的离线冒烟验证记录（假上游 + 真实 vendor）。 `active`
- [REGRESSION.md](REGRESSION.md) — v0.3.34 真机回归记录与逐项验收结果。 `active`
- [ACCEPTANCE-acme-gateway.md](ACCEPTANCE-acme-gateway.md) — 第三方 API provider（acme-gateway）接入与双线委托验收清单（密钥已脱敏）。 `active`

## 9. 历史与实验（legacy / 已废弃）

- [HANDOFF.md](HANDOFF.md) — 2026-12-09 交接快照：当时架构、验证命令与给接手者的建议。 `legacy`
- [ONBOARDING.md](ONBOARDING.md) — 已删除的原生登录页（`OnboardingActivity`）实现与设计对照留档。 `deprecated`
- [CONTAINER.md](CONTAINER.md) — 已被自包含运行时取代的容器终端/无 root 路线定案留档。 `deprecated`
- [TERM-PERF.md](TERM-PERF.md) — 已删除的自研注入式终端（`panel.js`/8081 PTY）性能优化历史文档。 `deprecated`
- [TERMINAL-PERF.md](TERMINAL-PERF.md) — Cortex 容器环境下官方终端配置调优报告（环境与默认实现已变化）。 `legacy`
- [BORROW-100.md](BORROW-100.md) — 112 条论文/项目/系统工程可借鉴清单。 `legacy`
- [BORROW-100-STATUS.md](BORROW-100-STATUS.md) — 112 条借鉴清单的落地状态跟踪快照。 `legacy`
- [BACKLOG-PLAN.md](BACKLOG-PLAN.md) — 基于借鉴清单状态的剩余事项与执行计划（2026-12-12）。 `legacy`
- [TASKS-P0.md](TASKS-P0.md) — 2026-12-12 P0 任务卡与进度快照（含打印版）。 `legacy`

## 10. 使用手册与产品备查

- [BACKLOG-UNFINISHED.md](BACKLOG-UNFINISHED.md) — 未完成计划与已知限制（CUA/Telegram IM、连接器未受支持路径、node-pty 交互、RuntimeUpdater 同版本/下载源、pnpm ignore-scripts、DSH 原生降级、镜像失效与测试覆盖）。 `active`
- [OFFICIAL-FEATURES-030.md](OFFICIAL-FEATURES-030.md) — DSH 0.3.0 官方功能在 Android 的可用性：连接器/IM 需安装启用、CUA 仅 macOS/Windows、语音/TTS/时间线/MCP/ACP 可用；配置兼容性（acme/subagent/agent-default 注入正常）。 `active`
- [DSH-030-UPGRADE.md](DSH-030-UPGRADE.md) — DSH 0.2.3-alpha.4 → 0.3.0-rc.2 升级评估/记录：破坏面 24 条仅 1 条影响（exec-host 改名 + atoms 重生成），试跑与兼容矩阵、阻塞与风险。 `active`
- [PLAYBOOK.md](PLAYBOOK.md) — 使用者操作手册：快速开始、网关 recipes、评测基准、①–⑰ 算法库三态、插件与平台、故障排查。 `active`
- [CLOUD-PC-EXPLORATION.md](CLOUD-PC-EXPLORATION.md) — 云电脑探索归档（WorkBuddy 云电脑调研、同类产品全景、4 方向对比、算法/论文、脚手架接入路径与任务清单）；**状态：暂缓/未启用**。 `legacy`
