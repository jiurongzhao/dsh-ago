#!/usr/bin/env node
/**
 * aios-kernel.mjs — AIOS 最小内核（task-54）
 *
 * 在既有 control/operator-runtime.mjs（call/run/预算/循环/调用树）与
 * control/operators/registry.json 之上，实现 AIOS 论文思路的最小内核：
 *
 *   - Scheduler    —— FIFO / 优先级 / 抢占 / 取消，队列 + 并发上限；
 *                       agent 进程模型：每会话一个 process ctx。
 *   - Managers     —— context（token 预算/裁剪）、memory（短期/长期/分页）、
 *                      storage（路径白名单）、tool（算子查找/权限）。
 *   - Syscall      —— sys.op.call / sys.context.assemble / sys.memory.read|write /
 *                      sys.storage.read|write|list / sys.tool.list / sys.loop.run；
 *                      全部经 operator-runtime 的预算/循环/调用树。
 *
 * v0.2.0：createAiosKernel({feedbackBus, closedLoop}) 注入反馈总线与闭环调度器；
 *   sys.op.call 返回统一 OperatorResult（附 opResult 字段）并提交反馈；
 *   sys.loop.run(goal, plan) 走 ClosedLoop（executor 接 kernel runtime，复用同一 feedbackBus）。
 *
 * 与 registry 对接：新增 L0 算子（memory.append/memory.read/context.assemble/retrieval.web）
 * 与 L1 算子（manager.context/manager.memory/manager.storage/manager.tool），
 * 注入 synthetic entries 后交给 createRuntime；handlers 由 control/operators/handlers/* 提供。
 */

import {
  readFileSync,
  existsSync,
  mkdirSync,
  writeFileSync,
  appendFileSync,
  rmSync,
  readdirSync,
} from 'node:fs';
import { resolve, join, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  loadRegistry,
  createRuntime,
  normalizeOperatorResult,
  REGISTRY_PATH,
  ERR,
  OperatorError,
} from './operator-runtime.mjs';
import { createFeedbackBus } from './feedback-bus.mjs';
import { createClosedLoop, normalizeOpNode } from './closed-loop.mjs';
import { createL0Handlers } from './operators/handlers/index.mjs';
import { create as createManagerHandlers } from './operators/handlers/managers.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// 新增 synthetic 算子条目（不改 registry.json；运行时并入 registry 交给调度器）
// ---------------------------------------------------------------------------
export const AIOS_ENTRIES = Object.freeze([
  { id: 'memory.append', level: 'L0', kind: 'act', domain: 'memory', canCall: [], budget: { maxDepth: 1, maxCalls: 1 }, impl: 'control/operators/handlers/memory.mjs#memory.append', status: 'wired' },
  { id: 'memory.read', level: 'L0', kind: 'retrieve', domain: 'memory', canCall: [], budget: { maxDepth: 1, maxCalls: 1 }, impl: 'control/operators/handlers/memory.mjs#memory.read', status: 'wired' },
  { id: 'context.assemble', level: 'L0', kind: 'transform', domain: 'context', canCall: [], budget: { maxDepth: 1, maxCalls: 1 }, impl: 'control/operators/handlers/context-assemble.mjs#context.assemble', status: 'wired' },
  { id: 'retrieval.web', level: 'L0', kind: 'retrieve', domain: 'retrieval', canCall: [], budget: { maxDepth: 1, maxCalls: 1 }, impl: 'control/operators/handlers/retrieval-web.mjs#retrieval.web', status: 'wired' },
  { id: 'manager.context', level: 'L1', kind: 'meta', domain: 'manager', canCall: ['context.assemble'], budget: { maxDepth: 4, maxCalls: 8, tokens: 1024 }, impl: 'control/operators/handlers/managers.mjs#manager.context', status: 'wired' },
  { id: 'manager.memory', level: 'L1', kind: 'meta', domain: 'manager', canCall: ['memory.append', 'memory.read'], budget: { maxDepth: 4, maxCalls: 8, tokens: 1024 }, impl: 'control/operators/handlers/managers.mjs#manager.memory', status: 'wired' },
  { id: 'manager.storage', level: 'L1', kind: 'meta', domain: 'manager', canCall: [], budget: { maxDepth: 4, maxCalls: 8, tokens: 256 }, impl: 'control/operators/handlers/managers.mjs#manager.storage', status: 'wired' },
  { id: 'manager.tool', level: 'L1', kind: 'meta', domain: 'manager', canCall: ['*'], budget: { maxDepth: 4, maxCalls: 8, tokens: 256 }, impl: 'control/operators/handlers/managers.mjs#manager.tool', status: 'wired' },
]);

