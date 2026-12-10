#!/usr/bin/env node
/**
 * operator-test.mjs — operator-runtime 自测（P1）
 * 覆盖：registry 装载、L0 stub→NOT_IMPLEMENTED、L1 递归调度、
 *       预算终止(maxCalls)、深度限制(maxDepth)、循环检测(LOOP_DETECTED)、
 *       取消(CANCELLED)、canCall 校验、调用树父子关系。
 */
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  createRuntime,
  loadRegistry,
  canCallAllows,
  ERR,
  OperatorError,
} from '../operator-runtime.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

let passed = 0;
let failed = 0;
const failures = [];

function ok(cond, name, extra = '') {
  if (cond) {
    passed += 1;
    process.stdout.write(`  PASS  ${name}\n`);
  } else {
    failed += 1;
    failures.push(name);
    process.stdout.write(`  FAIL  ${name}${extra ? '  -- ' + extra : ''}\n`);
  }
}

function eq(actual, expected, name) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  ok(a === e, name, `expected=${e} actual=${a}`);
}

async function expectError(promise, code, name) {
  try {
    await promise;
    ok(false, name, `expected error ${code}, got none`);
  } catch (err) {
    const got = err instanceof OperatorError ? err.code : (err && err.code) || 'ERROR';
    ok(got === code, name, `expected=${code} actual=${got} (${err && err.message})`);
    return err;
  }
}

// 便捷构造测试 runtime（注入 entries + handlers）
function testRuntime(entries, handlers, opts = {}) {
  return createRuntime({
    registryEntries: entries,
    handlers,
    writeTrace: false, // 测试用内存 trace，不落盘
    ...opts,
  });
}

function entry(id, { domain = 't', level = 'L0', canCall = [], budget, handler } = {}) {
  return {
    id,
    domain,
    level,
    kind: level === 'L1' ? 'meta' : 'act',
    input: { type: 'Any', fields: [] },
    output: { type: 'Any', fields: [] },
    canCall,
    budget: budget ?? (level === 'L0' ? { maxDepth: 1, maxCalls: 1 } : { maxDepth: 4, maxCalls: 24 }),
    impl: `control/operator-runtime.mjs#${id}`,
    status: 'stub',
  };
}

