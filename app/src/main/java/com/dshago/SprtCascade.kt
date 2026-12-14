package com.dshago

import kotlin.math.ln
import kotlin.math.max
import kotlin.math.min

/**
 * SprtCascade —— Wave3 ⑯ SPRT 级联 + 预算 pacing。
 *
 * 借鉴：
 *  - Wald SPRT：序贯概率比检验，用于「本地答案是否可信」的在线判定（Hybrid LLM / AutoMix）。
 *  - FrugalGPT：级联（cascade）结构，先便宜本地、不足再升级云端，省成本。
 *  - AutoMix：小模型置信度门控决定路由到大模型。
 *  - 预算 pacing：在线背包 + PID 控制器（PID / EWMA / CUSUM 思路）节流消耗速率。
 *
 * 本文件只依赖 kotlin stdlib / java.lang，无 Android 依赖，可被
 * `scripts/check-app-compile.sh` 离线编译。
 */

/** Wald SPRT 决策。 */
enum class Decision {
    /** 本地答案可信，接受并返回本地结果。 */
    ACCEPT_LOCAL,
    /** 本地答案不可信，升级到云端。 */
    ESCALATE,
    /** 证据不足，继续采样（单次级联中通常保守升级）。 */
    CONTINUE
}

/**
 * Wald 序贯概率比检验（Sequential Probability Ratio Test）。
 *
 * 假设：
 *  - H0：本地正确率 = p0（不可接受）
 *  - H1：本地正确率 = p1（可接受）
 *
 * 每次观测成功/失败后更新对数似然比 llr = ln(P(data|H1) / P(data|H0))：
 *  - 成功：+ln(p1/p0)
 *  - 失败：+ln((1-p1)/(1-p0))
 *
 * 阈值：
 *  - A = ln((1-beta)/alpha)   → llr >= A 接受 H1（ACCEPT_LOCAL）
 *  - B = ln(beta/(1-alpha))   → llr <= B 接受 H0（ESCALATE）
 *  - 否则 CONTINUE
 */
class Sprt(
    private val p0: Double,
    private val p1: Double,
    private val alpha: Double = 0.05,
    private val beta: Double = 0.1
) {
    private val logA: Double = ln((1 - beta) / alpha)
    private val logB: Double = ln(beta / (1 - alpha))
    private var llr: Double = 0.0

    init {
        require(p0 in 0.0..1.0 && p1 in 0.0..1.0) { "p0/p1 应为 [0,1] 内的概率" }
        require(p0 < p1) { "需要 p0 < p1：p1 为可接受（升级判定为可信）成功率下限" }
        require(alpha > 0.0 && alpha < 1.0) { "alpha 应为 (0,1)" }
        require(beta > 0.0 && beta < 1.0) { "beta 应为 (0,1)" }
    }

    /** 观测一次成功/失败，返回当前决策。 */
    fun update(success: Boolean): Decision {
        llr += if (success) ln(p1 / p0) else ln((1 - p1) / (1 - p0))
        return when {
            llr >= logA -> Decision.ACCEPT_LOCAL
            llr <= logB -> Decision.ESCALATE
            else -> Decision.CONTINUE
        }
    }

    /** 重置为初始状态。 */
    fun reset() {
        llr = 0.0
    }

    /** 当前对数似然比（调试/观测用）。 */
    val logLikelihoodRatio: Double get() = llr
}

/**
 * 预算 pacing：PID 控制器把实际消耗速率收敛到目标速率，输出节流因子。
 *
 *  - kp/ki/kd 可配；积分项 clamp 防积分饱和。
 *  - `observe` 记录一次成本事件（累计 + 时间戳）。
 *  - `throttle` 结合「实际速率误差」与「剩余预算/剩余时间」误差取更紧（更保守）者，
 *    经 PID 计算后 clamp 到 [0,1]（1=全速，0=完全节流）。
 */
