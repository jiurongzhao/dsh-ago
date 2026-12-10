// context.pack / context.prune — 上下文打包与裁剪（task-57）。
// 统一返回 OperatorResult；纯函数，无外部依赖（token 预算用字符/4 估算）。
// 参考：Lost in the Middle（Liu et al., TACL 2023）—— 高相关放首尾、低相关放中段；
//       token 预算裁剪（LLMLingua / LongLLMLingua 的压缩思路）。
import { ok, fail, estimateTokens, emitFeedback } from './_opresult.mjs';

export const id = ['context.pack', 'context.prune'];
export const level = 'L0';

export function create(deps = {}) {
  return {
    // 打包：按相关性 Lost-in-Middle 排序 + token 预算截断。
    'context.pack': async (input, ctx) => {
      const items = Array.isArray(input?.items) ? input.items : [];
      if (!items.length) return { result: fail('context.pack: `items` is required and non-empty') };
      const maxTokens = Number.isFinite(input?.maxTokens) && input.maxTokens > 0 ? Math.floor(input.maxTokens) : null;

      const scored = items.map((it, i) => ({
        id: it?.id ?? `i${i}`,
        text: typeof it === 'string' ? it : (it?.text ?? String(it ?? '')),
        relevance: rel(it),
        tokens: estimateTokens(typeof it === 'string' ? it : (it?.text ?? '')),
      })).sort((a, b) => b.relevance - a.relevance);

      // Lost-in-Middle：最高相关放首位、次高放末位、再次高位次前、…… 最低相关沉入中段。
      const ordered = new Array(scored.length);
      let l = 0;
      let r = scored.length - 1;
      for (let i = 0; i < scored.length; i += 1) {
        if (i % 2 === 0) ordered[l++] = scored[i];
        else ordered[r--] = scored[i];
      }

      const packed = [];
      const dropped = [];
      let used = 0;
      for (const it of ordered) {
        if (maxTokens !== null && used + it.tokens > maxTokens) {
          dropped.push(it.id);
        } else {
          packed.push(it);
          used += it.tokens;
        }
      }
      const artifacts = { packed: packed.map((it) => ({ id: it.id, text: it.text, relevance: it.relevance, tokens: it.tokens })), dropped, tokens: used, maxTokens, order: 'lost-in-middle' };
      const result = ok(artifacts, {
        score: packed.length ? 1 : 0,
        confidence: 0.8,
        tokens: used,
      });
      emitFeedback(deps.feedback, 'context.pack', result, ctx);
      return { result };
    },

    // 裁剪：丢弃低相关/超预算的条目（保留高相关，直到预算内）。
    'context.prune': async (input, ctx) => {
      const items = Array.isArray(input?.items) ? input.items : [];
      const maxTokens = Number.isFinite(input?.maxTokens) && input.maxTokens > 0 ? Math.floor(input.maxTokens) : null;
      const keep = Number.isFinite(input?.keep) && input.keep >= 1 ? Math.floor(input.keep) : null;
      if (!items.length) return { result: fail('context.prune: `items` is required and non-empty') };

      const scored = items.map((it, i) => ({
        id: it?.id ?? `i${i}`,
        text: typeof it === 'string' ? it : (it?.text ?? String(it ?? '')),
        relevance: rel(it),
        tokens: estimateTokens(typeof it === 'string' ? it : (it?.text ?? '')),
      })).sort((a, b) => b.relevance - a.relevance);

      const kept = [];
      const dropped = [];
      let used = 0;
      for (const it of scored) {
        const overBudget = maxTokens !== null && used + it.tokens > maxTokens;
        const overKeep = keep !== null && kept.length >= keep;
        if (overBudget || overKeep) dropped.push(it.id);
        else { kept.push(it); used += it.tokens; }
      }
      const artifacts = { kept: kept.map((it) => ({ id: it.id, text: it.text, relevance: it.relevance, tokens: it.tokens })), dropped, tokens: used, maxTokens, keep };
      const result = ok(artifacts, {
        score: kept.length ? 1 : 0,
        confidence: 0.8,
        tokens: used,
      });
      emitFeedback(deps.feedback, 'context.prune', result, ctx);
      return { result };
    },
  };
}

function rel(it) {
  if (typeof it === 'object' && it && Number.isFinite(it.relevance)) return clamp(it.relevance);
  if (typeof it === 'object' && it && Number.isFinite(it.score)) return clamp(it.score);
  return 0.5;
}

function clamp(v) {
  if (!Number.isFinite(v)) return 0.5;
  return Math.min(1, Math.max(0, v));
}
