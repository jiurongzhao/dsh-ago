# DSH AGO 旗舰亮点与论文/项目映射

> **一句话定位**：DSH AGO 是「口袋里的离线 Agent 主机」——把 DeepSeek Harness（DSH）agent 运行环境、本地 Qwen3-1.7B 小模型与 LLM 网关打包进一个全内置 APK，首启零联网即可用；再用「本地小模型扛脏活、云端大模型扛推理」的混合方式，同时拿下成本与能力。

## 0. 可引用事实基线（实测）

| 指标 | 数值 |
| --- | --- |
| 全内置 APK | 1,500,631,048 字节（sha256 `79d9ee53…197d34`），内置 DSH **0.3.0-rc.2** + Android 原生扩展 + 连接器 CLI/PTY，首启零联网 |
| 本地 Qwen3-1.7B | decode ≈27 tok/s，prefill ≈106 tok/s |
| 长会话 hybrid 压缩 | 云端 prompt 2552 → 254–390（−85~90%）；规则压缩 −47%；短会话不压缩 |
| localResidency=ondemand | 首次 0.6s 规则回退、就绪 2.7s、空闲 10 分钟卸载 |
| 网关并发 | 40 并发 40/40 成功 |
| 可靠性 | 配置持久化、初始化自愈、90s 健康检查+安全回滚、插件自愈、悬浮窗幂等 |

### 真机验收记录（2026-12-15，云手机 Android 10/arm64）

**最终 APK**：`1,500,631,048` 字节 / sha256 `79d9ee53…197d34`，内置 `runtime-20261222`（DSH **0.3.0-rc.2** + Android `require-builtin` + koffi 3.5.0 + 连接器 CLI + node-pty PTY）+ Qwen3-1.7B；GitHub `apk-latest` 与镜像 `http://39.106.131.12/com.dshago.apk` 已同步校验（`apk-latest` 校验以 GitHub 为准）。

- **升级热切**：旧服务仍在跑时安装新包 → 检测 runtime 标记与资产长度不一致 → 重解压（约 20947 条目/2–3s）→ 换入前停旧服务 → 8080 恢复约 11s；`.initialized` 更新为 `runtimeLen=182408410`。
- **插件加载（Wave4）**：6 个 bundle 全部 `[start] 插件已启用` 且**无 failed to import / did not activate**（`dshago-linux`、`dshago-reasoning-modes`、`dshago-tool-rag`、`dshago-skills`、`dshago-team`、`dshago-context-curator`）；修复 tool-rag `default export` 冲突 + 新 runtime 解压后立即补 `@dshago` 副本。
- **控制面 v1**：`GET /__dshago/v1/capabilities` → `apiVersion=v1`、9 项 capabilities；`/v1/health`、`/v1/mode` 复用旧逻辑；`/v1/nope` → `{ok:false,error:{code:"route-not-found"}}`。
- **压缩算法接线**：`POST /llm/config {"compressAlgo":"submod"}` → 响应/`stats` 回显 `compressAlgo=submod`、`compressAlgoAutoFallback=true`；恢复 `legacy` 后默认行为不变。
- **验收脚本**：`scripts/e2e/e2e.mjs`（带 ctrl 票据）**PASS=9 / SKIP=2 / FAIL=0**（v1 由 SKIP 转 PASS；云聊天/本地启停需显式 `--with-cloud`/`--with-local`）；`scripts/gateway-contract --live` **PASS=16 / SKIP=0 / FAIL=0**。
- **CaMeL 膜**：红队加固后 membrane **45/45**（34 攻击全拦 + 11 benign 0 误伤）、单测 13/13；启动日志加载 `capability-policy`（pro/deep-research, failOpen）。
- **验证型缓存**：`stats` 含 `semanticVerify/semanticMinSim=0.92/semanticMargin=0.04` 与计数；`cache/probe` 返回 `top1/top2/margin/polarity/wouldHit`（启用→`p=1;n=0`，禁用→`p=0;n=1`）。
- **本地加速与基准**：`llama-server` cmdline 含 `--cache-type-k q8_0 --cache-type-v q4_0 --ubatch-size 512 -t 6`（无 `--lookup-cache-dynamic`）；本地基准 **prefill 75.57 tok/s / decode 23.93 tok/s**、3.6KB 压缩 43.9s；离线压缩 A/B：首尾截断 0/8 vs 次模 8/8（`docs/LOCAL-BENCH.md`）。
- **pnpm 修复**：`start.js` 打 `pnpm shim=on`，`runtime/bin/pnpm --version` → **9.15.9**。
- **网关第二批接线（默认关闭/可回滚）**：`traceEnabled`（OTel JSONL 追加）、`cacheIndexEnabled`、`llmGuardEnabled`（scanSafety 拦截）、`compressVerifyEnabled`（checkFacts 保真，失败回退 legacy）、`routePolicy=off|sprt|bandit`、`memoryEnabled`（`/llm/memory/add`、`/llm/memory/retrieve`）；`/llm/config` 回显、`stats` 回显 `guardBlocked/compressVerifyFailed/routePolicyDecisions/memoryItems` 已落地（`traceLines` 内部计数未回显）；真机验证 `/llm/memory/add→retrieve` 返回事实文本；`scripts/gateway-contract --live`（16 PASS）与 e2e（9 PASS/2 SKIP）通过。


