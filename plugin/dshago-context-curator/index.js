// @dshago/dshago-context-curator — Radix prefix-cache + context stability curator.
// Offline, zero-dependency ESM library. Used to estimate KV/prefix-cache savings
// and to keep a stable context prefix so caching layers hit more often.

// ---------- RadixTree ----------
// A compact prefix tree keyed by characters (code units). Stores the longest
// common prefix seen across inserted texts so a caching layer can reuse it.
class RadixTree {
  constructor() {
    this.root = { children: new Map(), parent: null, ch: '', end: false, lastUsed: 0 };
    this.nodeCount = 1; // root
    this.seq = 0;
  }

  insert(text) {
    if (text == null) return;
    const s = String(text);
    let node = this.root;
    this.seq++;
    node.lastUsed = this.seq;
    for (const ch of s) {
      let next = node.children.get(ch);
      if (!next) {
        next = { children: new Map(), parent: node, ch, end: false, lastUsed: this.seq };
        node.children.set(ch, next);
        this.nodeCount++;
      }
      node = next;
      node.lastUsed = this.seq;
    }
    node.end = true;
    return node;
  }

  // Longest prefix (in characters) of `text` that is a prefix of some inserted text.
  longestPrefix(text) {
    if (text == null) return 0;
    const s = String(text);
    let node = this.root;
    let depth = 0;
    for (const ch of s) {
      const next = node.children.get(ch);
      if (!next) break;
      node = next;
      depth++;
    }
    return depth;
  }

  // For each text, measure how much of it is covered by an existing prefix.
  // ratio = total covered chars / total chars.
  hitRate(texts) {
    const arr = Array.isArray(texts) ? texts : [];
    let hits = 0;
    let totalChars = 0;
    for (const t of arr) {
      const s = t == null ? '' : String(t);
      hits += this.longestPrefix(s);
      totalChars += s.length;
    }
    const ratio = totalChars === 0 ? 0 : hits / totalChars;
    return { hits, totalChars, ratio };
  }

  // Evict least-recently-used nodes until nodeCount <= maxNodes (root always kept).
  // Returns number of nodes evicted.
  evictLRU(maxNodes) {
    const target = Math.max(1, maxNodes | 0);
    let evicted = 0;
    while (this.nodeCount > target) {
      const leaf = this._findLRULeaf();
      if (!leaf) break;
      this._removeLeaf(leaf);
      evicted++;
    }
    return evicted;
  }

  _findLRULeaf() {
    // Find the leaf (no children) with the smallest lastUsed.
    let best = null;
    let bestSeq = Infinity;
    const stack = [this.root];
    while (stack.length) {
      const node = stack.pop();
      if (node.children.size === 0 && node.lastUsed < bestSeq) {
        best = node;
        bestSeq = node.lastUsed;
      }
      for (const child of node.children.values()) stack.push(child);
    }
    return best;
  }

  _removeLeaf(leaf) {
    // Unlink the leaf and any now-empty ancestors up to a branching/terminal node.
    let node = leaf;
    while (node && node !== this.root && node.children.size === 0) {
      const parent = node.parent;
      parent.children.delete(node.ch);
      this.nodeCount--;
      node = parent;
    }
  }
}

// ---------- stablePrefixCheck ----------
// Heuristic: the "stable prefix" is the system messages + the head of the first
// user message. Compares a compact hash of that prefix between two snapshots.
function _stableKey(messages, headChars = 128) {
  const msgs = Array.isArray(messages) ? messages : [];
  const system = msgs.filter((m) => m && m.role === 'system').map((m) => String(m.content ?? '')).join('\n');
  const firstUser = msgs.find((m) => m && m.role === 'user');
  const userHead = firstUser ? String(firstUser.content ?? '').slice(0, headChars) : '';
  return system + '\n\u0000' + userHead;
}

