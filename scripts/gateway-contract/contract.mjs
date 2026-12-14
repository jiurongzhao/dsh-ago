#!/usr/bin/env node
// 网关控制面契约校验（零第三方依赖，仅用 Node 内置 fetch/http）。
// 用法：
//   node contract.mjs --mock                                  # 内置 mock HTTP 服务 + 自校验断言
//   node contract.mjs --live --base http://127.0.0.1:18091 --token <t>   # 校验真机
// 输出：Markdown 表格 + JSON 报告到 scripts/gateway-contract/reports/；
//      只有无 FAIL 时进程才以 0 退出。
import { createServer } from 'node:http'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPORT_DIR = join(HERE, 'reports')
const TOKEN_HEADER = 'X-DSHAGO-TOKEN'
const REQUIRED_STATS_FIELDS = [
  'semanticVerify', 'semanticMinSim', 'semanticMargin',
  'cacheSemanticHits', 'cacheSemanticRejected', 'localResidency', 'budgetUsd',
]

// ---------------- HTTP 客户端 ----------------
function makeClient(base, token) {
  const root = String(base).replace(/\/+$/, '')
  async function req(method, path, { body, auth = true, headers = {} } = {}) {
    const h = { ...headers }
    if (auth && token != null && token !== '') h[TOKEN_HEADER] = token
    const opts = { method, headers: h }
    if (body !== undefined) {
      opts.body = typeof body === 'string' ? body : JSON.stringify(body)
      h['Content-Type'] = 'application/json'
    }
    const res = await fetch(root + path, opts)
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch { /* 非 JSON（如 /metrics） */ }
    return { status: res.status, text, json, ok: res.status >= 200 && res.status < 300 }
  }
  return { req }
}

