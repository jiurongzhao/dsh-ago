#!/usr/bin/env node
// 本地 Qwen3 真机基准 + 离线压缩 A/B（纯 Node，零依赖）。
// 全程只用本地 llama-server 的 /completion（老接口），绝不调用云端/官方 API（严禁 /llm/gateway/v1/*）。
// 模型管理走控制面 18091 的 /llm/start|status|stop；token 从桥接文件读取，绝不打印/落盘。
// 用法：node scripts/bench-local-eval.mjs [--endpoint URL] [--model name] [--runs N] [--keep-running] [--token T]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const DEFAULTS = {
  endpoint: 'http://127.0.0.1:18091',
  model: 'model.gguf',
  runs: 3,
  historyChars: 3600,
  decodeTokens: 32,
  compressTokens: 512,
  budgetRatio: 0.35,
  nTexts: 8,
  judgeTokens: 6,
};

// ---------------------------------------------------------------------------
// 参数解析
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const a = { ...DEFAULTS };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const next = () => argv[++i];
    if (k === '--endpoint') a.endpoint = next();
    else if (k === '--model') a.model = next();
    else if (k === '--runs') a.runs = parseInt(next(), 10);
    else if (k === '--token') a.token = next();
    else if (k === '--keep-running') a.keepRunning = true;
    else if (k === '--history-chars') a.historyChars = parseInt(next(), 10);
    else if (k === '--decode-tokens') a.decodeTokens = parseInt(next(), 10);
    else if (k === '--budget-ratio') a.budgetRatio = parseFloat(next());
    else if (k === '--n-texts') a.nTexts = parseInt(next(), 10);
    else if (k === '--selftest') a.selftest = true;
  }
  return a;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (arr) => {
  const v = [...arr].filter((x) => x != null && !Number.isNaN(x)).sort((x, y) => x - y);
  return v.length ? v[Math.floor(v.length / 2)] : null;
};
const round = (x, d = 2) => (x == null ? null : +Number(x).toFixed(d));

// ---------------------------------------------------------------------------
// HTTP 与 token
// ---------------------------------------------------------------------------
async function httpJson(method, url, { headers = {}, body, timeoutMs = 30000 } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    let json = null;
    try { json = await res.json(); } catch { /* ignore */ }
    return { status: res.status, json, error: '' };
  } catch (e) {
    return { status: 0, json: null, error: String((e && e.message) || e) };
  } finally {
    clearTimeout(t);
  }
}

