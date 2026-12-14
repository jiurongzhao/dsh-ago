import test from 'node:test';
import assert from 'node:assert/strict';
import { Blackboard, ContractNet, BudgetBucket, dispatch } from '../index.js';

test('readyTasks 按 priority 降序 + 插入序', () => {
  const bb = new Blackboard();
  bb.addTask({ id: 'a', priority: 1 });
  bb.addTask({ id: 'b', priority: 3 });
  bb.addTask({ id: 'c', priority: 3 });
  bb.addTask({ id: 'd', priority: 9, deps: ['a'] });
  assert.deepEqual(bb.readyTasks().map((t) => t.id), ['b', 'c', 'a']);
});

test('complete 解锁依赖', () => {
  const bb = new Blackboard();
  bb.addTask({ id: 'a' });
  bb.addTask({ id: 'b', deps: ['a'] });
  assert.deepEqual(bb.readyTasks().map((t) => t.id), ['a']);
  bb.complete('a', 'ok');
  assert.deepEqual(bb.readyTasks().map((t) => t.id), ['b']);
  assert.equal(bb.tasks.get('a').result, 'ok');
});

test('hasCycle 环检测', () => {
  const cyc = new Blackboard();
  cyc.addTask({ id: 'a', deps: ['b'] });
  cyc.addTask({ id: 'b', deps: ['a'] });
  assert.equal(cyc.hasCycle(), true);

  const dag = new Blackboard();
  dag.addTask({ id: 'a' });
  dag.addTask({ id: 'b', deps: ['a'] });
  dag.addTask({ id: 'c', deps: ['a'] });
  assert.equal(dag.hasCycle(), false);
});

test('竞标选择最优 worker', () => {
  const cn = new ContractNet();
  const task = { id: 't', requires: ['A', 'B'] };
  const workers = [
    { id: 'w1', skills: ['A'], cost: 10, load: 0 },
    { id: 'w2', skills: ['A', 'B'], cost: 2, load: 0 },
    { id: 'w3', skills: ['A', 'B'], cost: 2, load: 5 },
  ];
  const aw = cn.award(task, workers);
  assert.equal(aw.workerId, 'w2');
});

test('预算拒绝 + 转派', () => {
  const tasks = [
    { id: 't1', cost: 10, requires: [] },
    { id: 't2', cost: 10, requires: [] },
  ];
  const workers = [
    { id: 'poor', skills: [], cost: 1, load: 0, budget: new BudgetBucket(5, 0) },
    { id: 'rich', skills: [], cost: 1, load: 0, budget: new BudgetBucket(100, 0) },
  ];
  const res = dispatch(tasks, workers);
  const all = res.layers.flatMap((l) => l.layer);
  assert.equal(all.length, 2);
  assert.ok(all.every((a) => a.worker.id === 'rich'));
  assert.equal(res.unassigned.length, 0);
});

test('全部预算不足 → unassigned', () => {
  const res = dispatch(
    [{ id: 't', cost: 10 }],
    [{ id: 'w', skills: [], cost: 1, load: 0, budget: new BudgetBucket(1, 0) }],
  );
  assert.equal(res.unassigned.length, 1);
  assert.equal(res.unassigned[0].reason, 'no-budget');
});

test('分层批次', () => {
  const tasks = [
    { id: 'a' },
    { id: 'b' },
    { id: 'c', deps: ['a', 'b'] },
    { id: 'd', deps: ['c'] },
  ];
  const workers = [{ id: 'w', skills: [], cost: 1, load: 0, budget: new BudgetBucket(1000, 0) }];
  const res = dispatch(tasks, workers);
  assert.equal(res.layers.length, 3);
  assert.deepEqual(res.layers[0].layer.map((a) => a.task.id), ['a', 'b']);
  assert.deepEqual(res.layers[1].layer.map((a) => a.task.id), ['c']);
  assert.deepEqual(res.layers[2].layer.map((a) => a.task.id), ['d']);
});