// ---------------- Mock 服务（镜像真机契约） ----------------
function startMock() {
  const state = {
    semanticVerify: true, semanticMinSim: 0.92, semanticMargin: 0.04,
    localResidency: 'auto', budgetUsd: 0, draining: false, mode: 'auto',
    cacheSemanticHits: 0, cacheSemanticRejected: 0,
  }
  const TOKEN = 'mock-token'
  const statsBody = () => ({
    ok: true, mode: state.mode,
    localCount: 0, cloudCount: 0, fallbackCount: 0,
    budgetTokens: 100000, usedTokens: 0, budgetUsd: state.budgetUsd, usedUsd: 0,
    cacheHits: 0, cacheMisses: 0,
    cacheSemanticHits: state.cacheSemanticHits, cacheSemanticRejected: state.cacheSemanticRejected,
    cacheEnabled: true, digestEnabled: true, semanticCache: true,
    semanticVerify: state.semanticVerify, semanticMinSim: state.semanticMinSim, semanticMargin: state.semanticMargin,
    localResidency: state.localResidency, localAutoStarts: 0, tiles: [], lastTiles: [],
    draining: state.draining, inFlight: 0, cacheSize: 0,
  })
  const readBody = (req) => new Promise((resolve) => {
    let d = ''
    req.on('data', (c) => { d += c })
    req.on('end', () => resolve(d))
  })

  const server = createServer(async (req, res) => {
    const url = req.url || '/'
    const path = url.split('?')[0]
    const method = (req.method || 'GET').toUpperCase()
    const send = (status, obj) => {
      const body = typeof obj === 'string' ? obj : JSON.stringify(obj)
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) })
      res.end(body)
    }

    if (method === 'OPTIONS') return send(200, { ok: true })

    const publicProbe = path === '/healthz' || path === '/readyz' || path === '/metrics'
    const authed = req.headers['x-dshago-token'] === TOKEN
    if (!publicProbe && !authed) return send(401, { ok: false, error: 'unauthorized' })

    if (path === '/healthz') return send(200, { ok: true, uptimeMs: Date.now() })
    if (path === '/readyz') return send(200, { ok: true, llmReady: true, llmRunning: false })
    if (path === '/metrics') {
      const text = '# TYPE dshago_llm_running gauge\ndshago_llm_running 0\n'
      res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4', 'Content-Length': Buffer.byteLength(text) })
      return res.end(text)
    }
    if (path === '/llm/status') return send(200, { ok: true, ready: true, running: false, port: 0, model: '' })
    if (path === '/llm/gateway/health') return send(200, {
      ok: true, cloudReachable: true, selfCheckFailures: 0, lastSelfCheckMs: 0,
      loadDoneAt: 0, lastLoadError: '', mode: state.mode, tiles: [], localModel: '', planSize: 0,
    })
    if (path === '/llm/gateway/stats') return send(200, statsBody())
    if (path === '/llm/gateway/v1/models') return send(200, { object: 'list', data: [] })
    if (path === '/llm/state/list') return send(200, { ok: true, states: [] })
    if (path === '/llm/metrics') return send(200, { ok: true, running: false, port: 0 })
    if (path === '/llm/gateway/cache/probe') {
      if (method !== 'GET') return send(405, { ok: false, error: 'method not allowed' })
      const q = url.split('?')[1] || ''
      let text = (q.split('text=')[1] || '').split('&')[0]
      try { text = decodeURIComponent(text) } catch { text = '' }
      return send(200, { ok: true, top1: 0, top2: 0, margin: 0, polarity: '', wouldHit: false, candidateKey: text })
    }
    if (path === '/llm/cache/clear') {
      if (method !== 'POST') return send(405, { ok: false, error: 'method not allowed' })
      return send(200, { ok: true })
    }
    if (path === '/llm/gateway/drain' || path === '/llm/gateway/resume') {
      if (method !== 'POST') return send(405, { ok: false, error: 'method not allowed' })
      state.draining = path.endsWith('drain')
      return send(200, statsBody())
    }
    if (path === '/llm/config') {
      if (method !== 'POST') return send(405, { ok: false, error: 'method not allowed' })
      let o
      try { o = JSON.parse((await readBody(req)) || '{}') } catch { return send(400, { ok: false, error: 'bad json' }) }
      if (o.lookupExpr !== undefined && !/^-?\d+,\d+$/.test(String(o.lookupExpr))) {
        return send(200, { ok: false, error: '非法 lookupExpr（形如 -4,2）' })
      }
      if (o.semanticVerify !== undefined) state.semanticVerify = !!o.semanticVerify
      if (o.semanticMinSim !== undefined) state.semanticMinSim = o.semanticMinSim
      if (o.semanticMargin !== undefined) state.semanticMargin = o.semanticMargin
      if (o.localResidency !== undefined) state.localResidency = o.localResidency
      if (o.mode !== undefined) state.mode = o.mode
      // 注意：真机不存在 compressAlgo 字段（用 localCompress/compressThresholdChars），mock 同样不回显 → SKIP
      return send(200, { ok: true, lookupExpr: '-4,2', localResidency: state.localResidency })
    }
    return send(404, { ok: false, error: 'not found' })
  })

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({ server, port, token: TOKEN, state })
    })
  })
}

// ---------------- 断言与用例 ----------------
const LEAK_PATTERNS = ['Exception', 'at com.', 'at org.', 'StackTrace', 'NullPointer', 'kotlin.', 'SQLException']

