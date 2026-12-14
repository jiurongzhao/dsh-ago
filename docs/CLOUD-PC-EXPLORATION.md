# 云电脑（Cloud PC）探索记录与备查

> **状态：暂缓 / 未启用（2026-12-15）**
> 本文汇总本轮关于“云电脑”的全部讨论、调研、选型与设计，供以后需要时直接启用；**当前不实施、不接任何云电脑服务、仓库中无云电脑相关代码/密钥**。
> 结论：**不把 DSH AGO App/runtime 部署到云电脑**；云电脑即使将来启用，也只作为「我们自己的脚手架 / 远程工具机」，不是产品运行目标。

---

## 1. 背景与问题

DSH AGO 现有算力是**云手机**（Android 10 / arm64 / 8GB / root）：全内置离线 runtime、本地 Qwen3-1.7B、网关压缩/缓存/预算、控制膜、自愈都在云手机里。

讨论云电脑的出发点是：
- 补齐云手机没有的能力：**桌面、Chrome、完整 Linux/Windows 工具链、x86 软件、Docker/Playwright 等**；
- 把“重活/桌面活/浏览器活”从 8GB 云手机外挂出去；
- 观察 WorkBuddy 等产品的“云电脑”体验，判断是否有可借鉴之处。

**注意（最终收窄）**：
- 只借鉴 WorkBuddy 的**云电脑**（执行位置/持久云桌面/跨设备访问/生命周期），**不借鉴**其专家、技能、连接器、原生多端、语音、图片、企微生态；
- 云电脑**不是** DSH AGO 的部署目标：不移植 arm64 Android runtime、不移植 Kotlin 网关到 Linux、不做“云电脑版 App”；
- 云电脑放弃前最后定位：**脚手架**——给 agent/开发临时使用的远程电脑。

---

## 2. WorkBuddy 的“云电脑”是什么

