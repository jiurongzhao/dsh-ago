#!/usr/bin/env node
/**
 * cognitive-scheduler.mjs — 认知调度器（task-71，v0.2.x）
 *
 * 在 control/aios-kernel.mjs（sys.op.call / sys.loop.run）、
 * control/feedback-bus.mjs（选算子/信用/预算）、control/closed-loop.mjs（replan）
 * 之上，实现「认知架构」最小内核，零修改 vendor/app。核心职责：
 *
 *   - 目标栈（goal/subgoal 压栈/完成/回退）、工作记忆（working set 容量/淘汰）、
 *     注意力（当前 focus 集合/优先级）、预算（tokens/时间/调用数/迭代数）、
 *     策略（UCB / 规则 / LLM 注入）；
 *   - 决策循环状态机：observe→attend→select(operator)→execute→verify→
 *     reflect→update(goals/budget)；
 *   - 集成：executor 默认走注入的 aios-kernel（sys.op.call / sys.loop.run），
 *     选算子/信用/预算走 feedback-bus（bus.choose / bus.submit / bus.reallocateBudget），
 *     replan 可委托 injected closed-loop；executor/verifier/reflector/observer/planner
 *     均可注入；
 *   - 终止：目标达成 / 预算耗尽（tokens|ms|calls|iterations）/ 循环（算子级签名 +
 *     子目标深度）/ 取消（cancelToken / abandon）；
 *   - 产出：history（状态序列）、iterations（结构化每轮记录）、goals/attention/
 *     workingMemory/budget 快照、feedback 快照、flat trace。
 *
 * 参考：SOAR（目标栈 + 算子优先级 + 僵局驱动的子目标）、ACT-R（激活扩散 + 工作
 *   记忆容量 + 产生式选择）、CoALA（模块化记忆/动作空间/决策循环）、AIOS
 *   （智能体 OS 的调度器 + 资源预算）、Reflexion（失败反射重规划）。
 */

import { createHash } from 'node:crypto';

import {
  FeedbackBus,
  createFeedbackBus,
  hashArgs,
  clamp01,
} from './feedback-bus.mjs';
import { normalizeOpNode } from './closed-loop.mjs';

// ---------------------------------------------------------------------------
// 常量：状态 / 终止原因 / 默认预算
// ---------------------------------------------------------------------------
export const STATES = Object.freeze([
  'observe',
  'attend',
  'select',
  'execute',
  'verify',
  'reflect',
  'update',
  'done',
  'budget_exhausted',
  'loop_detected',
  'cancelled',
]);

export const TERMINAL = Object.freeze({
  done: 'goal_achieved',
  budget_exhausted: 'budget_exhausted',
  loop_detected: 'loop_detected',
  cancelled: 'cancelled',
});

export const DEFAULT_BUDGET = Object.freeze({
  maxTokens: null,    // 累计 token 上限（可选）
  maxMs: null,        // 累计耗时上限（可选）
  maxCalls: null,     // 累计算子调用数上限（可选）
  maxIterations: 8,   // 决策循环轮数上限
});

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------
let idSeq = 0;
function genId(prefix) {
  idSeq += 1;
  return `${prefix}-${Date.now().toString(36)}-${idSeq.toString(36)}`;
}

export function goalText(goal) {
  if (goal == null) return '(none)';
  if (typeof goal === 'string') return goal;
  if (typeof goal === 'object') {
    if (typeof goal.goal === 'string') return goal.goal;
    if (typeof goal.text === 'string') return goal.text;
    try { return JSON.stringify(goal); } catch { return String(goal); }
  }
  return String(goal);
}

export function normalizeCandidate(c) {
  if (typeof c === 'string') return { id: c, opId: c, input: {}, cost: 1, priority: 1 };
  if (c == null) return null;
  const opId = c.opId ?? c.op ?? c.operator ?? c.id ?? null;
  return {
    id: c.id ?? opId,
    opId,
    input: c.input ?? {},
    cost: Number.isFinite(c.cost) ? c.cost : 1,
    priority: Number.isFinite(c.priority) ? c.priority : 1,
    domain: c.domain ?? null,
    ...c,
  };
}

/** 算子级签名（用于循环检测）：目标文本 + 算子 + 输入哈希。 */
export function opSignature(activeGoal, opId, input) {
  const g = goalText(activeGoal?.goal);
  const h = hashArgs(input ?? {}) ?? 'null';
  return `${g}|${opId ?? '(none)'}|${h}`;
}

