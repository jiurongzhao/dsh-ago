#!/usr/bin/env node
/**
 * genai-trace.mjs —— 零依赖 ESM 可观测性工具箱（OTel GenAI 风格）。
 *
 * 借鉴：
 *   - OpenTelemetry GenAI semantic conventions（gen_ai.* 字段、span 树、traceId/spanId）
 *   - RAGAS / LLM 评估（按 route/mode/session 聚合、缓存命中、错误率）
 *   - CUSUM + EWMA 异常检测（漂移检测，用于 token/延迟/错误率）
 *   - Circuit Breaker 的前置信号（异常告警可驱动网关熔断/降级）
 *
 * 提供：
 *   Span / Tracer    —— 嵌套父子 span + JSONL 落盘（默认 logs/genai-trace.jsonl）
 *   CostAttributor   —— 按模型价目（含缓存命中按输入价 10% 计费）计算 USD，按 route/mode/session 汇总
 *   AnomalyDetector  —— EWMA + 双侧 CUSUM 检测 token/延迟/错误率漂移
 *   summarize        —— 读取 JSONL 输出 Markdown 报告
 *
 * 用法：
 *   node scripts/observability/genai-trace.mjs summarize [traceJsonl]
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const nowMs = () => Date.now();

/* ------------------------------------------------------------------ *
 * Span / Tracer
 * ------------------------------------------------------------------ */

export class Span {
  /**
   * @param {Tracer} tracer
   * @param {string} name  span 名称（如 "chat.completions"、"router.decide"）
   * @param {Object} [attrs]
   * @param {Object} [opts]  { traceId, spanId, parentSpanId }
   */
  constructor(tracer, name, attrs = {}, opts = {}) {
    this.tracer = tracer;
    this.traceId = opts.traceId || tracer.newTraceId();
    this.spanId = opts.spanId || tracer.newSpanId();
    this.parentSpanId = opts.parentSpanId || null;
    this.name = name;
    this.start = nowMs();
    this.end = null;
    this.attrs = { ...attrs };
    tracer.register(this);
  }

  setAttr(key, value) { this.attrs[key] = value; return this; }
  setAttrs(obj) { Object.assign(this.attrs, obj); return this; }

  /** 创建子 span，继承 traceId，parentSpanId 指向当前 span。 */
  child(name, attrs = {}) {
    return new Span(this.tracer, name, attrs, { traceId: this.traceId, parentSpanId: this.spanId });
  }

  end(t) { this.end = (t ?? nowMs()); return this; }
  durationMs() { return this.end == null ? (nowMs() - this.start) : (this.end - this.start); }
  isRoot() { return this.parentSpanId == null; }

  toJSON() {
    return {
      traceId: this.traceId,
      spanId: this.spanId,
      parentSpanId: this.parentSpanId,
      name: this.name,
      start: this.start,
      end: this.end,
      durationMs: Math.round(this.durationMs() * 1000) / 1000,
      attrs: this.attrs,
    };
  }
}

export class Tracer {
  constructor(opts = {}) {
    this.output = resolve(opts.output || 'logs/genai-trace.jsonl');
    this.spans = new Map();
  }

  /** 开一个根 span（无父节点）。 */
  start(name, attrs = {}) { return new Span(this, name, attrs); }

  register(span) { this.spans.set(span.spanId, span); }

  newTraceId() { return randomBytes(16).toString('hex'); } // 32 hex
  newSpanId() { return randomBytes(8).toString('hex'); }   // 16 hex

  /** 把所有未结束 span 以当前时间收尾。 */
  endAll(t) { for (const s of this.spans.values()) if (s.end == null) s.end(t ?? nowMs()); return this; }

  toJsonLines() {
    return [...this.spans.values()]
      .sort((a, b) => a.start - b.start || a.spanId.localeCompare(b.spanId))
      .map((s) => JSON.stringify(s.toJSON()))
      .join('\n');
  }

