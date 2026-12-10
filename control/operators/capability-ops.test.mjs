#!/usr/bin/env node
/**
 * capability-ops.test.mjs — task-57 能力算子自测（P1）。
 * 覆盖：19 个能力算子（统一 OperatorResult）+ FeedbackBus 接入 + registry 校验。
 * 依赖注入：每个 handler 注入 fake model/fetch/judge/scorer/verifier/verify/store，
 * 离线确定性，不碰网络、不落盘。
 */
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createL0Handlers } from './handlers/index.mjs';
import { FeedbackBus } from '../feedback-bus.mjs';
import { loadRegistry } from '../operator-runtime.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

let passed = 0;
let failed = 0;
const failures = [];

function ok(cond, name, extra = '') {
  if (cond) { passed += 1; process.stdout.write(`  PASS  ${name}\n`); }
  else { failed += 1; failures.push(name); process.stdout.write(`  FAIL  ${name}${extra ? '  -- ' + extra : ''}\n`); }
}

function eq(actual, expected, name) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  ok(a === e, name, `expected=${e} actual=${a}`);
}

const SHAPE = ['status', 'score', 'confidence', 'cost', 'artifacts', 'error'];
function assertShape(r, name) {
  ok(r && typeof r === 'object' && SHAPE.every((k) => k in r), `${name}: OperatorResult 六字段齐备`);
  ok(r && typeof r.cost === 'object' && Number.isFinite(r.cost.tokens) && Number.isFinite(r.cost.ms), `${name}: cost{tokens,ms}`);
  ok(r && (r.score === null || (r.score >= 0 && r.score <= 1)), `${name}: score ∈ [0,1]|null`);
  ok(r && (r.confidence === null || (r.confidence >= 0 && r.confidence <= 1)), `${name}: confidence ∈ [0,1]|null`);
}

// ---- fake 依赖（离线确定性） ----
const fakeModel = async (input = {}) => {
  const q = String(input?.prompt ?? input?.question ?? input?.problem ?? '');
  if (input?.task === 'replan') return { goal: 'g', steps: [{ op: 'x', input: {} }], reason: 'r' };
  if (input?.task === 'consolidate') return { summary: 'merged-summary' };
  if (input?.task === 'rewrite') return { rewrites: [`RE:${q}`, `${q} v2`] };
  if (input?.task === 'rerank') {
    const c = String(input?.candidate ?? '');
    return { score: c.includes('gold') ? 0.95 : 0.2 };
  }
  if (input?.branchFactor !== undefined) return input?.branch === 0 ? 'step-A' : 'step-B';
  if (input?.sample !== undefined) return input.sample === 0 ? 'answer-A' : 'answer-A'; // 投票全一致
  return `model:${q}`;
};

const fakeScorer = async ({ text }) => ({ score: String(text).includes('gold') ? 0.99 : 0.1 });
const fakeJudge = async ({ statement }) => ({ verdict: String(statement).includes('4'), score: 0.95, rationale: 'judge-pass' });
const fakeVerifier = async ({ path }) => ({ score: path.join(',').includes('step-A') ? 0.9 : 0.3, rationale: 'v' });
const fakeFetch = async (query) => [
  { id: 'd0', text: `doc-${query}-gold`, score: 0.9 },
  { id: 'd1', text: `doc-${query}-other`, score: 0.4 },
];
const fakeVerify = async ({ claim }) => ({ verdict: String(claim).includes('true'), supported: String(claim).includes('true'), score: 0.9, rationale: 'verify-r' });

function makeDeps(extra = {}) {
  return {
    model: fakeModel,
    scorer: fakeScorer,
    judge: fakeJudge,
    verifier: fakeVerifier,
    fetch: fakeFetch,
    verify: fakeVerify,
    now: () => 1700000000000,
    ...extra,
  };
}

