#!/usr/bin/env node
/**
 * closed-loop.test.mjs — 反馈驱动闭环调度器测试（task-58）
 * 覆盖：失败→reflect→replan→成功；成功→memory/learn；预算终止（tokens/ms）；
 *       循环检测（计划级 planHash + 算子级 loop 状态）；反馈统计影响选择（UCB）；
 *       调用树（iteration→plan/step/verify/reflect/replan/memory/learn + 算子子调用）。
 * 运行：node --check control/closed-loop.test.mjs && node control/closed-loop.test.mjs
 */

import {
  ClosedLoop,
  createClosedLoop,
  hashPlan,
  normalizeOpNode,
  createMemory,
  STATES,
  TERMINAL,
} from './closed-loop.mjs';
import { FeedbackBus } from './feedback-bus.mjs';

let passed = 0;
let failed = 0;
function check(name, cond, extra = '') {
  if (cond) { passed += 1; console.log(`  ok   ${name}`); }
  else { failed += 1; console.log(`  FAIL ${name}${extra ? ` — ${extra}` : ''}`); }
}
function section(t) { console.log(`\n## ${t}`); }
const near = (a, b, eps = 1e-9) => Math.abs(a - b) < eps;

// ---------------------------------------------------------------------------
section('失败→reflect→replan→成功');
{
  const memory = createMemory();
  const calls = [];
  let planCount = 0;
  const loop = new ClosedLoop({
    bus: new FeedbackBus({ jsonlPath: null }),
    memory,
    planner: (goal, ctx) => {
      planCount += 1;
      // 第一次计划用会失败的算子，replan 后（有 reflection）换成成功算子。
      if (ctx.reflection) {
        return { goal, why: 'replan', steps: [{ op: 'good.op', input: { v: 2 } }] };
      }
      return { goal, why: 'initial', steps: [{ op: 'bad.op', input: { v: 1 } }] };
    },
    executor: async (opId) => {
      calls.push(opId);
      if (opId === 'bad.op') return { opId, status: 'fail', code: 'IMPL_FAILED', result: { err: 'boom' }, error: 'TypeError', cost: { tokens: 10, ms: 5 }, durationMs: 5, children: [] };
      return { opId, status: 'ok', code: 'OK', result: { ok: true }, cost: { tokens: 10, ms: 5 }, durationMs: 5, children: [] };
    },
    verifier: (goal, results) => ({ pass: results.every((r) => r.status === 'ok'), score: results.every((r) => r.status === 'ok') ? 1 : 0, reason: 'verdict' }),
    reflector: (failure, plan, results) => ({ hypothesis: 'avoid bad.op', avoid: ['bad.op'], retry: true }),
    learner: async () => ({ lessons: [{ opId: 'good.op', avgSignal: 1 }], updated: true }),
  });

  const res = await loop.run('t');
  check('最终 state=done / success', res.state === 'done' && res.success === true, `state=${res.state}`);
  check('计划被调 2 次（initial + replan）', planCount === 2, `planCount=${planCount}`);
  check('调用序列 bad.op → good.op', calls.length === 2 && calls[0] === 'bad.op' && calls[1] === 'good.op', JSON.stringify(calls));
  check('历史含 reflect 与 replan', res.history.includes('reflect') && res.history.includes('replan'), JSON.stringify(res.history));
  check('历史状态机路径 plan→execute→verify→reflect→replan→…→done',
    res.history.join(',').includes('plan,execute,verify,reflect,replan') && res.history[res.history.length - 1] === 'done', JSON.stringify(res.history));
  check('迭代 2 次', res.iterations.length === 2, `iters=${res.iterations.length}`);
  check('第一轮 verify_fail', res.iterations[0].status === 'verify_fail', res.iterations[0].status);
  check('第二轮 success 且含 memory/learn', res.iterations[1].status === 'success' && res.iterations[1].memory != null && res.iterations[1].learn != null);
  check('memory 写入 1 条', memory.size === 1, `size=${memory.size}`);
  check('记忆含 planId/goal', memory.all()[0]?.goal === 't' && !!memory.all()[0]?.planId);
  check('失败归因含 bad.op', res.feedback.attribution.some((a) => a.target === 'bad.op'), JSON.stringify(res.feedback.attribution));
}

