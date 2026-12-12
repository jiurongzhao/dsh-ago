// _opresult.mjs — 能力算子共享工具（task-57）
//
// 统一返回契约 OperatorResult：
//   { status: 'ok'|'fail'|'partial', score: 0..1|null, confidence: 0..1|null,
//     cost: {tokens:number, ms:number}, artifacts: object, error: string|null }
//
// OperatorResult 的 status/score/confidence/cost/error 与 control/feedback-bus.mjs 的
// FeedbackUnit 字段一一对应，emitFeedback() 直接把结果归一为 FeedbackUnit 提交到注入的
// FeedbackBus（bus 为可选依赖，未注入则跳过，不落盘、不抛错）。
//
// 依赖注入：model/judge/verifier/scorer/fetch 均可经 create(deps) 注入；未注入时回落到
// STUB（离线确定性 stub），保证真实内核（只注入 managers）也能安全运行。

export const clamp01 = (v) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : null);

export const estimateTokens = (s) => Math.ceil(String(s ?? '').length / 4);

export function makeResult(status = 'partial', opts = {}) {
  // ok/fail/partial 把 tokens/ms 放在顶层传入（历史契约），这里同时兼容顶层与 cost 对象，
  // 否则所有算子返回的 cost 会恒为 {tokens:0,ms:0}，FeedbackBus 的成本计量整体空转。
  const cost = opts.cost ?? (opts.tokens !== undefined || opts.ms !== undefined
    ? { tokens: opts.tokens, ms: opts.ms }
    : {});
  return {
    status,
    score: opts.score === undefined || opts.score === null ? null : clamp01(opts.score),
    confidence: opts.confidence === undefined || opts.confidence === null ? null : clamp01(opts.confidence),
    cost: { tokens: Number.isFinite(cost.tokens) ? cost.tokens : 0, ms: Number.isFinite(cost.ms) ? cost.ms : 0 },
    artifacts: opts.artifacts ?? {},
    error: opts.error ?? null,
  };
}

export function ok(artifacts = {}, opts = {}) {
  return makeResult('ok', {
    score: opts.score ?? 1,
    confidence: opts.confidence ?? 1,
    cost: opts.cost,
    tokens: opts.tokens ?? 0,
    ms: opts.ms ?? 0,
    artifacts,
    error: null,
  });
}

export function fail(error, opts = {}) {
  return makeResult('fail', {
    score: opts.score ?? 0,
    confidence: opts.confidence ?? (error ? 1 : 0.5),
    cost: opts.cost,
    tokens: opts.tokens ?? 0,
    ms: opts.ms ?? 0,
    artifacts: opts.artifacts ?? {},
    error: String(error ?? 'unknown error'),
  });
}

export function partial(artifacts = {}, opts = {}) {
  return makeResult('partial', {
    score: opts.score ?? 0.5,
    confidence: opts.confidence ?? 0.5,
    cost: opts.cost,
    tokens: opts.tokens ?? 0,
    ms: opts.ms ?? 0,
    artifacts,
    error: opts.error ?? null,
  });
}

/** 计时执行注入依赖，返回 {value, ms}。 */
export async function timed(fn) {
  const t0 = Date.now();
  const value = await fn();
  return { value, ms: Date.now() - t0 };
}

/**
 * 把 OperatorResult 归一为 FeedbackUnit 提交到注入的 FeedbackBus。
 * 不 import feedback-bus.mjs：bus 由调用方注入（便于测试与解耦）。
 * 返回 bus.submit() 的归一化 unit，未注入则返回 null。
 */
export function emitFeedback(bus, opId, result, meta = {}) {
  if (!bus || typeof bus.submit !== 'function') return null;
  return bus.submit({
    opId,
    status: result.status,
    score: result.score,
    confidence: result.confidence,
    cost: result.cost,
    errorType: result.error,
    sessionId: meta.sessionId ?? null,
    planId: meta.planId ?? null,
    parentId: meta.parentId ?? null,
  });
}

// ---- 默认 stub 依赖（离线确定性） -------------------------------------
export const STUB = Object.freeze({
  model: async (input = {}) => {
    const q = input?.prompt ?? input?.question ?? input?.problem ?? input?.text ?? '';
    return `stub:${String(q).slice(0, 40)}`;
  },
  judge: async () => ({ verdict: true, score: 1, rationale: 'stub judge' }),
  verifier: async () => ({ score: 0.5, verdict: true, rationale: 'stub verifier' }),
  verify: async () => ({ verdict: true, supported: true, score: 0.5, rationale: 'stub verify' }),
  scorer: async () => 0.5,
  fetch: async (query) => [{ id: 'stub-0', text: `stub doc for ${String(query ?? '').slice(0, 40)}`, score: 0.5 }],
});

export function pick(deps, key) {
  const v = deps?.[key];
  return typeof v === 'function' ? v : STUB[key];
}