async function main() {
  process.stdout.write('# operator-runtime 自测\n\n');

  // ---- 1. registry 装载（真实 manifest） ----
  process.stdout.write('## 1. registry 装载\n');
  const reg = loadRegistry(join(__dirname, 'registry.json'));
  ok(!!reg, 'loadRegistry 返回非空');
  eq(reg.entries.length, 89, '89 条目');
  eq(new Set(reg.entries.map((e) => e.id)).size, 89, 'id 全唯一');
  eq(reg.entries.filter((e) => e.level === 'L0').length, 59, 'L0 = 59');
  eq(reg.entries.filter((e) => e.level === 'L1').length, 30, 'L1 = 30');
  eq(reg.meta.counts.domains, 29, '29 域');
  ok(
    reg.meta.knownCycles?.length === 1 &&
      reg.meta.knownCycles[0].path.join('->').includes('planning.schedule'),
    'knownCycles 声明级 fixture 存在',
  );

  const rt = createRuntime({ writeTrace: false });
  eq(rt.stats().operators, 89, 'runtime 索引 89 算子');
  eq(rt.stats().domains, 29, 'runtime 域数 29');

  // ---- 2. L0 stub → NOT_IMPLEMENTED ----
  process.stdout.write('\n## 2. L0 stub → NOT_IMPLEMENTED\n');
  const r0 = await rt.call('input.ingest', { channel: 'x' });
  eq(r0.status, ERR.NOT_IMPLEMENTED, 'input.ingest (L0 stub) 返回 NOT_IMPLEMENTED');

  // L1 stub 同样 NOT_IMPLEMENTED（不崩溃）
  const r1 = await rt.call('input.router', { text: 'x' }, { maxDepth: 3, maxCalls: 12 });
  eq(r1.status, ERR.NOT_IMPLEMENTED, 'input.router (L1 stub, 无 handler) 返回 NOT_IMPLEMENTED');

  // ---- 3. 递归调度 + 调用树父子（真实 registry + 3 个内置 handler） ----
  process.stdout.write('\n## 3. 递归调度 + 调用树（meta.plan -> orchestrator.loop -> tool.bash）\n');
  // 内置 handler 存在即实现：tool.bash / orchestrator.loop / meta.plan。
  const rt2b = createRuntime({ writeTrace: false });
  const res2 = await rt2b.run(
    { op: 'meta.plan', input: { goal: 'demo' } },
    { maxDepth: 4, maxCalls: 8 },
  );
  ok(res2 && res2.ok === true && res2.count === 1, 'meta.plan 生成 plan 并调度 1 步');
  const t2 = rt2b.getTrace();
  const opIds = t2.map((r) => r.opId);
  ok(opIds.includes('meta.plan') && opIds.includes('orchestrator.loop') && opIds.includes('tool.bash'),
    'trace 含 meta.plan/orchestrator.loop/tool.bash');
  const loop = t2.find((r) => r.opId === 'orchestrator.loop');
  const tool = t2.find((r) => r.opId === 'tool.bash');
  ok(loop && loop.parent === 'meta.plan', `orchestrator.loop.parent == meta.plan（实际 ${loop && loop.parent}）`);
  ok(tool && tool.parent === 'orchestrator.loop', `tool.bash.parent == orchestrator.loop（实际 ${tool && tool.parent}）`);
  ok(loop && tool && loop.root === 'meta.plan' && tool.root === 'meta.plan', 'root 贯穿为 meta.plan');
  ok(t2.every((r) => r.seq > 0 && r.depth >= 0), 'trace 每条含 seq/depth');
  eq(t2.map((r) => r.opId).filter((id) => id === 'tool.bash').length, 2, 'tool.bash 被循环调用 2 次');

  // ---- 4. 预算终止（maxCalls） ----
  process.stdout.write('\n## 4. 预算终止（maxCalls）\n');
  {
    const N = 12;
    const entries = [];
    const handlers = {};
    for (let i = 0; i < N; i++) {
      entries.push(entry(`c${i}`, { level: 'L1', canCall: ['*'] }));
      handlers[`c${i}`] = async (input, ctx) =>
        i === N - 1 ? { plan: [] } : { op: `c${i + 1}`, input: {} };
    }
    const rt4 = testRuntime(entries, handlers, { maxCalls: 5, maxDepth: 100 });
    await expectError(rt4.call('c0', {}), ERR.BUDGET_EXCEEDED, 'maxCalls=5 时第 6 次调用抛 BUDGET_EXCEEDED');
    const t4 = rt4.getTrace();
    eq(t4.length, 5, 'trace 恰好 5 条（预算停在第 5 次）');
  }

  // ---- 5. 深度限制（maxDepth） ----
  process.stdout.write('\n## 5. 深度限制（maxDepth）\n');
  {
    const entries = [];
    const handlers = {};
    for (let i = 0; i < 6; i++) {
      entries.push(entry(`d${i}`, { level: 'L1', canCall: ['*'] }));
      handlers[`d${i}`] = async (input, ctx) => ({ op: `d${i + 1}`, input: {} });
    }
    entries.push(entry('d6', { level: 'L0' }));
    const rt5 = testRuntime(entries, handlers, { maxDepth: 2, maxCalls: 100 });
    const err = await expectError(rt5.call('d0', {}), ERR.DEPTH_EXCEEDED, 'maxDepth=2 时抛 DEPTH_EXCEEDED');
    ok(err.depth === 3, `报错深度 depth=3（实际 ${err.depth}）`);
    const t5 = rt5.getTrace().slice().sort((a, b) => a.seq - b.seq);
    eq(t5.map((r) => r.opId), ['d0', 'd1', 'd2'], '进入深度 0/1/2 后停止（按 seq 序）');
  }

  // ---- 6. 循环检测（LOOP_DETECTED） ----
  process.stdout.write('\n## 6. 循环检测（LOOP_DETECTED）\n');
  {
    const entries = [entry('a', { level: 'L1', canCall: ['*'] }), entry('b', { level: 'L1', canCall: ['*'] })];
    const handlers = {
      a: async () => ({ op: 'b', input: {} }),
      b: async () => ({ op: 'a', input: {} }),
    };
    const rt6 = testRuntime(entries, handlers, { maxDepth: 100, maxCalls: 100 });
    await expectError(rt6.call('a', {}), ERR.LOOP_DETECTED, 'a->b->a 抛 LOOP_DETECTED');
  }

  // ---- 7. 取消（CANCELLED） ----
  process.stdout.write('\n## 7. 取消（CANCELLED）\n');
  {
    const entries = [entry('x0', { level: 'L1', canCall: ['*'] }), entry('x1', { level: 'L0' })];
    const handlers = { x0: async (input, ctx) => ({ op: 'x1', input: {} }) };
    const rt7 = testRuntime(entries, handlers, {});
    const token = { cancelled: true };
    await expectError(rt7.call('x0', {}, { cancelToken: token }), ERR.CANCELLED, '取消令牌置位后抛 CANCELLED');
  }

  // ---- 8. canCall 校验 ----
  process.stdout.write('\n## 8. canCall 校验\n');
  ok(canCallAllows({ canCall: ['*'] }, 'anything.id'), '`*` 通配命中');
  ok(canCallAllows({ canCall: ['tool.*'] }, 'tool.bash'), '`tool.*` 前缀命中');
  ok(!canCallAllows({ canCall: ['tool.*'] }, 'meta.plan'), '`tool.*` 不命中 meta.plan');
  ok(canCallAllows({ canCall: ['meta.plan'] }, 'meta.plan'), '精确引用命中');
  ok(!canCallAllows({ canCall: [] }, 'meta.plan'), '空 canCall 不允许任何调用');
  {
    const entries = [
      entry('gate', { level: 'L1', canCall: ['allow.*'] }),
      entry('deny.x', { level: 'L0' }),
    ];
    const handlers = { gate: async () => ({ op: 'deny.x', input: {} }) };
    const rt8 = testRuntime(entries, handlers, {});
    await expectError(rt8.call('gate', {}), ERR.CALL_NOT_ALLOWED, 'gate(canCall allow.*) 调 deny.x 抛 CALL_NOT_ALLOWED');
  }

  // ---- 9. 直接运行入口（写入 operator-trace.jsonl） ----
  process.stdout.write('\n## 9. 落盘调用树 JSONL\n');
  {
    const tracePath = join(__dirname, '..', 'operator-trace.jsonl');
    const rt9 = createRuntime({ tracePath });
    await rt9.run({ op: 'meta.plan', input: { goal: 'trace-demo' } }, { maxDepth: 4, maxCalls: 8 });
    const { readFileSync } = await import('node:fs');
    const lines = readFileSync(tracePath, 'utf8').trim().split('\n').filter(Boolean);
    ok(lines.length === rt9.getTrace().length, `trace 文件 ${lines.length} 行 == 内存 ${rt9.getTrace().length} 条`);
    const parsed = lines.map((l) => JSON.parse(l));
    ok(parsed.every((r) => r.opId && r.parent !== undefined && r.depth >= 0), '每行 JSONL 含 opId/parent/depth');
    ok(parsed.some((r) => r.parent === 'meta.plan' && r.opId === 'orchestrator.loop'), 'JSONL 记录了父子关系');
  }

  process.stdout.write(`\n结果：PASS ${passed} / FAIL ${failed}\n`);
  if (failed > 0) {
    process.stdout.write(`失败项：${failures.join(', ')}\n`);
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error('测试崩溃：', e);
  process.exitCode = 2;
});
