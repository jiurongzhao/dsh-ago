# DSH 可包装导出点盘点（L2 模块钩子）

> 目标：在不改动 `vendor/` 与 `app/` 任何字节的前提下，用 Node 的 `module.registerHooks`（`load` 钩子 + 源码尾部追加）
> 包装 `@deepseek-ai/*` 的导出点。本文只做**源码盘点**：不实现、不写代码、不启动任何 DSH 进程。
>
> - 盘点范围：`vendor-current/node_modules/@deepseek-ai/` 下九大域共 **105 个包**、**308 个 ESM 模块**（其中 165 个是包入口模块）。
> - 版本：全部为 `0.2.3-alpha.4`（`cordis*` 为 `4.2.0-alpha.3` / `1.2.0-alpha.3` / `1.3.0-alpha.3`）。
> - 所有导出名均逐字取自磁盘上的真实 `lib/*.js`（`export { … }` 导出块与 `export function/const/class` 内联声明）；文中不含任何未经源码核对的名称。
> - 复现命令见文末附录 A。

---

## 0. 判定口径

### 0.1 机制回顾（决定「可包装」的定义）

`control/hook.mjs` 的做法是：在 `load` 钩子里拿到目标模块源码，在其**尾部追加**一段自包含代码来完成重绑定。
这在 JS 语义上成立与否，只取决于该导出背后的**模块绑定可变性**：

| 形态 | 绑定可重赋值？ | 包装手段 | 难度 |
| --- | --- | --- | --- |
| `function f(){}` / `async function f(){}` / `function* f(){}` | ✅ 是（函数声明＝可变绑定） | 尾部追加 `f = wrap(f)` | 🟢 直接 |
| `class C {}` | ✅ 是（class 声明＝可变绑定） | 尾部追加 `C = class extends C {}`，或 `C.prototype.m = wrap(...)` | 🟢 直接 |
| `var/let X = class {}`、`var/let X = …` | ✅ 是 | 尾部追加重赋值；若是类还可 patch 原型方法 | 🟢 直接 |
| `let X = (() => { … })()` | ✅ 是（`let` 绑定） | 同上；产出物通常是类，可 patch 原型方法 | 🟢 直接 |
| `const X = …` | ❌ 否 | 只能在**定义点做源码替换**（把 `const X =` 改写成可重赋值的 `let X =` 并注入包装），不能尾部追加 | 🟡 需源码片段改写 |
| `export { A as B }` 且 A 来自 `import` | ❌ 否（导入绑定不可赋值） | 在转发文件里无法包装，必须回到**真正声明 A 的那个包/模块**去包 | 🔴 在本文件层不可行 |
| `.node` native addon / CJS `require` | — | ESM `load` 钩子覆盖不到 | 🔴 不可行 |

**两条重要推论（本盘点的关键发现）：**

1. **不止导出点可包。** 因为追加代码求值在**目标模块自己的作用域内**，所以该模块的**非导出顶层绑定同样可达**。
   例：`dsh-agent-loop/lib/index.js` 里真正跑每一步的是非导出的顶层 `var ReactLoopAgent = class {…}`，
   而它恰恰是整个 agent 循环最核心的咽喉——包它不需要它是导出的。
2. **必须打到「定义模块」，不能打「转发文件」。** 本 vendor 大量使用 rollup 产物：
   `lib/index.js` / `lib/pipeline.js` 只是 `export { … }` 转发（如 `dsh-tools/lib/pipeline.js` 全文件仅 2 行 / 357 字节，7 个名字全部 re-export 自 `lib/shared-DzeEFgIh.js`）。
   真正可重赋值的声明在 `lib/shared-*.js` 里。识别方式不能靠哈希文件名，要按「包名 + 源码内容」双条件匹配（PoC 已如此实现，见 `docs/MODULE-HOOK.md` §2.4）。

### 0.2 难度图例

- 🟢 **直接**：尾部追加即可包装（函数声明 / 类 / var-let 绑定）。
- 🟡 **需改源码片段**：`const` 绑定（含箭头函数值、投影对象、Schema），必须在定义点替换，不能尾部追加。
- 🔴 **不可行**：转发导出（须到定义包处理）、native/CJS、Symbol 常量、闭包内局部符号。

---

## 1 工具

| 包 | 入口（`exports` 子路径 + 文件） | 可包装导出点 | 包住它能控制什么 | 难度 |
| --- | --- | --- | --- | --- |
| `dsh-tools` | `.（根）` ./lib/index.js | 函数声明🟢: `assertObjectJsonSchema`, `assertSupportedJsonSchema`, `defineTool`, `isJsonSchemaRecord`, `isPlainJsonArray`, `isPlainJsonRecord`, `parameterSchemaSpecToJsonSchema`, `projectToolSchema`, `validateArgs`, `validateJsonSchemaValue`, `valueSchemaSpecToJsonSchema`<br>类🟢: `EnvironmentUnavailableError`, `EnvironmentUnsupportedError`, `JsonSchemaError`, `ToolArgsError`, `ToolBatchExecutionError`, `ToolCompositionError`, `ToolContextUnavailableError`, `ToolNotFoundError`, `ToolOutputError`, `ToolRegistryUnavailableError`, `ToolRuntime`, `ToolsService`, `default`<br>const🟡: `RUN_CODE_NAME`, `TOOL_ABORTED`, `TOOL_ABORTED_BEFORE_DISPATCH` | 工具注册表 + 批量执行服务。`executeToolBatch` 是所有工具批量执行的唯一咽喉（PoC 已实证）；`ToolsService` 原型方法控制注册/可见性/守卫/参数校验 | 🟢 |
| `dsh-tools` | `./pipeline` ./lib/pipeline.js | 函数声明🟢: `executeToolBatch`<br>类🟢: `AgentToolRegistry`, `NativeToolRegistry`, `ToolEntries`, `ToolExecutionPipeline`, `ToolStep`<br>const🟡: `DEFAULT_MAX_PARALLEL_TOOL_CALLS` | 工具注册表 + 批量执行服务。`executeToolBatch` 是所有工具批量执行的唯一咽喉（PoC 已实证）；`ToolsService` 原型方法控制注册/可见性/守卫/参数校验 | 🟢 |
| `dsh-tool-registry-native` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `inject`, `name`<br>转发导出🔴: `NativeToolRegistry` | `apply` 把原生工具集注册进 ctx.tools；包住它可增删/替换原生工具清单 | 🟢 |
| `dsh-tool-registry-ptc` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`, `jsonSchemaToTs`, `renderToolsSdk`<br>类🟢: `CodeResetFailedError`, `CodeRunFailedError`, `PtcToolRegistry`<br>const🟡: `Config`, `inject`, `name` | PTC（模型写代码调用工具）注册表；`PtcToolRegistry` 原型方法 + `renderToolsSdk`/`jsonSchemaToTs` 控制模型可见的工具 SDK 与代码执行语义 | 🟢 |
| `dsh-tool-call-timeout-policy` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `TOOL_TIMEOUT`, `inject`, `name` | `apply` 为每次工具调用加超时；包住它可统一改超时/取消策略 | 🟢 |
| `dsh-tool-bash` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `Config`, `inject`, `name` | `apply` 注册 bash 工具；包住 apply 可封禁/替换命令执行工具 | 🟢 |
| `dsh-tool-bash-persistent` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `Config`, `inject`, `name` | `apply` 注册持久 bash 会话工具；控制长驻 shell 能力 | 🟢 |
| `dsh-tool-pwsh` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `Config`, `inject`, `name` | `apply` 注册 pwsh 工具 | 🟢 |
| `dsh-tool-pwsh-persistent` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `Config`, `inject`, `name` | `apply` 注册持久 pwsh 会话工具 | 🟢 |
| `dsh-tool-fs` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `Config`, `inject`, `name` | `apply` 注册文件读写工具；控制模型可用的读写原语 | 🟢 |
| `dsh-tool-fs-search` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`, `applyGlobTool`, `applyGrepTool`, `buildGlobCommand`, `buildGrepCommand`, `formatGlobOutput`, `formatGrepMatches`, `formatGrepOutput`, `parseGlobArgs`, `parseGrepArgs`, `parseGrepMatches`, `presentGlobCall`, `presentGlobResult`, `presentGrepCall`, `presentGrepResult`, `previewLine`, `runRipgrep`, `sampleAcrossTopLevel`, `toWorkdirRelative`, `trySaveFormattedResult`<br>类🟢: `SearchError`<br>const🟡: `Config`, `GLOB_MAX_RESULTS`, `GLOB_VCS_EXCLUDES`, `GREP_MAX_LINE_BYTES`, `GREP_MAX_MATCHES`, `RAW_OUTPUT_MAX_BYTES`, `SEARCH_GRACE_MS`, `SEARCH_META_MAX_BYTES`, `SEARCH_STDERR_MAX_BYTES`, `SEARCH_TIMEOUT_MS`, `inject`, `name`<br>转发导出🔴: `resolveRgPath` | `applyGlobTool`/`applyGrepTool` 注册搜索工具，`runRipgrep` 是搜索实现咽喉，`format*Output`/`present*` 控制结果文本与呈现 | 🟢 |
| `dsh-tool-str-replace-editor` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `Config`, `inject`, `name` | `apply` 注册精确替换编辑器工具；包住 apply 可禁用/替换编辑通道 | 🟢 |
| `dsh-tool-terminal` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `Config`, `DEFAULT_MAX_RESULT_BYTES`, `MIN_MAX_RESULT_BYTES`, `inject`, `name` | `apply` 注册交互终端工具；控制终端能力暴露 | 🟢 |
| `dsh-tool-web` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`, `applyWebFetchTool`, `applyWebSearchTool`, `fetchMetaFromResult`, `fetchMetaFromValue`, `formatFetchOutput`, `formatSearchOutput`, `parseFetchArgs`, `presentFetchCall`, `presentFetchResult`, `presentSearchCall`, `presentSearchResult`, `searchMetaFromResult`, `searchMetaFromValue`<br>const🟡: `Config`, `DEFAULT_FETCH_MAX_OUTPUT_CHARS`, `DEFAULT_WEB_TOOL_TIMEOUT_MS`, `WEB_SEARCH_MAX_QUERIES`, `WEB_SEARCH_MAX_RESULTS`, `inject`, `name` | `applyWebSearchTool`/`applyWebFetchTool` 注册联网工具；`format*Output`/`present*` 控制外发查询与结果呈现 | 🟢 |
| `dsh-tool-document` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `Config`, `inject`, `name` | `apply` 注册文档工具（Office/PDF 渲染与转换） | 🟢 |
| `dsh-tool-present` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `Config`, `inject`, `name` | `apply` 注册 present 交付物工具；控制哪些文件可被声明为交付物 | 🟢 |
| `dsh-tool-skill` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `Config`, `inject`, `name` | `apply` 注册 skill 工具；控制技能加载入口 | 🟢 |
| `dsh-tool-todo` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `Config`, `inject`, `name` | `apply` 注册 todo 工具（异步 apply） | 🟢 |
| `dsh-tool-jobs` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `Config`, `inject`, `name` | `apply` 注册后台作业管理工具 | 🟢 |
| `dsh-tool-schedule` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `inject`, `name` | `apply` 注册定时任务工具 | 🟢 |
| `dsh-tool-goal` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `Config`, `inject`, `name` | `apply` 注册 goal 工具 | 🟢 |
| `dsh-tool-ralph` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>类🟢: `RalphError`<br>const🟡: `Config`, `inject`, `name` | `apply` 注册 ralph 循环工具 | 🟢 |
| `dsh-tool-workflow` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `Config`, `inject`, `name` | `apply` 注册 workflow 工具（大规模子智能体编排入口） | 🟢 |
| `dsh-tool-agent-team` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `Config`, `inject`, `name` | `apply` 注册 Agent Teams 团队任务工具 | 🟢 |
| `dsh-tool-subagent` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `Config`, `inject`, `name` | `apply` 注册子智能体工具；`./model-selection-settings` 控制子智能体可选模型配置面 | 🟢 |
| `dsh-tool-subagent` | `./model-selection-settings` ./lib/model-selection-settings.js | 类🟢: `SubagentModelSelectionConfig`, `default`<br>const🟡: `name` | `apply` 注册子智能体工具；`./model-selection-settings` 控制子智能体可选模型配置面 | 🟢 |
| `dsh-tool-subagent-control` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `Config`, `inject`, `name` | `apply` 注册子智能体控制工具（等待/发消息/中止） | 🟢 |
| `dsh-tool-session-control` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>类🟢: `SessionMessageError`<br>const🟡: `inject`, `name` | `apply` 注册会话控制工具 | 🟢 |
| `dsh-tool-session-query` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `Config`, `DEFAULT_MAX_SEARCH_RESULTS`, `DEFAULT_SEARCH_TIMEOUT_MS`, `inject`, `name` | `apply` 注册会话检索工具 | 🟢 |
| `dsh-tool-environment` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>类🟢: `EnvironmentAliasConflictError`, `ToolEnvironmentSelectionError`, `ToolEnvironmentService`, `WorktreeSessionError`<br>const🟡: `Config`, `inject`, `name` | `apply` 注册环境（ssh/worktree）工具；`ToolEnvironmentService` 控制环境选择与别名 | 🟢 |
| `dsh-tool-workspace-dependencies` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`, `copyPrimaryRuntime`, `installPrimaryRuntime`, `parsePrimaryRuntime`, `primaryRuntimePythonAliases`, `readPrimaryRuntime`, `resolvePrimaryRuntime`, `workspaceDependencyPaths`<br>类🟢: `WorkspaceDependencyError`<br>const🟡: `Config`, `inject`, `name` | `apply` 注册工作区依赖工具；`resolvePrimaryRuntime`/`installPrimaryRuntime` 控制主运行时解析与安装 | 🟢 |
| `dsh-tool-ask-user` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `Config`, `inject`, `name` | `apply` 注册向用户提问工具 | 🟢 |
| `dsh-tool-cordis` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `inject`, `name` | `apply` 注册 Cordis 自省工具 | 🟢 |

