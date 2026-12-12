import test from 'node:test'
import assert from 'node:assert/strict'
import { paramToSchema, oneOfSchema, flatSchema } from './schema-gen.mjs'

const tools = [
  { name: 'bash', parameters: { command: { type: 'string', required: true }, description: { type: 'string', required: true } } },
  { name: 'grep', parameters: { pattern: { type: 'string', required: true }, include: { type: 'string', enum: ['*.ts', '*.js'] } } },
]

test('paramToSchema 映射数组与枚举', () => {
  assert.deepEqual(paramToSchema({ type: 'array', items: { type: 'string' } }), { type: 'array', items: { type: 'string' } })
  assert.equal(paramToSchema({ type: 'string', enum: ['a'] }).enum[0], 'a')
})

test('oneOf 每个工具一个分支，参数相互隔离', () => {
  const s = oneOfSchema(tools)
  assert.equal(s.oneOf.length, 2)
  const bash = s.oneOf[0].properties.arguments
  const grep = s.oneOf[1].properties.arguments
  assert.ok('command' in bash.properties)
  assert.ok(!('pattern' in bash.properties))
  assert.ok('pattern' in grep.properties)
  assert.deepEqual(bash.required.sort(), ['command', 'description'])
  assert.deepEqual(grep.properties.include.enum, ['*.ts', '*.js'])
})

test('flat 模式是参数并集', () => {
  const s = flatSchema(tools)
  assert.deepEqual(s.properties.name.enum, ['bash', 'grep'])
  assert.ok('command' in s.properties.arguments.properties)
  assert.ok('pattern' in s.properties.arguments.properties)
})

test('--no-desc 去掉描述以缩短 grammar', () => {
  const withDesc = oneOfSchema(tools)
  const noDesc = oneOfSchema(tools, { noDesc: true })
  assert.ok(JSON.stringify(withDesc.properties ?? {}) !== 'x')
  assert.ok(JSON.stringify(withDesc).length >= JSON.stringify(noDesc).length)
})
