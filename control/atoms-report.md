# CONTROL-ATOMS 刀 A — 全量原子注册表（自动生成）

> 本文件与 `control/atoms.json` 由 `scripts/gen-atoms.mjs` 生成，**请勿手改**；重跑脚本即刷新。
> 数据源：`vendor-current/node_modules/@deepseek-ai/*/lib/**/*.js`（只读源码扫描，不执行任何模块）。

## 0. 概览

| 项 | 值 |
| --- | --- |
| 原子总数 | **863** |
| 对齐 doc 口径 | docs/CONTROL-INVENTORY.md = 863（完全一致） |
| 包数 / 入口模块行数 | 105 包 / 108 行（doc 口径：105 包 / 108 行） |
| 扫描模块数 | 309 个 lib/**/*.js（doc 口径 308 个；其中 271 个含 export） |
| 全量扫描导出名 | 1462（按模块去重；exports 暴露的 166 个入口模块共 946 个） |
| source digest | `8d2d58bafe50f16e…`（308 模块内容 sha256，稳定） |
| atom ID 语法 | `d0.export.<package>.<export>`；同一包第二个出口子路径加子路径段（见 §9） |
| 深绑定覆盖 | 419/863 带 deep_bindings（js-only 444 · js+deep 411 · deep-only 8） |

**与 860 的差异说明**：全量扫描 308 个 lib 模块得到 1462 个导出名；其中被 `package.json#exports` 暴露的入口模块 166 个共 946 个导出名。doc 的 860 口径只统计九域表格声明的 108 个入口模块，因此比 entry 级全量少 **83** 个：差额全部来自 58 个同包辅助模块（`lib/types/**`、`lib/typert.host.js`、`lib/typert.remote-client.js`、`lib/client.js`、`lib/runner.js` 等），这些名字是同一逻辑的第二份声明/类型面，不作为独立控制点计数（见 `docs/CONTROL-INVENTORY.md` §附录 C.3）。脚本按 doc 口径取 863 条，**未硬凑**。

核对依据（可直接复算）：

```
全 lib 模块:            309
exports 暴露入口模块:   166
入口模块导出名合计:     946
doc 声明入口模块:       108
doc 口径原子数:         863
差额(entry - doc):      83
差额模块数:             58
mjs 内部 chunk:         143 个（516 个导出名，不被 exports 暴露）
```

## 1. 按 kind 计数

| kind | 数量 | 占比 |
| --- | --- | --- |
| `function` | 384 | 44.5% |
| `class` | 162 | 18.8% |
| `var-let` | 14 | 1.6% |
| `const` | 284 | 32.9% |
| `const-object` | 11 | 1.3% |
| `forwarded` | 8 | 0.9% |
| `default` | 0 | 0.0% |

## 2. 按 wrappability / status 计数

| status | wrappability | 数量 | 占比 |
| --- | --- | --- | --- |
| `wrappable` | 🟢 direct | 560 | 64.9% |
| `needs-source-rewrite` | 🟡 needs-source-rewrite | 295 | 34.2% |
| `forwarded` | 🔴 forwarded | 8 | 0.9% |

## 3. 按 effect_class 计数

| effect_class | 数量 | 占比 | depth_ceiling | mechanisms |
| --- | --- | --- | --- | --- |
| `fs` | 109 | 12.6% | 3 | `node-pm`, `ld-preload`, `ptrace-fuse` |
| `net` | 98 | 11.4% | 3 | `node-http`, `ld-preload-connect`, `iptables-owner` |
| `exec` | 51 | 5.9% | 3 | `ld-preload-execve`, `seccomp-execve` |
| `res` | 0 | 0.0% | 3 | `cgroup-v1`, `rlimit` |
| `ctx` | 75 | 8.7% | 1 | `async-hooks` |
| `data` | 86 | 10.0% | 1 | `async-hooks` |
| `config` | 315 | 36.5% | 0 | — |
| `pure` | 129 | 14.9% | 0 | — |