**本域小计**：31 个包 / 224 个导出点 —— 函数声明🟢 83；类🟢 31；const🟡 108；转发导出🔴 2

---

## 2 步骤/循环

| 包 | 入口（`exports` 子路径 + 文件） | 可包装导出点 | 包住它能控制什么 | 难度 |
| --- | --- | --- | --- | --- |
| `dsh-agent` | `.（根）` ./lib/index.js | 函数声明🟢: `agentCarrier`, `agentEvents`, `assembleContextFor`, `emitAgentEvent`, `foldConsumedWork`, `foldConsumedWorkForEvent`, `installModelSelection`<br>类🟢: `AgentModel`, `AgentRegistry`, `default`<br>const 对象🟡: `modelSelectionProjectionDefinition` | `AgentRegistry` 原型方法（create/resume/register/list/enter）控制智能体生命周期；`assembleContextFor`/`agentEvents`/`emitAgentEvent` 控制上下文组装与事件广播 | 🟢 |
| `dsh-agent-loop` | `.（根）` ./lib/index.js | 类🟢: `AgentLoop`, `default`<br>const🟡: `CONFIGURED_AGENT_IDENTITIES_KEY`<br>转发导出🔴: `DEFAULT_MAX_PARALLEL_TOOL_CALLS` | `AgentLoop` 服务本身仅做装配；**真正循环体是非导出的 `ReactLoopAgent`**（`turn`/`step`/`prepareRequest`/`buildRequest`），需按模块内容匹配后在定义模块内 patch | 🟢 |

**本域小计**：2 个包 / 15 个导出点 —— 函数声明🟢 7；类🟢 5；const🟡 1；const 对象🟡 1；转发导出🔴 1

---

## 3 上下文/压缩

| 包 | 入口（`exports` 子路径 + 文件） | 可包装导出点 | 包住它能控制什么 | 难度 |
| --- | --- | --- | --- | --- |
| `dsh-compaction` | `.（根）` ./lib/index.js | 函数声明🟢: `CompactionId`, `compactCheckpointSource`, `isCompactCheckpointSource`, `toolPairingBalancedAfter`, `toolPairingBalancedBefore`<br>类🟢: `CompactionEngine`, `default`, `ManualCompactionError` | `CompactionEngine` 抽象基类（仅构造函数）+ `compactCheckpointSource`/`toolPairingBalanced*` 校验工具；真正逻辑在 -basic | 🟢 |
| `dsh-compaction-basic` | `.（根）` ./lib/index.js | 类🟢: `BasicCompactionEngine`, `default` | `BasicCompactionEngine.compactIfNeeded`/`compactPressure`/`compactNow`/`compactRegion`/`summarize` 是压缩决策的完整实现 | 🟢 |
| `dsh-compaction-image-offload` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `inject`, `name` | `apply` 注册图片外置投影；控制图片何时被替换为文件句柄 | 🟢 |
| `dsh-compaction-tool-result-pruner` | `.（根）` ./lib/index.js | 函数声明🟢: `codePointLength`, `resolveConfig`<br>类🟢: `ToolResultPruner`, `default`<br>const🟡: `DEFAULTS`, `PRUNE_MARKER` | `ToolResultPruner.pruneSession`/`pruneContent`/`measureContent` 控制工具结果裁剪与标记 | 🟢 |
| `dsh-command-compact` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `inject`, `name` | `apply` 注册 `/compact` 命令；控制手动压缩入口 | 🟢 |

**本域小计**：5 个包 / 22 个导出点 —— 函数声明🟢 9；类🟢 7；const🟡 6

---

## 4 记忆/存储

