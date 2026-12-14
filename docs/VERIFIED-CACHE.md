# 已验证语义缓存（Verified Semantic Cache）

## 背景与动机

`LlmGateway` 的缓存此前用「MinHash + LSH + Jaccard 估计」做近似命中，再在候选里做
embedding 余弦相似度（阈值 0.92）。这带来了一个风险：两个语义相近但**极性相反**的请求
会被误判为命中。例如：

- 「请把自动转发**启用**」 与 「请把自动转发**禁用**」
- 「**打开**蓝牙」 与 「**关闭**蓝牙」
- 「**允许**摄像头权限」 与 「**禁止**摄像头权限」

这类请求 embedding 余弦相似度极高，却要求完全相反的动作；一旦命中错误缓存，会直接产生
错误控制指令。本改造在近似命中与语义命中前都加入**极性签名**校验，并把单阈值判据升级为
**top1/top2 + margin** 判据，只放行「明确、无歧义」的语义命中。

## 机制

### 极性签名 `polaritySig(text)`

对请求文本提取一个可比较的签名字符串，包含：

- `p`：正向极性词出现次数（启用/开启/打开/允许/增加/加/是/对）
- `n`：负向极性词出现次数（禁用/关闭/关掉/禁止/停用/删除/删/减/否/不/别/勿/未/没）
- `num`：文本中出现的全部数字（排序）
- `tok`：反引号 / 双引号 / 单引号内的字面量，以及长度 ≥3 的英文/数字/路径 token（排序）

`启用 xxx` 与 `禁用 xxx` 的 `p`/`n` 不同，签名必然不等，因此不会命中。

### 命中判据

1. **LSH/Jaccard 近似命中**：`jaccardEstimate ≥ threshold` 时，额外要求
   `polaritySig(text) == polaritySig(candidate.text)`；否则计入 `cacheSemanticRejected`
   并跳过该候选。
2. **已验证语义命中**：对全部带 `text` 的缓存条目计算余弦相似度，取 top1/top2：
   - `top1 ≥ semanticMinSim`
   - `top1 - top2 ≥ semanticMargin`
   - 且（开启 `semanticVerify` 时）`polaritySig(text) == polaritySig(top1.text)`
   三者同时满足才放行；否则计 `cacheSemanticRejected`。

## 配置项

| 字段 | 默认值 | 范围 | 说明 |
|------|--------|------|------|
| `semanticVerify` | `true` | bool | 是否启用极性签名校验（false 即回滚为纯相似度） |
| `semanticMinSim` | `0.92` | 0.5–1.0 | top1 最低余弦相似度 |
| `semanticMargin` | `0.04` | 0.0–0.5 | top1 与 top2 的最小差距 |

通过 `POST /llm/config` 下发：

```json
{"semanticVerify": true, "semanticMinSim": 0.92, "semanticMargin": 0.04}
```

回滚（关闭极性校验，退化为纯相似度命中）：

```json
{"semanticVerify": false}
```

配置会随 `saveConfig` 持久化（`cfg.semanticVerify` / `cfg.semanticMinSim` /
`cfg.semanticMargin`），重启后由 `loadConfig` 恢复。

## 观测与验收

- `GET /llm/gateway/health` 新增字段：`semanticVerify`、`semanticMinSim`、
  `semanticMargin`、`cacheSemanticHits`、`cacheSemanticRejected`。
- `GET /llm/gateway/cache/probe?text=<urlencoded>` 返回某文本对当前缓存的 top1/top2、
  margin、极性签名、`wouldHit` 与候选 key，便于离线验证判据。

验收步骤：

```bash
# 1) 配置语义校验参数
curl -X POST http://<host>/llm/config -d '{"semanticVerify":true,"semanticMinSim":0.92,"semanticMargin":0.04}'

# 2) 触发一次请求写入缓存后，探测相似但极性相反的文本
curl 'http://<host>/llm/gateway/cache/probe?text=%E7%A6%81%E7%94%A8%20%E8%87%AA%E5%8A%A8%E8%BD%AC%E5%8F%91'

# 3) 查看计数器
curl http://<host>/llm/gateway/health
```

预期：极性相反的请求 `wouldHit=false`，`cacheSemanticRejected` 增加；同极性且语义相近的
请求 `wouldHit=true`，`cacheSemanticHits` 增加。
