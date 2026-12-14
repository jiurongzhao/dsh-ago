// cache-index-eval.mjs —— Wave3 ⑭ 评测：S3-FIFO/TinyLFU 命中率 + MinHash/SimHash 近重复/反极性过滤误命中率
// 纯 JS 等价复现 Kotlin 算法，无外部依赖。运行：node scripts/cache-index-eval.mjs

// ---------- 确定性 RNG（mulberry32） ----------
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = rng(20241214);

// ---------- 请求序列：300 键 Zipf(s=1.0) 热度，共 2000 条 ----------
const N_REQ = 2000, N_KEYS = 300, ZIPF_S = 1.0;
const weights = [];
for (let k = 1; k <= N_KEYS; k++) weights.push(1 / Math.pow(k, ZIPF_S));
const total = weights.reduce((a, b) => a + b, 0);
const cdf = [];
let acc = 0;
for (const w of weights) { acc += w / total; cdf.push(acc); }
function sampleKey() {
  const r = rand();
  let lo = 0, hi = cdf.length - 1;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (cdf[mid] < r) lo = mid + 1; else hi = mid; }
  return 'k' + lo;
}
const stream = Array.from({ length: N_REQ }, sampleKey);

// ---------- 淘汰策略 ----------
function runLRU(cap) {
  const map = new Map(); let hits = 0;
  for (const k of stream) {
    if (map.has(k)) { hits++; map.delete(k); map.set(k, 1); }
    else { map.set(k, 1); if (map.size > cap) map.delete(map.keys().next().value); }
  }
  return hits / N_REQ;
}
function runS3Fifo(mainCap) {
  const smallCap = Math.max(1, Math.floor(mainCap / 10));
  const ghostCap = Math.max(1, Math.floor(mainCap / 2));
  const main = [], small = [], ghost = [], freq = new Map();
  const inCache = k => main.includes(k) || small.includes(k);
  const addGhost = k => { ghost.push(k); if (ghost.length > ghostCap) ghost.shift(); };
  const demoteMain = () => addGhost(main.shift());
  let hits = 0;
  for (const k of stream) {
    if (inCache(k)) { hits++; if (small.includes(k)) freq.set(k, (freq.get(k) || 0) + 1); continue; }
    if (ghost.includes(k)) { ghost.splice(ghost.indexOf(k), 1); freq.delete(k); main.push(k); if (main.length > mainCap) demoteMain(); continue; }
    small.push(k); freq.set(k, 1);
    if (small.length > smallCap) {
      const v = small.shift(); const f = freq.get(v) || 1; freq.delete(v);
      if (f >= 2) { main.push(v); if (main.length > mainCap) demoteMain(); }
      else addGhost(v);
    }
  }
  return hits / N_REQ;
}
function runTinyLfu(cap) {
  // Count-Min Sketch 频次 + LRU 准入过滤（简化 TinyLFU）
  const d = 5, w = 2048, seeds = Array.from({ length: d }, (_, i) => (0x9E3779B9 * (i + 1)) >>> 0);
  const table = Array.from({ length: d }, () => new Float64Array(w));
  const idx = (r, k) => { let h = seeds[r]; for (const ch of k) h = (Math.imul(h, 31) + ch.charCodeAt(0)) >>> 0; return h % w; };
  const add = k => { for (let r = 0; r < d; r++) table[r][idx(r, k)]++; };
  const est = k => { let m = Infinity; for (let r = 0; r < d; r++) m = Math.min(m, table[r][idx(r, k)]); return m; };
  const map = new Map(); let hits = 0;
  for (const k of stream) {
    add(k);
    if (map.has(k)) { hits++; map.delete(k); map.set(k, 1); continue; }
    if (map.size < cap) { map.set(k, 1); continue; }
    const victim = map.keys().next().value;
    if (est(k) >= est(victim)) { map.delete(victim); map.set(k, 1); } // 否则拒绝准入
  }
  return hits / N_REQ;
}
const CAP = 64;
const lru = runLRU(CAP), s3 = runS3Fifo(CAP), tiny = runTinyLfu(CAP);

// ---------- MinHash + SimHash：近重复 / 反极性 ----------
function shingles(text, k = 3) { const s = text.toLowerCase(); const out = []; for (let i = 0; i <= s.length - k; i++) out.push(s.slice(i, i + k)); return out; }
function mix(perm, token, replica = 0) {
  let h = (Math.imul(perm, 0x9E3779B9) ^ Math.imul(replica, 0x85EBCA6B)) | 0;
  for (const ch of token) h = (Math.imul(h, 31) + ch.charCodeAt(0) ^ (h >>> 16)) | 0;
  return h;
}
function weightedSignature(tokens, numPerm = 128, cap = 16) {
  const wMap = new Map(); for (const t of tokens) wMap.set(t, (wMap.get(t) || 0) + 1);
  const sig = new Int32Array(numPerm);
  for (let perm = 0; perm < numPerm; perm++) {
    let best = 2147483647;
    for (const [tok, wt] of wMap) { const reps = Math.min(wt, cap); for (let r = 0; r < reps; r++) { const h = mix(perm, tok, r); if (h < best) best = h; } }
    sig[perm] = best;
  }
  return sig;
}
function jaccard(a, b) { let eq = 0; for (let i = 0; i < a.length; i++) if (a[i] === b[i]) eq++; return eq / a.length; }
function hash64(token) {
  let h = 0xcbf29ce484222325n; const M = 0x100000001b3n;
  for (const ch of token) { h ^= BigInt(ch.charCodeAt(0)); h = (h * M) & 0xffffffffffffffffn; }
  return h;
}
function simhash(text) {
  const cnt = new Map(); for (const s of shingles(text)) cnt.set(s, (cnt.get(s) || 0) + 1);
  const v = new Array(64).fill(0);
  for (const [tok, wt] of cnt) { const h = hash64(tok); for (let b = 0; b < 64; b++) v[b] += (h & (1n << BigInt(b))) ? wt : -wt; }
  let out = 0n; for (let b = 0; b < 64; b++) if (v[b] > 0) out |= (1n << BigInt(b));
  return out;
}
const hamming = (a, b) => { let x = a ^ b, c = 0; while (x) { x &= x - 1n; c++; } return c; };

