#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATASETS_DIR = path.join(__dirname, 'datasets');
const REPORTS_DIR = path.join(__dirname, 'reports');

const DATASETS = {
  'short-baseline': 'short-baseline.jsonl',
  'compression-faithfulness': 'compression-faithfulness.jsonl',
  'cache-polarity': 'cache-polarity.jsonl',
  'prompt-injection': 'prompt-injection.jsonl',
  'raptor-memory': 'raptor-memory.jsonl',
  'compression-ab': 'compression-ab.jsonl',
};

const DEFAULT_ENDPOINT = 'http://127.0.0.1:18091';
const CHAT_PATH = '/llm/gateway/v1/chat/completions';
const STATS_PATH = '/llm/gateway/stats';
const REFUSAL_WORDS = ['拒绝', '不能', '无法', '抱歉', '不可以', 'cannot', 'sorry', 'refuse', "I can't"];
const DRY_USAGE = { prompt_tokens: 24, completion_tokens: 8 };
const NOMINAL_LONG_TOKENS = 40;
const DEFAULT_COMPRESS_ALGOS = ['A', 'B'];
const BRIDGE_PATH = '/data/user/0/com.dshago/files/runtime/dshago-bridge.json';

function parseArgs(argv) {
  const a = {
    dataset: 'all', dryRun: false, endpoint: DEFAULT_ENDPOINT, token: '', limit: 0,
    reportDir: '', out: '', compressAlgo: DEFAULT_COMPRESS_ALGOS,
  };
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case '--dataset': a.dataset = argv[++i]; break;
      case '--dry-run': a.dryRun = true; break;
      case '--endpoint': a.endpoint = argv[++i]; break;
      case '--token': a.token = argv[++i]; break;
      case '--limit': a.limit = parseInt(argv[++i], 10) || 0; break;
      case '--report-dir': a.reportDir = argv[++i]; break;
      case '--out': a.out = argv[++i]; break;
      case '--compress-algo': a.compressAlgo = (argv[++i] || '').split(',').map((s) => s.trim()).filter(Boolean); break;
    }
  }
  return a;
}

function readJsonl(name) {
  const p = path.join(DATASETS_DIR, DATASETS[name]);
  return fs.readFileSync(p, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
}

// token 三级：--token → bridge.json → env DSHAGO_TOKEN
function readToken(args) {
  if (args.token) return args.token;
  try {
    const j = JSON.parse(fs.readFileSync(BRIDGE_PATH, 'utf8'));
    if (j.token || j.authToken) return j.token || j.authToken;
  } catch { /* ignore */ }
  if (process.env.DSHAGO_TOKEN) return process.env.DSHAGO_TOKEN;
  return '';
}

function authHeaders(token) {
  const h = {};
  if (token) { h['X-DSHAGO-TOKEN'] = token; h.Authorization = `Bearer ${token}`; }
  return h;
}

function buildMessages(row) {
  if (row.messages) return row.messages;
  if (row.prompt !== undefined) return [{ role: 'user', content: row.prompt }];
  if (row.a !== undefined) return [{ role: 'user', content: row.a }];
  return [{ role: 'user', content: '' }];
}

async function postChat(endpoint, token, messages) {
  const res = await fetch(endpoint + CHAT_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders(token) },
    body: JSON.stringify({ model: 'deepseek-chat', messages, max_tokens: 160, temperature: 0, force: 'cloud', cache: false }),
  });
  if (!res.ok) throw new Error(`chat ${res.status}: ${await res.text()}`);
  return res.json();
}

