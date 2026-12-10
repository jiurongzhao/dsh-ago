// verification.llm_judge / verification.self_consistency — L0 handlers。
// 统一返回 OperatorResult。judge / model 均可注入（默认 stub），便于测试。
// 参考：Self-Consistency（Wang et al., ICLR 2023）、LLM-as-a-Judge（MT-Bench, Zheng et al. 2023）。
import { ok, fail, partial, pick, timed, estimateTokens, emitFeedback } from './_opresult.mjs';

export const id = ['verification.llm_judge', 'verification.self_consistency'];
export const level = 'L0';

export function create(deps = {}) {
  return {
    // 判定器：judge({statement, question?, groundTruth?}) -> {verdict, score, rationale}
    'verification.llm_judge': async (input, ctx) => {
      const judge = pick(deps, 'judge');
      const statement = input?.statement ?? input?.content ?? input?.text ?? '';
      if (!statement) return { result: fail('verification.llm_judge: `statement` is required') };
      try {
        const { value, ms } = await timed(() => judge({
          statement,
          question: input?.question ?? null,
          groundTruth: input?.groundTruth ?? null,
        }));
        const verdict = !!value?.verdict;
        const score = clampScore(value?.score, verdict ? 0.6 : 0);
        const artifacts = {
          verdict,
          score,
          rationale: value?.rationale ?? '',
        };
        const result = ok(artifacts, {
          score: verdict ? Math.max(0.5, score) : Math.min(0.5, score),
          confidence: value?.confidence ?? 0.8,
          tokens: estimateTokens(value?.rationale),
          ms,
        });
        emitFeedback(deps.feedback, 'verification.llm_judge', result, ctx);
        return { result };
      } catch (e) {
        return { result: fail(`verification.llm_judge: ${e?.message ?? e}`) };
      }
    },

    // 自洽性：多次采样 + 多数投票。model({prompt}) -> string 答案。
    'verification.self_consistency': async (input, ctx) => {
      const model = pick(deps, 'model');
      const question = input?.question ?? input?.prompt ?? '';
      if (!question) return { result: fail('verification.self_consistency: `question` is required') };
      const n = Number.isFinite(input?.samples) && input.samples >= 1 ? Math.floor(input.samples) : 3;
      const samples = [];
      const votes = new Map();
      let tokens = 0;
      let ms = 0;
      try {
        for (let i = 0; i < n; i += 1) {
          const { value, ms: m } = await timed(() => model({ prompt: question, sample: i, samples: n }));
          const answer = typeof value === 'string' ? value : (value?.text ?? String(value));
          samples.push(answer);
          tokens += estimateTokens(answer);
          ms += m;
          votes.set(answer, (votes.get(answer) ?? 0) + 1);
        }
        const ranked = [...votes.entries()].sort((a, b) => b[1] - a[1]);
        const best = ranked[0];
        const agreement = best ? best[1] / n : 0;
        const artifacts = { answer: best?.[0] ?? null, samples, votes: Object.fromEntries(votes), agreement, n };
        const result = ok(artifacts, { score: agreement, confidence: agreement, tokens, ms });
        emitFeedback(deps.feedback, 'verification.self_consistency', result, ctx);
        return { result };
      } catch (e) {
        return { result: fail(`verification.self_consistency: ${e?.message ?? e}`) };
      }
    },
  };
}

function clampScore(v, fallback) {
  if (!Number.isFinite(v)) return fallback;
  return Math.min(1, Math.max(0, v));
}
