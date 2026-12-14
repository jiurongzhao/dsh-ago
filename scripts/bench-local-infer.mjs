#!/usr/bin/env node
// 本地推理 A/B 基准（无第三方依赖，Node >= 18 自带 fetch）。
//
// 直连 llama-server 的 /completion 端点（OpenAI 兼容之前的老接口，返回自带 timings），
// 用固定 3.6KB 长历史 × N 次，打印 wall / prefill / decode 吞吐与 token 数。
//
// 用法：
//   node scripts/bench-local-infer.mjs --baseline                 # 基线（KV 量化 + lookup 关闭）
//   node scripts/bench-local-infer.mjs --optimized                # 优化（KV 量化 + lookup 开启）
//   node scripts/bench-local-infer.mjs --url http://127.0.0.1:8080 --runs 3 --history-kb 3.6
//
// 说明：
//   --baseline / --optimized 只改变输出标签，不改请求体——加速项由 llama-server 启动参数决定
//   （见 LlmEngine.buildServerArgs）。因此 A/B 时应分别在两种启动配置下各跑一遍并对比标签。
//
//   llama-server 端口见 filesDir/llm/llm-port.json（或 /llm/status 返回的 port）。

const argv = process.argv.slice(2)
function flag(name) { return argv.includes(name) }
function opt(name, def) {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] != null ? argv[i + 1] : def
}
const help = flag('--help') || flag('-h')
if (help) {
  console.log('用法：node scripts/bench-local-infer.mjs [--baseline|--optimized] [--url U] [--runs N] [--history-kb K] [--n-predict T] [--cache-prompt]')
  process.exit(0)
}

const base = (opt('--url', 'http://127.0.0.1:8080')).replace(/\/+$/, '')
const url = base.endsWith('/completion') || base.endsWith('/v1/completions')
  ? base
  : base + '/completion'
const runs = Math.max(1, parseInt(opt('--runs', '3'), 10) || 3)
const historyKb = Math.max(0.5, parseFloat(opt('--history-kb', '3.6')) || 3.6)
const nPredict = Math.max(1, parseInt(opt('--n-predict', '256'), 10) || 256)
const cachePrompt = flag('--cache-prompt') // 默认关闭：每次运行都完整 prefill，prefill 数字才公平
const label = flag('--baseline') ? 'baseline' : flag('--optimized') ? 'optimized' : 'run'

// 构造 ~historyKb KB 的确定性「结构化历史」：重复 JSON 记录，让 prompt-lookup 投机解码有
// 可复用的 n-gram（模拟压缩/结构化输出的高重复度场景），再追加压缩指令。
function buildPrompt(kb) {
  const target = Math.round(kb * 1024)
  const record = '{"ts":"2026-12-14T23:59:59+08:00","src":"local","severity":"info","msg":"heartbeat ok","tags":["dshago","llm"]}\n'
  const instr = '把上面所有日志记录压缩成一条 JSON 摘要，字段：{count,severities,first_ts,last_ts}。只输出 JSON。\n'
  let p = instr
  while (Buffer.byteLength(p, 'utf8') + record.length <= target) p += record
  return p
}

const prompt = buildPrompt(historyKb)
const promptBytes = Buffer.byteLength(prompt, 'utf8')

function fmtTokPerSec(n, ms) { return ms > 0 ? (n * 1000 / ms).toFixed(1) : '0.0' }
function fmtSec(ms) { return (ms / 1000).toFixed(2) }

console.log(`==> ${label} | ${url}`)
console.log(`    history=${(promptBytes / 1024).toFixed(2)}KB(${promptBytes}B) n_predict=${nPredict} runs=${runs} cache_prompt=${cachePrompt}`)

const rows = []
for (let i = 1; i <= runs; i++) {
  const t0 = Date.now()
  let resp, body
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt, n_predict: nPredict, temperature: 0, stream: false, cache_prompt: cachePrompt }),
    })
    body = await resp.json()
  } catch (e) {
    console.error(`run ${i}: 请求失败 ${e.message}`)
    process.exit(2)
  }
  const wallMs = Date.now() - t0
  const t = body && body.timings ? body.timings : null
  if (!t || t.predicted_n == null) {
    console.error(`run ${i}: 响应缺 timings（HTTP ${resp.status}）：${JSON.stringify(body).slice(0, 300)}`)
    process.exit(3)
  }
  const row = {
    wallMs,
    promptN: t.prompt_n ?? 0,
    promptMs: t.prompt_ms ?? 0,
    predictedN: t.predicted_n ?? 0,
    predictedMs: t.predicted_ms ?? 0,
  }
  rows.push(row)
  console.log(
    `    run ${i}: wall=${fmtSec(wallMs)}s  prefill=${fmtTokPerSec(row.promptN, row.promptMs)} tok/s(${row.promptN} tok/${fmtSec(row.promptMs)}s)  ` +
    `decode=${fmtTokPerSec(row.predictedN, row.predictedMs)} tok/s(${row.predictedN} tok/${fmtSec(row.predictedMs)}s)`,
  )
}

const avg = (f) => rows.reduce((s, r) => s + f(r), 0) / rows.length
const sum = (f) => rows.reduce((s, r) => s + f(r), 0)
const avgDecode = sum((r) => r.predictedN) * 1000 / sum((r) => r.predictedMs) // 加权平均，更稳
const avgPrefill = sum((r) => r.promptN) * 1000 / sum((r) => r.promptMs)
console.log(
  `    avg : wall=${fmtSec(avg((r) => r.wallMs))}s  prefill=${avgPrefill.toFixed(1)} tok/s  ` +
  `decode=${avgDecode.toFixed(1)} tok/s  (prompt=${Math.round(avg((r) => r.promptN))} tok, predicted=${Math.round(avg((r) => r.predictedN))} tok)`,
)
