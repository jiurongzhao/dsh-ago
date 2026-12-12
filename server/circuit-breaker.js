/**
 * 上游熔断器（#74）。
 *
 * 场景：dsh 子进程挂了/卡死时，反代每个请求都会先等握手超时（5s）再 502，
 * 浏览器侧表现为整页卡死。熔断器在连续失败 N 次后进入 open，直接快速失败
 * （503 + Retry-After），openMs 后进入 half-open 放一个请求试探，成功即闭合。
 *
 * 失败判定由调用方决定（网络错误、握手失败、5xx 都算），这里只做状态机。
 */
'use strict'

const STATE = { CLOSED: 'closed', OPEN: 'open', HALF: 'half' }

/**
 * @param {{failuresToOpen?:number, openMs?:number, now?:()=>number}} opts
 */
function createBreaker(opts = {}) {
  const failuresToOpen = Math.max(1, opts.failuresToOpen ?? 5)
  const openMs = Math.max(1000, opts.openMs ?? 30_000)
  const now = opts.now ?? Date.now

  let state = STATE.CLOSED
  let failures = 0
  let openedAt = 0
  let probes = 0

  return {
    get state() {
      if (state === STATE.OPEN && now() - openedAt >= openMs) {
        state = STATE.HALF
        probes = 0
      }
      return state
    },
    get failures() {
      return failures
    },
    /** 是否放行本次请求。open 时返回 false（调用方应快速失败）。 */
    allow() {
      const s = this.state
      if (s === STATE.CLOSED) return true
      if (s === STATE.HALF) {
        // 半开：只放一个探针，其余继续快速失败，避免雪崩
        if (probes < 1) {
          probes += 1
          return true
        }
        return false
      }
      return false
    },
    /** 建议的 Retry-After 秒数（open 状态）。 */
    retryAfterSec() {
      if (this.state !== STATE.OPEN) return 0
      const left = openMs - (now() - openedAt)
      return Math.max(1, Math.ceil(left / 1000))
    },
    onSuccess() {
      state = STATE.CLOSED
      failures = 0
      probes = 0
    },
    onFailure() {
      if (state === STATE.HALF) {
        state = STATE.OPEN
        openedAt = now()
        probes = 0
        return
      }
      failures += 1
      if (state === STATE.CLOSED && failures >= failuresToOpen) {
        state = STATE.OPEN
        openedAt = now()
      }
    },
  }
}

/** 从环境变量构造：DSHAGO_BREAKER=0 关闭；DSHAGO_BREAKER_THRESHOLD / _OPEN_MS 可调。 */
function fromEnv(env = process.env, now = Date.now) {
  if (String(env.DSHAGO_BREAKER ?? '') === '0') return null
  const threshold = Number.parseInt(String(env.DSHAGO_BREAKER_THRESHOLD ?? ''), 10)
  const openMs = Number.parseInt(String(env.DSHAGO_BREAKER_OPEN_MS ?? ''), 10)
  return createBreaker({
    failuresToOpen: Number.isInteger(threshold) && threshold > 0 ? threshold : 5,
    openMs: Number.isInteger(openMs) && openMs > 0 ? openMs : 30_000,
    now,
  })
}

module.exports = { createBreaker, fromEnv, STATE }
