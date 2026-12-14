# Sentinel + Bandit：自适应路由与安全门控

## 1. 借鉴
- **RouteLLM**：用轻量路由器在强/弱模型间分流，阈值在成本-质量曲线上滑动。
- **Hybrid LLM**：小模型先答、大模型兜底，路由器按置信度升级。
- **FrugalGPT**：级联 + 评分器，按预算/质量约束选择最便宜的可用模型。
- **AutoMix**：以上下文带为单元做「云-边」两级路由，混合上下文。
- **Conformal prediction**：用非一致性分数分位数给出统计保证的放行集合。
- **SLM-as-guard**：小模型做提示注入/工具调用护栏，拦截成本远低于大模型。

## 2. 算法
- **LinUCB（上置信界）**：每臂维护 `A = Σx xᵀ + I`、`b = Σr x`，`θ = A⁻¹b`，
  选择 `θᵀx + α·√(xᵀA⁻¹x)` 最大者；手写高斯消元求逆，零依赖。
  Thompson 采样（对协方差采样 θ）可作为其贝叶斯替身，未在本次实现。
- **Conformal 门控**：滑动窗口存最近 N 次错误，`quantile()` 取排序后第
  `ceil((N+1)(1-α))` 位；`allow(score) = score ≤ quantile() 且累计错误 < maxErrors`。
- **EWMA**：对质量/成本做指数加权滑动平均，平滑噪声（可与 LinUCB 奖励结合）。

## 3. Kotlin API（`app/src/main/java/com/dshago/AdaptiveRouter.kt`）
```kotlin
val router = AdaptiveRouter.LinUcb(listOf("cloud-direct","cloud-compress","local-first"), 4)
val arm = router.select(doubleArrayOf(0.5, 0.2, 0.1, 0.9))
router.update(ctx, arm, reward); router.reset()
router.toJson()  // 持久化；router.fromJson(json) 恢复

val gate = AdaptiveRouter.ConformalGate(window = 100, alpha = 0.1, maxErrors = 5)
gate.observe(error); if (gate.allow(score)) { /* 放行 */ }

val risk = AdaptiveRouter.Sentinel.classifyCommand("rm -rf /")   // Risk(blocked=true, ...)
AdaptiveRouter.Sentinel.detectInjection(prompt)                   // Boolean
AdaptiveRouter.Sentinel.extractFacts(answer)                      // List<String>
AdaptiveRouter.Sentinel.verifyFacts(answer, expected)             // FactsScore(hit,total,ratio)
```

## 4. 接入 LlmGateway 建议
`routeImpl` 决策前先问 LinUCB，tool 执行前过 Sentinel：
```kotlin
// routeImpl 入口（决策前）
val ctx = doubleArrayOf(tokens, complexity, localAvail, lateness)
val arm = linUcb.select(ctx)                 // cloud-direct / cloud-compress / local-first
val risk = AdaptiveRouter.Sentinel.classifyCommand(prompt)
if (risk.blocked) return deny(risk.reason)   // 危险命令直接拒绝

// tool 执行前（Sentinel 兜底）
if (AdaptiveRouter.Sentinel.detectInjection(rawToolInput)) return deny("疑似注入")
if (AdaptiveRouter.Sentinel.classifyCommand(toolCmd).blocked) return deny("危险命令")
// 执行成功后：linUcb.update(ctx, arm, reward)；gate.observe(failed)
```

## 5. 评测（离线 200 任务，见 scripts/sentinel-bandit-eval.mjs）
| 指标 | 预期结论 |
| --- | --- |
| 平均质量 | LinUCB ≈ cloud-direct（学习到高质臂） |
| 平均成本 | LinUCB 显著低于固定云端，略高于纯 local-first |
| 净奖励 quality-0.3·cost | LinUCB 最高 |
| 注入拦截率 | ≈100%（10/10） |
| 正常误伤率 | 0%（10/10） |

## 6. 局限
- LinUCB 用 0/1 布尔窗，conformal 分位数粒度粗；建议改成连续非一致性分数。
- 规则式 Sentinel 靠关键词，可被编码/混淆绕过，需接 SLM 护栏 + 白名单。
- 离线模拟的潜参数固定，未覆盖真实网络抖动与模型异构延迟。
- 冷启动前 k 步需探索；`alpha` 与 `COST_WEIGHT` 需在线调参。
