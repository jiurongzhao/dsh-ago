#!/usr/bin/env node
/**
 * feedback-bus.mjs — 原子级 FeedbackBus + 算子级聚合 + 元反馈（task-56）
 *                    + 反馈总线「原子化的原子化」（task-61，v0.2.0 第二阶段）
 *
 * 在 control/atoms.json（863 原子，刀 B 注册表；DSH 0.3.0-rc.2）与 control/operators/registry.json
 * （89 算子）之上，实现「信号 → 信用 → 选择 → 预算 → 元反馈」闭环，全部零修改
 * vendor/app。核心职责：
 *
 *   - FeedbackUnit 归一化/校验：{atomId|opId, grain, path, parentId, sessionId, planId,
 *     argsHash, status, score(0..1), confidence, cost{tokens,ms}, errorType, ts}；
 *   - grain（task-61）：token|statement|atom|decision|field —— 决策/字段改写与原子信号
 *     各自独立成粒，path/parentId 做数据局部性与调用树层级聚合；
 *   - submit / aggregate：按 atomId、opId、planId、sessionId、grain、path 聚合
 *     successRate / avgScore / avgCost / calls；
 *   - 层级聚合 token→statement→atom→operator→plan→session（rollup()，折扣 + 各 grain
 *     权重加权）；信用分配：沿调用树向上传播（折扣系数 discount，默认 0.6）；
 *   - 失败归因：按 atomId/opId + errorType 聚合失败（含 plan/session 上下文）；
 *   - 选择策略：UCB1 或 epsilon-greedy（choose(candidates, {budget})）；
 *   - 预算再分配：按边际收益/成本（marginal benefit / cost）在候选间迁移；
 *   - 元反馈：metaFeedback() 调整权重/阈值/采样率/grain 权重（保留接口，默认不动）；
 *   - 采样（task-61 各 grain 独立）：decision 1/100、field 1/100、atom 1/10、
 *     statement 1/1000、token 默认 off；高价值（失败/极端分数）仅对 atom/operator
 *     全量；环形缓冲 + 批量落盘 control/feedback.jsonl。
 *
 * 原子接入（不修改 vendor）：loadAtoms() 从 control/atoms.json 建 atomId → 记录映射；
 * wrapAtom(atomId, fn, opts) 供 hook / D0 包装调用，自动计时、算 argsHash、记分、
 * 归因、提交；hook 接入点见 control/hook.mjs 的 emitDecision/emitField/emitAtom 与
 * feedback-atomic-report.md §4。
 *
 * 参考：Reflexion（口头自反记忆）、PRM（过程奖励/信用分配）、Voyager（技能库
 * + 自检反馈）、UCB1/Thompson（多臂老虎机探索-利用）。
 */

import { readFileSync, existsSync, appendFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

export const ATOMS_PATH = join(__dirname, 'atoms.json');
export const OPERATORS_PATH = join(__dirname, 'operators', 'registry.json');
export const DEFAULT_JSONL = join(__dirname, 'feedback.jsonl');

export const STATUS_OK = new Set(['ok', 'success', 'done', 'passed', 'complete', 'completed']);
export const STATUS_FAIL = new Set(['error', 'fail', 'failed', 'timeout', 'budget_exceeded', 'denied']);

export const clamp01 = (v) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : null);

// ---------------------------------------------------------------------------
// grain（task-61）：FeedbackUnit 的原子粒。UNIT_GRAINS 是「发射粒度」，
// HIERARCHY 是「聚合层级」——operator/plan/session 由 opId/planId/sessionId
// 上下文派生，不作为 unit.grain 直接发射。
// ---------------------------------------------------------------------------
export const UNIT_GRAINS = ['token', 'statement', 'atom', 'decision', 'field'];
export const UNIT_GRAIN_SET = new Set(UNIT_GRAINS);
export const HIERARCHY = ['token', 'statement', 'atom', 'operator', 'plan', 'session'];
export const HIERARCHY_INDEX = Object.fromEntries(HIERARCHY.map((g, i) => [g, i]));
// 各 grain 默认采样率：decision 1/100、field 1/100、atom 1/10、statement 1/1000、
// token 默认 off（0）。operator/plan/session 不直接发射，沿用 atom 语义，仅用于 rollup。
export const DEFAULT_SAMPLE_RATES = {
  token: 0,
  statement: 0.001,
  atom: 0.1,
  operator: 0.1,
  decision: 0.01,
  field: 0.01,
  plan: 0,
  session: 0,
};