### DSH 0.3.0-rc.2 升级与官方功能验收（2026-12-15，第二轮真机）

| 项 | 结果 |
|---|---|
| 底座升级 | vendor `0.2.3-alpha.4` → **0.3.0-rc.2**（665 包）；`gen-atoms` exec-host 改名 + 重生成 `control/atoms.json`（**863** 条）；`feedback-bus` 测试同步 863 口径 |
| 启动硬阻塞与修复 | 0.3.0 强制 `node-addon-require-builtin`（npm 仅 glibc/musl/win32）；CI + Android NDK r27c 交叉编译 `require_builtin.node`（250,432 B，napi-v9，落位 `build/napi/napi-v9-android-arm64/`）→ bionic 加载成功、0.3.0 启动通过 |
| 应用内升级 | 0.2.3 App 上 `/check` → `/apply`：下载 305MB tar.gz（~3MB/s）→ sha256 → 解压 32800 文件/688MB → 切软链 → 重启 → 健康检查通过 → `runtime.version=0.3.0-rc.2`；缺 addon/目标残留两种失败均**自动回滚**（已实测） |
| 新 APK 安装 | zstd 49122 条目/3.7s 重解压（runtimeLen=221462949）；`.initialized` 更新；新版 Kotlin 生效 |
| 原生依赖 | koffi 升 3.5.0 + `@koromix/koffi-android-arm64@3.5.0`（真机加载 OK）；node-pty 无 Android 预编译（终端降级 pipe）；sharp/sherpa 降级 |
| 网关新默认 | 0.3.0 真机 `/llm/config`：`specType=ngram-simple`、`lookupEnabled=true`、`routePolicy=sprt`、`llmGuardEnabled/compressVerifyEnabled/cacheIndexEnabled=true`、`trace/memory=false`；新增一次性迁移 `migrateWave4Defaults()`（旧默认组合→新默认，用户自定义不覆盖） |
| 回归 | e2e **9 PASS / 2 SKIP / 0 FAIL**；gateway-contract `--live` **16 PASS**；gateway2-tests `--live` **OK**；6 插件全部启用、无 `did not activate`；`runtimeUpdateAvailable=false` |
| 官方功能 | 连接器 **飞书/Notion/腾讯文档/Linear** 激活；IM **飞书/QQ**（`dsh-im-bundle`）激活；企微/钉钉/腾讯会议缺 Android CLI；CUA 官方仅 macOS/Windows；插件市场 `dsh plugin add` 的 pnpm 在 bionic 上 worker 崩溃（本次用 npm 安装 profile 绕过） |

文档：`docs/DSH-030-UPGRADE.md`、`docs/NATIVE-DEPS-030.md`、`docs/OFFICIAL-FEATURES-030.md`、`docs/ANDROID-ADDONS.md`。


### 第二轮修复与官方功能补齐（2026-12-15 晚，runtime-20261222 / APK 79d9ee53）