  /** 落盘 JSONL（追加一行 '\n'）。 */
  flush() {
    mkdirSync(dirname(this.output), { recursive: true });
    writeFileSync(this.output, this.toJsonLines() + '\n', 'utf8');
    return this.output;
  }
}

/* ------------------------------------------------------------------ *
 * CostAttributor —— 成本归因（USD）
 * ------------------------------------------------------------------ */

/** 默认价目：USD / 1M tokens。本地模型计 0；未知模型计 0。 */
export const DEFAULT_PRICES = {
  'deepseek-chat': { input: 0.27, output: 1.10 },
  'deepseek-reasoner': { input: 0.55, output: 2.19 },
  'model.gguf': { input: 0, output: 0 },
  local: { input: 0, output: 0 },
  unknown: { input: 0, output: 0 },
};

const num = (v, d = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};
const truthy = (v) => v === true || v === 'true' || v === 1 || v === '1';

export class CostAttributor {
  /**
   * @param {Object} [prices]  { model: { input, output, cacheHit? } } 单位 USD/1M tokens
   * @param {Object} [opts]    { cacheHitRate = 0.10 } 缓存命中按输入价的该比例计费
   */
  constructor(prices = DEFAULT_PRICES, opts = {}) {
    this.prices = { ...prices };
    this.cacheHitRate = opts.cacheHitRate ?? 0.10;
    this.totals = {
      grand: { calls: 0, inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, cost: 0 },
      byRoute: {},
      byMode: {},
      bySession: {},
    };
  }

  priceFor(model) {
    if (!model) return this.prices.unknown || { input: 0, output: 0 };
    if (this.prices[model]) return this.prices[model];
    // 模糊匹配：最长前缀命中的 key
    const keys = Object.keys(this.prices)
      .filter((k) => k !== 'unknown' && model.includes(k))
      .sort((a, b) => b.length - a.length);
    if (keys.length) return this.prices[keys[0]];
    return this.prices.unknown || { input: 0, output: 0 };
  }

  /** 单次调用成本（USD）。 */
  costUsd(span) {
    const a = span.attrs || {};
    const model = a['gen_ai.request.model'] || a.model || 'unknown';
    const input = num(a['gen_ai.usage.input_tokens']);
    const output = num(a['gen_ai.usage.output_tokens']);
    const hitTokens = Math.min(input, num(
      a['gen_ai.usage.input_tokens_cache_hit'],
      truthy(a.cacheHit) ? input : 0,
    ));
    const p = this.priceFor(model);
    const cacheHitPrice = num(p.cacheHit, p.input * this.cacheHitRate);
    const missInput = Math.max(0, input - hitTokens);
    return (missInput / 1e6) * p.input + (hitTokens / 1e6) * cacheHitPrice + (output / 1e6) * p.output;
  }

  /** 累加一次调用，返回该次成本。 */
  add(span) {
    const a = span.attrs || {};
    const route = a.route || 'unknown';
    const mode = a.mode || 'unknown';
    const session = a.session || 'unknown';
    const input = num(a['gen_ai.usage.input_tokens']);
    const output = num(a['gen_ai.usage.output_tokens']);
    const hitTokens = Math.min(input, num(
      a['gen_ai.usage.input_tokens_cache_hit'],
      truthy(a.cacheHit) ? input : 0,
    ));
    const cost = this.costUsd(span);

    const bump = (bucket, key) => {
      if (!bucket[key]) bucket[key] = { calls: 0, inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, cost: 0 };
      bucket[key].calls += 1;
      bucket[key].inputTokens += input;
      bucket[key].outputTokens += output;
      bucket[key].cacheHitTokens += hitTokens;
      bucket[key].cost += cost;
    };
    bump(this.totals.byRoute, route);
    bump(this.totals.byMode, mode);
    bump(this.totals.bySession, session);
    const g = this.totals.grand;
    g.calls += 1; g.inputTokens += input; g.outputTokens += output; g.cacheHitTokens += hitTokens; g.cost += cost;
    return cost;
  }

  report() { return this.totals; }
}

