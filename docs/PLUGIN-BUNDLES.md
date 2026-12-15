# 插件 Bundle 说明（plugin/ 目录）

`plugin/` 下共 6 个 DSH bundle，分两类：**官方 UI bundle** 与 **离线库 bundle**。

## 目录清单

| 目录 | 类型 | 说明 |
| --- | --- | --- |
| `dshago-reasoning-modes` | 官方 UI | 推理模型选择界面；带 Client 模块（`dsh.client`），Host 行为为空。 |
| `dshago-linux` | 官方 UI | Linux 侧界面 bundle。 |
| `dshago-tool-rag` | 离线库 | Tool RAG + 工具调用 DAG planner（`tokenize`/`toolIndex`/`selectTools`/`planDag`）。 |
| `dshago-skills` | 离线库 | Skill/经验库（`SkillStore`/`extractSkill`/`renderSkillPrompt`）。 |
| `dshago-team` | 离线库 | Contract Net + blackboard 任务分配（`Blackboard`/`ContractNet`/`BudgetBucket`/`dispatch`）。 |
| `dshago-context-curator` | 离线库 | Radix 前缀缓存 + 上下文稳定性 curator（`RadixTree`/`stablePrefixCheck`/`cacheAwareOrder`/`estimateSavings`）。 |

## 离线库的 `apply()`：注册真实 DSH 工具

DSH 的 bundle 加载器会调用 `index.js` 导出的 `apply()`。4 个离线库除保留**命名导出**
（供 AGO 管线直接 `import`）外，`apply()` 现在把库能力注册成 DSH 可调用的真实工具：

```js
export const inject = ['tools'];

export function apply(ctx) {
  if (typeof ctx?.tools?.register !== 'function') return; // 无 tools 时保持空 apply 不抛
  ctx.tools.register(someTool);
}
```

- `ctx.tools.register` 是 DSH 的 ToolsService；优雅探测保证契约测试 `apply()`（无参）仍不抛；
- 每个工具的注册细节、入参/返回签名、schema 约束见 `docs/PLUGIN-TOOLS.md`。

官方 UI bundle `dshago-reasoning-modes` 的 `apply()` 保持为空：它的 Host 行只是让 Client
模块进入 Loader，实际行为都在 Client 侧。

## bundle 契约

每个离线库目录包含：

- `index.js`：命名导出 + 末尾空 `export function apply() {}`；
- `package.json`：`name`（`@dshago/dshago-<name>`）、`type: module`、`exports`、`files`，
  以及 `dsh.bundle.patch` 指向 `./cordis.patch.yml`；
- `cordis.patch.yml`：`- insert:` → `id: dshago-<name>`、`name: '@dshago/dshago-<name>'`，
  使该包成为 Loader 条目（`name` 即安装进 profile 的包名）；
- `test/*.test.mjs`：单元测试（`node --test`）。

契约测试：`node scripts/plugin-bundle-test.mjs`，校验 4 个离线库的 `apply()` 可调用、
patch 文件存在、`cordis.patch.yml` 的 id/name 与包名一致；工具注册/调用另见
`node scripts/plugin-tools-test.mjs`（见 `docs/PLUGIN-TOOLS.md`）。

## 打包进 runtime

这些 bundle 由 **root** 打包步骤复制进 runtime：

- `runtime/plugin/<name>`
- `runtime/node_modules/@dshago/<name>`

之后 runtime 内即可 `import` 它们的命名导出。

## 工具注册状态

4 个离线库已完成真实工具注册（8 个工具，详见 `docs/PLUGIN-TOOLS.md`）：

| 插件 | 工具 |
| --- | --- |
| `dshago-tool-rag` | `tool_rag_select`、`tool_rag_plan_dag` |
| `dshago-skills` | `skill_add`、`skill_search`、`skill_extract` |
| `dshago-team` | `team_dispatch` |
| `dshago-context-curator` | `cache_savings`、`stable_prefix_check` |

待办：在真实 runtime/APK 中验证 `ctx.tools` 注入与工具在 Agent 工具列表中的可见性。