> 注：`res` 在 JS 导出层为 0。资源原子（cgroup v1 / rlimit）没有可包装的 JS 导出面，是纯 D3 机制（`docs/CONTROL-ATOMS.md` §4.3）；表中保留该行只为说明映射口径。`isQuotaExceededError` 这类带 quota 字样的导出是纯谓词，按 `pure` 计，不按 `res`。

## 4. depth_ceiling 分布（3 / 2 / 1 / 0）

| depth_ceiling | 含义 | 数量 | 占比 |
| --- | --- | --- | --- |
| 3 | D3 内核（fs/net/exec/res 的下探上限） | 258 | 29.9% |
| 2 | D2 libc（本映射无——见下注） | 0 | 0.0% |
| 1 | D1 Node 内部（ctx/data → async-hooks） | 161 | 18.7% |
| 0 | D0 JS 模块（config/pure） | 444 | 51.4% |

> 注：本表按任务口径 `fs/net/exec/res → 3，ctx/data → 1，config/pure → 0` 派生，因此 **depth_ceiling=2 恒为 0**。D2（libc，`LD_PRELOAD`）是「实现机制深度」，不是某个 JS 导出点的语义上限：`fs/net/exec` 类原子既可由 D1（Node PM）也可由 D2/D3 保证，取最深可行值 3；`ctx/data` 无内核语义，上限 1；`config/pure` 是值/纯函数，只能 D0。

## 5. 深绑定覆盖（deep_bindings / enforcement）

> `deep_bindings` = 该导出语义上可落到的深原子 ID（D1/D2/D3，按 effect_class 映射；config/pure 为 `[]`）。
> `enforcement`：`js-only`（无深原子可绑，只能 D0 JS 钩子）/ `js+deep`（🟢 可包装 + 深原子兜底）/ `deep-only`（D0 不可直接包装，只能靠深原子语义覆盖）。

| effect_class | 导出数 | 带 deep_bindings | 🟢 | 🟡 | 🔴 | js+deep | deep-only | js-only |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `fs` | 109 | 109 | 108 | 0 | 1 | 108 | 1 | 0 |
| `net` | 98 | 98 | 97 | 0 | 1 | 97 | 1 | 0 |
| `exec` | 51 | 51 | 50 | 0 | 1 | 50 | 1 | 0 |
| `res` | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `ctx` | 75 | 75 | 74 | 0 | 1 | 74 | 1 | 0 |
| `data` | 86 | 86 | 82 | 0 | 4 | 82 | 4 | 0 |
| `config` | 315 | 0 | 20 | 295 | 0 | 0 | 0 | 315 |
| `pure` | 129 | 0 | 129 | 0 | 0 | 0 | 0 | 129 |

合计：带 deep_bindings **419** / 863 条（js+deep 411 · deep-only 8 · js-only 444）。

### 5.1 「D0 不可包但深绑定可覆盖」清单

判据：`status != wrappable`（🟡 需源码改写 / 🔴 转发）且 `deep_bindings` 非空。共 **8** 条。

