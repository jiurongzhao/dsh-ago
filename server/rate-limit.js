/**
 * 令牌桶限流（#81）。
 *
 * 目的：控制面 `/__dshago/*` 与 App 控制服务是本机入口，之前没有任何频率限制——
 * 一个死循环脚本就能把 CPU/事件循环打满，或者用来暴力尝试票据。
 *
 * 设计：
 * - 按 key（默认 pathname）分桶，桶容量 = burst，匀速补充 rate 个/秒；
 * - 时钟可注入（单测不用 sleep）；
 * - 超限时调用方返回 429 + Retry-After（秒）。
 */
'use strict'

/** 创建单个令牌桶。 */
function createBucket({ capacity, refillPerSec, now = Date.now }) {
  let tokens = capacity
  let last = now()
  return {
    /** 取一个令牌；不足返回 false，并给出建议重试秒数。 */
    take() {
      const t = now()
      const elapsed = Math.max(0, t - last) / 1000
      last = t
      tokens = Math.min(capacity, tokens + elapsed * refillPerSec)
      if (tokens >= 1) {
        tokens -= 1
        return { ok: true, retryAfterSec: 0 }
      }
      const need = 1 - tokens
      return { ok: false, retryAfterSec: Math.max(1, Math.ceil(need / refillPerSec)) }
    },
    /** 当前可用令牌（测试用）。 */
    get available() {
      return tokens
    },
  }
}

/**
 * 分 key 限流器。
 * @param {{capacity:number, refillPerSec:number, now?:()=>number}} opts
 */
function createLimiter(opts) {
  const buckets = new Map()
  const capacity = Math.max(1, opts.capacity)
  const refillPerSec = Math.max(0.001, opts.refillPerSec)
  return {
    /** @returns {{ok:boolean, retryAfterSec:number}} */
    take(key) {
      let b = buckets.get(key)
      if (!b) {
        b = createBucket({ capacity, refillPerSec, now: opts.now })
        buckets.set(key, b)
      }
      return b.take()
    },
    /** 释放空闲桶，避免路径爆炸（调用方可周期性清）。 */
    prune(maxBuckets = 256) {
      if (buckets.size <= maxBuckets) return
      const drop = buckets.size - maxBuckets
      let i = 0
      for (const k of buckets.keys()) {
        buckets.delete(k)
        if (++i >= drop) break
      }
    },
    get size() {
      return buckets.size
    },
  }
}

/**
 * 从环境变量构造控制面限流器：DSHAGO_RATE_LIMIT=<每分钟请求数>（0=关闭）。
 * 默认 120 次/分钟、突发 40。
 */
function fromEnv(env = process.env, now = Date.now) {
  const perMin = Number.parseInt(String(env.DSHAGO_RATE_LIMIT ?? ''), 10)
  const limit = Number.isInteger(perMin) && perMin >= 0 ? perMin : 120
  if (limit === 0) return null
  return createLimiter({ capacity: Math.max(10, Math.ceil(limit / 3)), refillPerSec: limit / 60, now })
}

module.exports = { createBucket, createLimiter, fromEnv }
