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


// ---------------------------------------------------------------------------
// DSH Host 工具注册：把离线库能力暴露为真正的 DSH 工具。apply(ctx) 通过优雅探测
// ctx.tools.register 挂载；探测不到时保持空 apply 行为（契约测试 apply() 无参不抛）。
// 命名导出（tokenize / toolIndex / selectTools / planDag）保持不变，供 AGO 管线直接 import。
// ---------------------------------------------------------------------------

const ragSelectTool = {
  name: 'tool_rag_select',
  description:
    '在给定工具列表中，用 BM25（英文小写词 + 中文 bigram）为任务文本检索最相关的 top-k 工具。',
  parameters: {
    type: 'object',
    properties: {
      task: { type: 'string', description: '要匹配的任务/查询文本' },
      tools: {
        type: 'array',
        description: '候选工具列表，每项含 name、description、可选 schema',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '工具名' },
            description: { type: 'string', description: '工具描述' },
            schema: { type: 'object', description: '可选：工具的 JSON Schema 描述' },
          },
          required: ['name'],
        },
      },
      k: { type: 'number', description: '返回条数，默认 3' },
    },
    required: ['task', 'tools'],
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        matches: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: '匹配到的工具名' },
              score: { type: 'number', description: 'BM25 相关度得分' },
            },
            required: ['name', 'score'],
          },
        },
      },
      required: ['matches'],
    },
    render: (args, value) => {
      const matches = Array.isArray(value?.matches) ? value.matches : [];
      const text = matches.length
        ? matches.map((m) => `${m?.name}\t${Number(m?.score ?? 0).toFixed(3)}`).join('\n')
        : '(no matches)';
      return [{ type: 'text', text }];
    },
  },
  execute: async (args) => {
    const task = String(args?.task ?? '');
    const tools = Array.isArray(args?.tools) ? args.tools : [];
    const k = args?.k != null ? Math.max(1, args.k | 0) : 3;
    const index = toolIndex(tools);
    return { matches: selectTools(task, index, k) };
  },
};

const ragPlanDagTool = {
  name: 'tool_rag_plan_dag',
  description:
    '把一组工具调用规划成按依赖（显式 dependsOn + 资源读写冲突）分层的 DAG，返回可并行的分层执行顺序。',
  parameters: {
    type: 'object',
    properties: {
      toolCalls: {
        type: 'array',
        description: '工具调用列表，每项含 id、name、可选 args、可选 dependsOn',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '调用 id' },
            name: { type: 'string', description: '工具名' },
          },
          required: ['id', 'name'],
        },
      },
    },
    required: ['toolCalls'],
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        layers: { type: 'array', description: '每层可并行执行的 id 列表', items: { type: 'array', items: { type: 'string' } } },
        order: { type: 'array', description: '拓扑排序后的 id 顺序', items: { type: 'string' } },
        hasCycle: { type: 'boolean', description: '是否存在依赖环' },
      },
      required: ['layers', 'order', 'hasCycle'],
    },
    render: (args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
  },
  execute: async (args) => {
    const raw = Array.isArray(args?.toolCalls) ? args.toolCalls : [];
    const toolCalls = raw.map((c) => {
      const id = String(c?.id ?? '');
      const d = c?.dependsOn;
      return { ...c, id, dependsOn: d == null ? undefined : Array.isArray(d) ? d.map(String) : String(d) };
    });
    return planDag(toolCalls);
  },
};

export const inject = ['tools'];

export function apply(ctx) {
  if (typeof ctx?.tools?.register !== 'function') return;
  ctx.tools.register(ragSelectTool);
  ctx.tools.register(ragPlanDagTool);
}