| 项 | 结果 |
|---|---|
| 插件市场修复 | 根因：`pnpm.cjs` 非自包含，解包 worker pool 依赖同目录 `worker.js`，旧 runtime 漏打 → `dsh plugin add` 必报 `Worker pnpm#N exited`；补 `worker.js` + start.js seed profile `.npmrc`（`ignore-scripts=true`，绕过 `@larksuite/cli` 拒绝 android-arm64 的 postinstall）→ 真机 `dsh plugin add -w @deepseek-ai/dsh-feishu` **EXIT=0**，IM/企微/钉钉/腾讯会议同法安装成功 |
| 连接器 7/7 | 新增 `connectors/` 运行时（企微 wecom-cli 1.3.4 static、腾讯会议 tmeet 1.1.4 static、钉钉 dws 1.0.71 glibc+自包含 ld-linux wrapper、三套 skills，~89MB）+ `connectors-provision.js`：启动时同步 `<runtime>/connectors → files/connectors`、按已装 bundle 幂等 seed `binDir/skillsDir`；真机 7 个连接器全部激活（无 `did not activate`） |
| IM | 飞书/Lark、QQ 通过 `dsh-im-bundle` 激活；Telegram 0.3.0-rc.2 无 connector 包 |
| node-pty PTY | NDK r27c 交叉编译 `pty.node`（636,592B，静态 libc++，NEEDED 仅 libc/libm/libdl）；真机 `pty.spawn('/system/bin/sh')` 输出 `PTY_OK` + `/dev/pts/0`，终端恢复 PTY（不再降 pipe） |
| CUA | 仍不可用（官方 `ui-cua` 仅 macOS/Windows；无 Android 助手） |

## 1. 旗舰清单（①–⑰ 已验收 / 离线库 / 进行中）

> 三态说明：**✅已验收**＝已接网关或真机实测达标；**⚠️离线库**＝纯 Kotlin/ESM 库已提交并评测，但尚未接进网关；**🔄进行中**＝实现或评测仍在跑、未提交。由第三方子智能体实现、root 逐项验收；提交号截至 `d8094e2`。

| # | 旗舰 | 借鉴（年份/出处） | 实测 / 验收结果 | 状态 |
| --- | --- | --- | --- | --- |
| ① | 验证型语义缓存 vCache | vCache（arXiv:2502.03771） | LlmGateway 已接：top1/top2 边际 + 极性签名；默认 `semanticVerify=true, minSim=0.92, margin=0.04`；probe/cache 计数与 config 持久化；LlmGateway 与 UpdateControlServer 端点已提交 | ✅已验收 |
| ② | 免训练投机解码 + KV 量化 | Prompt Lookup Decoding、KIVI（ICML 2024） | KV 量化 q8_0/q4_0 + ubatch 512 + threads 6 默认开启，真机手工启动 health=200；Prompt Lookup flag 当前设备二进制不支持、默认关闭 | ✅已验收 |
| ③ | RAPTOR 分层摘要记忆树 | RAPTOR（ICLR 2024） | Kotlin 库 `RaptorMemory.kt` 已提交；评测 top-1 召回 3/3、token −91%（267→25） | ⚠️离线库 |
| ④ | CaMeL 能力控制膜 | CaMeL（arXiv 2025）、Spotlighting | 已提交（capability-engine/policy/hook + 10 单测；pro/deep 生效、fail-open）；security-eval 基线 11/17，6 漏拦由 harden 加固中 | ⚠️已提交（加固中） |
| ⑤ | 评测底座放大器 | RAGAS（EACL 2024） | `scripts/evals` dry-run 通过；bench 套件 dry-run：custom 2159 / lean −49% / frugal −44% / hybrid −78%；本地 prefill 109–126 tok/s、decode 24 tok/s | ✅已验收 |
| ⑥ | Memory OS | MemGPT（Berkeley 2023）+ 双时态图谱 | 与③同库：分级存储分页、事件/知识双图 | ⚠️离线库 |
| ⑦ | Context Curator + Radix 前缀缓存 | Manus、SGLang RadixAttention（NeurIPS 2024） | Radix 稳定前缀 84.7–91.6% vs 重排 8–9%；token 节省 1505–6530 | ✅已验收 |
| ⑧ | Tool RAG + DAG | Gorilla（NeurIPS 2024）、LLMCompiler（ICML 2024） | top-3 命中 5/5，token 节省 70% | ✅已验收 |
| ⑨ | 技能库 | Voyager（2023）、ExpeL（AAAI 2024）、AWM（2024） | 5/5 命中，测试 5/5 | ✅已验收 |
| ⑩ | Bandit 路由 + Local Sentinel | RouteLLM（ICLR 2025）、Hybrid LLM（ICLR 2024）、Conformal、SLM-as-guard | LinUCB 净奖励 0.679 vs fixed-cloud 0.651；Sentinel 拦截 10/10、误伤 0/10（security-eval 独立集 17 条） | ✅已验收 |
| ⑪ | Contract Net 多智能体 | Contract Net Protocol（Smith 1980） | makespan −17.9%、成本 −20%（vs 静态均分） | ✅已验收 |
| ⑫ | OTel GenAI 可观测性 | OpenTelemetry GenAI 语义约定（2024–2025） | 6/6 断言、成本归因精确、CUSUM 检出漂移 | ✅已验收 |
| ⑬ | 次模压缩 | Nemhauser 次模贪心（1978） | CELF 覆盖率 60.3% vs 首尾截断 35.3%（→1.7×），冗余更低 | ⚠️离线库 |
| ⑭ | 缓存索引与淘汰 | S3-FIFO、TinyLFU | 命中率 LRU 64.45% → S3-FIFO 67.10% → TinyLFU 70.50%；反极性误命中已由①语义/极性门控补上 | ⚠️离线库 |
| ⑮ | Local Verifier | Conformal、logprob 校准 | 事实召回/精确 100%；注入拦截 100%、误伤 0；logprob 校准（a=2.27, b=−1.23） | ⚠️离线库 |
| ⑯ | SPRT 级联 + 预算 Pacing | Wald SPRT、Online Knapsack、PID | 本地 70% 正确时成本 200→55、acc 73.5%；PID 预算超支 +100%→0% | ⚠️离线库 |
| ⑰ | Query-aware 压缩 + 预算 DP | LongLLMLingua、Provence、Lost in the Middle | 已提交（query-aware 选句命中 97.5%/冗余 35.6%；预算DP 59.2%/24.3%）；离线库未接线；与⑬互补 | ⚠️离线库 |

