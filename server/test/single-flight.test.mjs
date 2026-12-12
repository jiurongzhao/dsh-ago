import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { createSingleFlight } = require('../single-flight.js')

test('同一 key 只执行一次', async () => {
  const sf = createSingleFlight()
  let calls = 0
  const fn = async () => { calls += 1; await new Promise((r) => setTimeout(r, 20)); return calls }
  const [a, b, c] = await Promise.all([sf.run('k', fn), sf.run('k', fn), sf.run('k', fn)])
  assert.equal(calls, 1)
  assert.deepEqual([a, b, c], [1, 1, 1])
})

test('不同 key 各自执行', async () => {
  const sf = createSingleFlight()
  let calls = 0
  const fn = async () => { calls += 1; return calls }
  await Promise.all([sf.run('a', fn), sf.run('b', fn)])
  assert.equal(calls, 2)
})

test('结束后释放，后续请求重新执行', async () => {
  const sf = createSingleFlight()
  let calls = 0
  const fn = async () => { calls += 1 }
  await sf.run('k', fn)
  assert.equal(sf.inflight, 0)
  await sf.run('k', fn)
  assert.equal(calls, 2)
})

test('失败不缓存，下一次会重试', async () => {
  const sf = createSingleFlight()
  let calls = 0
  const bad = async () => { calls += 1; throw new Error('boom') }
  await assert.rejects(() => sf.run('k', bad))
  await assert.rejects(() => sf.run('k', bad))
  assert.equal(calls, 2)
  assert.equal(sf.inflight, 0)
})