function makeTests() {
  return [
    {
      name: 'OPTIONS 预检免鉴权',
      async run({ c }) {
        const r = await c.req('OPTIONS', '/llm/gateway/stats', { auth: false })
        const fail = r.status !== 200 || !r.json?.ok
        return { status: fail ? 'FAIL' : 'PASS', notes: [`status=${r.status} body=${r.text.slice(0, 80)}`] }
      },
    },
    {
      name: '公共端点免鉴权(/healthz /readyz /metrics)',
      async run({ c }) {
        const notes = []
        const hz = await c.req('GET', '/healthz', { auth: false })
        notes.push(`healthz status=${hz.status}`)
        if (hz.status !== 200 || !hz.json?.ok) return { status: 'FAIL', notes }
        const rz = await c.req('GET', '/readyz', { auth: false })
        notes.push(`readyz status=${rz.status}`)
        if (!rz.json || typeof rz.json.ok !== 'boolean') return { status: 'FAIL', notes }
        const m = await c.req('GET', '/metrics', { auth: false })
        notes.push(`metrics status=${m.status} ctype-text=${m.text.includes('dshago_')}`)
        if (m.status !== 200 || !m.text.includes('dshago_')) return { status: 'FAIL', notes }
        return { status: 'PASS', notes }
      },
    },
    {
      name: '无 token 拒绝且不泄露内部细节',
      async run({ c }) {
        const r = await c.req('GET', '/llm/status', { auth: false })
        const notes = [`status=${r.status}`]
        if (r.status < 400 || r.status > 499) return { status: 'FAIL', notes: [...notes, '期望 4xx'] }
        if (r.json?.ok !== false) return { status: 'FAIL', notes: [...notes, '期望 ok:false'] }
        const leaked = LEAK_PATTERNS.filter((p) => r.text.includes(p))
        if (leaked.length) return { status: 'FAIL', notes: [...notes, `疑似泄露: ${leaked.join(',')}`] }
        notes.push(`body=${r.text.slice(0, 80)}`)
        return { status: 'PASS', notes }
      },
    },
    {
      name: '有 token 放行 /llm/status',
      async run({ c }) {
        const r = await c.req('GET', '/llm/status')
        const fail = r.status !== 200 || r.json?.ok !== true
        return { status: fail ? 'FAIL' : 'PASS', notes: [`status=${r.status} ok=${r.json?.ok}`] }
      },
    },
    {
      name: 'GET /llm/status 形状',
      async run({ c }) {
        const r = await c.req('GET', '/llm/status')
        const need = ['ok', 'ready', 'running', 'port', 'model']
        const miss = need.filter((k) => !(k in (r.json || {})))
        return { status: miss.length ? 'FAIL' : 'PASS', notes: [`缺失=${miss.join(',') || '无'}`] }
      },
    },
    {
      name: 'GET /llm/gateway/health 形状',
      async run({ c }) {
        const r = await c.req('GET', '/llm/gateway/health')
        const need = ['ok', 'mode', 'tiles', 'localModel', 'planSize']
        const miss = need.filter((k) => !(k in (r.json || {})))
        return { status: miss.length || r.json?.ok !== true ? 'FAIL' : 'PASS', notes: [`缺失=${miss.join(',') || '无'}`] }
      },
    },
    {
      name: 'GET /llm/gateway/stats 必需字段',
      async run({ c }) {
        const r = await c.req('GET', '/llm/gateway/stats')
        if (r.status !== 200 || r.json?.ok !== true) return { status: 'FAIL', notes: [`status=${r.status} ok=${r.json?.ok}`] }
        const miss = REQUIRED_STATS_FIELDS.filter((k) => !(k in r.json))
        return { status: miss.length ? 'FAIL' : 'PASS', notes: [`缺失=${miss.join(',') || '无'} 共7项`] }
      },
    },
    {
      name: '/llm/config 语义参数回环(0.92/0.04)',
      async run({ c }) {
        const notes = []
        let orig = null
        try {
          const before = await c.req('GET', '/llm/gateway/stats')
          orig = {
            semanticVerify: before.json?.semanticVerify ?? true,
            semanticMinSim: before.json?.semanticMinSim ?? 0.92,
            semanticMargin: before.json?.semanticMargin ?? 0.04,
          }
          const p = await c.req('POST', '/llm/config', { body: { semanticVerify: true, semanticMinSim: 0.92, semanticMargin: 0.04 } })
          notes.push(`config status=${p.status}`)
          const after = await c.req('GET', '/llm/gateway/stats')
          const minSim = after.json?.semanticMinSim
          const margin = after.json?.semanticMargin
          notes.push(`echo minSim=${minSim} margin=${margin}`)
          if (p.status !== 200) return { status: 'FAIL', notes }
          if (minSim !== 0.92 || margin !== 0.04) return { status: 'FAIL', notes }
          return { status: 'PASS', notes }
        } finally {
          if (orig) {
            try {
              await c.req('POST', '/llm/config', { body: orig })
              notes.push('已恢复原始语义参数')
            } catch (e) { notes.push(`恢复失败: ${e.message}`) }
          }
        }
      },
    },
    {
      name: '/llm/config compressAlgo(无字段→SKIP)',
      async run({ c }) {
        const r = await c.req('POST', '/llm/config', { body: { compressAlgo: 'legacy' } })
        const has = r.json && 'compressAlgo' in r.json
        if (r.status < 400 && !has) return { status: 'SKIP', notes: ['真机不支持 compressAlgo（用 localCompress/compressThresholdChars），跳过'] }
        if (r.status >= 400) return { status: 'SKIP', notes: [`4xx=${r.status}，字段开发中`] }
        const ok = r.json?.compressAlgo === 'legacy'
        return { status: ok ? 'PASS' : 'FAIL', notes: [`echo=${JSON.stringify(r.json?.compressAlgo)}`] }
      },
    },
    {
      name: '/llm/config lookupExpr 非法→ok:false',
      async run({ c }) {
        const r = await c.req('POST', '/llm/config', { body: { lookupExpr: 'bad' } })
        const pass = r.status >= 400 || r.json?.ok === false
        return { status: pass ? 'PASS' : 'FAIL', notes: [`status=${r.status} ok=${r.json?.ok} error=${r.json?.error ?? ''}`] }
      },
    },
    {
      name: '/llm/config 非 POST→405',
      async run({ c }) {
        const r = await c.req('GET', '/llm/config')
        const pass = r.status === 405 && r.json?.ok === false
        return { status: pass ? 'PASS' : 'FAIL', notes: [`status=${r.status}`] }
      },
    },
    {
      name: 'cache/probe 中文文本(URL 编码)',
      async run({ c }) {
        const q = encodeURIComponent('打开蓝牙')
        const r = await c.req('GET', `/llm/gateway/cache/probe?text=${q}`)
        const need = ['ok', 'top1', 'top2', 'margin', 'wouldHit', 'candidateKey']
        const miss = need.filter((k) => !(k in (r.json || {})))
        const pass = r.status === 200 && r.json?.ok === true && !miss.length
        return { status: pass ? 'PASS' : 'FAIL', notes: [`status=${r.status} 缺失=${miss.join(',') || '无'}`] }
      },
    },
    {
      name: 'cache/probe 无 text 不崩溃',
      async run({ c }) {
        const r = await c.req('GET', '/llm/gateway/cache/probe')
        // 真机无 text 返回 ok:true + wouldHit:false；只要求不崩溃（200 + 可解析 JSON + 含 ok 字段）
        const pass = r.status === 200 && r.json && 'ok' in r.json
        return { status: pass ? 'PASS' : 'FAIL', notes: [`status=${r.status} wouldHit=${r.json?.wouldHit}`] }
      },
    },
    {
      name: 'GET /llm/gateway/v1/models 形状',
      async run({ c }) {
        const r = await c.req('GET', '/llm/gateway/v1/models')
        const pass = r.status === 200 && r.json?.object === 'list' && Array.isArray(r.json?.data)
        return { status: pass ? 'PASS' : 'FAIL', notes: [`status=${r.status} object=${r.json?.object}`] }
      },
    },
    {
      name: 'GET /llm/state/list 形状',
      async run({ c }) {
        const r = await c.req('GET', '/llm/state/list')
        const pass = r.status === 200 && r.json?.ok === true && Array.isArray(r.json?.states)
        return { status: pass ? 'PASS' : 'FAIL', notes: [`status=${r.status} ok=${r.json?.ok}`] }
      },
    },
    {
      name: 'drain/resume 回环(恢复原值)',
      async run({ c }) {
        const notes = []
        let orig = false
        try {
          const before = await c.req('GET', '/llm/gateway/stats')
          orig = before.json?.draining === true
          const d = await c.req('POST', '/llm/gateway/drain')
          notes.push(`drain status=${d.status} draining=${d.json?.draining}`)
          if (d.status !== 200 || d.json?.draining !== true) return { status: 'FAIL', notes }
          const r = await c.req('POST', '/llm/gateway/resume')
          notes.push(`resume status=${r.status} draining=${r.json?.draining}`)
          if (r.status !== 200 || r.json?.draining !== false) return { status: 'FAIL', notes }
          return { status: 'PASS', notes }
        } finally {
          try {
            if (orig) { await c.req('POST', '/llm/gateway/drain'); notes.push('已恢复 draining=true') }
          } catch (e) { notes.push(`恢复失败: ${e.message}`) }
        }
      },
    },
  ]
}

