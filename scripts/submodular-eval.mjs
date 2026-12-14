// 预算化次模压缩评估：对比「随机 / 首尾截断 / 关键词高频」三种基线。
// 指标（同一 token 预算下）：事实/实体覆盖率、冗余率（Jaccard 重合）、耗时。
// 纯 Node，无外部依赖；次模算法为 SubmodularCompressor.kt 的 JS 忠实移植。
// 用法：node scripts/submodular-eval.mjs

const CHARS_PER_TOKEN = 2.5;
const IMPORTANCE_WEIGHT = 0.3;

// 确定性 PRNG（mulberry32），保证结果可复现。
function rng(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---- 实体抽取（与 Kotlin 一致）----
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
      for (let i = 0; i < run.length - 1; i++) {
        const w = run.slice(i, i + 2);
        if (!STOP.has(w)) out.add(w);
      }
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

// ---- 次模 CELF（JS 移植）----
function select(cands, budgetTokens) {
  if (!cands.length || budgetTokens <= 0) return [];
  const covered = new Set();
  const queue = cands.map((c) => ({
    cand: c,
    gain: c.entities.size + IMPORTANCE_WEIGHT * c.importance,
  }));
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

// ---- 文本生成：每篇含「稀有事实句」与「高频填充句」----
const FACT_CODES = ['AURORA', 'GAMMA', 'ZEBRA', 'NOVA', 'ORBIT', 'PULSE', 'QUARK', 'VECTOR'];
function genText(seed, nSent = 45) {
  const rnd = rng(seed);
  const sents = [];
  const gold = [];
  const factIdx = new Set();
  for (let i = 0; i < 12; i++) factIdx.add(Math.floor((i / 12) * nSent + rnd() * (nSent / 12)));
  for (let i = 0; i < nSent; i++) {
    let s;
    if (factIdx.has(i) || i === 0 || i === nSent - 1) {
      const code = FACT_CODES[i % FACT_CODES.length] + '-' + (7000 + i * 7 + Math.floor(rnd() * 5));
      const num = (10 + Math.floor(rnd() * 90)) + '.' + Math.floor(rnd() * 99);
      s = `事实记录 ${code}：磁盘占用 ${num}%，路径 /data/${code.toLowerCase()}/cache 的压缩比达到 ${num} 倍，需要按 "保留关键约束" 处理。`;
      gold.push('N:' + num);
      gold.push(code.toUpperCase());
    } else {
      const verbs = ['系统运行正常', '检查状态完成', '日志已经记录', '任务继续执行'];
      s = `${verbs[i % verbs.length]}，请保持稳定输出，系统运行正常且检查状态完成，无需额外干预。`;
    }
    sents.push(s);
  }
  return { sents, gold: new Set(gold) };
}

// ---- 基线 ----
function baselineHeadTail(cands, budget) {
  const out = []; let used = 0;
  for (const c of cands) { if (used + c.tokens > budget) break; out.push(c); used += c.tokens; }
  if (!out.length) return [cands[0]];
  return out;
}
function baselineRandom(cands, budget, seed) {
  const rnd = rng(seed); const arr = [...cands]; let used = 0; const out = [];
  while (arr.length && used < budget) {
    const idx = Math.floor(rnd() * arr.length); const c = arr.splice(idx, 1)[0];
    if (c.tokens > budget - used) continue; out.push(c); used += c.tokens;
  }
  return out.length ? out : [cands[0]];
}
function baselineKeyword(cands, budget) {
  // 关键词高频：句子 TF（词频）降序取前若干，直到预算。
  const freq = new Map();
  for (const c of cands) for (const e of c.entities) freq.set(e, (freq.get(e) || 0) + 1);
  const scored = cands.map((c) => ({
    c, s: [...c.entities].reduce((a, e) => a + (freq.get(e) || 0), 0),
  })).sort((a, b) => b.s - a.s);
  const out = []; let used = 0;
  for (const { c } of scored) { if (used + c.tokens > budget) continue; out.push(c); used += c.tokens; }
  return out.length ? out : [cands[0]];
}

// ---- 指标 ----
function coverage(selCands, gold) {
  const seen = new Set();
  for (const c of selCands) c.entities.forEach((e) => seen.add(e));
  let hit = 0;
  for (const g of gold) if (seen.has(g)) hit++;
  return gold.size ? hit / gold.size : 0;
}
function redundancy(selCands) {
  // 冗余率 = 平均成对 Jaccard 重合（实体集），越低越好。
  if (selCands.length < 2) return 0;
  let sum = 0, cnt = 0;
  for (let i = 0; i < selCands.length; i++) {
    for (let j = i + 1; j < selCands.length; j++) {
      const a = selCands[i].entities, b = selCands[j].entities;
      let inter = 0; for (const e of a) if (b.has(e)) inter++;
      const uni = a.size + b.size - inter;
      sum += uni ? inter / uni : 0; cnt++;
    }
  }
  return cnt ? sum / cnt : 0;
}
function timeIt(fn) { const t = process.hrtime.bigint(); const r = fn(); return { r, ms: Number(process.hrtime.bigint() - t) / 1e6 }; }

const TEXTS = 20;
const BUDGET_RATIO = 0.35; // 同一 token 预算 = 全文 token 的 35%

function run() {
  const methods = {
    '次模 CELF': (cands, budget, seed) => select(cands, budget),
    '关键词高频': (cands, budget) => baselineKeyword(cands, budget),
    '首尾截断': (cands, budget) => baselineHeadTail(cands, budget),
    '随机': (cands, budget, seed) => baselineRandom(cands, budget, seed),
  };
  const acc = {};
  for (const m of Object.keys(methods)) acc[m] = { cov: 0, red: 0, ms: 0 };

  for (let t = 0; t < TEXTS; t++) {
    const { sents, gold } = genText(1000 + t * 7);
    const cands = sents.map((s, i) => ({
      id: i, text: s,
      tokens: Math.max(1, Math.ceil(s.length / CHARS_PER_TOKEN)),
      entities: entities(s),
      importance: Math.min(1, entities(s).size / 8),
    }));
    const budget = Math.max(3, Math.round(cands.reduce((a, c) => a + c.tokens, 0) * BUDGET_RATIO));
    for (const m of Object.keys(methods)) {
      const { r, ms } = timeIt(() => methods[m](cands, budget, 4242 + t));
      acc[m].cov += coverage(r, gold);
      acc[m].red += redundancy(r);
      acc[m].ms += ms;
    }
  }
  return acc;
}

const acc = run();
const pct = (x) => (x * 100).toFixed(1) + '%';
console.log('# 预算化次模压缩评估（20 篇长文本，token 预算 = 全文 35%）\n');
console.log('| 方法 | 事实/实体覆盖率 | 冗余率(Jaccard) | 平均耗时(ms) |');
console.log('|---:|---:|---:|---:|');
for (const m of ['次模 CELF', '关键词高频', '首尾截断', '随机']) {
  console.log(`| ${m} | ${pct(acc[m].cov / TEXTS)} | ${pct(acc[m].red / TEXTS)} | ${(acc[m].ms / TEXTS).toFixed(3)} |`);
}
console.log('\n> 覆盖率越高越好；冗余率越低越好；耗时为单篇平均（纯 CPU，不含 I/O）。');