参考：
- [WorkBuddy 云电脑文档](https://www.workbuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Cloud-Computer)
- [WorkBuddy 移动端](https://www.workbuddy.cn/docs/workbuddyapp/Overview)、[多端协同](https://www.codebuddy.cn/docs/workbuddyapp/features/Multidevice)
- [WorkBuddy 小程序](https://www.workbuddy.cn/docs/workbuddymini/quick-start/Quickstart)

三个层次：
1. **产品内「云电脑（BETA）」= 任务运行位置**：与「这台电脑」并列、侧栏切换；任务在云端运行、**跨设备共享**；官方标注 BETA、部分能力与本地不完全一致。
2. **与中兴合作的「AI 云电脑」硬件**：搭载原生 WorkBuddy，融合腾讯云算力 + 混元大模型，面向学生/职场人/OPC 一人公司/小微团队（[腾讯新闻](https://news.qq.com/rain/a/20260609A05K5X00)、[网易](https://www.163.com/dy/article/KUHOQSRA0511CPVM.html)）。
3. **配套玩法**：手机 App / 微信小程序提供「云端工作（云端沙箱）」与「连接电脑（远控桌面端）」；社区有“免费云电脑 24h 挂机 WorkBuddy + 飞书遥控”用法（[TeleAgent 文章](https://cloud.tencent.com.cn/developer/article/2790088)）。

**只借鉴的 4 件事**：① 执行位置（云端电脑 / 这台电脑 / 连接电脑）；② 独立持久云桌面（关机不丢、随时唤起）；③ 跨设备共享/接管（任意设备同一台云电脑、同一任务状态）；④ 云电脑生命周期（开通/唤醒/休眠/快照/删除 + 额度）。

---

## 3. 同类产品与功能全景

### 3.1 办公 Agent 工作台
- **WorkBuddy（腾讯）**：桌面工作台、手机/IM 遥控电脑、云电脑（BETA）、多模型切换、技能/专家/连接器、企业版席位、积分。
- **豆包工作（字节）**：独立桌面端、深度打通飞书、多模型（Kimi/GLM/DeepSeek）、21 个专业工作台、手机/飞书发任务；日活 800 万（[钛媒体对比](https://www.tmtpost.com/8214460.html)）。
- **千问办公（阿里）**：网页+PC 客户端、10 款模型、Team Agent、内嵌钉钉、IM/定时任务。
- **Claude Cowork / Grok Bot**：桌面“工作代理”，文件、记忆、连接器、计划任务、审批/接管；**不是云电脑**（[对比文章](https://www.datacamp.com/zh/blog/grok-bot-vs-claude-cowork)）。
- **Manus 2.0**：任务拆解→云端电脑执行；手机远程控制电脑/云电脑；**Cloud Computer** = 可购买一台“必须常开”的专属云电脑（游戏服/自动化/长任务），支持 Cloud Computer 上 Build（[Manus 文档](https://manus.im/docs/website-builder/getting-started)、[Google Play](https://play.google.com/store/apps/details?id=tech.butterfly.app&hl=zh_HK)）。

### 3.2 Agent 云环境 / 沙箱平台
- **阿里云无影 AgentBay**（[产品概述](https://www.alibabacloud.com/help/zh/agentbay/product-overview/what-is-eds-agentbay)）：
  - 四类环境：**BrowserUse（云端浏览器）、ComputerUse（Windows/Linux 云电脑）、CodeSpace（代码空间）、MobileUse（云手机）**；
  - SDK + MCP 两种接入；按需创建/用完释放/按活跃时间计费；企业级安全容器、VPC 隔离、权限/网络白名单/应用白名单；自定义镜像；跨平台数据持久化；会话回放；内置 ToolUseAgent（Credits）。
- **扣子/TRAE 轻量版「云电脑」**（[文档](https://docs.coze.cn/cozespace_device.md)）：三方精选 Agent 持续在线运行的云端环境（关机/离线也继续跑）；规格 2C4G / 4C8G / 8C16G，按规格可同时跑 **1 / 5 / 10 个 Agent**；按每天实际运行时间计费；**云手机**也可用；企业版管理员统一分配/扩容；官方安全准则（账号隔离、勿存敏感信息）。
- **E2B / Daytona**：Firecracker microVM 沙箱，“可组合的完整计算机”（独立内核/文件系统/网络），文件、命令、Git、LSP API，启动快、模板化（[沙箱全景](https://github.com/cdavid817/awesome-agent-tutorial/blob/31a6f3cb63912cda8cad757ae8761fced7db503c/%E9%99%84%E5%BD%95/%E9%99%84%E5%BD%95R-%E4%B8%BB%E6%B5%81Agent%E6%B2%99%E7%AE%B1%E7%B3%BB%E7%BB%9F%E5%85%A8%E6%99%AF.md)）。
- **Simular box**：4C8G Linux 桌面、Chrome + 持久 shell、免费 5,000 credits（≈25h）、MCP/OAuth、**官方 DSH 插件**（`dsh-box`）、空闲约 1s 唤醒（[box.simular.ai](https://box.simular.ai)、[pricing](https://box.simular.ai/docs/pricing)）。
- **TeleAgent（电信）**：限免 4C8G Windows 云电脑 + 积分；**InstaBox**：免费 4C8G Linux/Android 镜像，空闲 30 分钟关机（[InstaBox](https://www.appinn.com/egg-instabox/)）；**JVS Claw（阿里云）**：托管 OpenClaw 的 7×24 云主机（[介绍](https://developer.aliyun.com/article/1731000)）。
- **Puter**：开源浏览器云电脑，打开即用、可自托管（[官网](https://puter.com)）；**海马云电脑/海鸥云电脑**：云游戏类，宣称免登录，不适合跑 Agent。

### 3.3 DSH 衍生客户端
- **dsh-Go**：多端客户端 + 本机跑 DSH + SSH/DSHarness Remote 遥控电脑 + 手机操控 + 插件 SDK（[仓库](https://github.com/ccch1mneyyy/dsh-go)）。
- **dsh-TUI**：社区终端界面（`dsh --profile tui` 插件，非官方内置）。

### 3.4 免费云电脑门槛（调研当时）
| 产品 | 免费内容 | 登录/门槛 | 备注 |
|---|---|---|---|
| Puter | 浏览器云桌面，免注册即用 | 无需 | 仅浏览器内应用 |
| 海马云/海鸥 | 云游戏 | 宣称免登录 | 非通用开发桌面 |
| TeleAgent | 限免 + 积分；4C8G Windows 云电脑 | 电信账号（可小号） | 适合装 WorkBuddy |
| InstaBox | 4C8G / 20GB，Linux/Android | 领取/登录 | 30 分钟空闲关机，需手动/API 唤醒 |
| Simular | 5,000 credits（3,000+2,000），4C8G Linux | Google/GitHub/Apple OAuth（不绑卡/不要手机号） | 免费档无公网 IP/SSH；14 天休眠删机；容量可能排队 |
| WorkBuddy | 新用户 5,000 Credits | 微信/腾讯账号 | 产品内额度，不是通用云电脑 |

---

## 4. 讨论过的 4 个方向（保留备查）

| | ① 远程手脚 | ② 云电脑服务器版 | ③ 跑 WorkBuddy 对比 | ④ 替代云手机 24h 挂机 |
|---|---|---|---|---|
| 云电脑角色 | 远程电脑（shell/Chrome/桌面） | 运行主机 | 竞品体验环境 | 常驻宿主机 |
| 谁在云电脑上 | 仅工具调用（`mcp__box__*`） | DSH + 插件 + 控制膜 | WorkBuddy 桌面客户端 | DSH/agent + 定时/IM |
| 谁在云手机 | DSH 全部（网关/本地模型/控制膜/自愈） | 退居客户端/备用 | 无关 | 不再承担/备用 |
| 移植改造 | 几乎零（官方 dsh-box） | 高（arm64 bionic → x64 Linux；Kotlin 网关） | 只需 Windows 云电脑 | 中 |
| 免费可行性 | ✅ Simular ~25h 够试用 | ❌ 免费撑不住 24h | ✅ TeleAgent 限免 | ❌ Simular 限制多 |
| 风险 | 额度/排队/无 SSH | 工程量大、丢离线卖点 | 仅调研 | 成本/实名/合规 |

**最终决定（2026-12-15）**：四个方向**都不做**；云电脑整体**放弃**。原因：定位收窄为“脚手架”后仍无必须性；不把 App 放云电脑；免费方案限制多（额度/休眠/删除/排队/无公网 IP）；工程投入产出比不足。

---

## 5. 若未来启用：可借鉴的能力与算法/论文

> 仅“云电脑/执行环境”相关；办公 Agent 的专家/技能/连接器/多端/语音/IM **不借鉴**。

| 能力域 | 数据结构/算法 | 论文/项目 |
|---|---|---|
| 执行位置与任务连续性 | 任务状态机、事件溯源 + WAL、幂等键、lease/fencing、Saga、持久化队列、DAG + 优先级队列、公平队列（DRR/WFQ） | Temporal / DBOS（durable execution）、Sagas（Garcia-Molina & Salem 1987）、Workflow Patterns、Borg/Omega（Verma 2015）、Kubernetes reconciliation |
| 云电脑快速唤醒/恢复 | 快照/恢复、预热池、镜像分层（OCI/overlayfs）、延迟加载（eStargz/Nydus）、CRIU | Firecracker（Agache et al. NSDI 2020）、Catalyst（Du et al. 2020）、gVisor、CRIU |
| 远程访问/接管 | PAKE 配对、Noise/X25519+AEAD、WireGuard 覆盖网、反向隧道、QUIC/WebRTC、SSH/PTY、VNC/RDP/noVNC/Guacamole、hedged requests | Noise Protocol、WireGuard、Tailscale、Magic Wormhole、WebRTC、The Tail at Scale（Dean & Barroso 2013） |
| 多端状态同步 | CRDT（LWW/OR-Set）、向量时钟、SSE/WebSocket、事件重放、乐观 UI | CRDTs（Shapiro et al. 2011）、Local-first software（Kleppmann et al. 2019）、Yjs/Automerge |
| 文件/状态同步 | rsync/CDC（Rabin 指纹）、CAS、快照 diff | rsync（Tridgell 1996）、Casync/desync |
| 隔离/凭据/安全 | microVM、namespaces/seccomp/cgroups、能力令牌（macaroon）、策略引擎、信息流隔离 | Firecracker、gVisor、CaMeL（2025）、FIDES（2025）、Macaroons（2014）、Zanzibar（2019）、Spotlighting |
| 额度/计费/配额 | 双录账本 + 幂等、令牌桶/漏桶、DRR、预算 pacing PID、在线背包 | Bandits with Knapsack（Badanidiyuru 2018）、Online Budget Pacing（Balseiro & Gur 2019）、FrugalGPT / Hybrid LLM / RouteLLM |
| 云电脑上的模型/成本（与本地侧互补） | 本地 Qwen3（x64 llama.cpp）+ 网关压缩/缓存/预算；SPRT 级联 | KIVI/KVQuant、Prompt Lookup、RadixAttention/Prompt Cache、LLMLingua 系、SPRT（Wald 1945） |
| 评测 | 任务成功率、唤醒延迟、续跑成功率、成本/任务、p95、隔离用例 | OSWorld（Xie 2024）、WebArena（Zhou 2023）、AndroidWorld（Rawles 2024）、AgentDojo |
| 观测 | OTel spans、EWMA/CUSUM、P²/t-digest 分位、tail sampling、成本归因 | OTel GenAI semconv、CUSUM（Page 1954）、t-digest（Dunning & Ertl 2019） |

**与现有两套互补关系**：
- 本地模型/网关侧：省 token、离线兜底、压缩缓存、校验、加速、预算、隐私；
- 云电脑侧：可达性（任意设备）、连续性（关机不丢/续跑）、执行半径（桌面/浏览器/重计算）；
- 例：云电脑额度有限 → 网关 hybrid −85% 让额度更耐用；云电脑休眠/断网 → 本地 Qwen3 继续兜底；云电脑桌面操作 → CaMeL 能力膜统一约束。

---

## 6. 若未来启用：脚手架接入路径（Simular 为例）

1. 用户登录 [box.simular.ai](https://box.simular.ai)（Google/GitHub/Apple OAuth）→ 在 [access 页面](https://box.simular.ai/access) 创建 `BOX_TOKEN`（`cb_...`，**只显示一次，不写仓库/文档/日志**）。
2. DSH 安装官方插件：`dsh plugin add https://github.com/simular-ai/box-plugin/releases/download/dsh-v0.3.0/dsh-box.tgz`。
3. 设置环境变量 `BOX_TOKEN=cb_xxx`（写进启动 env，不入库），重启 DSH；工具出现为 `mcp__box__*`。
4. 验证：让 agent 在 box 里跑 `uname -a`、开 Chrome 抓页面、执行脚本；测唤醒/休眠/延迟/额度。
5. 安全：不要放敏感数据；key 只存运行环境；盒子闲置 14 天会删；公平使用禁止脚本保活/代理/挖矿。

其他选型：
- 长期/程序化 → AgentBay（SDK+MCP、按活跃计费、会话隔离、BrowserUse/ComputerUse/CodeSpace/MobileUse）或 E2B/Daytona（microVM、模板/快照）；
- 常驻跑 Agent（关机不丢）→ Coze/TRAE 云电脑（按天计费、规格 1/5/10 Agent）或 Manus Cloud Computer；
- Windows 桌面软件 → TeleAgent（限免）或 AgentBay ComputerUse(Windows)。

---

## 7. 若未来启用：最小任务清单（均为当时讨论的候选，未派发）

| 候选 | 交付 |
|---|---|
| `w5-loc` | 执行位置抽象 + 任务状态机 + checkpoint/恢复（Kotlin/JS 库 + API + docs） |
| `w5-box` | Simular box 适配：官方 dsh-box 插件接法 + 生命周期/额度/休眠 + 实测报告 |
| `w5-linuxrt` | x64 Linux 可移植运行时装包（DSH + start.js + 插件 + control） |
| `w5-gw-node` | 网关 Node 移植（压缩/缓存/预算/语义缓存 probe） |
| `w5-access` | 浏览器/PWA 入口 + 扫码配对 + 加密隧道 + 跨端 attach |
| `w5-eval` | 云电脑验收（唤醒延迟、续跑、成功率、成本/任务、隔离） |

**前置说明**：`w5-linuxrt`/`w5-gw-node`/`w5-access` 属于“云电脑当主机”的重投入；在 2026-12-15 的收窄决定中已被明确排除（不部署 App、只当脚手架、最终放弃）。

---

## 8. 相关文档

- [README.md](../README.md)（定位与功能全景）
- [docs/HIGHLIGHTS.md](HIGHLIGHTS.md)（旗舰与实测）
- [docs/ARCHITECTURE.md](ARCHITECTURE.md)（四层架构与扩展点）
- [docs/PLAYBOOK.md](PLAYBOOK.md)（使用手册）
- [docs/DSH-GO-LESSONS.md](DSH-GO-LESSONS.md)（dsh-Go 借鉴与法务边界）
- [docs/LOCAL-RESIDENCY.md](LOCAL-RESIDENCY.md)、[docs/HYBRID-CLOUD.md](HYBRID-CLOUD.md)（本地/云端分工）

---

## 9. 决策日志

| 日期 | 事件 | 结论 |
|---|---|---|
| 2026-12-15 | 讨论 WorkBuddy 云电脑、调研免费云电脑与同类产品 | 只借鉴云电脑部分（执行位置/持久云桌面/跨设备访问/生命周期） |
| 2026-12-15 | 用户明确：不部署 App 到云电脑，只当脚手架 | 放弃 ②/④ 与 runtime 移植；仅保留“远程工具机”思路 |
| 2026-12-15 | 用户明确：云电脑整体放弃 | **暂缓/未启用**；讨论归档至本文，以备后用 |

> 法务与安全：只借鉴设计与思路，不复制任何第三方代码或素材（dsh-Go 为 AGPL-3.0；WorkBuddy/豆包/千问/Manus/AgentBay 等为商业产品，仅作功能调研）；不保存任何 `BOX_TOKEN`/账号凭据于仓库。
