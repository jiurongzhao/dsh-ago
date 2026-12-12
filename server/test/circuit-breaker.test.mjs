import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { createBreaker, fromEnv } = require('../circuit-breaker.js')

test('连续失败到阈值后打开，拒绝请求', () => {
  let t = 0
  const b = createBreaker({ failuresToOpen: 3, openMs: 10_000, now: () => t })
  assert.equal(b.allow(), true)
  b.onFailure(); b.onFailure()
  assert.equal(b.allow(), true)
  b.onFailure()
  assert.equal(b.state, 'open')
  assert.equal(b.allow(), false)
  assert.ok(b.retryAfterSec() >= 1)
})

test('openMs 后进入 half-open，只放一个探针', () => {
  let t = 0
  const b = createBreaker({ failuresToOpen: 1, openMs: 5000, now: () => t })
  b.onFailure()
  assert.equal(b.allow(), false)
  t = 5000
  assert.equal(b.state, 'half')
  assert.equal(b.allow(), true)
  assert.equal(b.allow(), false)
})

test('half-open 探针成功即闭合', () => {
  let t = 0
  const b = createBreaker({ failuresToOpen: 1, openMs: 1000, now: () => t })
  b.onFailure()
  t = 1000
  assert.equal(b.allow(), true)
  b.onSuccess()
  assert.equal(b.state, 'closed')
  assert.equal(b.allow(), true)
})

test('half-open 探针失败重新打开', () => {
  let t = 0
  const b = createBreaker({ failuresToOpen: 1, openMs: 1000, now: () => t })
  b.onFailure()
  t = 1000
  assert.equal(b.allow(), true)
  b.onFailure()
  assert.equal(b.state, 'open')
  assert.equal(b.allow(), false)
})

test('fromEnv：DSHAGO_BREAKER=0 关闭', () => {
  assert.equal(fromEnv({ DSHAGO_BREAKER: '0' }), null)
  assert.ok(fromEnv({}))
})
