#!/usr/bin/env node
/**
 * closed-loop.mjs — 反馈驱动闭环调度器（task-58）
 *
 * 在 control/operator-runtime.mjs（算子 IR 调度器）与 control/feedback-bus.mjs
 * （原子级反馈总线）之上，实现「计划 → 执行 → 校验 → 反思 → 重计划」的闭环状态机，
 * 零修改 vendor/app。核心职责：
 *
 *   1. 状态机 plan→execute→verify→(fail→reflect→replan | success→memory.write→learn)；
 *   2. 反馈接入：submit 结果到 FeedbackBus、读 aggregate 聚合分数、按 UCB/边际收益
 *      选算子（bus.choose）、按边际收益/成本做预算再分配（bus.reallocateBudget）、
 *      用失败归因（bus.failureAttribution）驱动 replan；
 *   3. 终止：目标达成（verify pass）/ 预算耗尽（tokens|ms）/ 最大迭代 / 循环检测
 *      （算子级 loop 状态 + 计划级 planHash 重复）/ 取消（cancelToken）；
 *   4. 每一步调用可注入的 operator 执行器（默认接 operator-runtime.call）；产出
 *      结构化调用树（iteration → plan/step/verify/reflect/replan/memory/learn，
 *      每步再挂算子子调用）。
 *
 * 参考：Reflexion（口头自反记忆 + 失败归因驱动重试）、PRM（过程奖励 / 信用分配）、
 *      CoALA（模块化认知架构：记忆/动作空间/决策）、AIOS（智能体 OS 的调度器 +
 *      记忆 + 资源预算）。
 */

import { createHash } from 'node:crypto';
import {
  FeedbackBus,
  createFeedbackBus,
} from './feedback-bus.mjs';
import {
  loadRegistry,
  createRuntime,
  REGISTRY_PATH,
} from './operator-runtime.mjs';

// ---------------------------------------------------------------------------
// 状态 / 终止原因
// ---------------------------------------------------------------------------
export const STATES = Object.freeze([
  'plan',
  'execute',
  'verify',
  'reflect',
  'replan',
  'memory.write',
  'learn',
  'done',
  'budget_exhausted',
  'max_iterations',
  'loop_detected',
  'cancelled',
]);

export const TERMINAL = Object.freeze({
  done: 'goal_achieved',
  budget_exhausted: 'budget_exhausted',
  max_iterations: 'max_iterations',
  loop_detected: 'loop_detected',
  cancelled: 'cancelled',
});

export const DEFAULT_BUDGET = Object.freeze({
  maxIterations: 8,
  maxTokens: null, // 可选：累计 token 上限
  maxMs: null,     // 可选：累计耗时上限
});

export const clamp01 = (v) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : null);

