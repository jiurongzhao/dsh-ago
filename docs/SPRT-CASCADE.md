# SPRT 级联 + 预算 pacing（Wave3 ⑯）

## 借鉴
- Hybrid LLM / FrugalGPT：级联（cascade）结构，先便宜本地、不足再升级云端，省成本。
- AutoMix：小模型置信度门控决定路由到大模型。
- Wald SPRT：序贯概率比检验，用最少样本在可控 α/β 误差下判定本地是否可信。
- 预算 pacing：在线背包（Online Knapsack）+ PID 控制器（含 EWMA/CUSUM 思想）节流消耗速率。

## 算法
### SPRT（Wald 序贯概率比检验）
H0：本地正确率 = p0；H1：本地正确率 = p1（p0 < p1）。每次观测后累加对数似然比 llr：
- 成功：`+ln(p1/p0)`
- 失败：`+ln((1-p1)/(1-p0))`

阈值 `A = ln((1-β)/α)`、`B = ln(β/(1-α))`；`llr ≥ A → ACCEPT_LOCAL`；`llr ≤ B → ESCALATE`；否则 `CONTINUE`。

### 预算 pacing（PID）
无量纲超支误差 `e = max((actualRate−target)/target, (target−allowedRate)/target)`；
修正 `correction = kp·e + ki·∫e dt + kd·de/dt`；节流因子 `throttle = clamp(1 − correction, 0, 1)`；积分项 clamp 防积分饱和。

### 在线背包
按 `value/cost` 密度贪心；动态门槛 `threshold = 1/(1 + remainingRatio)`（剩余容量越少门槛越高、越保守）。

## Kotlin API（app/src/main/java/com/dshago/SprtCascade.kt）
- `enum Decision { ACCEPT_LOCAL, ESCALATE, CONTINUE }`
- `class Sprt(p0, p1, alpha=0.05, beta=0.1)`：`update(success): Decision`；`reset()`；`logLikelihoodRatio`
- `class BudgetPacer(targetRatePerMin, budgetTotal, kp=1.0, ki=0.05, kd=0.1)`：`throttle(nowMs, spent): Double(0..1)`；`observe(tokensUsd, nowMs)`
- `class OnlineKnapsack(capacity)`：`Item(value, cost, id)`；`consider(item): Boolean`；`remaining()`；`usedCapacity()`
- `data class CascadeDecision(action, reason)`
- `class Cascade(localCall?, cloudCall?, spr, verifier?, localCostUsd=0.0, cloudCostUsd=1.0)`：`run(prompt): String`；`localCount()`/`escalationCount()`/`totalSaved()`/`totalSpent()`/`stats()`

## 接入 DSH agent 步骤（由 root 后续接线）
`LlmGateway.routeImpl` 建议片段（未读 LlmGateway.kt，仅给接线思路）：
```kotlin
// 决策前：预算 pacing + 在线背包决定是否放行/降级
val f = pacer.throttle(nowMs, spent)
if (knapsack.consider(OnlineKnapsack.Item(value, cost))) {
    // 放行：先本地，再 SPRT 级联判升级（共享同一 Sprt，跨请求累积证据）
    val ans = cascade.run(prompt)
    pacer.observe(cascade.totalSpent(), nowMs)
    return ans
} else {
    return localFallback(prompt)   // 预算不足：本地直出 / 拒绝
}
```
1. 实例化并共享一个 `Sprt`（跨请求累积证据）、一个 `Cascade`。
2. 每个请求决策前调用 `BudgetPacer.throttle` / `OnlineKnapsack.consider`。
3. 本地结果经 `Cascade.run`（内部 verifier + Sprt）判定 `ACCEPT_LOCAL` 或升级云端。

## 指标（离线评测，`node scripts/sprt-eval.mjs`）
200 请求，SPRT p0=0.55 p1=0.70，α=0.05 β=0.1，云端准确率 95%：

| 本地正确率 | 固定云端 | 固定本地 | SPRT 级联 |
|---|---|---|---|
| 55% | acc=95% cost=200 | acc=55% cost=0 | acc=93% cost=200 终态=ESCALATE |
| 70% | acc=95% cost=200 | acc=70% cost=0 | acc=73.5% cost=55 终态=ACCEPT_LOCAL |

预算 pacing（预算 100，目标 5/min，20min，10 请求/min，单请求成本 1）：

| 策略 | 总消耗 | 超支 |
|---|---|---|
| 无节流 | 200 | +100% |
| PID 节流 | 100 | -0% |

## 局限
- p0/p1 需离线估计，估计偏差会直接改变判定阈值与升级时机。
- 冷启动：早期证据不足时一律升级云端，若本地实际已可信，前期仍多付云成本。
- PID 参数（kp/ki/kd）需按预算/速率尺度调参；模拟为确定性离线，未覆盖突发流量。