// ---------------------------------------------------------------------------
// path 工具（数据局部性层级）：'messages[2].content' → ['messages','[2]','content']
// parentPath 去掉末段，用于 path 前缀滚动聚合（pathRollup）。
// ---------------------------------------------------------------------------
export function splitPath(path) {
  if (typeof path !== 'string') return [];
  const segs = [];
  let cur = '';
  for (let i = 0; i < path.length; i += 1) {
    const c = path[i];
    if (c === '.') {
      if (cur !== '') segs.push(cur);
      cur = '';
      continue;
    }
    if (c === '[') {
      if (cur !== '') segs.push(cur);
      cur = '';
      const close = path.indexOf(']', i);
      if (close === -1) { cur += c; continue; }
      const inner = path.slice(i + 1, close);
      if (inner === '*') segs.push('*');
      else if (/^\d+$/.test(inner)) segs.push(`[${inner}]`);
      else if (inner !== '') segs.push(inner);
      i = close;
      continue;
    }
    cur += c;
  }
  if (cur !== '') segs.push(cur);
  return segs;
}

export function joinPathSegs(segs) {
  let out = '';
  for (const s of segs) {
    if (s === '') continue;
    if (s === '*' || /^\[\d+\]$/.test(s)) out += s;
    else out += (out === '' ? '' : '.') + s;
  }
  return out;
}

export function parentPath(path) {
  const segs = splitPath(path);
  if (segs.length <= 1) return null;
  return joinPathSegs(segs.slice(0, -1));
}

export function deriveStatus(s) {
  const v = String(s ?? '').toLowerCase();
  if (STATUS_OK.has(v)) return 'ok';
  if (STATUS_FAIL.has(v)) return 'fail';
  return 'partial'; // 未知/中间态
}

export function hashArgs(args) {
  if (args === undefined) return null;
  let s;
  try { s = JSON.stringify(args); } catch { s = String(args); }
  return createHash('sha256').update(s).digest('hex').slice(0, 16);
}

let idSeq = 0;
export function genId(prefix = 'fb') {
  idSeq += 1;
  return `${prefix}-${Date.now().toString(36)}-${idSeq.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

// ---------------------------------------------------------------------------
// atoms.json → atomId 映射
// ---------------------------------------------------------------------------
export function loadAtoms(path = ATOMS_PATH) {
  if (!existsSync(path)) return { atoms: [], byId: new Map(), byPackage: new Map(), byExport: new Map(), count: 0 };
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  const atoms = Array.isArray(raw) ? raw : (raw.atoms ?? []);
  const byId = new Map();
  const byPackage = new Map();
  const byExport = new Map();
  for (const a of atoms) {
    if (!a?.atom) continue;
    byId.set(a.atom, a);
    if (a.package) byPackage.set(a.package, a);
    const key = a.export ?? a.atom.split('.').pop();
    if (key && a.package) byExport.set(`${a.package}#${key}`, a);
  }
  return { atoms, byId, byPackage, byExport, count: atoms.length };
}

function normalizeCost(cost) {
  const c = cost ?? {};
  return { tokens: Number.isFinite(c.tokens) ? c.tokens : 0, ms: Number.isFinite(c.ms) ? c.ms : 0 };
}

// ---------------------------------------------------------------------------
// FeedbackUnit 归一化
// ---------------------------------------------------------------------------
export function normalizeUnit(input = {}) {
  const grain = UNIT_GRAIN_SET.has(input.grain) ? input.grain
    : input.atomId ? 'atom'
    : input.opId ? 'atom' // 算子级原子（无 grain 时按 atom 记，operator 层级由 opId 派生）
    : 'statement';
  if (!input.atomId && !input.opId && !UNIT_GRAIN_SET.has(input.grain)) {
    throw new Error('FeedbackUnit 需至少含 atomId/opId 或合法 grain');
  }
  const status = deriveStatus(input.status ?? 'partial');
  const score = input.score === undefined || input.score === null ? null : clamp01(input.score);
  // 元数据透传：decision/field 携带 action/domain/module/export/tier/tierSource 等
  // 归一化字段之外的键原样保留（供落盘取证与聚合过滤）。
  const passthrough = { ...input };
  for (const k of ['id', 'atomId', 'opId', 'grain', 'path', 'parentId', 'sessionId', 'planId', 'argsHash', 'status', 'score', 'confidence', 'cost', 'errorType', 'ts']) {
    delete passthrough[k];
  }
  return {
    id: input.id ?? genId('u'),
    atomId: input.atomId ?? null,
    opId: input.opId ?? null,
    grain,
    path: typeof input.path === 'string' && input.path !== '' ? input.path : null,
    parentId: input.parentId ?? null,
    sessionId: input.sessionId ?? null,
    planId: input.planId ?? null,
    argsHash: input.argsHash ?? null,
    status,
    score,
    confidence: Number.isFinite(input.confidence) ? clamp01(input.confidence) : null,
    cost: normalizeCost(input.cost),
    errorType: input.errorType ?? (status === 'fail' ? 'unknown' : null),
    ts: input.ts ?? new Date().toISOString(),
    ...passthrough,
  };
}

