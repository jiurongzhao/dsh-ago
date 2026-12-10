#!/usr/bin/env node
/**
 * cognitive-scheduler.test.mjs — 认知调度器测试（task-71）
 * 覆盖：目标栈（压/弹/完成/回退 + 子目标分解）、注意力（focus/优先级）、UCB 选择、
 *       规则/LLM 注入策略、预算（分配 + 耗尽）、失败→reflect→replan→成功、
 *       循环检测（算子签名 + 子目标深度）、feedback 统计联动（信用/失败归因）。
 * 运行：node --check control/cognitive-scheduler.test.mjs && node control/cognitive-scheduler.test.mjs
 */

import {
  CognitiveScheduler,
  createCognitiveScheduler,
  GoalStack,
  WorkingMemory,
  Attention,
  Budget,
  defaultRuleSelect,
  normalizeCandidate,
  goalText,
  opSignature,
  STATES,
  TERMINAL,
  DEFAULT_BUDGET,
} from './cognitive-scheduler.mjs';
import { FeedbackBus, createFeedbackBus } from './feedback-bus.mjs';

let passed = 0;
let failed = 0;
function check(name, cond, extra = '') {
  if (cond) { passed += 1; console.log(`  ok   ${name}`); }
  else { failed += 1; console.log(`  FAIL ${name}${extra ? ` — ${extra}` : ''}`); }
}
function section(t) { console.log(`\n## ${t}`); }

// ---------------------------------------------------------------------------
section('目标栈：压栈 / 完成 / 回退 / 弹出');
{
  const gs = new GoalStack();
  const A = gs.push('A');
  const B = gs.push('B', { parentId: A.id });
  const C = gs.push('C', { parentId: B.id });
  check('压栈 size=3，栈顶=C', gs.size === 3 && gs.peek().goal === 'C', `size=${gs.size}`);
  check('子目标 parentId 链正确', B.parentId === A.id && C.parentId === B.id);
  check('深度逐层递增', A.depth === 0 && B.depth === 1 && C.depth === 2, `${A.depth}/${B.depth}/${C.depth}`);
  check('父记录 children', A.children.includes(B.id) && B.children.includes(C.id), JSON.stringify(A.children));

  const doneC = gs.complete(C.id);
  check('complete(C) 移除 C 并标记 achieved', gs.size === 2 && gs.peek().goal === 'B' && doneC[0].status === 'achieved', gs.peek()?.goal);

  const rbB = gs.rollback(B.id);
  check('rollback(B) 移除 B 并标记 aborted', gs.size === 1 && gs.peek().goal === 'A' && rbB[0].status === 'aborted', gs.peek()?.goal);

  gs.complete(A.id);
  check('complete(A) 清空栈', gs.size === 0, `size=${gs.size}`);

  // pop 语义
  const g2 = new GoalStack();
  g2.push('X');
  const popped = g2.pop();
  check('pop 弹出并标记 aborted', g2.size === 0 && popped.goal === 'X' && popped.status === 'aborted');

  // snapshot 归档
  const snap = gs.snapshot();
  check('snapshot 归档 completed/aborted', snap.completed.length === 2 && snap.aborted.length === 1, JSON.stringify(snap));
}

// ---------------------------------------------------------------------------
section('工作记忆：容量 / 淘汰');
{
  const wm = new WorkingMemory({ capacity: 2 });
  wm.write({ id: 'x', priority: 0 });
  wm.write({ id: 'y', priority: 10 });
  wm.write({ id: 'z', priority: 5 });
  check('超容量淘汰最低优先级 x', wm.size === 2 && !wm.read().some((i) => i.id === 'x'), JSON.stringify(wm.read().map((i) => i.id)));
  check('保留 y/z', wm.read().some((i) => i.id === 'y') && wm.read().some((i) => i.id === 'z'));
  const before = wm.read().map((i) => i.activation);
  wm.decayAll();
  check('decayAll 衰减激活', wm.read().every((i) => i.activation < 1), JSON.stringify(before));
  wm.forget('y');
  check('forget 移除', wm.size === 1 && !wm.read().some((i) => i.id === 'y'));
}

