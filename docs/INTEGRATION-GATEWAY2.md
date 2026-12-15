# INTEGRATION-GATEWAY2 · LlmGateway 第二批接线

> 状态：代码已落地并编译通过（217 class）；真机契约测试见 `scripts/gateway2-tests.mjs`（`--mock` 已通过，`--live` 待真机验证）。

## 改动文件

| 文件 | 改动 |
|------|------|
| `app/src/main/java/com/dshago/LlmGateway.kt` | 六项状态、getter/configure、stats 回显、saveConfig/loadConfig、cacheGet/cachePut/trimCacheLocked、memoryRetrieve、routeImpl/ruleSummary 接线 |
| `app/src/main/java/com/dshago/UpdateControlServer.kt` | `/llm/config` 补 configure 与回显；新增 `/llm/memory/add`、`/llm/memory/retrieve` |
| `scripts/gateway2-tests.mjs` | 新增：零依赖契约测试（`--mock` 离线自测 / `--live` 真机） |

## 默认开关（依据 gw2-ab 离线 A/B，见 `docs/GATEWAY2-AB.md`）

| 开关 | 默认 | 依据 |
|------|------|------|
| `llmGuardEnabled` | **true（开）** | legacy→suggested 成本 100%→24.1%、正确率 92.3% |
| `compressVerifyEnabled` | **true（开）** | 同上 |
| `cacheIndexEnabled` | **true（开）** | 同上 |
| `routePolicy` | **"sprt"** | sprt 为最优；bandit 以质量换 ~2pp 成本，不建议默认 |
| `traceEnabled` | false（关） | 无收益 |
| `memoryEnabled` | false（关） | 无收益 |

字段默认值与 `loadConfig` 缺省值均已同步上述默认；`/llm/config` 仍可单项置 off/off 回滚。

## 新增 stats 字段（`GET /llm/gateway/stats`）

```
traceEnabled, tracePath, traceLines
cacheIndexEnabled, cacheIndexHits, cacheIndexMisses, cacheIndexEvictions
llmGuardEnabled, guardBlocked
compressVerifyEnabled, compressVerifyFailed
routePolicy, routePolicyDecisions
memoryEnabled, memoryItems
（另有 cacheSize、lshBands 追加于结尾）
```

## CacheIndex 接法（已完成）

- `cacheGet`：`cacheIndexEnabled` 时 `cacheIndex.query(text, 8)` 并入候选 `ciCands`；最终命中 key 属于 `ciCands` → `cacheIndexHits++`；语义拒绝或候选为空 → `cacheIndexMisses++`。
- `cachePut`：`cacheIndex.add(key, text)` + `cacheIndex.put(key)`（`runCatching` 包裹）。
- `trimCacheLocked`：`cacheIndexEnabled` 时优先 `cacheIndex.evict()`（S3-FIFO）淘汰，命中真实 key 才 `cacheIndexEvictions++` + remove；`attempts < cache.size+4` 有界，失败回退 TinyLFU `cmEstimate` 最小频次。
- 说明：S3-FIFO 容量（256）独立于 `cacheMax`，长期可能积累 stale 项；回退路径有界，正确性不受影响，仅额外 evict 调用。

## 记忆路径接法（**部分完成**）

`memoryRetrieve(query, k)`：
1. `memoryOs.pageIn(query, kk)` 作为基础结果；
2. `memoryOs.activeFacts()` 按 `RaptorMemory.similarity("${subject} ${predicate} ${obj}", query)` 降序取 top-k；
3. 两者合并去重（`LinkedHashSet`）后 `take(kk)` 返回；整体 `runCatching{}.getOrDefault("")`。

**未接**：`buildTree`/`retrieve` 树检索（archival 保持为空，避免重算），故检索仅覆盖 core/recall + activeFacts。

## API 契约

### POST /llm/config
body 可含：`traceEnabled`、`cacheIndexEnabled`、`llmGuardEnabled`、`compressVerifyEnabled`、`routePolicy`（off/sprt/bandit）、`memoryEnabled`。
响应回显：上述六键（含 `localResidency`、`compressAlgo`、`compressAlgoAutoFallback`）。

### POST /llm/memory/add
body：`{"subject":"…","predicate":"…","object":"…"}` 或 `{"text":"…"}`（text 记作 self/note）。
响应：`{"ok":true/false,"enabled":true/false}`（`ok=false` 表示 memory 未开启）。

### GET /llm/memory/retrieve?query=…&k=3
响应：`{"ok":true,"enabled":true/false,"text":"…"}`。
**未做**：响应无 `count`/`items`（保持 `ok/enabled/text` 兼容）。

## 潜在风险（如实记录）

- `llmGuardEnabled` 默认开 → 本地输入守卫可能假阳性拦截合法请求；如误伤，`/llm/config` 单项 `{"llmGuardEnabled":false}` 回滚。
- `cacheIndexEnabled` 默认开 → `trimCacheLocked` 改走 S3-FIFO 优先淘汰，长期 stale 项带来的额外 evict 调用见上。
- `routePolicy` 默认 "sprt" → 无 `bandit` 的在线探索，冷启动前按序贯检验决策，可能延迟云端升级；稳定后收益最优。

## 验证方式

1. `bash scripts/check-app-compile.sh` —— 编译通过（217 class）。
2. `node scripts/gateway2-tests.mjs --mock` —— 断言逻辑与契约形状离线自测。
3. `node scripts/gateway2-tests.mjs --live --base http://127.0.0.1:<port> --bridge <bridge.json>` —— 真机验证 stats 新字段、config 回显、cache/probe、memory add→retrieve；结束自动恢复 memoryEnabled。
   - 旧 APK 缺字段记 SKIP（区别于 FAIL）；token 不打印。
