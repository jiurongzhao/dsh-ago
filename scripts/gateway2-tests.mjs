#!/usr/bin/env node
// gateway2 契约测试（零第三方依赖，Node 18+）。
// 两种模式：
//   --mock                            离线自测：只验证断言逻辑与契约形状（不联网）。
//   --live --base <url> [--token <t> | --bridge <path>]
//                                     真机控制面契约测试（需 token）。
// 用法示例：
//   node scripts/gateway2-tests.mjs --mock
//   node scripts/gateway2-tests.mjs --live --base http://127.0.0.1:18091 --bridge /data/user/0/com.dshago/files/runtime/dshago-bridge.json
// 约定：脚本绝不打印 token 值；旧 APK 缺字段时记 SKIP（区别于 FAIL）。
import { readFileSync } from 'node:fs'

// ---------- 断言核心 ----------
const errors = []
function fail(msg) { errors.push(msg) }
function expect(cond, msg) { if (!cond) fail(msg) }
function typeOf(v) {
  if (Array.isArray(v)) return 'array'
  if (v === null) return 'null'
  if (typeof v === 'number') return 'number'
  return typeof v
}
function expectKey(obj, key, msg) {
  if (obj && typeof obj === 'object' && key in obj) return obj[key]
  fail(msg ?? `缺少字段 ${key}`)
  return undefined
}
function expectType(obj, key, want, msg) {
  const v = expectKey(obj, key, msg)
  if (v === undefined) return undefined
  if (typeOf(v) !== want) fail(msg ?? `${key} 期望 ${want}，实际 ${typeOf(v)}`)
  return v
}
function expectContains(hay, needle, msg) {
  if (typeof hay !== 'string' || !hay.includes(needle)) fail(msg ?? `缺少子串 ${needle}`)
}
function expectEq(a, b, msg) { if (a !== b) fail(msg ?? `期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`) }

// ---------- 契约形状定义（与新 APK 代码一致） ----------
const STATS_KEYS = [
  ['traceEnabled', 'boolean'], ['tracePath', 'string'], ['traceLines', 'number'],
  ['cacheIndexEnabled', 'boolean'], ['cacheIndexHits', 'number'], ['cacheIndexMisses', 'number'],
  ['cacheIndexEvictions', 'number'], ['llmGuardEnabled', 'boolean'], ['guardBlocked', 'number'],
  ['compressVerifyEnabled', 'boolean'], ['compressVerifyFailed', 'number'],
  ['routePolicy', 'string'], ['routePolicyDecisions', 'number'],
  ['memoryEnabled', 'boolean'], ['memoryItems', 'number'],
  ['cacheSize', 'number'], ['lshBands', 'number'],
]
const CONFIG_ECHO_KEYS = [
  'localResidency', 'compressAlgo', 'compressAlgoAutoFallback', 'traceEnabled',
  'cacheIndexEnabled', 'llmGuardEnabled', 'compressVerifyEnabled', 'routePolicy', 'memoryEnabled',
]
const PROBE_KEYS = [['top1', 'number'], ['top2', 'number'], ['margin', 'number'], ['wouldHit', 'boolean'], ['candidateKey', 'string']]

function checkStatsShape(stats) {
  expectType(stats, 'ok', 'boolean', 'stats 缺 ok')
  for (const [k, t] of STATS_KEYS) expectType(stats, k, t, `stats 缺/错 ${k}`)
  const rp = stats.routePolicy
  if (typeof rp === 'string') expect(['off', 'sprt', 'bandit'].includes(rp), `routePolicy 非法值 ${rp}`)
}
function checkConfigEcho(res) {
  expectType(res, 'ok', 'boolean', 'config 缺 ok')
  for (const k of CONFIG_ECHO_KEYS) expectKey(res, k, `config 缺回显键 ${k}`)
}
function checkProbeShape(p) {
  expectType(p, 'ok', 'boolean', 'probe 缺 ok')
  for (const [k, t] of PROBE_KEYS) expectType(p, k, t, `probe 缺/错 ${k}`)
}

// ---------- 离线 mock：用合成 fixture 自测断言逻辑 ----------
function runMock() {
  const stats = {
    ok: true, traceEnabled: false, tracePath: '', traceLines: 0,
    cacheIndexEnabled: true, cacheIndexHits: 0, cacheIndexMisses: 0, cacheIndexEvictions: 0,
    llmGuardEnabled: true, guardBlocked: 0, compressVerifyEnabled: true, compressVerifyFailed: 0,
    routePolicy: 'sprt', routePolicyDecisions: 0, memoryEnabled: false, memoryItems: 0,
    cacheSize: 0, lshBands: 0,
  }
  checkStatsShape(stats)
  const config = { ok: true, localResidency: 'balanced', compressAlgo: 'auto', compressAlgoAutoFallback: true,
    traceEnabled: false, cacheIndexEnabled: true, llmGuardEnabled: true, compressVerifyEnabled: true,
    routePolicy: 'sprt', memoryEnabled: false }
  checkConfigEcho(config)
  const probe = { ok: true, top1: 0, top2: 0, margin: 0, wouldHit: false, candidateKey: '' }
  checkProbeShape(probe)
  // 断言辅助自校验：故意造一个错误，必须被捕获，证明 fail 机制有效。
  const before = errors.length
  expectEq(1, 2, '（自校验）期望失败')
  expect(errors.length === before + 1, '断言 fail 机制失效')
  errors.length = before
  if (errors.length === 0) { console.log('MOCK OK  断言逻辑与契约形状自测通过'); process.exit(0) }
  console.log('MOCK FAIL\n  ' + errors.join('\n  ')); process.exit(1)
}

