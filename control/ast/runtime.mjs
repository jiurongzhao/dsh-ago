#!/usr/bin/env node
/**
 * control/ast/runtime.mjs — __opstmt 运行时钩子 + FeedbackBus statement grain 写入（task-70）
 *
 * 插桩代码以 `import { __opstmt } from "<runtimeUrl>"` 注入到白名单模块，运行时：
 *   - __opstmt(0, id, path, parentId)  before：压栈 {id,path,parentId,start}
 *   - __opstmt(1, id, path)            after ：出栈、算 ms、按采样率写入 FeedbackBus
 *   - __opstmt(2, err)                 error ：出栈、写 status=fail（函数级 catch 调用）
 *
 * 采样 1/1000 由本模块的 rng 门控（DSHAGO_AST_RATE 可配），命中后才调用
 * bus.submitStatement —— 把「每条语句都建 unit」的高开销降到 ~1/1000。为此约定：
 * 接入方把 FeedbackBus 的 statement 采样率设为 1（本钩子已采样，避免双重降采样）。
 *
 * 无 bus 时钩子照常运行（计数器累加），天然 fail-open：插桩不改变模块语义，
 * 反馈写入失败也不抛错。
 */

let bus = null;
export const DEFAULT_SAMPLE_RATE = 0.001; // 1/1000，DSHAGO_AST_RATE 覆盖
let sampleRate = DEFAULT_SAMPLE_RATE;
let rng = () => Math.random();
let now = (() => {
  try {
    const p = globalThis.performance;
    if (p && typeof p.now === 'function') return () => p.now();
  } catch { /* ignore */ }
  return () => Date.now();
})();

const active = []; // {id, path, parentId, start}
const seen = new WeakSet(); // 去重 error 对象（嵌套函数 catch 重复记录同一异常）
const counters = { before: 0, after: 0, error: 0, sampled: 0, submitted: 0 };

export function configure(opts = {}) {
  if (opts.bus !== undefined) bus = opts.bus;
  if (opts.sampleRate !== undefined) sampleRate = opts.sampleRate;
  if (opts.rng !== undefined) rng = opts.rng;
  if (opts.now !== undefined) now = opts.now;
}

export function reset() {
  active.length = 0;
  counters.before = 0;
  counters.after = 0;
  counters.error = 0;
  counters.sampled = 0;
  counters.submitted = 0;
}

export function getCounters() {
  return { ...counters, active: active.length };
}

export function getBus() {
  return bus;
}

// 第 4 参按 phase 复用：before=parentId（string|null）；error=异常对象。
export function __opstmt(phase, id, path, arg) {
  if (phase === 0) {
    // before：arg = parentId（atom/op id）
    counters.before += 1;
    active.push({ id, path, parentId: arg == null ? null : arg, start: now() });
    return;
  }
  if (phase === 1) {
    // after
    counters.after += 1;
    const top = active.pop();
    if (!top) return;
    const ms = Math.max(0, now() - top.start);
    if (rng() < sampleRate) {
      counters.sampled += 1;
      if (bus) {
        try {
          bus.submitStatement({
            path: top.path,
            parentId: top.parentId,
            status: 'ok',
            score: 1,
            cost: { ms },
          });
          counters.submitted += 1;
        } catch { /* 反馈写入失败不阻塞业务 */ }
      }
    }
    return;
  }
  if (phase === 2) {
    // error：arg = 异常对象
    counters.error += 1;
    const top = active.pop();
    if (bus && top && arg && !seen.has(arg)) {
      seen.add(arg);
      try {
        bus.submitStatement({
          path: top.path,
          parentId: top.parentId,
          status: 'fail',
          score: 0,
          errorType: arg?.name ?? 'Error',
          cost: { ms: Math.max(0, now() - top.start) },
        });
        counters.submitted += 1;
      } catch { /* ignore */ }
    }
    return;
  }
  // 其它 phase（预留：line-hit 等）
}

export default { __opstmt, configure, reset, getCounters, getBus };
