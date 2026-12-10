#!/usr/bin/env node
/**
 * aios-kernel.test.mjs — AIOS 最小内核测试（task-54）
 * 覆盖：Scheduler（并发/FIFO/优先级/抢占/取消）、ContextManager（token 预算/裁剪）、
 *       MemoryManager（短期/长期/分页）、StorageManager（路径白名单）、ToolManager（权限）、
 *       Syscall（递归调用树）、L0 handlers（tool.bash / verification.check / context.assemble / retrieval.web）。
 * 运行：node --check control/aios-kernel.test.mjs && node control/aios-kernel.test.mjs
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createKernel,
  Scheduler,
  ContextManager,
  MemoryManager,
  StorageManager,
} from './aios-kernel.mjs';
import { ERR } from './operator-runtime.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
let failed = 0;
function check(name, cond, extra = '') {
  if (cond) { passed += 1; console.log(`  ok   ${name}`); }
  else { failed += 1; console.log(`  FAIL ${name}${extra ? ` — ${extra}` : ''}`); }
}
function section(t) { console.log(`\n## ${t}`); }

// ---------------------------------------------------------------------------
section('Scheduler：并发（队列 + 并发上限）');
{
  const sched = new Scheduler({ maxConcurrent: 3, mode: 'fifo' });
  let concurrent = 0; let maxConc = 0;
  for (let i = 0; i < 3; i += 1) {
    sched.submit({
      sessionId: `s${i}`, priority: i,
      fn: async () => { concurrent += 1; maxConc = Math.max(maxConc, concurrent); await sleep(30); concurrent -= 1; return { i }; },
    });
  }
  await sched.wait();
  check('3 任务并发运行到上限 3', maxConc === 3, `maxConc=${maxConc}`);
  check('全部完成（done=3）', sched.stats().done === 3, JSON.stringify(sched.stats()));
}

section('Scheduler：FIFO 串行顺序');
{
  const sched = new Scheduler({ maxConcurrent: 1, mode: 'fifo' });
  const order = [];
  sched.submit({ sessionId: 'a', priority: 9, fn: async () => { await sleep(15); order.push('a'); } });
  sched.submit({ sessionId: 'b', priority: 5, fn: async () => { await sleep(5); order.push('b'); } });
  sched.submit({ sessionId: 'c', priority: 0, fn: async () => { await sleep(5); order.push('c'); } });
  await sched.wait();
  check('FIFO 忽略优先级、按提交序完成', order.join(',') === 'a,b,c', `got ${order.join(',')}`);
}

section('Scheduler：优先级');
{
  const sched = new Scheduler({ maxConcurrent: 1, mode: 'priority' });
  const order = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  // 先用 blocker 占满并发槽，使 lo/hi 同时进入队列，由优先级排序决定出队顺序
  sched.submit({ sessionId: 'blocker', priority: 50, fn: async () => { await gate; order.push('blocker'); } });
  sched.submit({ sessionId: 'lo', priority: 1, fn: async () => { order.push('lo'); } });
  sched.submit({ sessionId: 'hi', priority: 9, fn: async () => { order.push('hi'); } });
  release();
  await sched.wait();
  check('高优先级先执行（blocker,hi,lo）', order.join(',') === 'blocker,hi,lo', `got ${order.join(',')}`);
}

section('Scheduler：抢占（协作式）');
{
  const sched = new Scheduler({ maxConcurrent: 1, mode: 'priority', preempt: true });
  const log = [];
  const lo = sched.submit({
    sessionId: 'lo', priority: 1,
    fn: async ({ cancelToken }) => {
      for (let i = 0; i < 10; i += 1) {
        if (cancelToken.cancelled) { log.push('lo-yield'); return { yielded: true }; }
        await sleep(10);
      }
      log.push('lo-done'); return { done: true };
    },
  });
  await sleep(5);
  sched.submit({ sessionId: 'hi', priority: 9, fn: async () => { log.push('hi'); return { done: true }; } });
  await sched.wait();
  check('高优先级抢占低优先级（hi 先于 lo-done）', log.indexOf('hi') < log.indexOf('lo-done'), JSON.stringify(log));
  check('被抢占任务 yield 后重新入队并完成', log.includes('lo-yield') && log.includes('lo-done'), JSON.stringify(log));
  check('被抢占任务 runs=2', lo.runs === 2, `runs=${lo.runs}`);
  check('事件含 preempt 与 requeue', sched.events().some((e) => e.event === 'preempt') && sched.events().some((e) => e.event === 'requeue'));
}

section('Scheduler：取消');
{
  const sched = new Scheduler({ maxConcurrent: 2, mode: 'fifo' });
  const p = sched.submit({
    sessionId: 'c1',
    fn: async ({ cancelToken }) => { for (;;) { if (cancelToken.cancelled) return { cancelled: true }; await sleep(5); } },
  });
  await sleep(15);
  const ok = sched.cancel(p.id);
  await sched.wait();
  check('cancel(id) 返回 true', ok === true);
  check('任务以 cancelled 结束', p.status === 'cancelled', `status=${p.status}`);
  check('事件含 cancel 与 cancelled finish', sched.events().some((e) => e.event === 'cancel') && sched.events().some((e) => e.event === 'finish' && e.status === 'cancelled'));
}

// ---------------------------------------------------------------------------
section('ContextManager：token 预算 / 裁剪');
{
  const ctx = new ContextManager({ maxTokens: 100, system: 'sys ' });
  for (let i = 0; i < 20; i += 1) ctx.attach({ role: 'user', content: 'x'.repeat(40) });
  const r = ctx.assemble();
  check('裁剪后 tokens <= 预算', r.tokens <= 100, `tokens=${r.tokens}`);
  check('发生裁剪（dropped>0）', r.dropped > 0, `dropped=${r.dropped}`);
  check('非破坏性（原始 20 条仍在）', ctx.messages.length === 20);
  // section 开关
  const withMem = ctx.assemble({ sections: { system: false, messages: true, memory: true }, memory: 'MEM' });
  check('section 开关：关 system / 开 memory', !withMem.text.includes('<system>') && withMem.text.includes('<memory>') && withMem.text.includes('MEM'));
}

// ---------------------------------------------------------------------------
section('MemoryManager：短期 / 长期 / 分页');
{
  const dir = mkdtempSync(join(tmpdir(), 'aios-mem-'));
  const mem = new MemoryManager({ root: dir, pageSize: 3, shortCap: 5 });
  for (let i = 0; i < 10; i += 1) mem.append({ sessionId: 's', content: `note-${i}`, scope: 'long' });
  const p0 = mem.read({ sessionId: 's', page: 0 });
  const p3 = mem.read({ sessionId: 's', page: 3 });
  check('total=10 / pages=4', p0.total === 10 && p0.pages === 4, JSON.stringify({ total: p0.total, pages: p0.pages }));
  check('page0 3 条且 hasMore', p0.items.length === 3 && p0.hasMore === true, JSON.stringify(p0.items.length));
  check('page3 末页 1 条', p3.items.length === 1, `got ${p3.items.length}`);
  // 短期环缓冲
  for (let i = 0; i < 8; i += 1) mem.append({ sessionId: 'sh', content: `s${i}`, scope: 'short' });
  const sh = mem.read({ sessionId: 'sh', scope: 'short', pageSize: 100 });
  check('短期环缓冲截断到 shortCap', sh.total === 5 && sh.items[sh.items.length - 1].content === 's7', `total=${sh.total}`);
  rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
section('StorageManager：路径白名单');
{
  const dir = mkdtempSync(join(tmpdir(), 'aios-stor-'));
  const st = new StorageManager({ whitelist: [dir] });
  st.write(join(dir, 'a.txt'), 'hello');
  check('白名单内写/读成功', st.read(join(dir, 'a.txt')).bytes === 'hello');
  let denied = false;
  try { st.write('/tmp/outside.txt', 'x'); } catch (e) { denied = e.code === ERR.CALL_NOT_ALLOWED; }
  check('白名单外写被拒（CALL_NOT_ALLOWED）', denied);
  rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
section('Kernel：L0 handlers');
{
  const kernel = createKernel({});
  const bash = await kernel.call('tool.bash', { command: 'echo hi-aios' });
  check('tool.bash 执行 ok', bash.status === 'ok' && String(bash.result?.stdout ?? '').includes('hi-aios'), JSON.stringify(bash.result));

  const vok = await kernel.call('verification.check', { content: 'hello world', criteria: { contains: 'world', minLength: 5 } });
  check('verification.check 通过', vok.status === 'ok' && vok.result?.ok === true);
  const vbad = await kernel.call('verification.check', { content: 'hello', criteria: { contains: 'world' } });
  check('verification.check 失败列出 violations', vbad.result?.ok === false && vbad.result?.violations?.length > 0, JSON.stringify(vbad.result));

  const ck = createKernel({ context: { system: 'SYS', messages: [{ role: 'user', content: 'hi' }] } });
  const ca = await ck.call('context.assemble', { sections: { system: true, messages: true } });
  check('context.assemble 拼 system+messages', ca.status === 'ok' && ca.result?.text?.includes('<system>') && ca.result?.text?.includes('<user>'), JSON.stringify(ca.result));

  const rw = await kernel.call('retrieval.web', { url: 'data:text/plain,hello-aios' });
  check('retrieval.web（data URL 离线）', rw.status === 'ok' && rw.result?.ok === true && rw.result?.text?.includes('hello-aios'), JSON.stringify(rw.result));
}

// ---------------------------------------------------------------------------
section('Kernel：tool 权限（sys.tool.list + sys.op.call 门禁）');
{
  const dir = mkdtempSync(join(tmpdir(), 'aios-tool-'));
  const kernel = createKernel({ tool: { allow: ['tool.bash', 'memory.read'] }, memory: { root: dir } });
  const list = await kernel.syscall['sys.tool.list']();
  check('sys.tool.list 仅返回授权算子', list.result?.length === 2 && list.result.every((t) => ['tool.bash', 'memory.read'].includes(t.id)), JSON.stringify(list.result));
  const denied = await kernel.syscall['sys.op.call']('memory.append', { sessionId: 's', content: 'x' });
  check('sys.op.call 拒绝未授权算子', denied.status === 'not_allowed' && denied.code === ERR.CALL_NOT_ALLOWED, JSON.stringify({ status: denied.status, code: denied.code }));
  const allowed = await kernel.syscall['sys.op.call']('tool.bash', { command: 'echo ok' });
  check('sys.op.call 放行授权算子', allowed.status === 'ok');
  rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
section('Syscall：递归调用树（经 operator-runtime 预算/循环/调用树）');
{
  const dir = mkdtempSync(join(tmpdir(), 'aios-sys-'));
  const kernel = createKernel({ memory: { root: dir }, storage: { whitelist: [dir] } });

  const w = await kernel.syscall['sys.memory.write']({ sessionId: 's', content: 'recursion', scope: 'long' });
  const t1 = kernel.runtime.getTrace().slice();
  const mgrW = t1.find((t) => t.opId === 'manager.memory');
  const appW = t1.find((t) => t.opId === 'memory.append');
  check('sys.memory.write → manager.memory(depth0) → memory.append(depth1)', w.status === 'ok' && mgrW?.depth === 0 && appW?.depth === 1 && appW?.parent === 'manager.memory', JSON.stringify({ w: w.status, mgr: mgrW?.depth, app: appW?.depth, parent: appW?.parent }));

  const r = await kernel.syscall['sys.memory.read']({ sessionId: 's' });
  check('sys.memory.read 读到刚写入内容', r.status === 'ok' && r.result?.total === 1 && r.result?.items?.[0]?.content === 'recursion', JSON.stringify(r.result));

  // storage syscall：白名单内写读
  const sw = await kernel.syscall['sys.storage.write']({ path: join(dir, 'b.txt'), data: 'bytes' });
  const sr = await kernel.syscall['sys.storage.read'](join(dir, 'b.txt'));
  check('sys.storage.write/read 走 manager.storage', sw.status === 'ok' && sr.status === 'ok' && sr.result?.bytes === 'bytes', JSON.stringify(sr.result));

  // 预算仍在调用树上生效：把 maxCalls 压到 1，观察 manager.memory 子调用被预算截断
  const tight = await kernel.call('manager.memory', { action: 'read', sessionId: 's' }, { budget: { maxDepth: 2, maxCalls: 1 } });
  const hasBudgetNode = kernel.runtime.getTrace().some((t) => t.status === 'budget_calls');
  check('预算/调用树对 syscall 生效（出现 budget_calls 或受限终止）', tight.status === 'budget_calls' || hasBudgetNode || tight.status !== 'ok', `status=${tight.status}`);

  rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
console.log(`\n结果：${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
