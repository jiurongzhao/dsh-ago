#!/usr/bin/env node
/**
 * operator-runtime.mjs — 算子 IR 调度器（operator runtime，task-53）
 *
 * 职责：
 *   1. loadRegistry(file)：读 control/operators/registry.json（29 域 / 89 条目），
 *      校验 id/level/domain，索引 id→entry 与 domain→entries。
 *   2. createRuntime(registry, opts)：调度器工厂，暴露 call(opId,input,opts) / run(plan)。
 *   3. 调度器：
 *        - 预算 { maxDepth, maxCalls, tokens? }（子调用共享 maxCalls/tokens 计数器，
 *          maxDepth 逐层递减），耗尽以 budget_depth / budget_calls / budget_tokens 终止；
 *        - 循环检测：同一调用链上重复出现「同 opId + 同 input hash」→ loop / LOOP_DETECTED；
 *          与 registry.knownCycles 声明的已知环做比对（标记 cycle.known）；
 *        - L0：有内置 handler → 执行；否则（status:stub / 无 handler）→ NOT_IMPLEMENTED；
 *        - L1：handler 返回 {op|plan|patch|result}，校验后递归调度（{op}→单子调用，
 *          {plan}→按步骤调度，{patch}/{result}→终态）；
 *        - 取消：opts.cancelToken.cancelled → cancelled；
 *        - 调用树 JSONL：每个完成节点落一条，字段
 *          opId/parent/root/depth/domain/level/kind/status/argsHash/durationMs/budget/ts
 *          （durationMs 即「耗时」，budget 为「本节点开始时的剩余预算」）。
 *
 * 约定：handler 以 opId 为键（registry.impl 的 `#<opId>` 后缀）。内置 3 个示例：
 *   tool.bash / orchestrator.loop / meta.plan；其余 86 条保持 stub → NOT_IMPLEMENTED。
 *   registry 的 status:stub 只是 manifest 生成时刻的标注；runtime 以「是否有 handler」为准。
 */

import {
  readFileSync,
  existsSync,
  appendFileSync,
  mkdirSync,
  writeFileSync,
  readdirSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));

export const REGISTRY_PATH = join(__dirname, 'operators', 'registry.json');
export const TRACE_PATH = join(__dirname, 'operator-trace.jsonl');

// ---------------------------------------------------------------------------
// 错误码
// ---------------------------------------------------------------------------
export const ERR = Object.freeze({
  OPERATOR_NOT_FOUND: 'OPERATOR_NOT_FOUND',
  NOT_IMPLEMENTED: 'NOT_IMPLEMENTED',
  BUDGET_EXCEEDED: 'BUDGET_EXCEEDED',
  LOOP_DETECTED: 'LOOP_DETECTED',
  CANCELLED: 'CANCELLED',
  CALL_NOT_ALLOWED: 'CALL_NOT_ALLOWED',
  INVALID_MANIFEST: 'INVALID_MANIFEST',
  INVALID_PLAN: 'INVALID_PLAN',
  INVALID_OP_OUTPUT: 'INVALID_OP_OUTPUT',
  IMPL_FAILED: 'IMPL_FAILED',
});

export class OperatorError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'OperatorError';
    this.code = code;
    Object.assign(this, extra);
  }
}

// ---------------------------------------------------------------------------
// 默认预算（与 registry budgetDefaults 对齐）
// ---------------------------------------------------------------------------
export const DEFAULT_BUDGET = Object.freeze({
  maxDepth: 4,
  maxCalls: 24,
  tokens: null, // 可选
});

// 致命状态（会终止 plan 循环 / 上抛到调用方返回值）；ok 与 stub(NOT_IMPLEMENTED) 是非致命终态。
const FATAL = new Set([
  'loop',
  'budget_depth',
  'budget_calls',
  'budget_tokens',
  'cancelled',
  'not_allowed',
  'unknown_op',
  'error',
]);

// ---------------------------------------------------------------------------
// 确定性 JSON 序列化 + input hash（循环检测依据）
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

export function hashArgs(opId, input) {
  return createHash('sha1')
    .update(opId)
    .update('\u0000')
    .update(stableStringify(input ?? {}))
    .digest('hex')
    .slice(0, 12);
}

