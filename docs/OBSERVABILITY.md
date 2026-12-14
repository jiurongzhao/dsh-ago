# 可观测性模块（Wave2 ⑫）

离线、零依赖的 Node ESM 工具箱，把网关的 GenAI 调用转成 OTel GenAI 风格的 span 树 + JSONL 落盘，并做成本归因与漂移检测。借鉴 OpenTelemetry GenAI semantic conventions、RAGAS 评估聚合、CUSUM/EWMA 异常检测、Circuit Breaker 前置信号。

## 1. 文件与用法

- `scripts/observability/genai-trace.mjs` — 核心库（`Span`/`Tracer`/`CostAttributor`/`AnomalyDetector`/`summarize`）
- `scripts/observability/obs-eval.mjs` — 端到端验证（100 条模拟调用 + 一段尖峰）

```bash
node scripts/observability/genai-trace.mjs summarize logs/genai-trace.jsonl
node scripts/observability/obs-eval.mjs     # 生成数据 → 落盘 → 报告 → 断言
```

作为库导入：

```js
import { Tracer, CostAttributor, AnomalyDetector, summarize } from './scripts/observability/genai-trace.mjs';
```

## 2. 数据结构

### Span 树（OTel GenAI 风格）

```json
{ "traceId": "32hex", "spanId": "16hex", "parentSpanId": "16hex|null",
  "name": "chat.completions", "start": 1797263288291, "end": 1797263289162,
  "durationMs": 871,
  "attrs": { "gen_ai.provider.name": "deepseek",
    "gen_ai.request.model": "deepseek-chat",
    "gen_ai.usage.input_tokens": 454,
    "gen_ai.usage.output_tokens": 156,
    "gen_ai.usage.input_tokens_cache_hit": 0,
    "route": "cloud", "mode": "chat", "session": "sess-a",
    "cacheHit": false, "compressed": false, "error": false } }
```

- 一次请求 = 一个根 span；内部步骤（路由决策、本地/云端调用）用 `span.child()` 挂子 span，共享 `traceId`。
- `Tracer.flush()` 把整棵树按 `start` 升序写入 JSONL（每 span 一行）。
- `summarize` 只统计根 span（`parentSpanId == null`），子 span 不重复计入调用数/成本。

### EWMA + CUSUM（AnomalyDetector）

- **EWMA**：`μ ← α·x + (1-α)·μ`，α=0.2，跟踪当前水平。
- **基线 σ**：前 `warmup=10` 个样本估计均值/标准差，之后固定 —— 避免尖峰自身把 σ 顶高导致 CUSUM 失灵（经典 CUSUM 控制图做法）。
- **双侧 CUSUM**：`z=(x-μ)/σ`；`S⁺=max(0, S⁺+z-k)`、`S⁻=max(0, S⁻-z-k)`，k=0.5；`S⁺>h` 或 `S⁻>h`（h=5）即告警并清零该侧。
- 指标：`tokens`（输入+输出）、`latency`（span 时长）、`errors`（0/1 错误率）。告警事件含 `metric/direction/value/ewma/seq/threshold`。

### 成本模型（CostAttributor）

- 价目单位 USD/1M tokens（`DEFAULT_PRICES` 可配）：deepseek-chat 0.27/1.10、deepseek-reasoner 0.55/2.19、本地 `model.gguf` 与 `local` 计 0。
- 缓存命中按输入价的 10% 计费（`cacheHitRate` 可配）；命中 token 数取 `gen_ai.usage.input_tokens_cache_hit`，缺省时若 `cacheHit=true` 视为全部输入命中。
- 按 `route`/`mode`/`session` 汇总调用数、tokens、成本。

## 3. 指标定义

| 指标 | 来源 | 说明 |
|---|---|---|
| `gen_ai.usage.input_tokens` | `prompt_tokens` | 输入（含缓存未命中）token |
| `gen_ai.usage.output_tokens` | `completion_tokens` | 输出 token |
| `gen_ai.usage.input_tokens_cache_hit` | `prompt_cache_hit_tokens` | 缓存命中 token |
| `route` | 路由结果 | `local` / `cloud` / `fallback` |
| `durationMs` | `wallMs` | 端到端墙钟延迟 |
| `error` | 响应异常标记 | 驱动错误率 CUSUM |

## 4. 接入真机网关（Kotlin，需 root 埋点）

网关是 Kotlin/Android 实现，非 Node。当前离线模块不直接改 Kotlin；接入方式为：在网关侧把每次调用追加成一行 JSONL，本模块的 `summarize` 直接消费。

1. **埋点位置**：`app/src/main/java/com/dshago/UpdateControlServer.kt` 的 `/llm/gateway/v1/chat/completions` 响应处理处（约 791 行）。响应完成时，把一行 JSON 追加写入文件（如 `logs/genai-trace.jsonl`）。
2. **字段映射**：`app/src/main/java/com/dshago/LlmGateway.kt` 的 `accountCloud(usage, wallMs, session)`（约 765 行）已读取 `prompt_tokens`/`completion_tokens`/`prompt_cache_hit_tokens`（766–769 行），直接映射到上述 `gen_ai.usage.*` 字段；`route` 取 local/cloud/fallback，`wallMs` 即 `durationMs`。
3. **span 树可选**：可用固定 `traceId/spanId`（请求内）生成父子行；若只要扁平汇总，写根 span 单行即可。
4. **日志转 JSONL**：若现网已有日志，用一个 Kotlin 侧或在宿主机做一次行级转换即可；字段名按上表对齐。
5. **消费**：`node scripts/observability/genai-trace.mjs summarize <file>` 产出报告；`AnomalyDetector` 告警可回灌网关作为 Circuit Breaker / 降级（`/llm/gateway/drain|resume`）的触发信号。

## 5. 局限

- 仅覆盖 JSONL 落盘后的离线分析；实时指标需接网关现有 `/metrics`（`dshago_gateway_local_total` 等）或 OTel SDK。
- CUSUM 基线 σ 在 warmup 后固定，长期慢漂移可能误报/漏报；需按流量重校准或引入缓慢 σ 更新。
- 成本依赖静态价目，未覆盖折扣/阶梯价/不同区域定价。
- 异常判定基于统计阈值，业务语义（如 4xx 与 5xx 区分）需额外标注。