| 包 | 入口（`exports` 子路径 + 文件） | 可包装导出点 | 包住它能控制什么 | 难度 |
| --- | --- | --- | --- | --- |
| `dsh-storage` | `.（根）` ./lib/index.js | 函数声明🟢: `storageBackendServiceKey`<br>类🟢: `BackendRegistry`, `Storage`, `default`, `StorageError`<br>const🟡: `UNIT_NAME_RE` | `Storage` 抽象服务 + `BackendRegistry.register`/`mount`/`form` 控制存储后端挂载与命名空间 | 🟢 |
| `dsh-storage-domain` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`, `defineDomain`, `descriptorOf`, `domainTable`<br>类🟢: `DomainError`, `DomainFacility`<br>const🟡: `Config`, `inject`, `name` | `defineDomain`/`domainTable`/`descriptorOf` 定义持久化域；`apply` 挂载域设施 | 🟢 |
| `dsh-storage-json` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>类🟢: `JsonStorageBackend`<br>const🟡: `Config`, `inject`, `name` | `JsonStorageBackend.openUnit`/`close`/`validateDescriptor` 控制 JSON 落盘读写 | 🟢 |
| `dsh-spill` | `.（根）` ./lib/index.js | 函数声明🟢: `SpillLocator`<br>类🟢: `SpillStore`, `default` | `SpillStore` 抽象类 + `SpillLocator` 定位函数；溢出存储契约 | 🟢 |
| `dsh-spill-local` | `.（根）` ./lib/index.js | 函数声明🟢: `discoverDefaultRoots`, `encodeSegment`, `isErrno`, `privateRoot`, `saveTextFile`, `sessionDir`, `sweepSpillRoots`<br>类🟢: `LocalSpillStore`, `default`<br>const🟡: `DEFAULT_ROOT_PREFIX` | `saveTextFile`/`LocalSpillStore.saveText`/`sweepSpillRoots` 控制大输出落盘与清理 | 🟢 |
| `dsh-spill-policy` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `Config`, `inject`, `name` | `apply` 注册溢出策略；控制何时把大输出写盘而非留在上下文 | 🟢 |
| `dsh-session-persistence` | `.（根）` ./lib/index.js | 函数声明🟢: `SessionPersistenceRevision`, `assertContiguous`, `assertStoredId`, `assertVersion`, `materializeAppendBatch`, `materializeCreateHeader`, `sessionFormatVersionRefusal`, `validateStoredEvents`<br>类🟢: `SessionAlreadyExistsError`, `SessionAlreadyOwnedError`, `SessionFormatUnsupportedError`, `SessionHandleClosedError`, `SessionOwnershipLostError`, `SessionPersistence`, `default`, `SessionPersistenceCorruptionError`, `SessionPersistenceNotFoundError`, `SessionReadOnlyError` | `SessionPersistence` 抽象 + `materializeAppendBatch`/`validateStoredEvents`/`assertContiguous` 控制会话日志持久化契约 | 🟢 |
| `dsh-session-persistence-jsonl` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>类🟢: `JsonlSessionPersistence`<br>const🟡: `Config`, `JsonlCompressionSchema`, `name` | `JsonlSessionPersistence.persistBatch`/`persistHeader`/`create`/`truncateTornTail` 是 JSONL 日志真正落盘点 | 🟢 |
| `dsh-session-persistence-sqlite` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `Config`, `name` | `apply` 注册 SQLite 持久化后端 | 🟢 |
| `dsh-session-store` | `.（根）` ./lib/index.js | 函数声明🟢: `appendPluginRecord`, `canonicalHeader`, `foldSurface`, `headerEquals`, `pluginRecordOf`, `validateSessionLog`<br>类🟢: `Session`, `SessionPreparation`, `SessionStore`, `default` | `SessionStore.prepare`/`flush`/`get`/`list` 控制会话创建与装载；`Session` 的 append 控制事件写入 | 🟢 |
| `dsh-session-data` | `.（根）` ./lib/index.js | 函数声明🟢: `appendInheritedSeedMarker`, `buildForkCreation`<br>类🟢: `ArraySessionData`, `ReadonlyArraySessionData`, `SessionDataService`<br>const🟡: `SESSION_DATA_CORRUPT`, `SESSION_DATA_READONLY`, `SESSION_DATA_SERVICE_UNAVAILABLE` | `SessionDataService`/`ArraySessionData`/`ReadonlyArraySessionData` 控制会话数据读写视图 | 🟢 |
| `dsh-session-data-persisted` | `.（根）` ./lib/index.js | 类🟢: `PersistedSessionDataService`, `default` | `PersistedSessionDataService` 控制持久化会话数据访问 | 🟢 |

**本域小计**：12 个包 / 83 个导出点 —— 函数声明🟢 33；类🟢 31；const🟡 19

---

## 5 模型层

| 包 | 入口（`exports` 子路径 + 文件） | 可包装导出点 | 包住它能控制什么 | 难度 |
| --- | --- | --- | --- | --- |
| `dsh-llm` | `.（根）` ./lib/index.js | 函数声明🟢: `LlmAttemptId`, `MessageId`, `ProviderRequestId`, `ReasoningEffortId`, `ToolCallId`, `assembleAssistantStream`, `assistantStreamChunks`, `assistantStreamFirstTokenTime`, `assistantStreamHasVisibleContent`, `assistantStreamHasVisibleText`, `attributionHeaders`, `boundContextSummary`, `callConfigEquals`, `chunkHasVisibleText`, `contentHasFile`, `contentHasImage`, `createAssistantMessage`, `createDeveloperMessage`, `createMessage`, `createSystemMessage`, `createToolResultMessage`, `createUserMessage`, `errorChain`, `expandAssistantStream`, `fileHandleText`, `freezeMessage`, `isAgentLoopRequest`, `isContextWindowExceededError`, `isHarnessError`, `isQuotaExceededError`, `isTokenDelta`, `isVisibleChunk`, `joinAssistantStreamText`, `lastAssistantStreamChunk`, `markAgentLoopRequest`, `offloadedImageText`, `projectFilesToText`, `projectImagesForTextModel`, `projectOffloadedImages`, `projectToolUpdates`, `requestImageHandleText`, `requiredImageOffload`, `resolveImageAttachmentAccess`, `resolveRetryPolicy`, `runFirstTokenTime`, `runFirstVisibleTime`, `textOnlyImageText`, `userAgent`<br>类🟢: `AssistantStreamAccumulator`, `BlockAssembler`, `LlmAdapter`, `LlmError`<br>var/let🟢: `LlmRuntime`, `default`<br>const🟡: `ACCOUNT_QUOTA_EXCEEDED_CODE`, `CONTEXT_SUMMARY_MAX_CHARS`, `CONTEXT_WINDOW_EXCEEDED_CODE`, `EMPTY_RESPONSE_CODE`, `IMAGE_OFFLOAD_REQUIRED_CODE`, `INVALID_CREDENTIAL_CODE`, `QUOTA_EXCEEDED_CODE`, `RETRY_CODE_CHOICES`, `RetryPolicySchema`<br>const 对象🟡: `APP_IDENTITY`, `LLM_FAILURE_CODES`<br>转发导出🔴: `HarnessError` | `LlmRuntime`（let 绑定，可重赋值）注册/路由 provider；`LlmAdapter` 原型 `resolveModel`/`listModels`/`providerInfo` 控制模型解析；`assembleAssistantStream`/`create*Message`/`project*` 控制消息与流式装配 | 🟢 |
| `dsh-llm-retry` | `.（根）` ./lib/index.js | 函数声明🟢: `RetryId`, `apply`<br>const🟡: `Config`, `inject`, `name` | `apply` 注册重试策略；控制重试次数/退避/可重试错误码 | 🟢 |
| `dsh-llm-deepseek` | `.（根）` ./lib/index.js | 函数声明🟢: `DeepSeekFileId`, `catalogModelInfo`, `createModelListingCache`, `deepSeekFileScope`, `deepSeekImageRequestPricing`, `deepSeekImageTokens`, `deepSeekRequestImageDimensions`, `isBuiltInCatalog`, `modelListingURL`, `parseModelListing`, `plainOptions`, `refuseListedModel`, `registerDeepSeekProvider`, `requestModelListing`, `resolveAdapterOptions`, `resolveListedCatalog`, `resolveListingTiming`, `resolveRequestImageTarget`, `resolveRequestImageTargetBytes`<br>类🟢: `DeepSeekAdapter`, `DeepSeekFileStore`, `DeepSeekFilesClient`, `DeepSeekUploadIndex`, `ModelListingCache`<br>const🟡: `Config`, `DEFAULT_CONTEXT_WINDOW`, `DEFAULT_FILES_API_TIMEOUT_MS`, `DEFAULT_FILE_EXPIRY_SECONDS`, `DEFAULT_FILE_QUOTA_CLEANUP_BATCH`, `DEFAULT_FILE_REFRESH_MARGIN_SECONDS`, `DEFAULT_IMAGE_OFFLOAD_BYTE_QUANTUM`, `DEFAULT_IMAGE_OFFLOAD_COUNT_QUANTUM`, `DEFAULT_INLINE_IMAGE_OFFLOAD_BYTE_QUANTUM`, `DEFAULT_LOW_DETAIL_IMAGE_PIXEL_BUDGET`, `DEFAULT_MAX_IMAGES_PER_REQUEST`, `DEFAULT_MAX_INLINE_REQUEST_IMAGE_BYTES`, `DEFAULT_MAX_REQUEST_FILES_BYTES`, `DEFAULT_MAX_TOKENS`, `DEFAULT_MODELS_MAX_AGE_MS`, `DEFAULT_MODELS_TIMEOUT_MS`, `DEFAULT_REQUEST_IMAGE_TARGET_BYTES`, `DEFAULT_STREAM_IDLE_TIMEOUT_MS`, `LISTING_TIMEOUT`, `MAX_FILE_EXPIRY_SECONDS`, `MAX_FILE_UPLOAD_BYTES`, `MAX_IMAGE_BYTES`, `MAX_STORED_FILE_BYTES`, `MAX_STORED_FILE_COUNT`, `MIN_FILE_EXPIRY_SECONDS`, `PUBLIC_BASE_URL`, `REQUEST_IMAGE_MAX_DIMENSION`<br>const 对象🟡: `catalogModelFields`, `deepSeekConfigFields`, `modelListingConfigFields` | `DeepSeekAdapter.prototype.stream`/`prepareCall` 是 DeepSeek 请求的真正出口；`requestModelListing`/`parseModelListing`/`resolveListedCatalog` 控制模型目录 | 🟢 |
| `dsh-llm-deepseek-account` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `Config`, `inject`, `name` | `apply` 注册账号型凭证 provider | 🟢 |
| `dsh-llm-deepseek-api-key` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `Config`, `inject`, `name` | `apply` 注册 API Key 型凭证 provider | 🟢 |
| `dsh-llm-pi-ai` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`, `supportedProtocols`<br>类🟢: `PiAiAdapter`<br>const🟡: `Config`, `inject`, `name` | `PiAiAdapter` + `apply` 注册第三方 provider；`supportedProtocols` 控制协议白名单 | 🟢 |
| `dsh-llm-pi-ai` | `./provider` ./lib/provider-row.js | 函数声明🟢: `apply`<br>const🟡: `Config`, `inject`, `name` | `PiAiAdapter` + `apply` 注册第三方 provider；`supportedProtocols` 控制协议白名单 | 🟢 |

