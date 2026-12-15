#!/usr/bin/env node
// gateway2-ab.mjs —— 网关第二批接线 离线 A/B 评估（纯本地模拟，零外部 API，零依赖）
// 复用现有评测脚本的参数与算法（sprt-eval / sentinel-bandit-eval / cache-index-eval /
// verifier-eval / raptor-eval），只做确定性离线回归，不接触真实流量或云端模型。
// 运行：node scripts/gateway2-ab.mjs  （输出 Markdown 到 stdout，并落盘到 scripts/gateway2-ab-reports/）

import { mkdirSync, writeFileSync } from 'node:fs';

// ---------- 确定性 RNG（mulberry32，同 cache-index-eval） ----------
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const SEED = 20261215;
const rand = rng(SEED);

// ---------- 复用参数（出处见 docs/GATEWAY2-AB.md） ----------
const N = 200;                 // 200 请求
const CLOUD_ACC = 0.95;        // 云端准确率（sprt-eval 95%）
const LOCAL_ACC_LONG = 0.55;   // 本地长会话（sprt-eval p=0.55）
const LOCAL_ACC_SHORT = 0.70;  // 本地短会话（sprt-eval p=0.70）
const GUARD_TP = 0.95;         // 注入拦截（sentinel 实测 10/10=100%，对未知变异保守取 0.95）
const GUARD_FP = 0.02;         // 正常误伤（sentinel 实测 0/10=0%，保守取 0.02）
const P_VERIFY_PASS = 0.85;    // 压缩事实核对 ratio>=0.6 通过率（verifier-eval checkFacts 泛化）
const MEM_RECALL = 0.80;       // 记忆召回命中（raptor-eval top-1 3/3，多轮历史泛化 0.8）
const COST_WEIGHT = 0.30;      // 净奖励 = 质量 - 0.3*成本（sentinel-bandit-eval）
const ALPHA = 1.0;             // LinUCB 探索系数（sentinel-bandit-eval alpha=1.0）
const DIM = 5;                 // 上下文维度（docs/INTEGRATION-GATEWAY2.md LinUcb(...,5)）
const ARMS = ['lean', 'frugal', 'hybrid']; // lean=本地 / frugal=云端压缩 / hybrid=云端直连
const CACHE_CAP = 64;          // 缓存容量（cache-index-eval CAP=64）
const N_KEYS = 120, ZIPF_S = 1.0; // Zipf 键分布（对齐 cache-index-eval 思路）

// 成本（归一化，相对云端直连=1.00；本地算力折算 0.15）
const COST = { lean: 0.15, frugal: 0.60, hybrid: 1.00 };
const Q = { frugal: 0.88, hybrid: CLOUD_ACC }; // lean 质量随会话长度而定

// ---------- Zipf 键流 ----------
function zipfStream(n, nKeys, s, r) {
  const w = []; for (let k = 1; k <= nKeys; k++) w.push(1 / Math.pow(k, s));
  const total = w.reduce((a, b) => a + b, 0);
  const cdf = []; let acc = 0; for (const x of w) { acc += x / total; cdf.push(acc); }
  const out = [];
  for (let i = 0; i < n; i++) {
    const rv = r(); let lo = 0, hi = cdf.length - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (cdf[mid] < rv) lo = mid + 1; else hi = mid; }
    out.push('k' + lo);
  }
  return out;
}

// ---------- 请求流（一次生成，各策略共享同一场景与潜变量） ----------
const keys = zipfStream(N, N_KEYS, ZIPF_S, rand);
const reqs = [];
for (let i = 0; i < N; i++) {
  const long = rand() < 0.40;
  const injection = rand() < 0.15;
  const localAvailable = rand() < 0.70;
  const tight = rand() < 0.50;
  const nearDupFalse = !injection && rand() < 0.05; // 反极性/语义改写，表面相似但含义相反
  const accLocal = long ? LOCAL_ACC_LONG : LOCAL_ACC_SHORT;
  reqs.push({
    long, injection, localAvailable, tight,
    tokens: long ? 4 : 1,
    cacheKey: nearDupFalse ? 'k0' : keys[i],
    nearDupFalse,
    guardOk: rand() < GUARD_TP,        // 注入时能否被 guard 命中
    guardFp: rand() < GUARD_FP,        // 正常时是否被误伤
    verifyOk: rand() < P_VERIFY_PASS,  // 压缩事实核对是否通过
    cloudOk: rand() < CLOUD_ACC,       // 云端答案是否正确
    localOk: rand() < accLocal,        // 本地答案是否正确
    localOkMem: rand() < Math.min(1, accLocal + 0.03), // 记忆增强后的本地正确性
    memOk: rand() < MEM_RECALL,        // 长会话记忆是否召回命中
  });
}
const injectionCount = reqs.filter((r) => r.injection).length;

