// thinking.best_of_n / thinking.tot — 思考域候选生成/搜索策略（task-57）。
// 统一返回 OperatorResult；model / verifier / scorer 均可注入（默认 stub）。
// 参考：Best-of-N 采样（Inference-time scaling）、Tree of Thoughts（Yao et al., NeurIPS 2023）。
import { ok, fail, pick, timed, estimateTokens, emitFeedback } from './_opresult.mjs';

export const id = ['thinking.best_of_n', 'thinking.tot'];
export const level = 'L0';

export function create(deps = {}) {
  return {
    // 生成 n 个候选并打分，返回最佳。model({prompt}) -> string；scorer({text,prompt}) -> number|{score}。
    'thinking.best_of_n': async (input, ctx) => {
      const model = pick(deps, 'model');
      const scorer = pick(deps, 'scorer');
      const prompt = input?.prompt ?? input?.problem ?? '';
      if (!prompt) return { result: fail('thinking.best_of_n: `prompt` is required') };
      const n = Number.isFinite(input?.n) && input.n >= 1 ? Math.floor(input.n) : 3;
      const candidates = [];
      let tokens = 0;
      let ms = 0;
      try {
        for (let i = 0; i < n; i += 1) {
          const { value: text, ms: m1 } = await timed(() => model({ prompt, i, n }));
          const t = typeof text === 'string' ? text : (text?.text ?? String(text));
          const { value: sc, ms: m2 } = await timed(() => scorer({ text: t, prompt, i }));
          const score = typeof sc === 'number' ? sc : (sc?.score ?? 0.5);
          candidates.push({ text: t, score: clamp(score) });
          tokens += estimateTokens(t);
          ms += m1 + m2;
        }
        candidates.sort((a, b) => b.score - a.score);
        const best = candidates[0] ?? null;
        const artifacts = { best, candidates, n };
        const result = ok(artifacts, {
          score: best?.score ?? 0,
          confidence: n > 1 ? margin(candidates) : 0.5,
          tokens,
          ms,
        });
        emitFeedback(deps.feedback, 'thinking.best_of_n', result, ctx);
        return { result };
      } catch (e) {
        return { result: fail(`thinking.best_of_n: ${e?.message ?? e}`) };
      }
    },

    // 树搜索（best-first）：model 生成分支，verifier 打分 + 阈值剪枝，预算控制节点数/深度。
    'thinking.tot': async (input, ctx) => {
      const model = pick(deps, 'model');
      const verifier = pick(deps, 'verifier');
      const problem = input?.problem ?? input?.prompt ?? '';
      if (!problem) return { result: fail('thinking.tot: `problem` is required') };
      const maxNodes = Number.isFinite(input?.maxNodes) && input.maxNodes >= 1 ? Math.floor(input.maxNodes) : 8;
      const maxDepth = Number.isFinite(input?.maxDepth) && input.maxDepth >= 1 ? Math.floor(input.maxDepth) : 3;
      const branchFactor = Number.isFinite(input?.branchFactor) && input.branchFactor >= 1 ? Math.floor(input.branchFactor) : 2;
      const threshold = Number.isFinite(input?.threshold) ? input.threshold : 0.5;
      let tokens = 0;
      let ms = 0;
      let nodeCount = 0;
      try {
        let best = { path: [], score: -Infinity, terminal: false };
        let frontier = [{ path: [], depth: 0, score: 1 }]; // 根节点优先
        while (frontier.length && nodeCount < maxNodes) {
          frontier.sort((a, b) => b.score - a.score);
          const node = frontier.shift();
          if (node.depth >= maxDepth) {
            if (node.score > best.score) best = { path: node.path, score: node.score, terminal: true };
            continue;
          }
          for (let b = 0; b < branchFactor && nodeCount < maxNodes; b += 1) {
            const { value: step, ms: m1 } = await timed(() => model({ problem, path: node.path, branch: b, branchFactor }));
            const s = typeof step === 'string' ? step : (step?.text ?? String(step));
            const childPath = [...node.path, s];
            const { value: v, ms: m2 } = await timed(() => verifier({ problem, path: childPath }));
            const score = clamp(typeof v === 'number' ? v : (v?.score ?? 0.5));
            nodeCount += 1;
            tokens += estimateTokens(s) + estimateTokens(v?.rationale);
            ms += m1 + m2;
            if (score >= threshold || childPath.length >= maxDepth) {
              frontier.push({ path: childPath, depth: node.depth + 1, score });
              if (score > best.score) best = { path: childPath, score, terminal: childPath.length >= maxDepth };
            }
            // 低于阈值 → 剪枝（pruned），不计入 frontier
          }
        }
        const artifacts = {
          best: best.path,
          bestScore: best.score === -Infinity ? null : best.score,
          terminal: best.terminal,
          nodes: nodeCount,
          maxNodes,
          maxDepth,
          branchFactor,
          threshold,
          budgetExhausted: nodeCount >= maxNodes,
        };
        const result = ok(artifacts, {
          score: clamp(best.score === -Infinity ? 0 : best.score),
          confidence: best.terminal ? 0.7 : 0.4,
          tokens,
          ms,
        });
        emitFeedback(deps.feedback, 'thinking.tot', result, ctx);
        return { result };
      } catch (e) {
        return { result: fail(`thinking.tot: ${e?.message ?? e}`) };
      }
    },
  };
}

function clamp(v) {
  if (!Number.isFinite(v)) return 0.5;
  return Math.min(1, Math.max(0, v));
}

// 最佳与次佳的差距 → 置信度（差距越大越自信）。
function margin(sorted) {
  if (sorted.length < 2) return 0.5;
  return clamp(0.5 + (sorted[0].score - sorted[1].score));
}