// ---------------------------------------------------------------------------
// GoalStack —— 目标栈（goal/subgoal 压栈/完成/回退）
// ---------------------------------------------------------------------------
export class GoalStack {
  constructor(opts = {}) {
    this.stack = [];
    this.completed = [];
    this.aborted = [];
    this.now = opts.now ?? (() => Date.now());
  }

  push(goal, meta = {}) {
    const top = this.stack[this.stack.length - 1];
    const node = {
      id: genId('goal'),
      goal,
      parentId: meta.parentId ?? top?.id ?? null,
      depth: meta.depth ?? (top ? top.depth + 1 : 0),
      status: 'active',
      meta: meta ?? {},
      ts: this.now(),
      children: [],
    };
    if (node.parentId) {
      const p = this.stack.find((g) => g.id === node.parentId);
      if (p) p.children.push(node.id);
    }
    this.stack.push(node);
    return node;
  }

  peek() { return this.stack[this.stack.length - 1] ?? null; }
  get size() { return this.stack.length; }
  top() { return this.peek(); }
  active() { return this.stack.slice(); }
  get(id) { return this.stack.find((g) => g.id === id) ?? null; }

  pop() {
    const n = this.stack.pop();
    if (n) { n.status = 'aborted'; this.aborted.push(n); }
    return n;
  }

  /** 完成指定目标（含其上所有子目标），标记 achieved 并归档。 */
  complete(id = this.peek()?.id) {
    const idx = this.stack.findIndex((g) => g.id === id);
    if (idx === -1) return [];
    const removed = this.stack.splice(idx);
    for (const g of removed) { g.status = 'achieved'; this.completed.push(g); }
    return removed;
  }

  /** 回退指定目标（含其上所有子目标），标记 aborted 并归档。 */
  rollback(id = this.peek()?.id) {
    const idx = this.stack.findIndex((g) => g.id === id);
    if (idx === -1) return [];
    const removed = this.stack.splice(idx);
    for (const g of removed) { g.status = 'aborted'; this.aborted.push(g); }
    return removed;
  }

  _slim(g) { return { id: g.id, goal: g.goal, parentId: g.parentId, depth: g.depth, status: g.status, meta: g.meta }; }

  snapshot() {
    return {
      active: this.stack.map((g) => this._slim(g)),
      completed: this.completed.map((g) => this._slim(g)),
      aborted: this.aborted.map((g) => this._slim(g)),
      size: this.stack.length,
    };
  }
}

// ---------------------------------------------------------------------------
// WorkingMemory —— 工作记忆（容量 + 激活淘汰）
// ---------------------------------------------------------------------------
export class WorkingMemory {
  constructor(opts = {}) {
    this.capacity = opts.capacity ?? 7;
    this.decay = opts.decay ?? 0.5; // 每次 decayAll 的激活衰减系数
    this.now = opts.now ?? (() => Date.now());
    this._items = new Map();
    this._order = []; // LRU 序（末位 = 最近访问）
  }

  get size() { return this._items.size; }

  _touch(id) {
    this._order = this._order.filter((x) => x !== id);
    this._order.push(id);
  }

  _activation(item) {
    const age = Math.max(0, this.now() - (item.ts ?? this.now()));
    return (item.activation ?? 1) * Math.pow(this.decay, age / 1000);
  }

  _evict() {
    if (this._items.size < this.capacity) return null;
    let worstId = null;
    let worstScore = Infinity;
    for (const [id, it] of this._items) {
      const s = this._activation(it) + (it.priority ?? 0) * 1e-3; // 次要 tie-break
      if (s < worstScore || (s === worstScore && it.ts < (this._items.get(worstId)?.ts ?? 0))) {
        worstScore = s;
        worstId = id;
      }
    }
    if (worstId != null) this.forget(worstId);
    return worstId;
  }

  write(item = {}) {
    const id = item.id ?? genId('wm');
    const existing = this._items.get(id);
    const rec = {
      id,
      content: item.content ?? item.observation ?? null,
      tags: item.tags ?? [],
      priority: Number.isFinite(item.priority) ? item.priority : 0,
      activation: Number.isFinite(item.activation) ? item.activation : 1,
      ts: item.ts ?? this.now(),
      ...(existing ?? {}),
    };
    if (!existing && this._items.size >= this.capacity) this._evict();
    this._items.set(id, rec);
    this._touch(id);
    return rec;
  }

  read() {
    return [...this._order].map((id) => this._items.get(id)).filter(Boolean);
  }

