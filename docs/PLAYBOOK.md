# DSH AGO 操作手册（Playbook）

> 面向**使用者**：把散落在 README / HIGHLIGHTS / INDEX 与各旗舰文档里的 API、配置、脚本串成可直接照抄的 recipes。所有命令中的 token 一律用 `$TOKEN` 占位，请自行替换，勿贴真实值。
> 三态口径：**✅已验收**＝已接网关/真机实测；**⚠️离线库**＝库已提交并评测、未接网关；**🔄进行中**＝已提交加固中/待落地。实测数字见 [`HIGHLIGHTS.md`](HIGHLIGHTS.md)。

---

## 1. 快速开始

1. 安装 APK（`adb install -r com.dshago.apk`，或传手机点击安装），设备需 **arm64 Android 10+**、空闲 ≥3GB。
2. 首次点开：InitActivity 解压 runtime + Qwen3-1.7B 模型 → 完整性校验 → 启动服务 → 轮询 `127.0.0.1:8080`（最长 60s，健康检查最长 90s）→ 自动进 DSH 官方 Web 控制台。
3. 登录 / 云模型 API 配置由 **DSH 官方界面**负责，本 APK 不收集凭据。
4. 默认 `mode=auto` + `localResidency=ondemand`，无需手动切换：短会话走 `lean`，长会话走 `hybrid`（本地压缩）或回退 `frugal`（规则压缩）。

**端口与鉴权约定**

| 项 | 值 |
|---|---|
| 反向代理 | `http://127.0.0.1:8080`（实际端口见 `files/runtime/proxy-port.json`） |
| App 控制面/网关 | 基址 `127.0.0.1:18091`（占用则试 `18091..18111`），端口/token 见 `files/runtime/dshago-bridge.json` 字段 `port`/`token`/`unix` |
| 控制面鉴权 | TCP 用 `X-DSHAGO-TOKEN: $TOKEN`；8080 侧 `/__dshago/*` 用控制票据（`X-Dshago-Ctrl` 或 `?ctrl=`） |
| 用户数据/模型/日志 | `filesDir/dsh-home`、`filesDir/llm`、`filesDir/runtime`；日志 `filesDir/dsh.log` 与 `filesDir/llm/server.log` |

```bash
CTL=http://127.0.0.1:18091
AUTH="X-DSHAGO-TOKEN: $TOKEN"

# 健康检查（8080 只读，免票据）
curl -s http://127.0.0.1:8080/__dshago/health
curl -s http://127.0.0.1:8080/__dshago/bridge.json   # 取 port/token（反代侧）
curl -s "$CTL/llm/gateway/health" -H "$AUTH"
curl -s "$CTL/llm/status" -H "$AUTH"                 # 本地模型运行状态
```

> token 读取优先级（bench 脚本同）：`--token` → 环境变量 `DSHAGO_TOKEN` → bridge 文件 → `GET /__dshago/bridge.json`。

---

## 2. 网关配置 recipes（`POST /llm/config`）

统一写法：`curl -s -X POST "$CTL/llm/config" -H "$AUTH" -H 'Content-Type: application/json' -d '<json>'`。

```bash
# 模式：auto/lean/frugal/hybrid/cache/memory/compress/local/chat/custom
curl -s -X POST "$CTL/llm/config" -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"mode":"frugal"}'
# 自定义瓦片（tiles: prefix/cache/tools/middle/facts/plan/rule/local/cloudsum/shrink_tools/shrink_sys/tools_off）
curl -s -X POST "$CTL/llm/config" -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"mode":"custom","tiles":["tools","middle","facts","plan","rule"]}'

# 压缩路径 contextMode: auto|direct|scp|rule|local|cloud|hybrid；切规则压缩可整体回退
curl -s -X POST "$CTL/llm/config" -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"contextMode":"rule"}'
curl -s -X POST "$CTL/llm/config" -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"localCompress":false}'     # 完全停用本地压缩

# 语义缓存（vCache）：语义命中需 top1≥minSim 且 top1-top2≥margin 且极性签名相等
curl -s -X POST "$CTL/llm/config" -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"semanticVerify":true,"semanticMinSim":0.92,"semanticMargin":0.04}'
# 回滚：{"semanticVerify":false}

# 本地驻留 off/ondemand(默认)/always；空闲卸载 idleUnloadMs(默认 600000ms)
curl -s -X POST "$CTL/llm/config" -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"localResidency":"always","idleUnloadMs":1800000}'

# 预算/限价（USD/token/wall 经 /llm/config 持久化）；resetBudget 清空会话 token 统计
curl -s -X POST "$CTL/llm/config" -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"budgetUsd":5,"resetBudget":true}'

# 本地推理加速：KV 量化/投机/lookup/线程（下次启动生效）
curl -s -X POST "$CTL/llm/config" -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"kvQuantEnabled":true,"lookupEnabled":false,"ubatchSize":512,"threads":6}'
# ⚠️ 当前设备 llama-server 二进制不含 --lookup-cache-dynamic，lookupEnabled 默认 false（仅 KV 量化 q8_0/q4_0 生效）

# 本地模型手动控制
curl -s -X POST "$CTL/llm/start"  -H "$AUTH"
curl -s -X POST "$CTL/llm/stop"   -H "$AUTH"
curl -s "$CTL/llm/status" -H "$AUTH"
curl -s "$CTL/llm/metrics" -H "$AUTH" | grep -o '"localResidency":"[^"]*"'
```