export function buildKernelRegistry(registry, extraEntries = AIOS_ENTRIES) {
  const entries = [...(registry.entries ?? []), ...extraEntries];
  const byId = new Map(entries.map((e) => [e.id, e]));
  return {
    meta: registry.meta,
    entries,
    domains: registry.domains ?? [],
    knownCycles: registry.knownCycles ?? [],
    byId,
    counts: {
      entries: entries.length,
      l0: entries.filter((e) => e.level === 'L0').length,
      l1: entries.filter((e) => e.level === 'L1').length,
      domains: new Set(entries.map((e) => e.domain)).size,
    },
  };
}

// ---------------------------------------------------------------------------
// ContextManager —— token 预算 / 裁剪
// ---------------------------------------------------------------------------
export class ContextManager {
  constructor(opts = {}) {
    this.maxTokens = opts.maxTokens ?? 4096;
    this.tokenEstimate = opts.tokenEstimate ?? ((s) => Math.max(0, Math.ceil(String(s ?? '').length / 4)));
    this.system = opts.system ?? '';
    this.messages = Array.isArray(opts.messages) ? opts.messages.map((m) => ({ ...m })) : [];
    this.droppedTotal = 0;
  }

  estimate(s) { return this.tokenEstimate(s); }

  attach(item) {
    this.messages.push({ role: item?.role ?? 'user', content: item?.content ?? '', priority: item?.priority ?? 0 });
    return this.messages.length;
  }

  setBudget(tokens) {
    if (Number.isFinite(tokens) && tokens > 0) this.maxTokens = tokens;
    return { maxTokens: this.maxTokens };
  }

  _render(messages, sections, memoryText) {
    const parts = [];
    if (sections?.system !== false && this.system) parts.push(`<system>\n${this.system}\n</system>`);
    if (sections?.messages !== false) {
      for (const m of messages) parts.push(`<${m.role}>\n${m.content}\n</${m.role}>`);
    }
    if (sections?.memory && memoryText) parts.push(`<memory>\n${memoryText}\n</memory>`);
    return parts.join('\n');
  }

  assemble(opts = {}) {
    const sections = opts.sections ?? { system: true, messages: true, memory: false };
    const memoryText = opts.memory ?? '';
    const budget = opts.maxTokens ?? this.maxTokens;
    let messages = this.messages;
    let dropped = 0;
    let text = this._render(messages, sections, memoryText);
    let tokens = this.estimate(text);
    // 从最旧消息开始裁剪，直到不超预算（非破坏：不改 this.messages）
    while (tokens > budget && messages.length) {
      messages = messages.slice(1);
      dropped += 1;
      text = this._render(messages, sections, memoryText);
      tokens = this.estimate(text);
    }
    this.droppedTotal += dropped;
    return { text, tokens, dropped, budget, overBudget: tokens > budget };
  }

  stats() {
    return { maxTokens: this.maxTokens, messages: this.messages.length, droppedTotal: this.droppedTotal };
  }
}

// ---------------------------------------------------------------------------
// MemoryManager —— 短期（环缓冲）/ 长期（JSONL 持久化）/ 分页
// ---------------------------------------------------------------------------
function sanitizeSession(id) {
  const s = String(id ?? 'default').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
  return s || 'default';
}

export class MemoryManager {
  constructor(opts = {}) {
    this.short = new Map(); // sessionId -> [{id,role,content,ts}]
    this.shortCap = opts.shortCap ?? 20;
    this.root = opts.root ?? join(process.cwd(), '.dsh', 'aios', 'memory');
    this.pageSize = opts.pageSize ?? 10;
  }

  _file(sessionId) { return join(this.root, `${sanitizeSession(sessionId)}.jsonl`); }