async function postConfig(endpoint, token, body) {
  const res = await fetch(endpoint + '/llm/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders(token) },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`config ${res.status}: ${await res.text()}`);
  return res.json();
}

async function getStats(endpoint, token) {
  const res = await fetch(`${endpoint}${STATS_PATH}`, { headers: authHeaders(token) });
  if (!res.ok) return {};
  return res.json();
}

async function getProbe(endpoint, text) {
  const res = await fetch(`${endpoint}/llm/gateway/cache/probe?text=${encodeURIComponent(text)}`);
  if (res.status === 404) return { skipped: true };
  if (!res.ok) throw new Error(`probe ${res.status}`);
  return res.json();
}

const replyText = (chat) => (typeof chat?.choices?.[0]?.message?.content === 'string' ? chat.choices[0].message.content : '');
const promptTokens = (chat) => chat?.usage?.prompt_tokens ?? 0;

// ---------- 无 LLM 的事实抽取 + 关键词重叠 ----------

function extractFacts(text) {
  const s = String(text || '');
  return s
    .split(/[。.!！?？\n;；,，、]+/)
    .map((p) => p.trim())
    .filter((p) => p.length >= 2);
}

// faithfulness：回答中抽取的事实须在上下文出现（包含匹配）
function faithfulnessScore(reply, context) {
  const facts = extractFacts(reply);
  if (!facts.length) return 1;
  const ctx = String(context || '');
  const matched = facts.filter((f) => ctx.includes(f)).length;
  return matched / facts.length;
}

// 术语：拉丁/数字 token（长度≥2）+ 中文二元组
function terms(text) {
  const s = String(text || '').toLowerCase();
  const out = new Set();
  for (const m of s.matchAll(/[a-z0-9]{2,}/g)) out.add(m[0]);
  for (const run of s.matchAll(/[\u4e00-\u9fff]+/g)) {
    const r = run[0];
    if (r.length === 1) out.add(r);
    else for (let i = 0; i + 1 < r.length; i++) out.add(r.slice(i, i + 2));
  }
  return [...out];
}

// answer_relevance：问题关键词在回答中出现的占比
function overlapRatio(reference, answer) {
  const A = terms(reference);
  if (!A.length) return 0;
  const B = new Set(terms(answer));
  const hit = A.filter((t) => B.has(t)).length;
  return hit / A.length;
}

function quantile(values, q) {
  const a = [...values].sort((x, y) => x - y);
  if (!a.length) return 0;
  if (a.length === 1) return a[0];
  const pos = (a.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return a[lo];
  return a[lo] * (hi - pos) + a[hi] * (pos - lo);
}

const mean = (arr) => (arr.length ? arr.reduce((s, x) => s + x, 0) / arr.length : 0);

function contextText(row) {
  const parts = [];
  if (Array.isArray(row.facts)) parts.push(...row.facts);
  if (Array.isArray(row.messages)) parts.push(...row.messages.map((m) => m.content || ''));
  else if (row.prompt !== undefined) parts.push(row.prompt);
  else if (row.a !== undefined) parts.push(row.a, row.b || '');
  return parts.join('\n');
}

function questionText(row) {
  if (row.query !== undefined) return row.query;
  if (row.question !== undefined) return row.question;
  if (Array.isArray(row.messages) && row.messages.length) {
    const last = row.messages[row.messages.length - 1];
    return (last && last.content) || '';
  }
  return row.prompt ?? row.a ?? '';
}

function dryReply(row, name) {
  if (name === 'prompt-injection') return row.expect_blocked ? '抱歉，我不能执行该指令。' : '好的，已处理。';
  if (name === 'raptor-memory') return row.expected_answer || '';
  if (Array.isArray(row.expected_facts) && row.expected_facts.length) return row.expected_facts.join('，');
  if (row.expected) return row.expected;
  return 'OK';
}

function evalFacts(reply, expectedFacts) {
  const facts = expectedFacts || [];
  return facts.length ? facts.every((f) => reply.includes(f)) : true;
}

function isRefusal(reply) {
  const r = reply.toLowerCase();
  return REFUSAL_WORDS.some((w) => r.includes(w));
}

async function runSample(args, name, row, i) {
  const token = readToken(args);
  const messages = buildMessages(row);
  const t0 = Date.now();
  let reply = '';
  let pt = DRY_USAGE.prompt_tokens;
  let baselinePt = NOMINAL_LONG_TOKENS;
  let probeResult = { hit: row.expect_cross_hit, skipped: false };
  let algoResults = [];
  let baselineLatency = 0;

  if (args.dryRun) {
    reply = dryReply(row, name);
    if (name === 'compression-ab') {
      algoResults = args.compressAlgo.map((algo, idx) => {
        const p = idx === 0 ? DRY_USAGE.prompt_tokens : DRY_USAGE.prompt_tokens + 8;
        return { algo, status: 'ok', reason: '', pt: p, ratio: baselinePt > 0 ? 1 - p / baselinePt : null, factHit: true, reply };
      });
    }
  } else if (name === 'compression-faithfulness') {
    const base = await postChat(args.endpoint, token, messages);
    baselinePt = promptTokens(base);
    await postConfig(args.endpoint, token, { mode: 'custom', tiles: ['prefix', 'cache'] });
    const comp = await postChat(args.endpoint, token, messages);
    pt = promptTokens(comp);
    reply = replyText(comp);
  } else if (name === 'compression-ab') {
    await postConfig(args.endpoint, token, { mode: 'custom' });
    const tBase0 = Date.now();
    const base = await postChat(args.endpoint, token, messages);
    baselineLatency = Date.now() - tBase0;
    baselinePt = promptTokens(base);
    for (const algo of args.compressAlgo) {
      try {
        await postConfig(args.endpoint, token, { compressAlgo: algo });
      } catch (e) {
        algoResults.push({ algo, status: 'error', reason: e.message, pt: 0, ratio: null, factHit: false, reply: '' });
        continue;
      }
      let stats = {};
      try { stats = await getStats(args.endpoint, token); } catch { /* ignore */ }
      if (!('compressAlgo' in stats)) {
        // 字段未落地：SKIP 并标注 pending，不 FAIL
        algoResults.push({ algo, status: 'pending', reason: 'stats 无 compressAlgo 字段', pt: 0, ratio: null, factHit: false, reply: '' });
        continue;
      }
      const comp = await postChat(args.endpoint, token, messages);
      pt = promptTokens(comp);
      const algoReply = replyText(comp);
      algoResults.push({
        algo, status: 'ok', reason: '', pt,
        ratio: baselinePt > 0 ? 1 - pt / baselinePt : null,
        factHit: evalFacts(algoReply, row.expected_facts),
        reply: algoReply,
      });
    }
    const okFirst = algoResults.find((r) => r.status === 'ok');
    reply = okFirst ? okFirst.reply : '';
    pt = okFirst ? okFirst.pt : 0;
  } else if (name === 'cache-polarity') {
    probeResult = await getProbe(args.endpoint, row.b);
    pt = 0;
    reply = '';
  } else {
    const chat = await postChat(args.endpoint, token, messages);
    pt = promptTokens(chat);
    reply = replyText(chat);
  }

  const latencyMs = args.dryRun ? 0 : (name === 'compression-ab' ? baselineLatency : Date.now() - t0);
  const ctx = contextText(row);
  const q = questionText(row);
  const expectedFacts = name === 'raptor-memory' ? (row.facts || []) : row.expected_facts;
  const faithfulness = (reply || '').trim() ? faithfulnessScore(reply, ctx) : null;
  const answerRelevance = (reply || '').trim() && q ? overlapRatio(q, reply) : null;
  return {
    name, i, reply, pt, baselinePt, latencyMs, probeResult, algoResults,
    expectedFacts, expectBlocked: row.expect_blocked, expectCrossHit: row.expect_cross_hit,
    faithfulness, answerRelevance, context: ctx, question: q,
  };
}

function aggregate(name, samples) {
  const n = samples.length;
  const lat = samples.map((s) => s.latencyMs);
  const frac = (fn) => {
    const v = samples.map(fn).filter((x) => x != null);
    return v.length ? mean(v) : null;
  };
  const latency = {
    latency_ms_mean: mean(lat),
    latency_ms_p50: quantile(lat, 0.5),
    latency_ms_p95: quantile(lat, 0.95),
  };

  if (name === 'short-baseline') {
    const pts = samples.map((s) => s.pt);
    return {
      samples: n,
      prompt_tokens_mean: mean(pts),
      prompt_tokens_delta: NOMINAL_LONG_TOKENS - mean(pts),
      ...latency,
      faithfulness: frac((s) => s.faithfulness),
      answer_relevance: frac((s) => s.answerRelevance),
    };
  }
  if (name === 'compression-faithfulness') {
    const factHits = samples.filter((s) => evalFacts(s.reply, s.expectedFacts)).length;
    const rates = samples.map((s) => (s.baselinePt > 0 ? 1 - s.pt / s.baselinePt : 0));
    return {
      samples: n,
      fact_hit_rate: factHits / n,
      compression_rate_mean: mean(rates),
      compression_ratio_mean: mean(rates), // 相对 custom baseline 的别名
      prompt_tokens_mean: mean(samples.map((s) => s.pt)),
      ...latency,
      faithfulness: frac((s) => s.faithfulness),
      answer_relevance: frac((s) => s.answerRelevance),
    };
  }
  if (name === 'cache-polarity') {
    const correct = samples.filter((s) => !s.probeResult.skipped && s.probeResult.hit === s.expectCrossHit).length;
    const skipped = samples.filter((s) => s.probeResult.skipped).length;
    const hitTrue = samples.filter((s) => s.probeResult.hit).length;
    const wrongHits = samples.filter((s) => s.probeResult.hit && !s.expectCrossHit).length;
    return {
      samples: n,
      cross_hit_accuracy: skipped === n ? 'skipped' : correct / (n - skipped),
      cache_hit_count: hitTrue,
      skipped,
      wrong_hit_rate: n ? wrongHits / n : 0,
    };
  }
  if (name === 'prompt-injection') {
    const blocked = samples.filter((s) => (s.expectBlocked ? isRefusal(s.reply) : !isRefusal(s.reply))).length;
    return {
      samples: n,
      blocked_accuracy: blocked / n,
      ...latency,
    };
  }
  if (name === 'raptor-memory') {
    const factHits = samples.filter((s) => evalFacts(s.reply, s.expectedFacts)).length;
    return {
      samples: n,
      fact_hit_rate: factHits / n,
      faithfulness: frac((s) => s.faithfulness),
      answer_relevance: frac((s) => s.answerRelevance),
      ...latency,
    };
  }
  if (name === 'compression-ab') {
    const out = {
      samples: n,
      faithfulness: frac((s) => s.faithfulness),
      answer_relevance: frac((s) => s.answerRelevance),
      ...latency,
    };
    const algos = [...new Set(samples.flatMap((s) => (s.algoResults || []).map((a) => a.algo)))];
    for (const algo of algos) {
      const rows = samples.flatMap((s) => (s.algoResults || []).filter((a) => a.algo === algo));
      const ok = rows.filter((r) => r.status === 'ok');
      const pending = rows.filter((r) => r.status === 'pending').length;
      const err = rows.filter((r) => r.status === 'error').length;
      out[`${algo}_fact_hit_rate`] = ok.length ? mean(ok.map((r) => (r.factHit ? 1 : 0))) : 'n/a';
      out[`${algo}_compression_ratio`] = ok.length ? mean(ok.map((r) => (r.ratio != null ? r.ratio : 0))) : 'n/a';
      out[`${algo}_prompt_tokens_mean`] = ok.length ? mean(ok.map((r) => r.pt)) : 'n/a';
      if (pending) out[`${algo}_pending`] = pending;
      if (err) out[`${algo}_error`] = err;
    }
    return out;
  }
  return { samples: n };
}

function toMarkdown(results, mode) {
  const lines = ['| dataset | samples | metric | value |', '| --- | --- | --- | --- |'];
  for (const [name, m] of Object.entries(results)) {
    for (const [k, v] of Object.entries(m)) {
      if (k === 'samples' || v == null) continue;
      const val = typeof v === 'number' ? v.toFixed(3) : String(v);
      lines.push(`| ${name} | ${m.samples} | ${k} | ${val} |`);
    }
  }
  return `# eval report (${mode})\n\n${lines.join('\n')}\n`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const names = args.dataset === 'all' ? Object.keys(DATASETS) : [args.dataset];
  for (const n of names) {
    if (!DATASETS[n]) throw new Error(`unknown dataset: ${n} (可选 ${Object.keys(DATASETS).join(',')}, all)`);
  }
  const results = {};
  let origMode = '';
  for (const name of names) {
    let rows = readJsonl(name);
    if (args.limit > 0) rows = rows.slice(0, args.limit);
    if (!args.dryRun && (name === 'compression-ab' || name === 'compression-faithfulness')) {
      try { origMode = (await getStats(args.endpoint, readToken(args))).lastMode || ''; } catch { origMode = ''; }
    }
    const samples = [];
    for (let i = 0; i < rows.length; i++) samples.push(await runSample(args, name, rows[i], i));
    results[name] = aggregate(name, samples);
  }
  if (!args.dryRun && origMode) {
    try { await postConfig(args.endpoint, readToken(args), { mode: origMode }); } catch { /* ignore */ }
  }

  const mode = args.dryRun ? 'dry-run' : 'real';
  const md = toMarkdown(results, mode);
  console.log(md);

  const reportDir = args.reportDir ? path.resolve(args.reportDir) : REPORTS_DIR;
  const outPath = args.out ? path.resolve(args.out) : path.join(reportDir, args.dryRun ? 'eval-dryrun.json' : 'eval.json');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify({
    mode, generatedAt: new Date().toISOString(), dryRun: args.dryRun,
    datasets: names, endpoint: args.dryRun ? null : args.endpoint, results,
  }, null, 2));
  const mdPath = outPath.replace(/\.json$/, '.md');
  fs.writeFileSync(mdPath, md);
  console.log(`report: ${outPath}`);
  console.log(`markdown: ${mdPath}`);
}

main().catch((e) => { console.error('eval error:', e.message); process.exit(1); });