## 2. 经典数据结构 / 算法清单

| 结构 / 算法 | 用途 |
| --- | --- |
| Aho-Corasick | 多模式一次匹配：审计与策略匹配、敏感规则扫描、日志脱敏 |
| Radix Tree | 前缀压缩索引：prompt 前缀缓存、路由前缀匹配、RadixAttention |
| SimHash / LSH | 近似语义去重：缓存相似检索、语料去重、会话指纹 |
| TinyLFU | 频率+新近度缓存准入：缓存淘汰、热数据判定 |
| Count-Min Sketch / HyperLogLog | 流式计数与基数估算：预算/令牌统计、流量观测 |
| Conformal Prediction | 保形预测：路由/哨兵置信度门控、不确定性量化、错误率保证 |
| PPR（Personalized PageRank） | 图游走相关性：双时态图谱记忆检索、实体关系排序 |
| DAG + 拓扑排序 | 工具依赖调度：LLMCompiler 计划并行执行、去环 |
| Contract Net | 任务招标-中标-执行：多智能体分工与负载均衡 |
| LinUCB / Thompson Sampling | 多臂老虎机：路由/模式在线选择，探索-利用平衡 |
| CUSUM / EWMA | 变化点/异常检测：健康检查、流量异常、模型漂移预警 |

## 3. 定位对比（纯官方 vs 纯本地 vs DSH AGO）

| 维度 | 纯官方（云端 DSH） | 纯本地（单机小模型） | DSH AGO（混合） |
| --- | --- | --- | --- |
| 离线可用 | ✗ 依赖联网 | ✓ 全离线 | ✓ 首启零联网 |
| 能力上限 | 高（大模型+全工具） | 低（1.7B 受限） | 高（云端大模型兜底） |
| 成本 | 高（云端全量） | 极低 | 低（脏活下沉本地，云端省 85~90%） |
| 上下文 | 全量云端 | 本地受限 | hybrid 压缩 + 前缀/语义缓存 |
| 安全边界 | 云端策略 | 本地可控 | 控制膜 + 哨兵 + capability |
| 隐私 | 数据出网 | 数据全本地 | 敏感路径可留本地、按需出网 |

## 4. 约束（写作与验收边界）

1. **不训练**：一切旗舰都是推理期算法/工程，不改权重、不微调，避免越界承诺。
2. **8GB 手机**：内存、存储、发热是硬约束，指标须以真机实测为准，不引用云机/桌面数值。
3. **第三方子智能体开发 + root 验收**：旗舰实现由子智能体负责，root 逐项验收；已验收项回填实测数字，未接线项标「离线库」，④CaMeL 已提交（策略加固中），⑰Query-aware 已提交（离线库）。

> 关联：实测细节见 [`docs/INDEX.md`](INDEX.md) 各分类；论文对照见 [`docs/REFERENCES.md`](REFERENCES.md)。
