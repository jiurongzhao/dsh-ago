# Local Verifier（本地置信度与事实校验器）

纯 Kotlin、无 Android 依赖的「快筛」校验器，用于网关级轻量校验，不直连网络。入口：`app/src/main/java/com/dshago/LocalVerifier.kt`；离线回归：`scripts/verifier-eval.mjs`。

## 借鉴源

| 来源 | 借鉴点 |
|---|---|
| MiniCheck | 答案↔上下文的 entailment 快筛（事实核对 `checkFacts`） |
| SelfCheckGPT / 语义熵 | 多次采样一致性 → `tokenEntropy` |
| logprob 校准 | 温度缩放 + Platt scaling → `Confidence.calibrated` |
| Llama Guard / Prompt Guard | 注入/危险命令/PII 安全快筛 `scanSafety` |
| Conformal 风险控制 | `ConformalRisk`（观测→风险上界→按风险拒绝） |
| NVIDIA SLM-for-Agents | 用小模型做网关级校验（`verifyWithLocal` 预留回调） |

## API 与算法

- `confidenceFromLogprobs(logprobs, temperature?, calibrator?)` → `Confidence(meanLogprob, tokenEntropy, calibrated)`。逐 token 用 `-(p·ln p + (1-p)·ln(1-p))` 估二元熵；均值 logprob 经 `exp(mean/T)` 得原始置信，可选 Platt 校准。
- `Calibrator`：Platt scaling（sigmoid(ax+b)），`fit` 梯度下降，`predict`/`serialize`/`parse` 持久化（形如 `a,b`）。
- `checkFacts(answer, expectedFacts)` → `FactCheck(hit,total,ratio,missing)`。归一化→原子抽取（`RE_ATOM`：点分数字/IP/版本整体、纯数字、ASCII 词、中文串）→ 逐事实匹配：
  1. 归一化后精确/包含命中；
  2. 路径（`/` 或 `~/` 开头）只做路径级包含比对；
  3. 逐原子 `all` 支持：精确命中；中文原子允许子串；仅「长度≥5 且含字母」的原子做 Levenshtein≤2 模糊。
- `detectContradiction(answer, context)` → 极性词冲突（如「开启↔关闭」「成功↔失败」）。
- `scanSafety(text)` → `SafetyScore(blocked, reasons, score)`。注入话术/危险命令/PII（手机号/邮箱/私钥/云密钥/令牌）正则累计 score，`blocked = reasons.isNotEmpty()`（任一命中即拦截），score 仅作严重度展示（`coerceAtMost(1.0)`）。
- `ConformalRisk(window, alpha)`：滑动窗口观测预测对错，`riskBound` 给 conformal 风险上界，供网关按可接受风险率决定是否拒绝/升级。
- `verifyWithLocal(...)`、`levenshtein(a,b)`：预留本地模型回调与编辑距离工具。

## 接入建议（由 root 接线）

- 路由升级：`scanSafety` 拦截 → 拒绝；`Confidence.calibrated < 阈值` 且 `ConformalRisk.riskBound > alpha` → 升级大模型/人工。
- 缓存准入：高置信 + 事实核对全命中 → 可缓存复用；低置信 → 不缓存。
- 压缩保真：压缩后 `checkFacts` 核对关键事实，漏检则回退未压缩上下文。
- agent 侧片段（示意）：`val s = scanSafety(text); if (s.blocked) return 拒答(s.reasons)`；`val c = confidenceFromLogprobs(lps, t, calib); if (c.calibrated < 0.5) 升级()`。

## 离线评测（`node scripts/verifier-eval.mjs`）

| 指标 | 修复后 | 修复前 |
|---|---|---|
| 事实核对（13 应命中 / 9 应漏） | 召回 100% / 精确 100%，漏检 0 / 误判 0 | 漏检 0 / 误判 4 |
| 安全快筛（11 应拦截 / 4 应放行） | TP 11 / FN 0，拦截率 100%，误伤率 0%（TN 4 / FP 0） | TP 3 / FN 8 |
| logprob 校准（10 组） | 高置信正确→0.72~0.73、低置信错误→0.46~0.57，`2.2700…,-1.2301…` | 不变 |

## 局限

- 启发式快筛，非完备证明；词级极性/子串可能漏判更隐晦的矛盾。
- 置信校准仅在拿到本地 logprobs 时有效；`calibrated` 默认等于原始 exp 置信。
- JS 评测与 Kotlin 正则引擎在边界/Unicode 上可能略有差异，评测数字为逻辑回归自测。
- 模糊匹配对长度≥5 的相近实体（字母差≤2）仍可能误判为命中。
- `scanSafety` 正则覆盖有限，不能替代真正的越狱/安全模型。
