# task-49 — 字段级 Hook 面（刀 D）报告

## 1. 交付物

| 文件 | 说明 |
| --- | --- |
| `control/hook.mjs` | 刀 D 引擎（字段路径、匹配、叶值动作、调用树、加载/热重载、`invokeSandboxed` 接线）。 |
| `control/hooks/thinking.json` | thinking 域配置（LLM 请求字段）。 |
| `control/hooks/system.json` | system 域配置（system prompt section）。 |
| `control/hooks/memory.json` | memory 域配置（session 事件字段）。 |
| `control/hooks/tools.json` | tools 域配置（工具参数/结果字段）。 |
| `control/hooks/retrieval.json` | retrieval 域配置（web/fetch/search/MCP 的 url/host）。 |
| `control/hooks-audit.jsonl` | 运行时审计调用树（`MEMBRANE_HOOKS_AUDIT` 可改路径）。 |
| `control/hooks-report.md` | 本报告。 |

未改动 `server/start.js`、`scripts/pack-runtime.sh`、`vendor/`、`app/`；未提交。

## 2. 接线（export → 域）

```
DeepSeekAdapter.stream → thinking（仅 pre，克隆改写 request）
SystemPrompt.assemble  → system（仅 post，改 sections + 包 systemUpdates）
Session.append         → memory（pre，克隆改写事件数据 arg[1]）
SessionStore.prepare   → memory（pre，克隆改写事件数据 arg[0]）
executeToolBatch       → tools + retrieval（pre 逐 call，tools 另有 post 截结果）
```

所有「真正执行原函数」的分支统一走 `invokeSandboxed`：刀 D 字段级 hook（pre）→ 刀 C arg-policy → 沙箱改写 → 执行 → 刀 C deny 结果合并 → 刀 D post。因此字段级 hook 与既有 arg-policy / 沙箱在同一分派点上协同，互不遮蔽（危险命令在原始 `command` 上判定）。

## 3. 配置 Schema

```json
{
  "schema": 1,
  "domain": "thinking|system|memory|tools|retrieval",
  "enabled": true,
  "defaultAction": "allow",
  "options": { "depth": 8, "truncateMax": 400, "redactText": "[REDACTED]" },
  "rules": [
    {
      "id": "ex-set-model",
      "enabled": false,
      "target": "request|section|event|call|result",
      "match": { "field": "model", "op": "eq", "value": "deepseek-chat", "subfield": "..." },
      "action": "set|rewrite|redact|truncate|replace|order|deny|disable|enable|allow",
      "field": "model", "value": "deepseek-reasoner", "pattern": "..."
    }
  ]
}
```

- `enabled`（规则级）缺省必须显式为 `true` 才生效；随包例规全部 `"enabled": false`，默认 open、零改动。
- `options.depth` = 审计调用树深度预算（默认 8）；`truncateMax`/`redactText` 为 truncate/redact 默认参数。
- 热重载：`control/hooks/*.json` 变更 60ms 去抖后 `loadFineHooks()` 重读；`membrane.reloadFine()` 手动重载。

## 4. 字段路径语法（field path）

- 点分对象：`model`、`temperature`、`arguments.path`。
- `[*]` 展开数组：`messages[*].content[*].text`、`sections[*].name`、`results[*].result.content[*].text`。
- 数字下标：`messages[0].content`；`*` 只遍历数组、不遍历对象。

## 5. 规则两式

1. **叶值规则**（set / rewrite / redact / truncate / replace / order，作用于 request/event/result 根）：
   `match.field` 定位叶值，`match.op/value` 判定；命中后在 `field`（缺省 = `match.field`）上执行动作。
2. **元素规则**（deny / disable 移除数组元素；replace / order / enable / allow 改元素字段）：
   `match.field` 是元素选择器（`messages[*]`、`sections[*]`），`match.subfield` 是元素内判定字段；
   `action.field` **相对匹配到的元素**（如 `text`、`order`）。

`deny`/`disable` = 移除匹配到的数组元素（整元素 drop）；非数组目标上的 deny/disable 走 fail-open 直通 + 审计。

## 6. 各域动作