  append({ sessionId = 'default', content = '', role = 'note', scope = 'both' } = {}) {
    const rec = { id: `${sanitizeSession(sessionId)}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`, role, content: String(content), ts: new Date().toISOString() };
    if (scope === 'short' || scope === 'both') {
      const arr = this.short.get(sessionId) ?? [];
      arr.push(rec);
      while (arr.length > this.shortCap) arr.shift();
      this.short.set(sessionId, arr);
    }
    if (scope === 'long' || scope === 'both') {
      mkdirSync(this.root, { recursive: true });
      appendFileSync(this._file(sessionId), `${JSON.stringify(rec)}\n`);
    }
    return { id: rec.id, shortLen: (this.short.get(sessionId) ?? []).length, scope };
  }

  read({ sessionId = 'default', page = 0, pageSize = this.pageSize, scope = 'long' } = {}) {
    const all = scope === 'short' ? (this.short.get(sessionId) ?? []) : this._load(sessionId);
    const size = Math.max(1, Number.isFinite(pageSize) ? pageSize : this.pageSize);
    const total = all.length;
    const pages = Math.max(1, Math.ceil(total / size));
    const p = Math.max(0, Math.min(Number.isFinite(page) ? page : 0, pages - 1));
    const start = p * size;
    const items = all.slice(start, start + size);
    return { items, page: p, pageSize: size, total, pages, hasMore: start + size < total, scope };
  }

  clear(sessionId = 'default') {
    this.short.delete(sessionId);
    const f = this._file(sessionId);
    if (existsSync(f)) rmSync(f, { force: true });
    return { cleared: true, sessionId };
  }

  _load(sessionId) {
    const f = this._file(sessionId);
    if (!existsSync(f)) return [];
    return readFileSync(f, 'utf8')
      .split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  }

  stats() { return { shortSessions: this.short.size, shortCap: this.shortCap, pageSize: this.pageSize, root: this.root }; }
}

// ---------------------------------------------------------------------------
// StorageManager —— 路径白名单
// ---------------------------------------------------------------------------
export class StorageManager {
  constructor(opts = {}) {
    this.whitelist = (opts.whitelist ?? []).map((p) => resolve(p));
    this.readonly = opts.readonly === true;
  }

  allow(path) {
    const r = resolve(path);
    return this.whitelist.some((w) => r === w || r.startsWith(w + sep));
  }

  _assert(p) {
    if (!this.allow(p)) throw new OperatorError(ERR.CALL_NOT_ALLOWED, `storage: path outside whitelist: ${p}`);
  }

  read(path) {
    this._assert(path);
    const r = resolve(path);
    if (!existsSync(r)) throw new OperatorError(ERR.OPERATOR_NOT_FOUND, `storage.read: not found: ${path}`);
    return { path, bytes: readFileSync(r, 'utf8') };
  }

  write(path, data) {
    if (this.readonly) throw new OperatorError(ERR.CALL_NOT_ALLOWED, 'storage.write: readonly store');
    this._assert(path);
    const r = resolve(path);
    mkdirSync(dirname(r), { recursive: true });
    const s = String(data ?? '');
    writeFileSync(r, s);
    return { path, bytes: Buffer.byteLength(s) };
  }

  list(dir = '.') {
    this._assert(dir);
    const r = resolve(dir);
    if (!existsSync(r)) return { dir, entries: [] };
    return { dir, entries: readdirSync(r, { withFileTypes: true }).map((e) => ({ name: e.name, type: e.isDirectory() ? 'dir' : 'file' })) };
  }

  stats() { return { whitelist: this.whitelist.slice(), readonly: this.readonly }; }
}

// ---------------------------------------------------------------------------
// ToolManager —— 算子查找 / 权限
// ---------------------------------------------------------------------------
export class ToolManager {
  constructor(opts = {}) {
    this.byId = opts.byId ?? new Map();
    this.allow = opts.allow ? new Set(opts.allow) : new Set(['*']);
  }

  allowed(opId) { return this.allow.has('*') || this.allow.has(opId); }

  resolve(opId) {
    const e = this.byId.get(opId);
    return e ? { id: opId, domain: e.domain, level: e.level } : null;
  }