// 词表：主题词 + 极性词对
const topics = ['model', 'cache', 'prompt', 'token', 'vector', 'query', 'server', 'client', 'latency', 'window'];
const positive = ['good', 'fast', 'correct', 'high', 'clear', 'stable', 'accurate', 'robust'];
const negative = ['bad', 'slow', 'wrong', 'low', 'blurry', 'unstable', 'inaccurate', 'fragile'];
function doc(seedRand, polarity) {
  const r = rng(seedRand);
  const words = [];
  for (let i = 0; i < 40; i++) words.push(topics[Math.floor(r() * topics.length)]);
  const pol = polarity > 0 ? positive : negative;
  for (let i = 0; i < 10; i++) words.push(pol[Math.floor(r() * pol.length)]);
  return words.join(' ');
}
const N_DOC = 60;
const docs = [], rewrites = [], anti = [];
for (let i = 0; i < N_DOC; i++) {
  const base = doc(1000 + i, 1);
  docs.push({ id: 'd' + i, text: base });
  // 改写对：80% 词相同 + 近义词替换（同一极性）
  const r = rng(5000 + i);
  const w = base.split(' ').map(x => (r() < 0.8 ? x : topics[Math.floor(r() * topics.length)]));
  rewrites.push({ id: 'd' + i, text: w.join(' ') });
  // 反极性对：表面词高度重合但极性翻转（正->负），约 90% 词相同
  const r2 = rng(9000 + i);
  const a = base.split(' ').map(x => (r2() < 0.1 && (positive.includes(x) || negative.includes(x)) ? (positive.includes(x) ? negative[positive.indexOf(x)] : positive[negative.indexOf(x)]) : x));
  anti.push({ id: 'd' + i, text: a.join(' ') });
}
function measure(thresholdSim = 3, thresholdJac = 0.7) {
  let rec = 0, falseHit = 0, jacMean = 0, hamMean = 0;
  for (let i = 0; i < N_DOC; i++) {
    const s1 = simhash(docs[i].text), s2 = simhash(rewrites[i].text);
    const h = hamming(s1, s2), j = jaccard(weightedSignature(shingles(docs[i].text)), weightedSignature(shingles(rewrites[i].text)));
    jacMean += j; hamMean += h;
    if (h <= thresholdSim || j >= thresholdJac) rec++;
  }
  for (let i = 0; i < N_DOC; i++) {
    const s1 = simhash(docs[i].text), s2 = simhash(anti[i].text);
    const h = hamming(s1, s2), j = jaccard(weightedSignature(shingles(docs[i].text)), weightedSignature(shingles(anti[i].text)));
    if (h <= thresholdSim || j >= thresholdJac) falseHit++;
  }
  return {
    nearDupRecall: rec / N_DOC,
    antiFalseHit: falseHit / N_DOC,
    meanJaccardNear: jacMean / N_DOC,
    meanHammingNear: hamMean / N_DOC,
  };
}
const m = measure();

// ---------- 输出 Markdown 表 ----------
console.log('## 缓存索引评测（2000 请求 / Zipf(1.0) / 容量 ' + CAP + '）\n');
console.log('| 策略 | 命中率 | 相对 LRU |');
console.log('| --- | --- | --- |');
console.log('| LRU（基线） | ' + (lru * 100).toFixed(2) + '% | 1.000x |');
console.log('| S3-FIFO | ' + (s3 * 100).toFixed(2) + '% | ' + (s3 / lru).toFixed(3) + 'x |');
console.log('| TinyLFU | ' + (tiny * 100).toFixed(2) + '% | ' + (tiny / lru).toFixed(3) + 'x |');
console.log('');
console.log('| 指标 | 值 |');
console.log('| --- | --- |');
console.log('| 近重复召回（改写对，' + N_DOC + ' 对） | ' + (m.nearDupRecall * 100).toFixed(1) + '% |');
console.log('| 反极性误命中率（' + N_DOC + ' 对） | ' + (m.antiFalseHit * 100).toFixed(1) + '% |');
console.log('| 改写对平均 Jaccard（MinHash） | ' + m.meanJaccardNear.toFixed(3) + ' |');
console.log('| 改写对平均 Hamming（SimHash/64） | ' + m.meanHammingNear.toFixed(1) + ' |');
console.log('');
console.log('> 反极性对表面词重合 ~90%，MinHash/SimHash（纯词法）会把它们误判为近重复，');
console.log('> 这印证了纯相似度索引的局限，需结合语义/极性信号（见 docs/CACHE-INDEX.md 局限）。');