// ---------------------------------------------------------------------------
// OperatorResult 归一化 + 动态 handler 加载
// ---------------------------------------------------------------------------
const OP_RESULT_KEYS = ['status', 'score', 'confidence', 'cost', 'artifacts', 'error'];

/**
 * 把 runtime 调用结果归一为统一 OperatorResult（与 handlers/_opresult.mjs 六字段一致）：
 *   { status:'ok'|'fail'|'partial', score:0..1|null, confidence:0..1|null,
 *     cost:{tokens,ms}, artifacts:object, error:string|null }
 * runtime 状态映射：ok→ok、stub→partial、其余（budget/loop/unknown/not_allowed/error/cancelled）→fail。
 */
export function normalizeOperatorResult(node) {
  if (node == null) {
    return { status: 'fail', score: 0, confidence: null, cost: { tokens: 0, ms: 0 }, artifacts: {}, error: 'null node' };
  }
  const inner = node.result ?? null;
  const looksLikeOpResult = inner !== null && typeof inner === 'object'
    && OP_RESULT_KEYS.some((k) => k in inner);
  const status = node.status === 'ok'
    ? 'ok'
    : (node.status === 'stub' ? 'partial' : 'fail');
  const score = looksLikeOpResult && inner.score != null
    ? inner.score
    : (status === 'ok' ? 1 : status === 'partial' ? 0.5 : 0);
  const confidence = looksLikeOpResult && inner.confidence != null
    ? inner.confidence
    : (status === 'ok' ? 1 : null);
  const cost = {
    tokens: looksLikeOpResult && inner.cost?.tokens != null ? inner.cost.tokens : 0,
    ms: Number.isFinite(node.durationMs) ? node.durationMs : 0,
  };
  const artifacts = looksLikeOpResult ? (inner.artifacts ?? {}) : (inner ?? {});
  const error = looksLikeOpResult && inner.error != null
    ? inner.error
    : (status === 'ok' ? null : (node.code ?? node.status));
  return { status, score, confidence, cost, artifacts, error };
}

/**
 * 动态加载目录下所有 *.mjs handler 模块：模块若导出 `create(deps)`，调用它得到
 * {opId → handler} 映射并合并；未导出 create 的模块（_opresult/index 等工具模块）自动跳过。
 * 映射键即 registry impl 的 `#<opId>` 后缀（manifest impl 名）。
 */
export async function loadHandlers(dir, deps = {}) {
  const files = readdirSync(dir).filter((f) => f.endsWith('.mjs')).sort();
  const handlers = {};
  for (const file of files) {
    const mod = await import(pathToFileURL(join(dir, file)).href);
    const factory = typeof mod?.create === 'function' ? mod.create : null;
    if (factory) Object.assign(handlers, factory(deps));
  }
  return handlers;
}