  forget(id) {
    this._items.delete(id);
    this._order = this._order.filter((x) => x !== id);
    return id;
  }

  decayAll() {
    for (const it of this._items.values()) it.activation = (it.activation ?? 1) * this.decay;
    return this._items.size;
  }

  snapshot() {
    return {
      capacity: this.capacity,
      size: this._items.size,
      items: this.read().map((it) => ({ id: it.id, content: it.content, priority: it.priority, activation: it.activation })),
    };
  }
}

// ---------------------------------------------------------------------------
// Attention —— 注意力（focus 集合 + 优先级）
// ---------------------------------------------------------------------------
export class Attention {
  constructor(opts = {}) {
    this.maxFocus = opts.maxFocus ?? 3;
    this._focus = [];
    this._priorities = new Map();
  }

  /** 依 salience×relevance（或显式 priority）打分，保留前 maxFocus。 */
  focus(items = [], ctx = {}) {
    const scored = (items ?? []).map((it) => {
      const salience = Number.isFinite(it.salience) ? it.salience : 1;
      const relevance = Number.isFinite(it.relevance) ? it.relevance : 1;
      const priority = Number.isFinite(it.priority) ? it.priority : salience * relevance;
      return { ...it, priority, score: priority };
    });
    scored.sort((a, b) => (b.score - a.score) || String(a.id ?? '').localeCompare(String(b.id ?? '')));
    this._focus = scored.slice(0, this.maxFocus);
    this._priorities = new Map(this._focus.map((f) => [f.id, f.score]));
    return this._focus;
  }

  current() { return this._focus.slice(); }
  priority(id) { return this._priorities.get(id) ?? 0; }
  reset() { this._focus = []; this._priorities.clear(); }

  snapshot() {
    return { maxFocus: this.maxFocus, focus: this._focus.map((f) => ({ id: f.id, priority: f.priority })), priorities: { ...Object.fromEntries(this._priorities) } };
  }
}

// ---------------------------------------------------------------------------
// Budget —— 预算（tokens / ms / calls / iterations）
// ---------------------------------------------------------------------------
export class Budget {
  constructor(opts = {}) {
    this.maxTokens = opts.maxTokens ?? null;
    this.maxMs = opts.maxMs ?? null;
    this.maxCalls = opts.maxCalls ?? null;
    this.maxIterations = opts.maxIterations ?? 8;
    this.now = opts.now ?? (() => Date.now());
    this.spent = { tokens: 0, ms: 0, calls: 0, iterations: 0 };
  }

  spend({ tokens = 0, ms = 0, calls = 0, iterations = 0 } = {}) {
    this.spent.tokens += tokens;
    this.spent.ms += ms;
    this.spent.calls += calls;
    this.spent.iterations += iterations;
    return { ...this.spent };
  }

  exhausted() {
    if (this.maxTokens != null && this.spent.tokens >= this.maxTokens) return true;
    if (this.maxMs != null && this.spent.ms >= this.maxMs) return true;
    if (this.maxCalls != null && this.spent.calls >= this.maxCalls) return true;
    if (this.maxIterations != null && this.spent.iterations >= this.maxIterations) return true;
    return false;
  }

  reason() {
    const parts = [];
    if (this.maxTokens != null && this.spent.tokens >= this.maxTokens) parts.push(`tokens ${this.spent.tokens}>=${this.maxTokens}`);
    if (this.maxMs != null && this.spent.ms >= this.maxMs) parts.push(`ms ${this.spent.ms}>=${this.maxMs}`);
    if (this.maxCalls != null && this.spent.calls >= this.maxCalls) parts.push(`calls ${this.spent.calls}>=${this.maxCalls}`);
    if (this.maxIterations != null && this.spent.iterations >= this.maxIterations) parts.push(`iterations ${this.spent.iterations}>=${this.maxIterations}`);
    return `budget exhausted: ${parts.join('; ') || 'unknown'}`;
  }

  remaining() {
    const r = (cap, spent) => (cap == null ? null : Math.max(0, cap - spent));
    return { tokens: r(this.maxTokens, this.spent.tokens), ms: r(this.maxMs, this.spent.ms), calls: r(this.maxCalls, this.spent.calls), iterations: r(this.maxIterations, this.spent.iterations) };
  }

  snapshot() {
    return { maxTokens: this.maxTokens, maxMs: this.maxMs, maxCalls: this.maxCalls, maxIterations: this.maxIterations, spent: { ...this.spent }, remaining: this.remaining() };
  }
}

