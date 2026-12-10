// memory.page_in / page_out / consolidate — 记忆分页（MemGPT 思路，task-57）。
// 统一返回 OperatorResult；store 可注入（默认进程内 Map），model 用于 consolidate 摘要。
// 参考：MemGPT（Packer et al., 2023）—— 短期主上下文 / 长期外部存储之间的分页与合并。
import { ok, fail, partial, pick, timed, estimateTokens, emitFeedback } from './_opresult.mjs';

export const id = ['memory.page_in', 'memory.page_out', 'memory.consolidate'];
export const level = 'L0';

export function create(deps = {}) {
  const store = deps.store ?? new Map();

  return {
    // 页入：把内容载入短期（page:'short'）。key 重复则覆盖并更新时间戳。
    'memory.page_in': async (input, ctx) => {
      const key = input?.key;
      const content = input?.content ?? input?.text ?? '';
      if (!key) return { result: fail('memory.page_in: `key` is required') };
      const ts = deps.now?.() ?? Date.now();
      const prev = store.get(key);
      store.set(key, { key, content, page: 'short', ts, prevPage: prev?.page ?? null });
      const artifacts = { key, page: 'short', stored: true, size: store.size, content: String(content).slice(0, 200) };
      const result = ok(artifacts, { score: 1, confidence: 1, tokens: estimateTokens(content) });
      emitFeedback(deps.feedback, 'memory.page_in', result, ctx);
      return { result };
    },

    // 页出：把短期条目驱逐到长期（page:'long'），腾出主上下文窗口。
    'memory.page_out': async (input, ctx) => {
      const key = input?.key;
      if (!key) return { result: fail('memory.page_out: `key` is required') };
      const rec = store.get(key);
      if (!rec) return { result: fail(`memory.page_out: key not found: ${key}`, { score: 0 }) };
      const ts = deps.now?.() ?? Date.now();
      store.set(key, { ...rec, page: 'long', evictedAt: ts });
      const artifacts = { key, page: 'long', evicted: true, content: String(rec.content).slice(0, 200) };
      const result = ok(artifacts, { score: 1, confidence: 1 });
      emitFeedback(deps.feedback, 'memory.page_out', result, ctx);
      return { result };
    },

    // 合并：把若干长期条目摘要为一条（腾出长期存储 + 形成更高层事实）。
    'memory.consolidate': async (input, ctx) => {
      const model = pick(deps, 'model');
      const keys = Array.isArray(input?.keys) && input.keys.length
        ? input.keys
        : (Array.isArray(input?.items) ? input.items.map((it, i) => (typeof it === 'object' && it?.key ? it.key : `item-${i}`)) : []);
      if (!keys.length) return { result: fail('memory.consolidate: `keys` or `items` is required') };
      const items = input?.items ?? keys.map((k) => store.get(k) ?? { key: k, content: '' });
      const texts = items.map((it) => (typeof it === 'string' ? it : (it?.content ?? String(it ?? ''))));
      try {
        const { value, ms } = await timed(() => model({ items: texts, task: 'consolidate' }));
        const summary = typeof value === 'string' ? value : (value?.text ?? value?.summary ?? JSON.stringify(value));
        const artifacts = { consolidated: summary, merged: keys, count: keys.length };
        const result = ok(artifacts, {
          score: summary ? 0.8 : 0.4,
          confidence: 0.7,
          tokens: estimateTokens(summary),
          ms,
        });
        emitFeedback(deps.feedback, 'memory.consolidate', result, ctx);
        return { result };
      } catch (e) {
        return { result: fail(`memory.consolidate: ${e?.message ?? e}`) };
      }
    },
  };
}
