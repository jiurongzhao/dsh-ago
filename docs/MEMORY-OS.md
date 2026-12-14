# MEMORY-OS 设计（RaptorMemory.kt）

> 借鉴 RAPTOR / MemGPT-Letta / HippoRAG / Graphiti-Zep / Generative Agents / A-MEM。
> 实现：`app/src/main/java/com/dshago/RaptorMemory.kt`（纯 Kotlin，无 Android 依赖）。

## 1. 借鉴点与取舍

| 方案 | 借鉴点 | 本实现取舍 |
| --- | --- | --- |
| RAPTOR | 递归摘要成树，检索时沿树定位 | 相邻 `clusterSize` 分组 + 摘要 + Jaccard 去重 |
| MemGPT/Letta | core/recall/archival 分层 + pageIn/pageOut | 同名三层 + 分数淘汰 |
| HippoRAG | 图谱关联 | 双时态 fact 图（subject-predicate 历史保留） |
| Graphiti/Zep | 时效边、历史不删 | 旧边置 `validTo`，不物理删除 |
| Generative Agents | 近因+重要性+相关度打分 | `0.4*recency + 0.3*importance + 0.3*similarity` |
| A-MEM | 动态记忆取舍 | `dedupe()` 近似合并、`pageOut` 淘汰 |

## 2. 数据结构

- `Node(id, level, parentId, children, text, tokens, score, createdAt)`：摘要树节点。
- 树：叶子=消息，父节点=相邻簇摘要；`parentId` 链供祖先路径回溯。
- `MemoryOs`：`core`（常驻 Map）、`recall`（近期列表）、`archival`（`List<Node>`）、`facts`（双时态边）。

## 3. 关键算法

- **buildTree**：叶子→按 `clusterSize` 相邻分组→簇内 Jaccard>0.8 合并→`summarize` 生成父节点→直到根或 `maxLevel`。
- **retrieve**：词袋（字符 unigram+bigram）余弦，可注入 `embed` 回调；返回 top-k 节点及其祖先路径。
- **score(node,query,now)**：`0.4*exp(-age/6h) + 0.3*importance + 0.3*similarity`。
- **addFact**：同 subject+predicate 的开放边置 `validTo=now`（保留历史，双时态）。
- **dedupe**：Jaccard>0.8 合并近似记忆；**pageOut**：淘汰最低分。
- **toJson/fromJson**：手写 JSON，规避 `org.json`。

## 4. Kotlin API

```kotlin
val tree = RaptorMemory.buildTree(messages)                 // 建树
val hits = RaptorMemory.retrieve(tree, "AURORA-7731", 3)    // 检索+祖先路径
val s = RaptorMemory.toJson(tree); RaptorMemory.fromJson(s) // 持久化

val os = MemoryOs()
os.addFact("budget","limit","5 dollars", from)              // 双时态写入
os.pageIn("port 18091", 3)                                   // 合并文本
os.pageOut(10); os.dedupe()
```

## 5. 集成建议（留给 root）

- 网关压缩：把全量对话 `buildTree` 成摘要树，按预算只注入 `retrieve` 的 top-k 节点文本（见 `scripts/raptor-eval.mjs` 的 token 节省表）。
- agent 记忆调用：`pageIn(query,k)` 作为工具供 agent 拉取；`addFact` 落知识；`pageOut/dedupe` 做维护。
- 序列化走 `toJson/fromJson` 落盘，避免 Android `org.json`。

## 6. 评测（20 轮历史，早期埋 3 个事实）

| Method | Fact recall | Token | Savings |
| --- | --- | --- | --- |
| Full context (20 rounds) | 3/3 | 267 | - |
| Tree retrieve top-1 | 3/3 | 25 | 91% |
| Tree retrieve top-2 | 3/3 | 84 | 69% |
| Tree retrieve top-3 | 3/3 | 120 | 55% |

## 7. 局限

- 摘要节点用字符 bigram 余弦，语义相近词不同形时召回弱（需注入 embed）。
- Jaccard 0.8 阈值固定，未自适应；`maxLevel=3` 下超长历史仍可能多层。
- 双时态仅做 valid 时间 + 系统时间，未做约束校验/版本分支。
- `core/recall` 常驻内存，未分页到磁盘（可接 `toJson`）。
- 无并发锁；单线程 agent 场景够用。