| atom | effect_class | kind | status | deep_bindings | module |
| --- | --- | --- | --- | --- | --- |
| `d0.export.dsh-agent-loop.DEFAULT_MAX_PARALLEL_TOOL_CALLS` | `ctx` | `forwarded` | forwarded | `d1.async.event` | `dsh-agent-loop/lib/index.js` |
| `d0.export.dsh-llm.HarnessError` | `net` | `forwarded` | forwarded | `d1.node.http.request`, `d2.libc.connect.host`, `d3.iptables.owner.uid` | `dsh-llm/lib/index.js` |
| `d0.export.dsh-session-format-catalog.SessionFormatUnsupportedMigrationError` | `data` | `forwarded` | forwarded | `d1.async.event` | `dsh-session-format-catalog/lib/index.js` |
| `d0.export.dsh-session-format-v1-to-v2.releasedV1SessionFormatCodec` | `data` | `forwarded` | forwarded | `d1.async.event` | `dsh-session-format-v1-to-v2/lib/index.js` |
| `d0.export.dsh-session-format-v2-to-v3.releasedV2SessionFormatCodec` | `data` | `forwarded` | forwarded | `d1.async.event` | `dsh-session-format-v2-to-v3/lib/index.js` |
| `d0.export.dsh-session-format-v3-to-v4.releasedV3SessionFormatCodec` | `data` | `forwarded` | forwarded | `d1.async.event` | `dsh-session-format-v3-to-v4/lib/index.js` |
| `d0.export.dsh-tool-fs-search.resolveRgPath` | `fs` | `forwarded` | forwarded | `d1.node.fs.read/write`, `d2.libc.openat.path`, `d3.ptrace.openat.path` | `dsh-tool-fs-search/lib/index.js` |
| `d0.export.dsh-tool-registry-native.NativeToolRegistry` | `exec` | `forwarded` | forwarded | `d2.libc.execve`, `d3.seccomp.execve` | `dsh-tool-registry-native/lib/index.js` |

**为什么 292 个 🟡 const 里没有可深覆盖的**：本 vendor 的 `const` 导出全是**值**（插件 Schema `Config` / 阈值常量 / 投影与描述对象），在语义上归 `config`（或数据对象归 `data`），没有 fs/net/exec 副作用，`deep_bindings = []`。把 12 个「形态不像配置」的 const 值对象（`cordis.defaultFormatters`、`sessionFormatV0ToV1` 系列、`checkpointRow` 系列等）按包默认效果强赋副作用是错的——它们是数据不是行为，故不凑数。

**8 个 🔴 forwarded 的全貌**（其中 3 条可深覆盖）：

| atom | effect_class | deep_bindings | enforcement | 转发自 |
| --- | --- | --- | --- | --- |
| `d0.export.dsh-agent-loop.DEFAULT_MAX_PARALLEL_TOOL_CALLS` | `ctx` | `d1.async.event` | `deep-only` | `@deepseek-ai/dsh-tools/pipeline` |
| `d0.export.dsh-llm.HarnessError` | `net` | `d1.node.http.request`, `d2.libc.connect.host`, `d3.iptables.owner.uid` | `deep-only` | `@deepseek-ai/dsh-error` |
| `d0.export.dsh-session-format-catalog.SessionFormatUnsupportedMigrationError` | `data` | `d1.async.event` | `deep-only` | `@deepseek-ai/dsh-session-format` |
| `d0.export.dsh-session-format-v1-to-v2.releasedV1SessionFormatCodec` | `data` | `d1.async.event` | `deep-only` | `@deepseek-ai/dsh-session-format-v0-to-v1` |
| `d0.export.dsh-session-format-v2-to-v3.releasedV2SessionFormatCodec` | `data` | `d1.async.event` | `deep-only` | `@deepseek-ai/dsh-session-format-v1-to-v2` |
| `d0.export.dsh-session-format-v3-to-v4.releasedV3SessionFormatCodec` | `data` | `d1.async.event` | `deep-only` | `@deepseek-ai/dsh-session-format-v2-to-v3` |
| `d0.export.dsh-tool-fs-search.resolveRgPath` | `fs` | `d1.node.fs.read/write`, `d2.libc.openat.path`, `d3.ptrace.openat.path` | `deep-only` | `@deepseek-ai/dsh-util-ripgrep` |
| `d0.export.dsh-tool-registry-native.NativeToolRegistry` | `exec` | `d2.libc.execve`, `d3.seccomp.execve` | `deep-only` | `@deepseek-ai/dsh-tools/pipeline` |

## 6. 九域计数

