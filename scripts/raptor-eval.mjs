#!/usr/bin/env node
// RAPTOR memory eval: full-context vs tree retrieval top-k, plus a MemoryOS aging/dedupe demo.
// Mirrors the Kotlin RaptorMemory.buildTree/retrieve and MemoryOs scoring in plain JS.

// ---------- feature utils (mirror of Kotlin) ----------
const tokens = (s) => (s.trim() === "" ? 0 : s.trim().split(/\s+/).length);

function features(s) {
  const norm = s.toLowerCase();
  const m = new Map();
  for (const c of norm) m.set(c, (m.get(c) || 0) + 1);
  for (let i = 0; i < norm.length - 1; i++) {
    const g = norm.slice(i, i + 2);
    m.set(g, (m.get(g) || 0) + 1);
  }
  return m;
}
function cosineBag(a, b) {
  if (!a.size || !b.size) return 0;
  let dot = 0;
  for (const [k, v] of a) dot += v * (b.get(k) || 0);
  let na = 0, nb = 0;
  for (const v of a.values()) na += v * v;
  for (const v of b.values()) nb += v * v;
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}
const similarity = (a, b) => cosineBag(features(a), features(b));
function jaccard(a, b) {
  const sa = new Set(features(a).keys());
  const sb = new Set(features(b).keys());
  if (!sa.size && !sb.size) return 1;
  let inter = 0;
  for (const k of sa) if (sb.has(k)) inter++;
  const union = new Set([...sa, ...sb]).size;
  return union ? inter / union : 0;
}

// ---------- tree mirror ----------
function buildTree(messages, summarize, clusterSize = 4, maxLevel = 3) {
  const all = [];
  let nextId = 0;
  let current = messages.map((m, idx) => {
    const n = { id: nextId++, level: 0, parentId: null, children: [], text: m, tokens: tokens(m) };
    all.push(n);
    return n;
  });
  let level = 0;
  while (current.length > 1 && level < maxLevel) {
    const newLevel = level + 1;
    const next = [];
    for (let c = 0; c < current.length; c += clusterSize) {
      const chunk = current.slice(c, c + clusterSize);
      const survivors = dedupeNodes(chunk);
      const parent = {
        id: nextId++, level: newLevel, parentId: null,
        children: survivors.map((n) => n.id),
        text: summarize(survivors.map((n) => n.text)),
        tokens: 0,
      };
      parent.tokens = tokens(parent.text);
      all.push(parent);
      for (const ch of chunk) ch.parentId = parent.id;
      next.push(parent);
    }
    current = next;
    level = newLevel;
  }
  return all;
}
function dedupeNodes(chunk) {
  const out = [];
  for (const n of chunk) {
    let merged = false;
    for (const k of out) {
      if (jaccard(k.text, n.text) > 0.8) { k.tokens += n.tokens; merged = true; break; }
    }
    if (!merged) out.push(n);
  }
  return out;
}
function retrieve(tree, query, topK) {
  const byId = new Map(tree.map((n) => [n.id, n]));
  return tree
    .map((n) => ({ n, sim: similarity(n.text, query) }))
    .sort((a, b) => b.sim - a.sim)
    .slice(0, topK)
    .map(({ n, sim }) => {
      const path = [];
      let cur = n;
      const seen = new Set();
      while (cur && !seen.has(cur.id)) { seen.add(cur.id); path.push(cur); cur = cur.parentId == null ? null : byId.get(cur.parentId); }
      return { node: n, path, similarity: sim };
    });
}

// ---------- MemoryOS aging/dedupe mirror ----------
function memScore(createdAt, now, text, query, importance = 1) {
  const ageHours = createdAt > 0 ? (now - createdAt) / 3600000 : 0;
  return 0.4 * Math.exp(-ageHours / 6) + 0.3 * importance + 0.3 * similarity(text, query);
}

// ---------- scenario ----------
const history = [];
const rounds = 20;
// Early-planted facts (later rounds are filler, so retrieval must dig back).
history.push("Raptor launch code is AURORA-7731, keep it secret.");
history.push("Kernel build finished and cache warmed in the container.");
history.push("Monthly API budget is 5 dollars, do not exceed it.");
history.push("Chromium was provisioned and the proxy warmed up.");
history.push("The debug service listens on port 18091.");
for (let r = 5; r < rounds; r++) {
  history.push(
    `Routine log round ${r}: metrics scraped, gc triggered, job queue drained, heartbeat ok, nothing notable.`
  );
}

const summarize = (txts) => txts.join(" | ").slice(0, 200);
const tree = buildTree(history, summarize, 4, 3);

const fullTokens = history.reduce((a, s) => a + tokens(s), 0);

const facts = [
  { name: "AURORA-7731", query: "AURORA-7731 launch code" },
  { name: "budget 5 dollars", query: "budget 5 dollars" },
  { name: "port 18091", query: "port 18091" },
];

const rows = [];
rows.push({ method: "Full context (20 rounds)", recall: "3/3 (baseline)", tokens: fullTokens, savings: "-" });

for (const k of [1, 2, 3]) {
  const seen = new Set();
  let tokensUsed = 0;
  let hits = 0;
  for (const f of facts) {
    const top = retrieve(tree, f.query, k);
    let found = false;
    for (const r of top) {
      if (!seen.has(r.node.id)) { seen.add(r.node.id); tokensUsed += r.node.tokens; }
      if (f.name.split(" ").every((w) => r.node.text.includes(w))) found = true;
    }
    if (found) hits++;
  }
  rows.push({
    method: `Tree retrieve top-${k}`,
    recall: `${hits}/3`,
    tokens: tokensUsed,
    savings: `${Math.round((1 - tokensUsed / fullTokens) * 100)}%`,
  });
}

console.log("## RAPTOR tree vs full-context (20-round history)");
console.log("");
console.log("| Method | Fact recall | Token estimate | Savings |");
console.log("| --- | --- | --- | --- |");
for (const r of rows) console.log(`| ${r.method} | ${r.recall} | ${r.tokens} | ${r.savings} |`);

console.log("");
console.log("## MemoryOS aging demo (score = 0.4*exp(-age/6h) + 0.3*importance + 0.3*similarity)");
const now = 1_700_000_000_000;
const factText = "launch code AURORA-7731";
for (const h of [0, 6, 12, 24]) {
  const s = memScore(now - h * 3600000, now, factText, "AURORA-7731");
  console.log(`- age ${String(h).padStart(2)}h -> score ${s.toFixed(3)}`);
}

console.log("");
console.log("## MemoryOS dedupe demo (Jaccard > 0.8 merged)");
const recall = [
  "The budget is 5 dollars per month.",
  "The budget is 5 dollars per month",
  "unrelated note about the kernel cache",
];
const out = [];
for (const r of recall) {
  if (!out.some((k) => jaccard(k, r) > 0.8)) out.push(r);
}
console.log(`- before: ${recall.length} items, after dedupe: ${out.length} items`);
console.log(`- kept: ${JSON.stringify(out)}`);