// ---------------------------------------------------------------------------
// 默认 观察 / 校验 / 反思 / 规则选择（均可注入覆盖）
// ---------------------------------------------------------------------------
export function defaultObserver(goal, ctx = {}) {
  const g = goal;
  if (g && typeof g === 'object' && Array.isArray(g.observations)) {
    return { items: g.observations.map((o, i) => (typeof o === 'string' ? { id: `obs-${i}`, content: o } : o)) };
  }
  if (g && typeof g === 'object' && Array.isArray(g.operators)) {
    return { items: g.operators.map((op, i) => ({ id: `op-${i}`, content: goalText(op), priority: 1 })) };
  }
  return { items: [], text: goalText(goal) };
}

export function defaultVerifier(goal, result, ctx = {}) {
  const ok = result?.status === 'ok';
  return { pass: ok, score: ok ? 1 : 0, reason: ok ? 'operator succeeded' : (result?.error ?? 'operator failed'), checks: 1 };
}

export function defaultReflector(failure, goal, result, ctx = {}) {
  const failedOp = result?.opId ?? null;
  return {
    hypothesis: `operator ${failedOp ?? '(unknown)'} failed`,
    avoid: failedOp ? [failedOp] : [],
    replan: true,
    rollback: false,
    abandon: false,
    subgoals: [],
  };
}

export function defaultRuleSelect(cands, ctx = {}) {
  const avoid = new Set(ctx.avoid ?? []);
  let pool = (cands ?? []).filter((c) => !avoid.has(c.id) && !avoid.has(c.opId) && !avoid.has(c.op));
  if (!pool.length) pool = (cands ?? []).slice();
  const signals = ctx.signals ?? new Map();
  const scored = pool.map((c) => ({ ...c, _signal: signals.get(c.opId ?? c.id) ?? 0 }));
  scored.sort((a, b) =>
    ((b.priority ?? 0) - (a.priority ?? 0))
    || ((a.cost ?? 1) - (b.cost ?? 1))
    || (b._signal - a._signal)
    || String(a.id).localeCompare(String(b.id)));
  return scored[0] ?? null;
}

// ---------------------------------------------------------------------------
// CognitiveScheduler
// ---------------------------------------------------------------------------
export class CognitiveScheduler {
  constructor(opts = {}) {
    this.bus = opts.bus ?? createFeedbackBus({ jsonlPath: null });
    this.kernel = opts.kernel ?? null;        // 鸭子类型：需含 syscall.call（sys.op.call / sys.loop.run）
    this.closedLoop = opts.closedLoop ?? null; // 鸭子类型：需含 run(goal, opts)（replan 委托）
    this.executor = opts.executor ?? this._defaultExecutor.bind(this);
    this.verifier = opts.verifier ?? defaultVerifier;
    this.reflector = opts.reflector ?? defaultReflector;
    this.observer = opts.observer ?? defaultObserver;
    this.strategy = opts.strategy ?? 'ucb';    // 'ucb' | 'rule' | 'llm' | function
    this.ruleSelect = opts.ruleSelect ?? defaultRuleSelect;
    this.llmSelect = opts.llmSelect ?? null;   // LLM 注入：async (candidates, ctx) => candidate
    this.delegateReplan = opts.delegateReplan === true; // replan 是否委托 closedLoop
    this.loopThreshold = opts.loopThreshold ?? 3;
    this.maxSubgoalDepth = opts.maxSubgoalDepth ?? 3;
    this.tokenCost = opts.tokenCost ?? (() => 0);
    this.sessionId = opts.sessionId ?? 'cognitive';
    this.now = opts.now ?? (() => Date.now());

    this.budgetCfg = { ...DEFAULT_BUDGET, ...(opts.budget ?? {}) };
    this.goalOpts = opts.goals ?? {};
    this.wmOpts = opts.workingMemory ?? {};
    this.attentionOpts = opts.attention ?? {};

    // 每次 run 重建的活状态（便于复用 + 测试观察）
    this.goals = new GoalStack(this.goalOpts);
    this.wm = new WorkingMemory(this.wmOpts);
    this.attention = new Attention(this.attentionOpts);
    this.budget = new Budget({ ...this.budgetCfg, now: this.now });
    this.refineCount = 0;
  }

