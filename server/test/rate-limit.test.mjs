import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { createBucket, createLimiter, fromEnv } = require('../rate-limit.js')

test('突发用尽后拒绝，并给出 Retry-After', () => {
  let t = 0
  const b = createBucket({ capacity: 3, refillPerSec: 1, now: () => t })
  assert.equal(b.take().ok, true)
  assert.equal(b.take().ok, true)
  assert.equal(b.take().ok, true)
  const denied = b.take()
  assert.equal(denied.ok, false)
  assert.ok(denied.retryAfterSec >= 1)
})

test('按时间匀速恢复', () => {
  let t = 0
  const b = createBucket({ capacity: 1, refillPerSec: 1, now: () => t })
  assert.equal(b.take().ok, true)
  assert.equal(b.take().ok, false)
  t = 1000
  assert.equal(b.take().ok, true)
  assert.equal(b.take().ok, false)
})

test('容量上限不会被无限累积', () => {
  let t = 0
  const b = createBucket({ capacity: 2, refillPerSec: 10, now: () => t })
  t = 60_000
  b.take()
  b.take()
  assert.equal(b.take().ok, false)
})

test('不同 key 互不影响', () => {
  let t = 0
  const l = createLimiter({ capacity: 1, refillPerSec: 0.001, now: () => t })
  assert.equal(l.take('/a').ok, true)
  assert.equal(l.take('/b').ok, true)
  assert.equal(l.take('/a').ok, false)
  assert.equal(l.take('/b').ok, false)
})

test('fromEnv：0 关闭、默认 120/分钟', () => {
  assert.equal(fromEnv({ DSHAGO_RATE_LIMIT: '0' }), null)
  const l = fromEnv({})
  assert.ok(l)
  assert.ok(l.size === 0)
})

test('prune 限制桶数量', () => {
  const l = createLimiter({ capacity: 5, refillPerSec: 1, now: () => 0 })
  for (let i = 0; i < 50; i++) l.take(`/p${i}`)
  l.prune(10)
  assert.ok(l.size <= 10 + 1)
})