**本域小计**：6 个包 / 143 个导出点 —— 函数声明🟢 74；类🟢 10；var/let🟢 2；const🟡 51；const 对象🟡 5；转发导出🔴 1

---

## 6 会话

| 包 | 入口（`exports` 子路径 + 文件） | 可包装导出点 | 包住它能控制什么 | 难度 |
| --- | --- | --- | --- | --- |
| `dsh-session` | `.（根）` ./lib/index.js | 函数声明🟢: `SessionId`, `SessionLogOffset`, `SessionSeq`, `adoptSessionEvent`, `assertSourceEventReferences`, `buildForkSeed`, `buildSessionHeader`, `checkSessionLog`, `decodeSeqRanges`, `deriveEventMessage`, `encodeSeqRanges`, `interruptedTurnClosers`, `isAppendSurfaceEvent`, `isReplacementSurfaceEvent`, `isSurfaceEligibleType`, `isSurfaceEvent`, `needsInheritedSeedMarker`, `snapshotSessionEvent`, `validateSessionEventData`, `validateSurfaceMetadata`<br>类🟢: `SessionForkError`, `ToolCallRecovery`<br>const🟡: `KNOWN_SESSION_EVENT_TYPES`, `MESSAGE_PROJECTION_EVENT_TYPES`, `SESSION_FORMAT_VERSION`, `TOOL_NOT_STARTED`, `TOOL_OUTCOME_UNKNOWN` | `SessionId`/`SessionSeq`/`SessionLogOffset` 品牌函数与事件校验/快照函数（`adoptSessionEvent`/`snapshotSessionEvent`/`validateSessionEventData`）控制会话事件数据合法性 | 🟢 |
| `dsh-session-format` | `.（根）` ./lib/index.js | 函数声明🟢: `createSessionFormatCatalog`, `createSessionFormatChain`, `defineSessionFormatMigration`, `inspectSessionFormatVersion`, `isSessionFormatJsonObject`, `parseSessionFormatLogFilename`, `sessionFormatCount`, `sessionFormatLogFilename`, `sessionFormatSafeInteger`, `sessionFormatVersion`, `snapshotSessionFormatHeader`, `snapshotSessionFormatJson`<br>类🟢: `SessionFormatError`, `SessionFormatEventCollector`, `SessionFormatUnsupportedMigrationError` | `createSessionFormatChain`/`defineSessionFormatMigration`/`inspectSessionFormatVersion` 控制格式迁移链装配 | 🟢 |
| `dsh-session-format-catalog` | `.（根）` ./lib/index.js | 函数声明🟢: `createSessionFormatCatalogWithChildren`<br>const🟡: `historicalSessionFormatCatalog`, `sessionFormatCatalog`<br>转发导出🔴: `SessionFormatUnsupportedMigrationError` | `createSessionFormatCatalogWithChildren` 控制格式目录装配；目录常量 `sessionFormatCatalog` 为 const | 🟢 |
| `dsh-session-format-v0-to-v1` | `.（根）` ./lib/index.js | 函数声明🟢: `assertReleasedArtifactRelationships`, `assertReleasedEventPayload`, `assertReleasedPayloadSemantics`, `assertReleasedSurfaceMetadata`, `assertReleasedV1Header`, `defineReleasedPayloadDisposition`, `isReleasedAssistantChunkRun`, `restoreReleasedV1Artifact`<br>const🟡: `RELEASED_V0_EVENT_DISPOSITIONS`, `RELEASED_V0_EVENT_TYPES`, `releasedV0SessionFormatCodec`, `releasedV1SessionFormatCodec`, `sessionFormatV0ToV1` | 各版本迁移的 `assert*`/`restore*` 与 `codec`/`sessionFormatV0ToV1` 常量控制旧日志迁移正确性 | 🟢 |
| `dsh-session-format-v1-to-v2` | `.（根）` ./lib/index.js | 函数声明🟢: `assertReleasedV2Header`, `restoreReleasedV2Artifact`<br>const🟡: `RELEASED_V2_EVENT_DISPOSITIONS`, `RELEASED_V2_EVENT_TYPES`, `releasedV2SessionFormatCodec`, `sessionFormatV1ToV2`<br>转发导出🔴: `releasedV1SessionFormatCodec` | 同上：v1→v2 迁移的断言与恢复函数 | 🟢 |
| `dsh-session-format-v2-to-v3` | `.（根）` ./lib/index.js | 函数声明🟢: `assertReleasedV3Header`, `assertV3EventAdmission`, `assertV3RowAdmission`, `restoreReleasedV3Artifact`<br>const🟡: `releasedV3SessionFormatCodec`, `sessionFormatV2ToV3`<br>转发导出🔴: `releasedV2SessionFormatCodec` | 同上：v2→v3 迁移的断言与恢复函数 | 🟢 |
| `dsh-session-format-v3-to-v4` | `.（根）` ./lib/index.js | 函数声明🟢: `assertReleasedV4Header`, `assertReleasedV4Relationships`, `assertV4RowAdmission`, `createSessionFormatV3ToV4`, `historicalChildCatalogSource`, `restoreReleasedV4Artifact`<br>const🟡: `RELEASED_V3_EVENT_TYPES`, `releasedV4SessionFormatCodec`, `sessionFormatV3ToV4`<br>转发导出🔴: `releasedV3SessionFormatCodec` | 同上：v3→v4 迁移的断言、`createSessionFormatV3ToV4` 与历史目录 | 🟢 |
| `dsh-session-log-deepseek` | `.（根）` ./lib/index.js | 函数声明🟢: `acceptedThrough`, `apply`<br>类🟢: `SessionLogDeepSeekService`<br>const🟡: `Config`, `inject`, `name` | `apply` + `SessionLogDeepSeekService`/`acceptedThrough` 控制会话日志上报 | 🟢 |
| `dsh-session-log-export` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`, `flushLiveSessionLog`, `formatSessionMarkdown`, `readSessionLogText`, `serializeSessionLog`, `sessionLogExportDeps`, `sessionLogZipEntries`, `sessionLogZipFilename`, `streamSessionLogZip`<br>const🟡: `Config`, `DEFAULT_SESSION_LOG_COMPRESSION_LEVEL`, `SESSION_LOG_EXPORT_PATH`, `SESSION_LOG_FILENAME`, `inject`, `name` | `serializeSessionLog`/`formatSessionMarkdown`/`streamSessionLogZip`/`readSessionLogText` 控制日志导出内容与格式 | 🟢 |
| `dsh-session-projection` | `.（根）` ./lib/index.js | 类🟢: `SessionProjectionRegistry`, `default` | `SessionProjectionRegistry` 控制投影注册——决定 UI/统计能看到什么 | 🟢 |
| `dsh-session-projection-cache` | `.（根）` ./lib/index.js | 类🟢: `SessionProjectionCache`, `default`<br>const🟡: `Config`, `checkpointIdentity`, `checkpointRecord`, `checkpointRow`, `projectionCacheDomainSpec` | `SessionProjectionCache` 控制投影缓存读写 | 🟢 |
| `dsh-session-query` | `.（根）` ./lib/index.js | 函数声明🟢: `SessionSearchCursor`, `assertSessionHeadersCompatible`, `buildSessionEventRecords`, `buildSessionEventSearchDocuments`, `compileSessionTextFilter`, `extractSessionEventText`, `filterSessionEventDocuments`, `filterSessionResults`, `materializeSessionEventResultFilters`, `materializeSessionResultFilters`, `readColdSessionLog`<br>类🟢: `SessionQueryEngine`, `default`, `SessionQueryError`<br>const🟡: `SESSION_QUERY_DEFAULT_PERSISTED_INSPECT_CONCURRENCY`, `SESSION_QUERY_DEFAULT_PREPARED_SESSION_CACHE_SIZE`, `SESSION_QUERY_READ_WINDOW_MAX` | `SessionQueryEngine` 原型（`filterSessions`/`listSessions`/`readEvent`/`readSurface`/`traceSession`）控制历史检索结果与轨迹 | 🟢 |
| `dsh-session-query-sqlite` | `.（根）` ./lib/index.js | 类🟢: `SqliteSessionQueryEngine`, `default`<br>const🟡: `SESSION_QUERY_SQLITE_APPLICATION_ID`, `SESSION_QUERY_SQLITE_DEFAULT_LIMIT`, `SESSION_QUERY_SQLITE_MAX_LIMIT`, `SESSION_QUERY_SQLITE_PATH_KEY`, `SESSION_QUERY_SQLITE_SCHEMA_VERSION`, `SESSION_QUERY_SQLITE_SNIPPET_CHARS` | `SqliteSessionQueryEngine` 控制 SQLite 检索实现 | 🟢 |
| `dsh-session-reference` | `.（根）` ./lib/index.js | 函数声明🟢: `decodeSessionReferenceUri`, `encodeSessionReferenceUri`, `formatSessionReferenceMention`, `parseSessionReferenceText`<br>类🟢: `SessionReferenceError`<br>var/let🟢: `SessionReferenceResolver`, `default`<br>const🟡: `DEFAULT_CANDIDATE_LIMIT`, `DEFAULT_MAX_REFERENCE_BYTES`, `MAX_REFERENCES`, `SESSION_REFERENCE_SCHEME` | `SessionReferenceResolver`（let IIFE）+ `parseSessionReferenceText`/`encodeSessionReferenceUri` 控制 `@会话` 引用解析 | 🟢 |
| `dsh-session-stats` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `inject`, `name` | `apply` 注册会话统计服务 | 🟢 |
| `dsh-session-telemetry` | `.（根）` ./lib/index.js | 类🟢: `SessionTelemetryBackend`, `SessionTelemetryCoordinator` | `SessionTelemetryCoordinator`/`SessionTelemetryBackend` 控制遥测分发 | 🟢 |
| `dsh-session-telemetry-otel` | `.（根）` ./lib/index.js | 类🟢: `OpenTelemetrySessionBackend`, `default`<br>var/let🟢: `SessionTelemetryMode`<br>const🟡: `Config`, `DEFAULT_SHUTDOWN_TIMEOUT_MILLIS`, `DEFAULT_TELEMETRY_MODE` | `OpenTelemetrySessionBackend` 控制 OTel 上报实现与停机超时 | 🟢 |
| `dsh-session-title` | `.（根）` ./lib/index.js | 函数声明🟢: `SessionTitleProviderId`, `fallbackSessionTitle`, `foldSessionTitle`, `normalizeSessionTitle`, `truncateTitleUtf8`<br>类🟢: `SessionTitleInvalidError`, `SessionTitleService`, `default`<br>const 对象🟡: `titleProjectionDefinition` | `SessionTitleService`（`runProvider`/`refresh`/`rename`/`onUserMessage`）控制标题生成与改名 | 🟢 |
| `dsh-session-title-llm` | `.（根）` ./lib/index.js | 函数声明🟢: `executeSessionTitleLlm`, `resolveSessionTitleLlmConfig`<br>const🟡: `SESSION_TITLE_TIMEOUT_CODE`, `SessionTitleLlmConfigSchema`<br>const 对象🟡: `SessionTitleLlmConfigFields` | `executeSessionTitleLlm` 是一次标题 LLM 调用的唯一入口；`resolveSessionTitleLlmConfig` 控制其配置 | 🟢 |
| `dsh-session-title-first-prompt-llm` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `Config`, `inject`, `name` | `apply` 注册「仅首条 prompt」标题策略 | 🟢 |
| `dsh-session-title-all-prompts-llm` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `Config`, `inject`, `name` | `apply` 注册「全量 prompt」标题策略 | 🟢 |
| `dsh-session-turn-outline` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `inject`, `name` | `apply` 注册回合大纲投影 | 🟢 |
| `dsh-session-auto-resume` | `.（根）` ./lib/index.js | var/let🟢: `default` | 默认导出 `SessionAutoResume`（let IIFE 产出）控制断线自动续跑 | 🟢 |
| `dsh-session-checkpoint-policy` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `inject`, `name` | `apply` 注册检查点策略；控制何时写检查点 | 🟢 |

**本域小计**：24 个包 / 189 个导出点 —— 函数声明🟢 91；类🟢 23；var/let🟢 4；const🟡 65；const 对象🟡 2；转发导出🔴 4

---

## 7 插件生命周期

| 包 | 入口（`exports` 子路径 + 文件） | 可包装导出点 | 包住它能控制什么 | 难度 |
| --- | --- | --- | --- | --- |
| `cordis` | `.（根）` ./lib/index.js | 函数声明🟢: `Inject`, `buildOuterStack`, `composeError`, `createCallable`, `getPropertyDescriptor`, `getTraceable`, `isBailed`, `isConstructor`, `isObject`, `joinPrototype`, `resolveConfig`, `withProps`<br>类🟢: `Context`, `CordisError`, `DisposableList`, `EventsService`, `Fiber`, `Logger`, `LoggerService`, `RegistryService`, `Service`, `ValidationError`<br>const🟡: `c16`, `c256`<br>const 对象🟡: `defaultFormatters`, `symbols` | `EventsService` 原型 `emit`/`serial`/`parallel`/`waterfall`/`bail` 是**所有 Cordis 事件的唯一通道**；`RegistryService` 的 `plugin`/`inject`/`resolve`/`intercept` 是插件注册与依赖解析；`Fiber` 的 `_execute`/`_reload`/`_unload`/`effect` 是插件生命周期 | 🟢 |
| `cordis-plugin-group` | `.（根）` ./lib/index.js | var/let🟢: `default` | 默认导出 Group 插件（`var default <- types_default`） | 🟢 |
| `cordis-plugin-include` | `.（根）` ./lib/index.js | 函数声明🟢: `applyEntryPatches`, `entryYamlErrorPosition`, `parseEntryYaml`, `stringifyEntryYaml`<br>类🟢: `ConfigFileError`, `Include`, `default` | `applyEntryPatches`/`parseEntryYaml`/`stringifyEntryYaml` 控制 cordis.yml 入口补丁与 YAML 读写 | 🟢 |
| `cordis-plugin-loader` | `.（根）` ./lib/index.js | 函数声明🟢: `formatIssue`, `formatIssues`, `formatLocation`, `interpolate`, `isJsExpr`, `relocate`, `validateOptions`<br>类🟢: `Entry`, `EntryGroup`, `EntryTree`, `EntryValidationError`, `GlobalRealm`, `Group`, `Loader`, `default`, `LocalRealm`, `ModuleNotFoundError`, `Realm`<br>var/let🟢: `ModuleLoader`<br>const🟡: `evaluate` | `Loader` 原型 `commit`/`locate`/`exit`/`unwrapExports` 控制插件加载与解析；`EntryTree`/`Group`/`Realm` 控制条目树；`evaluate` 是 const 求值器需定义点替换 | 🟢 |
| `cordis-plugin-timer` | `.（根）` ./lib/index.js | 类🟢: `TimerService`, `default` | `TimerService` 控制 setTimeout/setInterval 等定时器派发 | 🟢 |
| `dsh-plugin-manager` | `.（根）` ./lib/index.js | 函数声明🟢: `classifyInstallFailure`, `parseInstallSpec`, `pinnedGitOrigin`<br>类🟢: `InvalidInstallSpecError`, `PluginManagerError`<br>var/let🟢: `PluginManager`, `default` | `PluginManager`（let IIFE）的安装/卸载/检查控制插件管理；`parseInstallSpec`/`classifyInstallFailure` 控制安装来源与失败分类 | 🟢 |
| `dsh-plugin-detail` | `.（根）` ./lib/index.js | 函数声明🟢: `detailImage`, `detailImageResponse`, `encodePath`, `fetchBody`, `joinPath`, `languageChain`, `localFiles`, `markdownOf`, `npmFileSourceOrder`, `npmFiles`, `readPackageDocument`, `readmeByName`, `readmeName`<br>类🟢: `DetailFailure`<br>const🟡: `NPM_FILE_SOURCES`, `README_NAMES` | `readPackageDocument`/`fetchBody`/`npmFiles`/`markdownOf` 控制插件详情页取数（含网络抓取） | 🟢 |
| `dsh-plugin-market` | `.（根）` ./lib/index.js | 类🟢: `PluginMarketError`<br>var/let🟢: `default` | `PluginMarket`（let IIFE，默认导出）控制插件市场查询 | 🟢 |
| `dsh-plugin-market-index` | `.（根）` ./lib/index.js | 函数声明🟢: `marketInstallTarget`, `parseMarketIndex`<br>类🟢: `MarketIndexError`<br>const🟡: `MAX_INLINE_ICON_BYTES` | `parseMarketIndex`/`marketInstallTarget` 控制市场索引解析与安装目标解析 | 🟢 |
| `dsh-plugin-recommendations` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>var/let🟢: `PluginRecommendations`<br>const🟡: `inject`, `name` | `apply` + `PluginRecommendations`（let）控制插件推荐计算 | 🟢 |
| `dsh-plugin-package-inventory-deepseek` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `Config`, `inject`, `name` | `apply` 注册插件包清单服务 | 🟢 |

**本域小计**：11 个包 / 93 个导出点 —— 函数声明🟢 43；类🟢 31；var/let🟢 6；const🟡 11；const 对象🟡 2

---

## 8 子智能体

| 包 | 入口（`exports` 子路径 + 文件） | 可包装导出点 | 包住它能控制什么 | 难度 |
| --- | --- | --- | --- | --- |
| `dsh-subagent` | `.（根）` ./lib/index.js | 函数声明🟢: `SubagentRunId`, `appendDelegatedPolicyOverrides`, `applyChildComposition`, `assertPositiveFinite`, `assertSubagentMaxDepth`, `assertUsableCwd`, `captureDelegatedPolicyOverrides`, `childSessionMeta`, `delegationDepthOf`, `finalAssistantOutput`, `foldSubagentDescriptor`, `parentAgentOptionsForDelegation`, `resolveChildAgentOptions`, `resolveChildDepth`, `settleRunResult`, `snapshotSubagentDescriptor`, `subprocessRunHandle`<br>类🟢: `AssistantOutputFold`, `SubagentDepthError`, `SubagentError`<br>var/let🟢: `SubagentRuntime`, `default`<br>const🟡: `NO_START_CAPABILITIES`, `ROOT_AGENT_NAME`, `STRUCTURED_OUTPUT_TOOL`, `SUBAGENT_DESCRIPTOR_VERSION` | `SubagentRuntime`（let IIFE）：`prompt`/`sendMessage`/`listDescendants`/`interrupt`/`waitForTreeWork`/`resolveName` 是子智能体唯一调度面；`resolveChildAgentOptions`/`parentAgentOptionsForDelegation` 控制参数继承 | 🟢 |
| `dsh-subagent-fork-in-process` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `Config`, `inject`, `name` | `apply` 注册 fork 型子智能体 provider（上下文继承） | 🟢 |
| `dsh-subagent-spawn-in-process` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `Config`, `inject`, `name` | `apply` 注册 spawn 型子智能体 provider（全新上下文） | 🟢 |

**本域小计**：3 个包 / 34 个导出点 —— 函数声明🟢 19；类🟢 3；var/let🟢 2；const🟡 10

---

## 9 沙箱/文件

| 包 | 入口（`exports` 子路径 + 文件） | 可包装导出点 | 包住它能控制什么 | 难度 |
| --- | --- | --- | --- | --- |
| `dsh-sandbox` | `.（根）` ./lib/index.js | 函数声明🟢: `approveEscalation`, `canonicalPath`, `classifyRunnerFailure`, `escalationHintMarker`, `isRunnerSpawnFailure`, `matchesSignature`, `remoteSandboxPolicy`, `sandboxDenialMarker`, `sandboxPermissionsDescription`, `validateEscalationArgs`, `workspaceWritableRoots`, `writableRoots`<br>类🟢: `SandboxEscalationError`, `SandboxInvalidRootError`, `SandboxPreparationError`, `SandboxProvider`, `default`, `SandboxUnavailableError`<br>const🟡: `ESCALATION_TARGETS`, `SANDBOX_ESCALATION_ERROR_CODES`, `SANDBOX_PREPARATION_ERROR_CODES`, `SANDBOX_UNAVAILABLE`<br>const 对象🟡: `WIDER_MODES` | `SandboxProvider` 抽象 + `approveEscalation`/`writableRoots`/`workspaceWritableRoots`/`classifyRunnerFailure` 控制权限升级与可写根裁决 | 🟢 |
| `dsh-sandbox-local` | `.（根）` ./lib/index.js | 类🟢: `LocalSandboxProvider`, `default` | `LocalSandboxProvider.prototype.confine`/`materializeAclGrant`/`selectRunner`/`landlockLauncher`/`seatbeltExec` 控制本地沙箱落地实现 | 🟢 |
| `dsh-sandbox-policy` | `.（根）` ./lib/index.js | 函数声明🟢: `setSandboxMode`<br>类🟢: `SandboxPolicyService`, `default`<br>const🟡: `SANDBOX_MODES` | `SandboxPolicyService.resolve`/`registerWritableRoot`/`overrideOf`/`setSandboxMode` 控制沙箱模式与写根解析 | 🟢 |
| `dsh-sandbox-policy-git` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `inject`, `name` | `apply` 注册 git 写根策略 | 🟢 |
| `dsh-sandbox-windows-acl` | `.（根）` ./lib/index.js | 函数声明🟢: `assertTempRootOutsideWorkspace`, `isTempRootInsideWorkspace`, `registerAclDiagnosisSkill`, `tempWriteSid`, `workspaceWriteSid`<br>类🟢: `AclSandbox`, `AclWriteGrant`<br>const🟡: `ACL_DIAGNOSIS_SKILL` | `AclSandbox`/`AclWriteGrant` + `workspaceWriteSid`/`tempWriteSid`/`assertTempRootOutsideWorkspace` 控制 Windows ACL 授权判定 | 🟢 |
| `dsh-fs` | `.（根）` ./lib/index.js | 函数声明🟢: `FsTargetKey`, `FsVersion`, `fsErrorFromErrno`<br>类🟢: `FileSystem`, `default`, `FsError`<br>const🟡: `FS_ERROR_CODES` | `FileSystem` 抽象类 + `FsError`/`FsTargetKey`/`FsVersion`/`fsErrorFromErrno` 控制 FS 契约与版本/键语义 | 🟢 |
| `dsh-fs-env` | `.（根）` ./lib/index.js | 类🟢: `EnvironmentFiles` | `EnvironmentFiles` 控制 env 文件系统视图 | 🟢 |
| `dsh-fs-local` | `.（根）` ./lib/index.js | 类🟢: `LocalFileSystem`, `default` | `LocalFileSystem.prototype.readText`/`writeText`/`editText`/`patchText`/`readBytes`/`writeBytes`/`listDir`/`stat`/`withLock` 是本地文件 I/O 全量咽喉 | 🟢 |
| `dsh-fs-observation-policy` | `.（根）` ./lib/index.js | 函数声明🟢: `apply`<br>const🟡: `name` | `apply` 注册文件观察策略；控制哪些文件变更会产生观察事件 | 🟢 |
| `dsh-fs-patch` | `.（根）` ./lib/index.js | 函数声明🟢: `applyHunks`, `parsePatch`<br>类🟢: `PatchParseError` | `parsePatch`/`applyHunks` 控制补丁解析与应用（工具与沙箱共用的编辑原语） | 🟢 |
| `dsh-fs-sandbox` | `.（根）` ./lib/index.js | 类🟢: `SandboxedFileSystem`, `default` | `SandboxedFileSystem` 包装 FS 做沙箱裁决；包住它可观测/放宽/收紧所有文件访问 | 🟢 |

**本域小计**：11 个包 / 57 个导出点 —— 函数声明🟢 25；类🟢 21；const🟡 10；const 对象🟡 1

---

## 汇总统计

### 总览

| 域 | 包数 | 导出点 | 函数声明🟢 | 类🟢 | var/let🟢 | const🟡 | const 对象🟡 | 转发🔴 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 工具 | 31 | 224 | 83 | 31 | 0 | 108 | 0 | 2 |
| 2 步骤/循环 | 2 | 15 | 7 | 5 | 0 | 1 | 1 | 1 |
| 3 上下文/压缩 | 5 | 22 | 9 | 7 | 0 | 6 | 0 | 0 |
| 4 记忆/存储 | 12 | 83 | 33 | 31 | 0 | 19 | 0 | 0 |
| 5 模型层 | 6 | 143 | 74 | 10 | 2 | 51 | 5 | 1 |
| 6 会话 | 24 | 189 | 91 | 23 | 4 | 65 | 2 | 4 |
| 7 插件生命周期 | 11 | 93 | 43 | 31 | 6 | 11 | 2 | 0 |
| 8 子智能体 | 3 | 34 | 19 | 3 | 2 | 10 | 0 | 0 |
| 9 沙箱/文件 | 11 | 57 | 25 | 21 | 0 | 10 | 1 | 0 |
| **合计** | **105** | **860** | **384** | **162** | **14** | **281** | **11** | **8** |

### 难度分布

- 🟢 **可直接包装**（函数声明 + 类 + var/let 绑定）：**560** 个，占 65%
  - 其中函数声明（含 async/generator）：**384** 个
  - 其中类（class 声明 或 `var/let X = class {…}` / `let X = (() => …)()`）：**162** 个
  - 其中 var/let 非类绑定：**14** 个
- 🟡 **需定义点源码替换**（const 绑定，含 `Config`/Schema/投影对象/箭头函数值）：**292** 个，占 33%
- 🔴 **在本文件层不可行**（转发导出，须回到定义包）：**8** 个

### 分布特征（用于排期判断）

- **九域全部有 🟢 点**，没有任何一域必须先改源码才能动。
- 域 1（工具）的 🟡 占比最高（108/224 = 48%），因为 30 个 `dsh-tool-*` 插件包里 25 个各带一个 `const Config`（Schema），另有 `const name`/`const inject` 这类框架元数据——这些是「配置面/元数据」而不是「控制面」。
- 域 5（模型层）与域 6（会话）的 🟢 点最多（74 + 90 个函数声明），因为它们是纯逻辑包，压缩产物保留了函数声明形态。
- 域 7（插件生命周期）里 `cordis` 一个包就贡献了 12 个函数声明 + 10 个类，是**单位包密度最高**的控制面。
- 域 8（子智能体）只有 3 个包，但 `dsh-subagent` 一个包的 `SubagentRuntime` 就覆盖整个调度面。

---

## Top 10 优先包装点（含理由）

排序依据：**咽喉程度**（一次拦截覆盖多少行为）× **可包装性（全为 🟢）** × **证据强度**（是否已有源码/实测支撑）。

| # | 包装点 | 所在模块 | 形态 | 理由 |
| --- | --- | --- | --- | --- |
| 1 | `executeToolBatch` | `dsh-tools/lib/shared-*.js`（经 `./pipeline` 转发） | async 函数声明 | 所有工具批量执行的**唯一咽喉**：`ctx.tools.execute()` → `ToolsService.execute()` → `executeToolBatch`。包装它等于拦截整个工具执行管道（参数、并发、结果、异常全在手）。**已被 PoC 实测证明**（`CONTROL_WRAP=1` 下 before/after 双向拦截，返回值一致）。 |
| 2 | `ToolsService.prototype.execute` / `register` / `visible` / `guard` | `dsh-tools`（`lib/index.js` 中的 `var ToolsService = class`，第 425 行） | 类（原型方法） | 与 #1 同一咽喉的**上一级服务面**，且额外能改「工具清单与可见性」：`register` 可改写工具定义/Schema，`visible`/`get` 可隐藏工具，`guard` 可插入单调拒绝。比 #1 更适合做策略层（而非纯观测）。 |
| 3 | `ReactLoopAgent.prototype.step`（配套 `turn` / `prepareRequest` / `buildRequest`） | `dsh-agent-loop/lib/index.js`（**非导出**顶层 `var ReactLoopAgent = class`） | 类（原型方法），非导出但模块内可达 | **单步循环的全部语义**都在这里：发模型请求 → 收流 → 执行工具 → 写 session 事件（`session.append("step/start")`、`tool/result`、`step/end`）。是「步骤/循环」域唯一真正的控制点，而 `AgentLoop` 服务本身只做装配。非导出不影响可包装性——追加代码在其模块作用域内求值。 |
| 4 | `DeepSeekAdapter.prototype.stream`（配套 `prepareCall` / `resolveModel`） | `dsh-llm-deepseek`（`var DeepSeekAdapter = class extends LlmAdapter`） | 类（原型方法） | 模型请求的**真正出口**。包装 `stream` 即可改写出站 prompt/工具声明、改写/伪造流式回复、注入失败以做故障演练。`prepareCall` 则控制请求前的模型与凭证解析。控制力最直接、语义最明确。 |
| 5 | `LlmRuntime` + `LlmAdapter.prototype.resolveModel` / `listModels` / `providerInfo` | `dsh-llm`（`let LlmRuntime = (() => {…})()`；`var LlmAdapter = class`） | let 绑定 + 类 | provider 注册与路由的**唯一入口**（`registerAdapter`/`prepareRoutes`/`commitRoutes`）。与 #4 配合可同时覆盖「模型解析」与「模型请求」两层，且是跨 provider 的中立层（不绑定 DeepSeek 实现）。 |
| 6 | `EventsService.prototype.emit` / `serial` / `parallel` / `waterfall` / `bail` | `cordis`（`var EventsService = class`） | 类（原型方法） | **九大域的统一可观测面**：DSH 几乎全部跨组件通信都走 Cordis 事件（`session/event`、`tools/pre-execute` 等 waterfall 也在此汇聚）。5 个方法即可获得全域事件流的时间线与改写能力，投入产出比最高。 |
| 7 | `RegistryService.prototype.plugin` / `inject` / `resolve` / `intercept` + `Fiber.prototype._execute` / `_reload` / `_unload` | `cordis`（均为 `var X = class`） | 类（原型方法） | **插件生命周期**的注册、依赖解析与实际装载点。包装后可记录/改写每个插件的加载与卸载、注入失败、以及插件导出的服务替换。是本项目「不改 vendor 而改变行为」最贴合目标的一层。 |
| 8 | `SubagentRuntime.prototype.prompt` / `sendMessage` / `listDescendants` / `interrupt` / `waitForTreeWork` | `dsh-subagent`（`let SubagentRuntime = (() => {…})()`） | let 绑定（类） | 子智能体（含 Agent Teams）的**唯一调度面**。包装后可统一施加委派深度/权限策略、审计父子消息、改写子任务提示词、限制并发。配套 `resolveChildAgentOptions`/`parentAgentOptionsForDelegation` 控制参数继承。 |
| 9 | `SessionStore.prototype.prepare` / `flush` / `get` + `Session.prototype.append` | `dsh-session-store`（`var SessionStore = class`、`var Session = class`） | 类（原型方法） | 会话的**创建、装载与事件写入**点。所有记忆/审计/回放/投影的数据源都经此。包 `append` 可做事件级审计与篡改检测；包 `prepare` 可控制装载了哪些历史（直接影响上下文与计费）。 |
| 10 | `BasicCompactionEngine.prototype.compactIfNeeded` / `compactPressure` / `compactNow` / `summarize` | `dsh-compaction-basic`（`var BasicCompactionEngine = class`） | 类（原型方法） | 上下文压缩的**全部决策逻辑**（`dsh-compaction` 的 `CompactionEngine` 只是抽象基类，仅一个构造函数）。包装它可控制何时压缩、压多少、摘要如何生成——直接影响成本、上下文保真度与长会话可用性。 |

### 紧随其后（Top 11–15，同为 🟢）

| # | 包装点 | 所在模块 | 理由 |
| --- | --- | --- | --- |
| 11 | 30 个 `dsh-tool-*` 插件包 + `dsh-tools` 的 `apply` 家族（各包均导出 `function apply`） | 各 `dsh-tool-*`、`dsh-tools` | 每个包一个 `apply`＝该工具的存在性开关；包住即可整体禁用/替换某类工具（bash、fs、web、subagent…），是**最省力的策略开关** |
| 12 | `LocalFileSystem.prototype.readText` / `writeText` / `editText` / `patchText` / `readBytes` / `writeBytes` / `listDir` | `dsh-fs-local`（`var LocalFileSystem = class`） | 本地文件 I/O 全量咽喉，与 #15 沙箱策略直接联动（可证明「沙箱之外无人写盘」） |
| 13 | `JsonlSessionPersistence.prototype.persistBatch` / `persistHeader` / `create` | `dsh-session-persistence-jsonl`（`var JsonlSessionPersistence = class`） | 会话日志**真正落盘点**；可做落盘前脱敏、WAL 审计、崩溃一致性检查 |
| 14 | `LocalSpillStore.prototype.saveText` / `sweepSpillRoots` / `saveTextFile` | `dsh-spill-local`（`var LocalSpillStore = class` + `async function`） | 大输出落盘的唯一路径，决定「什么内容离开上下文、写到哪里」 |
| 15 | `SandboxPolicyService.prototype.resolve` / `registerWritableRoot` + `LocalSandboxProvider.prototype.confine` | `dsh-sandbox-policy`、`dsh-sandbox-local`（均为类） | 可写根与沙箱模式的集中裁决点，是权限面最干净的挂钩 |

---

## 不可行项及原因

### A. 转发导出（跨包 re-export）—— 🔴 在转发文件层不可行

这些名字在本包的导出块里出现，但它们的本地绑定来自 `import`。ESM 的导入绑定是**不可赋值**的，
因此在转发文件的尾部追加 `X = wrap(X)` 不会生效（严格模式直接抛 `TypeError: Assignment to constant variable` 类错误）。
**可行做法**：回到真正声明它的那个包，在那里包它的本地绑定（下表右列）。

| 包（转发文件） | 转发导出的名字 | 真正声明处 | 回到该处是否 🟢 |
| --- | --- | --- | --- |
| `dsh-agent-loop` | `DEFAULT_MAX_PARALLEL_TOOL_CALLS` | `@deepseek-ai/dsh-tools/pipeline`（`const`，见 `dsh-tools` 的 `lib/shared-*.js`） | 🟡（原本就是 const） |
| `dsh-llm` | `HarnessError` | `@deepseek-ai/dsh-error`（**不在本次九域范围内**，属基础错误包） | 需另立范围 |
| `dsh-session-format-catalog` | `SessionFormatUnsupportedMigrationError` | `@deepseek-ai/dsh-session-format`（`var … = class`） | 🟢 |
| `dsh-session-format-v1-to-v2` | `releasedV1SessionFormatCodec` | `@deepseek-ai/dsh-session-format-v0-to-v1` | 🟢 |
| `dsh-session-format-v2-to-v3` | `releasedV2SessionFormatCodec` | `@deepseek-ai/dsh-session-format-v1-to-v2` | 🟢 |
| `dsh-session-format-v3-to-v4` | `releasedV3SessionFormatCodec` | `@deepseek-ai/dsh-session-format-v2-to-v3` | 🟢 |
| `dsh-tool-fs-search` | `resolveRgPath` | `@deepseek-ai/dsh-util-ripgrep`（**不在九域范围内**） | 需另立范围 |
| `dsh-tool-registry-native` | `NativeToolRegistry` | `@deepseek-ai/dsh-tools/pipeline`（`var … = class`） | 🟢 |

### B. `const` 绑定（292 个）—— 🟡 可替换但不可「包装」

本 vendor 的 `const` 导出几乎全是**值而不是行为**，典型三类：

| 类别 | 例子（逐字取自源码） | 为什么不能包装 |
| --- | --- | --- |
| 插件 Schema 配置 | 30 个 `dsh-tool-*` 包中 25 个的 `const Config`；`dsh-llm-retry` 的 `Config`；`dsh-plugin-manager` 的 `Config` | 是 Schemastery 校验器对象，不是函数；只能整值替换配置默认值 |
| 常量/阈值 | `dsh-tool-fs-search` 的 `GREP_MAX_MATCHES`、`SEARCH_TIMEOUT_MS`；`dsh-llm-deepseek` 的 `DEFAULT_MAX_TOKENS`、`DEFAULT_IMAGE_OFFLOAD_BYTE_QUANTUM`；`dsh-session` 的 `SESSION_FORMAT_VERSION`；`dsh-tools` 的 `TOOL_ABORTED` | 表达式结果，尾部无法重赋值；改值＝把定义点源码换成别的表达式 |
| 投影/描述对象 | `dsh-agent` 的 `modelSelectionProjectionDefinition`、`dsh-session-title` 的 `titleProjectionDefinition`、`cordis` 的 `symbols`/`defaultFormatters` | 对象字面量，同上；且下游常在模块求值时即捕获引用，替换时机敏感 |

补充：`cordis-plugin-loader` 的 `evaluate` 是 `const evaluate = new Function("ctx", "expr", …)`（源码第 49 行），
属本类，只能定义点替换；而同包的 `interpolate`/`isJsExpr`/`relocate` 与 `cordis-plugin-include` 的 `parseEntryYaml` 都是
`function` 声明，可直接尾部追加。`dsh-tools` 的 `DEFAULT_MAX_PARALLEL_TOOL_CALLS = 10` 同样是 `const`，改值需定义点替换。

### C. 结构性不可行

| 项 | 原因 |
| --- | --- |
| `.node` native addon 与 CJS `require` 路径 | `module.registerHooks` 的 `load` 只覆盖 ESM 图；native addon 与 CJS 需要 `require` 钩子变体或其他工具。本 vendor 绝大多数是 ESM，但 `dsh` 自身有 native 组件与 `createRequire` 使用（如 `dsh-llm/lib/index.js` 首行 `import { createRequire } from 'node:module'`），这些路径不在 L2 覆盖内 |
| 压缩名 / 哈希文件名脆弱性 | 目标模块识别依赖源码内容（PoC 用 `async function executeToolBatch\s*\(`）。同一份代码被 rollup 重新压缩后（例如函数改成 `const f = async () => …`）匹配即失效；`shared-<hash>.js` 文件名每版本变化，不能按文件名定位 |
| 单 hooks 限制 | 一个线程只能有一组同步 hooks。若目标进程已自带 loader，`registerHooks` 抛错，`--import` 引导失效（`control/hook.mjs` 已捕获并打印失败，但无替代路径） |
| 闭包内局部符号 | 逻辑写在 IIFE/闭包里、非模块顶层时不可达。典型：`dsh-llm` 的 `LlmRuntime` 由 `let LlmRuntime = (() => { … })()` 产出——IIFE **内部**的局部函数无法从模块尾部访问，只能包它产出的类的原型方法 |
| 纯类型 subpath | 多数 `./types` 子路径（如 `dsh-agent/lib/types/types.js`）内容就是 `export {}`，没有运行时可包装点 |
| Symbol 常量以外的不可包装值 | `cordis` 的 `symbols`（Symbol 注册表）、`c16`/`c256` 等常量，无行为可拦 |
| getter / setter / static 方法 | 原型方法 patch 需要 `Object.getOwnPropertyDescriptor` 区分数据属性与访问器；本盘点未逐个核对哪些类方法是 `get x()`，实施时需按描述符处理（属实现细节风险，非语义不可行） |

### D. 只可观测、不可安全改写的点（建议只读）

- `dsh-session` 的 `validateSessionEventData`/`validateSurfaceMetadata`/`assertSourceEventReferences`：改写会破坏日志自洽性，只适合记录拒绝原因。
- `dsh-session-persistence` 的 `validateStoredEvents`/`assertContiguous`：同上，改写＝伪造一致性。
- `dsh-tools` 的 `validateArgs`/`validateJsonSchemaValue`：放宽会让模型参数非法化，适合观测而非放行。

---

## 附录 A：复现命令（未运行任何 DSH 进程）

以下命令**只读 vendor 源码**，不启动 DSH：

```bash
cd /home/sfghhb/work/dsh-ago/vendor-current/node_modules/@deepseek-ai

# 1) 逐个包的入口与 exports 子路径
python3 - <<'EOF'
import json,glob,os
for pj in sorted(glob.glob('*/package.json')):
    d=json.load(open(pj))
    if not d['name'].startswith(('@deepseek-ai/dsh','@deepseek-ai/cordis')): continue
    print(d['name'], '->', json.dumps(d.get('exports', d.get('main')), ensure_ascii=False)[:200])
EOF

# 2) 看某包入口的真实导出块（rollup 产物在文件末尾）
grep -n '^export {' dsh-tools/lib/index.js | tail -1
tail -c 400 dsh-tools/lib/shared-*.js

# 3) 区分「定义模块」与「转发文件」
wc -l dsh-tools/lib/pipeline.js          # 3 行，纯 re-export
grep -n '^async function executeToolBatch' dsh-tools/lib/shared-*.js   # 真正定义处

# 4) 类与原型方法（可包装点）
grep -n '^var ToolsService = class' dsh-tools/lib/index.js   # 第 425 行
grep -n '^var BasicCompactionEngine = class' dsh-compaction-basic/lib/index.js

# 5) 非导出但可包装的顶层类
grep -n '^var ReactLoopAgent = class' dsh-agent-loop/lib/index.js

# 6) 未被 package.json exports 暴露的内联声明模块
grep -n '^export function\|^export class\|^export const' dsh-llm/lib/types/assistant-stream.js
```

---

## 附录 B：可包装但**不在包 exports 里**的关键点

由于追加代码在**目标模块自己的作用域**内求值，下面这些「模块级但非包导出」的绑定同样可包装，
只需按「包名 + 源码内容」定位到那个模块。它们往往比导出面更接近咽喉：

| 模块 | 非导出顶层绑定（逐字取自源码） | 控制什么 |
| --- | --- | --- |
| `dsh-agent-loop/lib/index.js` | `var ReactLoopAgent = class`（方法 `turn` / `step` / `prepareRequest` / `buildRequest` / `kick` / `preStep`） | 单步与单回合循环的全部语义（Top 10 第 3 位） |
| `dsh-agent-loop/lib/index.js` | `var AssistantStreamAttempt = class`、`var RuntimeContextProjection = class`、`var ReactLoopInbox = class`、`var FactoryOwnership = class` | 流式尝试、上下文投影、收件箱、工厂归属 |
| `dsh-tools/lib/index.js` | `var ToolLayer = class`、`var GuardLayer = class`、`var ToolsService = class`（第 383/412/425 行） | 工具分层与守卫层的内部实现 |
| `dsh-subagent/lib/types/manager.js` | `export default SubagentManager`（该文件不在包 exports 内，由 `types/index.js` 内部引用） | 子智能体管理器（若需更细粒度调度控制） |
| `dsh-llm/lib/types/index.js` | `class LlmAdapter`、`let LlmRuntime`（内联模块版本，与 `lib/index.js` 压缩副本对应） | 模型适配器与运行时（同一逻辑的另一份声明） |
| `dsh-llm-deepseek/lib/index.js` | `async function* parseSse`、`async function* translate`、`function* imageRefs` | SSE 解析、流式翻译、图片引用提取——响应侧最细粒度改写点 |
| `dsh-fs-local/lib/index.js` | `async function* streamWholeText` | 大文件流式读取 |
| `dsh-session-format-v0-to-v1/lib/index.js` | `function* expandAssistantChunkRun` | 旧格式 assistant 流展开 |
| `dsh-session-persistence-jsonl/lib/index.js` | `async function* encodeMigrationRows` | 迁移行编码 |
| `dsh-tool-session-query/lib/index.js` | `function* visitDescendants` | 会话后代遍历 |

（上表只列本盘点覆盖的 105 个包中**已核对到确切行号/源码文本**的项；这些绑定的全量计数见《汇总统计》。）

---

## 附录 C：口径与已知不确定项（诚实声明）

1. **「可包装」是静态判定。** 本文只验证了「绑定的可变性 + 定义模块可达」，**没有**实际注入并运行 DSH
   （任务硬性要求：不启动任何 DSH 进程）。唯一有运行时证据的是 `executeToolBatch`（PoC 已实测，见 `docs/MODULE-HOOK.md` §6.2）。
2. **`class` 声明与 `let` 绑定的重赋值是语言层面合法**，但对**下游已捕获的引用**无效：
   若某模块在求值时执行 `const f = C.prototype.m` 或把类存进 Map，之后替换 `C.prototype.m` 不会影响那份快照。
   本盘点未逐个追踪此类捕获（需要跨模块数据流分析）。
3. **同一逻辑可能存在两份声明**：rollup 产物让 `lib/index.js` 内联了一份，同时 `lib/types/*.js` 又保留了未压缩的一份。
   两边都得包，否则可能只拦住其中一条路径。典型：`dsh-llm`（`lib/index.js` 与 `lib/types/index.js` 都声明 `LlmAdapter`/`LlmRuntime`）。
4. **方法名取自源码文本匹配**（`^\t名字(` 等缩进枚举），对类内嵌套的私有辅助方法可能漏计；
   本文列出的方法名均可在对应文件中直接 grep 到，未列出的不等于不存在。
5. **未覆盖的域外依赖**：`dsh-error`、`dsh-util-ripgrep`、`dsh-app-boot` 等被九域引用但不在九域内的包，
   其可包装点未纳入本盘点（`dsh-agent-loop` 与 `dsh-tool-fs-search` 的转发导出项即为实例）。
6. **数字口径**：导出点按「包 + 子路径 + 导出名」去重计数（同一名字经不同子路径导出会各计一次，如 `dsh-tool-subagent` 的 `default`）。
   105 个包 / 308 个 `lib/**.js` 模块 / 860 个导出点。