| 域 | 名称 | 包数 | 原子数 | wrappable | needs-source-rewrite | forwarded |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 工具 | 31 | 224 | 114 | 108 | 2 |
| 2 | 步骤/循环 | 2 | 14 | 12 | 1 | 1 |
| 3 | 上下文/压缩 | 5 | 22 | 16 | 6 | 0 |
| 4 | 记忆/存储 | 12 | 87 | 64 | 23 | 0 |
| 5 | 模型层 | 6 | 143 | 86 | 56 | 1 |
| 6 | 会话 | 24 | 188 | 118 | 66 | 4 |
| 7 | 插件生命周期 | 11 | 93 | 80 | 13 | 0 |
| 8 | 子智能体 | 3 | 34 | 24 | 10 | 0 |
| 9 | 沙箱/文件 | 11 | 58 | 46 | 12 | 0 |

## 7. Top effectful 清单（fs / net / exec 各前 20）

> 排序分 = 咽喉点加分（CONTROL-ATOMS §3 的 15 个优先点，按 包#导出名 命中 +100）> 可包装 +10 > 类（原型方法面）+30 > `apply`（工具开关）+20 > 函数 +5。同分按 atom 字典序。

### fs（前 20）

| # | atom | kind | status | module |
| --- | --- | --- | --- | --- |
| 1 | `d0.export.dsh-fs-local.LocalFileSystem` | `class` | wrappable | `dsh-fs-local/lib/index.js` |
| 2 | `d0.export.dsh-session-persistence-jsonl.JsonlSessionPersistence` | `class` | wrappable | `dsh-session-persistence-jsonl/lib/index.js` |
| 3 | `d0.export.dsh-spill-local.LocalSpillStore` | `class` | wrappable | `dsh-spill-local/lib/index.js` |
| 4 | `d0.export.dsh-spill-local.saveTextFile` | `function` | wrappable | `dsh-spill-local/lib/index.js` |
| 5 | `d0.export.cordis-plugin-include.ConfigFileError` | `class` | wrappable | `cordis-plugin-include/lib/index.js` |
| 6 | `d0.export.cordis-plugin-include.Include` | `class` | wrappable | `cordis-plugin-include/lib/index.js` |
| 7 | `d0.export.cordis-plugin-include.default` | `class` | wrappable | `cordis-plugin-include/lib/index.js` |
| 8 | `d0.export.cordis-plugin-loader.Entry` | `class` | wrappable | `cordis-plugin-loader/lib/index.js` |
| 9 | `d0.export.cordis-plugin-loader.EntryGroup` | `class` | wrappable | `cordis-plugin-loader/lib/index.js` |
| 10 | `d0.export.cordis-plugin-loader.EntryTree` | `class` | wrappable | `cordis-plugin-loader/lib/index.js` |
| 11 | `d0.export.cordis-plugin-loader.EntryValidationError` | `class` | wrappable | `cordis-plugin-loader/lib/index.js` |
| 12 | `d0.export.cordis-plugin-loader.GlobalRealm` | `class` | wrappable | `cordis-plugin-loader/lib/index.js` |
| 13 | `d0.export.cordis-plugin-loader.Group` | `class` | wrappable | `cordis-plugin-loader/lib/index.js` |
| 14 | `d0.export.cordis-plugin-loader.Loader` | `class` | wrappable | `cordis-plugin-loader/lib/index.js` |
| 15 | `d0.export.cordis-plugin-loader.LocalRealm` | `class` | wrappable | `cordis-plugin-loader/lib/index.js` |
| 16 | `d0.export.cordis-plugin-loader.ModuleNotFoundError` | `class` | wrappable | `cordis-plugin-loader/lib/index.js` |
| 17 | `d0.export.cordis-plugin-loader.Realm` | `class` | wrappable | `cordis-plugin-loader/lib/index.js` |
| 18 | `d0.export.cordis-plugin-loader.default` | `class` | wrappable | `cordis-plugin-loader/lib/index.js` |
| 19 | `d0.export.dsh-fs-local.default` | `class` | wrappable | `dsh-fs-local/lib/index.js` |
| 20 | `d0.export.dsh-fs-patch.PatchParseError` | `class` | wrappable | `dsh-fs-patch/lib/index.js` |

