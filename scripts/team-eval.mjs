import { dispatch, BudgetBucket } from '../plugin/dshago-team/index.js';

const SKILLS = ['A', 'B', 'C', 'D'];
const N = 30;
const W = 4;
const tid = (k) => `T${String(k).padStart(2, '0')}`;

const tasks = [];
for (let i = 0; i < N; i++) {
  const deps = [];
  if (i >= 4) deps.push(i - 4); // 4 条并行链
  if (i === 20) deps.push(19); // 跨链汇合点
  tasks.push({
    id: tid(i),
    deps: [...new Set(deps)].map(tid),
    priority: (i * 7) % 10,
    requires: [SKILLS[i % 4]],
    cost: 1 + (i % 5),
  });
}

const workers = [
  { id: 'W0', skills: ['A', 'B'], cost: 3, speed: 0.8, capacity: 60 },
  { id: 'W1', skills: ['B', 'C'], cost: 2, speed: 1.0, capacity: 60 },
  { id: 'W2', skills: ['C', 'D'], cost: 1, speed: 1.5, capacity: 40 },
  { id: 'W3', skills: ['A', 'D'], cost: 2, speed: 1.2, capacity: 60 },
];

function simulate(tasks, assign, workers) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const finish = new Map();
  const busy = new Map(workers.map((w) => [w.id, 0]));
  const indeg = new Map();
  const adj = new Map();
  for (const t of tasks) {
    indeg.set(t.id, 0);
    adj.set(t.id, []);
  }
  for (const t of tasks) {
    for (const d of t.deps) {
      indeg.set(t.id, indeg.get(t.id) + 1);
      if (!adj.has(d)) adj.set(d, []);
      adj.get(d).push(t.id);
    }
  }
  const q = tasks.filter((t) => t.deps.length === 0).map((t) => t.id);
  const order = [];
  while (q.length) {
    const id = q.shift();
    order.push(id);
    for (const n of adj.get(id) || []) {
      indeg.set(n, indeg.get(n) - 1);
      if (indeg.get(n) === 0) q.push(n);
    }
  }
  let makespan = 0;
  let totalCost = 0;
  for (const id of order) {
    const t = byId.get(id);
    const wid = assign.get(id);
    const w = workers.find((x) => x.id === wid);
    const depMax = Math.max(0, ...t.deps.map((d) => finish.get(d) || 0));
    const start = Math.max(depMax, busy.get(wid));
    const dur = t.cost / w.speed;
    const f = start + dur;
    finish.set(id, f);
    busy.set(wid, f);
    totalCost += t.cost * w.cost;
    makespan = Math.max(makespan, f);
  }
  return { makespan, totalCost, busy };
}

const staticAssign = new Map();
tasks.forEach((t, i) => staticAssign.set(t.id, workers[i % W].id));
const staticRes = simulate(tasks, staticAssign, workers);

const cnetWorkers = workers.map((w) => ({ ...w, load: 0, budget: new BudgetBucket(w.capacity, 0) }));
const cnet = dispatch(tasks, cnetWorkers);
const cnetAssign = new Map();
for (const l of cnet.layers) for (const a of l.layer) cnetAssign.set(a.task.id, a.worker.id);
const cnetRes = simulate(tasks, cnetAssign, workers);

const fmt = (n) => n.toFixed(2);
console.log('## 30 任务 × 4 worker 对比\n');
console.log('| 策略 | 完成时间 makespan | 总成本 | 未分配 |');
console.log('| --- | --- | --- | --- |');
console.log(`| 静态均分 | ${fmt(staticRes.makespan)} | ${fmt(staticRes.totalCost)} | 0 |`);
console.log(`| Contract Net | ${fmt(cnetRes.makespan)} | ${fmt(cnetRes.totalCost)} | ${cnet.unassigned.length} |`);
