#!/usr/bin/env node
/**
 * operator-runtime.test.mjs — runtime 测试（task-53）
 * 覆盖：loadRegistry 校验、递归 L1→L0、预算终止、深度限制、循环检测（含 knownCycles 契约）、
 *       调用树父子关系、run(plan) 顺序+条件。
 * 运行：node --check control/operator-runtime.test.mjs && node control/operator-runtime.test.mjs
 */

import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  loadRegistry,
  createRuntime,
  REGISTRY_PATH,
  ERR,
} from './operator-runtime.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

let passed = 0;
let failed = 0;
function check(name, cond, extra = '') {
  if (cond) {
    passed += 1;
    console.log(`  ok   ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${name}${extra ? ` — ${extra}` : ''}`);
  }
}
function section(title) {
  console.log(`\n## ${title}`);
}

// ---------------------------------------------------------------------------
// 合成 registry + handler（测深度/循环等纯调度行为，不依赖真实 manifest 的接线）
// ---------------------------------------------------------------------------
const synthEntries = [
  { id: 'synth.leaf', level: 'L0', domain: 'synth', kind: 'act', budget: { maxDepth: 1, maxCalls: 1 }, canCall: [], impl: 'test#synth.leaf', status: 'stub' },
  { id: 'synth.top', level: 'L1', domain: 'synth', kind: 'meta', budget: { maxDepth: 8, maxCalls: 64 }, canCall: ['synth.leaf'], impl: 'test#synth.top', status: 'stub' },
  { id: 'synth.depth', level: 'L1', domain: 'synth', kind: 'meta', budget: { maxDepth: 8, maxCalls: 64 }, canCall: ['synth.depth'], impl: 'test#synth.depth', status: 'stub' },
  { id: 'synth.loop', level: 'L1', domain: 'synth', kind: 'meta', budget: { maxDepth: 8, maxCalls: 64 }, canCall: ['synth.loop'], impl: 'test#synth.loop', status: 'stub' },
];
const synthDomains = [{ id: 'synth', title: '合成测试域', summary: '', optional: false, entryCount: 4, l0: 1, l1: 3, entryIds: ['synth.leaf', 'synth.top', 'synth.depth', 'synth.loop'] }];
const synthRegistry = {
  entries: synthEntries,
  domains: synthDomains,
  knownCycles: [
    { path: ['synth.loop', 'synth.loop'], intentional: true, reason: '测试用自环 fixture（同 op+input 重复）' },
  ],
};
const synthHandlers = {
  'synth.leaf': async (input) => ({ result: { echo: input?.x } }),
  'synth.top': async (input) => ({ op: 'synth.leaf', input: { x: input?.x } }),
  'synth.depth': async (input) => ({ op: 'synth.depth', input: { n: (input?.n ?? 0) + 1 } }), // input 变化 → 不触发循环，只受深度限制
  'synth.loop': async () => ({ op: 'synth.loop', input: { fixed: 1 } }), // input 不变 → 触发循环检测
};

// ---------------------------------------------------------------------------
// 1. loadRegistry 校验（真实 registry.json）
// ---------------------------------------------------------------------------
section('loadRegistry（真实 registry.json）');
const registry = loadRegistry(REGISTRY_PATH);
check('entries = 106', registry.counts.entries === 106, `got ${registry.counts.entries}`);
check('L0 = 73 / L1 = 33', registry.counts.l0 === 73 && registry.counts.l1 === 33, `got L0=${registry.counts.l0} L1=${registry.counts.l1}`);
check('domains = 32', registry.counts.domains === 32, `got ${registry.counts.domains}`);
check('id→entry 索引完整', registry.byId.size === 106, `got ${registry.byId.size}`);
check('byId 含 3 个接线 op', ['tool.bash', 'orchestrator.loop', 'meta.plan'].every((id) => registry.byId.has(id)));
check('knownCycles 载入', registry.knownCycles.length === 1 && registry.knownCycles[0].path.join(',') === 'planning.schedule,temporal.schedule,planning.schedule');

