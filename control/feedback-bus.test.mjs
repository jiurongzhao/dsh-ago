#!/usr/bin/env node
/**
 * feedback-bus.test.mjs — 原子级 FeedbackBus 测试（task-56）
 *                         + 反馈总线「原子化的原子化」测试（task-61）
 * 覆盖：原子/算子正负信号、父子信用传播（折扣 0.6）、失败归因、UCB1/epsilon 选择、
 *       预算再分配、grain/path 聚合 + 层级 rollup、父子 grain 传播、各 grain 采样率
 *       （decision 1/100 / field 1/100 / atom 1/10 / statement 1/1000 / token off）、
 *       元反馈（weights/thresholds/sampleRates/grainWeights）、环形缓冲 + 批量落盘、
 *       wrapAtom 正/负路径、hook 决策/字段发射（grain=decision / grain=field）。
 * 运行：node --check control/feedback-bus.test.mjs && node control/feedback-bus.test.mjs
 */

import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FeedbackBus,
  wrapAtom,
  loadAtoms,
  normalizeUnit,
  hashArgs,
  deriveStatus,
  clamp01,
  parentPath,
  splitPath,
  ATOMS_PATH,
} from './feedback-bus.mjs';

let passed = 0;
let failed = 0;
function check(name, cond, extra = '') {
  if (cond) { passed += 1; console.log(`  ok   ${name}`); }
  else { failed += 1; console.log(`  FAIL ${name}${extra ? ` — ${extra}` : ''}`); }
}
function section(t) { console.log(`\n## ${t}`); }
const near = (a, b, eps = 1e-9) => Math.abs(a - b) < eps;

// ---------------------------------------------------------------------------
section('atoms.json → atomId 映射（863 atoms，DSH 0.3.0-rc.2）');
{
  const atoms = loadAtoms(ATOMS_PATH);
  check('加载 863 原子', atoms.count === 863, `count=${atoms.count}`);
  const a = atoms.byId.get('d0.export.cordis-plugin-group.default');
  check('atomId 映射 package/effect_class', a?.package === 'cordis-plugin-group' && a?.effect_class === 'ctx', JSON.stringify(a && { pkg: a.package, cls: a.effect_class }));
  const bus = new FeedbackBus({ jsonlPath: null });
  check('FeedbackBus.atomCount() === 863', bus.atomCount() === 863);
  check('resolveAtom 返回 module/effectClass', bus.resolveAtom('d0.export.cordis-plugin-group.default').package === 'cordis-plugin-group');
}

// ---------------------------------------------------------------------------
section('FeedbackUnit 归一化 / 信号 / grain / path');
{
  check('deriveStatus ok/success→ok', deriveStatus('success') === 'ok' && deriveStatus('OK') === 'ok');
  check('deriveStatus error/fail→fail', deriveStatus('error') === 'fail' && deriveStatus('failed') === 'fail');
  check('deriveStatus 未知→partial', deriveStatus('weird') === 'partial');
  check('clamp01 夹紧', clamp01(1.5) === 1 && clamp01(-0.2) === 0);
  check('hashArgs 稳定且不同', hashArgs({ a: 1 }) === hashArgs({ a: 1 }) && hashArgs({ a: 1 }) !== hashArgs({ a: 2 }));
  const u = normalizeUnit({ atomId: 'x', status: 'ok', score: 0.7, cost: { tokens: 10, ms: 5 }, errorType: null });
  check('normalize 补 id/ts/cost/errorType', !!u.id && !!u.ts && u.cost.tokens === 10 && u.cost.ms === 5 && u.errorType === null);
  check('atomId 推断 grain=atom', u.grain === 'atom', JSON.stringify(u.grain));
  const g = normalizeUnit({ grain: 'decision', path: 'messages[2].content', action: 'deny', score: 0 });
  check('normalize grain/path 透传', g.grain === 'decision' && g.path === 'messages[2].content' && g.atomId === null);
  const gf = normalizeUnit({ grain: 'field', path: 'tool.bash.arguments.command' });
  check('field grain 无 atomId/opId 合法', gf.grain === 'field' && gf.status === 'partial');
  check('splitPath 展开下标', JSON.stringify(splitPath('messages[2].content')) === '["messages","[2]","content"]');
  check('parentPath 去末段', parentPath('messages[2].content') === 'messages[2]' && parentPath('messages[2]') === 'messages' && parentPath('messages') === null);
  let threw = false;
  try { normalizeUnit({ status: 'ok' }); } catch { threw = true; }
  check('缺 atomId/opId/grain 抛错', threw);
}

