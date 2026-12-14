# AGENT-AUTO-MODE — 推理档位自动判定与观测

> 目标：agent 侧按任务复杂度自动建议 `instant / thinking / pro / deep-research`，同时保留
> 手动覆盖，并把「最近一次判定」暴露给健康检查。只改 `server/start.js`，不碰 `app/`、Kotlin、
> 云端 API 配置和 `vendor/`。

## 1. 设计边界

- **判定是纯函数**：`decideAutoTier(input)` 只读 4 个便宜信号，不调用模型、不读 prompt 内容。
- **预览与落盘分离**：`GET /__dshago/mode/auto` 只返回建议，不写 `profile.json` 的 `tier`；
  `POST /__dshago/mode` 仍是唯一的档位写入口（保留给用户/宿主显式覆盖）。
- **开关独立**：`POST /__dshago/mode/auto` 只改 `autoEnabled`，不会顺手改 `tier`；
  手动改档位也不会关闭自动开关。
- **进程级收紧在 spawn 时生效**：`tier` 写入 `profile.json` 后，控制膜规则集会热重载，
  但 PM / cgroup / preload 等进程级收紧要等 dsh 子进程下次启动。自动建议若需要真正切换，
  由调用方把 `suggestedTier` 写回 `POST /__dshago/mode`。

推荐调用链（agent 宿主每轮任务开始前）：

```text
任务信号 ──GET /__dshago/mode/auto?…──> suggestedTier + reason
        ──若 enabled 且与当前档位不同──> POST /__dshago/mode {"tier": suggestedTier}
        ──GET /__dshago/health────────> 核对 mode / lastDecision / reason
```

## 2. 判定信号与阈值

| 信号 | 查询参数 | 说明 |
|---|---|---|
| 消息长度 | `messageLength`（别名 `chars`、`length`） | 当前任务用户消息的字符数，非负整数 |
| 是否含代码块 | `hasCodeBlock`（别名 `code`） | `1/true/yes/on` 或 `0/false/no/off` |
| 工具步数 | `toolSteps`（别名 `steps`） | 本轮已发生/预计发生的工具调用次数 |
| 连续失败次数 | `consecutiveFailures`（别名 `failures`） | 同一任务连续失败次数，成功即清零 |

阈值（`server/start.js` 的 `AUTO_THRESHOLDS`）：

| 档位 | 消息长度 | 代码块 | 工具步数 | 连续失败 |
|---|---|---|---|---|
| `instant` | `< 600` | 无 | `< 2` | `0` |
| `thinking` | `≥ 600` | 有代码块 | `≥ 2` | `≥ 1` |
| `pro` | `≥ 4000` | 有代码块且（长度 `≥ 2000` 或工具 `≥ 4`） | `≥ 6` | `≥ 2` |
| `deep-research` | `≥ 12000` | — | `≥ 12` | `≥ 3` |

判定方式是「每个命中项给出档位 rank，取最高 rank」：

- 零命中 → `instant`；
- `reason` 只拼接最高 rank 的命中项，避免低档命中项干扰解释；
- 多个同档命中项用 `；` 连接，并追加 `→ <tier>`。

示例（都是纯函数结果，不需要真实请求内容）：

| 信号 | 结果 | reason（摘要） |
|---|---|---|
| `messageLength=80` | `instant` | 短问答：消息 80 字符 < 600，无代码块、工具 0 步、无连续失败 |
| `messageLength=900` 或 `hasCodeBlock=1` | `thinking` | 消息 900 字符 ≥ 600 / 含代码块 |
| `messageLength=5000` 或 `toolSteps=8` | `pro` | 消息 5000 字符 ≥ 4000 / 工具 8 步 ≥ 6 |
| `toolSteps=15` 或 `failures=3` | `deep-research` | 工具 15 步 ≥ 12 / 连续失败 3 次 ≥ 3 |

## 3. 接口