class BudgetPacer(
    private val targetRatePerMin: Double,
    private val budgetTotal: Double,
    private val kp: Double = 1.0,
    private val ki: Double = 0.05,
    private val kd: Double = 0.1
) {
    private var started: Boolean = false
    private var startMs: Long = 0L
    private var lastMs: Long = 0L
    private var integral: Double = 0.0
    private var lastError: Double = 0.0
    private val integralClamp: Double = 2.0

    init {
        require(targetRatePerMin > 0.0) { "targetRatePerMin 必须为正" }
        require(budgetTotal > 0.0) { "budgetTotal 必须为正" }
    }

    /** 记录一次 token 成本（USD）事件（更新内部累计与时间戳）。 */
    fun observe(tokensUsd: Double, nowMs: Long) {
        if (!started) {
            started = true
            startMs = nowMs
            lastMs = nowMs
        }
        lastMs = nowMs
        // 累计由 throttle 的 spent 统一管理；observe 主要维护时间轴。
    }

    /**
     * 根据当前累计消耗 `spent` 与时间 `nowMs` 计算节流因子（0..1，1=全速）。
     *
     * 误差定义为无量纲超支比例（正=超支，需节流）：
     *  - rateError = (actualRate - targetRate) / targetRate
     *  - budgetError = (targetRate - allowedRate) / targetRate
     * 取两者较大者（更严重）作为控制误差 e，经 PID 得修正量 correction，
     * 返回 throttle = clamp(1 - correction, 0, 1)。积分项 clamp 防积分饱和。
     */
    fun throttle(nowMs: Long, spent: Double): Double {
        if (!started) {
            started = true
            startMs = nowMs
            lastMs = nowMs
        }
        val dtMin = max(1e-6, (nowMs - lastMs) / 60000.0)
        val elapsedMin = max(1e-6, (nowMs - startMs) / 60000.0)

        val actualRate = spent / elapsedMin
        val rateError = (actualRate - targetRatePerMin) / targetRatePerMin

        val totalMinutes = budgetTotal / targetRatePerMin
        val remainingMinutes = max(0.0, totalMinutes - elapsedMin)
        val remainingBudget = budgetTotal - spent
        val allowedRate = if (remainingMinutes > 1e-6) remainingBudget / remainingMinutes else 0.0
        val budgetError = (targetRatePerMin - allowedRate) / targetRatePerMin

        val e = max(rateError, budgetError)

        integral = (integral + e * dtMin).coerceIn(-integralClamp, integralClamp)
        val deriv = if (dtMin > 1e-6) (e - lastError) / dtMin else 0.0
        lastError = e
        lastMs = nowMs

        val correction = kp * e + ki * integral + kd * deriv
        return (1.0 - correction).coerceIn(0.0, 1.0)
    }
}

/**
 * 在线背包：按 value/cost 贪心 + 动态价格决定接受/拒绝。
 *
 * 剩余容量越少，动态门槛越高（越保守），用「剩余容量/总容量」调节：
 * threshold = 1/(1+remainingRatio) —— 剩余多时门槛低、易接受；剩余少时门槛高、易拒绝。
 */
class OnlineKnapsack(private val capacity: Int) {
    private var used: Int = 0
    private val accepted: MutableList<Item> = mutableListOf()

    /** 背包中的一项。 */
    data class Item(val value: Double, val cost: Int, val id: String = "")

    init {
        require(capacity > 0) { "capacity 必须为正" }
    }

    /** 判断是否接受该项（接受则占用容量）。 */
    fun consider(item: Item): Boolean {
        if (item.cost <= 0 || item.value <= 0.0) return false
        if (used + item.cost > capacity) return false
        val remainingRatio = 1.0 - used.toDouble() / capacity
        val density = item.value / item.cost
        val threshold = 1.0 / (1.0 + remainingRatio)
        val accept = density >= threshold
        if (accept) {
            used += item.cost
            accepted += item
        }
        return accept
    }

    fun remaining(): Int = capacity - used
    fun usedCapacity(): Int = used
    fun acceptedCount(): Int = accepted.size
}

/** 级联决策结果。 */
data class CascadeDecision(val action: String, val reason: String)

/**
 * 级联：本地先答 → 校验 → SPRT 决定接受或升级；升级时记录省下/花费。
 *
 * 回调（localCall / cloudCall / verifier）可为空：为空时本地/云端退化为占位字符串，
 * 校验退化为「始终通过」，便于纯离线/单元测试。
 */
class Cascade(
    private val localCall: ((String) -> String)? = null,
    private val cloudCall: ((String) -> String)? = null,
    private val spr: Sprt,
    private val verifier: ((String) -> Boolean)? = null,
    private val localCostUsd: Double = 0.0,
    private val cloudCostUsd: Double = 1.0
) {
    private var localDecisions: Int = 0
    private var escalations: Int = 0
    private var savedCost: Double = 0.0
    private var spentCost: Double = 0.0

    /** 运行一次级联，返回最终答案。 */
    fun run(prompt: String): String {
        val local = localCall?.invoke(prompt) ?: ""
        val ok = verifier?.invoke(local) ?: true
        return when (spr.update(ok)) {
            Decision.ACCEPT_LOCAL -> {
                localDecisions++
                savedCost += cloudCostUsd - localCostUsd
                local
            }
            Decision.ESCALATE -> {
                escalations++
                spentCost += cloudCostUsd
                cloudCall?.invoke(prompt) ?: local
            }
            Decision.CONTINUE -> {
                // 单次观测证据不足且无更多本地样本可采：保守升级，避免给出低置信本地结果
                escalations++
                spentCost += cloudCostUsd
                cloudCall?.invoke(prompt) ?: local
            }
        }
    }

    fun localCount(): Int = localDecisions
    fun escalationCount(): Int = escalations
    fun totalSaved(): Double = savedCost
    fun totalSpent(): Double = spentCost

    /** 汇总统计（观测用）。 */
    fun stats(): String =
        "local=$localDecisions escalations=$escalations saved=$savedCost spent=$spentCost"
}