// ---------------------------------------------------------------------------
section('原子/算子正负信号 + 聚合');
{
  const bus = new FeedbackBus({ jsonlPath: null });
  bus.submit({ atomId: 'd0.export.a.plus', status: 'ok', score: 0.9, sessionId: 's1', planId: 'p1', cost: { tokens: 100, ms: 20 } });
  bus.submit({ atomId: 'd0.export.a.plus', status: 'ok', score: 0.7, sessionId: 's1', planId: 'p1', cost: { tokens: 60, ms: 10 } });
  bus.submit({ atomId: 'd0.export.a.plus', status: 'fail', score: 0.1, errorType: 'TypeError', sessionId: 's1', planId: 'p1', cost: { tokens: 40, ms: 8 } });
  const agg = bus.aggregate('atomId');
  const row = agg.find((r) => r.key === 'd0.export.a.plus');
  check('calls=3 / successRate=2/3', row?.calls === 3 && near(row.successRate, 2 / 3), JSON.stringify(row));
  check('avgScore=(0.9+0.7+0.1)/3', row && near(row.avgScore, (0.9 + 0.7 + 0.1) / 3), `avgScore=${row?.avgScore}`);
  check('avgCost tokens=(100+60+40)/3', row && near(row.avgCost.tokens, 200 / 3), JSON.stringify(row?.avgCost));
  check('signal 无 score：ok→+1', bus.signal({ atomId: 's', status: 'ok' }) === 1);
  check('signal 无 score：fail→-1', bus.signal({ atomId: 's', status: 'fail' }) === -1);
  check('signal 有 score=0.9→+0.8', near(bus.signal(bus.units[0]), 0.8));

  const bySession = bus.aggregate('sessionId');
  check('按 session 聚合 calls=3', bySession.find((r) => r.key === 's1')?.calls === 3);
  const byPlan = bus.aggregate('planId');
  check('按 plan 聚合', byPlan.find((r) => r.key === 'p1')?.calls === 3);
}

// ---------------------------------------------------------------------------
section('父子信用传播（折扣 0.6，正/负信号）');
{
  const bus = new FeedbackBus({ discount: 0.6, jsonlPath: null });
  bus.submit({ id: 'A', atomId: 'a', status: 'ok', score: 1 });
  bus.submit({ id: 'B', atomId: 'b', status: 'ok', score: 1, parentId: 'A' });
  bus.submit({ id: 'C', atomId: 'c', status: 'ok', score: 1, parentId: 'B' });
  const cC = bus.credit('C');
  const cB = bus.credit('B');
  const cA = bus.credit('A');
  check('叶 C credit=1', near(cC.total, 1), JSON.stringify(cC));
  check('B credit=1+0.6*1=1.6', near(cB.total, 1.6), JSON.stringify(cB));
  check('A credit=1+0.6*1.6=1.96', near(cA.total, 1.96), JSON.stringify(cA));

  bus.submit({ id: 'D', atomId: 'd', status: 'fail', score: 0, errorType: 'RangeError', parentId: 'B' });
  const cB2 = bus.credit('B');
  const cA2 = bus.credit('A');
  check('失败子拉低 B（1+0.6*(1-1)=1）', near(cB2.total, 1), JSON.stringify(cB2));
  check('负信号向上传播到 A（1+0.6*1=1.6 < 1.96）', near(cA2.total, 1.6) && cA2.total < cA.total, JSON.stringify(cA2));
}