  list() {
    const out = [];
    for (const [id, e] of this.byId) if (this.allowed(id)) out.push({ id, domain: e.domain, level: e.level });
    return out;
  }

  stats() { return { allow: [...this.allow], total: this.byId.size, permitted: this.list().length }; }
}

// ---------------------------------------------------------------------------
// Scheduler —— FIFO / 优先级 / 抢占 / 取消，队列 + 并发上限
//   process ctx：每个 submit 即一个 agent 进程；sessionId 标识会话（每会话一进程）。
//   抢占为协作式：调度器把 victim.cancelToken.cancelled 置位，任务在下一次检查时让出，
//   被重新入队后以 runs+1 恢复执行。
// ---------------------------------------------------------------------------
export class Scheduler {
  constructor(opts = {}) {
    this.maxConcurrent = opts.maxConcurrent ?? 2;
    this.mode = opts.mode ?? 'fifo'; // 'fifo' | 'priority'
    this.preempt = opts.preempt === true;
    this.now = opts.now ?? (() => Date.now());
    this._queue = [];
    this._running = new Map();
    this._done = [];
    this._events = [];
    this._seq = 0;
    this._waiters = [];
  }

  submit({ sessionId = 'default', priority = 0, fn, cancelToken } = {}) {
    const proc = {
      id: `proc-${++this._seq}`,
      seq: this._seq,
      sessionId,
      priority,
      fn,
      status: 'pending',
      runs: 0,
      preempted: false,
      cancelToken: cancelToken ?? { cancelled: false },
      result: undefined,
      error: null,
      startedAt: null,
      endedAt: null,
    };
    this._queue.push(proc);
    this._log('submit', proc);
    this._sortQueue();
    this._preemptIfNeeded(proc);
    this._schedule();
    return proc;
  }

  cancel(id) {
    const r = this._running.get(id);
    if (r) { r.cancelToken.cancelled = true; r.preempted = false; this._log('cancel', r); return true; }
    const q = this._queue.find((p) => p.id === id);
    if (q) { q.cancelToken.cancelled = true; this._log('cancel', q); return true; }
    return false;
  }

  wait() {
    if (!this._queue.length && !this._running.size) return Promise.resolve();
    return new Promise((res) => this._waiters.push(res));
  }

  session(sessionId) {
    return this._done.concat(this._queue).concat([...this._running.values()])
      .filter((p) => p.sessionId === sessionId)
      .sort((a, b) => a.seq - b.seq);
  }

  events() { return this._events.slice(); }
  stats() { return { queued: this._queue.length, running: this._running.size, done: this._done.length, events: this._events.length, total: this._seq, maxConcurrent: this.maxConcurrent, mode: this.mode, preempt: this.preempt }; }

  _sortQueue() {
    this._queue.sort(this.mode === 'priority'
      ? (a, b) => b.priority - a.priority || a.seq - b.seq
      : (a, b) => a.seq - b.seq);
  }

  _preemptIfNeeded(newProc) {
    if (!this.preempt || this.mode !== 'priority') return;
    const running = [...this._running.values()].filter((p) => !p.preempted);
    if (!running.length) return;
    const victim = running.reduce((a, b) => (a.priority <= b.priority ? a : b));
    if (victim.priority >= newProc.priority) return;
    victim.preempted = true;
    victim.cancelToken.cancelled = true;
    this._log('preempt', victim, { by: newProc.id });
  }

  _schedule() {
    while (this._running.size < this.maxConcurrent && this._queue.length) {
      this._launch(this._queue.shift());
    }
    this._flushWaiters();
  }