// ---------------------------------------------------------------------------
// FeedbackBus
// ---------------------------------------------------------------------------
export class FeedbackBus {
  constructor(opts = {}) {
    this.atomsPath = opts.atomsPath ?? ATOMS_PATH;
    this.jsonlPath = opts.jsonlPath === undefined ? DEFAULT_JSONL : opts.jsonlPath; // null → 仅内存不落盘
    this.discount = opts.discount ?? 0.6; // 信用折扣系数
    this.strategy = opts.strategy ?? 'ucb1'; // 'ucb1' | 'epsilon'
    this.epsilon = opts.epsilon ?? 0.1;
    this.ucbC = opts.ucbC ?? Math.SQRT2;
    this.rng = opts.rng ?? (() => Math.random());
    this.now = opts.now ?? (() => Date.now());
    this.maxCreditDepth = opts.maxCreditDepth ?? 128;

    // 各 grain 采样率（task-61）：decision 1/100、field 1/100、atom 1/10、
    // statement 1/1000、token off。this.sampleRate 是 atom 的遗留别名。
    this.sampleRates = { ...DEFAULT_SAMPLE_RATES, ...(opts.sampleRates ?? {}) };
    if (opts.sampleRate !== undefined) this.sampleRates.atom = opts.sampleRate;
    this.sampleRate = this.sampleRates.atom;

    // 元反馈可调参数（默认不动）
    this.weights = { successRate: 1, score: 1, confidence: 1, cost: 0.3, ...(opts.weights ?? {}) };
    this.thresholds = { highValueScore: 0.9, lowValueScore: 0.1, minSuccessRate: 0.5, ...(opts.thresholds ?? {}) };
    // 各 grain 加权（rollup 层级聚合用），默认全 1（不改变原始信用）。
    this.grainWeights = {
      token: 1, statement: 1, atom: 1, decision: 1, field: 1,
      operator: 1, plan: 1, session: 1,
      ...(opts.grainWeights ?? {}),
    };

    // 环形缓冲 + 批量落盘（task-61）
    this.retain = opts.retain !== false; // false = 长驻进程只采样落盘，不保留内存单元
    this.maxUnits = Number.isInteger(opts.maxUnits) && opts.maxUnits > 0 ? opts.maxUnits : 0; // 0 = 无上限
    this.flushBatch = Number.isInteger(opts.flushBatch) && opts.flushBatch > 0 ? opts.flushBatch : 256;

    this.units = [];
    this.byId = new Map();
    this.children = new Map(); // parentId -> [childId]
    this._creditCache = new Map();
    this._version = 0;
    this._ring = [];
    this._flushed = 0; // 已写入磁盘的单元数
    this._sampled = 0; // 通过采样门进入环形缓冲的单元数
    this._skipped = 0; // 被采样跳过的单元数

    this._atoms = opts.atoms ?? loadAtoms(this.atomsPath);
  }

  // ---- 原子映射 ---------------------------------------------------------
  getAtom(atomId) { return this._atoms.byId.get(atomId) ?? null; }
  atomCount() { return this._atoms.count ?? this._atoms.byId.size; }
  resolveAtom(atomId) {
    const a = this.getAtom(atomId);
    if (a) return { atomId, package: a.package, module: a.module, effectClass: a.effect_class, wrappability: a.wrappability, status: a.status };
    return { atomId, package: null, module: null, effectClass: null, wrappability: null, status: null };
  }

  // ---- 信号 / 信用 -----------------------------------------------------
  /** 有符号信号 ∈ [-1, +1]：有 score 用 2*score-1，否则 ok=+1 / fail=-1 / 中间态=0 */
  signal(unit) {
    const u = unit.score === undefined ? normalizeUnit(unit) : unit;
    if (u.score !== null) return 2 * u.score - 1;
    if (u.status === 'ok') return 1;
    if (u.status === 'fail') return -1;
    return 0;
  }

  /** grain 加权信号（rollup 层级聚合用） */
  weightedSignal(unit) {
    const u = unit.score === undefined ? normalizeUnit(unit) : unit;
    return this.signal(u) * (this.grainWeights[u.grain] ?? 1);
  }

