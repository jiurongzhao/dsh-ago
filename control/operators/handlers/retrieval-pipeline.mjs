// retrieval.query_rewrite / retrieve / rerank / verify — 检索流水线（task-57）。
// 统一返回 OperatorResult；fetch / model / verify 可注入（默认 stub）。
// 参考：RAG（Lewis et al., 2020）、Self-RAG（Asai et al., 2023）、CRAG（Yan et al., 2024）。
import { ok, fail, pick, timed, estimateTokens, emitFeedback } from './_opresult.mjs';

export const id = ['retrieval.query_rewrite', 'retrieval.retrieve', 'retrieval.rerank', 'retrieval.verify'];
export const level = 'L0';

export function create(deps = {}) {
  return {
    // 查询改写：把口语/含糊 query 改写为多个检索友好的 query。
    'retrieval.query_rewrite': async (input, ctx) => {
      const model = pick(deps, 'model');
      const query = input?.query ?? '';
      if (!query) return { result: fail('retrieval.query_rewrite: `query` is required') };
      try {
        const { value, ms } = await timed(() => model({ query, history: input?.history ?? null, task: 'rewrite' }));
        const rewrites = Array.isArray(value) ? value
          : Array.isArray(value?.rewrites) ? value.rewrites
          : [typeof value === 'string' ? value : (value?.text ?? query)];
        const chosen = rewrites[0] ?? query;
        const artifacts = { original: query, rewrites, chosen };
        const result = ok(artifacts, {
          score: chosen !== query ? 0.8 : 0.5,
          confidence: 0.7,
          tokens: estimateTokens(rewrites.join(' ')),
          ms,
        });
        emitFeedback(deps.feedback, 'retrieval.query_rewrite', result, ctx);
        return { result };
      } catch (e) {
        return { result: fail(`retrieval.query_rewrite: ${e?.message ?? e}`) };
      }
    },

    // 检索：fetch(query) -> [{id,text,score}]（注入 fetch；默认 stub 返回 1 条）。
    'retrieval.retrieve': async (input, ctx) => {
      const fetchFn = pick(deps, 'fetch');
      const query = input?.query ?? '';
      if (!query) return { result: fail('retrieval.retrieve: `query` is required') };
      const k = Number.isFinite(input?.k) && input.k >= 1 ? Math.floor(input.k) : 5;
      try {
        const { value, ms } = await timed(() => fetchFn(query, input?.corpus ?? null));
        const hits = (Array.isArray(value) ? value : []).map((h, i) => ({
          id: h?.id ?? `h${i}`,
          text: h?.text ?? String(h ?? ''),
          score: typeof h?.score === 'number' ? h.score : 0.5,
        })).sort((a, b) => b.score - a.score).slice(0, k);
        const artifacts = { query, hits, k, total: Array.isArray(value) ? value.length : 0 };
        const result = ok(artifacts, {
          score: hits.length ? Math.max(0.3, hits[0].score) : 0,
          confidence: hits.length ? 0.6 : 0.3,
          tokens: estimateTokens(hits.map((h) => h.text).join(' ')),
          ms,
        });
        emitFeedback(deps.feedback, 'retrieval.retrieve', result, ctx);
        return { result };
      } catch (e) {
        return { result: fail(`retrieval.retrieve: ${e?.message ?? e}`) };
      }
    },

    // 重排：对候选按相关性打分并排序（注入 model 打分，默认用候选自带 score）。
    'retrieval.rerank': async (input, ctx) => {
      const model = pick(deps, 'model');
      const query = input?.query ?? '';
      const candidates = Array.isArray(input?.candidates) ? input.candidates : [];
      if (!query || !candidates.length) return { result: fail('retrieval.rerank: `query` and non-empty `candidates` are required') };
      const k = Number.isFinite(input?.k) && input.k >= 1 ? Math.floor(input.k) : candidates.length;
      try {
        const ranked = [];
        let tokens = 0;
        let ms = 0;
        for (const c of candidates) {
          const text = typeof c === 'string' ? c : (c?.text ?? String(c ?? ''));
          const id = typeof c === 'object' && c ? (c.id ?? text) : text;
          const { value, ms: m } = await timed(() => model({ query, candidate: text, task: 'rerank' }));
          const score = typeof value === 'number' ? value : (value?.score ?? (typeof c === 'object' ? (c.score ?? 0.5) : 0.5));
          ranked.push({ id, text, score: clamp(score) });
          tokens += estimateTokens(text);
          ms += m;
        }
        ranked.sort((a, b) => b.score - a.score);
        const top = ranked.slice(0, k);
        const artifacts = { query, ranked: top, all: ranked, k };
        const result = ok(artifacts, {
          score: top.length ? top[0].score : 0,
          confidence: top.length > 1 ? clamp(0.5 + (top[0].score - top[1].score)) : 0.5,
          tokens,
          ms,
        });
        emitFeedback(deps.feedback, 'retrieval.rerank', result, ctx);
        return { result };
      } catch (e) {
        return { result: fail(`retrieval.rerank: ${e?.message ?? e}`) };
      }
    },

    // 校验：evidence 是否支持 claim（RAG/Self-RAG/CRAG 的 groundedness 检查）。
    'retrieval.verify': async (input, ctx) => {
      const verify = pick(deps, 'verify');
      const claim = input?.claim ?? '';
      if (!claim) return { result: fail('retrieval.verify: `claim` is required') };
      try {
        const { value, ms } = await timed(() => verify({
          claim,
          evidence: input?.evidence ?? input?.context ?? null,
        }));
        const verdict = value?.verdict === true || value?.supported === true;
        const score = clamp(typeof value?.score === 'number' ? value.score : (verdict ? 0.8 : 0.3));
        const artifacts = {
          claim,
          verdict,
          supported: verdict,
          score,
          rationale: value?.rationale ?? '',
        };
        const result = ok(artifacts, {
          score: verdict ? Math.max(0.5, score) : Math.min(0.5, score),
          confidence: value?.confidence ?? 0.7,
          tokens: estimateTokens(value?.rationale),
          ms,
        });
        emitFeedback(deps.feedback, 'retrieval.verify', result, ctx);
        return { result };
      } catch (e) {
        return { result: fail(`retrieval.verify: ${e?.message ?? e}`) };
      }
    },
  };
}

function clamp(v) {
  if (!Number.isFinite(v)) return 0.5;
  return Math.min(1, Math.max(0, v));
}
