import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { makeCtrlGate, isValidTicket, sameSecret, CTRL_HEADER } = require('../control-auth.js')

const TICKET = 'a'.repeat(32)

function req(headers = {}) {
  return { headers }
}
function urlOf(qs = '') {
  return new URL(`http://127.0.0.1:8080/__dshago/bridge.json${qs}`)
}

test('未配置票据时门禁关闭（兼容旧行为）', () => {
  for (const v of [undefined, null, '']) {
    const gate = makeCtrlGate(v)
    assert.equal(gate.enabled, false)
    assert.equal(gate.check(req(), urlOf()), true)
    assert.equal(gate.reason, 'not-configured')
  }
})

test('票据格式非法时仍然关闭门禁，不会把控制面锁死', () => {
  for (const bad of ['short', 'has space here', 'x'.repeat(300), '中文票据中文票据中文票据']) {
    const gate = makeCtrlGate(bad)
    assert.equal(gate.enabled, false)
    assert.equal(gate.check(req(), urlOf()), true)
    assert.equal(gate.reason, 'invalid-ticket')
  }
})

test('启用后：无票据拒绝', () => {
  const gate = makeCtrlGate(TICKET)
  assert.equal(gate.enabled, true)
  assert.equal(gate.check(req(), urlOf()), false)
  assert.equal(gate.check(req({ [CTRL_HEADER]: '' }), urlOf()), false)
  assert.equal(gate.check(req(), urlOf('?ctrl=')), false)
})

test('启用后：错误票据拒绝', () => {
  const gate = makeCtrlGate(TICKET)
  assert.equal(gate.check(req({ [CTRL_HEADER]: 'b'.repeat(32) }), urlOf()), false)
  assert.equal(gate.check(req({ [CTRL_HEADER]: TICKET + 'x' }), urlOf()), false)
  assert.equal(gate.check(req(), urlOf('?ctrl=' + 'b'.repeat(32))), false)
})

test('启用后：正确票据放行（header 或 query）', () => {
  const gate = makeCtrlGate(TICKET)
  assert.equal(gate.check(req({ [CTRL_HEADER]: TICKET }), urlOf()), true)
  assert.equal(gate.check(req(), urlOf('?ctrl=' + TICKET)), true)
})

test('sameSecret 不受长度差异影响且不做前缀匹配', () => {
  assert.equal(sameSecret(TICKET, TICKET), true)
  assert.equal(sameSecret(TICKET, TICKET.slice(0, -1)), false)
  assert.equal(sameSecret(TICKET, TICKET + 'a'), false)
  assert.equal(sameSecret('', ''), false)
  assert.equal(sameSecret(undefined, TICKET), false)
})

test('isValidTicket 只接受 hex/base64url 且长度 16–256', () => {
  assert.equal(isValidTicket('a'.repeat(16)), true)
  assert.equal(isValidTicket('a'.repeat(15)), false)
  assert.equal(isValidTicket('a'.repeat(256)), true)
  assert.equal(isValidTicket('a'.repeat(257)), false)
  assert.equal(isValidTicket('abc-def_ghi-jkl_mno'), true)
  assert.equal(isValidTicket('abc def ghi jkl mno'), false)
})
