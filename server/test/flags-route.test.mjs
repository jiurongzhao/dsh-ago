// /__dshago/flags 集成测试：真起 start.js，带票据读取开关；JSON 日志模式下输出应为 JSON 行。
import { spawn } from 'node:child_process'
import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER = path.resolve(HERE, '..')
const PROXY_PORT = Number(process.env.FLAGS_PROXY_PORT ?? 18093)
const DSH_PORT = Number(process.env.FLAGS_DSH_PORT ?? 17083)
const TICKET = 'c9d8e7f6a5b4c3d2e1f0091827364554'
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dshago-flags-'))

const child = spawn(process.execPath, [path.join(SERVER, 'start.js'), '--port', String(DSH_PORT), '--proxy-port', String(PROXY_PORT), '--control-ticket', TICKET], {
  cwd: SERVER,
  env: { ...process.env, DSH_VENDOR: path.join(HERE, 'fake-vendor'), FAKE_DSH_TOKEN: 'flags-token-1234', DSH_UPDATE_CHECK: 'off', DSH_STATE: stateDir, DSHAGO_LOG_JSON: '1', DSHAGO_RATE_LIMIT: '0' },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let out = ''
child.stdout.on('data', (d) => { out += d }); child.stderr.on('data', (d) => { out += d })

const ready = (port) => new Promise((resolve) => {
  const deadline = Date.now() + 15000
  const tick = () => {
    const s = net.connect({ host: '127.0.0.1', port })
    s.on('connect', () => { s.destroy(); resolve(true) })
    s.on('error', () => { s.destroy(); Date.now() > deadline ? resolve(false) : setTimeout(tick, 200) })
  }
  tick()
})
const get = (p) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port: PROXY_PORT, path: p, headers: { 'x-dshago-ctrl': TICKET } }, (res) => {
    let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ code: res.statusCode, body: b }))
  }).on('error', reject)
})

let ok = true
try {
  if (!(await ready(PROXY_PORT))) throw new Error('反代未就绪')
  const flags = await get('/__dshago/flags')
  const json = JSON.parse(flags.body)
  console.log('flags:', flags.code, JSON.stringify(json.flags))
  ok = ok && flags.code === 200 && json.flags['log-json'] === true && json.flags['rate-limit'] === 0
  const noTicket = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: PROXY_PORT, path: '/__dshago/flags' }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)) }).on('error', reject)
  })
  console.log('no-ticket ->', noTicket)
  ok = ok && noTicket === 401
  const lines = out.split('\n').filter(Boolean)
  const jsonLines = lines.filter((l) => { try { return JSON.parse(l).level !== undefined } catch { return false } })
  console.log('log lines:', lines.length, 'json lines:', jsonLines.length)
  ok = ok && jsonLines.length > 0
} finally {
  child.kill('SIGTERM')
  await new Promise((r) => setTimeout(r, 400))
  fs.rmSync(stateDir, { recursive: true, force: true })
}
console.log(ok ? 'PASS flags + json log' : 'FAIL')
if (!ok) process.exitCode = 1