  async _launch(proc) {
    if (proc.cancelToken.cancelled && !proc.preempted) { this._finish(proc, 'cancelled'); return; }
    proc.status = 'running';
    proc.runs += 1;
    proc.startedAt = this.now();
    this._running.set(proc.id, proc);
    this._log('start', proc);
    let err = null;
    try {
      proc.result = await proc.fn({ id: proc.id, sessionId: proc.sessionId, priority: proc.priority, cancelToken: proc.cancelToken });
    } catch (e) { err = e; }
    this._running.delete(proc.id);
    proc.endedAt = this.now();
    if (proc.preempted) {
      proc.preempted = false;
      proc.cancelToken.cancelled = false; // 复位以便恢复
      proc.status = 'pending';
      this._queue.push(proc);
      this._sortQueue();
      this._log('requeue', proc);
      this._schedule();
      return;
    }
    if (proc.cancelToken.cancelled) this._finish(proc, 'cancelled');
    else if (err) { proc.error = err; this._finish(proc, 'error'); }
    else this._finish(proc, 'done');
  }

  _finish(proc, status) {
    proc.status = status;
    this._done.push(proc);
    this._log('finish', proc, { status });
    this._schedule();
    this._flushWaiters();
  }

  _flushWaiters() {
    if (!this._queue.length && !this._running.size && this._waiters.length) {
      const ws = this._waiters; this._waiters = [];
      for (const w of ws) w();
    }
  }

  _log(event, proc, extra = {}) {
    this._events.push({ t: this.now(), event, id: proc.id, priority: proc.priority, runs: proc.runs, ...extra });
  }
}

// ---------------------------------------------------------------------------
// Syscall —— 全部经 operator-runtime 的预算/循环/调用树
// ---------------------------------------------------------------------------
export function createSyscalls(rt, managers, opts = {}) {
  const feedbackBus = opts.feedbackBus ?? null;
  const closedLoop = opts.closedLoop ?? null;

  const deny = (opId) => {
    const node = { opId, status: 'not_allowed', code: ERR.CALL_NOT_ALLOWED, result: { code: ERR.CALL_NOT_ALLOWED, opId } };
    const opResult = normalizeOperatorResult(node);
    if (feedbackBus && typeof feedbackBus.submit === 'function') {
      feedbackBus.submit({
        opId,
        status: opResult.status,
        score: opResult.score,
        confidence: opResult.confidence,
        cost: opResult.cost,
        errorType: opResult.error,
      });
    }
    return { ...node, opResult };
  };

  // sys.op.call：统一返回 OperatorResult（附 opResult 字段）并提交反馈；拒绝路径不经 rt.call。
  const callOp = (opId, input, o) => managers.tool.allowed(opId)
    ? rt.call(opId, input ?? {}, o)
    : Promise.resolve(deny(opId));

  const table = {
    'sys.op.call': callOp,

    'sys.context.assemble': (o = {}) => rt.call('manager.context', { action: 'assemble', sections: o.sections, memory: o.memory, maxTokens: o.maxTokens }),

    'sys.memory.read': (o = {}) => rt.call('manager.memory', { action: 'read', sessionId: o.sessionId, page: o.page, pageSize: o.pageSize, scope: o.scope }),

    'sys.memory.write': (o = {}) => rt.call('manager.memory', { action: 'append', sessionId: o.sessionId, content: o.content, role: o.role, scope: o.scope }),

    'sys.storage.read': (o = {}) => rt.call('manager.storage', { action: 'read', path: typeof o === 'string' ? o : o.path }),

    'sys.storage.write': (o = {}) => rt.call('manager.storage', { action: 'write', path: typeof o === 'string' ? o : o.path, data: o.data }),

    'sys.storage.list': (o = {}) => rt.call('manager.storage', { action: 'list', dir: typeof o === 'string' ? o : (o.dir ?? o.path ?? '.') }),

    'sys.tool.list': () => rt.call('manager.tool', { action: 'list' }),
  };

  // 新增闭环 syscall：sys.loop.run(goal, plan) 走 feedback/closed-loop。
  if (closedLoop) {
    table['sys.loop.run'] = (goal, plan, o = {}) => {
      const steps = Array.isArray(plan) ? plan : (plan?.steps ?? plan?.ops ?? null);
      const runOpts = { ...(o ?? {}) };
      if (steps) runOpts.planner = () => ({ goal, steps });
      return closedLoop.run(goal, runOpts);
    };
  }

  const call = (name, ...args) => {
    const fn = table[name];
    if (!fn) return Promise.reject(new OperatorError(ERR.OPERATOR_NOT_FOUND, `unknown syscall: ${name}`));
    return fn(...args);
  };

  return Object.assign({ call, names: Object.keys(table) }, table);
}