**观测/探测**

```bash
curl -s "$CTL/llm/gateway/stats" -H "$AUTH"        # semanticVerify/minSim/margin + 计数
curl -s "$CTL/llm/gateway/health" -H "$AUTH"       # 新增 semantic* / cacheSemanticHits/Rejected
# 探测某文本对当前缓存的 top1/top2/margin/极性/wouldHit
curl -s "$CTL/llm/gateway/cache/probe?text=%E7%A6%81%E7%94%A8%20%E8%87%AA%E5%8A%A8%E8%BD%AC%E5%8F%91" -H "$AUTH"
```

> 控制面 v1 端点（`/v1/capabilities`、`/status`、`/linux-probe`、`/linux-bench`、`/apk-check`、`/v1/token/rotate` 等）见 [`CONTROL-API.md`](CONTROL-API.md)。

---

## 3. 评测与基准

```bash
# 基准：dry-run（合成数值，仅样式示例）
node scripts/bench/bench.mjs --suite all --dry-run
# 真机（custom/lean/frugal/hybrid 四模式 + local 套件）
node scripts/bench/bench.mjs --suite all --endpoint http://127.0.0.1:18091 --token "$TOKEN"
# 一键 root curl 基线
bash scripts/bench/bench-quick.sh http://127.0.0.1:18091 "$TOKEN"

# 评测底座
node scripts/evals/run-eval.mjs --dataset all --dry-run
node scripts/evals/run-eval.mjs --dataset short-baseline --limit 2
node scripts/evals/run-eval.mjs --dataset all --endpoint http://127.0.0.1:18091 --token "$TOKEN"

# 安全评测（injections.jsonl：17 攻击 + 8 benign）
node scripts/security-eval/run-security-eval.mjs --mode static
node scripts/security-eval/run-security-eval.mjs --mode membrane --tier pro
# 报告落 scripts/security-eval/reports/
```

**预期**：bench dry-run 四模式 custom 2159 / lean −49% / frugal −44% / hybrid −78%（真机以 HIGHLIGHTS 实测为准）；本地 prefill 109–126、decode 24 tok/s；security-eval membrane 加固后拦截 17/17、误伤 0/8。

> 端到端 e2e：顶层仅 `scripts/e2e-runtime-update.sh`；统一 `scripts/e2e/e2e.mjs` **待落地**（见后续 E2E 文档）。

---

## 4. 算法库离线用法（入口脚本 + 接线状态）

| 旗舰 | 做什么 | 入口/脚本 | 状态 |
|---|---|---|---|
| ① vCache | 语义缓存 + 极性签名防反极性误命中 | `LlmGateway`，`/llm/gateway/cache/probe` | ✅已验收 |
| ② KV 量化+投机 | llama-server 参数加速 | `LlmEngine`，`/llm/config` | ✅（lookup 二进制不支持） |
| ③⑥ RAPTOR+Memory OS | 分层记忆树 + core/recall/archival + 双时态图 | `RaptorMemory.kt`；`node scripts/raptor-eval.mjs`（top-1 3/3、token −91%） | ⚠️离线库 |
| ⑬ 次模压缩 | CELF 贪心 + 背包 DP 摘句 | `SubmodularCompressor.kt`；`node scripts/submodular-eval.mjs`（覆盖率 60.3% vs 35.3%） | ⚠️离线库 |
| ⑭ 缓存索引 | MinHash/SimHash/S3-FIFO/TinyLFU/Conformal | `CacheIndex.kt`；`node scripts/cache-index-eval.mjs`（TinyLFU 70.5%） | ⚠️离线库 |
| ⑮ Local Verifier | logprob 校准/事实/矛盾/安全扫描 | `LocalVerifier.kt`；`node scripts/verifier-eval.mjs`（事实 100%） | ⚠️离线库 |
| ⑯ SPRT 级联 | Wald SPRT + 预算 PID + 在线背包 | `SprtCascade.kt`；`node scripts/sprt-eval.mjs`（成本 200→55） | ⚠️离线库 |
| ⑰ Query-aware 压缩 | query 相关打分 + 预算 DP | `QueryAwareCompressor.kt`；`node scripts/queryaware-eval.mjs`（选句命中 97.5%） | ⚠️离线库 |
| ⑩ Bandit+Sentinel | LinUCB 路由 + 规则哨兵门控 | `AdaptiveRouter.kt`；`node scripts/sentinel-bandit-eval.mjs`（LinUCB 0.679；Sentinel 10/10） | ✅（Sentinel 接 security-eval） |
| ⑦ Context Curator | Radix 前缀缓存 + 稳定前缀排序 | `@dshago/dshago-context-curator`（Radix 稳定前缀 84.7–91.6%） | ✅已验收 |
| ⑧ Tool RAG+DAG | BM25 检索 + Kahn 分层规划 | `@dshago/dshago-tool-rag`；`node scripts/tool-rag-eval.mjs`（top-3 5/5、token −70%） | ✅已验收 |
| ⑨ 技能库 | 技能存储/检索/去重/成败衰减 | `@dshago/dshago-skills`；`node scripts/skills-eval.mjs` | ✅已验收 |
| ⑪ Contract Net | 招标-评标 + 黑板任务分配 | `@dshago/dshago-team`；`node scripts/team-eval.mjs`（makespan −17.9%） | ✅已验收 |
| ⑫ OTel 可观测 | span 树 + 成本归因 + CUSUM 漂移 | `scripts/observability/genai-trace.mjs summarize <jsonl>`；`node scripts/observability/obs-eval.mjs`（6/6） | ✅已验收 |
| ④ CaMeL 膜 | 能力控制膜（fs/exec/net…） | `control/capability-engine.mjs` + `capability-policy.json` + `hook.mjs` | 🔄已提交加固中 |