  submit(input) {
    const unit = normalizeUnit(input);
    if (this.retain) {
      this.units.push(unit);
      this.byId.set(unit.id, unit);
      if (unit.parentId) {
        const arr = this.children.get(unit.parentId) ?? [];
        arr.push(unit.id);
        this.children.set(unit.parentId, arr);
      }
      // 内存有界：超出 maxUnits 时丢弃最老单元（环形语义，防长驻进程泄漏）。
      if (this.maxUnits > 0 && this.units.length > this.maxUnits) {
        const dropped = this.units.shift();
        if (dropped) {
          this.byId.delete(dropped.id);
          const kids = this.children.get(dropped.id);
          if (kids) this.children.delete(dropped.id);
        }
      }
      this._creditCache.clear();
    }
    this._version += 1;

    const persist = this.jsonlPath != null && this._shouldPersist(unit);
    if (persist) {
      this._ring.push(unit);
      this._sampled += 1;
      if (this._ring.length >= this.flushBatch) this._flushRing();
    } else {
      this._skipped += 1;
    }
    return unit;
  }

  submitMany(list) { const out = []; for (const u of list) out.push(this.submit(u)); return out; }

  // ---- 各 grain 发射器（task-61）---------------------------------------
  submitAtom(input) { return this.submit({ ...input, grain: 'atom' }); }
  submitDecision(input) { return this.submit({ ...input, grain: 'decision' }); }
  submitField(input) { return this.submit({ ...input, grain: 'field' }); }
  submitStatement(input) { return this.submit({ ...input, grain: 'statement' }); }
  submitToken(input) { return this.submit({ ...input, grain: 'token' }); }

  /** 递归信用：credit(u) = signal(u) + discount * Σ credit(child)。正/负信号都向上传播。 */
  credit(id, depth = 0) {
    const unit = this.byId.get(id);
    if (!unit) return null;
    const cached = this._creditCache.get(id);
    if (cached) return cached;
    let acc = this.signal(unit);
    const kids = this.children.get(id) ?? [];
    let childCredits = 0;
    if (depth < this.maxCreditDepth) {
      for (const k of kids) {
        const c = this.credit(k, depth + 1);
        if (c) childCredits += c.total;
      }
    }
    acc += this.discount * childCredits;
    const total = { signal: this.signal(unit), inherited: this.discount * childCredits, total: acc, children: kids.length, depth };
    this._creditCache.set(id, total);
    return total;
  }

  /** grain 加权信用（rollup 用）：与 credit 同构，但叶信号乘 grain 权重。 */
  creditWeighted(id, depth = 0) {
    const unit = this.byId.get(id);
    if (!unit) return null;
    let acc = this.weightedSignal(unit);
    const kids = this.children.get(id) ?? [];
    let childCredits = 0;
    if (depth < this.maxCreditDepth) {
      for (const k of kids) {
        const c = this.creditWeighted(k, depth + 1);
        if (c) childCredits += c.total;
      }
    }
    acc += this.discount * childCredits;
    return { signal: this.weightedSignal(unit), inherited: this.discount * childCredits, total: acc, children: kids.length, depth };
  }

  // ---- 聚合 ------------------------------------------------------------
  aggregate(by = 'atomId', filter = {}) {
    const keys = ['atomId', 'opId', 'planId', 'sessionId', 'grain', 'path'];
    const field = keys.includes(by) ? by : 'atomId';
    const groups = new Map();
    const match = (u) => {
      for (const [k, v] of Object.entries(filter)) if (v !== undefined && v !== null && u[k] !== v) return false;
      return true;
    };
    for (const u of this.units) {
      if (!match(u)) continue;
      const key = u[field] ?? '(none)';
      let g = groups.get(key);
      if (!g) {
        g = { key, field, calls: 0, ok: 0, fail: 0, partial: 0, scoreSum: 0, scoreN: 0, costTokens: 0, costMs: 0, confidenceSum: 0, confidenceN: 0, signals: [], ids: [] };
        groups.set(key, g);
      }
      g.calls += 1;
      if (u.status === 'ok') g.ok += 1;
      else if (u.status === 'fail') g.fail += 1;
      else g.partial += 1;
      if (u.score !== null) { g.scoreSum += u.score; g.scoreN += 1; }
      g.costTokens += u.cost.tokens; g.costMs += u.cost.ms;
      if (u.confidence !== null) { g.confidenceSum += u.confidence; g.confidenceN += 1; }
      g.signals.push(this.signal(u));
      g.ids.push(u.id);
    }
    const rows = [...groups.values()].map((g) => ({
      key: g.key,
      field,
      calls: g.calls,
      successRate: g.calls ? g.ok / g.calls : 0,
      avgScore: g.scoreN ? g.scoreSum / g.scoreN : null,
      avgCost: { tokens: g.calls ? g.costTokens / g.calls : 0, ms: g.calls ? g.costMs / g.calls : 0 },
      avgConfidence: g.confidenceN ? g.confidenceSum / g.confidenceN : null,
      avgSignal: g.signals.length ? g.signals.reduce((a, b) => a + b, 0) / g.signals.length : 0,
      ok: g.ok,
      fail: g.fail,
      partial: g.partial,
      ids: g.ids,
    }));
    return rows.sort((a, b) => b.calls - a.calls || String(a.key).localeCompare(String(b.key)));
  }