  async _defaultExecutor(opId, input, ctx = {}) {
    if (this.kernel && typeof this.kernel.syscall?.call === 'function') {
      const node = await this.kernel.syscall.call('sys.op.call', opId, input ?? {}, ctx);
      return normalizeOpNode(node);
    }
    if (this.kernel && typeof this.kernel.run === 'function') {
      return normalizeOpNode(await this.kernel.run([{ op: opId, input: input ?? {} }], ctx));
    }
    // 无 kernel：安全 echo（仅演示；真实运行应注入 executor 或 kernel）。
    return { opId, status: 'ok', code: 'OK', result: input ?? {}, cost: { tokens: 0, ms: 0 }, durationMs: 0, children: [] };
  }

  // ---- 反馈读接口 ---------------------------------------------------------
  feedbackSnapshot() {
    return {
      aggregates: this.bus.aggregate('opId'),
      attribution: this.bus.failureAttribution(),
    };
  }

  // ---- 算子选择（UCB / 规则 / LLM 注入） ---------------------------------
  async selectOperator(candidates, opts = {}) {
    return this._select(candidates, opts);
  }

  async _select(candidates, ctx = {}) {
    const strategy = ctx.strategy ?? this.strategy;
    const cands = (candidates ?? []).map(normalizeCandidate).filter(Boolean);
    if (!cands.length) return { chosen: null, candidates: [], strategy: 'none' };

    if (typeof strategy === 'function') {
      const chosen = await strategy(cands, ctx);
      return { chosen: normalizeCandidate(chosen) ?? chosen ?? null, candidates: cands, strategy: 'injected' };
    }
    if (strategy === 'llm') {
      if (typeof this.llmSelect !== 'function') throw new Error('llm strategy requires llmSelect');
      const chosen = await this.llmSelect(cands, ctx);
      return { chosen: normalizeCandidate(chosen) ?? chosen ?? null, candidates: cands, strategy: 'llm' };
    }

    const avoid = new Set(ctx.avoid ?? []);
    let pool = cands.filter((c) => !avoid.has(c.id) && !avoid.has(c.opId) && !avoid.has(c.op));
    if (!pool.length) pool = cands;

    if (strategy === 'rule') {
      const signals = new Map(this.bus.aggregate('opId').map((r) => [r.key, r.avgSignal]));
      const chosen = this.ruleSelect(pool, { ...ctx, signals });
      return { chosen: normalizeCandidate(chosen) ?? chosen ?? null, candidates: cands, strategy: 'rule' };
    }

    // 默认 UCB1（经 feedback-bus.choose）
    const sel = this.bus.choose(pool, {
      level: 'op',
      budget: ctx.remainingTokens ?? null,
      strategy: this.bus.strategy === 'epsilon' ? 'epsilon' : 'ucb1',
    });
    return { chosen: sel.chosen ?? null, candidates: sel.candidates, strategy: 'ucb', ...sel };
  }

  // ---- 预算分配（边际收益/成本，经 feedback-bus.reallocateBudget） ---------
  allocateBudget(opts = {}) {
    return this.bus.reallocateBudget(opts);
  }

  // ---- 候选来源 -----------------------------------------------------------
  _candidates(activeGoal, focus, opts) {
    if (Array.isArray(opts?.operators) && opts.operators.length) return opts.operators;
    if (Array.isArray(opts?.candidates) && opts.candidates.length) return opts.candidates;
    const g = activeGoal?.goal;
    if (g && typeof g === 'object') {
      if (Array.isArray(g.operators) && g.operators.length) return g.operators;
      if (Array.isArray(g.candidates) && g.candidates.length) return g.candidates;
    }
    if (Array.isArray(activeGoal?.meta?.operators) && activeGoal.meta.operators.length) return activeGoal.meta.operators;
    const fromFocus = (focus ?? [])
      .filter((it) => it?.op || it?.opId || it?.operator)
      .map((it) => ({ id: it.op ?? it.opId ?? it.operator, opId: it.op ?? it.opId ?? it.operator, input: it.input ?? {}, priority: it.priority ?? 1 }));
    return fromFocus;
  }

