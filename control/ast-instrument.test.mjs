#!/usr/bin/env node
/**
 * control/ast-instrument.test.mjs — AST 逐语句插桩测试（task-70）
 *
 * 覆盖：
 *   A. instrumentSource 纯变换：语句/函数体/路径字段、node --check 语法合法、
 *      解析失败抛错（供 fail-open）；
 *   B. 语义不变：端到端子进程（--import ast-loader.mjs，DSHAGO_AST=on）插桩后
 *      add/boom 行为与原文一致；
 *   C. statement 行生成：插桩后 __opstmt 计数器 before/after 增长、FeedbackBus
 *      收到 grain=statement、path=file:line:col、parentId=atom/op；
 *   D. 异常被记录：boom() 抛出 → 函数级 catch 写 status=fail statement 单元；
 *   E. fail-open：DSHAGO_AST 关 → 不插桩（计数器 0）；变换异常/白名单外 → 原文透传；
 *   F. 采样 1/1000：runtime 门控默认 0.001，可配（sampleRate/rng）。
 *
 * 运行：node --check control/ast-instrument.test.mjs && node --no-warnings control/ast-instrument.test.mjs
 */

import { spawnSync } from 'node:child_process';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// instrument.mjs / ast-loader.mjs 依赖 acorn/acorn-walk。本地未装 acorn 时整份
// 测试 SKIP 并退出 0（CI 会 npm install acorn）；装好则照常跑全部真实断言，不吞断言。
let instrumentSource, applyTransform, isEnabled;
try {
  ({ instrumentSource } = await import('./ast/instrument.mjs'));
  ({ applyTransform, isEnabled } = await import('./ast-loader.mjs'));
} catch {
  console.log('SKIP: acorn 未安装（CI 会 npm install acorn）');
  process.exit(0);
}

import { configure, reset, getCounters, __opstmt, DEFAULT_SAMPLE_RATE } from './ast/runtime.mjs';
import { FeedbackBus } from './feedback-bus.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const NODE = process.execPath;
const LOADER = join(__dirname, 'ast-loader.mjs');
const FIXTURE = join(__dirname, 'ast', 'fixture.mjs');
const FIXTURE_URL = pathToFileURL(FIXTURE).href;

let passed = 0;
let failed = 0;
function check(name, cond, extra = '') {
  if (cond) { passed += 1; console.log(`  ok   ${name}`); }
  else { failed += 1; console.log(`  FAIL ${name}${extra ? ` — ${extra}` : ''}`); }
}
function section(t) { console.log(`\n## ${t}`); }

// 子进程 driver：import fixture → add/boom → 输出 {r1,threw,msg,counters}
function runInstrumented(dshAgoAst) {
  const dir = mkdtempSync(join(tmpdir(), 'ast-'));
  const driver = join(dir, 'driver.mjs');
  writeFileSync(driver, [
    `import { add, boom, getCounters } from ${JSON.stringify(FIXTURE_URL)};`,
    'const r1 = add(1, 2);',
    'let threw = false, msg = null;',
    'try { boom(); } catch (e) { threw = true; msg = e.message; }',
    'process.stdout.write(JSON.stringify({ r1, threw, msg, counters: getCounters() }) + "\\n");',
  ].join('\n'));
  const env = { ...process.env };
  if (dshAgoAst) env.DSHAGO_AST = 'on';
  else delete env.DSHAGO_AST;
  const r = spawnSync(NODE, ['--no-warnings', '--import', LOADER, driver], { env, encoding: 'utf8' });
  rmSync(dir, { recursive: true, force: true });
  return r;
}

// ---------------------------------------------------------------------------
section('A. instrumentSource 纯变换');
{
  const src = 'export function f(a, b) {\n  const s = a + b;\n  return s;\n}\n';
  const { code, report } = instrumentSource(src, { file: 'm.mjs', parentId: 'op.x', runtimeUrl: 'file:///x/runtime.mjs' });
  check('命中 export 声明与 const 语句（≥2）', report.statements >= 2, `statements=${report.statements}`);
  check('函数体包裹 try/catch', code.includes('try {') && code.includes('catch (__dshago_e)'));
  check('注入 __opstmt import', code.includes('import { __opstmt } from "file:///x/runtime.mjs"'));
  check('before 钩子含 parentId', code.includes('__opstmt(0, ') && code.includes('"op.x"'));
  check('after 钩子存在', code.includes('__opstmt(1, '));
  const p = report.ids.find((x) => x.path === 'm.mjs:2:3');
  check('path=file:line:col（m.mjs:2:3 即 const s）', !!p, JSON.stringify(report.ids));

  // node --check：生成代码语法合法（含 import 注入；--check 不解析 import 目标）
  const dir = mkdtempSync(join(tmpdir(), 'astchk-'));
  const f = join(dir, 'gen.mjs');
  writeFileSync(f, code);
  const chk = spawnSync(NODE, ['--check', f], { encoding: 'utf8' });
  rmSync(dir, { recursive: true, force: true });
  check('node --check 生成代码通过', chk.status === 0, chk.stderr?.trim());

  // 解析失败抛错（供 fail-open 捕获）
  let threw = false;
  try { instrumentSource('const = = ;', { file: 'x' }); } catch { threw = true; }
  check('非法源码解析抛错', threw);
}