// ---------------- 报告 ----------------
function writeReports(mode, base, results) {
  mkdirSync(REPORT_DIR, { recursive: true })
  const counts = { total: results.length, pass: 0, skip: 0, fail: 0 }
  for (const r of results) counts[r.status.toLowerCase()]++

  const ts = new Date().toISOString()
  const head = `# 网关控制面契约校验报告（${mode}）\n\n- 目标：\`${base}\`\n- 时间：${ts}\n- 汇总：PASS=${counts.pass} SKIP=${counts.skip} FAIL=${counts.fail} TOTAL=${counts.total}\n\n`
  const table = ['| # | 检查项 | 结果 | 说明 |', '|---|--------|------|------|']
  results.forEach((r, i) => {
    table.push(`| ${i + 1} | ${r.name} | ${r.status} | ${(r.notes || []).join('；')} |`)
  })
  const md = head + table.join('\n') + '\n'
  const json = JSON.stringify({ mode, base, generatedAt: ts, summary: counts, results }, null, 2)

  writeFileSync(join(REPORT_DIR, `report-${mode}.md`), md)
  writeFileSync(join(REPORT_DIR, `report-${mode}.json`), json + '\n')
  console.log(md)
  console.log(`报告已写入: ${join(REPORT_DIR, 'report-' + mode + '.md')} / report-${mode}.json`)
  return counts
}