  /**
   * 层级聚合（task-61）：token→statement→atom→operator→plan→session。
   * byGrain 按 unit.grain 汇总；operator/plan/session 按 opId/planId/sessionId
   * 上下文汇总；total 是 parentId 树根节点的原始/加权信用（折扣向上传播）。
   */
  rollup() {
    const byGrain = {};
    for (const g of UNIT_GRAINS) byGrain[g] = { calls: 0, ok: 0, fail: 0, partial: 0, signal: 0, weightedSignal: 0 };
    const ctxKeys = { operator: 'opId', plan: 'planId', session: 'sessionId' };
    const byCtx = { operator: new Map(), plan: new Map(), session: new Map() };
    for (const u of this.units) {
      const g = byGrain[u.grain];
      if (g) {
        g.calls += 1;
        if (u.status === 'ok') g.ok += 1;
        else if (u.status === 'fail') g.fail += 1;
        else g.partial += 1;
        const s = this.signal(u);
        g.signal += s;
        g.weightedSignal += this.weightedSignal(u);
      }
      for (const [level, key] of Object.entries(ctxKeys)) {
        const k = u[key];
        if (k === null || k === undefined) continue;
        let row = byCtx[level].get(k) ?? { key: k, calls: 0, ok: 0, fail: 0, partial: 0, signal: 0 };
        row.calls += 1;
        if (u.status === 'ok') row.ok += 1;
        else if (u.status === 'fail') row.fail += 1;
        else row.partial += 1;
        row.signal += this.signal(u);
        byCtx[level].set(k, row);
      }
    }
    const total = { signal: 0, weightedSignal: 0, roots: 0, maxDepth: 0 };
    for (const u of this.units) {
      if (!u.parentId || !this.byId.has(u.parentId)) {
        total.roots += 1;
        const c = this.credit(u.id);
        const cw = this.creditWeighted(u.id);
        total.signal += c ? c.total : 0;
        total.weightedSignal += cw ? cw.total : 0;
        if (c && c.depth > total.maxDepth) total.maxDepth = c.depth;
      }
    }
    return {
      byGrain,
      operator: [...byCtx.operator.values()],
      plan: [...byCtx.plan.values()],
      session: [...byCtx.session.values()],
      total,
    };
  }

  /** path 前缀滚动聚合：每个单元沿 path 祖先（messages[2].content → messages[2] → messages）累加。 */
  pathRollup() {
    const m = new Map();
    for (const u of this.units) {
      if (!u.path) continue;
      let p = u.path;
      const visited = new Set();
      while (p && !visited.has(p)) {
        visited.add(p);
        let g = m.get(p) ?? { path: p, calls: 0, ok: 0, fail: 0, partial: 0, signal: 0 };
        g.calls += 1;
        if (u.status === 'ok') g.ok += 1;
        else if (u.status === 'fail') g.fail += 1;
        else g.partial += 1;
        g.signal += this.signal(u);
        m.set(p, g);
        const parent = parentPath(p);
        if (parent === null || parent === p) break;
        p = parent;
      }
    }
    return [...m.values()].sort((a, b) => b.calls - a.calls || a.path.localeCompare(b.path));
  }

  /** 失败归因：按 atomId/opId + errorType 聚合，附 plan/session 上下文 */
  failureAttribution() {
    const m = new Map();
    for (const u of this.units) {
      if (u.status !== 'fail') continue;
      const target = u.atomId ?? u.opId ?? u.grain ?? '(unknown)';
      const et = u.errorType ?? 'unknown';
      const key = `${target}::${et}`;
      let e = m.get(key);
      if (!e) e = { target, atomId: u.atomId, opId: u.opId, grain: u.grain, errorType: et, count: 0, firstTs: u.ts, lastTs: u.ts, planIds: new Set(), sessionIds: new Set(), sampleIds: [] };
      e.count += 1;
      e.lastTs = u.ts;
      if (u.planId) e.planIds.add(u.planId);
      if (u.sessionId) e.sessionIds.add(u.sessionId);
      e.sampleIds.push(u.id);
      m.set(key, e);
    }
    return [...m.values()]
      .sort((a, b) => b.count - a.count)
      .map((e) => ({ ...e, planIds: [...e.planIds], sessionIds: [...e.sessionIds] }));
  }

