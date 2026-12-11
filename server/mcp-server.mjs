#!/usr/bin/env node
/**
 * DSH AGO MCP server（#47，零依赖，stdio JSON-RPC 2.0）。
 *
 * 把 App 的本地控制面暴露成 MCP 工具，供支持 MCP 的编辑器/Agent 调用：
 *   capabilities / metrics / tier / linux-probe / apk-check / root-probe
 *
 * 启动：node server/mcp-server.mjs
 * 协议：stdin/stdout 每行一个 JSON-RPC 消息（MCP stdio 规范）。
 * 鉴权：控制面 token 从 runtime/dshago-bridge.json 读取；只访问 127.0.0.1。
 */
import { createInterface } from 'node:readline'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const RUNTIME = process.env.DSHAGO_RUNTIME || join(HERE, '..')
const BRIDGE = join(RUNTIME, 'dshago-bridge.json')
const PROXY = 'http://127.0.0.1:8080'

function bridge() {
  try {
    if (existsSync(BRIDGE)) return JSON.parse(readFileSync(BRIDGE, 'utf8'))
  } catch { /* 忽略 */ }
  return null
}

async function callControl(method, path, body) {
  const b = bridge()
  if (!b || !b.port || !b.token) throw new Error('控制面未就绪（dshago-bridge.json 缺失）')
  const res = await fetch(`http://127.0.0.1:${b.port}${path}`, {
    method,
    headers: { 'X-DSHAGO-TOKEN': b.token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  try { return JSON.parse(text) } catch { return { status: res.status, text } }
}

async function callProxy(method, path, body) {
  const res = await fetch(`${PROXY}${path}`, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  try { return JSON.parse(text) } catch { return { status: res.status, text } }
}

const TOOLS = [
  {
    name: 'dshago_capabilities',
    description: 'DSH AGO 控制面能力清单（版本/特性/路径/端点）',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: () => callControl('GET', '/v1/capabilities'),
  },
  {
    name: 'dshago_metrics',
    description: '启动打点与运行指标（boot/内存/审计/子进程）',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: () => callProxy('GET', '/__dshago/metrics'),
  },
  {
    name: 'dshago_tier_get',
    description: '读取深控档位（instant/thinking/pro/deep-research）',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: () => callProxy('GET', '/__dshago/mode'),
  },
  {
    name: 'dshago_tier_set',
    description: '设置深控档位（热生效，无需重启）',
    inputSchema: {
      type: 'object',
      properties: { tier: { type: 'string', enum: ['instant', 'thinking', 'pro', 'deep-research'] } },
      required: ['tier'],
      additionalProperties: false,
    },
    run: (args) => callProxy('POST', '/__dshago/mode', { tier: args.tier }),
  },
  {
    name: 'dshago_linux_probe',
    description: '探测内嵌 Linux（rootfast/proot）版本与工作目录',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: () => callControl('GET', '/linux-probe'),
  },
  {
    name: 'dshago_apk_check',
    description: '检查 GitHub 最新 APK（不下载）',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: () => callControl('GET', '/apk-check'),
  },
  {
    name: 'dshago_root_probe',
    description: '用户触发的 root 状态探测（可能弹出授权）',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: () => callControl('POST', '/v1/root-probe'),
  },
]
const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]))

function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`)
}
function fail(id, code, message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`)
}

async function handle(msg) {
  const { id, method, params } = msg
  if (method === undefined) return // 响应/通知
  if (method === 'initialize') {
    return reply(id, {
      protocolVersion: params?.protocolVersion ?? '2025-06-18',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'dsh-ago', version: '1.0.0' },
    })
  }
  if (method === 'notifications/initialized') return
  if (method === 'ping') return reply(id, {})
  if (method === 'tools/list') {
    return reply(id, {
      tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    })
  }
  if (method === 'tools/call') {
    const name = params?.name
    const tool = BY_NAME.get(name)
    if (!tool) return fail(id, -32602, `unknown tool: ${name}`)
    try {
      const out = await tool.run(params?.arguments ?? {})
      return reply(id, { content: [{ type: 'text', text: JSON.stringify(out) }], isError: false })
    } catch (error) {
      return reply(id, {
        content: [{ type: 'text', text: `error: ${error && error.message ? error.message : String(error)}` }],
        isError: true,
      })
    }
  }
  if (method === 'resources/list') return reply(id, { resources: [] })
  if (method === 'prompts/list') return reply(id, { prompts: [] })
  return fail(id, -32601, `method not found: ${method}`)
}

const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const text = line.trim()
  if (!text) return
  let msg
  try { msg = JSON.parse(text) } catch { return fail(null, -32700, 'parse error') }
  handle(msg).catch((error) => fail(msg?.id ?? null, -32603, String(error)))
})