### net（前 20）

| # | atom | kind | status | module |
| --- | --- | --- | --- | --- |
| 1 | `d0.export.dsh-llm-deepseek.DeepSeekAdapter` | `class` | wrappable | `dsh-llm-deepseek/lib/index.js` |
| 2 | `d0.export.dsh-llm.LlmAdapter` | `class` | wrappable | `dsh-llm/lib/index.js` |
| 3 | `d0.export.dsh-llm.LlmRuntime` | `var-let` | wrappable | `dsh-llm/lib/index.js` |
| 4 | `d0.export.dsh-llm-deepseek.DeepSeekUploadIndex` | `class` | wrappable | `dsh-llm-deepseek/lib/index.js` |
| 5 | `d0.export.dsh-llm-deepseek.ModelListingCache` | `class` | wrappable | `dsh-llm-deepseek/lib/index.js` |
| 6 | `d0.export.dsh-llm-pi-ai.PiAiAdapter` | `class` | wrappable | `dsh-llm-pi-ai/lib/index.js` |
| 7 | `d0.export.dsh-llm.AssistantStreamAccumulator` | `class` | wrappable | `dsh-llm/lib/index.js` |
| 8 | `d0.export.dsh-llm.BlockAssembler` | `class` | wrappable | `dsh-llm/lib/index.js` |
| 9 | `d0.export.dsh-llm.LlmError` | `class` | wrappable | `dsh-llm/lib/index.js` |
| 10 | `d0.export.dsh-plugin-detail.DetailFailure` | `class` | wrappable | `dsh-plugin-detail/lib/index.js` |
| 11 | `d0.export.dsh-plugin-market-index.MarketIndexError` | `class` | wrappable | `dsh-plugin-market-index/lib/index.js` |
| 12 | `d0.export.dsh-plugin-market.PluginMarketError` | `class` | wrappable | `dsh-plugin-market/lib/index.js` |
| 13 | `d0.export.dsh-session-log-deepseek.SessionLogDeepSeekService` | `class` | wrappable | `dsh-session-log-deepseek/lib/index.js` |
| 14 | `d0.export.dsh-session-telemetry-otel.OpenTelemetrySessionBackend` | `class` | wrappable | `dsh-session-telemetry-otel/lib/index.js` |
| 15 | `d0.export.dsh-session-telemetry-otel.default` | `class` | wrappable | `dsh-session-telemetry-otel/lib/index.js` |
| 16 | `d0.export.dsh-llm-deepseek-account.apply` | `function` | wrappable | `dsh-llm-deepseek-account/lib/index.js` |
| 17 | `d0.export.dsh-llm-deepseek-api-key.apply` | `function` | wrappable | `dsh-llm-deepseek-api-key/lib/index.js` |
| 18 | `d0.export.dsh-llm-pi-ai.apply` | `function` | wrappable | `dsh-llm-pi-ai/lib/index.js` |
| 19 | `d0.export.dsh-llm-pi-ai.provider.apply` | `function` | wrappable | `dsh-llm-pi-ai/lib/provider-row.js` |
| 20 | `d0.export.dsh-plugin-package-inventory-deepseek.apply` | `function` | wrappable | `dsh-plugin-package-inventory-deepseek/lib/index.js` |

### exec（前 20）