// ---------------------------------------------------------------------------
section('成功→memory.write→learn（无失败路径）');
{
  const memory = createMemory();
  let learned = false;
  const loop = createClosedLoop({
    bus: new FeedbackBus({ jsonlPath: null }),
    memory,
    planner: () => ({ goal: 'g', steps: [{ op: 'ok.op', input: {} }] }),
    executor: async (opId) => ({ opId, status: 'ok', code: 'OK', result: { ok: true }, cost: { tokens: 3, ms: 2 }, durationMs: 2, children: [] }),
    verifier: () => ({ pass: true, score: 0.95, reason: 'ok' }),
    learner: async () => { learned = true; return { lessons: [], updated: false }; },
  });
  const res = await loop.run('g');
  check('state=done 且不出现 reflect', res.state === 'done' && !res.history.includes('reflect'), JSON.stringify(res.history));
  check('history 含 memory.write 与 learn', res.history.includes('memory.write') && res.history.includes('learn'));
  check('memory 写入 1 条', memory.size === 1);
  check('learner 被调用', learned === true);
  check('verify score 传播到 memory', near(memory.all()[0].score, 0.95), JSON.stringify(memory.all()[0]));
}

// ---------------------------------------------------------------------------
section('预算终止（tokens 与 ms）');
{
  // token 预算：单步消耗 5 token，上限 9 → 第二轮进入时预算耗尽。
  let nT = 0;
  const loopT = new ClosedLoop({
    bus: new FeedbackBus({ jsonlPath: null }),
    budget: { maxIterations: 10, maxTokens: 9 },
    planner: () => ({ goal: 'g', steps: [{ op: 'op', input: { iter: nT++ } }] }),
    executor: async (opId) => ({ opId, status: 'fail', code: 'X', result: {}, cost: { tokens: 5, ms: 1 }, durationMs: 1, children: [] }),
    verifier: () => ({ pass: false, score: 0, reason: 'fail' }),
    reflector: () => ({ hypothesis: 'retry', avoid: [], retry: true }),
  });
  const r1 = await loopT.run('g');
  check('token 预算耗尽', r1.state === 'budget_exhausted', `state=${r1.state} reason=${r1.reason}`);
  check('spentTokens>=maxTokens', r1.budget.spentTokens >= 9, JSON.stringify(r1.budget));

  // ms 预算：单步耗时 4ms，上限 6 → 第二轮进入时耗尽。
  let nM = 0;
  const loopM = new ClosedLoop({
    bus: new FeedbackBus({ jsonlPath: null }),
    budget: { maxIterations: 10, maxMs: 6 },
    planner: () => ({ goal: 'g', steps: [{ op: 'op', input: { iter: nM++ } }] }),
    executor: async (opId) => ({ opId, status: 'fail', code: 'X', result: {}, cost: { tokens: 0, ms: 4 }, durationMs: 4, children: [] }),
    verifier: () => ({ pass: false, score: 0, reason: 'fail' }),
    reflector: () => ({ hypothesis: 'retry', avoid: [], retry: true }),
  });
  const r2 = await loopM.run('g');
  check('ms 预算耗尽', r2.state === 'budget_exhausted', `state=${r2.state} reason=${r2.reason}`);
}

// ---------------------------------------------------------------------------
section('最大迭代终止');
{
  let nI = 0;
  const loop = new ClosedLoop({
    bus: new FeedbackBus({ jsonlPath: null }),
    budget: { maxIterations: 3 },
    planner: () => ({ goal: 'g', steps: [{ op: 'op', input: { iter: nI++ } }] }),
    executor: async (opId) => ({ opId, status: 'fail', code: 'X', result: {}, cost: { tokens: 0, ms: 1 }, durationMs: 1, children: [] }),
    verifier: () => ({ pass: false, score: 0, reason: 'never' }),
    reflector: () => ({ hypothesis: 'retry', avoid: [], retry: true }),
  });
  const res = await loop.run('g');
  check('max_iterations 终止', res.state === 'max_iterations', `state=${res.state}`);
  check('迭代数=3', res.iterations.length === 3, `iters=${res.iterations.length}`);
}