所有路径与现有控制面一致，仅监听 `127.0.0.1`；`/__dshago/health` 与
`/__dshago/metrics` 一样是只读检查，不要求 `X-Dshago-Ctrl` 票据，其余控制面路由仍走现有
票据门禁（`server/control-auth.js`）。

### 3.1 `GET /__dshago/mode/auto`（预览）

不带信号时按空信号预览，返回 `suggestedTier=instant`，但**不覆盖** `lastDecision`。
带任一信号参数时会记录本次判定（进程内）并写一条 `[mode-auto]` 日志。

```bash
curl -s 'http://127.0.0.1:8080/__dshago/mode/auto?messageLength=80'
# {"ok":true,"enabled":false,"suggestedTier":"instant","reason":"...","signals":{...},"recorded":true,"at":"..."}

curl -s 'http://127.0.0.1:8080/__dshago/mode/auto?messageLength=900&hasCodeBlock=0&toolSteps=1'
# suggestedTier=thinking

curl -s 'http://127.0.0.1:8080/__dshago/mode/auto?messageLength=5000&toolSteps=3'
# suggestedTier=pro

curl -s 'http://127.0.0.1:8080/__dshago/mode/auto?toolSteps=15'
# suggestedTier=deep-research
```

非法参数（负数、小数、非布尔值）返回 `400`：

```json
{"ok":false,"error":"messageLength 必须是非负整数"}
```

响应字段：

| 字段 | 类型 | 含义 |
|---|---|---|
| `ok` | boolean | 请求是否成功 |
| `enabled` | boolean | 当前自动开关（来自 `profile.json`） |
| `suggestedTier` | string | 本次建议档位 |
| `reason` | string | 判定原因 |
| `signals` | object | 归一化后的 4 个信号 |
| `recorded` | boolean | 是否带信号并记录了 `lastDecision` |
| `at` | string/null | 记录时间（ISO） |

### 3.2 `POST /__dshago/mode/auto`（开关）

```bash
curl -s -X POST 'http://127.0.0.1:8080/__dshago/mode/auto' \
  -H 'content-type: application/json' -d '{"enabled":true}'
# {"ok":true,"enabled":true,"autoEnabled":true,"mode":"thinking","updatedAt":null,"autoUpdatedAt":"..."}

curl -s -X POST 'http://127.0.0.1:8080/__dshago/mode/auto' \
  -H 'content-type: application/json' -d '{"enabled":false}'
```

- `enabled` 必须是 JSON 布尔值，否则 `400`；
- 写入是**原子写**：临时文件 + `rename`，读者不会看到半截 JSON；
- 保留 `tier`、`updatedAt` 不变，只更新 `autoEnabled` / `autoUpdatedAt`；
- 落盘位置：`<DSH_ROOT>/control/profile.json`，`DSHAGO_PROFILE_FILE` 可覆盖。

`control/profile.json` 结构（新增字段向后兼容，旧文件只有 `tier` 也能读）：

```json
{
  "schema": 1,
  "tier": "thinking",
  "recommendedEffort": "high",
  "updatedAt": "2026-12-14T00:00:00.000Z",
  "autoEnabled": true,
  "autoUpdatedAt": "2026-12-14T00:00:00.000Z"
}
```

### 3.3 `GET /__dshago/health`（观测）

```bash
curl -s 'http://127.0.0.1:8080/__dshago/health'
```

```json
{
  "ok": true,
  "mode": "thinking",
  "autoEnabled": true,
  "lastDecision": "pro",
  "reason": "消息 5000 字符 ≥ 4000 → pro",
  "updatedAt": "2026-12-14T00:00:00.000Z",
  "autoUpdatedAt": "2026-12-14T00:00:00.000Z",
  "lastDecisionAt": "2026-12-14T00:01:00.000Z"
}
```

| 字段 | 含义 |
|---|---|
| `mode` | 当前持久化档位（`profile.json:tier`，下次 dsh spawn / 膜热重载使用） |
| `autoEnabled` | 自动开关 |
| `lastDecision` | 最近一次带信号预览建议的档位；未判定过为 `null` |
| `reason` | 自动关闭时说明当前手动档位；自动开启但未判定时说明等待信号；否则为最近判定原因 |

