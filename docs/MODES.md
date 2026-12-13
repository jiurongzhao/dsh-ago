# 会话模式规范（v2）：短会话 / 长会话

> 目标：用最简单的规则覆盖 90% 场景——短会话不折腾，长会话自动省 token 且保事实。

## 判定规则（网关自动）

```
长会话 ⇔ 任一条件成立：
  · 消息条数   > longSessionMsgs   （默认 8）
  · 总字符数   > longSessionChars  （默认 2000）
  · 会话累计   ≥ longSessionTokens （默认 4000，按 session 记账）
否则 = 短会话
```

优先级（显式配置覆盖自动判定）：`contextMode=direct` 强制短；`scp/rule/local/cloud/hybrid` 强制长。

## 短会话模式

| 项 | 策略 |
|---|---|
| 上下文 | **原样直发**（不改写、不压缩） |
| 缓存 | 精确缓存 + 键规范化（标点/空白/大小写差异也命中） |
| 计划 | 若有共享计划则注入（≤8 条，token 开销约 17/条） |
| 预算 | 正常记账；令牌桶限速生效 |
| 目标 | 延迟最低、行为可预测 |

## 长会话模式

| 项 | 策略 |
|---|---|
| 引擎选择 | 默认 **cloud**（map-reduce 摘要，最省 token）；本地可用时可选 **local**（LLMLingua 式）；离线/预算耗尽回退 **rule**（TextRank+MMR） |
| 上下文 | 压缩包 = 系统 + 事实表 + 摘要 + 当前任务（稳定前缀利于云端缓存） |
| 计划 | 始终注入（6h 半衰、去重、top-8） |
| 预算自适应 | `savingMode` → cloud 摘要；`exhausted` → local（若运行）否则 rule，**不发云请求** |
| 缓存 | 同上 + 负缓存（避免重复失败） |

## 真机对比（15 条历史）

| 模式/引擎 | prompt_tokens | 耗时 | 事实保留 |
|---|---|---|---|
| short（直发） | ~700 | 0.3 s | ✓ |
| long-cloud | **119** | 0.63 s | ✓ |
| long-rule | 358 | 0.29 s | ✓ |

## 配置项

```
POST /llm/config {
  "longSessionMsgs": 8, "longSessionChars": 2000, "longSessionTokens": 4000,
  "contextMode": "auto",            // auto|direct|scp|rule|local|cloud|hybrid
  "contextTargetChars": 900,        // 长会话压缩目标
  "tokensPerMin": 0,                // 令牌桶限速（0=不限）
}
```