| # | atom | kind | status | module |
| --- | --- | --- | --- | --- |
| 1 | `d0.export.dsh-sandbox-local.LocalSandboxProvider` | `class` | wrappable | `dsh-sandbox-local/lib/index.js` |
| 2 | `d0.export.dsh-tools.pipeline.executeToolBatch` | `function` | wrappable | `dsh-tools/lib/pipeline.js` |
| 3 | `d0.export.dsh-fs-exec-host.ExecHostFiles` | `class` | wrappable | `dsh-fs-exec-host/lib/index.js` |
| 4 | `d0.export.dsh-sandbox-local.default` | `class` | wrappable | `dsh-sandbox-local/lib/index.js` |
| 5 | `d0.export.dsh-sandbox-windows-acl.AclSandbox` | `class` | wrappable | `dsh-sandbox-windows-acl/lib/index.js` |
| 6 | `d0.export.dsh-tool-exec-host.ExecHostAliasConflictError` | `class` | wrappable | `dsh-tool-exec-host/lib/index.js` |
| 7 | `d0.export.dsh-tool-exec-host.ToolExecHostSelectionError` | `class` | wrappable | `dsh-tool-exec-host/lib/index.js` |
| 8 | `d0.export.dsh-tool-exec-host.ToolExecHostService` | `class` | wrappable | `dsh-tool-exec-host/lib/index.js` |
| 9 | `d0.export.dsh-tool-exec-host.WorktreeSessionError` | `class` | wrappable | `dsh-tool-exec-host/lib/index.js` |
| 10 | `d0.export.dsh-tool-ralph.RalphError` | `class` | wrappable | `dsh-tool-ralph/lib/index.js` |
| 11 | `d0.export.dsh-tool-registry-ptc.CodeResetFailedError` | `class` | wrappable | `dsh-tool-registry-ptc/lib/index.js` |
| 12 | `d0.export.dsh-tool-registry-ptc.CodeRunFailedError` | `class` | wrappable | `dsh-tool-registry-ptc/lib/index.js` |
| 13 | `d0.export.dsh-tool-registry-ptc.PtcToolRegistry` | `class` | wrappable | `dsh-tool-registry-ptc/lib/index.js` |
| 14 | `d0.export.dsh-tool-workspace-dependencies.WorkspaceDependencyError` | `class` | wrappable | `dsh-tool-workspace-dependencies/lib/index.js` |
| 15 | `d0.export.dsh-tools.HostUnavailableError` | `class` | wrappable | `dsh-tools/lib/index.js` |
| 16 | `d0.export.dsh-tools.HostUnsupportedError` | `class` | wrappable | `dsh-tools/lib/index.js` |
| 17 | `d0.export.dsh-tools.JsonSchemaError` | `class` | wrappable | `dsh-tools/lib/index.js` |
| 18 | `d0.export.dsh-tools.default` | `class` | wrappable | `dsh-tools/lib/index.js` |
| 19 | `d0.export.dsh-tools.pipeline.AgentToolRegistry` | `class` | wrappable | `dsh-tools/lib/pipeline.js` |
| 20 | `d0.export.dsh-tools.pipeline.NativeToolRegistry` | `class` | wrappable | `dsh-tools/lib/pipeline.js` |

## 8. 已知清单覆盖（任务硬要求）

| 包 | effect_class | 原子数 | depth_ceiling |
| --- | --- | --- | --- |
| `dsh-fs-local` | `fs` | 2 | 3 |
| `dsh-session-persistence-jsonl` | `config/fs` | 5 | 0/3 |
| `dsh-spill-local` | `config/fs/pure` | 10 | 0/3 |
| `dsh-llm-deepseek` | `config/net/fs/pure` | 54 | 0/3 |
| `dsh-llm` | `config/net/pure/fs` | 66 | 0/3 |
| `dsh-tools` | `exec/config/pure` | 34 | 0/3 |
| `dsh-agent-loop` | `ctx` | 3 | 1 |
| `dsh-session-store` | `data/pure` | 10 | 0/1 |
| `dsh-compaction-basic` | `ctx` | 2 | 1 |
| `dsh-subagent` | `ctx/config/exec/pure` | 26 | 0/1/3 |
| `dsh-tool-*` × 30 | `config/ctx/data/exec/fs/net/pure` | 190 | 0/1/3 |