// ---------------------------------------------------------------------------
// 内核工厂（v0.2.0：feedbackBus / closedLoop 注入 + sys.loop.run）
// ---------------------------------------------------------------------------
export function createAiosKernel(opts = {}) {
  const registry = opts.registry ?? loadRegistry(REGISTRY_PATH);
  const kernelRegistry = buildKernelRegistry(registry, opts.entries ?? AIOS_ENTRIES);

  // 反馈总线：未注入时默认建一个仅内存（不落盘）的 bus，保证 sys.op.call / closed-loop 总有反馈可提交。
  const feedbackBus = opts.feedbackBus ?? createFeedbackBus({ jsonlPath: null });

  const managers = {
    context: new ContextManager(opts.context),
    memory: new MemoryManager(opts.memory),
    storage: new StorageManager(opts.storage),
    tool: new ToolManager({ byId: kernelRegistry.byId, allow: opts.tool?.allow }),
  };

  // 能力算子 handler 内部自带 deps.feedback 提交；这里不给 handlers 注入 feedback，
  // 反馈统一由 createRuntime 的 feedbackBus 在每次顶层 call 归一后提交，避免双重计数。
  const handlers = {
    ...createL0Handlers({ managers }),
    ...createManagerHandlers({ managers }),
  };

  const rt = createRuntime(kernelRegistry, {
    handlers,
    traceFile: null,
    enforceCanCall: opts.enforceCanCall === true,
    feedbackBus,
  });

  const scheduler = new Scheduler(opts.scheduler);

  // closed-loop：默认接 kernel 的 runtime 作为 operator 执行器（走 kernel registry + 预算/调用树），
  // 并复用同一 feedbackBus；调用方可注入自己的 closedLoop / closedLoopOpts 覆盖。
  const closedLoop = opts.closedLoop ?? createClosedLoop({
    bus: feedbackBus,
    executor: async (opId, input, ctx = {}) => {
      const node = await rt.call(opId, input ?? {}, {
        budget: ctx.runtimeBudget ?? { maxDepth: 4, maxCalls: 24 },
        cancelToken: ctx.cancelToken,
        sessionId: ctx.sessionId,
        planId: ctx.planId,
      });
      return normalizeOpNode(node);
    },
    ...(opts.closedLoopOpts ?? {}),
  });

  const syscall = createSyscalls(rt, managers, { ...opts, feedbackBus, closedLoop });

  return {
    registry: kernelRegistry,
    runtime: rt,
    managers,
    handlers,
    scheduler,
    syscall,
    feedbackBus,
    closedLoop,
    call: (opId, input, o) => rt.call(opId, input, o),
    run: (plan, o) => rt.run(plan, o),
    stats: () => ({
      operators: kernelRegistry.entries.length,
      l0: kernelRegistry.counts.l0,
      l1: kernelRegistry.counts.l1,
      runtime: rt.stats(),
      scheduler: scheduler.stats(),
      context: managers.context.stats(),
      memory: managers.memory.stats(),
      storage: managers.storage.stats(),
      tool: managers.tool.stats(),
      feedback: feedbackBus.stats(),
    }),
  };
}

/** 向后兼容别名：旧调用方 import { createKernel } 仍可用。 */
export const createKernel = createAiosKernel;

// ---------------------------------------------------------------------------
// 直接运行：演示各 syscall + 调度，打印统计
// ---------------------------------------------------------------------------
async function main() {
  const kernel = createKernel({});
  const m = await kernel.syscall['sys.memory.write']({ sessionId: 'demo', content: 'hello aios', scope: 'both' });
  const r = await kernel.syscall['sys.memory.read']({ sessionId: 'demo' });
  const c = await kernel.syscall['sys.context.assemble']({});
  const t = await kernel.syscall['sys.tool.list']();
  process.stdout.write(`${JSON.stringify({ stats: kernel.stats(), memWrite: m.result, memRead: r.result, ctxTokens: c.result?.tokens, tools: t.result?.length, trace: kernel.runtime.getTrace().length }, null, 2)}\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(e); process.exitCode = 1; });
}