// ---------------------------------------------------------------------------
section('grain/path 聚合 + 层级 rollup（token→statement→atom→operator→plan→session）');
{
  const bus = new FeedbackBus({ jsonlPath: null });
  bus.submitAtom({ id: 'plan', atomId: 'd0.plan.root', status: 'ok', score: 1, planId: 'p1', sessionId: 's1' });
  bus.submitAtom({ id: 'atom', atomId: 'd0.export.a.fn', status: 'ok', score: 1, parentId: 'plan', opId: 'op.a', planId: 'p1', sessionId: 's1' });
  bus.submitStatement({ id: 'stmt', parentId: 'atom', path: 'messages[2].content', status: 'ok', score: 1, sessionId: 's1' });
  bus.submitField({ id: 'fld', parentId: 'stmt', path: 'messages[2].content', action: 'rewrite', status: 'ok', score: 0.5, sessionId: 's1' });
  bus.submitDecision({ id: 'dec', parentId: 'stmt', path: 'messages[2].content', action: 'allow', status: 'ok', score: 1, sessionId: 's1' });

  const byGrain = bus.aggregate('grain');
  check('grain 聚合 4 类（atom/statement/field/decision）', byGrain.length === 4, JSON.stringify(byGrain.map((r) => r.key)));
  check('atom grain calls=2', byGrain.find((r) => r.key === 'atom')?.calls === 2);
  check('decision grain calls=1', byGrain.find((r) => r.key === 'decision')?.calls === 1);

  const byPath = bus.aggregate('path');
  check('path 聚合 messages[2].content calls=3', byPath.find((r) => r.key === 'messages[2].content')?.calls === 3, JSON.stringify(byPath.map((r) => r.key)));

  const pr = bus.pathRollup();
  check('path 滚动聚合 messages 祖先 calls=3', pr.find((r) => r.path === 'messages')?.calls === 3, JSON.stringify(pr.map((r) => `${r.path}:${r.calls}`)));
  check('path 滚动聚合 messages[2] calls=3', pr.find((r) => r.path === 'messages[2]')?.calls === 3);

  const ru = bus.rollup();
  check('rollup byGrain atom calls=2', ru.byGrain.atom.calls === 2, JSON.stringify(ru.byGrain.atom));
  check('rollup operator 层含 op.a', ru.operator.some((r) => r.key === 'op.a'), JSON.stringify(ru.operator));
  check('rollup plan 层含 p1', ru.plan.some((r) => r.key === 'p1'), JSON.stringify(ru.plan));
  check('rollup session 层含 s1', ru.session.some((r) => r.key === 's1'));
  check('rollup total roots=1（plan 根）', ru.total.roots === 1, JSON.stringify(ru.total));

  // 父子 grain 传播：statement/field/decision 都挂在 atom 下 → 信用折向 plan 根。
  const cw = bus.creditWeighted('plan');
  check('加权信用向根传播（默认权重 1）', cw && cw.total > 1, JSON.stringify(cw));
}

// ---------------------------------------------------------------------------
section('失败归因（atomId + errorType）');
{
  const bus = new FeedbackBus({ jsonlPath: null });
  bus.submit({ atomId: 'd0.export.x.fn', status: 'fail', errorType: 'TypeError', sessionId: 's1', planId: 'p1' });
  bus.submit({ atomId: 'd0.export.x.fn', status: 'fail', errorType: 'TypeError', sessionId: 's2', planId: 'p1' });
  bus.submit({ atomId: 'd0.export.y.fn', status: 'fail', errorType: 'SyntaxError', sessionId: 's1', planId: 'p2' });
  const attr = bus.failureAttribution();
  const top = attr[0];
  check('归因第一项：x.fn::TypeError count=2', top?.target === 'd0.export.x.fn' && top?.errorType === 'TypeError' && top?.count === 2, JSON.stringify(top));
  check('失败总数=2 组', attr.length === 2);
  check('归因含 session 上下文', top?.sessionIds?.includes('s1') && top?.sessionIds?.includes('s2'));
}

// ---------------------------------------------------------------------------
section('选择策略：UCB1 / epsilon-greedy / 预算');
{
  const bus = new FeedbackBus({ strategy: 'ucb1', jsonlPath: null });
  for (let i = 0; i < 3; i += 1) bus.submit({ atomId: 'good', status: 'ok', score: 1 });
  for (let i = 0; i < 3; i += 1) bus.submit({ atomId: 'bad', status: 'fail', score: 0 });
  const ucb = bus.choose(['good', 'bad'], {});
  check('UCB1 选历史更好的 good', ucb.chosen?.id === 'good', JSON.stringify(ucb.chosen));
  check('UCB1 value=avgSignal+bonus 且有 n', ucb.candidates.every((c) => typeof c.value === 'number' && typeof c.n === 'number'));

  const eps = new FeedbackBus({ strategy: 'epsilon', epsilon: 0.1, rng: () => 0.5, jsonlPath: null });
  for (let i = 0; i < 3; i += 1) eps.submit({ atomId: 'good', status: 'ok', score: 1 });
  for (let i = 0; i < 3; i += 1) eps.submit({ atomId: 'bad', status: 'fail', score: 0 });
  const greed = eps.choose(['good', 'bad'], {});
  check('epsilon（exploit）选 good', greed.chosen?.id === 'good' && greed.explored === false, JSON.stringify(greed.chosen));

  const explore = new FeedbackBus({ strategy: 'epsilon', epsilon: 0.1, rng: () => 0, jsonlPath: null });
  for (let i = 0; i < 3; i += 1) explore.submit({ atomId: 'good', status: 'ok', score: 1 });
  const ex = explore.choose(['good', 'bad'], {});
  check('epsilon（explore）标记 explored', ex.explored === true && ex.chosen?.id === 'good', JSON.stringify(ex.chosen));

  const b = new FeedbackBus({ jsonlPath: null });
  const sel = b.choose([{ id: 'expensive', atomId: 'e', cost: 100 }, { id: 'cheap', atomId: 'c', cost: 1 }], { budget: 2 });
  check('预算内选 cheap', sel.chosen?.id === 'cheap', JSON.stringify(sel.chosen));
}