  // ---- 选择策略 ---------------------------------------------------------
  _candidateSignal(target, level) {
    const field = level === 'op' ? 'opId' : 'atomId';
    const units = this.units.filter((u) => u[field] === target);
    if (!units.length) return { n: 0, avgSignal: 0, successRate: 0 };
    const avgSignal = units.reduce((a, u) => a + this.signal(u), 0) / units.length;
    const ok = units.filter((u) => u.status === 'ok').length;
    return { n: units.length, avgSignal, successRate: ok / units.length };
  }

  /**
   * choose(candidates, {budget, level, strategy}) → 选中的候选（含 value/n 解释字段）
   * candidates: 字符串数组（atomId/opId）或 {id, atomId|opId, cost} 数组。
   */
  choose(candidates, opts = {}) {
    const level = opts.level ?? 'atom';
    const strategy = opts.strategy ?? this.strategy;
    const budget = Number.isFinite(opts.budget) ? opts.budget : null;
    const cands = candidates.map((c, i) => {
      if (typeof c === 'string') {
        return { id: c, atomId: level === 'op' ? null : c, opId: level === 'op' ? c : null, cost: opts.defaultCost ?? 1 };
      }
      return { id: c.id ?? c.atomId ?? c.opId ?? `c${i}`, atomId: c.atomId ?? null, opId: c.opId ?? null, cost: Number.isFinite(c.cost) ? c.cost : 1 };
    });

    let pool = cands;
    if (budget !== null) {
      const affordable = cands.filter((c) => c.cost <= budget);
      pool = affordable.length ? affordable : [cands.reduce((a, b) => (a.cost <= b.cost ? a : b))];
    }

    const scored = pool.map((c) => {
      const target = level === 'op' ? c.opId : c.atomId;
      const st = this._candidateSignal(target, level);
      return { ...c, target, n: st.n, avgSignal: st.avgSignal, successRate: st.successRate, value: null };
    });

    let chosen;
    if (strategy === 'epsilon') {
      const explore = this.rng() < this.epsilon;
      chosen = explore
        ? scored[Math.floor(this.rng() * scored.length)]
        : scored.reduce((a, b) => (a.avgSignal > b.avgSignal ? a : (a.avgSignal < b.avgSignal ? b : (a.successRate >= b.successRate ? a : b))));
      chosen.explore = explore;
      chosen.value = chosen.avgSignal;
    } else {
      // UCB1：avgSignal + c * sqrt(ln(N+1) / (n+1))；n=0 → 无限探索奖励
      const total = this.units.length + 1;
      for (const s of scored) {
        s.value = s.avgSignal + this.ucbC * Math.sqrt(Math.log(total) / (s.n + 1));
      }
      chosen = scored.reduce((a, b) => (a.value > b.value ? a : (a.value < b.value ? b : (a.n <= b.n ? a : b))));
    }
    return { chosen, candidates: scored, strategy, level, budget, explored: chosen.explore === true };
  }

  // ---- 预算再分配 -------------------------------------------------------
  /**
   * reallocateBudget({total, items, alloc, minPerItem, shift, threshold})
   * items: [{id, cost, benefit}]，marginal = benefit/cost；从最低边际迁往最高边际。
   */
  reallocateBudget(opts = {}) {
    const total = opts.total ?? 0;
    const items = (opts.items ?? []).map((it, i) => ({ id: it.id ?? `i${i}`, cost: it.cost ?? 1, benefit: it.benefit ?? 0 }));
    const minPerItem = opts.minPerItem ?? 0;
    const shift = opts.shift ?? 0.2;
    const threshold = opts.threshold ?? 0.05;
    if (!items.length) return { alloc: {}, moved: 0, from: null, to: null, marginals: [], rationale: 'no items' };

    const marginal = items.map((it) => ({ id: it.id, cost: it.cost, benefit: it.benefit, marginal: it.cost > 0 ? it.benefit / it.cost : 0 }));
    const alloc = {};
    const base = Math.max(0, (total - items.length * minPerItem) / items.length);
    for (const it of items) alloc[it.id] = opts.alloc?.[it.id] ?? (minPerItem + base);

    const worst = marginal.reduce((a, b) => (a.marginal <= b.marginal ? a : b));
    const best = marginal.reduce((a, b) => (a.marginal > b.marginal ? a : b));
    if (best.id === worst.id || best.marginal - worst.marginal <= threshold) {
      return { alloc, moved: 0, from: null, to: null, marginals: marginal, rationale: 'marginal gap below threshold' };
    }
    const moved = Math.max(0, alloc[worst.id] - minPerItem) * shift;
    alloc[worst.id] -= moved;
    alloc[best.id] += moved;
    return { alloc, moved, from: worst.id, to: best.id, marginals: marginal, rationale: `moved ${moved.toFixed(2)} from ${worst.id} (m=${worst.marginal.toFixed(3)}) to ${best.id} (m=${best.marginal.toFixed(3)})` };
  }