// ---------------------------------------------------------------------------
section('注意力：focus 集合 / 优先级');
{
  const att = new Attention({ maxFocus: 2 });
  const focus = att.focus([
    { id: 'a', salience: 1, relevance: 1 },
    { id: 'b', salience: 2, relevance: 2 },
    { id: 'c', salience: 0.5, relevance: 1 },
  ]);
  check('保留前 2 高优先级', focus.length === 2 && focus[0].id === 'b' && focus[1].id === 'a', JSON.stringify(focus.map((f) => f.id)));
  check('priority 打分 = salience×relevance', att.priority('b') === 4 && att.priority('a') === 1, `${att.priority('b')}/${att.priority('a')}`);
  check('current 与 focus 一致', att.current().length === 2);
  att.reset();
  check('reset 清空', att.current().length === 0 && att.snapshot().focus.length === 0);
}

// ---------------------------------------------------------------------------
section('预算：耗尽 / 分配');
{
  const b = new Budget({ maxTokens: 10, maxMs: 100, maxCalls: 3, maxIterations: 2 });
  b.spend({ tokens: 9 });
  check('9 tokens 未耗尽', !b.exhausted());
  b.spend({ tokens: 1 });
  check('10 tokens 耗尽 + 原因含 tokens', b.exhausted() && b.reason().includes('tokens'), b.reason());
  const r = b.remaining();
  check('remaining 正确', r.tokens === 0 && r.calls === 3 && r.iterations === 2, JSON.stringify(r));

  const b2 = new Budget({ maxCalls: 2 });
  b2.spend({ calls: 1 });
  check('1 调用未耗尽', !b2.exhausted());
  b2.spend({ calls: 1 });
  check('2 调用耗尽', b2.exhausted() && b2.reason().includes('calls'));

  const bus = createFeedbackBus({ jsonlPath: null });
  const sched = new CognitiveScheduler({ bus });
  const alloc = sched.allocateBudget({ total: 10, items: [{ id: 'low', cost: 2, benefit: 0.2 }, { id: 'high', cost: 1, benefit: 0.9 }] });
  check('预算从低边际迁往高边际', alloc.from === 'low' && alloc.to === 'high' && alloc.moved > 0, JSON.stringify(alloc));
  check('迁移后 high 分配 > low', alloc.alloc.high > alloc.alloc.low, JSON.stringify(alloc.alloc));
}

// ---------------------------------------------------------------------------
section('策略：UCB / 规则 / LLM 注入');
{
  // UCB 探索：n 小的候选（同等 avgSignal）获得更大探索奖励
  const bus = createFeedbackBus({ jsonlPath: null });
  bus.submit({ opId: 'a.op', status: 'ok', score: 1, cost: { tokens: 0, ms: 0 } });
  bus.submit({ opId: 'a.op', status: 'ok', score: 1, cost: { tokens: 0, ms: 0 } });
  bus.submit({ opId: 'a.op', status: 'ok', score: 1, cost: { tokens: 0, ms: 0 } });
  bus.submit({ opId: 'b.op', status: 'ok', score: 1, cost: { tokens: 0, ms: 0 } });
  const sched = new CognitiveScheduler({ bus, strategy: 'ucb' });
  const sel = await sched.selectOperator(['a.op', 'b.op'], { strategy: 'ucb' });
  check('UCB 探索未充分采样的 b.op', sel.chosen?.id === 'b.op', JSON.stringify({ id: sel.chosen?.id, value: sel.chosen?.value, n: sel.chosen?.n }));

  // UCB 利用：同 n 下高 avgSignal 胜出
  const bus2 = createFeedbackBus({ jsonlPath: null });
  bus2.submit({ opId: 'bad.op', status: 'fail', score: 0, cost: { tokens: 0, ms: 0 } });
  bus2.submit({ opId: 'good.op', status: 'ok', score: 1, cost: { tokens: 0, ms: 0 } });
  const sched2 = new CognitiveScheduler({ bus: bus2, strategy: 'ucb' });
  const sel2 = await sched2.selectOperator(['bad.op', 'good.op'], { strategy: 'ucb' });
  check('UCB 利用高信用 good.op', sel2.chosen?.id === 'good.op', sel2.chosen?.id);

  // 规则策略（注入）
  const sched3 = new CognitiveScheduler({ bus: createFeedbackBus({ jsonlPath: null }), strategy: 'rule', ruleSelect: (cands) => cands.find((c) => c.id === 'rule.op') });
  const sel3 = await sched3.selectOperator(['a.op', 'rule.op'], { strategy: 'rule' });
  check('规则策略命中注入 ruleSelect', sel3.chosen?.id === 'rule.op' && sel3.strategy === 'rule', sel3.chosen?.id);

  // 默认规则 + avoid（用默认 ruleSelect 的调度器）
  const schedDefault = new CognitiveScheduler({ bus: createFeedbackBus({ jsonlPath: null }), strategy: 'rule' });
  const sel4 = await schedDefault.selectOperator(['bad.op', 'good.op'], { strategy: 'rule', avoid: ['bad.op'] });
  check('规则策略 avoid 过滤 bad.op', sel4.chosen?.id === 'good.op', sel4.chosen?.id);

  // LLM 注入
  const sched5 = new CognitiveScheduler({ bus: createFeedbackBus({ jsonlPath: null }), llmSelect: async (cands) => cands.find((c) => c.id === 'llm.op') });
  const sel5 = await sched5.selectOperator(['a.op', 'llm.op', 'b.op'], { strategy: 'llm' });
  check('LLM 注入命中 llm.op', sel5.chosen?.id === 'llm.op' && sel5.strategy === 'llm', sel5.chosen?.id);
}

