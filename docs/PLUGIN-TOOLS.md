# 离线库插件 → DSH 工具注册说明

4 个离线库 bundle（`dshago-tool-rag` / `dshago-skills` / `dshago-team` / `dshago-context-curator`）
在保留命名导出的同时，已把库能力注册成 DSH Host 可调用的真实工具（共 8 个）。

## 注册机制

每个插件 `index.js` 末尾不再空 `apply()`，而是：

```js
export const inject = ['tools'];

export function apply(ctx) {
  if (typeof ctx?.tools?.register !== 'function') return; // 无 tools 时保持空 apply 不抛
  ctx.tools.register(someTool);
}
```

- `ctx.tools` 是 DSH 的 ToolsService；`register(tool)` 先 `assertToolDefinition`，返回 disposer，
  但注册已用 ctx.effect 挂好，apply 内无需手动返回 cleanup。
- 优雅探测保证契约测试里 `apply()`（无参）仍然不抛，旧行为兼容。

## 工具清单与调用签名

| 工具名 | 所在插件 | 入参 | 返回 |
| --- | --- | --- | --- |
| `tool_rag_select` | tool-rag | `task:string, tools:array, k?` | `{matches:[{name,score}]}` |
| `tool_rag_plan_dag` | tool-rag | `toolCalls:array` | `{layers, order, hasCycle}` |
| `skill_add` | skills | `name, description?, steps?, tags?` | `{id, merged}` |
| `skill_search` | skills | `query, k?` | `{matches:[{id,name,score}]}` |
| `skill_extract` | skills | `transcript` | `{name, description, steps, tags}` |
| `team_dispatch` | team | `tasks:array, workers:array` | `{layers, unassigned}` |
| `cache_savings` | context-curator | `texts:array` | `{savedChars,totalChars,estimatedTokens,ratio}` |
| `stable_prefix_check` | context-curator | `prevMessages, curMessages, headChars?` | `{stable, prefixChars, changedAt}` |

## ToolDefinition 要点（对齐 DSH dsh-tools 运行时）

- 结构：`{ name, description, parameters, output:{ schema, render }, execute }`。
- `output.schema` 用原始 JSON Schema 子集：object 根 `{type:'object', properties:{...}, required:[...]}`，
  `required` 条目必须都在 `properties` 中。
- `additionalProperties` 默认开放：缺省时不拒绝未声明 key，故嵌套未知结构用 `{type:'object'}` 兜底即可。
- `items` 仅 array 且可选；`type` 只接受单个字符串；`number` 接受整数；`oneOf` 与 `type` 互斥。
- **禁止循环引用**：所有 schema 节点必须逐字内联，不能复用共享对象/helper。
- `parameters` 与 `description` 不被 `assertToolDefinition` 校验；入参校验在 `execute` 内手动做（容错/归一化）。
- `output.render(args, value)` 返回块数组 `[{type:'text', text}]`；`execute` 返回原始 JSON 值，DSH 按 schema 校验后交给 render。

## 测试

```bash
node scripts/plugin-tools-test.mjs        # 零依赖 mock ctx，验证注册 + 调用 + schema
node scripts/plugin-bundle-test.mjs       # 4/4 契约测试（apply 可调用 / patch / id-name 一致）
node --test plugin/*/test/*.test.mjs      # 各库单元测试（共 25 pass）
```

## 注意

- `dshago-reasoning-modes` / `dshago-linux` 为官方 UI bundle，不在本次改动范围。
- 命名导出（`selectTools`/`planDag`/`SkillStore`/`dispatch`/`estimateSavings` 等）全部保留，
  仍可供 AGO 管线直接 `import`。
- 待验证：真实 runtime/APK 中 `ctx.tools` 是否按预期注入、工具是否出现在 Agent 工具列表、schema 运行时校验通过。