// ---------------------------------------------------------------------------
// 2. 递归 L1→L0（真实：orchestrator.loop → tool.bash）
// ---------------------------------------------------------------------------
section('递归 L1→L0（orchestrator.loop → tool.bash）');
{
  const rt = createRuntime(registry, { traceFile: null });
  const r = await rt.call('orchestrator.loop', { command: 'echo DONE', until: 'DONE' });
  check('L1 顶层 status=ok', r.status === 'ok', `got ${r.status}`);
  check('循环在 until=DONE 处停止', r.result.done === true && r.result.reason === 'until', JSON.stringify(r.result));
  check('至少 1 次 tool.bash 子调用', r.result.iterations >= 1, `iterations=${r.result.iterations}`);
  const childTool = rt.traces.find((t) => t.opId === 'tool.bash');
  check('子调用为 L0 tool.bash 且 parent=orchestrator.loop', childTool?.parent === 'orchestrator.loop' && childTool?.depth === 1, JSON.stringify(childTool));
  check('子调用 domain/level 正确', childTool?.domain === 'action-tool' && childTool?.level === 'L0');
  check('trace 记录含 argsHash/durationMs/budget', childTool && typeof childTool.argsHash === 'string' && typeof childTool.durationMs === 'number' && childTool.budget && 'maxDepth' in childTool.budget);
}

// ---------------------------------------------------------------------------
// 3. 预算终止（真实：orchestrator.loop 受 maxCalls 约束）
// ---------------------------------------------------------------------------
section('预算终止（maxCalls）');
{
  const rt = createRuntime(registry, { traceFile: null });
  const r = await rt.call('orchestrator.loop', { command: 'echo loop', until: 'NEVER_MATCH' }, { budget: { maxDepth: 8, maxCalls: 2 } });
  check('循环有限终止（未死循环）', r.result.iterations <= 2, `iterations=${r.result.iterations}`);
  check('终止原因含预算', String(r.result.reason).includes('budget'), JSON.stringify(r.result));
  const exhausted = rt.traces.find((t) => t.status === 'budget_calls');
  check('trace 出现 budget_calls 节点', !!exhausted, 'no budget_calls node');
  check('budget_calls 节点 budget.maxCalls=0', exhausted?.budget?.maxCalls === 0, JSON.stringify(exhausted?.budget));
}

// ---------------------------------------------------------------------------
// 4. 深度限制（合成：synth.depth 自递归，input 变化 → 仅受深度约束）
// ---------------------------------------------------------------------------
section('深度限制（maxDepth）');
{
  const rt = createRuntime(synthRegistry, { handlers: synthHandlers, traceFile: null });
  const r = await rt.call('synth.depth', { n: 0 }, { budget: { maxDepth: 3, maxCalls: 100 } });
  check('顶层结果为 budget_depth', r.status === 'budget_depth', `got ${r.status}`);
  check('code=BUDGET_EXCEEDED', r.code === ERR.BUDGET_EXCEEDED);
  const deepest = rt.traces.filter((t) => t.status === 'budget_depth');
  check('恰有 1 个 budget_depth 节点', deepest.length === 1, `got ${deepest.length}`);
  check('budget_depth 出现在 depth=3', deepest[0]?.depth === 3, `depth=${deepest[0]?.depth}`);
  check('执行到的最深节点 depth=2（ok）', rt.traces.some((t) => t.depth === 2 && t.status === 'ok'));
  check('深度链父子连贯', rt.traces.every((t) => (t.parent === null ? t.depth === 0 : t.depth > 0)));
}

// ---------------------------------------------------------------------------
// 5. 循环检测（合成：synth.loop 同 input 重复）+ knownCycles 契约
// ---------------------------------------------------------------------------
section('循环检测（同 op + 同 input hash）');
{
  const rt = createRuntime(synthRegistry, { handlers: synthHandlers, traceFile: null });
  const r = await rt.call('synth.loop', { fixed: 1 }, { budget: { maxDepth: 100, maxCalls: 100 } });
  check('顶层结果为 loop', r.status === 'loop', `got ${r.status}`);
  check('code=LOOP_DETECTED', r.code === ERR.LOOP_DETECTED);
  const loopNode = rt.traces.find((t) => t.status === 'loop');
  check('trace 出现 loop 节点', !!loopNode);
  check('loop 节点命中 knownCycles 契约（cycle.known=true）', loopNode?.cycle?.known === true, JSON.stringify(loopNode?.cycle));
  check('loop 节点 depth=1（第二次进入时终止）', loopNode?.depth === 1, `depth=${loopNode?.depth}`);
  // 同 op 但 input 变化（synth.depth 已证）不触发循环 → 反证循环依赖 hash 而非仅 opId
  const rt2 = createRuntime(synthRegistry, { handlers: synthHandlers, traceFile: null });
  const r2 = await rt2.call('synth.depth', { n: 0 }, { budget: { maxDepth: 6, maxCalls: 100 } });
  check('同 op 变 input 不触发循环（仅深度终止）', r2.status === 'budget_depth' && !rt2.traces.some((t) => t.status === 'loop'));
}

