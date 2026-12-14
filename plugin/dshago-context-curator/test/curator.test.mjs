import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RadixTree, stablePrefixCheck, cacheAwareOrder, estimateSavings } from '../index.js';

test('RadixTree longestPrefix and hitRate', () => {
  const t = new RadixTree();
  t.insert('hello world');
  t.insert('help');
  assert.equal(t.longestPrefix('hello'), 5);
  assert.equal(t.longestPrefix('helpful'), 4);
  assert.equal(t.longestPrefix('xyz'), 0);
  const r = t.hitRate(['hello', 'helpful', 'xyz']);
  assert.equal(r.hits, 9); // 5 + 4 + 0
  assert.equal(r.totalChars, 5 + 7 + 3);
  assert.ok(r.ratio > 0 && r.ratio < 1);
});

test('RadixTree empty safety', () => {
  const t = new RadixTree();
  assert.equal(t.longestPrefix(null), 0);
  assert.equal(t.longestPrefix(''), 0);
  assert.deepEqual(t.hitRate([]), { hits: 0, totalChars: 0, ratio: 0 });
});

test('RadixTree evictLRU reduces node count', () => {
  const t = new RadixTree();
  t.insert('aaaa');
  t.insert('bbbb');
  const before = t.nodeCount;
  assert.ok(before > 2);
  const evicted = t.evictLRU(2);
  assert.ok(evicted >= 0);
  assert.ok(t.nodeCount <= 2);
});

test('stablePrefixCheck detects stable vs changed', () => {
  const a = [
    { role: 'system', content: 'You are a curator.' },
    { role: 'user', content: 'Task one.' },
  ];
  const b = [
    { role: 'system', content: 'You are a curator.' },
    { role: 'user', content: 'Task one.' },
    { role: 'assistant', content: 'reply' },
  ];
  assert.equal(stablePrefixCheck(a, b).stable, true);
  const c = [
    { role: 'system', content: 'You are a DIFFERENT curator.' },
    { role: 'user', content: 'Task one.' },
  ];
  const r = stablePrefixCheck(a, c);
  assert.equal(r.stable, false);
  assert.ok(r.changedAt >= 0);
});

test('cacheAwareOrder non-mutating and idempotent', () => {
  const input = [
    { role: 'user', content: 'task' },
    { role: 'system', content: 'sys' },
    { role: 'assistant', content: 'fact' },
  ];
  const snapshot = JSON.stringify(input);
  const out1 = cacheAwareOrder(input);
  assert.equal(JSON.stringify(input), snapshot, 'input must not change');
  const out2 = cacheAwareOrder(out1);
  assert.deepEqual(out2, out1, 'must be idempotent');
  assert.equal(out1[0].role, 'system');
  assert.equal(out1[out1.length - 1].role, 'user');
});

test('cacheAwareOrder empty safety', () => {
  assert.deepEqual(cacheAwareOrder(null), []);
  assert.deepEqual(cacheAwareOrder([]), []);
});

test('estimateSavings returns token estimate', () => {
  const r = estimateSavings(['hello world', 'hello there', 'xyz']);
  assert.equal(r.totalChars, 11 + 11 + 3);
  assert.ok(r.savedChars > 0);
  assert.equal(r.estimatedTokens, Math.round(r.savedChars / 4));
  assert.ok(r.ratio > 0 && r.ratio < 1);
});
