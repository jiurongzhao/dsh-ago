import test from 'node:test'
import assert from 'node:assert/strict'
import { validateCall, extractJson } from './validate-tool-call.mjs'

const tools = [
  { name: 'bash', parameters: { command: { type: 'string', required: true }, description: { type: 'string', required: true } } },
  { name: 'grep', parameters: { pattern: { type: 'string', required: true }, include: { type: 'string', enum: ['*.ts', '*.js'] } } },
]

test('合法调用通过', () => {
  assert.equal(validateCall(tools, { name: 'bash', arguments: { command: 'ls', description: 'list' } }).ok, true)
})

test('未知工具被拒', () => {
  assert.equal(validateCall(tools, { name: 'nope', arguments: {} }).ok, false)
})

test('跨工具参数被拒（oneOf 想防的语义错配）', () => {
  const r = validateCall(tools, { name: 'read', arguments: { command: 'x' } })
  assert.equal(r.ok, false)
  const r2 = validateCall(tools, { name: 'bash', arguments: { command: 'ls', pattern: 'x', description: 'd' } })
  assert.equal(r2.ok, false)
  assert.match(r2.errors.join(','), /不接受参数 pattern/)
})

test('缺必填参数被拒', () => {
  const r = validateCall(tools, { name: 'bash', arguments: { command: 'ls' } })
  assert.equal(r.ok, false)
  assert.match(r.errors.join(','), /缺少必填参数 description/)
})

test('类型与枚举校验', () => {
  assert.equal(validateCall(tools, { name: 'grep', arguments: { pattern: 'x', include: '*.py' } }).ok, false)
  assert.equal(validateCall(tools, { name: 'grep', arguments: { pattern: 'x', include: '*.ts' } }).ok, true)
})

test('extractJson 容忍噪声', () => {
  assert.deepEqual(extractJson('前缀 {"name":"bash","arguments":{}} 后缀'), { name: 'bash', arguments: {} })
  assert.equal(extractJson('没有 JSON'), null)
})