// ---------------------------------------------------------------------------
// shell 解析（优先 /system/bin/sh，其次 /bin/sh、/bin/bash）
// ---------------------------------------------------------------------------
function resolveShell() {
  const candidates = [
    process.env.DSH_OPERATOR_SHELL,
    process.env.DSHAGO_SANDBOX_SHELL,
    '/system/bin/sh',
    '/bin/sh',
    '/bin/bash',
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return '/bin/sh';
}

function execShell(command, cwd, timeoutMs, extraEnv = {}) {
  const shell = resolveShell();
  const res = spawnSync(shell, ['-c', command], {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    env: { ...process.env, ...extraEnv },
  });
  return {
    exitCode: res.status ?? null,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    signal: res.signal ?? null,
    error: res.error ? String(res.error) : null,
  };
}

function execSandbox(command, cwd, timeoutMs) {
  // control/sandbox-exec.sh：--tier <t> --session <sid> [--fallback-raw <cmd>] <base64cmd>
  const sandbox = join(__dirname, 'sandbox-exec.sh');
  const b64 = Buffer.from(command, 'utf8').toString('base64');
  const shell = resolveShell();
  return execShell(
    `${JSON.stringify(sandbox)} --tier operator --session operator-runtime --fallback-raw ${JSON.stringify(command)} ${b64}`,
    cwd,
    timeoutMs,
    { DSHAGO_SANDBOX_SHELL: shell },
  );
}

// ---------------------------------------------------------------------------
// 内置示例 handler（tool.bash / orchestrator.loop / meta.plan）
// ---------------------------------------------------------------------------
export const BUILTINS = Object.freeze({
  // L0：执行 shell 命令。mode='sh'（默认）→ <shell> -c；mode='sandbox' → sandbox-exec.sh。
  // 环境变量 DSH_OPERATOR_TOOL_MODE=sandbox 可全局切到沙箱。
  'tool.bash': async (input, ctx) => {
    const command = input?.command;
    if (typeof command !== 'string' || !command.trim()) {
      throw new OperatorError(ERR.IMPL_FAILED, 'tool.bash: `command` is required');
    }
    const mode = input?.mode ?? process.env.DSH_OPERATOR_TOOL_MODE ?? 'sh';
    const cwd = input?.cwd ?? process.cwd();
    const timeoutMs = input?.timeoutMs ?? 5000;
    const r = mode === 'sandbox'
      ? execSandbox(command, cwd, timeoutMs)
      : execShell(command, cwd, timeoutMs);
    return { result: { ...r, mode } };
  },

  // L1：循环调用 tool.bash，直到 stdout 含 `until`（默认 DONE）或预算耗尽/取消。
  'orchestrator.loop': async (input, ctx) => {
    const goal = input?.goal ?? '';
    const command = input?.command ?? (goal ? `echo ${JSON.stringify(goal)}` : 'echo DONE');
    const until = input?.until ?? 'DONE';
    const maxIters = Number.isFinite(input?.maxIters) ? input.maxIters : 64;
    const tokenPerIter = Number.isFinite(input?.tokenPerIter) ? input.tokenPerIter : 0;
    const outputs = [];
    let done = false;
    let reason = 'budget';
    for (let i = 0; i < maxIters; i += 1) {
      if (ctx.cancelled) { reason = 'cancelled'; break; }
      if (tokenPerIter > 0 && ctx.consumeTokens(tokenPerIter) === 'budget_tokens') {
        reason = 'tokens'; break;
      }
      const child = await ctx.dispatch('tool.bash', {
        command,
        mode: input?.mode,
        timeoutMs: input?.timeoutMs,
      });
      outputs.push(child);
      if (child.status !== 'ok') { reason = `child:${child.status}`; break; }
      if (String(child.result?.stdout ?? '').includes(until)) { done = true; reason = 'until'; break; }
    }
    return {
      result: {
        iterations: outputs.length,
        done,
        reason,
        until,
        last: outputs.length ? outputs[outputs.length - 1] : null,
        outputs,
      },
    };
  },

  // L1：把目标拆成 3 步 plan（观察→行动→编排递归），交给调度器递归执行。
  'meta.plan': async (input) => {
    const goal = input?.goal ?? 'unnamed';
    const steps = (input?.steps && input.steps.length)
      ? input.steps.map((s) => ({ op: s.op, input: s.input }))
      : [
          { op: 'meta.registry', input: { filter: { level: 'L0' } } },              // stub → NOT_IMPLEMENTED
          { op: 'tool.bash', input: { command: `echo plan:${goal}` } },             // L0 执行
          { op: 'orchestrator.loop', input: { goal, command: 'echo DONE', until: 'DONE' } }, // L1 递归
        ];
    return {
      plan: {
        goal,
        why: '将目标拆成 3 步：观察(meta.registry) → 行动(tool.bash) → 编排递归(orchestrator.loop)',
        steps,
      },
    };
  },
});

// ---------------------------------------------------------------------------
// registry 加载与校验
// ---------------------------------------------------------------------------
export function loadRegistry(file) {
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  const entries = Array.isArray(raw) ? raw : (raw.entries ?? []);
  const domains = Array.isArray(raw) ? [] : (raw.domains ?? []);
  const knownCycles = Array.isArray(raw) ? [] : (raw.knownCycles ?? []);
  const domainIds = new Set(domains.map((d) => d && d.id).filter(Boolean));

  const byId = new Map();
  const byDomain = new Map();
  const errors = [];
  entries.forEach((e, i) => {
    if (!e || typeof e.id !== 'string' || !e.id) {
      errors.push(`entry#${i}: missing id`);
      return;
    }
    if (byId.has(e.id)) errors.push(`duplicate id: ${e.id}`);
    if (e.level !== 'L0' && e.level !== 'L1') errors.push(`${e.id}: bad level ${e.level}`);
    if (domainIds.size && !domainIds.has(e.domain)) errors.push(`${e.id}: bad domain ${e.domain}`);
    byId.set(e.id, e);
    if (!byDomain.has(e.domain)) byDomain.set(e.domain, []);
    byDomain.get(e.domain).push(e);
  });
  if (errors.length) {
    throw new OperatorError(ERR.INVALID_MANIFEST, `registry invalid: ${errors.slice(0, 10).join('; ')}`);
  }
  return {
    meta: raw,
    entries,
    domains,
    knownCycles,
    byId,
    byDomain,
    counts: {
      entries: entries.length,
      l0: entries.filter((e) => e.level === 'L0').length,
      l1: entries.filter((e) => e.level === 'L1').length,
      domains: domainIds.size,
    },
  };
}

// ---------------------------------------------------------------------------
// canCall 匹配（精确 / `*` / `<prefix>.*`）
// ---------------------------------------------------------------------------
export function canCallAllows(caller, calleeId) {
  const list = caller?.canCall;
  if (!Array.isArray(list)) return false;
  for (const pattern of list) {
    if (pattern === '*') return true;
    if (pattern === calleeId) return true;
    if (typeof pattern === 'string' && pattern.endsWith('.*')) {
      if (calleeId.startsWith(`${pattern.slice(0, -2)}.`)) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// runtime 工厂
// ---------------------------------------------------------------------------
export function createRuntime(registry, opts = {}) {
  const entries = registry?.entries ?? (Array.isArray(registry) ? registry : []);
  const domains = registry?.domains ?? [];
  const knownCycles = registry?.knownCycles ?? [];

  const byId = registry?.byId ?? new Map(entries.map((e) => [e.id, e]));
  const byDomain = registry?.byDomain ?? new Map();
  if (!registry?.byDomain) {
    for (const e of entries) {
      if (!byDomain.has(e.domain)) byDomain.set(e.domain, []);
      byDomain.get(e.domain).push(e);
    }
  }

  const builtins = { ...BUILTINS, ...(opts.handlers ?? {}) };
  const traceFile = opts.traceFile ?? null;
  const now = opts.now ?? (() => Date.now());
  const enforceCanCall = opts.enforceCanCall === true;
  const feedbackBus = opts.feedbackBus ?? null;

  const traces = [];
  let totalCalls = 0; // 全局调用计数（跨所有 run）
  let seq = 0;
  let fileOpen = false;

  function openTraceFile() {
    if (traceFile) {
      mkdirSync(dirname(traceFile), { recursive: true });
      writeFileSync(traceFile, ''); // 每次顶层 call/run 截断，产出一份新 JSONL
      fileOpen = true;
    }
  }

  function snapshotBudget(ctx) {
    const b = { maxDepth: ctx.remainingDepth, maxCalls: ctx.shared.maxCalls };
    if (ctx.shared.tokens != null) b.tokens = ctx.shared.tokens;
    return b;
  }

  function emit(rec) {
    traces.push(rec);
    if (fileOpen && traceFile) {
      appendFileSync(traceFile, `${JSON.stringify(rec)}\n`);
    }
  }

  function makeRecord(fields) {
    const rec = {
      ts: fields.ts,
      opId: fields.opId,
      parent: fields.parent ?? null,
      root: fields.root ?? fields.opId,
      depth: fields.depth,
      domain: fields.domain ?? null,
      level: fields.level ?? null,
      kind: fields.kind ?? null,
      status: fields.status,
      argsHash: fields.argsHash,
      durationMs: fields.durationMs,
      budget: fields.budget,
    };
    if (fields.cycle) rec.cycle = fields.cycle;
    if (fields.error) rec.error = fields.error;
    if (fields.result !== undefined) rec.result = fields.result;
    return rec;
  }

  function summarizeResult(r) {
    if (r == null || typeof r !== 'object') return r;
    const { exitCode, stdout, stderr, iterations, done, reason, error, code, message, status } = r;
    const out = {};
    for (const [k, v] of Object.entries({
      exitCode, stdout, stderr, iterations, done, reason, error, code, message, status,
    })) {
      if (v !== undefined) out[k] = typeof v === 'string' && v.length > 120 ? `${v.slice(0, 120)}…` : v;
    }
    return out;
  }

  function interpret(r) {
    if (!r || typeof r !== 'object') return 'value';
    if ('op' in r) return 'op';
    if ('plan' in r) return 'plan';
    if ('patch' in r) return 'patch';
    if ('result' in r) return 'result';
    return 'value';
  }

  function matchKnownCycle(chain, opId) {
    const path = [...chain.map((c) => c.opId), opId];
    for (const kc of knownCycles) {
      const kp = kc?.path ?? [];
      if (kp.length && kp.length <= path.length
        && path.slice(-kp.length).every((x, i) => x === kp[i])) {
        return { known: true, path: kp, reason: kc.reason ?? null };
      }
    }
    return { known: false };
  }

  function evaluateCondition(cond, results, plan) {
    if (cond == null) return true;
    if (typeof cond === 'boolean') return cond;
    if (typeof cond === 'function') return !!cond(results, plan);
    if (typeof cond === 'string') {
      let cur;
      let rest = cond;
      const dollar = cond.match(/^\$(\d+)(.*)$/);
      const last = cond === 'last' || cond.startsWith('last.');
      const idx = cond.match(/^(\d+)(.*)$/);
      if (dollar) { cur = results[+dollar[1]]; rest = dollar[2].replace(/^\./, ''); }
      else if (last) { cur = results[results.length - 1]; rest = cond.replace(/^last\.?/, ''); }
      else if (idx) { cur = results[+idx[1]]; rest = idx[2].replace(/^\./, ''); }
      else return false;
      if (!rest) return !!cur;
      for (const key of rest.split('.')) {
        if (cur == null) return false;
        cur = cur[key];
      }
      return !!cur;
    }
    return true;
  }

  async function runPlan(plan, ctx, caller) {
    const steps = Array.isArray(plan) ? plan : (plan?.steps ?? plan?.ops ?? plan?.plan);
    if (!Array.isArray(steps)) {
      return { status: 'error', error: 'plan.steps must be an array', steps: [] };
    }
    const results = [];
    let status = 'ok';
    for (const step of steps) {
      if (ctx.cancelToken?.cancelled) {
        results.push({ op: step?.op, status: 'cancelled', skipped: false });
        status = 'cancelled';
        break;
      }
      const cond = step?.when ?? step?.if;
      if (cond !== undefined && cond !== null && !evaluateCondition(cond, results, plan)) {
        results.push({ op: step?.op, status: 'skipped', skipped: true });
        continue;
      }
      const opId = step?.op ?? step?.opId ?? step?.id;
      if (!opId) {
        results.push({ status: 'error', error: 'step missing `op`' });
        status = 'error';
        break;
      }
      const child = await execute(opId, step?.input ?? {}, ctx, caller);
      results.push(child);
      if (FATAL.has(child.status)) {
        status = child.status; // 预算/循环/取消/错误 → 终止后续步骤
        break;
      }
      // ok / stub(NOT_IMPLEMENTED) → 继续下一步
    }
    return { status, count: results.length, steps: results };
  }

  async function execute(opId, input, ctx, caller) {
    const entry = byId.get(opId);
    const argsHash = hashArgs(opId, input);
    const depth = ctx.depth;
    const parent = ctx.parent ?? null;
    const t0 = now();
    seq += 1;

    const terminal = (status, result, extra = {}) => {
      const durationMs = now() - t0;
      const rec = makeRecord({
        ts: new Date().toISOString(),
        opId,
        parent,
        root: ctx.root ?? opId,
        depth,
        domain: entry?.domain ?? null,
        level: entry?.level ?? null,
        kind: entry?.kind ?? null,
        status,
        argsHash,
        durationMs,
        budget: snapshotBudget(ctx),
        ...extra,
      });
      emit(rec);
      return {
        opId,
        domain: entry?.domain ?? null,
        level: entry?.level ?? null,
        status,
        code: STATUS_CODE[status] ?? status,
        result,
        children: [],
        trace: rec,
        durationMs,
      };
    };

    if (!entry) {
      return terminal('unknown_op', { code: ERR.OPERATOR_NOT_FOUND, opId });
    }

    // 循环检测：同链重复（同 opId + 同 input hash）
    if (ctx.chain.some((c) => c.opId === opId && c.argsHash === argsHash)) {
      return terminal('loop', { code: ERR.LOOP_DETECTED, opId }, { cycle: matchKnownCycle(ctx.chain, opId) });
    }

    // 深度限制（remainingDepth 从 maxDepth 逐层递减）
    if (ctx.remainingDepth < 1) {
      return terminal('budget_depth', { code: ERR.BUDGET_EXCEEDED, reason: 'depth', opId });
    }

    // 预算：调用次数（共享计数器）
    if (ctx.shared.maxCalls != null && ctx.shared.maxCalls < 1) {
      return terminal('budget_calls', { code: ERR.BUDGET_EXCEEDED, reason: 'maxCalls', opId });
    }

    // 预算：tokens（可选）
    if (ctx.shared.tokens != null && ctx.shared.tokens < 0) {
      return terminal('budget_tokens', { code: ERR.BUDGET_EXCEEDED, reason: 'tokens', opId });
    }

    // 取消
    if (ctx.cancelToken?.cancelled) {
      return terminal('cancelled', { code: ERR.CANCELLED, opId });
    }

    // canCall 校验（可选，默认关闭；registry 的 canCall 图已由 task-52 校验）
    if (enforceCanCall && caller && !canCallAllows(caller, opId)) {
      return terminal('not_allowed', { code: ERR.CALL_NOT_ALLOWED, caller: caller.id, opId });
    }

    // 消费预算（本节点）
    if (ctx.shared.maxCalls != null) ctx.shared.maxCalls -= 1;
    totalCalls += 1;
    const budgetRemaining = snapshotBudget(ctx);

    const newChain = ctx.chain.concat([{ opId, argsHash }]);
    const childCtx = () => ({
      depth: depth + 1,
      parent: opId,
      remainingDepth: ctx.remainingDepth - 1,
      shared: ctx.shared,
      chain: newChain,
      cancelToken: ctx.cancelToken,
      root: ctx.root ?? opId,
      now,
    });

    const handler = builtins[opId] ?? null;
    let ownStatus = 'ok';
    let result;
    let children = [];

    try {
      if (!handler) {
        // stub / 未实现
        ownStatus = 'stub';
        result = { code: ERR.NOT_IMPLEMENTED, opId, domain: entry.domain, level: entry.level };
      } else {
        const handlerCtx = {
          opId,
          depth,
          remainingDepth: ctx.remainingDepth,
          shared: ctx.shared,
          get cancelled() { return !!ctx.cancelToken?.cancelled; },
          dispatch: (childOpId, childInput) => execute(childOpId, childInput, childCtx(), entry),
          consumeTokens: (n) => {
            if (ctx.shared.tokens == null) return null;
            ctx.shared.tokens -= n;
            return ctx.shared.tokens < 0 ? 'budget_tokens' : null;
          },
        };
        const raw = await handler(input, handlerCtx);

        if (entry.level === 'L1') {
          const kind = interpret(raw);
          if (kind === 'op') {
            const child = await execute(raw.op, raw.input ?? input, childCtx(), entry);
            children = [child];
            result = child.result;
          } else if (kind === 'plan') {
            const planRes = await runPlan(raw.plan, childCtx(), entry);
            children = planRes.steps;
            result = planRes;
          } else if (kind === 'patch') {
            result = raw.patch; // 终态指令
          } else {
            result = raw.result ?? raw; // {result} 或普通值 → 终态
          }
        } else {
          result = raw?.result ?? raw;
        }
      }
    } catch (err) {
      ownStatus = 'error';
      result = { code: err?.code ?? ERR.IMPL_FAILED, message: err?.message ?? String(err) };
    }

    // 状态传播：本节点自身非致命时，把第一个致命子调用的状态上抛；
    // trace 记录本节点自身状态（调用树更干净），返回对象用传播后的状态。
    let propagatedStatus = ownStatus;
    if (!FATAL.has(ownStatus)) {
      const fatalChild = children.find((c) => FATAL.has(c.status));
      if (fatalChild) propagatedStatus = fatalChild.status;
    }

    const durationMs = now() - t0;
    const rec = makeRecord({
      ts: new Date().toISOString(),
      opId,
      parent,
      root: ctx.root ?? opId,
      depth,
      domain: entry.domain,
      level: entry.level,
      kind: entry.kind ?? null,
      status: ownStatus,
      argsHash,
      durationMs,
      budget: budgetRemaining,
      result: summarizeResult(result),
    });
    emit(rec);
    return {
      opId,
      domain: entry.domain,
      level: entry.level,
      status: propagatedStatus,
      code: STATUS_CODE[propagatedStatus] ?? propagatedStatus,
      result,
      children,
      trace: rec,
      durationMs,
    };
  }

  function makeContext(budget, opts = {}) {
    return {
      depth: opts.depth ?? 0,
      parent: opts.parent ?? null,
      remainingDepth: budget.maxDepth ?? DEFAULT_BUDGET.maxDepth,
      shared: {
        maxCalls: budget.maxCalls ?? DEFAULT_BUDGET.maxCalls,
        tokens: budget.tokens ?? null,
      },
      chain: [],
      cancelToken: opts.cancelToken ?? null,
      root: opts.root ?? null,
      now,
    };
  }

  async function call(opId, input, opts = {}) {
    const entry = byId.get(opId);
    const budget = opts.budget ?? entry?.budget ?? DEFAULT_BUDGET;
    openTraceFile();
    const node = await execute(opId, input, makeContext(budget, opts), null);
    const opResult = normalizeOperatorResult(node);
    if (feedbackBus && typeof feedbackBus.submit === 'function') {
      feedbackBus.submit({
        opId,
        status: opResult.status,
        score: opResult.score,
        confidence: opResult.confidence,
        cost: opResult.cost,
        errorType: opResult.error,
        sessionId: opts.sessionId ?? null,
        planId: opts.planId ?? null,
        parentId: opts.parentId ?? null,
      });
    }
    return { ...node, opResult };
  }

  async function run(plan, opts = {}) {
    const budget = (plan && !Array.isArray(plan) && plan.budget) ?? opts.budget ?? DEFAULT_BUDGET;
    openTraceFile();
    return runPlan(plan, makeContext(budget, opts), null);
  }

  function stats() {
    const all = [...byId.values()];
    return {
      operators: byId.size,
      l0: all.filter((o) => o.level === 'L0').length,
      l1: all.filter((o) => o.level === 'L1').length,
      domains: new Set(all.map((o) => o.domain)).size,
      totalCalls,
      trace: traces.length,
    };
  }

  return {
    call,
    run,
    getTrace: () => traces.slice(),
    traces,
    byId,
    byDomain,
    builtins,
    canCallAllows,
    stats,
    ERR,
    OperatorError,
  };
}

const STATUS_CODE = Object.freeze({
  ok: 'OK',
  stub: ERR.NOT_IMPLEMENTED,
  loop: ERR.LOOP_DETECTED,
  budget_depth: ERR.BUDGET_EXCEEDED,
  budget_calls: ERR.BUDGET_EXCEEDED,
  budget_tokens: ERR.BUDGET_EXCEEDED,
  cancelled: ERR.CANCELLED,
  not_allowed: ERR.CALL_NOT_ALLOWED,
  unknown_op: ERR.OPERATOR_NOT_FOUND,
  error: ERR.IMPL_FAILED,
});

// ---------------------------------------------------------------------------
// 直接运行：演示并落盘 control/operator-trace.jsonl
// ---------------------------------------------------------------------------
async function main() {
  const registry = loadRegistry(REGISTRY_PATH);
  const rt = createRuntime(registry, { traceFile: TRACE_PATH });
  const summary = await rt.call('meta.plan', { goal: 'demo-run' }, { budget: { maxDepth: 5, maxCalls: 16 } });
  process.stdout.write(`${JSON.stringify({ stats: rt.stats(), summary }, null, 2)}\n`);
  process.stdout.write(`trace written to ${TRACE_PATH} (${rt.getTrace().length} records)\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
}