function readBridgeViaTsu() {
  try {
    const out = execFileSync('tsu', ['-c', 'cat /data/user/0/com.dshago/files/runtime/dshago-bridge.json'], {
      encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const b = JSON.parse(out);
    return b && b.token ? b : null;
  } catch { return null; }
}

function readBridgeCandidates() {
  const paths = [];
  if (process.env.DSHAGO_BRIDGE) paths.push(process.env.DSHAGO_BRIDGE);
  // 云手机 app 私有目录（root/tsu 下可直接读）；相对路径兜底（主机侧开发场景）。
  paths.push('/data/user/0/com.dshago/files/runtime/dshago-bridge.json');
  paths.push('files/runtime/dshago-bridge.json', 'files/dshago-bridge.json', 'dshago-bridge.json', 'runtime/dshago-bridge.json');
  return paths;
}

function resolveToken(args) {
  if (args.token) return args.token;
  if (process.env.DSHAGO_TOKEN) return process.env.DSHAGO_TOKEN;
  const tsu = readBridgeViaTsu();
  if (tsu) return tsu.token;
  for (const p of readBridgeCandidates()) {
    try {
      if (fs.existsSync(p)) {
        const b = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (b && b.token) return b.token;
      }
    } catch { /* ignore */ }
  }
  return '';
}

function authHeaders(token) {
  const h = {};
  if (token) { h['X-DSHAGO-TOKEN'] = token; h.Authorization = `Bearer ${token}`; }
  return h;
}

// ---------------------------------------------------------------------------
// 模型管理（控制面 /llm/start|status|stop）
// ---------------------------------------------------------------------------
async function llmStatus(args, token) {
  const r = await httpJson('GET', `${args.endpoint}/llm/status`, { headers: authHeaders(token), timeoutMs: 10000 });
  return r.json || {};
}

async function llmStart(args, token) {
  const q = `?model=${encodeURIComponent(args.model)}`;
  const r = await httpJson('POST', `${args.endpoint}/llm/start${q}`, { headers: authHeaders(token), timeoutMs: 15000 });
  return { ok: r.status >= 200 && r.status < 300, status: r.status, json: r.json };
}

async function llmStop(args, token) {
  const r = await httpJson('POST', `${args.endpoint}/llm/stop`, { headers: authHeaders(token), timeoutMs: 20000 });
  return { ok: r.status >= 200 && r.status < 300, status: r.status, json: r.json };
}

async function waitRunning(args, token, timeoutMs = 180000) {
  const t0 = Date.now();
  let last = {};
  while (Date.now() - t0 < timeoutMs) {
    last = await llmStatus(args, token);
    if (last && last.running && last.port > 0) return last;
    await sleep(2000);
  }
  return last;
}

// ---------------------------------------------------------------------------
// 本地 /completion（老接口）
// ---------------------------------------------------------------------------
async function completion(port, prompt, nPredict, temperature = 0) {
  const url = `http://127.0.0.1:${port}/completion`;
  const t0 = Date.now();
  const r = await httpJson('POST', url, {
    body: { prompt, n_predict: nPredict, temperature, stream: false },
    timeoutMs: 300000,
  });
  const wallMs = Date.now() - t0;
  const t = (r.json && r.json.timings) || {};
  return {
    ok: r.status >= 200 && r.status < 300,
    status: r.status,
    wallMs,
    error: r.error || '',
    promptN: t.prompt_n ?? null,
    promptMs: t.prompt_ms ?? null,
    promptPerSec: t.prompt_per_second ?? null,
    predictedN: t.predicted_n ?? null,
    predictedMs: t.predicted_ms ?? null,
    predictedPerSec: t.predicted_per_second ?? null,
    content: (r.json && r.json.content) || '',
  };
}

function chatPrompt(userText) {
  return `<|im_start|>user\n${userText}\n<|im_end|>\n<|im_start|>assistant\n`;
}

// ---------------------------------------------------------------------------
// 确定性结构化历史（~N 字符）
// ---------------------------------------------------------------------------
function buildHistory(targetChars) {
  const parts = [];
  let total = 0;
  let i = 0;
  while (total < targetChars) {
    const rec = {
      seq: i,
      ts: '2026-12-14T16:00:00Z',
      level: 'info',
      svc: 'compressor',
      op: 'flush',
      path: `/data/aurora/cache/blob-${String(i).padStart(4, '0')}.bin`,
      ratio: +(3 + ((i * 7) % 40) / 10).toFixed(2),
      latencyMs: 8 + (i % 17),
      status: 'ok',
    };
    const s = JSON.stringify(rec);
    parts.push(s);
    total += s.length + 1;
    i++;
  }
  return parts.join('\n');
}

// ---------------------------------------------------------------------------
// 次模压缩（SubmodularCompressor.kt 的 JS 忠实移植）+ 首尾截断基线
// ---------------------------------------------------------------------------
const CHARS_PER_TOKEN = 2.5;
const IMPORTANCE_WEIGHT = 0.3;
const STOP = new Set([
  'the','a','an','is','are','was','were','be','been','of','to','in','on','at','for','with','and','or','not','this','that','it','as','by','from','we','you','they','he','she','i','my','your','their','our','his','her','its','can','will','would','should','could','may','do','does','did','have','has','had',
  '的','了','是','在','和','与','或','及','也','就','都','而','但','却','如果','因为','所以','但是','而且','然后','一个','这个','那个','这些','那些','我们','你们','他们','它们','自己','什么','怎么','为什么','如何','可以','能够','应该','需要','已经','正在','进行','通过','根据','关于','对于','以及','还是','还有','不是','没有','这样','那样','现在','时候','可能','一定','一些','很多',
]);
const QUOTED = /["'“”‘’]([^"'“”‘’]{2,60})["'“”‘’]/g;
const NUMBER = /\d+(?:[.,]\d+)*(?:%|[kKmMgGtTpP]?[bB]|元|秒|分|小时|天|个|次|倍)?/g;
const PATH = /(?:[/][A-Za-z0-9_.\-]+){2,}|[A-Za-z]:[\\/][A-Za-z0-9_.\-\\/]+|[\w.\-]+\/[A-Za-z0-9_.\-/]+/g;
const CODE = /\b[A-Z][A-Z0-9_-]*\d[A-Z0-9_-]*\b/g;
const CJK_RUN = /[\u4e00-\u9fa5]+/g;

function norm(s) { return s.trim().replace(/^["'“”‘’.,;:，。]+|["'“”‘’.,;:，。]+$/g, '').toUpperCase(); }
function cjkWords(text) {
  const out = new Set();
  for (const m of text.matchAll(CJK_RUN)) {
    const run = m[0];
    if (run.length < 2) continue;
    if (run.length <= 4) { if (!STOP.has(run)) out.add(run); }
    else {
      for (let i = 0; i < run.length - 1; i++) { const w = run.slice(i, i + 2); if (!STOP.has(w)) out.add(w); }
      if (run.length <= 6 && !STOP.has(run)) out.add(run);
    }
  }
  return out;
}
function entities(text) {
  const out = new Set();
  for (const m of text.matchAll(QUOTED)) out.add(norm(m[1]));
  for (const m of text.matchAll(PATH)) out.add(norm(m[0]));
  for (const m of text.matchAll(CODE)) out.add(norm(m[0]));
  for (const m of text.matchAll(NUMBER)) { const v = m[0].trim(); if (v) out.add('N:' + v); }
  for (const w of cjkWords(text)) out.add(w);
  return new Set([...out].filter((x) => x && x.length >= 2));
}

function select(cands, budgetTokens) {
  if (!cands.length || budgetTokens <= 0) return [];
  const covered = new Set();
  const queue = cands.map((c) => ({ cand: c, gain: c.entities.size + IMPORTANCE_WEIGHT * c.importance }));
  const selected = [];
  let used = 0;
  while (queue.length && used < budgetTokens) {
    queue.sort((a, b) => b.gain - a.gain);
    const top = queue.shift();
    const newEntities = [...top.cand.entities].filter((e) => !covered.has(e)).length;
    const actual = newEntities + IMPORTANCE_WEIGHT * top.cand.importance;
    const next = queue[0];
    if (next && actual < next.gain) { top.gain = actual; queue.push(top); continue; }
    if (actual <= 0) break;
    if (top.cand.tokens > budgetTokens - used) continue;
    selected.push(top.cand);
    used += top.cand.tokens;
    top.cand.entities.forEach((e) => covered.add(e));
  }
  return selected;
}

function estimateTokens(chars) { return Math.max(1, Math.ceil(chars / CHARS_PER_TOKEN)); }
function splitSentences(text) {
  const out = [];
  let sb = '';
  for (const ch of text) {
    sb += ch;
    if ('.!?。！？；;\n'.includes(ch)) {
      const s = sb.trim();
      if (s) out.push(s);
      sb = '';
    }
  }
  const tail = sb.trim();
  if (tail) out.push(tail);
  return out;
}
function importance(text) {
  const ents = entities(text).size;
  let score = Math.min(1, ents / 8);
  if (NUMBER.test(text)) score += 0.2;
  if (text.includes('"') || text.includes('“')) score += 0.1;
  return score;
}
function headTail(sentences, budgetChars) {
  if (!sentences.length) return '';
  if (sentences.length === 1) return sentences[0];
  const joined = sentences[0] + ' … ' + sentences[sentences.length - 1];
  return joined.length <= budgetChars ? joined : sentences[0].slice(0, budgetChars);
}
function compress(text, budgetChars) {
  const sentences = splitSentences(text);
  const budgetTokens = Math.max(1, Math.floor(budgetChars / CHARS_PER_TOKEN));
  const cands = sentences.map((s, i) => ({
    id: i, text: s,
    tokens: estimateTokens(s.length),
    entities: entities(s),
    importance: importance(s),
  }));
  const selected = select(cands, budgetTokens);
  if (!selected.length) return headTail(sentences, budgetChars);
  const chosen = [...selected].sort((a, b) => a.id - b.id).map((c) => c.text).join(' ');
  return chosen.length <= budgetChars ? chosen : chosen.slice(0, budgetChars);
}
function baselineCompress(text, budgetChars) {
  if (text.length <= budgetChars) return text;
  const head = Math.floor(budgetChars / 2);
  const tail = budgetChars - head;
  return text.slice(0, head) + '\n…\n' + text.slice(text.length - tail);
}

// ---------------------------------------------------------------------------
// A/B 文本生成：每篇中间句含一个「稀有事实」（编号），首尾句为无唯一实体的填充
// ---------------------------------------------------------------------------
const FACT_CODES = ['AURORA', 'GAMMA', 'ZEBRA', 'NOVA', 'ORBIT', 'PULSE', 'QUARK', 'VECTOR'];
function rng(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function genOneText(idx, nSent = 14) {
  const rnd = rng(1000 + idx);
  const code = FACT_CODES[idx % FACT_CODES.length] + '-' + (7000 + idx * 137 + Math.floor(rnd() * 23));
  const sents = [];
  for (let i = 0; i < nSent; i++) {
    if (i === Math.floor(nSent / 2)) {
      const num = 10 + Math.floor(rnd() * 80);
      sents.push(`事实记录 ${code}：磁盘占用 ${num}%，路径 /data/${code.toLowerCase()}/cache 的压缩比达到 ${num} 倍，需要按 "保留关键约束" 处理。`);
    } else {
      const verbs = ['系统运行正常', '检查状态完成', '日志已经记录', '任务继续执行', '缓存已经清理', '连接保持稳定'];
      sents.push(`${verbs[i % verbs.length]}，请保持稳定输出，系统运行正常且检查状态完成，无需额外干预。`);
    }
  }
  return { text: sents.join(''), gold: code, sents };
}

function parseYesNo(content) {
  const c = (content || '').trim();
  if (!c) return 'ambiguous';
  const hasYes = /是/.test(c);
  const hasNo = /否/.test(c);
  if (hasYes && !hasNo) return 'yes';
  if (hasNo && !hasYes) return 'no';
  if (hasYes && hasNo) return c.indexOf('是') <= c.indexOf('否') ? 'yes' : 'no';
  return 'ambiguous';
}

// ---------------------------------------------------------------------------
// 算法自检（--selftest，不触碰模型）
// ---------------------------------------------------------------------------
function selfTest() {
  const problems = [];
  const t = genOneText(0);
  if (!t.text.includes(t.gold)) problems.push('genOneText: gold 不在原文中');
  if (t.sents.length < 3) problems.push('genOneText: 句子数异常');
  if (t.text.startsWith(t.gold) || t.text.endsWith(t.gold)) problems.push('genOneText: gold 位于首/尾（应居中）');
  const budget = Math.max(1, Math.floor(t.text.length * 0.35));
  const base = baselineCompress(t.text, budget);
  const sub = compress(t.text, budget);
  if (base.includes(t.gold)) problems.push('baselineCompress 误保留 gold（首尾截断应丢弃中段事实）');
  if (!sub.includes(t.gold)) problems.push('compress(CELF) 丢失 gold（应保留唯一事实）');
  if (sub.length > budget) problems.push(`compress 超预算（${sub.length} > ${budget}）`);
  // 一致性：estimateTokens / splitSentences / entities 基本健全
  if (splitSentences(t.text).length !== t.sents.length) problems.push('splitSentences 句子数与 genOneText 不一致');
  const est = estimateTokens(t.text.length);
  if (est !== Math.max(1, Math.ceil(t.text.length / CHARS_PER_TOKEN))) problems.push('estimateTokens 计算错误');
  const entGold = entities(t.sents[Math.floor(t.sents.length / 2)]);
  if (![...entGold].some((e) => e === t.gold)) problems.push('entities 未提取到 gold 编号');
  if (process.env.SELFTEST_DEBUG) {
    const ss = splitSentences(t.text);
    ss.forEach((s, i) => {
      console.log(`[${i}] tok=${estimateTokens(s.length)} len=${s.length} ent=${entities(s).size} imp=${importance(s).toFixed(2)} | ${s.slice(0, 30)}`);
    });
    console.log('--- baseline ---\n' + base);
    console.log('--- submodular ---\n' + sub);
  }
  console.log(problems.length ? `SELFTEST FAIL:\n- ${problems.join('\n- ')}` : 'SELFTEST OK');
  console.log(`  gold=${t.gold} fullChars=${t.text.length} budget=${budget} baseline=${base.length} sub=${sub.length}`);
  process.exit(problems.length ? 1 : 0);
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.selftest) { selfTest(); return; }
  const startedAt = new Date();
  const token = resolveToken(args);
  if (!token) {
    console.error('[ERR] 未取得控制面 token（--token / DSHAGO_TOKEN / tsu 桥接文件均不可用）');
    process.exit(2);
  }

  // 1) 确保模型在跑：已运行则复用，否则 /llm/start
  let st = await llmStatus(args, token);
  let startedByUs = false;
  if (st && st.running && st.port > 0) {
    console.log(`[info] 复用已运行模型，port=${st.port}`);
  } else {
    console.log(`[info] 启动模型 ${args.model} …`);
    const sr = await llmStart(args, token);
    if (!sr.ok) {
      console.error(`[ERR] /llm/start 失败：status=${sr.status} ${JSON.stringify(sr.json || sr)}`);
      process.exit(3);
    }
    startedByUs = true;
    st = await waitRunning(args, token);
  }
  if (!st || !st.running || !(st.port > 0)) {
    console.error(`[ERR] 模型未就绪：${JSON.stringify(st)}`);
    if (startedByUs) await llmStop(args, token);
    process.exit(4);
  }
  const port = st.port;
  const modelName = st.model || args.model;
  console.log(`[info] 模型就绪 port=${port} model=${modelName}`);

  const report = {
    suite: 'local-eval',
    startedAt: startedAt.toISOString(),
    endpoint: args.endpoint,
    model: modelName,
    port,
    params: { runs: args.runs, historyChars: args.historyChars, decodeTokens: args.decodeTokens, compressTokens: args.compressTokens, budgetRatio: args.budgetRatio, nTexts: args.nTexts },
    prefill: null,
    decode: null,
    llmCompress: null,
    ab: null,
    errors: [],
  };

  try {
    // 预热：1 token
    await completion(port, chatPrompt('你好'), 1, 0);

    // ---- ① 3.6KB 结构化历史：prefill + TTFT ----
    const history = buildHistory(args.historyChars);
    const pre = await completion(port, history, 1, 0);
    report.prefill = {
      promptChars: history.length,
      promptN: pre.promptN,
      promptMs: pre.promptMs,
      promptPerSec: pre.promptPerSec,
      ttftMs: pre.promptMs,
      wallMs: pre.wallMs,
      error: pre.error,
    };

    // ---- ①b decode（n_predict=32，runs 次取中位）----
    const decRuns = [];
    for (let i = 0; i < args.runs; i++) {
      const d = await completion(port, history, args.decodeTokens, 0);
      if (d.ok && d.predictedPerSec != null) decRuns.push({ wallMs: d.wallMs, predictedN: d.predictedN, predictedMs: d.predictedMs, predictedPerSec: d.predictedPerSec });
    }
    const decPps = decRuns.map((r) => r.predictedPerSec);
    report.decode = {
      runs: decRuns,
      medianTokPerSec: round(median(decPps)),
      medianPredictedMs: round(median(decRuns.map((r) => r.predictedMs))),
      nPredict: args.decodeTokens,
    };

    // ---- ② 本地模型执行压缩任务（3.6KB → ≤500 字）----
    const compressPrompt = chatPrompt(
      '请把下面的历史日志压缩成一段不超过 500 字的摘要，保留关键事实（编号、路径、数值、结论）。直接输出摘要，不要解释。\n\n历史日志：\n' + history
    );
    const cp = await completion(port, compressPrompt, args.compressTokens, 0);
    report.llmCompress = {
      promptChars: history.length,
      inputTokens: cp.promptN,
      outputChars: cp.content ? cp.content.length : 0,
      outputTokens: cp.predictedN,
      wallMs: cp.wallMs,
      decodeTokPerSec: cp.predictedMs > 0 && cp.predictedN ? round((cp.predictedN / cp.predictedMs) * 1000) : null,
      error: cp.error,
    };

    // ---- ③ 离线压缩 A/B：首尾截断 vs 次模 CELF，本地模型当裁判 ----
    const texts = [];
    for (let i = 0; i < args.nTexts; i++) texts.push(genOneText(i));
    const abRows = [];
    let judgeCalls = 0;
    for (const t of texts) {
      const budgetChars = Math.max(1, Math.floor(t.text.length * args.budgetRatio));
      const row = { gold: t.gold, fullChars: t.text.length, budgetChars };
      for (const method of ['baseline', 'submodular']) {
        const outText = method === 'baseline' ? baselineCompress(t.text, budgetChars) : compress(t.text, budgetChars);
        const exactHit = outText.includes(t.gold);
        // 本地模型裁判（抽取式 是/否）
        const jq = chatPrompt(`下面是压缩后的文本：\n${outText}\n\n问题：这段压缩文本是否明确包含编号「${t.gold}」？只回答「是」或「否」。`);
        const j = await completion(port, jq, args.judgeTokens, 0);
        judgeCalls++;
        const jContent = (j.content || '').trim().slice(0, 40);
        const judge = parseYesNo(j.content);
        row[method] = { outChars: outText.length, exactHit, judge, judgeRaw: jContent };
      }
      abRows.push(row);
    }
    // 汇总命中
    report.ab = {
      nTexts: texts.length,
      budgetRatio: args.budgetRatio,
      rows: abRows,
      judgeCalls,
      summary: {
        baselineExactHit: `${abRows.filter((r) => r.baseline.exactHit).length}/${texts.length}`,
        submodularExactHit: `${abRows.filter((r) => r.submodular.exactHit).length}/${texts.length}`,
        baselineJudgeHit: `${abRows.filter((r) => r.baseline.judge === 'yes').length}/${texts.length}`,
        submodularJudgeHit: `${abRows.filter((r) => r.submodular.judge === 'yes').length}/${texts.length}`,
        baselineJudgeNo: abRows.filter((r) => r.baseline.judge === 'no').length,
        submodularJudgeNo: abRows.filter((r) => r.submodular.judge === 'no').length,
        ambiguous: abRows.filter((r) => r.baseline.judge === 'ambiguous' || r.submodular.judge === 'ambiguous').length,
      },
    };
  } finally {
    // 清理：停模型（除非 --keep-running）
    if (startedByUs && !args.keepRunning) {
      await llmStop(args, token);
      await sleep(1500);
      const after = await llmStatus(args, token);
      report.stopped = { ok: after && after.running === false, running: after && after.running, port: after && after.port };
    } else if (!startedByUs) {
      report.stopped = { note: '复用既有进程，未停止' };
    } else {
      report.stopped = { note: '--keep-running，未停止' };
    }
  }

  // ---- 写报告 + 打印 ----
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(process.cwd(), 'scripts', 'bench', 'reports');
  fs.mkdirSync(dir, { recursive: true });
  const mdPath = path.join(dir, `local-bench-${ts}.md`);
  const jsonPath = path.join(dir, `local-bench-${ts}.json`);
  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2));
  fs.writeFileSync(mdPath, renderMarkdown(report));
  console.log('\n===== 本地真机基准 + 离线压缩 A/B 结果 =====\n');
  console.log(renderMarkdown(report));
  console.log(`\n报告已写：${mdPath}`);
  console.log(`JSON 已写：${jsonPath}`);
}

function renderMarkdown(r) {
  const L = [];
  L.push(`# 本地 Qwen3 真机基准 + 离线压缩 A/B`);
  L.push(``);
  L.push(`- 时间：${r.startedAt}  |  模型：${r.model}  |  端口：${r.port}`);
  L.push(`- 参数：runs=${r.params.runs} historyChars=${r.params.historyChars} decodeTokens=${r.params.decodeTokens} compressTokens=${r.params.compressTokens} budgetRatio=${r.params.budgetRatio} nTexts=${r.params.nTexts}`);
  L.push(``);
  L.push(`## ① 吞吐 / 延迟（3.6KB 结构化历史）`);
  L.push(``);
  L.push(`| 指标 | 数值 |`);
  L.push(`| --- | --- |`);
  if (r.prefill) {
    L.push(`| prefill (prompt_per_second, tok/s) | ${r.prefill.promptPerSec ?? '-'} |`);
    L.push(`| TTFT (prompt_ms) | ${r.prefill.ttftMs ?? '-'} ms |`);
    L.push(`| 输入 token 数 (prompt_n) | ${r.prefill.promptN ?? '-'} |`);
  }
  if (r.decode) {
    L.push(`| decode (predicted_per_second, 中位) | ${r.decode.medianTokPerSec ?? '-'} tok/s |`);
    L.push(`| decode 中位 predicted_ms | ${r.decode.medianPredictedMs ?? '-'} ms |`);
  }
  L.push(``);
  L.push(`## ② 本地模型压缩任务（3.6KB → ≤500 字）`);
  L.push(``);
  if (r.llmCompress) {
    const c = r.llmCompress;
    L.push(`| 指标 | 数值 |`);
    L.push(`| --- | --- |`);
    L.push(`| 输入 token | ${c.inputTokens ?? '-'} |`);
    L.push(`| 输出字符 / token | ${c.outputChars} / ${c.outputTokens ?? '-'} |`);
    L.push(`| 总耗时 | ${c.wallMs} ms |`);
    L.push(`| 生成 tok/s | ${c.decodeTokPerSec ?? '-'} |`);
  }
  L.push(``);
  L.push(`## ③ 离线压缩 A/B（首尾截断 vs 次模 CELF，本地模型当裁判）`);
  L.push(``);
  if (r.ab) {
    const s = r.ab.summary;
    L.push(`| 指标 | 首尾截断 (baseline) | 次模 CELF (submodular) |`);
    L.push(`| --- | --- | --- |`);
    L.push(`| 精确子串命中 (gold 在压缩文本中) | ${s.baselineExactHit} | ${s.submodularExactHit} |`);
    L.push(`| 模型裁判命中 (是) | ${s.baselineJudgeHit} | ${s.submodularJudgeHit} |`);
    L.push(`| 模型裁判未命中 (否) | ${s.baselineJudgeNo} | ${s.submodularJudgeNo} |`);
    L.push(``);
    L.push(`裁判调用次数：${r.ab.judgeCalls}；出现歧义（非 是/否）的样本：${s.ambiguous}`);
  }
  if (r.stopped) L.push(``), L.push(`## 清理状态`), L.push(``), L.push(`\`\`\`json\n${JSON.stringify(r.stopped)}\n\`\`\``);
  return L.join('\n');
}

main().catch((e) => { console.error('[ERR] 未捕获异常：', e); process.exit(1); });