async function main() {
  const args = process.argv.slice(2)
  const mode = args.includes('--mock') ? 'mock' : args.includes('--live') ? 'live' : null
  if (!mode) {
    console.error('用法: node contract.mjs --mock | --live --base <url> --token <t>')
    process.exit(2)
  }

  let base = 'http://127.0.0.1:<mock>'
  let token = ''
  let server = null
  if (mode === 'mock') {
    const m = await startMock()
    server = m.server
    base = `http://127.0.0.1:${m.port}`
    token = m.token
  } else {
    const bi = args.indexOf('--base')
    const ti = args.indexOf('--token')
    if (bi < 0 || ti < 0) { console.error('--live 需要 --base 与 --token'); process.exit(2) }
    base = args[bi + 1]
    token = args[ti + 1]
  }

  const c = makeClient(base, token)
  const results = []
  for (const t of makeTests()) {
    let r
    try { r = await t.run({ c, base, token, mode }) }
    catch (e) { r = { status: 'FAIL', notes: [`异常: ${e.message}`] } }
    results.push({ name: t.name, status: r.status, notes: r.notes || [] })
  }

  const counts = writeReports(mode, base, results)
  if (server) await new Promise((r) => server.close(r))
  process.exit(counts.fail === 0 ? 0 : 1)
}

main()