// ---------------------------------------------------------------------------
section('循环检测（计划级 planHash 重复 + 算子级 loop 状态）');
{
  // 计划级：planner 在 replan 时返回与初始完全相同的计划 → loop_detected。
  const samePlan = { goal: 'g', steps: [{ op: 'same.op', input: { x: 1 } }] };
  const loopPlan = new ClosedLoop({
    bus: new FeedbackBus({ jsonlPath: null }),
    planner: () => ({ ...samePlan, steps: samePlan.steps.map((s) => ({ ...s })) }),
    executor: async (opId) => ({ opId, status: 'fail', code: 'X', result: {}, cost: { tokens: 0, ms: 1 }, durationMs: 1, children: [] }),
    verifier: () => ({ pass: false, score: 0, reason: 'fail' }),
    reflector: () => ({ hypothesis: 'retry', avoid: [], retry: true }),
  });
  const r1 = await loopPlan.run('g');
  check('计划级循环检测 loop_detected', r1.state === 'loop_detected', `state=${r1.state} reason=${r1.reason}`);
  check('reason 含 plan loop / already-seen', /plan loop|already-seen|identical/.test(r1.reason), r1.reason);

  // 算子级：executor 返回 status='loop' → 立即 loop_detected。
  const loopOp = new ClosedLoop({
    bus: new FeedbackBus({ jsonlPath: null }),
    planner: () => ({ goal: 'g', steps: [{ op: 'loopy.op', input: {} }] }),
    executor: async (opId) => ({ opId, status: 'loop', code: 'LOOP_DETECTED', result: {}, cost: { tokens: 0, ms: 1 }, durationMs: 1, children: [] }),
    verifier: () => ({ pass: false, score: 0, reason: 'x' }),
  });
  const r2 = await loopOp.run('g');
  check('算子级循环检测 loop_detected', r2.state === 'loop_detected' && /operator loop/.test(r2.reason), `state=${r2.state} reason=${r2.reason}`);

  check('hashPlan 稳定且敏感', hashPlan([{ op: 'a', input: 1 }]) === hashPlan([{ op: 'a', input: 1 }]) && hashPlan([{ op: 'a', input: 1 }]) !== hashPlan([{ op: 'a', input: 2 }]));
}

// ---------------------------------------------------------------------------
section('反馈统计影响选择（UCB / 预算再分配）');
{
  // 预填充反馈：good 历史正、bad 历史负 → selectOperator 应选 good。
  const bus = new FeedbackBus({ strategy: 'ucb1', jsonlPath: null });
  for (let i = 0; i < 3; i += 1) bus.submit({ opId: 'good.op', status: 'ok', score: 1 });
  for (let i = 0; i < 3; i += 1) bus.submit({ opId: 'bad.op', status: 'fail', score: 0 });
  const loop = new ClosedLoop({ bus });
  const sel = loop.selectOperator(['good.op', 'bad.op'], {});
  check('UCB1 选历史更好的 good.op', sel.chosen?.id === 'good.op', JSON.stringify(sel.chosen));
  check('选择返回 candidates 含 value/n', sel.candidates.every((c) => typeof c.value === 'number' && typeof c.n === 'number'));

  // 闭环内用 step.candidates 驱动选择（selectedBy='feedback'）。
  const picked = [];
  const loop2 = new ClosedLoop({
    bus,
    planner: () => ({ goal: 'g', steps: [{ candidates: ['bad.op', 'good.op'], input: {} }] }),
    executor: async (opId) => { picked.push(opId); return { opId, status: 'ok', code: 'OK', result: {}, cost: { tokens: 0, ms: 1 }, durationMs: 1, children: [] }; },
    verifier: () => ({ pass: true, score: 1, reason: 'ok' }),
  });
  const res = await loop2.run('g');
  check('闭环内选到 good.op 且 selectedBy=feedback', picked[0] === 'good.op' && res.iterations[0].steps[0].selectedBy === 'feedback', JSON.stringify(picked));

  // 预算再分配：基于聚合边际收益迁移。
  const re = loop.reallocateOperatorBudget({ total: 10, items: [{ id: 'good.op' }, { id: 'bad.op' }], shift: 0.2, threshold: 0.05 });
  check('预算从 bad.op 迁往 good.op', re.from === 'bad.op' && re.to === 'good.op' && re.moved > 0, JSON.stringify(re));
}