  // ---- replan（closed-loop 委托 / 子目标分解 / 原地精化） -------------------
  async _replan(activeGoal, reflection, ctx = {}) {
    if (this.closedLoop && (reflection?.delegate === true || this.delegateReplan === true)) {
      const subSteps = (reflection?.subgoals ?? []).map((s) => ({ op: s?.op ?? s?.opId, input: s?.input ?? {} }));
      const planner = () => ({
        goal: activeGoal?.goal,
        steps: subSteps.length ? subSteps : [{ op: 'tool.bash', input: { command: `echo replan ${goalText(activeGoal?.goal)}` } }],
      });
      const res = await this.closedLoop.run(activeGoal?.goal, { planner, sessionId: ctx.sessionId, planId: ctx.planId, cancelToken: ctx.cancelToken });
      return { kind: 'delegated', state: res?.state, success: res?.success };
    }

    const avoid = [...new Set([...(activeGoal?.meta?.avoid ?? []), ...(reflection?.avoid ?? [])])];
    if (Array.isArray(reflection?.subgoals) && reflection.subgoals.length) {
      const pushed = reflection.subgoals.map((s) => this.goals.push(s?.goal ?? s, {
        parentId: activeGoal?.id,
        avoid: [...avoid, ...(s?.avoid ?? [])],
        operators: s?.operators,
      }));
      return { kind: 'decompose', pushed: pushed.map((p) => p.id), avoid };
    }

    // 原地精化：同一目标避开失败算子重试（不改目标栈，仅更新 meta.avoid）
    if (activeGoal) activeGoal.meta = { ...(activeGoal.meta ?? {}), avoid };
    this.refineCount += 1;
    return { kind: 'refine', avoid, goal: activeGoal?.id ?? null };
  }