  // ---- 元反馈（保留接口，默认不动；task-61 扩展 sampleRates/grainWeights）----
  metaFeedback(adjust = null) {
    const before = {
      weights: { ...this.weights },
      thresholds: { ...this.thresholds },
      sampleRates: { ...this.sampleRates },
      grainWeights: { ...this.grainWeights },
    };
    if (typeof adjust === 'function') {
      adjust(this.weights, this.thresholds, this.sampleRates, this.grainWeights); // 扩展点：后续可在此学习调整
    }
    const changed = JSON.stringify(before.weights) !== JSON.stringify(this.weights)
      || JSON.stringify(before.thresholds) !== JSON.stringify(this.thresholds)
      || JSON.stringify(before.sampleRates) !== JSON.stringify(this.sampleRates)
      || JSON.stringify(before.grainWeights) !== JSON.stringify(this.grainWeights);
    return {
      weights: { ...this.weights },
      thresholds: { ...this.thresholds },
      sampleRates: { ...this.sampleRates },
      grainWeights: { ...this.grainWeights },
      before,
      changed,
    };
  }

  // ---- 采样落盘（环形缓冲 + 批量）--------------------------------------
  _isHighValue(unit) {
    // 高价值全量只对 atom/operator 信号生效（保持 task-56 语义）；
    // decision/field/statement/token 走纯 grain 采样率（task-61）。
    if (unit.grain !== 'atom' && unit.grain !== 'operator') return false;
    if (unit.status === 'fail' || unit.errorType) return true;
    if (unit.score !== null && (unit.score >= this.thresholds.highValueScore || unit.score <= this.thresholds.lowValueScore)) return true;
    return false;
  }

  _shouldPersist(unit) {
    if (this._isHighValue(unit)) return true;
    const rate = this.sampleRates[unit.grain] ?? this.sampleRate;
    return this.rng() < rate;
  }

  _flushRing() {
    if (this._ring.length === 0) return 0;
    const batch = this._ring;
    this._ring = [];
    if (this.jsonlPath != null) {
      try {
        mkdirSync(dirname(this.jsonlPath), { recursive: true });
        appendFileSync(this.jsonlPath, batch.map((u) => JSON.stringify(u)).join('\n') + '\n');
      } catch { /* 落盘失败不阻塞反馈 */ }
    }
    this._flushed += batch.length;
    return batch.length;
  }

  flush() {
    this._flushRing();
    return { persisted: this._flushed, sampled: this._sampled, skipped: this._skipped, buffered: this._ring.length, path: this.jsonlPath };
  }

  stats() {
    return {
      units: this.units.length,
      atomsLoaded: this.atomCount(),
      discount: this.discount,
      sampleRate: this.sampleRate,
      sampleRates: { ...this.sampleRates },
      grainWeights: { ...this.grainWeights },
      strategy: this.strategy,
      epsilon: this.epsilon,
      persisted: this._flushed,
      sampled: this._sampled,
      skipped: this._skipped,
      buffered: this._ring.length,
      failures: this.failureAttribution().length,
      jsonl: this.jsonlPath,
      weights: { ...this.weights },
      thresholds: { ...this.thresholds },
    };
  }
}

// ---------------------------------------------------------------------------
// wrapAtom(atomId, fn, opts) —— 供 hook / D0 包装调用
//   自动计时、算 argsHash、记分、归因、提交；透传返回值/异常，不改原函数语义。
// ---------------------------------------------------------------------------
export function wrapAtom(bus, atomId, fn, opts = {}) {
  return async function wrappedAtom(...args) {
    const started = bus.now();
    const unit = {
      atomId,
      grain: 'atom',
      parentId: opts.parentId ?? null,
      sessionId: opts.sessionId ?? null,
      planId: opts.planId ?? null,
      argsHash: hashArgs(args),
      confidence: opts.confidence ?? null,
      cost: { tokens: opts.cost?.tokens ?? 0, ms: 0 },
      status: 'partial',
      score: null,
      errorType: null,
    };
    try {
      const result = await fn.apply(this, args);
      unit.status = 'ok';
      unit.score = opts.score ?? 1;
      unit.cost.ms = bus.now() - started;
      bus.submit(unit);
      return result;
    } catch (e) {
      unit.status = 'fail';
      unit.score = 0;
      unit.errorType = opts.errorType ?? (e?.name ?? 'Error');
      unit.cost.ms = bus.now() - started;
      bus.submit(unit);
      throw e;
    }
  };
}

