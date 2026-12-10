// reflection.reflect / meta.replan — 反思与重规划（task-57）。
// 统一返回 OperatorResult；model 可注入（默认 stub）。
// 参考：Reflexion（Shinn et al., NeurIPS 2023）、ReAct/Replan（自我纠错重规划）。
import { ok, fail, pick, timed, estimateTokens, emitFeedback } from './_opresult.mjs';

export const id = ['reflection.reflect', 'meta.replan'];
export const level = 'L0';

export function create(deps = {}) {
  return {
    // 失败 → 反思文本 + plan patch。model({error, trace?, plan?}) -> {reflection, patch} | string。
    'reflection.reflect': async (input, ctx) => {
      const model = pick(deps, 'model');
      const error = input?.error ?? input?.message ?? null;
      if (!error) return { result: fail('reflection.reflect: `error` is required') };
      try {
        const { value, ms } = await timed(() => model({
          error,
          trace: input?.trace ?? null,
          plan: input?.plan ?? null,
          attempt: input?.attempt ?? null,
        }));
        const reflection = typeof value === 'string' ? value : (value?.reflection ?? String(value?.text ?? ''));
        const patch = typeof value === 'object' && value ? (value.patch ?? null) : null;
        const learnings = typeof value === 'object' && Array.isArray(value?.learnings) ? value.learnings : [];
        const artifacts = { reflection, patch, learnings, error };
        const result = ok(artifacts, {
          score: patch ? 0.7 : 0.5,
          confidence: 0.6,
          tokens: estimateTokens(reflection),
          ms,
        });
        emitFeedback(deps.feedback, 'reflection.reflect', result, ctx);
        return { result };
      } catch (e) {
        return { result: fail(`reflection.reflect: ${e?.message ?? e}`) };
      }
    },

    // 基于错误生成新 plan（plan 作为数据放 artifacts，交由调度器另行执行）。
    'meta.replan': async (input, ctx) => {
      const model = pick(deps, 'model');
      const error = input?.error ?? null;
      if (!error) return { result: fail('meta.replan: `error` is required') };
      try {
        const { value, ms } = await timed(() => model({
          error,
          goal: input?.goal ?? null,
          plan: input?.plan ?? null,
          task: 'replan',
        }));
        // 归一化：接受 {plan}|{steps}|数组|{goal,steps}，产出 {goal, steps[]}。
        const raw = value;
        let steps;
        let goal = input?.goal ?? null;
        if (Array.isArray(raw)) steps = raw;
        else if (raw && typeof raw === 'object') {
          if (Array.isArray(raw.steps)) steps = raw.steps;
          else if (Array.isArray(raw.plan)) steps = raw.plan;
          else if (raw.plan && Array.isArray(raw.plan.steps)) { steps = raw.plan.steps; goal = raw.plan.goal ?? goal; }
          goal = raw.goal ?? goal;
        }
        if (!Array.isArray(steps)) steps = [{ op: 'meta.replan', input: { error } }];
        const plan = { goal: goal ?? 'recover', steps };
        const artifacts = { plan, error, reason: (raw && typeof raw === 'object') ? (raw.reason ?? null) : String(raw) };
        const result = ok(artifacts, {
          score: Array.isArray(plan?.steps) && plan.steps.length ? 0.7 : 0.4,
          confidence: 0.6,
          tokens: estimateTokens(JSON.stringify(plan)),
          ms,
        });
        emitFeedback(deps.feedback, 'meta.replan', result, ctx);
        return { result };
      } catch (e) {
        return { result: fail(`meta.replan: ${e?.message ?? e}`) };
      }
    },
  };
}
