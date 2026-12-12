/**
 * 请求合并（#46）。
 *
 * 场景：页面同时发多个相同的只读请求（轮询 status、多个标签页打开同一面板），
 * 反代会把它们各自打给上游。这里把「同一 key 的在飞请求」合并成一次：
 * 只有第一个真正执行，其余等它的结果。
 *
 * 与缓存不同：**不保存结果**，请求一结束就释放；失败不缓存。
 * 只适合幂等请求（GET/HEAD）。
 */
'use strict'

/**
 * @param {() => Promise<any>} fn 真正执行的函数
 * @returns {{inflight:number}}
 */
function createSingleFlight() {
  const inflight = new Map()
  return {
    get inflight() {
      return inflight.size
    },
    /**
     * @param {string} key
     * @param {() => Promise<any>} fn
     */
    run(key, fn) {
      const existing = inflight.get(key)
      if (existing) return existing
      const p = Promise.resolve()
        .then(fn)
        .finally(() => {
          if (inflight.get(key) === p) inflight.delete(key)
        })
      inflight.set(key, p)
      return p
    },
  }
}

module.exports = { createSingleFlight }
