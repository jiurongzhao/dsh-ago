# INTEGRATION-GATEWAY2 · LlmGateway 第二批接线

## 改动文件

| 文件 | 改动 |
|------|------|
| `app/src/main/java/com/dshago/LlmGateway.kt` | 新增 trace/cacheIndex/llmGuard/compressVerify/routePolicy/memory 六项状态、getter、configure、stats、saveConfig/loadConfig、cachePut、routeImpl、ruleSummary 接线 |
| `app/src/main/java/com/dshago/UpdateControlServer.kt` | `/llm/config` 补 configure 与回显；新增 `/llm/memory/add`、`/llm/memory/retrieve` |

## 新增功能

1. **OTel 追踪** `traceEnabled`：云端计费后追加写 `logs/genai-trace.jsonl`，字段含 `trace_id/model/latency_ms/tokens/cost_usd`，内部计数 `traceLines`（当前未在 `stats()` 回显，待后续）。
2. **缓存语义索引** `cacheIndexEnabled`：`cachePut` 命中后 `CacheIndex.add(key,text)` 建倒排索引。
3. **本地输入守卫** `llmGuardEnabled`：routeImpl 在本地可用时自遍历 `messages` 取最后一条 user 文本，`scanSafety` 拦截时返回 `guard` 错误并累计 `guardBlocked`。
4. **压缩保真校验** `compressVerifyEnabled`：`ruleSummary` 在 submod/qaware 产出摘要后用 `checkFacts` 校验 `ratio>=0.6`，失败回退 legacy 并累计 `compressVerifyFailed`。
5. **路由策略** `routePolicy`（off/sprt/bandit）：
   - `sprt`：本地结果跑 `Sprt(0.5,0.9)` 序贯检验，`ACCEPT_LOCAL` 用本地否则升级云端。
   - `bandit`：`LinUcb(["lean","frugal","hybrid"],5)` 选臂，本地/云端后回传奖励。
6. **记忆库** `memoryEnabled`：`MemoryOs` 存储事实与检索。

## API 契约

### POST /llm/config（新增字段）
body 可含：`traceEnabled`、`cacheIndexEnabled`、`llmGuardEnabled`、`compressVerifyEnabled`、`routePolicy`（off/sprt/bandit）、`memoryEnabled`。
响应回显：`traceEnabled/cacheIndexEnabled/llmGuardEnabled/compressVerifyEnabled/routePolicy/memoryEnabled`。

### POST /llm/memory/add
body：`{"subject":"…","predicate":"…","object":"…"}` 或 `{"text":"…"}`（text 记作 self/note）。
响应：`{"ok":true/false,"enabled":true/false}`（`ok=false` 表示 memory 未开启）。

### GET /llm/memory/retrieve?query=…&k=3
响应：`{"ok":true,"enabled":true/false,"text":"…"}`（未开启时 `text=""`）。

## 验证方式

1. `bash scripts/check-app-compile.sh` 编译通过。
2. 运行时：`POST /llm/config` 传 `{"memoryEnabled":true,"routePolicy":"sprt"}`，检查回显；再 `POST /llm/memory/add` 与 `GET /llm/memory/retrieve` 验证读写。