/* ------------------------------------------------------------------ *
 * AnomalyDetector —— EWMA + 双侧 CUSUM
 * ------------------------------------------------------------------ */

export class AnomalyDetector {
  /**
   * @param {Object} [opts]
   *   alpha  EWMA 平滑系数（0~1，越大越敏感）
   *   k      单侧 CUSUM 松弛量（std 单位，越大越不敏感）
   *   h      决策区间阈值（累计和超过 h 即告警）
   *   warmup 最少样本数（此前不告警，用于收敛 EWMA）
   *   metrics 待检测指标列表（默认 tokens/latency/errors）
   */
  constructor(opts = {}) {
    this.alpha = opts.alpha ?? 0.2;
    this.k = opts.k ?? 0.5;
    this.h = opts.h ?? 5;
    this.warmup = opts.warmup ?? 10;
    this.metrics = opts.metrics ?? ['tokens', 'latency', 'errors'];
    this.state = {};
    this.alerts = [];
    this.seq = 0;
  }

  _state(metric) {
    if (!this.state[metric]) {
      this.state[metric] = { n: 0, win: [], mu: 0, sigma: 1, ewma: 0, sHigh: 0, sLow: 0 };
    }
    return this.state[metric];
  }

  _value(span, metric) {
    const a = span.attrs || {};
    if (metric === 'tokens') {
      return num(a['gen_ai.usage.input_tokens']) + num(a['gen_ai.usage.output_tokens']);
    }
    if (metric === 'latency') return span.durationMs();
    if (metric === 'errors') return truthy(a.error) ? 1 : 0;
    return num(a[metric]);
  }

  /** 观测一个 span，返回本次产生的告警数组（可能为空）。 */
  observe(span) {
    this.seq += 1;
    const out = [];
    for (const m of this.metrics) {
      const alert = this.feed(m, this._value(span, m), span.start || nowMs());
      if (alert) out.push(alert);
    }
    return out;
  }

  /** 喂入单个指标一个样本，返回告警事件或 null。 */
  feed(metric, x, ts = nowMs()) {
    const s = this._state(metric);
    s.n += 1;

    // warmup 阶段：收集样本估计基线均值和标准差；此后 sigma 固定，
    // 避免尖峰自身把 sigma 顶高导致 CUSUM 失灵（经典 CUSUM 控制图做法）。
    if (s.n < this.warmup) { s.win.push(x); return null; }
    if (s.n === this.warmup) {
      s.win.push(x);
      s.mu = mean(s.win);
      s.sigma = stddev(s.win) || 1;
      s.ewma = s.mu;
      return null;
    }

    const prev = s.ewma;
    s.ewma = this.alpha * x + (1 - this.alpha) * prev;
    const sigma = s.sigma || 1;
    const z = (x - s.ewma) / sigma;

    s.sHigh = Math.max(0, s.sHigh + z - this.k);
    s.sLow = Math.max(0, s.sLow - z - this.k);

    if (s.sHigh > this.h) {
      const cusum = s.sHigh; s.sHigh = 0;
      return { ts, seq: this.seq, metric, value: x, ewma: round(s.ewma, 3), std: round(sigma, 3), direction: 'high', cusum: round(cusum, 3), threshold: this.h };
    }
    if (s.sLow > this.h) {
      const cusum = s.sLow; s.sLow = 0;
      return { ts, seq: this.seq, metric, value: x, ewma: round(s.ewma, 3), std: round(sigma, 3), direction: 'low', cusum: round(cusum, 3), threshold: this.h };
    }
    return null;
  }
}

const round = (v, d = 3) => {
  const f = 10 ** d;
  return Math.round(v * f) / f;
};
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const stddev = (a) => {
  const m = mean(a);
  return Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / a.length);
};

/* ------------------------------------------------------------------ *
 * summarize —— JSONL → Markdown 报告
 * ------------------------------------------------------------------ */

export function loadSpans(traceJsonl) {
  const file = resolve(traceJsonl);
  const text = readFileSync(file, 'utf8');
  return text.split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
}

