// @dshago/dshago-team — Contract Net + blackboard task allocation (offline, zero deps).

function normSkills(s) {
  if (!s) return {};
  if (Array.isArray(s)) return Object.fromEntries(s.map((x) => [x, 1]));
  if (typeof s === 'object') return { ...s };
  return {};
}

export class Blackboard {
  constructor() {
    this.tasks = new Map();
    this.completed = new Set();
    this.failed = new Set();
    this._order = 0;
  }

  addTask({ id, deps = [], priority = 0 }) {
    if (this.tasks.has(id)) throw new Error(`duplicate task id: ${id}`);
    const t = { id, deps: [...deps], priority, status: 'pending', result: undefined, error: undefined, order: this._order++ };
    this.tasks.set(id, t);
    return { ...t };
  }

  readyTasks() {
    const ready = [];
    for (const t of this.tasks.values()) {
      if (t.status !== 'pending') continue;
      if (t.deps.every((d) => this.completed.has(d))) ready.push(t);
    }
    ready.sort((a, b) => b.priority - a.priority || a.order - b.order);
    return ready.map((t) => ({ ...t }));
  }

  complete(id, result) {
    const t = this.tasks.get(id);
    if (!t) throw new Error(`unknown task id: ${id}`);
    if (t.status !== 'pending') throw new Error(`task ${id} already ${t.status}`);
    t.status = 'completed';
    t.result = result;
    this.completed.add(id);
    return { ...t };
  }

  fail(id, error) {
    const t = this.tasks.get(id);
    if (!t) throw new Error(`unknown task id: ${id}`);
    if (t.status !== 'pending') throw new Error(`task ${id} already ${t.status}`);
    t.status = 'failed';
    t.error = error;
    this.failed.add(id);
    return { ...t };
  }

  hasCycle() {
    const indeg = new Map();
    const adj = new Map();
    for (const t of this.tasks.values()) {
      if (!indeg.has(t.id)) indeg.set(t.id, 0);
      if (!adj.has(t.id)) adj.set(t.id, []);
      for (const d of t.deps) {
        if (!indeg.has(d)) indeg.set(d, 0);
        indeg.set(t.id, indeg.get(t.id) + 1);
        if (!adj.has(d)) adj.set(d, []);
        adj.get(d).push(t.id);
      }
    }
    const q = [];
    for (const [id, d] of indeg) if (d === 0) q.push(id);
    let visited = 0;
    while (q.length) {
      const id = q.shift();
      visited++;
      for (const n of adj.get(id) || []) {
        indeg.set(n, indeg.get(n) - 1);
        if (indeg.get(n) === 0) q.push(n);
      }
    }
    return visited !== indeg.size;
  }
}

export class ContractNet {
  bid(task, worker) {
    return this._abilityMatch(task, worker) * 0.5 + this._costScore(worker) * 0.3 + this._loadScore(worker) * 0.2;
  }

  award(task, workers) {
    let best = null;
    for (const w of workers) {
      const score = this.bid(task, w);
      if (!best || score > best.score) best = { workerId: w.id, score };
    }
    return best;
  }

  _abilityMatch(task, worker) {
    const req = normSkills(task.requires ?? task.skills);
    const have = normSkills(worker.skills ?? worker.abilities);
    const keys = Object.keys(req);
    if (keys.length === 0) return 1;
    let total = 0;
    for (const [k, lvl] of Object.entries(req)) {
      total += Math.min(Number(have[k] ?? 0), Number(lvl)) / Number(lvl);
    }
    return total / keys.length;
  }

  _costScore(worker) {
    return 1 / (1 + (Number(worker.cost) || 0));
  }

  _loadScore(worker) {
    return 1 / (1 + (Number(worker.load) || 0));
  }
}

export class BudgetBucket {
  constructor(capacity, refillPerSec, clock) {
    this.capacity = capacity;
    this.refillPerSec = refillPerSec;
    this.tokens = capacity;
    this._clock = clock || (() => Date.now() / 1000);
    this.last = this._clock();
  }

  _refill() {
    const now = this._clock();
    const elapsed = now - this.last;
    if (elapsed > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillPerSec);
      this.last = now;
    }
  }

  peek(n) {
    this._refill();
    return this.tokens + 1e-9 >= n;
  }

  tryConsume(n) {
    this._refill();
    if (this.tokens + 1e-9 >= n) {
      this.tokens -= n;
      return true;
    }
    return false;
  }
}

