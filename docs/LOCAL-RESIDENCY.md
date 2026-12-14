# 本地模型动态驻留

本地模型（llama-server / GGUF）不必常驻内存。网关在请求确实需要本地能力时，按
`localResidency` 策略决定是否自动拉起；闲置后仍由 `idleUnloadMs` 自动卸载。

## 1. 三档语义

| 值 | 行为 | 本次请求 | 适用场景 |
|---|---|---|---|
| `off` | 永不自动启动；只能手动 `POST /llm/start` | 走现有回退（规则压缩/云端） | 严格省内存、完全手工控制 |
| `ondemand`（默认） | 需要本地且未运行时，排队后台启动，不阻塞本次请求 | 继续走现有回退；下次请求通常已就绪 | 日常使用，兼顾延迟与内存 |
| `always` | 需要本地且未运行时，排队后台启动并等待就绪，最多 15s | 就绪则用本地；超时仍走回退 | 对本地压缩质量敏感、可接受首包延迟 |

“需要本地”的判定（满足任一）：

- 省钱模式（`savingMode`）或预算耗尽（`exhausted`）；
- `mode` 为 `local` / `hybrid`；
- 能力瓦片包含 `local`；
- 请求体显式 `"force":"local"`。

普通云端请求不会触发自动拉起。`maybeAutoStartLocal` 在 `applyTiles(...)` 算完
`effective` 瓦片后、中间压缩之前调用，因此 `always` 等到的本地模型可立即用于本次
`middle` 压缩。

## 2. 默认值与持久化

- 默认 `ondemand`；未显式配置时不会因升级而变成常驻。
- 配置写入 SharedPreferences 的 `cfg.localResidency`，App 重启后恢复；只接受
  `off` / `ondemand` / `always`（大小写不敏感，非法值不落盘）。
- 读取与配置接口返回 `/llm/metrics` 中的 `localResidency`，以及累计自动启动次数
  `localAutoStarts`。

## 3. 与 idleUnloadMs 的关系

动态驻留只负责“何时拉起”，不改变闲置卸载：

- `idleUnloadMs` 默认 **10 分钟**（`600000` ms），沿用 `LlmEngine` 原有逻辑；
- 看门狗每 60s 检查一次，空闲超时后停止推理进程、释放内存；
- `ondemand` / `always` 下，下次命中“需要本地”的请求会再次自动拉起；
- `off` 下卸载后不会自动拉起；
- 需要禁用自动卸载时可设 `idleUnloadMs: 0`（仍建议保留 10 分钟默认值）。

## 4. 配置示例

控制端口与 token 从 `files/runtime/dshago-bridge.json` 读取（字段 `port`、`token`）：

```bash
CTL=http://127.0.0.1:<控制端口>
TOKEN=<bridge.json 中的 token>
AUTH="X-DSHAGO-TOKEN: $TOKEN"

# 按需后台拉起（默认档）
curl -s -X POST "$CTL/llm/config" \
  -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"localResidency":"ondemand"}'

# 等待本地就绪（最多 15s），适合马上要做本地压缩
curl -s -X POST "$CTL/llm/config" \
  -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"localResidency":"always"}'

# 关闭自动拉起（仍可用 POST /llm/start 手动启动）
curl -s -X POST "$CTL/llm/config" \
  -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"localResidency":"off"}'

# 同时调整闲置卸载（示例：30 分钟）
curl -s -X POST "$CTL/llm/config" \
  -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"localResidency":"ondemand","idleUnloadMs":1800000}'
```

成功响应会带上生效值，例如：

```json
{"ok":true,"idleUnloadMs":600000,"rssWarnMb":...,"fallbackModel":"...","localResidency":"ondemand"}
```

非法值返回 HTTP 400，且不改动任何配置：

```json
{"ok":false,"error":"invalid localResidency"}
```

## 5. 验收命令

```bash
CTL=http://127.0.0.1:<控制端口>
TOKEN=<bridge.json 中的 token>
AUTH="X-DSHAGO-TOKEN: $TOKEN"

# 1) 写入合法值：200，响应 localResidency 与写入值一致
curl -s -X POST "$CTL/llm/config" \
  -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"localResidency":"always"}' | grep -o '"localResidency":"[^"]*"'

# 2) 非法值：应为 400 + invalid localResidency，且配置保持上一步的 always
curl -s -o /tmp/lr.json -w '%{http_code}\n' -X POST "$CTL/llm/config" \
  -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"localResidency":"sometimes"}'
cat /tmp/lr.json
curl -s "$CTL/llm/metrics" -H "$AUTH" | grep -o '"localResidency":"[^"]*"'

# 3) ondemand 自动拉起：先 /llm/stop，再发一个需要本地的请求，观察
#    localAutoStarts 增长、随后 running=true
curl -s -X POST "$CTL/llm/config" \
  -H "$AUTH" -H 'Content-Type: application/json' -d '{"localResidency":"ondemand"}'
curl -s -X POST "$CTL/llm/stop" -H "$AUTH"
curl -s -X POST "$CTL/llm/gateway/v1/chat/completions" \
  -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"force":"local","messages":[{"role":"user","content":"hi"}],"max_tokens":8}'
sleep 2
curl -s "$CTL/llm/metrics" -H "$AUTH" | grep -o '"localAutoStarts":[0-9]*'
curl -s "$CTL/llm/status" -H "$AUTH"

# 4) off 不自动拉起：stop 后发同样请求，localAutoStarts 不应再增长
curl -s -X POST "$CTL/llm/config" \
  -H "$AUTH" -H 'Content-Type: application/json' -d '{"localResidency":"off"}'
curl -s -X POST "$CTL/llm/stop" -H "$AUTH"
curl -s -X POST "$CTL/llm/gateway/v1/chat/completions" \
  -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"force":"local","messages":[{"role":"user","content":"hi"}],"max_tokens":8}'
sleep 2
curl -s "$CTL/llm/status" -H "$AUTH"   # running 应为 false

# 5) 编译校验
bash scripts/check-app-compile.sh
```

> `always` 的首包延迟上限是 15s（`LOCAL_START_WAIT_MS`）；超时后本次请求回退，
> 后台启动仍会继续，后续请求可直接使用本地模型。