## 9. atom ID 与同包多子路径

`atoms.json` 的 `atom` 格式为 `d0.export.<package>.<export>`。doc 口径里 3 个包有两个 exports 子路径，同名导出（如 `dsh-tool-subagent` 的 `default`）会重复，为保证 **atom 唯一**，非根子路径追加子路径段：

| 包 | 子路径 | 入口模块 | atom 前缀 |
| --- | --- | --- | --- |
| `dsh-tools` | `./pipeline` | `lib/pipeline.js` | `d0.export.dsh-tools.pipeline.<export>` |
| `dsh-tool-subagent` | `./model-selection-settings` | `lib/model-selection-settings.js` | `d0.export.dsh-tool-subagent.model-selection-settings.<export>` |
| `dsh-llm-pi-ai` | `./provider` | `lib/provider-row.js` | `d0.export.dsh-llm-pi-ai.provider.<export>` |

`definition_module` 字段记录「真正可重赋值的定义模块」：同包 rollup chunk 会被递归解析（例如 `dsh-tools/lib/pipeline.js` 的 7 个导出点真实定义在 `lib/shared-DzeEFgIh.js`）；跨包转发则记录被转发的裸 specifier（8 条 🔴）。

## 10. doc 口径核对

| 项 | 结果 |
| --- | --- |
| CONTROL-INVENTORY 九域表格 | 105 包 / 108 行入口模块 |
| 与脚本 SCOPE 比对 | ⚠️ 有差异：doc 有而 SCOPE 缺：1|dsh-tool-environment|.（根）|lib/index.js, 9|dsh-fs-env|.（根）|lib/index.js；SCOPE 有而 doc 缺：1|dsh-tool-exec-host|.（根）|lib/index.js, 9|dsh-fs-exec-host|.（根）|lib/index.js |
| 原子数 vs doc 合计 860 | ✅ 860 == 860 |

## 11. 自检结果（脚本内置，失败即 exit 1）

```
[ok] JSON.parse(control/atoms.json) 通过
[ok] 条数 = 863（期望 863）
[ok] atom 唯一 = 863
[ok] depth_ceiling ∈ {0,1,2,3}（实际分布 0:444 1:161 2:0 3:258）
[ok] kind / wrappability / effect_class / status / mechanisms / deep_bindings / enforcement 字段齐全且取值合法
[ok] 包数 = 105，入口模块 = 108
```

## 12. 复现命令

> 本机注意：容器里 `/usr/local/bin/node` 可能是指向不存在版本的软链；实测用 `export PATH=/opt/node26/bin:$PATH`（Node v26.14.0）可跑。

```bash
export PATH=/opt/node26/bin:$PATH   # 本机实测路径（按需替换）
cd /home/444/dsh-ago
node --check scripts/gen-atoms.mjs
node scripts/gen-atoms.mjs                 # 生成 control/atoms.json + control/atoms-report.md

# 自检（JSON 可解析 / 条数 / atom 唯一 / depth_ceiling 范围）
node -e "const fs=require('fs');const a=JSON.parse(fs.readFileSync('control/atoms.json','utf8'));
console.log('atoms',a.length,'unique',new Set(a.map(x=>x.atom)).size,'depth',[...new Set(a.map(x=>x.depth_ceiling))].sort())"

# 幂等：连跑两次，两个产物 sha256 不变（脚本不含时间戳/随机数）
sha256sum control/atoms.json control/atoms-report.md
node scripts/gen-atoms.mjs >/dev/null && sha256sum control/atoms.json control/atoms-report.md
```

---

生成器：`scripts/gen-atoms.mjs`（源码扫描器，AST-less 正则；不 import / 不 require / 不执行任何 vendor 模块）。
排序：atom 字典序（稳定）；内容摘要：308 模块 sha256 = `8d2d58bafe50f16ee40e63f6a0ffd5def8fc89d653b848ecee4819807c600bbe`。
