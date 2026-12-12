#!/usr/bin/env node
/**
 * 工具定义 → 约束解码用的 JSON Schema（#183/#184）。
 *
 * 背景：LLM 工具调用的参数是「每个工具一套」，而 llama.cpp 的 json_schema 约束是
 * 整份 schema。如果只把所有工具参数合并成一个大对象（flat 模式），模型可能生成
 * 「read_file 却带 cmd 参数」这类语义错配。用 oneOf 把「工具名 ↔ 参数集」绑定，
 * 语法层面就排除了这种错配。
 *
 * 输入（DSH 的 tools.register/defineTool 形状，参数表是简化的 param → {type, enum, items, required}）：
 *   [{"name":"bash","description":"…","parameters":{"command":{"type":"string","required":true}}}]
 *
 * 输出：JSON Schema（oneOf 模式或 flat 模式），可直接喂 llama-server 的 json_schema。
 *
 * 用法：
 *   node tools/llama/schema-gen.mjs --tools tools.json --out schema.json [--mode oneof|flat] [--no-desc]
 */
import { readFileSync, writeFileSync } from 'node:fs'

/** 简化参数类型 → JSON Schema 属性。 */
export function paramToSchema(p) {
  const out = {}
  switch (p.type) {
    case 'string': out.type = 'string'; break
    case 'number': out.type = 'number'; break
    case 'integer': out.type = 'integer'; break
    case 'boolean': out.type = 'boolean'; break
    case 'array':
      out.type = 'array'
      out.items = p.items ? paramToSchema(p.items) : { type: 'string' }
      break
    case 'object':
      out.type = 'object'
      break
    default:
      out.type = 'string'
  }
  if (Array.isArray(p.enum)) out.enum = p.enum.slice()
  if (p.description && !p.__noDesc) out.description = p.description
  return out
}

function argsSchema(tool, noDesc) {
  const props = {}
  const required = []
  for (const [key, p] of Object.entries(tool.parameters ?? {})) {
    const copy = { ...p }
    if (noDesc) copy.description = undefined
    props[key] = paramToSchema(copy)
    if (p.required === true) required.push(key)
  }
  const s = { type: 'object', properties: props, additionalProperties: false }
  if (required.length) s.required = required
  return s
}

/** oneOf：每个工具一个分支，name 用 const 绑定，arguments 只允许该工具的参数。 */
export function oneOfSchema(tools, { noDesc = false } = {}) {
  const branches = tools.map((t) => ({
    type: 'object',
    properties: {
      name: { const: t.name },
      arguments: argsSchema(t, noDesc),
    },
    required: ['name', 'arguments'],
    additionalProperties: false,
  }))
  return {
    type: 'object',
    oneOf: branches,
  }
}

/** flat：工具名 enum + 参数并集（旧做法，用于对照实验）。 */
export function flatSchema(tools, { noDesc = false } = {}) {
  const names = tools.map((t) => t.name)
  const props = {}
  for (const t of tools) {
    for (const [key, p] of Object.entries(t.parameters ?? {})) {
      if (!(key in props)) {
        const copy = { ...p }
        if (noDesc) copy.description = undefined
        props[key] = paramToSchema(copy)
      }
    }
  }
  return {
    type: 'object',
    properties: {
      name: { type: 'string', enum: names },
      arguments: { type: 'object', properties: props, additionalProperties: false },
    },
    required: ['name', 'arguments'],
    additionalProperties: false,
  }
}

function main(argv) {
  const args = {}
  for (let i = 2; i < argv.length; i += 2) args[argv[i].replace(/^--/, '')] = argv[i + 1]
  if (!args.tools || !args.out) {
    console.error('用法: schema-gen.mjs --tools tools.json --out schema.json [--mode oneof|flat] [--no-desc]')
    return 2
  }
  const tools = JSON.parse(readFileSync(args.tools, 'utf8'))
  const opts = { noDesc: process.argv.includes('--no-desc') }
  const schema = (args.mode ?? 'oneof') === 'flat' ? flatSchema(tools, opts) : oneOfSchema(tools, opts)
  writeFileSync(args.out, JSON.stringify(schema, null, 2) + '\n')
  console.log(`wrote ${args.out}: mode=${args.mode ?? 'oneof'}, tools=${tools.length}`)
  return 0
}

const isMain = process.argv[1] && process.argv[1].endsWith('schema-gen.mjs')
if (isMain) process.exit(main(process.argv))