> 离线库接线点：`LlmGateway.ContextEngine`（次模/query-aware 压缩回退前）、`routeImpl`（LinUCB 路由决策）、tool 执行前（Sentinel）。接入参考各文档「接线建议」节。

---

## 5. 插件与平台

- 插件目录（`plugin/`，均为 `@dshago/*` ESM）：`dshago-reasoning-modes`（四档推理：instant/thinking/pro/deep-research，`GET/POST /__dshago/mode`）、`dshago-linux`（内嵌 proot + Alpine）、`dshago-context-curator`、`dshago-tool-rag`、`dshago-skills`、`dshago-team`。
- 插件自动投放/自愈由根进程管理；bundle 经 `cordis.patch.yml`（`dsh.bundle.patch`）注册，详见后续 `PLUGIN-BUNDLES.md`。
- `plugin-sdk/`：顶层未见该目录，**若存在**见后续插件文档，否则标待落地。
- 平台控制面 v1：`GET /v1/capabilities` → `control_version`（当前 1）+ `features`（engine_upgrade/rootfast/membrane/apk_update…）+ `endpoints`；详见 [`CONTROL-API.md`](CONTROL-API.md)。`PLATFORM-V1.md` **待落地**（见后续平台文档）。

---

## 6. 故障排查

| 现象 | 排查/处理 |
|---|---|
| 8080 起不来 | 看 logcat `[init]`（解压/启动/就绪）；60s 超时进 InitActivity 兜底按钮；90s 健康检查失败会安全回滚；`kill -9 node` 后 5s 看门狗恢复 |
| pnpm / 插件安装失败 | 确认 `runtime/bin/pnpm --version`=9.15.9（`start.js` 已打 `pnpm shim=on`） |
| 本地模型 OOM/启动失败 | 可用内存 <1.5GB 时内存守卫拒绝启动；`idleUnloadMs` 默认 10 分钟空闲卸载；`/llm/status` 看 `ready` |
| 缓存 probe 无候选 | 先触发一次请求把条目写入缓存，再 probe；`wouldHit=false` 多为极性/边际不达标（查 `semanticMinSim/margin`） |
| 控制膜不拦截 | 膜仅 `tiers=["pro","deep-research"]` 生效（`failOpen=true`）；instant/thinking 不拦；`MEMBRANE_CAPABILITY=0/1` 看策略加载 |
| 找日志 | 主日志 `filesDir/dsh.log`（`/data/user/0/com.dshago/files/dsh.log`）；本地推理 `filesDir/llm/server.log`；审计 `membrane-audit.jsonl` |

---

## 7. 验收口径（区分实测 vs 离线库/进行中）

- **✅已验收（真机/已接）**：①vCache、②KV 量化（lookup 除外）、⑤评测底座、⑦Curator、⑧Tool RAG、⑨技能库、⑩Sentinel（LinUCB 离线）、⑪Contract Net、⑫OTel；基线：hybrid 云端 prompt 2552→254–390、40 并发 40/40、升级热切 8080 恢复约 11s。
- **⚠️离线库（已提交、未接网关）**：③⑥、⑬、⑭、⑮、⑯、⑰——评测数字可信，但**未接入网关**，不得当作在线能力引用。
- **🔄进行中/待落地**：④CaMeL 膜（已提交加固中，加固前 security-eval 11/17）；`PLATFORM-V1.md`、`PLUGIN-BUNDLES.md`、统一 e2e 脚本见后续文档。
- 通用边界：**不训练**（纯推理期算法）；**8GB 手机**为硬约束，指标以真机实测为准。
