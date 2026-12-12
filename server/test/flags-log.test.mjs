import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const flags = require('../flags.js')
const slog = require('../structured-log.js')

test('布尔/整型开关从 env 解析，缺省用默认值', () => {
  const f = flags.resolve({ DSHAGO_PORT_AUTO: '1', DSHAGO_RATE_LIMIT: '60', DSHAGO_BREAKER: '0' })
  assert.equal(f['port-auto'], true)
  assert.equal(f['rate-limit'], 60)
  assert.equal(f['breaker'], false)
  assert.equal(f['breaker-threshold'], 5)
  assert.equal(f['log-json'], false)
})

test('非法值回落到默认值', () => {
  const f = flags.resolve({ DSHAGO_RATE_LIMIT: 'abc', DSHAGO_KEEPALIVE: '' })
  assert.equal(f['rate-limit'], 120)
  assert.equal(f['keepalive'], 32)
})

test('publicView 不含秘密（当前开关表本身无秘密）', () => {
  const v = flags.publicView(flags.resolve({}))
  assert.equal(typeof v['rate-limit'], 'number')
})

test('结构化日志 format 是合法 JSON 且含字段', () => {
  const line = slog.format('warn', ['hello', { a: 1 }], () => 0, 42)
  const o = JSON.parse(line)
  assert.equal(o.level, 'warn')
  assert.equal(o.msg, 'hello {"a":1}')
  assert.equal(o.pid, 42)
  assert.ok(o.ts.endsWith('Z'))
})

test('install 后 console.log 输出 JSON，restore 还原', () => {
  const captured = []
  const orig = console.log
  console.log = (...a) => captured.push(a.join(' '))
  const restore = slog.install()
  console.log('x', { y: 1 })
  restore()
  console.log = orig
  assert.equal(captured.length, 1)
  const o = JSON.parse(captured[0])
  assert.equal(o.level, 'info')
  assert.equal(o.msg, 'x {"y":1}')
})