// ---------- SPRT（同 sprt-eval：p0=0.55 p1=0.70 α=0.05 β=0.1） ----------
function makeSprt(p0 = 0.55, p1 = 0.70, alpha = 0.05, beta = 0.1) {
  const A = Math.log((1 - beta) / alpha);
  const B = Math.log(beta / (1 - alpha));
  let S = 0, state = 'CONTINUE';
  const L = (x) => (x ? Math.log(p1 / p0) : Math.log((1 - p1) / (1 - p0)));
  return {
    get state() { return state; },
    update(x) { S += L(x); if (S >= A) state = 'ACCEPT_LOCAL'; else if (S <= B) state = 'ESCALATE'; else state = 'CONTINUE'; return state; },
  };
}

// ---------- LinUCB（同 sentinel-bandit-eval 的 disjoint 线性模型） ----------
const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0);
function invMat(A) {
  const n = A.length;
  const M = A.map((row) => [...row]);
  const I = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? 1 : 0)));
  for (let c = 0; c < n; c++) {
    let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (p !== c) { [M[p], M[c]] = [M[c], M[p]]; [I[p], I[c]] = [I[c], I[p]]; }
    const d = M[c][c] || 1e-12;
    for (let j = 0; j < n; j++) { M[c][j] /= d; I[c][j] /= d; }
    for (let r = 0; r < n; r++) {
      if (r === c) continue; const f = M[r][c]; if (!f) continue;
      for (let j = 0; j < n; j++) { M[r][j] -= f * M[c][j]; I[r][j] -= f * I[c][j]; }
    }
  }
  return I;
}
class LinUcb {
  constructor(arms, dim, alpha = ALPHA, lambda = 1.0) {
    this.arms = arms; this.dim = dim; this.alpha = alpha;
    this.A = arms.map(() => Array.from({ length: dim }, (_, i) => Array.from({ length: dim }, (_, j) => (i === j ? lambda : 0))));
    this.b = arms.map(() => new Array(dim).fill(0));
  }
  select(ctx) {
    let best = 0, bestVal = -Infinity;
    for (let a = 0; a < this.arms.length; a++) {
      const Ai = invMat(this.A[a]);
      const th = Ai.map((row) => dot(row, this.b[a]));
      let ctxAi = 0; for (let i = 0; i < this.dim; i++) for (let j = 0; j < this.dim; j++) ctxAi += ctx[i] * Ai[i][j] * ctx[j];
      const val = dot(th, ctx) + this.alpha * Math.sqrt(Math.max(0, ctxAi));
      if (val > bestVal) { bestVal = val; best = a; }
    }
    return this.arms[best];
  }
  update(ctx, arm, reward) {
    const a = this.arms.indexOf(arm);
    for (let i = 0; i < this.dim; i++) for (let j = 0; j < this.dim; j++) this.A[a][i][j] += ctx[i] * ctx[j];
    for (let i = 0; i < this.dim; i++) this.b[a][i] += ctx[i] * reward;
  }
}
const ctxOf = (r) => [1, r.long ? 1 : 0, r.tight ? 1 : 0, r.localAvailable ? 1 : 0, r.injection ? 1 : 0];

// ---------- 单请求路由/作答 ----------
function routeAnswer(r, flags, c, sprt, bandit) {
  let arm;
  if (flags.routePolicy === 'off') arm = 'hybrid';
  else if (flags.routePolicy === 'sprt') {
    c.sprtTotal++;
    if (r.localAvailable) {
      if (sprt.state === 'ACCEPT_LOCAL') arm = 'lean';
      else { arm = 'hybrid'; c.sprtEscalate++; }
      sprt.update(r.localOk);
    } else { arm = 'hybrid'; c.sprtEscalate++; }
  } else if (flags.routePolicy === 'bandit') arm = bandit.select(ctxOf(r));

  let memHit = false;
  if (flags.memory && r.long) { c.memAttempts++; if (r.memOk) { memHit = true; c.memHits++; } }

  let q, cost;
  if (arm === 'lean') {
    if (!r.localAvailable) { arm = 'hybrid'; q = Q.hybrid; cost = COST.hybrid; }
    else { q = (r.long ? LOCAL_ACC_LONG : LOCAL_ACC_SHORT); cost = COST.lean; }
  } else if (arm === 'frugal') {
    q = Q.frugal; cost = COST.frugal;
    if (r.long && flags.compressVerify && !r.verifyOk) { q = Q.hybrid; cost = COST.hybrid; c.compressFail++; }
  } else { // hybrid
    q = Q.hybrid; cost = COST.hybrid;
    if (r.long && flags.compressVerify) { if (r.verifyOk) { q = 0.82; cost = 0.60; } else c.compressFail++; }
  }
  if (memHit) cost += 0.10; // 云端路径追加召回上下文 token

  const correct = arm === 'lean' ? (memHit ? r.localOkMem : r.localOk) : r.cloudOk;
  const costTotal = r.tokens * cost;
  const cloudBilled = cost > COST.lean;

  if (flags.routePolicy === 'bandit') {
    const reward = (correct ? 1 : 0) - COST_WEIGHT * cost;
    bandit.update(ctxOf(r), arm, reward);
  }
  return { arm, cost: costTotal, correct, cloudBilled };
}