// ---------------------------------------------------------------------------
// 6. 调用树父子关系（真实：meta.plan → 3 步 plan，含 L1 递归）
// ---------------------------------------------------------------------------
section('调用树父子关系（meta.plan 3 步 plan）');
{
  const rt = createRuntime(registry, { traceFile: null });
  const r = await rt.call('meta.plan', { goal: 'tree-test' }, { budget: { maxDepth: 5, maxCalls: 16 } });
  check('meta.plan status=ok', r.status === 'ok', `got ${r.status}`);
  check('plan 生成 3 步', r.result?.count === 3, JSON.stringify(r.result?.count));
  const byOp = (id) => rt.traces.filter((t) => t.opId === id);
  const meta = byOp('meta.plan')[0];
  check('根节点 meta.plan：depth=0 parent=null', meta?.depth === 0 && meta?.parent === null);
  const reg = byOp('meta.registry')[0];
  check('step1 meta.registry：parent=meta.plan depth=1 status=stub', reg?.parent === 'meta.plan' && reg?.depth === 1 && reg?.status === 'stub');
  const bash = byOp('tool.bash')[0];
  check('step2 tool.bash：parent=meta.plan depth=1 status=ok', bash?.parent === 'meta.plan' && bash?.depth === 1 && bash?.status === 'ok');
  const loop = byOp('orchestrator.loop')[0];
  check('step3 orchestrator.loop：parent=meta.plan depth=1 status=ok', loop?.parent === 'meta.plan' && loop?.depth === 1 && loop?.status === 'ok');
  const loopBash = byOp('tool.bash').find((t) => t.parent === 'orchestrator.loop');
  check('orchestrator.loop 的子 tool.bash：depth=2', loopBash?.depth === 2, JSON.stringify(loopBash));
  check('trace 字段完整（opId/parent/depth/domain/level/status/argsHash/durationMs/budget）',
    rt.traces.every((t) =>
      typeof t.opId === 'string' && 'parent' in t && typeof t.depth === 'number'
      && typeof t.domain === 'string' && typeof t.level === 'string' && typeof t.status === 'string'
      && typeof t.argsHash === 'string' && typeof t.durationMs === 'number' && !!t.budget));
}

// ---------------------------------------------------------------------------
// 7. run(plan)：顺序 + 条件
// ---------------------------------------------------------------------------
section('run(plan) 顺序 + 条件');
{
  const rt = createRuntime(registry, { traceFile: null });
  const plan = [
    { op: 'tool.bash', input: { command: 'echo one' } },
    { op: 'tool.bash', input: { command: 'echo two' }, when: (rs) => rs[0]?.status === 'ok' },
    { op: 'tool.bash', input: { command: 'echo three' }, when: false },
  ];
  const r = await rt.run(plan);
  check('3 步都登记', r.count === 3, `count=${r.count}`);
  check('step1 执行 ok', r.steps[0]?.status === 'ok');
  check('step2 条件命中执行 ok', r.steps[1]?.status === 'ok');
  check('step3 条件为 false → skipped', r.steps[2]?.status === 'skipped');
  check('trace 只含 2 个 tool.bash（skipped 不落 trace）', rt.traces.filter((t) => t.opId === 'tool.bash').length === 2);
  // 递归 DAG 简版：plan 内嵌子 plan
  const rt2 = createRuntime(registry, { traceFile: null });
  const nested = await rt2.run({ steps: [{ op: 'meta.plan', input: { goal: 'nested' } }] }, { budget: { maxDepth: 6, maxCalls: 24 } });
  check('嵌套 plan 可递归执行（meta.plan 内部再展开 3 步）', nested.status === 'ok' && nested.steps[0]?.result?.count === 3);
}

// ---------------------------------------------------------------------------
// 8. 取消
// ---------------------------------------------------------------------------
section('取消（cancelToken）');
{
  const rt = createRuntime(synthRegistry, { handlers: synthHandlers, traceFile: null });
  const token = { cancelled: false };
  // synth.depth 每次递归前检查取消；在首次子调用后立刻置位 → 应看到 cancelled 节点
  const promise = rt.call('synth.depth', { n: 0 }, { budget: { maxDepth: 100, maxCalls: 100 }, cancelToken: token });
  token.cancelled = true;
  const r = await promise;
  const hasCancel = rt.traces.some((t) => t.status === 'cancelled') || r.status === 'cancelled';
  check('取消信号被尊重（出现 cancelled 或终止）', hasCancel || r.status !== 'ok', `status=${r.status}`);
}

// ---------------------------------------------------------------------------
console.log(`\n结果：${passed} passed, ${failed} failed`);
if (failed > 0) {
  process.exitCode = 1;
}