  // ---- 主循环（状态机 observe→attend→select→execute→verify→reflect→update）
  async run(goal, opts = {}) {
    const observer = opts.observer ?? this.observer;
    const executor = opts.executor ?? this.executor;
    const verifier = opts.verifier ?? this.verifier;
    const reflector = opts.reflector ?? this.reflector;
    const strategy = opts.strategy ?? this.strategy;
    const budgetCfg = { ...this.budgetCfg, ...(opts.budget ?? {}) };
    const cancelToken = opts.cancelToken ?? null;
    const sessionId = opts.sessionId ?? this.sessionId;
    const planId = opts.planId ?? `cog-${Date.now().toString(36)}`;

    // 每次 run 重建活状态
    this.goals = new GoalStack(this.goalOpts);
    this.wm = new WorkingMemory(this.wmOpts);
    this.attention = new Attention(this.attentionOpts);
    this.budget = new Budget({ ...budgetCfg, now: this.now });
    this.refineCount = 0;
    this.goals.push(goal);

    const history = [];
    const iterations = [];
    const trace = [];
    const opSigCount = new Map();

    let state = 'observe';
    let stop = false;
    let reason = '';
    let success = false;
    let iterationIndex = -1;
    let iteration = null;
    let lastObservation = null;
    let lastChosen = null;
    let lastResult = null;
    let lastVerdict = null;

    const stepTrace = (st, opId, status) => trace.push({ state: st, opId: opId ?? null, status: status ?? 'ok', ts: new Date().toISOString() });

    const terminate = (st, r) => { state = st; reason = r; stop = true; };

    const beginIteration = () => {
      if (cancelToken?.cancelled) { terminate('cancelled', 'cancelToken cancelled'); return false; }
      if (this.budget.exhausted()) { terminate('budget_exhausted', this.budget.reason()); return false; }
      iterationIndex += 1;
      this.budget.spend({ iterations: 1 });
      const active = this.goals.peek();
      const iterUnit = this.bus.submit({ opId: 'cognitive.iteration', sessionId, planId, status: 'partial', score: null, cost: { tokens: 0, ms: 0 } });
      iteration = {
        index: iterationIndex,
        goalId: active?.id ?? null,
        goal: active?.goal ?? null,
        feedbackParentId: iterUnit.id,
        observed: 0,
        attention: [],
        selected: null,
        chosen: null,
        result: null,
        verdict: null,
        reflection: null,
        completed: [],
        replan: null,
        cost: { tokens: 0, ms: 0, calls: 0 },
        status: 'running',
      };
      iterations.push(iteration);
      return true;
    };

    while (!stop) {
      // ---- observe --------------------------------------------------------
      if (state === 'observe') {
        if (!beginIteration()) break;
        const active = this.goals.peek();
        if (!active) { terminate('done', 'goal_achieved: goal stack empty'); break; }
        history.push('observe');
        const obs = await observer(active.goal, { goal: active, wm: this.wm.read(), attention: this.attention.current(), feedback: this.feedbackSnapshot(), budget: this.budget.snapshot(), iteration: iterationIndex });
        const items = Array.isArray(obs) ? obs : (obs?.items ?? []);
        for (const it of items) this.wm.write(it);
        lastObservation = items;
        iteration.observed = items.length;
        stepTrace('observe', null, 'ok');
        state = 'attend';
        continue;
      }

      // ---- attend ---------------------------------------------------------
      if (state === 'attend') {
        history.push('attend');
        const active = this.goals.peek();
        this.attention.focus(lastObservation ?? this.wm.read(), { goal: active?.goal });
        iteration.attention = this.attention.current().map((f) => f.id);
        stepTrace('attend', null, 'ok');
        state = 'select';
        continue;
      }

      // ---- select ---------------------------------------------------------
      if (state === 'select') {
        history.push('select');
        const active = this.goals.peek();
        const avoid = [...(active?.meta?.avoid ?? []), ...(opts?.avoid ?? [])];
        const candidates = this._candidates(active, this.attention.current(), opts);
        const sel = await this._select(candidates, {
          goal: active,
          avoid,
          remainingTokens: this.budget.remaining().tokens,
          strategy,
        });
        const chosen = sel.chosen ?? null;
        lastChosen = chosen;
        iteration.selected = chosen;
        iteration.chosen = chosen?.id ?? chosen?.opId ?? chosen?.atomId ?? chosen ?? null;

        if (iteration.chosen == null) { terminate('cancelled', 'no operator available'); break; }

        // 算子级循环检测：同目标 + 同算子 + 同输入 重复 ≥ 阈值 → 循环
        const sig = opSignature(active, iteration.chosen, chosen?.input);
        const n = (opSigCount.get(sig) ?? 0) + 1;
        opSigCount.set(sig, n);
        if (n >= this.loopThreshold) { terminate('loop_detected', `operator loop: ${sig} repeated ${n} times`); break; }

        stepTrace('select', iteration.chosen, 'ok');
        state = 'execute';
        continue;
      }

      // ---- execute --------------------------------------------------------
      if (state === 'execute') {
        history.push('execute');
        const active = this.goals.peek();
        const opId = iteration.chosen;
        const input = lastChosen?.input ?? {};
        const t0 = this.now();
        let node;
        try {
          node = normalizeOpNode(await executor(opId, input, {
            goal: active,
            sessionId,
            planId,
            cancelToken,
            budget: this.budget.snapshot(),
            iteration: iterationIndex,
          }));
        } catch (e) {
          node = { opId, status: 'error', code: e?.code ?? 'EXECUTOR_FAILED', result: null, error: e?.message ?? String(e), cost: { tokens: 0, ms: this.now() - t0 }, durationMs: this.now() - t0, children: [] };
        }
        const estTokens = Number.isFinite(this.tokenCost(opId, input)) ? this.tokenCost(opId, input) : 0;
        const cost = { tokens: (node.cost?.tokens ?? 0) + estTokens, ms: node.durationMs ?? node.cost?.ms ?? (this.now() - t0) };
        node.cost = cost;
        this.budget.spend({ tokens: cost.tokens, ms: cost.ms, calls: 1 });

        const status = node.status === 'ok' ? 'ok' : 'fail';
        this.bus.submit({ opId, parentId: iteration.feedbackParentId ?? null, sessionId, planId, status, score: status === 'ok' ? 1 : 0, cost, errorType: node.error ?? (status === 'fail' ? 'execution_failed' : null) });

        iteration.cost = cost;
        iteration.result = node;
        lastResult = node;
        stepTrace('execute', opId, status);

        if (node.status === 'loop') { terminate('loop_detected', `operator loop on ${opId}`); break; }
        if (node.status === 'cancelled') { terminate('cancelled', 'operator cancelled'); break; }
        state = 'verify';
        continue;
      }

      // ---- verify ---------------------------------------------------------
      if (state === 'verify') {
        history.push('verify');
        const active = this.goals.peek();
        const verdict = await verifier(active?.goal, lastResult, { goal: active, budget: this.budget.snapshot(), feedback: this.feedbackSnapshot() });
        const pass = !!verdict?.pass;
        const score = clamp01(verdict?.score ?? (pass ? 1 : 0));
        iteration.verdict = { pass, score, reason: verdict?.reason ?? 'no verdict' };
        lastVerdict = iteration.verdict;
        this.bus.submit({ opId: 'cognitive.verify', parentId: iteration.feedbackParentId ?? null, sessionId, planId, status: pass ? 'ok' : 'fail', score, cost: { tokens: 0, ms: 0 }, errorType: pass ? null : 'verify_failed' });
        stepTrace('verify', null, pass ? 'ok' : 'fail');

        if (pass) {
          const completed = this.goals.complete(active?.id);
          iteration.completed = completed.map((g) => g.goal);
          iteration.status = 'success';
          state = 'update';
        } else {
          iteration.status = 'verify_fail';
          state = 'reflect';
        }
        continue;
      }

      // ---- reflect（fail 路径） -------------------------------------------
      if (state === 'reflect') {
        history.push('reflect');
        const active = this.goals.peek();
        const failure = this.feedbackSnapshot();
        const reflection = await reflector(
          { attribution: failure.attribution, result: lastResult, verdict: lastVerdict },
          active?.goal,
          lastResult,
          { goal: active, feedback: failure, budget: this.budget.snapshot(), iteration: iterationIndex },
        );
        iteration.reflection = reflection;
        this.bus.submit({ opId: 'cognitive.reflect', parentId: iteration.feedbackParentId ?? null, sessionId, planId, status: 'fail', score: 0, cost: { tokens: 0, ms: 0 }, errorType: 'reflect' });
        stepTrace('reflect', null, 'fail');

        if (reflection?.abandon) { terminate('cancelled', 'goal abandoned after reflection'); break; }
        if (reflection?.rollback) {
          const removed = this.goals.rollback(active?.id);
          iteration.rolledBack = removed.map((g) => g.goal);
          if (this.goals.size === 0) { terminate('cancelled', 'no goal left after rollback'); break; }
          state = 'update';
          continue;
        }

        // 子目标深度保护（防无限分解）
        if ((active?.depth ?? 0) >= this.maxSubgoalDepth && Array.isArray(reflection?.subgoals) && reflection.subgoals.length) {
          terminate('loop_detected', `subgoal depth ${active?.depth} >= ${this.maxSubgoalDepth}`);
          break;
        }

        iteration.replan = await this._replan(active, reflection, { sessionId, planId, cancelToken });
        state = 'update';
        continue;
      }

      // ---- update（记忆衰减 / 注意力复位 / 预算 / 终止判定） ---------------
      if (state === 'update') {
        history.push('update');
        this.wm.decayAll();
        this.attention.reset();
        stepTrace('update', null, 'ok');

        if (this.goals.size === 0) { terminate('done', 'goal_achieved'); break; }
        if (cancelToken?.cancelled) { terminate('cancelled', 'cancelToken cancelled'); break; }
        if (this.budget.exhausted()) { terminate('budget_exhausted', this.budget.reason()); break; }
        lastObservation = null;
        state = 'observe';
        continue;
      }

      // 未知状态：安全终止
      terminate('cancelled', `unknown state ${state}`);
      break;
    }

    success = (state === 'done');

    return {
      goal,
      sessionId,
      planId,
      state,
      reason,
      success,
      history,
      iterations,
      goals: this.goals.snapshot(),
      attention: this.attention.snapshot(),
      workingMemory: this.wm.snapshot(),
      budget: this.budget.snapshot(),
      feedback: this.feedbackSnapshot(),
      trace,
      stats: this.stats(),
    };
  }