/** 算子级包装（opId 维度；grain=atom，operator 层级由 opId 派生） */
export function wrapOp(bus, opId, fn, opts = {}) {
  return async function wrappedOp(...args) {
    const started = bus.now();
    const unit = {
      opId,
      grain: 'atom',
      parentId: opts.parentId ?? null,
      sessionId: opts.sessionId ?? null,
      planId: opts.planId ?? null,
      argsHash: hashArgs(args),
      confidence: opts.confidence ?? null,
      cost: { tokens: opts.cost?.tokens ?? 0, ms: 0 },
      status: 'partial',
      score: null,
      errorType: null,
    };
    try {
      const result = await fn.apply(this, args);
      unit.status = 'ok';
      unit.score = opts.score ?? 1;
      unit.cost.ms = bus.now() - started;
      bus.submit(unit);
      return result;
    } catch (e) {
      unit.status = 'fail';
      unit.score = 0;
      unit.errorType = opts.errorType ?? (e?.name ?? 'Error');
      unit.cost.ms = bus.now() - started;
      bus.submit(unit);
      throw e;
    }
  };
}

export function createFeedbackBus(opts = {}) { return new FeedbackBus(opts); }

// ---------------------------------------------------------------------------
// hook 接入示例（不修改 vendor/app，仅作文档；真实接入点在 hook.mjs 的
// emitDecision/emitField/emitAtom 中，按需启用）：
//
//  1) executeToolBatch（工具调用后记分）：
//       const fb = createFeedbackBus({});
//       const wrapped = wrapOp(fb, 'tool.bash', originalHandler, { sessionId, planId });
//  2) Session / llm adapter（一次 LLM 调用作为一个原子信号）：
//       wrapAtom(fb, 'd0.export.<pkg>.<export>', adapterCall, { sessionId, planId, cost:{tokens} });
//  3) D0 计划执行（父原子 + 子算子 → 调用树信用）：
//       submit({ atomId: planAtom, grain:'atom', status:'ok', parentId:null })
//       submit({ opId:'tool.bash', grain:'atom', parentId: planUnit.id, status:'ok', score:0.9 })
//  4) 决策/字段改写（task-61，hook.mjs 发射）：
//       submitDecision({ domain:'tools', path:'tool.bash.args', action:'deny', score:0 })
//       submitField({ domain:'tools', path:'tool.bash.arguments.command', action:'rewrite', score:0.5 })
// 详见 feedback-atomic-report.md §4 与 feedback-report.md §4。
// ---------------------------------------------------------------------------

export default FeedbackBus;

// ---------------------------------------------------------------------------
// 直接运行：加载 atoms、演示 submit/aggregate/rollup/choose/reallocate，打印统计
// ---------------------------------------------------------------------------
async function main() {
  const bus = new FeedbackBus({});
  bus.submit({ atomId: 'd0.export.cordis-plugin-group.default', status: 'ok', score: 0.9, sessionId: 'demo', planId: 'p1', cost: { tokens: 120, ms: 30 } });
  bus.submit({ atomId: 'd0.export.cordis-plugin-group.default', status: 'fail', score: 0.1, errorType: 'TypeError', sessionId: 'demo', planId: 'p1', cost: { tokens: 80, ms: 12 } });
  bus.submitDecision({ domain: 'tools', path: 'tool.bash.args', action: 'deny', score: 0, sessionId: 'demo' });
  bus.submitField({ domain: 'tools', path: 'tool.bash.arguments.command', action: 'rewrite', score: 0.5, sessionId: 'demo' });
  const agg = bus.aggregate('atomId');
  const rollup = bus.rollup();
  const choose = bus.choose(['d0.export.cordis-plugin-group.default', 'd0.export.cordis-plugin-include.Include'], { budget: 10 });
  process.stdout.write(`${JSON.stringify({ stats: bus.stats(), topAgg: agg[0], rollup: { byGrain: rollup.byGrain, total: rollup.total }, chosen: choose.chosen?.id, realloc: bus.reallocateBudget({ total: 10, items: [{ id: 'a', cost: 2, benefit: 0.8 }, { id: 'b', cost: 1, benefit: 0.2 }] }) }, null, 2)}\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(e); process.exitCode = 1; });
}
