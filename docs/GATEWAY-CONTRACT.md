# GATEWAY-CONTRACT（网关控制面接口契约）

零第三方依赖的契约校验脚本 `scripts/gateway-contract/contract.mjs`，内置 mock 服务与真机双模式，
输出 Markdown + JSON 报告到 `scripts/gateway-contract/reports/`；**只有无 FAIL 时退出码为 0**。

## 接口一览（`UpdateControlServer` 路由）

| 方法 | 路径 | 鉴权 | 返回形状 |
|------|------|------|----------|
| OPTIONS | 任意 | 免鉴权 | `{ok:true}`（无 CORS 头） |
| GET | `/healthz` | 免鉴权 | `{ok:true,uptimeMs}` |
| GET | `/readyz` | 免鉴权 | `{ok,llmReady,llmRunning}` 200/503 |
| GET | `/metrics` | 免鉴权 | Prometheus text/plain |
| GET | `/llm/status` | token | `{ok:true,ready,running,port,model}` |
| GET | `/llm/gateway/health` | token | `{ok:true,cloudReachable,selfCheckFailures,lastSelfCheckMs,loadDoneAt,lastLoadError,mode,tiles,localModel,planSize}` |
| GET | `/llm/gateway/stats` | token | `{ok:true,…}`（见下 7 项） |
| GET | `/llm/gateway/v1/models` | token | `{object:"list",data:[]}` |
| GET | `/llm/state/list` | token | `{ok:true,states:[]}` |
| POST | `/llm/state/save\|restore` | token | `name=` 必填，缺→400 `missing name` |
| POST | `/llm/cache/clear` | token | `{ok:true}` |
| GET | `/llm/gateway/cache/probe?text=` | token | `{ok:true,top1,top2,margin,polarity,wouldHit,candidateKey}` |
| POST | `/llm/gateway/drain\|resume` | token | 返回 `stats()`（`draining` 翻转） |
| POST | `/llm/gateway/feedback` | token | 反馈收集 |
| POST | `/llm/gateway/v1/chat/completions` | token | OpenAI 兼容流式 |
| GET | `/llm/metrics` | token | JSON（引擎指标） |
| POST | `/llm/start\|stop` | token | `model=` 查询；**会启动本地模型，契约脚本不调用** |
| POST | `/llm/config` | token | 见下 |

## 鉴权约定

- 请求头 `X-DSHAGO-TOKEN: <token>`（服务端按小写 `x-dshago-token` 读取，常量时间比较）。
- 仅 `/healthz` `/readyz` `/metrics` 与 OPTIONS 免鉴权；其余（含全部 `/llm/*`）无 token 一律 **401**。
- 401 响应体固定 `{"ok":false,"error":"unauthorized"}`，**不泄露内部细节**。

## 错误语义

- 统一 `{"ok":false,"error":<msg>}`；非 POST→**405** `method not allowed`；坏 JSON→**400** `bad json`。
- `/llm/config` 的 `lookupExpr:"bad"`：`LlmEngine.configure` 校验失败返回 **HTTP 200 + `ok:false`**
  （`非法 lookupExpr（形如 -4,2）`）；契约脚本对 `ok:false` 或 4xx 均判 PASS。
- `cache/probe` 无 `text`：200 `ok:true` + `wouldHit:false`（不崩溃）；中文经 `decodeURIComponent` 正确解码。

## /llm/config 回环与 SKIP 约定

- POST 响应**不回显** `semanticMinSim/semanticMargin/mode`，须再读 `GET /llm/gateway/stats` 核对。
- `semanticMinSim∈[0.5,1.0]`、`semanticMargin∈[0.0,0.5]` 会被钳制；0.92/0.04 原样保留。
- `stats()` 必含 7 项：`semanticVerify, semanticMinSim, semanticMargin, cacheSemanticHits,
  cacheSemanticRejected, localResidency, budgetUsd`。
- **`compressAlgo` 不是真实字段**（实际为 `localCompress` + `compressThresholdChars`），
  `{"compressAlgo":"legacy"}` 被静默忽略、stats 永不回显 → 该项判 **SKIP**（非 FAIL）。
- 无 `GET /llm/config`；脚本在 `finally` 中以默认值
  `{"mode":"auto","semanticVerify":true,"semanticMinSim":0.92,"semanticMargin":0.04}` 恢复原始语义参数。

## 命令

```bash
# 离线自检（内置 mock HTTP 服务 + 自校验断言）
node scripts/gateway-contract/contract.mjs --mock

# 真机校验（token 不落盘、不打印；先 tsu 读取 bridge.json）
TOKEN=$(tsu -c "cat /data/user/0/com.dshago/files/runtime/dshago-bridge.json" | \
  node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>process.stdout.write(JSON.parse(s).token))')
node scripts/gateway-contract/contract.mjs --live --base http://127.0.0.1:18091 --token "$TOKEN"
```

## 真机结果（`http://127.0.0.1:18091`）

- mock / live 结果一致：**PASS=15，SKIP=1，FAIL=0**，退出码 0。
- 唯一 SKIP：`/llm/config compressAlgo`（字段不存在，正确键为 `localCompress/compressThresholdChars`）。
- 其余全 PASS：鉴权（401 无泄露 / token 200）、stats 7 字段、语义参数 0.92/0.04 回环、lookupExpr 非法→ok:false、
  cache/probe 中文与空文本、health/status/models/state-list 形状、drain/resume 回环均恢复原值。
