# TOOL-RAG：离线工具检索 + 工具调用 DAG 规划

零依赖、离线可跑的 Tool Retrieval-Augmented Generation 与工具调用编排模块。
包名 `@dshago/dshago-tool-rag`，位于 `plugin/dshago-tool-rag/`。

## 借鉴

- **Gorilla / ToolLLM**：用检索替代全量工具列表，降低 LLM 上下文与选错率。
- **RAG-MCP**：工具即文档，按描述做稀疏检索，注入 top-k 元数据。
- **LLMCompiler**：把工具调用抽象成 DAG，同层并行、依赖串行。

## 检索：BM25 + RRF

- 分词：英文小写词（`[a-z0-9_]+`）+ 中文 bigram。
- BM25（k1=1.5, b=0.75）倒排索引，`{name, description, schema?}` 合成文档。
- 多路可扩展 RRF：对 BM25/向量/规则分做倒数融合取 top-k（当前默认仅 BM25）。

## DAG 拓扑

依赖 = 显式 `dependsOn` ∪ 资源写后读冲突（`args` 里 `path/url/file` 等键，
或形如 `/…`、`https://…` 的值；写者工具名命中 write 类动词）。Kahn 分层：
同层无依赖可并行，`hasCycle` 标记环。

## API

```js
import { toolIndex, selectTools, planDag } from '@dshago/dshago-tool-rag';

const idx = toolIndex([{ name: 'bash/ls', description: '运行 shell 命令查看目录' }]);
selectTools('运行 ls 查看目录', idx, 3); // → [{name:'bash/ls', score}]

planDag([
  { id: 'A', name: 'readFile', args: { path: '/x' } },
  { id: 'B', name: 'writeFile', args: { path: '/x' } },
]);
// → { layers: [['B'], ['A']], order: ['B', 'A'], hasCycle: false }
```

## 接入 DSH 工具链（接线留 root）

1. 在工具目录旁注册 `toolIndex`，为每个 tool 提供 `name/description/schema`。
2. Agent 规划前调 `selectTools(task, idx, 3)`，只把 top-3 的 schema 注入上下文。
3. 解析工具调用列表后调 `planDag(calls)` 得到分层执行计划。
4. `root` 负责把该模块挂到 DSH 的 tool registry 与 agent 规划管线（TODO）。
5. 用 `cordis.patch.yml` 的 `insert` 注册插件 id，待 root 填充实现段。

## 指标

- 命中率：`命中任务数 / 任务总数`（top-k 内含目标工具）。
- token 节省：`1 - k / 工具总数`，10 工具 k=3 约省 70%（每工具约 120 token）。

## 局限

- 纯 BM25 无语义泛化；同义词、跨语言需向量检索 + RRF。
- 资源依赖仅启发式匹配路径/URL 键值，动态或别名资源会漏判。
- 写者判定依赖工具名动词，自定义命名可能误判；建议显式 `dependsOn` 兜底。
- 小工具集检索收益有限，更适合 50+ 工具场景。