// ---------------------------------------------------------------------------
section('失败 → reflect → replan → 成功');
{
  const calls = [];
  const bus = createFeedbackBus({ jsonlPath: null });
  const sched = new CognitiveScheduler({
    bus,
    strategy: 'rule',
    executor: async (opId) => {
      calls.push(opId);
      if (opId === 'bad.op') return { opId, status: 'fail', code: 'X', error: 'TypeError', cost: { tokens: 1, ms: 1 }, durationMs: 1, children: [] };
      return { opId, status: 'ok', code: 'OK', result: { ok: true }, cost: { tokens: 1, ms: 1 }, durationMs: 1, children: [] };
    },
  });
  const res = await sched.run({ goal: 'demo', operators: ['bad.op', 'good.op'] }, {});
  check('最终 success / done', res.success === true && res.state === 'done', `state=${res.state}`);
  check('调用序列 bad.op → good.op', calls.length === 2 && calls[0] === 'bad.op' && calls[1] === 'good.op', JSON.stringify(calls));
  check('历史含 reflect', res.history.includes('reflect'), JSON.stringify(res.history));
  check('状态机路径 observe→attend→select→execute→verify→reflect→update',
    res.history.join(',').includes('observe,attend,select,execute,verify,reflect,update'), JSON.stringify(res.history));
  check('目标完成归档', res.goals.completed.length === 1 && res.goals.completed[0].goal.goal === 'demo', JSON.stringify(res.goals.completed));
  check('第一轮 verify_fail / 第二轮 success', res.iterations[0].status === 'verify_fail' && res.iterations[1].status === 'success', `${res.iterations[0].status}/${res.iterations[1]?.status}`);
}

// ---------------------------------------------------------------------------
section('循环检测：算子签名重复');
{
  const sched = new CognitiveScheduler({
    bus: createFeedbackBus({ jsonlPath: null }),
    strategy: 'ucb',
    loopThreshold: 3,
    executor: async (opId) => ({ opId, status: 'fail', code: 'X', error: 'e', cost: { tokens: 0, ms: 0 }, durationMs: 0, children: [] }),
  });
  const res = await sched.run({ goal: 'g', operators: ['bad.op'] }, {});
  check('循环检测终止 loop_detected', res.state === 'loop_detected' && res.reason.includes('operator loop'), `state=${res.state} reason=${res.reason}`);
  check('三轮后触发（阈值 3）', res.iterations.length === 3, `iters=${res.iterations.length}`);
}

// ---------------------------------------------------------------------------
section('子目标分解（_replan decompose）+ 深度保护');
{
  const sched = new CognitiveScheduler({ bus: createFeedbackBus({ jsonlPath: null }), maxSubgoalDepth: 2 });
  sched.goals.push('P');
  const active = sched.goals.peek();
  const r = await sched._replan(active, { replan: true, subgoals: [{ goal: 'S1' }, { goal: 'S2' }], avoid: ['x.op'] }, {});
  check('decompose 压入 2 子目标', r.kind === 'decompose' && r.pushed.length === 2 && sched.goals.size === 3, JSON.stringify(r));
  check('子目标 parent/avoid 正确', sched.goals.peek().goal === 'S2' && sched.goals.peek().parentId === active.id && sched.goals.peek().meta.avoid.includes('x.op'), JSON.stringify(sched.goals.peek()));

  // 深度保护：maxSubgoalDepth=1，子目标（depth=1）再分解 → loop_detected
  const deep = new CognitiveScheduler({
    bus: createFeedbackBus({ jsonlPath: null }),
    strategy: 'ucb',
    maxSubgoalDepth: 1,
    loopThreshold: 100, // 关闭算子签名循环，专门验证深度保护
    executor: async (opId) => ({ opId, status: 'fail', code: 'X', error: 'e', cost: { tokens: 0, ms: 0 }, durationMs: 0, children: [] }),
    reflector: () => ({ replan: true, subgoals: [{ goal: 'S', operators: ['bad.op'] }], avoid: ['bad.op'] }),
  });
  const resDeep = await deep.run({ goal: 'P', operators: ['bad.op'] }, {});
  check('子目标深度保护触发 loop_detected', resDeep.state === 'loop_detected' && resDeep.reason.includes('subgoal depth'), `state=${resDeep.state} reason=${resDeep.reason}`);
}