// ---------- 真机 live ----------
function parseArgs(argv) {
  const a = { mode: null, base: null, token: '', bridge: null }
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i]
    if (v === '--mock') a.mode = 'mock'
    else if (v === '--live') a.mode = 'live'
    else if (v === '--base') a.base = argv[++i]
    else if (v === '--token') a.token = argv[++i]
    else if (v === '--bridge') a.bridge = argv[++i]
  }
  return a
}

async function api(base, token, method, path, body) {
  const headers = { 'X-DSHAGO-TOKEN': token }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* 非 JSON 原样保留 */ }
  return { status: res.status, json, text }
}

async function runLive(a) {
  if (!a.base) { console.log('FAIL  --live 需要 --base'); process.exit(2) }
  if (!a.token && a.bridge) {
    try { const b = JSON.parse(readFileSync(a.bridge, 'utf8')); a.token = b?.token ?? '' } catch { /* 保持空 */ }
  }
  if (!a.token) { console.log('FAIL  --live 需要 --token 或 --bridge（token 未打印）'); process.exit(2) }
  const base = a.base.replace(/\/+$/, '')
  const skips = []

  // 1) 基线 stats（同时校验新字段）
  let baseline = null
  {
    const r = await api(base, a.token, 'GET', '/llm/gateway/stats')
    expectEq(r.status, 200, `stats HTTP ${r.status}`)
    if (r.json) checkStatsShape(r.json)
    else fail('stats 非 JSON')
    baseline = r.json ?? {}
  }

  // 2) /llm/config 空对象 no-op：回显键齐全
  {
    const r = await api(base, a.token, 'POST', '/llm/config', {})
    expectEq(r.status, 200, `config HTTP ${r.status}`)
    if (r.json) checkConfigEcho(r.json)
    else fail('config 非 JSON')
  }

  // 3) cache/probe 形状
  {
    const r = await api(base, a.token, 'GET', '/llm/gateway/cache/probe?text=' + encodeURIComponent('用一句话解释缓存'))
    expectEq(r.status, 200, `probe HTTP ${r.status}`)
    if (r.json) checkProbeShape(r.json)
    else fail('probe 非 JSON')
  }

  // 4) 记忆回路：enable → add → retrieve → 恢复
  const memWas = baseline.memoryEnabled === true
  {
    const on = await api(base, a.token, 'POST', '/llm/config', { memoryEnabled: true })
    expectEq(on.status, 200, `memory enable HTTP ${on.status}`)
    const subject = 'gw3t' + Date.now()
    const add = await api(base, a.token, 'POST', '/llm/memory/add', { subject, predicate: 'likes', object: 'cache-index' })
    expectEq(add.status, 200, `memory/add HTTP ${add.status}`)
    if (add.json?.ok === true) {
      const q = await api(base, a.token, 'GET', '/llm/memory/retrieve?query=' + encodeURIComponent(subject + ' likes') + '&k=3')
      expectEq(q.status, 200, `memory/retrieve HTTP ${q.status}`)
      expectEq(q.json?.enabled, true, 'memory/retrieve enabled 应为 true')
      expectContains(q.json?.text ?? '', subject, 'memory/retrieve 未召回新增事实')
      // 兼容旧 APK：text 字段缺失算 SKIP
      if (q.json && typeof q.json.text !== 'string') skips.push('memory/retrieve 缺 text（旧 APK）')
    } else {
      skips.push('memory/add 返回 ok=false（旧 APK 或 memory 未生效）')
    }
  }

  // 5) 恢复基线配置（任何情况都执行）
  try {
    await api(base, a.token, 'POST', '/llm/config', { memoryEnabled: memWas })
  } catch { /* 恢复失败不覆盖主结果 */ }

  if (errors.length === 0) {
    console.log('LIVE OK  网关契约通过' + (skips.length ? '（SKIP: ' + skips.join('; ') + '）' : ''))
    process.exit(0)
  }
  console.log('LIVE FAIL\n  ' + errors.join('\n  '))
  if (skips.length) console.log('  SKIP: ' + skips.join('; '))
  process.exit(1)
}

// ---------- 入口 ----------
const a = parseArgs(process.argv.slice(2))
if (a.mode === 'mock') runMock()
else if (a.mode === 'live') runLive(a)
else {
  console.log('用法：node scripts/gateway2-tests.mjs --mock | --live --base <url> [--token <t>|--bridge <path>]')
  process.exit(2)
}
