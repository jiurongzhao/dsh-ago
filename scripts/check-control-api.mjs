#!/usr/bin/env node
// 控制面契约校验（无第三方依赖）：用 docs/schema/control-api.schema.json 的规则
// 校验 docs/fixtures/*.json。schema 里只用到子集，校验器实现对应子集。
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const root = new URL('..', import.meta.url).pathname
const schema = JSON.parse(readFileSync(join(root, 'docs/schema/control-api.schema.json'), 'utf8'))

function typeOf(v) {
  if (Array.isArray(v)) return 'array'
  if (v === null) return 'null'
  if (Number.isInteger(v)) return 'integer'
  return typeof v
}
function validate(value, spec, path, errors) {
  if (!spec || typeof spec !== 'object') return
  if (spec.type) {
    const types = Array.isArray(spec.type) ? spec.type : [spec.type]
    const t = typeOf(value)
    const ok = types.some((want) => want === t || (want === 'number' && t === 'integer'))
    if (!ok) { errors.push(`${path}: 期望 ${types.join('|')}，实际 ${t}`); return }
  }
  if ('const' in spec && value !== spec.const) errors.push(`${path}: 期望 const ${JSON.stringify(spec.const)}`)
  if (spec.enum && !spec.enum.includes(value)) errors.push(`${path}: 不在 enum`)
  if (typeof value === 'string') {
    if (spec.minLength && value.length < spec.minLength) errors.push(`${path}: 太短`)
    if (spec.pattern && !new RegExp(spec.pattern).test(value)) errors.push(`${path}: 不匹配 pattern`)
  }
  if (typeof value === 'number' && spec.minimum !== undefined && value < spec.minimum) errors.push(`${path}: < minimum`)
  if (Array.isArray(value) && spec.items) value.forEach((v, i) => validate(v, spec.items, `${path}[${i}]`, errors))
  if (Array.isArray(value) && spec.minItems && value.length < spec.minItems) errors.push(`${path}: 少于 ${spec.minItems} 项`)
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of spec.required ?? []) if (!(key in value)) errors.push(`${path}: 缺少字段 ${key}`)
    const props = spec.properties ?? {}
    for (const [key, sub] of Object.entries(props)) {
      if (key in value) validate(value[key], sub, `${path}.${key}`, errors)
    }
    if (spec.additionalProperties && typeof spec.additionalProperties === 'object') {
      for (const [key, v] of Object.entries(value)) {
        if (key in props) continue
        validate(v, spec.additionalProperties, `${path}.${key}`, errors)
      }
    }
  }
}

const cases = [
  ['docs/fixtures/capabilities.json', 'capabilities'],
  ['docs/fixtures/mode.json', 'mode'],
  ['docs/fixtures/linux-probe.json', 'linuxProbe'],
  ['docs/fixtures/error.json', 'error'],
]
let failed = false
for (const [file, def] of cases) {
  const p = join(root, file)
  if (!existsSync(p)) { console.log(`SKIP ${file}（不存在）`); continue }
  const errors = []
  validate(JSON.parse(readFileSync(p, 'utf8')), schema.definitions[def] ?? schema, '$', errors)
  if (errors.length) { failed = true; console.log(`FAIL ${file}\n  ${errors.join('\n  ')}`) }
  else console.log(`OK   ${file} (${def})`)
}
process.exit(failed ? 1 : 0)
