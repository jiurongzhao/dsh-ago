#!/usr/bin/env node
/**
 * DSH AGO ACP server（#48，Agent Client Protocol，stdio JSON-RPC 2.0）。
 *
 * 支持：initialize / session/new / session/prompt / session/cancel / authenticate。
 * prompt 通过官方 `dsh headless "<task>"` 一次性执行（不改 vendor），
 * stdout 作为 session/update 的 agent_message_chunk 流式转发给编辑器。
 *
 * 启动：node server/acp-server.mjs
 */
import { createInterface } from 'node:readline'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { existsSync, mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const RUNTIME = process.env.DSHAGO_RUNTIME || join(HERE, '..')
const DSH_HOME = process.env.DSH_HOME || join(RUNTIME, '..', 'dsh-home')
const BIN = join(RUNTIME, 'vendor-current', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
const NODE = process.execPath
const sessions = new Map() // sessionId -> { cwd, child, cancelled }

function send(msg) { process.stdout.write(`${JSON.stringify(msg)}\n`) }
function result(id, value) { send({ jsonrpc: '2.0', id, result: value }) }
function error(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }) }
function notify(method, params) { send({ jsonrpc: '2.0', method, params }) }

function flockLoader() {
  for (const p of [join(RUNTIME, 'control', 'flock-loader.mjs'), join(RUNTIME, 'control', 'flock-shim.mjs')]) {
    if (existsSync(p)) return p
  }
  return null
}

function headlessEnv(cwd) {
  const loader = flockLoader()
  const opts = loader ? `--import ${loader}` : ''
  return {
    ...(opts ? { NODE_OPTIONS: opts } : {}),
    ...process.env,
    DSH_HOME,
    DSH_ROOT: RUNTIME,
    DSH_STATE: RUNTIME,
    HOME: RUNTIME,
    PATH: `${join(RUNTIME, 'bin')}:${process.env.PATH ?? ''}`,
    TERM: 'dumb',
  }
}

function promptText(prompt) {
  if (Array.isArray(prompt)) {
    return prompt
      .map((block) => (block && block.type === 'text' ? block.text : ''))
      .filter(Boolean)
      .join('\n')
  }
  return String(prompt ?? '')
}

async function runPrompt(id, params) {
  const sessionId = params?.sessionId
  const session = sessions.get(sessionId)
  if (!session) return error(id, -32602, `unknown session: ${sessionId}`)
  const text = promptText(params?.prompt)
  if (!text.trim()) return error(id, -32602, 'prompt 为空')
  if (!existsSync(BIN)) return error(id, -32603, `找不到 dsh CLI：${BIN}`)

  session.cancelled = false
  const child = spawn(NODE, [BIN, 'headless', text], {
    cwd: session.cwd || RUNTIME,
    env: headlessEnv(session.cwd),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  session.child = child
  let stderr = ''
  child.stdout.on('data', (chunk) => {
    const t = chunk.toString()
    if (!t) return
    notify('session/update', {
      sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } },
    })
  })
  child.stderr.on('data', (chunk) => { stderr += chunk.toString() })

  child.on('error', (err) => {
    session.child = null
    result(id, { stopReason: 'refusal' })
    notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `\n[acp] 启动失败：${err.message}` } } })
  })
  child.on('exit', (code, signal) => {
    session.child = null
    if (session.cancelled) {
      notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `\n[acp] 已取消（${signal ?? code}）` } } })
      return result(id, { stopReason: 'cancelled' })
    }
    if (code !== 0) {
      notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `\n[acp] headless 退出 code=${code}${stderr ? `\n${stderr.slice(-1200)}` : ''}` } } })
    }
    result(id, { stopReason: code === 0 ? 'end_turn' : 'refusal' })
  })
}

async function handle(msg) {
  const { id, method, params } = msg
  if (method === undefined) return
  if (method === 'initialize') {
    return result(id, {
      protocolVersion: '1',
      agentCapabilities: {
        promptCapabilities: { image: false, audio: false, embeddedContext: false },
        loadSession: false,
      },
      authMethods: [],
    })
  }
  if (method === 'authenticate') return result(id, {})
  if (method === 'session/new') {
    const sessionId = randomUUID()
    // #58 会话隔离：每个 ACP session 独立工作目录（dsh-home/acp-sessions/<id>）
    const workspace = join(DSH_HOME, 'acp-sessions', sessionId)
    try { mkdirSync(workspace, { recursive: true }) } catch { /* 建不出来用 runtime */ }
    sessions.set(sessionId, { cwd: existsSync(workspace) ? workspace : (params?.cwd ?? RUNTIME), child: null, cancelled: false })
    return result(id, { sessionId })
  }
  if (method === 'session/prompt') return runPrompt(id, params)
  if (method === 'session/cancel') {
    const s = sessions.get(params?.sessionId)
    if (s) {
      s.cancelled = true
      if (s.child) { s.child.kill('SIGTERM'); setTimeout(() => s.child?.kill('SIGKILL'), 3000).unref?.() }
    }
    return // 通知，无 id
  }
  if (method === 'session/close') {
    sessions.delete(params?.sessionId)
    return result(id, {})
  }
  return error(id, -32601, `method not found: ${method}`)
}

const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const text = line.trim()
  if (!text) return
  let msg
  try { msg = JSON.parse(text) } catch { return error(null, -32700, 'parse error') }
  handle(msg).catch((err) => error(msg?.id ?? null, -32603, String(err)))
})
