# Context Curator

借鉴业界 KV/前缀缓存方案，为 DSH agent 提供**离线、零依赖**的上下文缓存优化库。

## 借鉴

- **Manus**：长上下文任务中维护稳定上下文结构，减少重复注入。
- **SGLang RadixAttention**：用 radix tree 组织请求前缀，复用最长公共前缀的 KV 缓存。
- **Prompt Cache / KV Cache**：前缀不变即可命中缓存，节省重复编码。
- **Lost in the Middle**：模型对头尾注意力最强，关键任务应放在末尾而非中间。

## 数据结构

- **RadixTree**：按字符组织的压缩前缀树，存储已见文本，支持 `longestPrefix` 求最长命中前缀。
- **LRU**：按插入顺序记录节点，`evictLRU(maxNodes)` 淘汰最久未用的叶子，控制内存。

## API

| 导出 | 说明 |
|---|---|
| `RadixTree` | `insert(text)` / `longestPrefix(text)→int` / `hitRate(texts)` / `evictLRU(maxNodes)` |
| `stablePrefixCheck(prev, cur)` | 比较 system 拼接 + 首条 user 前 N 字符的哈希，返回 `{stable, prefixChars, changedAt}` |
| `cacheAwareOrder(messages)` | 稳定前缀放前、user 任务放尾，返回新数组（不修改入参，幂等） |
| `estimateSavings(texts)` | 用 RadixTree 连续请求估算可省略 token（字符/4） |

## 接入 DSH agent 步骤（由 root 后续接线）

1. 将本插件加入 profile（`cordis.patch.yml` 已声明 bundle patch）。
2. 在 agent 组装上下文处引入 `cacheAwareOrder` 与 `stablePrefixCheck`。
3. 每轮构建消息时：先 `stablePrefixCheck` 判定前缀是否变化，再 `cacheAwareOrder` 排序。
4. 用 `estimateSavings` 记录指标，供观测与调参。
5. 未接线：本库为纯函数，接入点在 `apps/` 或 agent runtime，由 root 决定。

## 指标

- 命中率 `hitRate().ratio`（覆盖字符 / 总字符）。
- 节省 token：`estimateSavings().estimatedTokens`。
- 前缀变化点：`stablePrefixCheck().changedAt`。

## 局限

- 字符级（code unit）近似，非精确 tokenizer 分片。
- token 按 `字符/4` 估算，中文/多字节会有偏差。
- LRU 剪枝为惰性近似实现，极端负载下内存控制精度有限。
- 前缀稳定判定仅覆盖 system + 首条 user 头，工具消息等未纳入哈希。