async function main() {
  process.stdout.write('# capability-ops 自测（task-57）\n\n');

  // ---- 1. verification ----
  process.stdout.write('## 1. verification\n');
  {
    const h = createL0Handlers({});
    const pass = (await h['verification.check']({ content: 'hello world', criteria: { contains: 'world', minLength: 5 } }, {})).result;
    assertShape(pass, 'verification.check 通过');
    eq(pass.status, 'ok', 'verification.check 通过 → status ok');
    eq(pass.artifacts.ok, true, 'verification.check artifacts.ok=true');
    const bad = (await h['verification.check']({ content: 'hello', criteria: { contains: 'world' } }, {})).result;
    eq(bad.status, 'fail', 'verification.check 失败 → status fail');
    eq(bad.artifacts.violations.length > 0, true, 'verification.check violations 非空');
  }
  {
    const h = createL0Handlers(makeDeps());
    const r = (await h['verification.llm_judge']({ statement: '2+2=4' }, {})).result;
    assertShape(r, 'verification.llm_judge');
    eq(r.artifacts.verdict, true, 'llm_judge 注入 judge → verdict true');
    const r2 = (await h['verification.self_consistency']({ question: 'q', samples: 3 }, {})).result;
    assertShape(r2, 'verification.self_consistency');
    eq(r2.artifacts.n, 3, 'self_consistency 采样 3 次');
    eq(r2.artifacts.answer, 'answer-A', 'self_consistency 投票一致 answer-A');
    eq(r2.score, 1, 'self_consistency agreement=1 → score 1');
  }

  // ---- 2. thinking ----
  process.stdout.write('\n## 2. thinking\n');
  {
    const h = createL0Handlers(makeDeps());
    const r = (await h['thinking.best_of_n']({ prompt: 'pick gold', n: 3 }, {})).result;
    assertShape(r, 'thinking.best_of_n');
    eq(r.artifacts.best.text.includes('gold'), true, 'best_of_n 选到含 gold 候选');
    eq(r.artifacts.candidates.length, 3, 'best_of_n 生成 3 候选');
    const t = (await h['thinking.tot']({ problem: 'p', maxNodes: 4, maxDepth: 2, branchFactor: 2, threshold: 0.5 }, {})).result;
    assertShape(t, 'thinking.tot');
    ok(t.artifacts.best.includes('step-A'), 'tot 最佳路径含高分支 step-A');
    ok(t.artifacts.nodes >= 1 && t.artifacts.nodes <= 4, `tot 节点数在预算内（实际 ${t.artifacts.nodes}）`);
  }

  // ---- 3. reflection / meta ----
  process.stdout.write('\n## 3. reflection / meta\n');
  {
    const h = createL0Handlers(makeDeps());
    const r = (await h['reflection.reflect']({ error: 'boom', plan: { steps: [] } }, {})).result;
    assertShape(r, 'reflection.reflect');
    ok(String(r.artifacts.reflection).length > 0, 'reflection.reflect 产出反思文本');
    const m = (await h['meta.replan']({ error: 'boom', goal: 'g' }, {})).result;
    assertShape(m, 'meta.replan');
    eq(Array.isArray(m.artifacts.plan.steps), true, 'meta.replan 产出 plan.steps 数组');
  }

  // ---- 4. retrieval ----
  process.stdout.write('\n## 4. retrieval\n');
  {
    const h = createL0Handlers(makeDeps());
    const qw = (await h['retrieval.query_rewrite']({ query: 'raw' }, {})).result;
    assertShape(qw, 'retrieval.query_rewrite');
    eq(qw.artifacts.rewrites.length, 2, 'query_rewrite 产出 2 个改写');
    const re = (await h['retrieval.retrieve']({ query: 'q', k: 5 }, {})).result;
    assertShape(re, 'retrieval.retrieve');
    eq(re.artifacts.hits[0].id, 'd0', 'retrieve 注入 fetch → 命中 d0 排序第一');
    const rr = (await h['retrieval.rerank']({ query: 'q', candidates: [{ id: 'x', text: 'has gold inside' }, { id: 'y', text: 'nothing' }], k: 2 }, {})).result;
    assertShape(rr, 'retrieval.rerank');
    eq(rr.artifacts.ranked[0].id, 'x', 'rerank 把含 gold 的候排放第一');
    const vf = (await h['retrieval.verify']({ claim: 'this is true', evidence: 'e' }, {})).result;
    assertShape(vf, 'retrieval.verify');
    eq(vf.artifacts.verdict, true, 'retrieval.verify 注入 verify → verdict true');
  }

  // ---- 5. memory ----
  process.stdout.write('\n## 5. memory\n');
  {
    const store = new Map();
    const h = createL0Handlers(makeDeps({ store }));
    const pi = (await h['memory.page_in']({ key: 'k1', content: 'hello' }, {})).result;
    eq(pi.status, 'ok', 'memory.page_in ok');
    eq(store.get('k1').page, 'short', 'page_in 载入短期');
    const po = (await h['memory.page_out']({ key: 'k1' }, {})).result;
    eq(po.status, 'ok', 'memory.page_out ok');
    eq(store.get('k1').page, 'long', 'page_out 驱逐到长期');
    const co = (await h['memory.consolidate']({ keys: ['k1'] }, {})).result;
    assertShape(co, 'memory.consolidate');
    eq(co.artifacts.consolidated, 'merged-summary', 'consolidate 摘要来自注入 model');
  }

  // ---- 6. context ----
  process.stdout.write('\n## 6. context\n');
  {
    const h = createL0Handlers({});
    const items = [
      { id: 'hi', text: 'important', relevance: 0.99 },
      { id: 'lo', text: 'noise', relevance: 0.1 },
    ];
    const p = (await h['context.pack']({ items, maxTokens: 4 }, {})).result;
    assertShape(p, 'context.pack');
    eq(p.artifacts.packed[0].id, 'hi', 'context.pack 高相关排首位');
    const pr = (await h['context.prune']({ items, maxTokens: 4 }, {})).result;
    assertShape(pr, 'context.prune');
    eq(pr.artifacts.dropped.includes('lo'), true, 'context.prune 丢弃低相关超预算项');
  }

  // ---- 7. skills ----
  process.stdout.write('\n## 7. skills\n');
  {
    const store = new Map();
    const h = createL0Handlers(makeDeps({ store }));
    await h['skills.record']({ name: 'write_file', description: 'write a file', code: 'echo', strength: 0.4 }, {});
    const lk = (await h['skills.lookup']({ query: 'write file' }, {})).result;
    assertShape(lk, 'skills.lookup');
    eq(lk.artifacts.matched, 'write_file', 'skills.lookup 按 query 命中技能');
    const dc = (await h['skills.decay']({ decay: 0.2, threshold: 0.3 }, {})).result;
    assertShape(dc, 'skills.decay');
    eq(dc.artifacts.forgotten.includes('write_file'), true, 'skills.decay 强度衰减到阈值遗忘');
  }

  // ---- 8. FeedbackBus 接入 ----
  process.stdout.write('\n## 8. FeedbackBus 接入\n');
  {
    const bus = new FeedbackBus({ jsonlPath: null });
    const h = createL0Handlers(makeDeps({ feedback: bus }));
    await h['verification.check']({ content: 'x', criteria: { contains: 'x' } }, {});
    await h['verification.check']({ content: 'x', criteria: { contains: 'y' } }, {});
    const agg = bus.aggregate('opId').find((a) => a.key === 'verification.check');
    eq(agg.calls, 2, 'FeedbackBus 收到 2 条 verification.check');
    eq(agg.ok, 1, 'FeedbackBus ok=1');
    eq(agg.fail, 1, 'FeedbackBus fail=1');
    ok(bus.units.every((u) => u.opId && u.cost), '每条 unit 含 opId/cost');
  }

  // ---- 9. registry 校验 ----
  process.stdout.write('\n## 9. registry 校验\n');
  {
    const reg = loadRegistry(join(__dirname, 'registry.json'));
    eq(reg.counts.entries, 106, 'registry entries=106');
    eq(new Set(reg.entries.map((e) => e.id)).size, 106, 'id 全唯一');
    eq(reg.counts.domains, 32, 'registry domains=32');
    // canCall 引用存在（精确引用 + 通配可解析，无 dangling/dead）
    const all = new Set(reg.entries.map((e) => e.id));
    let dangling = 0;
    let dead = 0;
    for (const e of reg.entries) {
      for (const c of (e.canCall ?? [])) {
        if (c === '*') continue;
        if (c.endsWith('.*')) { if (![...all].some((x) => x.startsWith(c.slice(0, -2) + '.'))) dead += 1; }
        else if (!all.has(c)) dangling += 1;
      }
    }
    eq(dangling, 0, 'canCall 无 dangling 引用');
    eq(dead, 0, 'canCall 无 dead 通配');
    // 新算子已注册且 level 合法
    const newIds = ['verification.llm_judge', 'verification.self_consistency', 'thinking.best_of_n', 'thinking.tot', 'reflection.reflect', 'meta.replan', 'retrieval.query_rewrite', 'retrieval.retrieve', 'retrieval.rerank', 'retrieval.verify', 'memory.page_in', 'memory.page_out', 'memory.consolidate', 'context.pack', 'skills.record', 'skills.lookup', 'skills.decay'];
    ok(newIds.every((id) => reg.byId.has(id) && ['L0', 'L1'].includes(reg.byId.get(id).level)), '17 新算子全部注册且 level 合法');
    // handler 全部接线
    const h = createL0Handlers({});
    ok(newIds.every((id) => typeof h[id] === 'function'), '17 新算子 handler 全部接线');
  }

  process.stdout.write(`\n结果：PASS ${passed} / FAIL ${failed}\n`);
  if (failed > 0) { process.stdout.write(`失败项：${failures.join(', ')}\n`); process.exitCode = 1; }
}

main().catch((e) => { console.error('测试崩溃：', e); process.exitCode = 2; });
