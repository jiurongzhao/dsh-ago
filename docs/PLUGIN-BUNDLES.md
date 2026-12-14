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

## 为什么离线库也要 `apply()`

DSH 的 bundle 加载器在加载每个 bundle 时会调用其 `index.js` 导出的 `apply()`。离线库
自身不注册任何 Host service / Client 模块，因此它的 `apply()` 是**空的**：

- 它的能力通过**命名导出**（函数/类）暴露给 AGO 管线直接 `import` 使用；
- 空 `apply()` 只为让 DSH 能把它当 bundle 正常加载而不报错。

这 4 个离线库的 `index.js` 末尾因此都加了：

```js
export function apply() {}
```

官方 UI bundle `dshago-reasoning-modes` 的空 `apply()` 同理：它的 Host 行只是让 Client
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
patch 文件存在、`cordis.patch.yml` 的 id/name 与包名一致。

## 打包进 runtime

这些 bundle 由 **root** 打包步骤复制进 runtime：

- `runtime/plugin/<name>`
- `runtime/node_modules/@dshago/<name>`

之后 runtime 内即可 `import` 它们的命名导出。

## 后续步骤

目前 4 个离线库只是“可加载的库”，尚未注册成 DSH 真正可调用的工具。下一步是给每个库
补一个 Host/Client 入口，把 `toolIndex`/`selectTools`、`SkillStore`、`ContractNet`、
`RadixTree` 等能力注册为 DSH 工具（Tool）或服务，供 Agent 在任务中调用。
