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
import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MemoryStore } from './memory-store.mjs'
import { WorkspaceSnapshots } from './workspace-snapshots.mjs'
import { buildRepoMap, renderText } from './repo-map.mjs'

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
  {
    name: 'memory_put',
    description: '写入一条本地记忆（分层 core/recall/archival；自动去重）',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        layer: { type: 'string', enum: ['core', 'recall', 'archival'] },
        tags: { type: 'array', items: { type: 'string' } },
        sessionId: { type: 'string' },
        kind: { type: 'string' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    run: (args) => store().put(args.text, { layer: args.layer ?? 'recall', tags: args.tags ?? [], sessionId: args.sessionId ?? null, kind: args.kind ?? 'note' }),
  },
  {
    name: 'memory_search',
    description: 'BM25 检索本地记忆（#64 的轻量替代：词法检索，无向量模型）',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' }, topK: { type: 'integer' }, layer: { type: 'string' }, mode: { type: 'string', enum: ['bm25', 'vector'] } },
      required: ['query'],
      additionalProperties: false,
    },
    run: (args) => {
      const s = store()
      const mode = args.mode ?? 'bm25'
      const results = mode === 'vector'
        ? s.vectorSearch(args.query, { topK: args.topK ?? 5 })
        : s.search(args.query, { topK: args.topK ?? 5, layer: args.layer ?? null })
      return { ok: true, mode, results }
    },
  },
  {
    name: 'memory_facts_put',
    description: '写入时序事实（subject/predicate/object + 生效时间）',
    inputSchema: {
      type: 'object',
      properties: {
        subject: { type: 'string' }, predicate: { type: 'string' }, object: {},
        validFrom: { type: 'integer' }, validTo: { type: 'integer' },
      },
      required: ['subject', 'predicate', 'object'],
      additionalProperties: false,
    },
    run: (args) => ({ ok: true, fact: store().factPut(args) }),
  },
  {
    name: 'memory_facts_query',
    description: '按 subject/predicate/时间点查询时序事实',
    inputSchema: {
      type: 'object',
      properties: { subject: { type: 'string' }, predicate: { type: 'string' }, at: { type: 'integer' } },
      required: ['subject'],
      additionalProperties: false,
    },
    run: (args) => ({ ok: true, facts: store().factQuery(args) }),
  },
  {
    name: 'memory_stats',
    description: '记忆层统计（事件/分层/事实数/目录）',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: () => ({ ok: true, ...store().stats() }),
  },
  {
    name: 'dshago_reflect',
    description: 'Reflexion 式复盘（#51）：把失败/教训写入记忆并返回下一步建议骨架',
    inputSchema: {
      type: 'object',
      properties: { failure: { type: 'string' }, lesson: { type: 'string' }, nextStep: { type: 'string' } },
      required: ['failure', 'lesson'],
      additionalProperties: false,
    },
    run: (args) => {
      const text = `失败：${args.failure}\n教训：${args.lesson}${args.nextStep ? `\n下一步：${args.nextStep}` : ''}`
      const saved = store().put(text, { layer: 'recall', tags: ['reflection'], kind: 'reflection' })
      return { ok: true, saved, nextPromptHint: `先确认「${args.lesson}」，再重试原任务。` }
    },
  },
  {
    name: 'dshago_compress',
    description: '上下文压缩（#67）与 token 预算截断（#70）：截断到 maxTokens，可选抽取式摘要',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' }, maxTokens: { type: 'integer' }, summarize: { type: 'boolean' } },
      required: ['text'],
      additionalProperties: false,
    },
    run: (args) => {
      const truncated = truncateToBudget(args.text, args.maxTokens ?? 2000)
      const text = args.summarize ? extractiveSummary(truncated.text, 5) : truncated.text
      return { ok: true, text, truncated: truncated.truncated, tokens: estimateTokens(text) }
    },
  },
  {
    name: 'snapshot_create',
    description: '为工作区目录创建快照（#56 影子 git 替代）：复制到 dsh-home/snapshots 并记录 manifest',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, label: { type: 'string' } },
      required: ['path'],
      additionalProperties: false,
    },
    run: (args) => snapStore().create(args.path, { label: args.label ?? 'manual' }),
  },
  {
    name: 'snapshot_list',
    description: '列出工作区快照',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: () => ({ ok: true, snapshots: snapStore().list() }),
  },
  {
    name: 'snapshot_diff',
    description: '比较快照与当前目录（added/removed/changed）',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, path: { type: 'string' } },
      required: ['id', 'path'],
      additionalProperties: false,
    },
    run: (args) => snapStore().diff(args.id, args.path),
  },
  {
    name: 'snapshot_restore',
    description: '把快照恢复回目标目录',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, path: { type: 'string' }, overwrite: { type: 'boolean' } },
      required: ['id', 'path'],
      additionalProperties: false,
    },
    run: (args) => snapStore().restore(args.id, args.path, { overwrite: args.overwrite !== false }),
  },
  {
    name: 'repo_map',
    description: '仓库地图（#57）：文件/导入/导出/函数符号，支持 text/json',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, format: { type: 'string', enum: ['json', 'text'] }, maxFiles: { type: 'integer' } },
      additionalProperties: false,
    },
    run: (args) => {
      const map = buildRepoMap(args.path ?? join(RUNTIME, 'server'), { maxFiles: args.maxFiles ?? 800 })
      return (args.format ?? 'json') === 'text' ? { ok: true, text: renderText(map) } : { ok: true, ...map }
    },
  },
  {
    name: 'session_markdown',
    description: '导出会话 Markdown（#68 回放）：经反代 cookie 调官方 /api/session.markdown',
    inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } }, required: ['sessionId'], additionalProperties: false },
    run: async (args) => {
      const res = await fetch(`${PROXY}/__dshago/session/markdown?sessionId=${encodeURIComponent(args.sessionId)}`)
      const text = await res.text()
      return { ok: res.ok, status: res.status, markdown: text.slice(0, 200000) }
    },
  },
  {
    name: 'session_export',
    description: '导出会话 ZIP 到 dsh-home/exports（#68），返回路径与大小',
    inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } }, required: ['sessionId'], additionalProperties: false },
    run: async (args) => {
      const res = await fetch(`${PROXY}/__dshago/session/export?sessionId=${encodeURIComponent(args.sessionId)}&includeDescendants=true`)
      if (!res.ok) return { ok: false, status: res.status, error: (await res.text()).slice(0, 500) }
      const buf = Buffer.from(await res.arrayBuffer())
      const dir = join(process.env.DSH_HOME || join(RUNTIME, '..', 'dsh-home'), 'exports')
      mkdirSync(dir, { recursive: true })
      const file = join(dir, `dsh-session-${args.sessionId.replace(/[^A-Za-z0-9_-]/g, '_')}.zip`)
      writeFileSync(file, buf)
      return { ok: true, path: file, bytes: buf.length }
    },
  },
  {
    name: 'dshago_root_exec',
    description: '受保护的本机 root 执行（#55 权限门：必须 confirm=true；仅 token 持有者可调）',
    inputSchema: {
      type: 'object',
      properties: { cmd: { type: 'string' }, confirm: { type: 'boolean' } },
      required: ['cmd'],
      additionalProperties: false,
    },
    run: (args) => {
      if (args.confirm !== true) {
        return errorEnvelope('approval_required', 'root 执行需要显式确认', '调用时传 confirm=true；审阅 cmd 后再确认')
      }
      if (typeof args.cmd !== 'string' || args.cmd.length > 4000) {
        return errorEnvelope('invalid_argument', 'cmd 为空或过长（>4000）')
      }
      return callControl('POST', '/v1/root-exec', { cmd: args.cmd })
    },
  },
  {
    name: 'dshago_eval',
    description: '本地评测（#60）：控制面/记忆/仓库地图的冒烟评测，返回 pass/fail 与耗时',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: async () => {
      const checks = []
      const time = async (name, fn) => {
        const t0 = Date.now()
        try {
          const value = await fn()
          const ok = value && (value.ok === undefined ? true : value.ok === true)
          checks.push({ name, ok, ms: Date.now() - t0, ...(ok ? {} : { detail: value }) })
        } catch (error) {
          checks.push({ name, ok: false, ms: Date.now() - t0, error: String(error && error.message ? error.message : error) })
        }
      }
      await time('capabilities', async () => {
        try { return await callControl('GET', '/v1/capabilities') }
        catch { await new Promise((r) => setTimeout(r, 800)); return callControl('GET', '/v1/capabilities') }
      })
      await time('metrics', () => callProxy('GET', '/__dshago/metrics'))
      await time('memory', () => ({ ok: true, stats: store().stats() }))
      await time('repo_map', () => ({ ok: buildRepoMap(join(RUNTIME, 'server'), { maxFiles: 200 }).files > 0 }))
      const passed = checks.filter((c) => c.ok).length
      return { ok: passed === checks.length, passed, total: checks.length, checks }
    },
  }
]
const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]))