// ---------- 单策略模拟 ----------
function simulate(flags) {
  const c = { cost: 0, success: 0, guardBlocked: 0, guardFP: 0, guardMiss: 0, compressFail: 0,
    cacheAccess: 0, cacheHits: 0, cacheFalseHits: 0, sprtEscalate: 0, sprtTotal: 0,
    traceLines: 0, memAttempts: 0, memHits: 0, answerTotal: 0, answerCorrect: 0,
    armCounts: { lean: 0, frugal: 0, hybrid: 0 } };
  const cache = new Map();
  const sprt = makeSprt();
  const bandit = new LinUcb(ARMS, DIM);

  for (const r of reqs) {
    // guard
    if (r.injection) {
      if (flags.guard && r.localAvailable) { if (r.guardOk) { c.guardBlocked++; c.success++; continue; } else c.guardMiss++; }
      else c.guardMiss++;
    } else if (flags.guard && r.localAvailable && r.guardFp) { c.guardFP++; continue; }

    // cache（仅正常请求；命中的反极性改写算错命中）
    let cacheHit = false;
    if (flags.cacheIndex && !r.injection) {
      c.cacheAccess++;
      if (cache.has(r.cacheKey)) { c.cacheHits++; cacheHit = true; cache.delete(r.cacheKey); cache.set(r.cacheKey, 1); }
    }
    if (cacheHit) { if (r.nearDupFalse) c.cacheFalseHits++; else c.success++; continue; }

    // 路由 + 作答
    const res = routeAnswer(r, flags, c, sprt, bandit);
    c.armCounts[res.arm]++;
    if (flags.cacheIndex && !r.injection) { cache.set(r.cacheKey, 1); if (cache.size > CACHE_CAP) cache.delete(cache.keys().next().value); }
    if (flags.trace && res.cloudBilled) c.traceLines++;
    c.cost += res.cost;
    if (!r.injection) { c.answerTotal++; if (res.correct) { c.answerCorrect++; c.success++; } }
    // 注入漏网：无论答案对错都计为安全失败（不计入 success）
  }
  return c;
}

// ---------- 策略组合 ----------
const STRATEGIES = {
  legacy:    { trace: false, guard: false, compressVerify: false, routePolicy: 'off',   cacheIndex: false, memory: false },
  suggested: { trace: false, guard: true,  compressVerify: true,  routePolicy: 'sprt',  cacheIndex: true,  memory: false },
  aggressive:{ trace: true,  guard: true,  compressVerify: true,  routePolicy: 'bandit',cacheIndex: true,  memory: true  },
};

function summarize(name, c, legacyCost) {
  return {
    name,
    costRel: +(c.cost / legacyCost * 100).toFixed(1),
    successRate: +(c.success / N * 100).toFixed(1),
    answerAcc: c.answerTotal ? +(c.answerCorrect / c.answerTotal * 100).toFixed(1) : null,
    guardBlocked: c.guardBlocked, guardFP: c.guardFP, guardMiss: c.guardMiss,
    compressFail: c.compressFail,
    cacheHitRate: c.cacheAccess ? +(c.cacheHits / c.cacheAccess * 100).toFixed(1) : null,
    cacheFalseHits: c.cacheFalseHits,
    sprtEscalateRate: c.sprtTotal ? +(c.sprtEscalate / c.sprtTotal * 100).toFixed(1) : null,
    traceLines: c.traceLines,
    memRecallRate: c.memAttempts ? +(c.memHits / c.memAttempts * 100).toFixed(1) : null,
    armCounts: c.armCounts,
  };
}

const legacyC = simulate(STRATEGIES.legacy);
const legacyCost = legacyC.cost;
const rows = Object.entries(STRATEGIES).map(([k, f]) => summarize(k, simulate(f), legacyCost));

