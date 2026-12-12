#!/usr/bin/env node
/**
 * 工具调用语义校验（#186）。
 *
 * 语法合法 ≠ 调用正确：模型可能选错工具、漏必填参数、带别的工具的参数、
 * 或枚举值越界。这里用工具定义做第二道闸（约束解码只能防住「形状」，防不住「语义」）。
 *
 * 用法（CLI）:
 *   node validate-tool-call.mjs --tools tools.json --call '{"name":"bash","arguments":{...}}'
 * 返回码：0 合法；1 非法（stderr 输出原因）。
 */
import { readFileSync } from 'node:fs'

/** 参数类型检查（宽松：number 接受整数，integer 不接受小数）。 */
function typeOk(type, v) {
  switch (type) {
    case 'string': return typeof v === 'string'
    case 'number': return typeof v === 'number' && Number.isFinite(v)
    case 'integer': return Number.isInteger(v)
    case 'boolean': return typeof v === 'boolean'
    case 'array': return Array.isArray(v)
    case 'object': return v !== null && typeof v === 'object' && !Array.isArray(v)
    default: return true
  }
}

/**
 * @param {Array<{name:string, parameters?:Record<string,any>}>} tools
 * @param {{name?:string, arguments?:Record<string,any>}} call
 * @returns {{ok:boolean, errors:string[]}}
 */
export function validateCall(tools, call) {
  const errors = []
  const tool = tools.find((t) => t.name === call?.name)
  if (!tool) {
    return { ok: false, errors: [`未知工具: ${call?.name}`] }
  }
  const args = call.arguments
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, errors: ['arguments 必须是对象'] }
  }
  const defs = tool.parameters ?? {}
  for (const key of Object.keys(args)) {
    if (!(key in defs)) errors.push(`工具 ${tool.name} 不接受参数 ${key}`)
  }
  for (const [key, def] of Object.entries(defs)) {
    const present = key in args
    if (def.required === true && !present) errors.push(`缺少必填参数 ${key}`)
    if (!present) continue
    if (!typeOk(def.type, args[key])) errors.push(`参数 ${key} 类型应为 ${def.type}`)
    if (Array.isArray(def.enum) && !def.enum.includes(args[key])) {
      errors.push(`参数 ${key} 不在枚举内: ${JSON.stringify(args[key])}`)
    }
  }
  return { ok: errors.length === 0, errors }
}

/** 从模型输出里抠出 JSON（容忍前后噪声）。 */
export function extractJson(text) {
  const s = text.indexOf('{')
  const e = text.lastIndexOf('}')
  if (s < 0 || e <= s) return null
  try { return JSON.parse(text.slice(s, e + 1)) } catch { return null }
}

function main(argv) {
  const args = {}
  for (let i = 2; i < argv.length; i += 2) args[argv[i].replace(/^--/, '')] = argv[i + 1]
  if (!args.tools || !args.call) {
    console.error('用法: validate-tool-call.mjs --tools tools.json --call \'{"name":…}\'')
    return 2
  }
  const tools = JSON.parse(readFileSync(args.tools, 'utf8'))
  const call = extractJson(args.call) ?? JSON.parse(args.call)
  const res = validateCall(tools, call)
  if (!res.ok) {
    console.error(res.errors.join('\n'))
    return 1
  }
  console.log('ok')
  return 0
}

const isMain = process.argv[1] && process.argv[1].endsWith('validate-tool-call.mjs')
if (isMain) process.exit(main(process.argv))