  stats() {
    return {
      goals: this.goals.snapshot(),
      attention: this.attention.snapshot(),
      workingMemory: this.wm.snapshot(),
      budget: this.budget.snapshot(),
      bus: this.bus.stats(),
      refineCount: this.refineCount,
      strategy: this.strategy,
    };
  }
}

export function createCognitiveScheduler(opts = {}) { return new CognitiveScheduler(opts); }

export default CognitiveScheduler;

// ---------------------------------------------------------------------------
// 直接运行：注入 executor 跑一次 demo（失败→reflect→replan→成功）
// ---------------------------------------------------------------------------
async function main() {
  const calls = [];
  const sched = new CognitiveScheduler({
    bus: createFeedbackBus({ jsonlPath: null }),
    strategy: 'rule',
    executor: async (opId) => {
      calls.push(opId);
      if (opId === 'bad.op') return { opId, status: 'fail', code: 'X', error: 'boom', cost: { tokens: 2, ms: 1 }, durationMs: 1, children: [] };
      return { opId, status: 'ok', code: 'OK', result: { ok: true }, cost: { tokens: 2, ms: 1 }, durationMs: 1, children: [] };
    },
  });
  const res = await sched.run({ goal: 'demo', operators: ['bad.op', 'good.op'] }, {});
  process.stdout.write(`${JSON.stringify({ state: res.state, reason: res.reason, success: res.success, history: res.history, calls, iterations: res.iterations.length, goals: res.goals, budget: res.budget, feedbackAgg: res.feedback.aggregates.map((a) => ({ key: a.key, avgSignal: a.avgSignal, calls: a.calls })) }, null, 2)}\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(e); process.exitCode = 1; });
}