// ---------------------------------------------------------------------------
section('B/C/D. 端到端：语义不变 + statement 行 + 异常记录（DSHAGO_AST=on）');
{
  const r = runInstrumented(true);
  const out = r.stdout?.trim();
  let data = null;
  try { data = JSON.parse(out); } catch { /* ignore */ }
  check('子进程启动成功', r.status === 0, r.stderr?.trim().slice(0, 200));
  check('add(1,2)===3（语义不变）', data?.r1 === 3, out);
  check('boom 抛 boom-fixture（语义不变）', data?.threw === true && data?.msg === 'boom-fixture', out);
  check('before 钩子执行（statement 行生成）', (data?.counters?.before ?? 0) > 0, out);
  check('after 钩子执行', (data?.counters?.after ?? 0) > 0, out);
  check('异常钩子执行（exception 记录）', (data?.counters?.error ?? 0) > 0, out);
}

// ---------------------------------------------------------------------------
section('E. fail-open：DSHAGO_AST 关 → 不插桩、语义照常');
{
  const r = runInstrumented(false);
  const out = r.stdout?.trim();
  let data = null;
  try { data = JSON.parse(out); } catch { /* ignore */ }
  check('子进程启动成功', r.status === 0, r.stderr?.trim().slice(0, 200));
  check('add(1,2)===3（无插桩语义照常）', data?.r1 === 3, out);
  check('before===0（未插桩）', (data?.counters?.before ?? 0) === 0, out);
}

// ---------------------------------------------------------------------------
section('E2. fail-open：白名单外 / 变换异常 → 原文透传');
{
  const prev = process.env.DSHAGO_AST;
  process.env.DSHAGO_AST = 'on';
  const notWl = applyTransform('export const x = 1;', 'file:///not/in/whitelist.mjs');
  check('白名单外 instrumented=false', notWl.instrumented === false && notWl.code === 'export const x = 1;');

  process.env.DSHAGO_AST_WHITELIST = 'fake:op.fake';
  const bad = applyTransform('const = = ;', 'file:///fake.mjs');
  check('变换异常 fail-open 原文透传', bad.instrumented === false && bad.code === 'const = = ;', bad.reason);
  delete process.env.DSHAGO_AST_WHITELIST;
  if (prev === undefined) delete process.env.DSHAGO_AST; else process.env.DSHAGO_AST = prev;
  check('isEnabled 随 env 变化', !isEnabled());
}

// ---------------------------------------------------------------------------
section('F. runtime 钩子 → FeedbackBus grain=statement（采样可配）');
{
  const bus = new FeedbackBus({ jsonlPath: null, sampleRates: { statement: 1 } }); // 钩子已采样，总线不再降采样
  reset();
  configure({ bus, sampleRate: 1, rng: () => 0, now: (() => { let t = 0; return () => (t += 10); })() });

  __opstmt(0, 's1', 'm.mjs:2:3', 'op.x');
  __opstmt(1, 's1', 'm.mjs:2:3');
  __opstmt(0, 's2', 'm.mjs:3:3', 'op.x');
  __opstmt(2, 's2', 'm.mjs:3:3', new Error('kaboom'));

  const c = getCounters();
  check('before/after/error 计数', c.before === 2 && c.after === 1 && c.error === 1, JSON.stringify(c));
  const units = bus.units.filter((u) => u.grain === 'statement');
  check('写入 2 条 statement 单元', units.length === 2, `units=${units.length}`);
  const ok = units.find((u) => u.status === 'ok');
  const failu = units.find((u) => u.status === 'fail');
  check('ok 单元 path/parentId', ok?.path === 'm.mjs:2:3' && ok?.parentId === 'op.x', JSON.stringify(ok));
  check('fail 单元 errorType/score=0', failu?.errorType === 'Error' && failu?.score === 0, JSON.stringify(failu));

  // 采样门控：默认 1/1000，可配（sampleRate / rng）
  check('默认采样率 0.001（1/1000）', DEFAULT_SAMPLE_RATE === 0.001, `DEFAULT_SAMPLE_RATE=${DEFAULT_SAMPLE_RATE}`);
  reset();
  configure({ bus, sampleRate: 0, rng: () => 0 });
  __opstmt(0, 's1', 'p', null); __opstmt(1, 's1', 'p');
  check('sampleRate=0 → sampled=0', getCounters().sampled === 0, JSON.stringify(getCounters()));
  reset();
  configure({ bus, sampleRate: 1, rng: () => 0 });
  __opstmt(0, 's1', 'p', null); __opstmt(1, 's1', 'p');
  check('sampleRate=1 → sampled=1', getCounters().sampled === 1, JSON.stringify(getCounters()));
}

// ---------------------------------------------------------------------------
console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'}  ${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