// ---------------------------------------------------------------------------
section('feedback 统计联动（信用 / 失败归因）');
{
  const bus = createFeedbackBus({ jsonlPath: null });
  const sched = new CognitiveScheduler({
    bus,
    strategy: 'rule',
    executor: async (opId) => (opId === 'bad.op'
      ? { opId, status: 'fail', code: 'X', error: 'TypeError', cost: { tokens: 2, ms: 3 }, durationMs: 3, children: [] }
      : { opId, status: 'ok', code: 'OK', result: {}, cost: { tokens: 2, ms: 3 }, durationMs: 3, children: [] }),
  });
  const res = await sched.run({ goal: 'demo', operators: ['bad.op', 'good.op'] }, {});
  const agg = res.feedback.aggregates;
  const bad = agg.find((a) => a.key === 'bad.op');
  const good = agg.find((a) => a.key === 'good.op');
  check('bad.op 聚合 fail=1', bad && bad.calls === 1 && bad.fail === 1, JSON.stringify(bad));
  check('good.op 聚合 ok=1', good && good.ok === 1, JSON.stringify(good));
  check('失败归因含 bad.op', res.feedback.attribution.some((a) => a.target === 'bad.op'), JSON.stringify(res.feedback.attribution.map((a) => a.target)));
  check('算子反馈带 planId/sessionId', bus.units.some((u) => u.opId === 'bad.op' && !!u.planId && !!u.sessionId));
  check('信用树：算子反馈挂在 iteration 下', bus.units.some((u) => u.opId === 'bad.op' && !!u.parentId));
  // 选择受反馈影响：bad.op 失败后 avgSignal 下降
  const signals = new Map(agg.map((a) => [a.key, a.avgSignal]));
  check('失败算子 avgSignal < 成功算子', (signals.get('bad.op') ?? 0) < (signals.get('good.op') ?? 0), `${signals.get('bad.op')} vs ${signals.get('good.op')}`);
}

// ---------------------------------------------------------------------------
section('取消 / 放弃');
{
  const sched = new CognitiveScheduler({
    bus: createFeedbackBus({ jsonlPath: null }),
    strategy: 'ucb',
    executor: async () => ({ opId: 'a.op', status: 'ok', code: 'OK', result: {}, cost: { tokens: 0, ms: 0 }, durationMs: 0, children: [] }),
  });
  const res = await sched.run({ goal: 'g', operators: ['a.op'] }, { cancelToken: { cancelled: true } });
  check('取消终止 cancelled', res.state === 'cancelled' && res.reason.includes('cancel'), `state=${res.state}`);
}

// ---------------------------------------------------------------------------
section('常量 / 工具');
{
  check('STATES 含 11 态', STATES.length === 11 && STATES.includes('observe') && STATES.includes('done'), JSON.stringify(STATES));
  check('TERMINAL 4 种', Object.keys(TERMINAL).length === 4 && TERMINAL.done === 'goal_achieved');
  check('DEFAULT_BUDGET maxIterations=8', DEFAULT_BUDGET.maxIterations === 8);
  const c = normalizeCandidate('x.op');
  check('normalizeCandidate 字符串', c.opId === 'x.op' && c.input && c.cost === 1, JSON.stringify(c));
  check('goalText 归一', goalText({ goal: 'g' }) === 'g' && goalText('s') === 's' && goalText(null) === '(none)');
  const sig = opSignature({ goal: 'g' }, 'op', { a: 1 });
  check('opSignature 含目标/算子', sig.startsWith('g|op|') && sig.length > 'g|op|'.length, sig);
  check('defaultRuleSelect 优先级优先', defaultRuleSelect([{ id: 'low', priority: 1 }, { id: 'high', priority: 9 }]).id === 'high');
}

// ---------------------------------------------------------------------------
console.log(`\n结果：${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