| 域 | 动作 | target | 说明 |
| --- | --- | --- | --- |
| thinking | allow / deny / set / rewrite / redact | request | 克隆改写 `stream(options)` 的 `options`（含 messages/tools）。 |
| system | enable / disable / replace / order | section | 改 `assemble` 的 `result.sections` + 包 `result.systemUpdates` 掉禁用 section。 |
| memory | allow / deny / redact / truncate | event | 克隆改写 `Session.append` / `SessionStore.prepare` 的事件 data。 |
| tools | allow / deny / set / rewrite / redact / truncate | call / result | call 面逐 `calls[*]`（name / arguments.*）；result 面 `results[*].result.*`。 |
| retrieval | allow / deny / set / rewrite / redact | call | 逐 `calls[*]`（url / host；`host` op 复用 SSRF 判定）。 |

## 7. 验证证据

`/tmp/fine-hooks-accept.mjs`（`NODE_OPTIONS="--import control/hook.mjs"`）15 项全部 PASS：

```
PASS  default config has no active rules (pure pass-through)
PASS  default: stream passes frozen request through unchanged (identity preserved)
PASS  thinking: stream got a rewritten copy (not the frozen original)
PASS  thinking: model set deepseek-chat -> deepseek-reasoner
PASS  thinking: secret rewritten -> "token REDACTED here"
PASS  system: HARNESS_IDENTITY removed from sections (now PERSONA)
PASS  system: systemUpdates dropped disabled section
PASS  system: message content rebuilt without disabled text
PASS  memory: Bearer token redacted -> "Authorization: [REDACTED]"
PASS  tools: path /etc/passwd denied (call dropped, results=0)
PASS  tools: result content truncated 900 -> 400 chars
PASS  retrieval: metadata host 169.254.169.254 denied (results=0)
```

调用树（`control/hooks-audit.jsonl`，26 行）样例：根节点 `parent=null depth=0`，规则行 `depth=1` 且 `parent` 指向根 `opId`：

```jsonl
{"ts":...,"opId":"op-...","parent":null,"depth":0,"domain":"thinking","action":"root","field":"","summary":"DeepSeekAdapter.stream request"}
{"ts":...,"opId":"op-...","parent":"op-...","depth":1,"domain":"thinking","action":"set","field":"model","match":"model","id":"ex-set-model","changed":true,"summary":"set 1 field(s) @ model"}
```

3084 冒烟实例（`MEMBRANE_PROFILE=instant`）正常启动并包装全部目标（含 `SystemPrompt.assemble`、`Session.append`），`fine-hooks: off (no active rules; pure pass-through)`，Web 起在 `http://127.0.0.1:3084`（401 鉴权正常）。

## 8. 限制（诚实说明）

- **stream 是 async *generator**：`DeepSeekAdapter.stream` 非 async 函数，请求改写只发生在 pre（克隆 options）；生成器 body 执行时请求已改写完毕，安全。
- **buildRequest 冻结请求**：上游 `Object.freeze(options)` + deep-freeze messages，改写必须先 `fineCloneRequest` 浅克隆（spread + map content/tools），绝不原地改冻结对象。
- **systemUpdates 闭包**：`assemble` 的 `result.systemUpdates` 闭包捕获的是 assemble 时渲染的 section 列表；钩子事后无法改闭包内部，只能「包一层」`result.systemUpdates`，在每次调用时按 name 掉禁用 section 并按 `contentIndex`/`noticeIndex` 重建 message content。`disable` 端到端生效；`replace`/`order` 作用于 `result.sections`（`renderPrompt` 与 section 内省面），增量 session 消息路径为 best-effort（报告已注明）。
- **memory deny 不支持**：`Session.append`/`prepare` 不能丢事件（调用方依赖 `.seq`），故 memory 域 deny/disable 走 fail-open 直通 + 审计，仅 redact/truncate 生效。
- **tools deny 语义**：`deny` = 从 `input.calls` 移除该 call（整批少一次调用），不合成逐 call 错误；逐 call 错误合成由刀 C arg-policy 层负责（分工边界）。
- **fail-open 原则**：缺文件 / 坏 JSON / 深度预算耗尽，一律纯 pass-through 并审计，绝不阻断业务。
- **工具 result 字段**：bash 等工具的模型可见正文在 `results[*].result.content[*].text`；`stdout`/`stderr` 仅对直接暴露这些字段的工具生效（config 已同时给出两类字段示例）。