export function summarize(traceJsonl, opts = {}) {
  const file = resolve(traceJsonl);
  // 只统计根 span（parentSpanId == null），即业务调用；子 span 仅作内部步骤。
  const spans = loadSpans(file)
    .filter((s) => s.parentSpanId == null)
    .sort((a, b) => a.start - b.start);

  const attrib = new CostAttributor(opts.prices, opts);
  const detector = new AnomalyDetector(opts);
  const alerts = [];
  for (const s of spans) {
    const spanLike = { attrs: s.attrs || {}, start: s.start, end: s.end, durationMs: () => s.durationMs ?? 0 };
    attrib.add(spanLike);
    for (const al of detector.observe(spanLike)) alerts.push(al);
  }

  const g = attrib.totals.grand;
  const cacheHitRate = g.inputTokens > 0 ? (100 * g.cacheHitTokens / g.inputTokens) : 0;
  const lat = spans.map((s) => s.durationMs ?? 0);
  const avgLat = lat.length ? round(lat.reduce((a, b) => a + b, 0) / lat.length) : 0;
  const p95Lat = lat.length ? round(lat.slice().sort((a, b) => a - b)[Math.floor(lat.length * 0.95)] ?? 0) : 0;
  const errors = spans.filter((s) => truthy((s.attrs || {}).error)).length;

  const lines = [];
  lines.push('# GenAI 观测报告');
  lines.push('');
  lines.push(`- 数据文件：\`${file}\``);
  lines.push(`- 总调用：${g.calls}`);
  lines.push(`- tokens：输入 ${g.inputTokens} · 输出 ${g.outputTokens} · 合计 ${g.inputTokens + g.outputTokens}`);
  lines.push(`- 缓存命中率：${round(cacheHitRate, 2)}%`);
  lines.push(`- 估算成本：$${round(g.cost, 6)}`);
  lines.push(`- 延迟：均值 ${avgLat}ms · P95 ${p95Lat}ms · 错误 ${errors}`);
  lines.push('');

  lines.push('## 按 route 分布');
  lines.push('');
  lines.push('| route | 调用数 | 输入 tokens | 输出 tokens | 成本(USD) |');
  lines.push('|---|---:|---:|---:|---:|');
  for (const [k, v] of Object.entries(attrib.totals.byRoute).sort()) {
    lines.push(`| ${k} | ${v.calls} | ${v.inputTokens} | ${v.outputTokens} | ${round(v.cost, 6)} |`);
  }
  lines.push('');

  lines.push('## 按 mode 分布');
  lines.push('');
  lines.push('| mode | 调用数 | 成本(USD) |');
  lines.push('|---|---:|---:|');
  for (const [k, v] of Object.entries(attrib.totals.byMode).sort()) {
    lines.push(`| ${k} | ${v.calls} | ${round(v.cost, 6)} |`);
  }
  lines.push('');

  lines.push('## 异常事件');
  lines.push('');
  if (alerts.length === 0) {
    lines.push('未检出异常。');
  } else {
    lines.push('| # | 指标 | 方向 | 样本序号 | 值 | EWMA | 阈值 |');
    lines.push('|---:|---|---|---:|---:|---:|---:|');
    alerts.forEach((a, i) => {
      lines.push(`| ${i + 1} | ${a.metric} | ${a.direction} | ${a.seq} | ${a.value} | ${a.ewma} | ${a.threshold} |`);
    });
  }
  lines.push('');
  return lines.join('\n');
}

/* ------------------------------------------------------------------ *
 * CLI
 * ------------------------------------------------------------------ */

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === 'summarize') {
    const file = rest[0] || 'logs/genai-trace.jsonl';
    process.stdout.write(summarize(file) + '\n');
    return;
  }
  process.stdout.write([
    '用法:',
    '  node genai-trace.mjs summarize [traceJsonl]',
    '',
    '作为库使用:',
    "  import { Tracer, CostAttributor, AnomalyDetector, summarize } from './genai-trace.mjs';",
  ].join('\n') + '\n');
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) main();