// ---------------------------------------------------------------------------
section('调用树（iteration→plan/step/verify/…/learn + 算子子调用）');
{
  const loop = new ClosedLoop({
    bus: new FeedbackBus({ jsonlPath: null }),
    planner: (goal, ctx) => (ctx.reflection
      ? { goal, steps: [{ op: 'good.op', input: {} }] }
      : { goal, steps: [{ op: 'bad.op', input: {} }] }),
    executor: async (opId) => {
      if (opId === 'bad.op') return { opId, status: 'fail', code: 'X', result: {}, cost: { tokens: 0, ms: 1 }, durationMs: 1, children: [{ opId: 'sub.op', status: 'fail', cost: { tokens: 0, ms: 1 }, durationMs: 1, children: [] }] };
      return { opId, status: 'ok', code: 'OK', result: {}, cost: { tokens: 0, ms: 1 }, durationMs: 1, children: [{ opId: 'sub.ok', status: 'ok', cost: { tokens: 0, ms: 1 }, durationMs: 1, children: [] }] };
    },
    verifier: (g, rs) => ({ pass: rs.every((r) => r.status === 'ok'), score: rs.every((r) => r.status === 'ok') ? 1 : 0, reason: 'v' }),
    reflector: () => ({ hypothesis: 'avoid bad', avoid: ['bad.op'], retry: true }),
  });
  const res = await loop.run('g');
  const kinds = res.trace.map((n) => n.kind);
  check('根节点 kind=root', res.tree.kind === 'root');
  check('调用树含 plan/execute 相关节点', kinds.includes('iteration') && kinds.includes('plan') && kinds.includes('verify'), JSON.stringify([...new Set(kinds)]));
  check('失败路径含 reflect/replan', kinds.includes('reflect') && kinds.includes('replan'));
  check('成功路径含 memory/learn', kinds.includes('memory') && kinds.includes('learn'));
  check('算子子调用挂到 step 节点', res.iterations[0].steps[0].children.length === 1 && res.iterations[0].steps[0].children[0].opId === 'sub.op', JSON.stringify(res.iterations[0].steps[0].children.map((c) => c.opId)));
  // 树中所有节点的 parent 链接闭合（除根外都有 parent 指向已存在节点 id）。
  const ids = new Set(res.trace.map((n) => n.id));
  const orphan = res.trace.filter((n) => n.depth > 0 && !ids.has(n.parent));
  check('调用树 parent 链接闭合（无孤儿）', orphan.length === 0, JSON.stringify(orphan.map((n) => n.id)));
}

// ---------------------------------------------------------------------------
section('归一化 / 常量');
{
  check('STATES 含 12 态', STATES.length === 12 && STATES.includes('learn') && STATES.includes('done'), JSON.stringify(STATES));
  check('TERMINAL 5 种', Object.keys(TERMINAL).length === 5 && TERMINAL.done === 'goal_achieved');
  const n = normalizeOpNode({ opId: 'x', status: 'ok', result: { a: 1 }, cost: { tokens: 2, ms: 3 }, durationMs: 4, children: [{ opId: 'y', status: 'ok', cost: {}, durationMs: 1 }] });
  check('normalizeOpNode 补 cost/children/depth', n.cost.tokens === 2 && n.children.length === 1 && n.children[0].depth === 1 && n.children[0].cost.ms === 0, JSON.stringify(n));
}

// ---------------------------------------------------------------------------
console.log(`\n结果：${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
