// @dshago/dshago-tool-rag — offline Tool RAG + tool-call DAG planner (zero dependencies, ESM)

const WORD_RE = /[a-z0-9_]+/g;
const CJK_RE = /[\u4e00-\u9fff]+/g;

export function tokenize(text) {
  const s = String(text || '');
  const tokens = [];
  const words = s.toLowerCase().match(WORD_RE);
  if (words) tokens.push(...words);
  const cjk = s.match(CJK_RE);
  if (cjk) {
    for (const seg of cjk) {
      if (seg.length === 1) tokens.push(seg);
      else for (let i = 0; i < seg.length - 1; i++) tokens.push(seg.slice(i, i + 2));
    }
  }
  return tokens;
}

// BM25 inverted index over {name, description, schema?}. Chinese bigram + English lowercase words.
export function toolIndex(tools) {
  const list = Array.isArray(tools) ? tools : [];
  const docs = list.map((t) => ({
    name: t && t.name != null ? String(t.name) : '',
    tokens: tokenize([t && t.name, t && t.description, t && t.schema ? JSON.stringify(t.schema) : ''].join(' ')),
  }));
  const df = new Map();
  for (const d of docs) {
    for (const tok of new Set(d.tokens)) df.set(tok, (df.get(tok) || 0) + 1);
  }
  const N = docs.length;
  const avgdl = N ? docs.reduce((s, d) => s + d.tokens.length, 0) / N : 0;
  return { docs, df, N, avgdl, k1: 1.5, b: 0.75 };
}

// Returns top-k [{name, score}] for a task string against a built index.
export function selectTools(task, index, k = 3) {
  if (!index || !index.N) return [];
  const q = tokenize(task);
  const kk = Math.max(1, k | 0);
  const scored = index.docs.map((d) => {
    const len = d.tokens.length || 1;
    let score = 0;
    for (const t of new Set(q)) {
      const df = index.df.get(t) || 0;
      if (!df) continue;
      let tf = 0;
      for (const x of d.tokens) if (x === t) tf++;
      const idf = Math.log(1 + (index.N - df + 0.5) / (df + 0.5));
      score += idf * ((tf * (index.k1 + 1)) / (tf + index.k1 * (1 - index.b + (index.b * len) / index.avgdl)));
    }
    return { name: d.name, score };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored.filter((x) => x.score > 0).slice(0, kk);
}

const RES_KEY_RE = /^(path|paths|url|urls|file|files|dir|directory|name|target|output|input|src|dest|destination|repo|repository|branch|host|endpoint)$/i;
const RES_VAL_RE = /^(\/|[a-z]:\\|https?:\/\/|file:\/\/|\.{1,2}\/)/i;
const WRITE_RE = /(write|create|save|put|push|mkdir|set|update|delete|remove|\brm\b|\bmv\b|move|copy|\bcp\b|install|build|deploy|edit|append|truncate|touch|render|emit|output|generate|commit)/i;

function extractResources(args) {
  const out = [];
  (function walk(v, key) {
    if (v == null) return;
    if (typeof v === 'string') {
      if (RES_KEY_RE.test(key) || RES_VAL_RE.test(v)) out.push(v);
    } else if (Array.isArray(v)) {
      v.forEach((x) => walk(x, key));
    } else if (typeof v === 'object') {
      for (const k of Object.keys(v)) walk(v[k], k);
    }
  })(args, '');
  return out;
}

function isWriter(name) {
  return WRITE_RE.test(String(name || ''));
}

// DAG planner: deps = explicit dependsOn ∪ resource write->read conflicts.
// Returns {layers:[[id...]], order:[...], hasCycle:boolean}; same layer runs in parallel.
export function planDag(toolCalls) {
  const calls = Array.isArray(toolCalls) ? toolCalls : [];
  const n = calls.length;
  const deps = calls.map(() => new Set());
  const byId = new Map(calls.map((c, i) => [c.id, i]));

  calls.forEach((c, i) => {
    if (c.dependsOn == null) return;
    const d = Array.isArray(c.dependsOn) ? c.dependsOn : [c.dependsOn];
    for (const dep of d) {
      const j = byId.get(dep);
      if (j != null && j !== i) deps[i].add(j);
    }
  });

  const info = calls.map((c) => ({ res: extractResources(c.args), write: isWriter(c.name) }));
  for (let i = 0; i < n; i++) {
    if (!info[i].write) continue;
    for (let j = 0; j < n; j++) {
      if (i === j || info[j].write) continue;
      if (info[i].res.some((r) => info[j].res.includes(r))) deps[j].add(i);
    }
  }

  const adj = Array.from({ length: n }, () => []);
  const indeg = new Array(n).fill(0);
  deps.forEach((s, i) => {
    indeg[i] = s.size;
    for (const d of s) adj[d].push(i);
  });

  const layers = [];
  const order = [];
  let frontier = [];
  for (let i = 0; i < n; i++) if (indeg[i] === 0) frontier.push(i);
  while (frontier.length > 0) {
    const layer = frontier;
    layers.push(layer.map((u) => calls[u].id));
    frontier = [];
    for (const u of layer) {
      order.push(calls[u].id);
      for (const v of adj[u]) if (--indeg[v] === 0) frontier.push(v);
    }
  }
  if (order.length < n) return { layers, order, hasCycle: true };
  return { layers, order, hasCycle: false };
}

export default { toolIndex, selectTools, planDag };

// Host 面为空：本包是离线工具库（toolIndex / selectTools / planDag），通过命名导出
// 供 AGO 管线调用，自身不注册 Host service / Client 模块。空 apply 只是让 DSH 把它
// 当 bundle 正常加载而不报错；把库能力注册成真正的 DSH 工具留待后续步骤。
export function apply() {}