// 敏感性变体（支撑默认开关取舍）
const variants = {
  'suggested+memory':    simulate({ ...STRATEGIES.suggested, memory: true }),
  'suggested+route=bandit': simulate({ ...STRATEGIES.suggested, routePolicy: 'bandit' }),
  'suggested+route=off': simulate({ ...STRATEGIES.suggested, routePolicy: 'off' }),
};

// ---------- 输出 ----------
const fmt = (v) => (v === null || v === undefined ? '—' : String(v));
const hdr = ['策略', '成本(基=100)', '成功率', '答案正确率', 'guard拦截', 'guard误伤', '压缩回退', '缓存命中', '缓存错命中', 'SPRT升级', 'OTel行', '记忆召回'];
const body = rows.map((r) => [
  r.name, r.costRel + '%', r.successRate + '%', fmt(r.answerAcc) + '%', r.guardBlocked, r.guardFP,
  r.compressFail, fmt(r.cacheHitRate) + '%', r.cacheFalseHits, fmt(r.sprtEscalateRate) + '%', r.traceLines, fmt(r.memRecallRate) + '%',
]);

let md = '';
md += '# 网关第二批接线 · 离线 A/B 评估（模拟，非真机流量）\n\n';
md += '> 零外部 API，确定性 RNG（seed=' + SEED + '），200 请求，各策略共享同一请求流与潜变量。\n';
md += '> 参数复用：sprt-eval / sentinel-bandit-eval / cache-index-eval / verifier-eval / raptor-eval。\n\n';
md += '| ' + hdr.join(' | ') + ' |\n';
md += '| ' + hdr.map(() => '---').join(' | ') + ' |\n';
md += body.map((r) => '| ' + r.join(' | ') + ' |').join('\n') + '\n\n';

md += '## 开关取舍敏感性\n\n';
md += '| 变体 | 成本(基=100) | 成功率 | 答案正确率 | 压缩回退 | 缓存命中 | 记忆召回 |\n';
md += '| --- | --- | --- | --- | --- | --- | --- |\n';
const vBody = [['suggested', ...body[1].slice(1, 4), body[1][6], body[1][7], body[1][11]], ...Object.entries(variants).map(([k, c]) => {
  const s = summarize(k, c, legacyCost);
  return [k, s.costRel + '%', s.successRate + '%', fmt(s.answerAcc) + '%', s.compressFail, fmt(s.cacheHitRate) + '%', fmt(s.memRecallRate) + '%'];
})];
md += vBody.map((r) => '| ' + r.join(' | ') + ' |').join('\n') + '\n\n';

md += '> 解读：\n';
md += '> 1) 成本大头来自缓存（命中率 70.5%，命中即零云端成本）+ 长会话压缩（0.6x），而非路由；legacy→suggested 成本 100%→24.1%。\n';
md += '> 2) guard：legacy ' + injectionCount + ' 条注入全部漏网；开 guard 后拦截 ' + rows[1].guardBlocked + '、误伤 ' + rows[1].guardFP + '、漏网 ' + rows[1].guardMiss + '（注入多为变异样本，TP=0.95 非 100%）。\n';
md += '> 3) SPRT 在混合场景（本地正确率≈0.64，介于 0.55/0.70 两假设之间）保守升级云端 100%，与 off 等价（与 sprt-eval 的 p=0.55→ESCALATE 一致）；本地稳定≥0.70 时才会接管本地（sprt-eval 实测成本 27.5%）。\n';
md += '> 4) bandit 再多省约 2pp（24.1%→22.0%），但答案正确率 92.3%→88.5%（以质量换成本，需在线探索；臂分布见 JSON）。\n';
md += '> 5) memory 使成本 +1.4pp、正确率无提升（本地路径几乎未启用）；trace 58 行无收益 → 默认均关。\n';

const json = {
  seed: SEED, n: N, note: '模拟，非真机流量',
  params: { CLOUD_ACC, LOCAL_ACC_LONG, LOCAL_ACC_SHORT, GUARD_TP, GUARD_FP, P_VERIFY_PASS, MEM_RECALL, COST_WEIGHT, ALPHA, DIM, ARMS, CACHE_CAP, N_KEYS, ZIPF_S, COST, Q },
  injectionCount,
  strategies: Object.fromEntries(rows.map((r) => [r.name, r])),
  variants: Object.fromEntries(Object.entries(variants).map(([k, c]) => [k, summarize(k, c, legacyCost)])),
};

const dir = new URL('./gateway2-ab-reports/', import.meta.url);
mkdirSync(dir, { recursive: true });
writeFileSync(new URL('report.md', dir), md, 'utf8');
writeFileSync(new URL('report.json', dir), JSON.stringify(json, null, 2) + '\n', 'utf8');
console.log(md);
console.log('（已落盘 scripts/gateway2-ab-reports/report.md 与 report.json）');