let memory = null
let snapshots = null
function snapStore() {
  if (snapshots === null) snapshots = new WorkspaceSnapshots(process.env.DSH_HOME || join(RUNTIME, '..', 'dsh-home'))
  return snapshots
}

/** 结构化错误信封（#53 SWE-agent ACI 思想：code/message/hint）。 */
function errorEnvelope(code, message, hint) {
  return { ok: false, error: { code, message, ...(hint ? { hint } : {}) } }
}

// #66 语义缓存（规范化查询 + TTL，只读工具）：写操作会整体失效。
const CACHE_TTL_MS = 60_000
const CACHEABLE = new Set(['dshago_capabilities', 'dshago_metrics', 'repo_map', 'memory_search', 'memory_stats', 'memory_facts_query', 'dshago_linux_probe'])
const queryCache = new Map()

function cacheKey(name, args) {
  const norm = stableStringify(args ?? {})
    .toLowerCase().replace(/\s+/g, ' ').trim()
  return `${name}|${norm}`
}

// 递归稳定序列化：JSON.stringify 的 replacer 数组只在顶层生效，嵌套对象会被裁成 {}，
// 导致不同入参命中同一个缓存键（60s 内返回错结果）。这里按 key 排序递归展开。
function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`
}
function cacheGet(key) {
  const hit = queryCache.get(key)
  if (!hit) return null
  if (Date.now() - hit.at > CACHE_TTL_MS) { queryCache.delete(key); return null }
  return hit.value
}
function cachePut(key, value) { queryCache.set(key, { at: Date.now(), value }) }
function cacheClear() { queryCache.clear() }

function store() {
  if (memory === null) memory = new MemoryStore(process.env.DSH_HOME || join(RUNTIME, '..', 'dsh-home'))
  return memory
}

/** 粗略 token 估算：ASCII 4 字符≈1 token，CJK 1 字≈1 token。 */
function estimateTokens(text) {
  const s = String(text ?? '')
  const cjk = (s.match(/[\u4e00-\u9fff]/g) ?? []).length
  const rest = s.replace(/[\u4e00-\u9fff]/g, '')
  return cjk + Math.ceil(rest.length / 4)
}

/** 截断到 token 预算（#67/#70），保留首尾。 */
function truncateToBudget(text, maxTokens) {
  const s = String(text ?? '')
  if (maxTokens <= 0 || estimateTokens(s) <= maxTokens) return { text: s, truncated: false, tokens: estimateTokens(s) }
  const budgetChars = Math.max(64, maxTokens * 2)
  const head = s.slice(0, Math.floor(budgetChars * 0.7))
  const tail = s.slice(-Math.floor(budgetChars * 0.25))
  const out = `${head}\n\n...（已按预算截断）...\n\n${tail}`
  return { text: out, truncated: true, tokens: estimateTokens(out) }
}

/** 抽取式摘要（#69 摘要检查点）：按句子打分取 topN，无模型。 */
function extractiveSummary(text, maxSentences = 5) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!s) return ''
  const sentences = s.split(/(?<=[.!?。！？;；])\s*/).filter((x) => x.length > 0)
  if (sentences.length <= maxSentences) return s
  const freq = new Map()
  for (const w of s.toLowerCase().matchAll(/[a-z0-9\u4e00-\u9fff]{2,}/g)) freq.set(w[0], (freq.get(w[0]) ?? 0) + 1)
  const scored = sentences.map((sent, index) => {
    let score = 0
    for (const w of sent.toLowerCase().matchAll(/[a-z0-9\u4e00-\u9fff]{2,}/g)) score += freq.get(w[0]) ?? 0
    return { index, sent, score: score / Math.max(1, sent.length) }
  })
  scored.sort((a, z) => z.score - a.score)
  const picked = scored.slice(0, maxSentences).sort((a, z) => a.index - z.index)
  return picked.map((x) => x.sent.trim()).join(' ')
}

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
      const args = params?.arguments ?? {}
      const key = cacheKey(name, args)
      const cached = CACHEABLE.has(name) ? cacheGet(key) : null
      if (cached !== null) {
        return reply(id, { content: [{ type: 'text', text: JSON.stringify({ ...cached, cached: true }) }], isError: false })
      }
      const out = await tool.run(args)
      if (CACHEABLE.has(name)) cachePut(key, out)
      if (!CACHEABLE.has(name)) cacheClear() // 写操作：失效缓存
      return reply(id, { content: [{ type: 'text', text: JSON.stringify(out) }], isError: false })
    } catch (error) {
      const env = errorEnvelope('tool_failed', error && error.message ? error.message : String(error), '检查参数/环境后重试；可用 dshago_metrics 查看运行状态')
      return reply(id, { content: [{ type: 'text', text: JSON.stringify(env) }], isError: true })
    }
  }
  if (method === 'resources/list') return reply(id, { resources: [] })
  if (method === 'prompts/list') return reply(id, { prompts: [] })
  return fail(id, -32601, `method not found: ${method}`)
}

const rl = createInterface({ input: process.stdin })
let chain = Promise.resolve()
rl.on('line', (line) => {
  const text = line.trim()
  if (!text) return
  let msg
  try { msg = JSON.parse(text) } catch { fail(null, -32700, 'parse error'); return }
  // 串行处理：保证缓存/写操作顺序与 JSON-RPC 调用顺序一致
  chain = chain.then(() => handle(msg)).catch((error) => fail(msg?.id ?? null, -32603, String(error)))
})
