# 网关第二批接线 · 离线 A/B 评估（gw2-ab）

> 纯本地确定性模拟，零外部/云端 API。脚本 `scripts/gateway2-ab.mjs`，输出 `scripts/gateway2-ab-reports/report.md` 与 `report.json`。

## 1. 模拟设定

- N=200 请求，mulberry32 固定 seed=20261215；各策略共享**同一请求流与潜变量**，差异仅来自开关组合，结果可复现。
- 请求混合：长会话 40%、注入 15%、本地可用 70%、预算紧张 50%；缓存键 Zipf(s=1.0, 120 键, CAP=64)。
- 成本归一化（相对云端直连=1.00）：lean 本地 0.15 / frugal 压缩 0.60 / hybrid 直连 1.00；净奖励 = 质量 − 0.3×成本。
- 质量：云端 0.95、本地 0.70(短)/0.55(长)、压缩 0.88/0.82；guard TP=0.95/FP=0.02；压缩核对通过率 0.85；记忆召回 0.80。
- 算法与参数均复用既有脚本：SPRT(sprt-eval)、LinUCB(sentinel-bandit-eval)、LRU+Zipf(cache-index-eval)、`checkFacts` ratio≥0.6(verifier-eval)、RAPTOR 召回(raptor-eval)。
- 三策略：**legacy** 全关；**suggested** = guard+compressVerify+sprt+cacheIndex；**aggressive** = 全开(+trace+bandit+memory)。

## 2. 指标（相对基线 cost=100）

| 策略 | 成本 | 成功率 | 答案正确率 | guard拦截/误伤/漏网 | 压缩回退 | 缓存命中 | 缓存错命中 | SPRT升级 | OTel行 | 记忆召回 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| legacy | 100% | 81.5% | 92.1% | 0/0/23 | 0 | — | 0 | — | 0 | — |
| suggested | 24.1% | 88.5% | 92.3% | 13/1/10 | 6 | 70.5% | 8 | 100% | 0 | — |
| aggressive | 22.4% | 87.0% | 86.5% | 13/1/10 | 3 | 70.5% | 8 | — | 58 | 71.4% |

开关取舍（变体）：suggested+memory 25.5%(正利率 92.3%)；suggested+bandit 22.0%(正利率 88.5%)；suggested+route=off 24.1%(与 sprt 等价)。

关键结论：
1. 成本大头来自**缓存(命中率 70.5%)+长会话压缩(0.6x)**，而非路由；legacy→suggested 100%→24.1%。
2. guard 修复安全洞：legacy 23 条注入全漏网 → 开 guard 后拦截 13、误伤 1、漏网 10（变异样本 TP≠100%）。
3. SPRT 在混合场景(本地正确率≈0.64，介于 0.55/0.70)保守升级 100%，与 off 等价（同 sprt-eval p=0.55→ESCALATE）；本地稳定≥0.70 才接管（sprt-eval 实测成本 27.5%）。
4. bandit 再省 ~2pp 但以质量换成本(92.3%→88.5%)且需在线探索。
5. memory +1.4pp 成本、正确率无提升；trace 58 行无收益。

## 3. 默认开关建议

| 开关 | 默认 | 理由 |
| --- | --- | --- |
| llmGuard | **开** | 修复 23 条注入漏网，误伤仅 1/200 |
| compressVerify | **开** | 长会话 0.6x 压缩+事实核对，回退仅 6 次 |
| cacheIndex | **开** | 命中率 70.5%，最大成本来源；错命中 8 次需语义校验兜底 |
| routePolicy | **sprt** | 保守保质量，本地达标自动接管；bandit 省 2pp 但降正利率、需在线探索 |
| trace(OTel) | **关** | 58 行无质量/成本收益，且写入日志有隐私/磁盘成本 |
| memory(RAPTOR) | **关** | 成本 +1.4pp、正确率无提升（本地路径未启用） |

## 4. 回滚方式

每个开关独立，出问题单点回滚：置 `routePolicy='off'`、`llmGuardEnabled=false`、`compressVerifyEnabled=false`、`cacheIndexEnabled=false`、`traceEnabled=false`、`memoryEnabled=false` 即可回到 legacy（成本 100% 但安全洞/高成本重现）。

## 5. 局限

- 纯模拟，非真机流量；质量/成本为抽象归一化值，非真实 token 或价格。
- guard 用概率 TP/FP 近似，未内嵌 `scanSafety` 正则（sentinel 实测 10/10 拦截、0/10 误伤，故保守取 0.95/0.02）。
- 缓存反极性错命中按 5% 近重复近似（cache-index-eval 纯词法索引反极性误判 100% 风险）。
- SPRT 结论依赖本地正确率分布；真实部署应先用 sprt-eval 标定本地 p0/p1。