function _hash(s) {
  // FNV-1a 32-bit, deterministic across runs.
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

function stablePrefixCheck(prevMessages, curMessages, opts = {}) {
  const prev = _stableKey(prevMessages, opts.headChars);
  const cur = _stableKey(curMessages, opts.headChars);
  const stable = _hash(prev) === _hash(cur);
  let changedAt = -1;
  if (!stable) {
    let i = 0;
    const max = Math.min(prev.length, cur.length);
    while (i < max && prev.charCodeAt(i) === cur.charCodeAt(i)) i++;
    changedAt = i;
  }
  return { stable, prefixChars: stable ? cur.length : changedAt, changedAt };
}

// ---------- cacheAwareOrder ----------
// Reorders a message list so a stable prefix (system + fact/tool-bearing older
// messages) stays first and recent/user task messages go last. Inspired by the
// "Lost in the Middle" finding: models attend best to the head and tail, so keep
// the current task at the tail where attention is strongest. Non-mutating and
// idempotent (re-running on the output yields the same order).
function cacheAwareOrder(messages) {
  if (!Array.isArray(messages)) return [];
  const msgs = messages.slice(); // do not mutate input
  const system = msgs.filter((m) => m && m.role === 'system');
  const rest = msgs.filter((m) => !m || m.role !== 'system');
  // Stable prefix: system messages first, then older assistant/tool/fact context.
  // Recent user task(s) sink to the tail.
  const userIdx = [];
  const other = [];
  rest.forEach((m, i) => {
    if (m && m.role === 'user') userIdx.push(i);
    else other.push(m);
  });
  const userMsgs = userIdx.map((i) => rest[i]);
  // Keep non-user middle content in original relative order, then the user tail.
  return [...system, ...other, ...userMsgs];
}

// ---------- estimateSavings ----------
// Feeds texts through a RadixTree in order, summing covered prefix chars that a
// prefix cache could skip re-encoding. Rough token estimate = chars / 4.
function estimateSavings(texts) {
  const tree = new RadixTree();
  let savedChars = 0;
  let totalChars = 0;
  const arr = Array.isArray(texts) ? texts : [];
  for (const t of arr) {
    const s = t == null ? '' : String(t);
    savedChars += tree.longestPrefix(s);
    totalChars += s.length;
    tree.insert(s);
  }
  return {
    savedChars,
    totalChars,
    estimatedTokens: Math.round(savedChars / 4),
    ratio: totalChars === 0 ? 0 : savedChars / totalChars,
  };
}

export {
  RadixTree,
  stablePrefixCheck,
  cacheAwareOrder,
  estimateSavings,
};

// ---------------------------------------------------------------------------
// DSH Host 工具注册：把离线前缀缓存 / 上下文稳定性 curator 暴露为真正的 DSH 工具。
// 命名导出（RadixTree / stablePrefixCheck / cacheAwareOrder / estimateSavings）不变。
// ---------------------------------------------------------------------------

const cacheSavingsTool = {
  name: 'cache_savings',
  description:
    '估算一串文本按顺序过 Radix 前缀缓存可省下的字符数与 token 数（token ≈ chars/4）。',
  parameters: {
    type: 'object',
    properties: {
      texts: { type: 'array', items: { type: 'string' }, description: '文本列表' },
    },
    required: ['texts'],
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        savedChars: { type: 'number' },
        totalChars: { type: 'number' },
        estimatedTokens: { type: 'number' },
        ratio: { type: 'number' },
      },
      required: ['savedChars', 'totalChars', 'estimatedTokens', 'ratio'],
    },
    render: (args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
  },
  execute: async (args) => {
    const texts = Array.isArray(args?.texts) ? args.texts : [];
    return estimateSavings(texts);
  },
};

const stablePrefixCheckTool = {
  name: 'stable_prefix_check',
  description:
    '比较前后两个消息列表的稳定前缀（system + 首条 user 头部）哈希，判断缓存友好前缀是否发生变化。',
  parameters: {
    type: 'object',
    properties: {
      prevMessages: { type: 'array', description: '上一轮消息列表' },
      curMessages: { type: 'array', description: '当前消息列表' },
      headChars: { type: 'number', description: '首条 user 消息取前多少字符参与稳定前缀，默认 128' },
    },
    required: ['prevMessages', 'curMessages'],
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        stable: { type: 'boolean' },
        prefixChars: { type: 'number' },
        changedAt: { type: 'number' },
      },
      required: ['stable', 'prefixChars', 'changedAt'],
    },
    render: (args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
  },
  execute: async (args) => {
    const prev = Array.isArray(args?.prevMessages) ? args.prevMessages : [];
    const cur = Array.isArray(args?.curMessages) ? args.curMessages : [];
    const headChars = args?.headChars != null ? Number(args.headChars) : 128;
    return stablePrefixCheck(prev, cur, { headChars });
  },
};

export const inject = ['tools'];

export function apply(ctx) {
  if (typeof ctx?.tools?.register !== 'function') return;
  ctx.tools.register(cacheSavingsTool);
  ctx.tools.register(stablePrefixCheckTool);
}
