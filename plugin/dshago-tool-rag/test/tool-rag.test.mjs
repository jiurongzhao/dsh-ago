import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toolIndex, selectTools, planDag } from '../index.js';

const TOOLS = [
  { name: 'bash/ls', description: '运行 shell 命令 ls 查看目录和文件列表' },
  { name: 'readFile', description: '读取文本文件内容' },
  { name: 'writeFile', description: '写入或创建文本文件' },
  { name: 'webSearch', description: '联网搜索获取最新信息' },
];

test('BM25 命中：运行 ls 查看目录 → bash/ls', () => {
  const idx = toolIndex(TOOLS);
  const got = selectTools('运行 ls 查看目录', idx, 3);
  assert.ok(got.length > 0, '应有结果');
  assert.equal(got[0].name, 'bash/ls');
});

test('无关输入不入选', () => {
  const idx = toolIndex(TOOLS);
  assert.equal(selectTools('qqzz xyzzy quux', idx, 3).length, 0);
});

test('空输入 / 空索引', () => {
  const idx = toolIndex(TOOLS);
  assert.deepEqual(selectTools('', idx, 3), []);
  assert.deepEqual(selectTools('anything', toolIndex([]), 3), []);
});

test('DAG 分层：A → B/C 并行，D 汇聚', () => {
  const calls = [
    { id: 'A', name: 'a' },
    { id: 'B', name: 'b', dependsOn: ['A'] },
    { id: 'C', name: 'c', dependsOn: ['A'] },
    { id: 'D', name: 'd', dependsOn: ['B', 'C'] },
  ];
  const r = planDag(calls);
  assert.equal(r.hasCycle, false);
  assert.deepEqual(r.layers, [['A'], ['B', 'C'], ['D']]);
  assert.deepEqual(r.order, ['A', 'B', 'C', 'D']);
});

test('环检测', () => {
  const calls = [
    { id: 'A', name: 'a', dependsOn: ['B'] },
    { id: 'B', name: 'b', dependsOn: ['A'] },
  ];
  assert.equal(planDag(calls).hasCycle, true);
});

test('资源依赖：写后读', () => {
  const calls = [
    { id: 'read', name: 'readFile', args: { path: '/tmp/x.json' } },
    { id: 'write', name: 'writeFile', args: { path: '/tmp/x.json' } },
  ];
  const r = planDag(calls);
  assert.equal(r.hasCycle, false);
  assert.ok(r.order.indexOf('write') < r.order.indexOf('read'), 'write 应在 read 之前');
});