export function dispatch(tasks, workers) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const index = new Map(tasks.map((t, i) => [t.id, i]));
  const indeg = new Map();
  const adj = new Map();
  for (const t of tasks) {
    if (!indeg.has(t.id)) indeg.set(t.id, 0);
    if (!adj.has(t.id)) adj.set(t.id, []);
    for (const d of t.deps || []) {
      if (!indeg.has(d)) indeg.set(d, 0);
      indeg.set(t.id, indeg.get(t.id) + 1);
      if (!adj.has(d)) adj.set(d, []);
      adj.get(d).push(t.id);
    }
  }
  const load = new Map(workers.map((w) => [w.id, Number(w.load) || 0]));
  const budget = new Map(workers.map((w) => {
    const b = w.budget instanceof BudgetBucket ? w.budget : new BudgetBucket(w.budget ?? Infinity, w.refillPerSec ?? 0);
    return [w.id, b];
  }));
  const cn = new ContractNet();
  const layers = [];
  const unassigned = [];
  const q = tasks.filter((t) => (t.deps || []).length === 0).map((t) => t.id);

  while (q.length) {
    const layerIds = [...q];
    q.length = 0;
    layerIds.sort((a, b) => (byId.get(b).priority ?? 0) - (byId.get(a).priority ?? 0) || index.get(a) - index.get(b));
    const layerAssignments = [];
    for (const id of layerIds) {
      const task = byId.get(id);
      const cost = Number(task.cost) || 0;
      const candidates = workers
        .filter((w) => budget.get(w.id).peek(cost))
        .map((w) => ({ ...w, load: load.get(w.id) }));
      if (candidates.length === 0) {
        unassigned.push({ task: { ...task }, reason: 'no-budget' });
      } else {
        const win = cn.award(task, candidates);
        if (!win) {
          unassigned.push({ task: { ...task }, reason: 'no-winner' });
        } else {
          budget.get(win.workerId).tryConsume(cost);
          load.set(win.workerId, load.get(win.workerId) + cost);
          layerAssignments.push({ task: { ...task }, worker: { id: win.workerId, score: win.score } });
        }
      }
      for (const n of adj.get(id) || []) {
        indeg.set(n, indeg.get(n) - 1);
        if (indeg.get(n) === 0) q.push(n);
      }
    }
    layers.push({ layer: layerAssignments });
  }
  return { layers, unassigned };
}

// ---------------------------------------------------------------------------
// DSH Host 工具注册：把离线任务分配库暴露为真正的 DSH 工具。命名导出保持不变。
// ---------------------------------------------------------------------------

const teamDispatchTool = {
  name: 'team_dispatch',
  description:
    '把带依赖的任务集合按 Contract Net（能力匹配 + 成本 + 负载）+ 预算桶分配到一组 worker，返回分层执行计划与未分配项。',
  parameters: {
    type: 'object',
    properties: {
      tasks: {
        type: 'array',
        description: '任务列表，每项含 id、可选 deps/priority/cost/requires',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '任务 id' },
          },
          required: ['id'],
        },
      },
      workers: {
        type: 'array',
        description: 'worker 列表，每项含 id、可选 skills|abilities/cost/load/budget/refillPerSec',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'worker id' },
          },
          required: ['id'],
        },
      },
    },
    required: ['tasks', 'workers'],
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        layers: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              layer: { type: 'array', items: { type: 'object' } },
            },
            required: ['layer'],
          },
        },
        unassigned: { type: 'array', items: { type: 'object' } },
      },
      required: ['layers', 'unassigned'],
    },
    render: (args, value) => {
      const layers = Array.isArray(value?.layers) ? value.layers : [];
      const unassigned = Array.isArray(value?.unassigned) ? value.unassigned : [];
      return [{ type: 'text', text: JSON.stringify({ layers, unassigned }, null, 2) }];
    },
  },
  execute: async (args) => {
    const tasks = (Array.isArray(args?.tasks) ? args.tasks : []).filter((t) => t && t.id != null);
    const workers = (Array.isArray(args?.workers) ? args.workers : []).filter((w) => w && w.id != null);
    return dispatch(tasks, workers);
  },
};

export const inject = ['tools'];

export function apply(ctx) {
  if (typeof ctx?.tools?.register !== 'function') return;
  ctx.tools.register(teamDispatchTool);
}