// ---------------------------------------------------------------------------
// 确定性序列化 + planHash（计划级循环检测依据）
// ---------------------------------------------------------------------------
function stableStringify(v) {
  if (v === undefined) return 'undefined';
  if (v === null) return 'null';
  const t = typeof v;
  if (t === 'string') return JSON.stringify(v);
  if (t === 'number' || t === 'boolean' || t === 'bigint') return String(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (t === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
  }
  return String(v);
}

export function hashPlan(steps) {
  const s = stableStringify((steps ?? []).map((st) => ({ op: st?.op, input: st?.input })));
  return createHash('sha256').update(s).digest('hex').slice(0, 16);
}

// ---------------------------------------------------------------------------
// 算子结果归一化（executor / operator-runtime 均映射到统一 shape）
// ---------------------------------------------------------------------------
export function normalizeOpNode(node, depth = 0) {
  if (node == null) return { opId: null, status: 'error', code: 'NULL_RESULT', result: null, error: null, cost: { tokens: 0, ms: 0 }, durationMs: 0, children: [], depth };
  const children = Array.isArray(node.children)
    ? node.children.map((c) => normalizeOpNode(c, depth + 1))
    : [];
  const cost = node.cost ?? {};
  return {
    opId: node.opId ?? null,
    status: node.status ?? (node.code === 'OK' ? 'ok' : 'error'),
    code: node.code ?? null,
    result: node.result ?? null,
    error: node.error ?? null,
    cost: {
      tokens: Number.isFinite(cost.tokens) ? cost.tokens : 0,
      ms: Number.isFinite(cost.ms) ? cost.ms : 0,
    },
    durationMs: Number.isFinite(node.durationMs) ? node.durationMs : 0,
    trace: node.trace ?? null,
    children,
    depth,
  };
}

// ---------------------------------------------------------------------------
// 默认 operator 执行器：接 operator-runtime.call
// ---------------------------------------------------------------------------
export function createOperatorRuntime(opts = {}) {
  const registry = opts.registry ?? loadRegistry(opts.registryPath ?? REGISTRY_PATH);
  return createRuntime(registry, {
    traceFile: opts.traceFile ?? null,
    handlers: opts.handlers ?? {},
    now: opts.now,
    enforceCanCall: opts.enforceCanCall === true,
  });
}

function defaultExecutor(runtime) {
  const rt = runtime ?? createOperatorRuntime({});
  return async (opId, input, ctx = {}) => {
    const budget = ctx.runtimeBudget ?? { maxDepth: 4, maxCalls: 24 };
    const node = await rt.call(opId, input ?? {}, { budget, cancelToken: ctx.cancelToken });
    return normalizeOpNode(node);
  };
}

// ---------------------------------------------------------------------------
// 默认 规划 / 校验 / 反思 / 学习 / 记忆（均可注入覆盖）
// ---------------------------------------------------------------------------
export function defaultPlanner(goal, ctx = {}) {
  const reflection = ctx.reflection ?? null;
  // 反思若给出「应避开的失败算子」，用安全回退步骤替换之（演示 replan 语义）。
  const avoid = reflection?.avoid ?? [];
  const fallback = reflection?.fallback ?? { op: 'tool.bash', input: { command: 'echo recovered' } };
  const steps = avoid.length
    ? [{ ...fallback }]
    : [{ op: 'tool.bash', input: { command: `echo ${typeof goal === 'string' ? goal : 'goal'}` } }];
  return {
    goal,
    why: reflection ? `replan（规避失败算子 ${avoid.join(', ')}）` : 'default closed-loop plan: single bash echo step',
    steps,
  };
}

export function defaultVerifier(goal, results) {
  const ok = results.length > 0 && results.every((r) => r?.status === 'ok');
  return {
    pass: ok,
    score: ok ? 1 : 0,
    reason: ok ? 'all steps ok' : 'some step failed',
    checks: results.length,
    goal,
  };
}

export function defaultReflector(failure, plan, results) {
  const failedOps = results.filter((r) => r?.status !== 'ok').map((r) => r?.opId).filter(Boolean);
  const attribution = failure?.attribution ?? [];
  return {
    failure: attribution.slice(0, 3),
    hypothesis: `步骤失败：${failedOps.join(', ') || '(unknown)'}`,
    avoid: [...new Set(failedOps)],
    retry: true,
  };
}

export function defaultLearner(plan, results, feedback) {
  const top = (feedback?.aggregates ?? []).slice(0, 3).map((a) => ({ opId: a.key, avgSignal: a.avgSignal, calls: a.calls }));
  return { lessons: top, updated: top.length > 0 };
}

export function createMemory() {
  const entries = [];
  return {
    write(entry) {
      const rec = { ts: new Date().toISOString(), ...entry };
      entries.push(rec);
      return rec;
    },
    read(filter = {}) {
      return entries.filter((e) => Object.entries(filter).every(([k, v]) => e[k] === v));
    },
    all() { return entries.slice(); },
    get size() { return entries.length; },
  };
}

// ---------------------------------------------------------------------------
// 调用树节点（结构化产物）
// ---------------------------------------------------------------------------
let nodeSeq = 0;
function newNode(kind, fields = {}) {
  nodeSeq += 1;
  return {
    id: `cl-${Date.now().toString(36)}-${nodeSeq.toString(36)}`,
    kind,
    opId: fields.opId ?? null,
    status: fields.status ?? 'ok',
    score: clamp01(fields.score),
    cost: fields.cost ?? { tokens: 0, ms: 0 },
    durationMs: fields.durationMs ?? 0,
    depth: fields.depth ?? 0,
    parent: fields.parent ?? null,
    children: [],
    ts: new Date().toISOString(),
    meta: fields.meta ?? null,
  };
}

// ---------------------------------------------------------------------------
// ClosedLoop
// ---------------------------------------------------------------------------
export class ClosedLoop {
  constructor(opts = {}) {
    this.bus = opts.bus ?? createFeedbackBus({ jsonlPath: null });
    this.runtime = opts.runtime ?? (opts.executor ? null : createOperatorRuntime({}));
    this.executor = opts.executor ?? defaultExecutor(this.runtime);
    this.planner = opts.planner ?? defaultPlanner;
    this.verifier = opts.verifier ?? defaultVerifier;
    this.reflector = opts.reflector ?? defaultReflector;
    this.learner = opts.learner ?? defaultLearner;
    this.memory = opts.memory ?? createMemory();
    this.budget = { ...DEFAULT_BUDGET, ...(opts.budget ?? {}) };
    this.sessionId = opts.sessionId ?? 'closed-loop';
    this.now = opts.now ?? (() => Date.now());
    this.tokenCost = opts.tokenCost ?? (() => 0); // 算子 token 估计（默认 0，注入后可做 token 预算）
    this.planId = opts.planId ?? null;
  }

  // ---- 反馈读接口 ---------------------------------------------------------
  feedbackSnapshot() {
    return {
      aggregates: this.bus.aggregate('opId'),
      attribution: this.bus.failureAttribution(),
    };
  }

  // ---- 算子选择（UCB / 边际收益，经 bus.choose） --------------------------
  selectOperator(candidates, opts = {}) {
    return this.bus.choose(candidates, { level: 'op', ...opts });
  }

  // ---- 预算再分配（边际收益/成本，经 bus.reallocateBudget） ---------------
  reallocateOperatorBudget(opts = {}) {
    const aggregates = this.bus.aggregate('opId');
    const byKey = new Map(aggregates.map((a) => [a.key, a]));
    const items = (opts.items ?? []).map((it) => {
      const agg = byKey.get(it.id) ?? null;
      const cost = Number.isFinite(it.cost)
        ? it.cost
        : ((agg?.avgCost?.ms ?? 0) > 0 ? agg.avgCost.ms : 1); // 无成本观测时回退 1
      const benefit = Number.isFinite(it.benefit)
        ? it.benefit
        : (agg?.avgScore ?? agg?.avgSignal ?? 0);
      return { id: it.id, cost, benefit };
    });
    return this.bus.reallocateBudget({ ...opts, items });
  }

  // ---- 主循环（状态机） ---------------------------------------------------
  async run(goal, opts = {}) {
    const planner = opts.planner ?? this.planner;
    const verifier = opts.verifier ?? this.verifier;
    const reflector = opts.reflector ?? this.reflector;
    const learner = opts.learner ?? this.learner;
    const executor = opts.executor ?? this.executor;
    const memory = opts.memory ?? this.memory;
    const budget = { ...this.budget, ...(opts.budget ?? {}) };
    const cancelToken = opts.cancelToken ?? null;
    const sessionId = opts.sessionId ?? this.sessionId;
    const planId = opts.planId ?? this.planId ?? `plan-${Date.now().toString(36)}`;

    const spent = { tokens: 0, ms: 0 };
    const seenPlans = new Set();
    const iterations = [];
    const history = [];
    const root = newNode('root', { opId: 'closed-loop', status: 'running', depth: 0 });
    const tree = [root];

    const push = (kind, fields, parent) => {
      const n = newNode(kind, { depth: (parent?.depth ?? 0) + 1, parent: parent?.id ?? null, ...fields });
      (parent ?? root).children.push(n);
      tree.push(n);
      return n;
    };

    const submit = (opId, status, score, parentUnitId, cost, extra = {}) => this.bus.submit({
      opId,
      parentId: parentUnitId ?? null,
      sessionId,
      planId,
      status,
      score,
      cost: cost ?? { tokens: 0, ms: 0 },
      ...extra,
    });

    let state = 'plan';
    let reason = '';
    let finalSuccess = false;
    let stop = false;
    const terminate = (st, r) => {
      state = st;
      reason = r;
      if (st !== 'done') history.push(st);
      stop = true;
      root.status = st;
      root.meta = { reason: r };
    };

    let iterationIndex = -1;
    let currentIterNode = null;
    let currentIter = null;
    let currentPlan = null;
    let currentReflection = null;

    const beginIteration = () => {
      if (iterationIndex + 1 >= budget.maxIterations) { terminate('max_iterations', `reached maxIterations=${budget.maxIterations}`); return false; }
      if (cancelToken?.cancelled) { terminate('cancelled', 'cancelToken cancelled'); return false; }
      if (this._budgetExhausted(spent, budget)) { terminate('budget_exhausted', this._budgetReason(spent, budget)); return false; }
      iterationIndex += 1;
      currentIterNode = push('iteration', { opId: 'closed-loop.iteration', status: 'running' }, root);
      currentIter = {
        index: iterationIndex,
        planHash: null,
        status: 'running',
        steps: [],
        verify: null,
        reflect: null,
        replan: null,
        memory: null,
        learn: null,
      };
      submit('closed-loop.iteration', 'partial', null, null, { tokens: 0, ms: 0 });
      return true;
    };

    while (!stop) {
      // ---- plan（仅首个尝试；replan 产生的计划直接进入 execute） ----------
      if (state === 'plan') {
        if (!beginIteration()) break;
        history.push('plan');
        const planCtx = {
          goal,
          reflection: currentReflection,
          feedback: this.feedbackSnapshot(),
          budget: { ...budget, spent: { ...spent } },
          iteration: iterationIndex,
        };
        const plan = await planner(goal, planCtx);
        const steps = Array.isArray(plan) ? plan : (plan?.steps ?? []);
        currentPlan = {
          goal,
          why: plan?.why ?? null,
          steps: steps.map((s) => ({ ...s, op: s?.op ?? s?.opId, input: s?.input ?? {} })),
        };
        currentPlan.planHash = hashPlan(currentPlan.steps);
        if (seenPlans.has(currentPlan.planHash)) { terminate('loop_detected', `plan loop: planHash ${currentPlan.planHash} repeats`); break; }
        seenPlans.add(currentPlan.planHash);
        currentIter.planHash = currentPlan.planHash;
        push('plan', { opId: 'closed-loop.plan', status: 'ok', meta: { planHash: currentPlan.planHash, why: currentPlan.why } }, currentIterNode);
        submit('closed-loop.plan', 'ok', 1, null, { tokens: 0, ms: 0 });
        currentReflection = null;
        state = 'execute';
        continue;
      }

      // ---- execute ---------------------------------------------------------
      if (state === 'execute') {
        history.push('execute');
        currentIter.steps = [];
        for (const step of currentPlan.steps) {
          if (cancelToken?.cancelled) { terminate('cancelled', 'cancelToken cancelled'); break; }
          if (this._budgetExhausted(spent, budget)) { terminate('budget_exhausted', this._budgetReason(spent, budget)); break; }

          // 算子选择：step.candidates 存在 → 反馈驱动（UCB/边际）；否则用 step.op。
          let chosen = null;
          let opId = step.op ?? null;
          let selectedBy = 'step.op';
          if (Array.isArray(step.candidates) && step.candidates.length) {
            selectedBy = 'feedback';
            const sel = this.selectOperator(step.candidates, {
              budget: budget.maxTokens != null ? budget.maxTokens - spent.tokens : null,
            });
            chosen = sel.chosen ?? null;
            opId = chosen?.id ?? chosen?.opId ?? chosen?.atomId ?? step.candidates[0]?.id ?? step.candidates[0];
          }
          if (!opId) {
            const rec = { opId: null, status: 'error', code: 'MISSING_OP', result: null, error: 'step missing op', cost: { tokens: 0, ms: 0 }, durationMs: 0, children: [], selectedBy, chosen };
            push('step', { opId: null, status: 'error', meta: { error: 'step missing op' } }, currentIterNode);
            currentIter.steps.push(rec);
            continue;
          }

          const t0 = this.now();
          const estTokens = Number.isFinite(this.tokenCost(opId, step.input)) ? this.tokenCost(opId, step.input) : 0;
          let node;
          try {
            node = normalizeOpNode(await executor(opId, step.input ?? {}, {
              goal,
              planHash: currentPlan.planHash,
              iteration: iterationIndex,
              cancelToken,
              budget,
              runtimeBudget: { maxDepth: 4, maxCalls: 24 },
            }));
          } catch (err) {
            node = { opId, status: 'error', code: err?.code ?? 'EXECUTOR_FAILED', result: null, error: err?.message ?? String(err), cost: { tokens: estTokens, ms: this.now() - t0 }, durationMs: this.now() - t0, children: [] };
          }
          const cost = { tokens: (node.cost?.tokens ?? 0) + estTokens, ms: node.durationMs ?? node.cost?.ms ?? (this.now() - t0) };
          node.cost = cost;
          spent.tokens += cost.tokens;
          spent.ms += cost.ms;

          const status = node.status === 'ok' ? 'ok' : 'fail';
          const stepNode = push('step', {
            opId,
            status,
            score: status === 'ok' ? 1 : 0,
            cost,
            durationMs: cost.ms,
            meta: { selectedBy, chosen: chosen ? { id: chosen.id, value: chosen.value, n: chosen.n } : null },
          }, currentIterNode);

          if (Array.isArray(node.children) && node.children.length) this._attachOpChildren(stepNode, node.children, tree);

          submit(opId, status, status === 'ok' ? 1 : 0, null, cost, { errorType: node.error ?? (status === 'fail' ? 'execution_failed' : null) });
          currentIter.steps.push({ ...node, selectedBy, chosen });

          if (node.status === 'loop') { terminate('loop_detected', `operator loop on ${opId}`); break; }
          if (node.status === 'cancelled') { terminate('cancelled', 'operator cancelled'); break; }
        }
        if (stop) break;
        state = 'verify';
        continue;
      }

      // ---- verify ----------------------------------------------------------
      if (state === 'verify') {
        history.push('verify');
        const verdict = await verifier(goal, currentIter.steps.map((s) => ({ opId: s.opId, status: s.status, result: s.result })));
        const pass = !!verdict?.pass;
        const score = clamp01(verdict?.score ?? (pass ? 1 : 0));
        currentIter.verify = { pass, score, reason: verdict?.reason ?? 'no verdict' };
        push('verify', { opId: 'closed-loop.verify', status: pass ? 'ok' : 'fail', score, meta: { reason: currentIter.verify.reason } }, currentIterNode);
        submit('closed-loop.verify', pass ? 'ok' : 'fail', score, null, { tokens: 0, ms: 0 }, { errorType: pass ? null : 'verify_failed' });
        state = pass ? 'memory.write' : 'reflect';
        continue;
      }

      // ---- reflect（fail 路径） -------------------------------------------
      if (state === 'reflect') {
        history.push('reflect');
        const failure = this.feedbackSnapshot();
        const reflection = await reflector({ attribution: failure.attribution, plan: currentPlan, results: currentIter.steps }, currentPlan, currentIter.steps);
        currentIter.reflect = { hypothesis: reflection?.hypothesis ?? null, avoid: reflection?.avoid ?? [] };
        push('reflect', { opId: 'closed-loop.reflect', status: 'fail', score: 0, meta: { hypothesis: currentIter.reflect.hypothesis, avoid: currentIter.reflect.avoid } }, currentIterNode);
        submit('closed-loop.reflect', 'fail', 0, null, { tokens: 0, ms: 0 }, { errorType: 'reflect' });
        currentReflection = reflection;
        state = 'replan';
        continue;
      }

      // ---- replan（fail 路径：失败归因驱动重计划） ------------------------
      if (state === 'replan') {
        history.push('replan');
        const newPlan = await planner(goal, {
          goal,
          reflection: currentReflection,
          feedback: this.feedbackSnapshot(),
          budget: { ...budget, spent: { ...spent } },
          iteration: iterationIndex,
        });
        const newSteps = Array.isArray(newPlan) ? newPlan : (newPlan?.steps ?? []);
        const normalized = newSteps.map((s) => ({ ...s, op: s?.op ?? s?.opId, input: s?.input ?? {} }));
        const newHash = hashPlan(normalized);
        currentIter.replan = { why: newPlan?.why ?? null, steps: normalized.map((s) => ({ op: s.op })), planHash: newHash };
        push('replan', { opId: 'closed-loop.replan', status: 'ok', meta: { planHash: newHash } }, currentIterNode);
        submit('closed-loop.replan', 'ok', 1, null, { tokens: 0, ms: 0 });

        // 计划级循环检测：replan 产出已见过的计划 → 无进展，终止。
        if (seenPlans.has(newHash)) { terminate('loop_detected', `replan produced already-seen planHash ${newHash}`); break; }
        seenPlans.add(newHash);
        currentPlan = { goal, why: newPlan?.why ?? null, steps: normalized, planHash: newHash };
        currentReflection = null;

        // 结束当前失败尝试，开启下一次尝试（执行 replan 出的新计划）。
        currentIter.status = 'verify_fail';
        currentIterNode.status = 'verify_fail';
        iterations.push(currentIter);
        if (!beginIteration()) break;
        state = 'execute';
        continue;
      }

      // ---- memory.write → learn（success 路径） ---------------------------
      if (state === 'memory.write') {
        history.push('memory.write');
        currentIter.memory = memory.write({
          planId,
          goal,
          planHash: currentPlan.planHash,
          score: currentIter.verify?.score ?? 1,
          results: currentIter.steps.map((s) => ({ opId: s.opId, status: s.status })),
        });
        push('memory', { opId: 'closed-loop.memory', status: 'ok', score: 1, meta: { memoryId: currentIter.memory?.ts ?? null } }, currentIterNode);
        submit('closed-loop.memory.write', 'ok', 1, null, { tokens: 0, ms: 0 });
        state = 'learn';
        continue;
      }

      if (state === 'learn') {
        history.push('learn');
        const lessons = await learner(currentPlan, currentIter.steps, this.feedbackSnapshot());
        currentIter.learn = lessons ?? null;
        push('learn', { opId: 'closed-loop.learn', status: 'ok', score: 1, meta: { lessons: lessons?.lessons ?? null } }, currentIterNode);
        submit('closed-loop.learn', 'ok', 1, null, { tokens: 0, ms: 0 });
        currentIter.status = 'success';
        currentIterNode.status = 'success';
        iterations.push(currentIter);
        finalSuccess = true;
        history.push('done');
        state = 'done';
        reason = 'goal achieved';
        root.status = 'done';
        stop = true;
        break;
      }

      // 未知状态：安全终止。
      terminate('cancelled', `unknown state ${state}`);
      break;
    }

    // 若在 plan 阶段因计划级循环/取消/预算而终止，收尾状态已在 terminate 中设置。
    root.status = state;

    return {
      goal,
      sessionId,
      planId,
      state,
      reason,
      success: finalSuccess,
      history,
      iterations,
      budget: { ...budget, spentTokens: spent.tokens, spentMs: spent.ms, iterations: iterationIndex + 1 },
      feedback: this.feedbackSnapshot(),
      tree: root,
      trace: tree,
      stats: this.stats(),
    };
  }

  _attachOpChildren(parentTreeNode, children, tree) {
    for (const c of children) {
      const n = newNode('step', {
        opId: c.opId,
        status: c.status,
        score: c.status === 'ok' ? 1 : 0,
        cost: c.cost,
        durationMs: c.durationMs,
        depth: (parentTreeNode.depth ?? 0) + 1,
        parent: parentTreeNode.id,
      });
      parentTreeNode.children.push(n);
      tree.push(n);
      if (Array.isArray(c.children) && c.children.length) this._attachOpChildren(n, c.children, tree);
    }
  }

  _budgetExhausted(spent, budget) {
    if (budget.maxTokens != null && spent.tokens >= budget.maxTokens) return true;
    if (budget.maxMs != null && spent.ms >= budget.maxMs) return true;
    return false;
  }

  _budgetReason(spent, budget) {
    const parts = [];
    if (budget.maxTokens != null && spent.tokens >= budget.maxTokens) parts.push(`tokens ${spent.tokens} >= ${budget.maxTokens}`);
    if (budget.maxMs != null && spent.ms >= budget.maxMs) parts.push(`ms ${spent.ms} >= ${budget.maxMs}`);
    return `budget exhausted: ${parts.join('; ') || 'unknown'}`;
  }

  stats() {
    return {
      bus: this.bus.stats(),
      memorySize: typeof this.memory?.size === 'number' ? this.memory.size : (this.memory?.all?.().length ?? 0),
    };
  }
}

export function createClosedLoop(opts = {}) { return new ClosedLoop(opts); }

export default ClosedLoop;

// ---------------------------------------------------------------------------
// 直接运行：默认 executor（operator-runtime）跑一次安全 demo（echo）
// ---------------------------------------------------------------------------
async function main() {
  const loop = new ClosedLoop({ budget: { maxIterations: 3 } });
  const res = await loop.run('demo-goal');
  process.stdout.write(`${JSON.stringify({ state: res.state, reason: res.reason, history: res.history, iterations: res.iterations.length, budget: res.budget, treeKinds: res.trace.map((n) => n.kind), stats: res.stats }, null, 2)}\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
}