> `lastDecision` 是进程内观测值，`start.js` 重启后重置为 `null`；需要跨重启审计时看
> `[mode-auto]` 日志或 `control/audit.jsonl` 之外的其它采集，不额外写 profile，避免每次
> 预览都触发磁盘写。

## 4. 与手动档位的关系

- `GET /__dshago/mode`、`POST /__dshago/mode` 行为不变；响应/落盘新增 `autoEnabled`、
  `autoUpdatedAt` 两个字段，旧客户端可忽略。
- 手动 `POST /__dshago/mode {"tier":"pro"}` **只写 tier**，不清 `autoEnabled`；这是刻意的：
  用户手动覆盖和自动开关是两个正交维度。想彻底停用自动判定时显式
  `POST /__dshago/mode/auto {"enabled":false}`。
- 档位仍是进程级收紧：`instant/thinking/pro/deep-research` 对应 `TIER_PLANS`，
  PM / cgroup / preload 等在 dsh 子进程 spawn 时读取一次。自动建议切换 tier 后，
  膜的规则集约 60ms 热重载，进程级收紧下次启动生效。

## 5. 日志与验收

判定日志（`console.log`，JSON 日志模式下也是普通行）：

```text
[mode-auto] preview → pro（消息 5000 字符 ≥ 4000 → pro）；信号 {"messageLength":5000,"hasCodeBlock":false,"toolSteps":3,"consecutiveFailures":0}
[mode-auto] 自动档位 → 开启（/data/local/tmp/dsh-ago/control/profile.json）；当前档位 thinking（改档位仍走 POST /__dshago/mode）
```

本地验收：

```bash
node --check server/start.js

# 真起反代（用仓库 fake vendor，profile 指到临时文件避免污染）
DSH_VENDOR=server/test/fake-vendor \
DSHAGO_PROFILE_FILE=/tmp/dshago-profile.json \
node server/start.js --port 17083 --proxy-port 18093

curl -s 'http://127.0.0.1:18093/__dshago/mode/auto?messageLength=80'
curl -s 'http://127.0.0.1:18093/__dshago/mode/auto?messageLength=900'
curl -s 'http://127.0.0.1:18093/__dshago/mode/auto?messageLength=5000'
curl -s 'http://127.0.0.1:18093/__dshago/mode/auto?toolSteps=15'
curl -s -X POST 'http://127.0.0.1:18093/__dshago/mode/auto' \
  -H 'content-type: application/json' -d '{"enabled":true}'
curl -s 'http://127.0.0.1:18093/__dshago/health'
```

检查点：

1. 四个 GET 的 `suggestedTier` 依次为 `instant / thinking / pro / deep-research`；
2. POST 后 `profile.json` 出现 `"autoEnabled": true`，`tier` 未被改动；
3. `/__dshago/health` 的 `autoEnabled`、`lastDecision`、`reason` 与最近一次预览一致；
4. 手动 `POST /__dshago/mode {"tier":"instant"}` 后 `autoEnabled` 仍为 `true`；
5. 日志出现 `[mode-auto]`，膜日志中的 `profile` 与 `profile.json:tier` 一致（热重载后）。

## 6. 遗留问题 / 不在本次范围

- 服务端没有自动抓取消息/工具信号的通道：信号由调用方（agent 宿主或插件）通过查询参数
  提供；若后续要在反代层从真实请求体提取，需要处理流式 body、WebSocket 与 token 逻辑，
  本次不做。
- `lastDecision` 只在进程内，重启丢失；如需持久观测，建议由采集侧消费 `[mode-auto]` 日志，
  而不是让预览请求写盘。
- 自动建议不会自己写 `tier`：避免「预览」变成隐式副作用，也避免覆盖用户手动选择。
  需要全自动闭环时，由宿主在 `enabled=true` 时把 `suggestedTier` POST 到 `/__dshago/mode`。
