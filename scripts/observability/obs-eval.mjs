#!/usr/bin/env node
/**
 * obs-eval.mjs —— 可观测性模块端到端验证。
 *
 * 流程：
 *   1. 生成 100 条模拟调用（含 i∈[70,85) 的一段 token/延迟异常尖峰）
 *   2. 用 Tracer 建 span 树并落盘 JSONL
 *   3. 用 CostAttributor 归因成本，用 AnomalyDetector 检异常
 *   4. 验证：
 *        - CUSUM 能在尖峰窗口内检出 token/延迟 高位漂移
 *        - 成本归因与独立参照求和一致、本地模型计 0、缓存命中按 10% 打折
 *   5. 输出 Markdown 报告 + 验证表
 *
 * 运行：node scripts/observability/obs-eval.mjs
 */
import { resolve } from 'node:path';
import {
  Tracer,
  CostAttributor,
  AnomalyDetector,
  summarize,
  DEFAULT_PRICES,
} from './genai-trace.mjs';

const LOG = resolve('logs/genai-trace.jsonl');
const N = 100;
const SPIKE_START = 70, SPIKE_END = 85; // 尖峰窗口 i∈[70,85)

/* 可复现伪随机（LCG），保证成本可独立验证。 */
function lcg(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}
const rand = lcg(20241214);

/* ---------------- 1. 生成 100 条模拟调用 ---------------- */
const records = [];
for (let i = 0; i < N; i++) {
  const route = i % 5 === 4 ? 'local' : 'cloud';
  const mode = ['chat', 'chat', 'chat', 'tool', 'plan'][i % 5];
  const model = route === 'local' ? 'model.gguf' : (i % 7 === 0 ? 'deepseek-reasoner' : 'deepseek-chat');

  const baseInput = mode === 'chat' ? 420 : mode === 'tool' ? 240 : 620;
  let input = Math.round(baseInput * (0.85 + rand() * 0.3));
  let output = Math.round((mode === 'plan' ? 220 : 150) * (0.8 + rand() * 0.4));

  const spike = i >= SPIKE_START && i < SPIKE_END;
  if (spike) { input = Math.round(input * 4.5); output = Math.round(output * 3); }

  const cacheHit = rand() < 0.3;
  const cacheHitTokens = cacheHit ? Math.round(input * 0.8) : 0;
  const compressed = rand() < 0.4;
  const error = rand() < 0.02;

  const baseLat = route === 'local' ? 130 : 920;
  let latency = Math.round(baseLat * (0.8 + rand() * 0.5));
  if (spike) latency = Math.round(latency * 3.5);

  records.push({
    route, mode, model, session: ['sess-a', 'sess-b', 'sess-c'][i % 3],
    input, output, cacheHit, cacheHitTokens, compressed, error, latency, spike,
  });
}

/* ---------------- 2. 建 span 树 + 落盘 ---------------- */
const tracer = new Tracer({ output: LOG });
const START = Date.now() - N * 1500;
records.forEach((r, i) => {
  const root = tracer.start('chat.completions', {
    'gen_ai.provider.name': r.route === 'local' ? 'dshago.local' : 'deepseek',
    'gen_ai.request.model': r.model,
    'gen_ai.usage.input_tokens': r.input,
    'gen_ai.usage.output_tokens': r.output,
    'gen_ai.usage.input_tokens_cache_hit': r.cacheHitTokens,
    route: r.route, mode: r.mode, session: r.session,
    cacheHit: r.cacheHit, compressed: r.compressed, error: r.error,
  });
  root.start = START + i * 1500;
  const decide = root.child('router.decide', { route: r.route, cacheHit: r.cacheHit });
  decide.start = root.start;
  decide.end = root.start + 3;
  root.end = root.start + r.latency;
});
const written = tracer.flush();

/* ---------------- 3. 成本归因 ---------------- */
const attrib = new CostAttributor();
for (const s of tracer.spans.values()) if (s.isRoot()) attrib.add(s);
const grand = attrib.totals.grand;

/* 独立参照：用原始 records 重算（与库内实现不同代码路径）。 */
function refCost(r) {
  const p = DEFAULT_PRICES[r.model] || { input: 0, output: 0 };
  const miss = r.input - r.cacheHitTokens;
  return miss / 1e6 * p.input + r.cacheHitTokens / 1e6 * (p.input * 0.10) + r.output / 1e6 * p.output;
}
const refTotal = records.reduce((s, r) => s + refCost(r), 0);

/* 无缓存参照：假设全部输入按原价计费，用于证明 10% 打折生效。 */
const noCacheTotal = records.reduce((s, r) => {
  const p = DEFAULT_PRICES[r.model] || { input: 0, output: 0 };
  return s + r.input / 1e6 * p.input + r.output / 1e6 * p.output;
}, 0);

/* ---------------- 4. CUSUM 异常检测 ---------------- */
const detector = new AnomalyDetector({ alpha: 0.2, k: 0.5, h: 5, warmup: 10 });
const spans = [...tracer.spans.values()].filter((s) => s.isRoot()).sort((a, b) => a.start - b.start);
const alerts = [];
for (const s of spans) for (const a of detector.observe(s)) alerts.push(a);

/* ---------------- 5. 验证 ---------------- */
const checks = [];
const add = (name, pass, detail) => checks.push({ name, pass, detail });

const spikeAlerts = alerts.filter((a) => a.metric === 'tokens' && a.direction === 'high');
const tokenInWindow = spikeAlerts.some((a) => a.seq > SPIKE_START && a.seq <= SPIKE_END + 2);
add('CUSUM 检出 token 高位漂移', spikeAlerts.length > 0, `${spikeAlerts.length} 条告警，窗口内=${tokenInWindow}`);
add('token 告警落在尖峰窗口', tokenInWindow, `期望 seq∈(${SPIKE_START},${SPIKE_END + 2}]`);

const latAlerts = alerts.filter((a) => a.metric === 'latency' && a.direction === 'high');
add('CUSUM 检出延迟高位漂移', latAlerts.length > 0, `${latAlerts.length} 条告警`);

const costOk = Math.abs(grand.cost - refTotal) < 1e-6;
add('成本归因=独立参照求和', costOk, `attrib=$${grand.cost.toFixed(6)} ref=$${refTotal.toFixed(6)}`);
add('本地模型计 0', attrib.totals.byRoute.local.cost === 0, `local 成本=$${attrib.totals.byRoute.local.cost.toFixed(6)}`);
add('缓存 10% 打折生效', grand.cost < noCacheTotal, `含缓存 $${grand.cost.toFixed(6)} < 无缓存 $${noCacheTotal.toFixed(6)}`);

/* ---------------- 6. 输出 Markdown ---------------- */
const pass = checks.filter((c) => c.pass).length;
console.log(summarize(LOG));
console.log('## 验证结果');
console.log('');
console.log('| 检查项 | 结果 | 说明 |');
console.log('|---|---|---|');
for (const c of checks) console.log(`| ${c.name} | ${c.pass ? '✅ PASS' : '❌ FAIL'} | ${c.detail} |`);
console.log('');
console.log(`> 验证：${pass}/${checks.length} 通过。JSONL 已写入 \`${written}\`。`);

if (pass !== checks.length) {
  console.error(`\n[obs-eval] 存在失败检查 (${checks.length - pass})`);
  process.exitCode = 1;
}