// ---------------------------------------------------------------------------
section('预算再分配（边际收益/成本）');
{
  const bus = new FeedbackBus({ jsonlPath: null });
  const r = bus.reallocateBudget({ total: 10, items: [{ id: 'a', cost: 2, benefit: 0.8 }, { id: 'b', cost: 1, benefit: 0.2 }] });
  check('从 b 迁 1 到 a（a=6,b=4）', r.from === 'b' && r.to === 'a' && near(r.alloc.a, 6) && near(r.alloc.b, 4), JSON.stringify(r));
  check('moved=1', near(r.moved, 1), `moved=${r.moved}`);

  const same = bus.reallocateBudget({ total: 10, items: [{ id: 'a', cost: 1, benefit: 0.5 }, { id: 'b', cost: 1, benefit: 0.51 }], threshold: 0.5 });
  check('边际差低于阈值不迁移', same.moved === 0 && same.from === null, JSON.stringify(same));
}

// ---------------------------------------------------------------------------
section('grain 采样率（decision 1/100 / field 1/100 / atom 1/10 / statement 1/1000 / token off）');
{
  const dir = mkdtempSync(join(tmpdir(), 'fb-rate-'));
  const path = join(dir, 'rate.jsonl');
  const seq = [0.5, 0.005, 0.5, 0.0005, 0.0];
  let i = 0;
  const bus = new FeedbackBus({ jsonlPath: path, rng: () => seq[Math.min(i++, seq.length - 1)] });
  bus.submitAtom({ atomId: 'a', status: 'ok', score: 0.5 });      // 0.5 >= 0.1 → skip
  bus.submitDecision({ action: 'allow', status: 'ok', score: 1 }); // 0.005 < 0.01 → sample
  bus.submitField({ action: 'rewrite', status: 'ok', score: 0.5 }); // 0.5 >= 0.01 → skip
  bus.submitStatement({ status: 'ok', score: 1 });                  // 0.0005 < 0.001 → sample
  bus.submitToken({ status: 'ok', score: 1 });                      // rate=0 → skip
  const st = bus.stats();
  check('默认采样率 decision=0.01 / field=0.01 / atom=0.1 / statement=0.001 / token=0',
    st.sampleRates.decision === 0.01 && st.sampleRates.field === 0.01 && st.sampleRates.atom === 0.1 && st.sampleRates.statement === 0.001 && st.sampleRates.token === 0,
    JSON.stringify(st.sampleRates));
  check('grain 采样门：sampled=2（decision+statement）', st.sampled === 2 && st.skipped === 3, JSON.stringify({ sampled: st.sampled, skipped: st.skipped }));

  const tokenBus = new FeedbackBus({ jsonlPath: null, rng: () => 0 });
  tokenBus.submitToken({ status: 'ok', score: 1 });
  check('token 默认 off（rng=0 仍不采样）', tokenBus.stats().sampled === 0 && tokenBus.stats().skipped === 1);
  rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
section('环形缓冲 + 批量落盘（flushBatch）');
{
  const dir = mkdtempSync(join(tmpdir(), 'fb-ring-'));
  const path = join(dir, 'ring.jsonl');
  const bus = new FeedbackBus({ jsonlPath: path, sampleRate: 1, flushBatch: 3 });
  bus.submit({ atomId: 'r1', status: 'ok', score: 0.5 });
  bus.submit({ atomId: 'r2', status: 'ok', score: 0.5 });
  check('未达批阈值不落盘', !existsSync(path));
  check('buffered=2', bus.stats().buffered === 2, JSON.stringify(bus.stats()));
  bus.submit({ atomId: 'r3', status: 'ok', score: 0.5 });
  check('达批阈值自动落盘', existsSync(path));
  let lines = readFileSync(path, 'utf8').split('\n').filter(Boolean);
  check('自动落盘 3 行', lines.length === 3, `lines=${lines.length}`);
  bus.submit({ atomId: 'r4', status: 'ok', score: 0.5 });
  const f = bus.flush();
  lines = readFileSync(path, 'utf8').split('\n').filter(Boolean);
  check('flush 后共 4 行', lines.length === 4, `lines=${lines.length}`);
  check('flush 返回 persisted=4 / buffered=0', f.persisted === 4 && f.buffered === 0, JSON.stringify(f));
  check('落盘行可解析且 grain=atom', lines.every((l) => { try { return JSON.parse(l).grain === 'atom'; } catch { return false; } }));
  rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
section('采样（默认 1/10，高价值全量）+ JSONL 落盘');
{
  const dir = mkdtempSync(join(tmpdir(), 'fb-jsonl-'));
  const path = join(dir, 'fb.jsonl');
  const bus = new FeedbackBus({ jsonlPath: path, sampleRate: 0.1, rng: () => 0.5 });
  bus.submit({ atomId: 'normal', status: 'ok', score: 0.5 });
  bus.submit({ atomId: 'normal', status: 'ok', score: 0.5 });
  bus.submit({ atomId: 'normal', status: 'fail', errorType: 'TypeError', score: 0 });
  bus.submit({ atomId: 'normal', status: 'ok', score: 0.95 }); // 高价值
  check('普通原子（rng=0.5）被采样跳过', bus.stats().skipped === 2, JSON.stringify(bus.stats()));
  check('失败 + 高分各进入缓冲', bus.stats().sampled === 2, JSON.stringify(bus.stats()));
  bus.flush();
  check('JSONL 文件存在', existsSync(path));
  const lines = existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : [];
  check('JSONL 2 行且可解析', lines.length === 2 && lines.every((l) => { try { return !!JSON.parse(l); } catch { return false; } }));
  check('JSONL 首行是失败单元', lines[0] && JSON.parse(lines[0]).status === 'fail' && JSON.parse(lines[0]).errorType === 'TypeError');
  check('flush 后 persisted=2', bus.stats().persisted === 2, JSON.stringify(bus.stats()));

  const path2 = join(dir, 'fb2.jsonl');
  const bus2 = new FeedbackBus({ jsonlPath: path2, sampleRate: 1 });
  bus2.submit({ atomId: 'x', status: 'ok', score: 0.5 });
  bus2.submit({ atomId: 'x', status: 'ok', score: 0.4 });
  bus2.flush();
  const lines2 = readFileSync(path2, 'utf8').split('\n').filter(Boolean);
  check('sampleRate=1 全量落盘', lines2.length === 2 && bus2.stats().persisted === 2);
  rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
section('元反馈 metaFeedback（weights/thresholds/sampleRates/grainWeights，默认不动）');
{
  const bus = new FeedbackBus({ jsonlPath: null });
  const before = { ...bus.weights, ...bus.thresholds };
  const r1 = bus.metaFeedback();
  check('默认 metaFeedback 不变（changed=false）', r1.changed === false && JSON.stringify(r1.weights) === JSON.stringify({ ...bus.weights }), JSON.stringify(r1));
  const r2 = bus.metaFeedback((w, t, sr, gw) => { w.score = 2; t.highValueScore = 0.8; sr.decision = 0.5; gw.statement = 2; });
  check('adjust 后 weights/thresholds 改变', r2.changed === true && bus.weights.score === 2 && bus.thresholds.highValueScore === 0.8, JSON.stringify(r2));
  check('adjust 后 sampleRates/grainWeights 改变', bus.sampleRates.decision === 0.5 && bus.grainWeights.statement === 2, JSON.stringify({ sr: bus.sampleRates, gw: bus.grainWeights }));
  check('before 快照保留原值', r2.before.weights.score === before.score && r2.before.sampleRates.decision === 0.01);
}

// ---------------------------------------------------------------------------
section('wrapAtom：正/负路径（hook 接入点）');
{
  const bus = new FeedbackBus({ jsonlPath: null });
  const double = wrapAtom(bus, 'd0.export.math.double', async (x) => x * 2, { sessionId: 's', planId: 'p' });
  const val = await double(21);
  const okUnit = bus.units.find((u) => u.atomId === 'd0.export.math.double');
  check('wrapAtom 透传返回值', val === 42);
  check('wrapAtom 记 ok/score=1/argsHash/grain=atom', okUnit?.status === 'ok' && okUnit?.score === 1 && okUnit?.argsHash === hashArgs([21]) && okUnit?.grain === 'atom', JSON.stringify(okUnit));
  check('wrapAtom 带 session/plan 上下文', okUnit?.sessionId === 's' && okUnit?.planId === 'p');

  const boom = wrapAtom(bus, 'd0.export.math.boom', async () => { throw new TypeError('boom'); }, { errorType: 'TypeError' });
  let err = null;
  try { await boom(); } catch (e) { err = e; }
  const failUnit = bus.units.find((u) => u.atomId === 'd0.export.math.boom');
  check('wrapAtom 原样抛错', err instanceof TypeError && err.message === 'boom');
  check('wrapAtom 记 fail/errorType', failUnit?.status === 'fail' && failUnit?.errorType === 'TypeError', JSON.stringify(failUnit));
}

// ---------------------------------------------------------------------------
section('hook 决策/字段发射（构造调用 → feedback 行 grain=decision / grain=field）');
{
  const dir = mkdtempSync(join(tmpdir(), 'fb-hook-'));
  const fbPath = join(dir, 'hook-feedback.jsonl');
  const auditPath = join(dir, 'hook-audit.jsonl');
  process.env.MEMBRANE_FEEDBACK = '1';
  process.env.MEMBRANE_FEEDBACK_LOG = fbPath;
  process.env.MEMBRANE_FEEDBACK_SAMPLE = '1';
  process.env.MEMBRANE_LOG = auditPath;
  process.env.MEMBRANE_SANDBOX = '0';
  process.env.MEMBRANE_PROFILE = 'thinking'; // thinking 档位含 executeToolBatch /etc|root|... deny 规则
  await import('./hook.mjs');
  const membrane = globalThis.__dshMembrane;
  check('hook 加载出 membrane', !!membrane);

  // 真实决策路径：executeToolBatch 命中 policy.json 顶层 deny（/etc/...）。
  const spec = {
    module: '@deepseek-ai/dsh-tools',
    export: 'executeToolBatch',
    key: '@deepseek-ai/dsh-tools\u0000executeToolBatch',
    denyReturn: { results: [], additionalContexts: [], concluded: false },
  };
  const denyReturn = spec.denyReturn;
  let called = false;
  const res = membrane.call(spec, () => { called = true; return 'should-not'; }, undefined,
    [{ calls: [{ name: 'bash', arguments: JSON.stringify({ command: 'cat /etc/passwd' }), id: 'c1' }] }]);
  check('deny 决策不改行为（返回 denyReturn 且未调原函数）', res === denyReturn && called === false, JSON.stringify(res));

  // 字段级发射（真实字段改写路径复用的 emitField helper）。
  membrane.emitField({ domain: 'tools', path: 'tool.bash.arguments.command', action: 'rewrite', score: 0.5, sessionId: 'test' });

  const flush = membrane.feedbackFlush();
  const lines = existsSync(fbPath) ? readFileSync(fbPath, 'utf8').split('\n').filter(Boolean) : [];
  const recs = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  check('feedback.jsonl 有 grain=decision（action=deny）行', recs.some((r) => r.grain === 'decision' && r.action === 'deny'), JSON.stringify(recs.map((r) => `${r.grain}/${r.action}`)));
  check('feedback.jsonl 有 grain=field（action=rewrite）行', recs.some((r) => r.grain === 'field' && r.action === 'rewrite'), JSON.stringify(recs.map((r) => `${r.grain}/${r.action}`)));
  check('feedbackFlush 报告 sampled>=2', flush.sampled >= 2, JSON.stringify(flush));

  const st = membrane.feedbackState();
  check('feedbackState enabled + log 路径', st.enabled === true && st.log === fbPath, JSON.stringify(st));
  rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
console.log(`\n结果：${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
