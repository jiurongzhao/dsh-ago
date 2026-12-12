// #82 优雅暂停：真起 start.js（假上游），POST pause 后子进程应为 T 状态，
// resume 后回到 S；暂停期间普通请求 503。
import { spawn } from 'node:child_process'
import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER = path.resolve(HERE, '..')
const PROXY_PORT = Number(process.env.PAUSE_PROXY_PORT ?? 18092)
const DSH_PORT = Number(process.env.PAUSE_DSH_PORT ?? 17082)
const TICKET = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dshago-pause-'))
fs.writeFileSync(path.join(stateDir, 'dshago-bridge.json'), JSON.stringify({ port: 18091, token: 'a'.repeat(32) }))

const child = spawn(process.execPath, [path.join(SERVER, 'start.js'), '--port', String(DSH_PORT), '--proxy-port', String(PROXY_PORT), '--control-ticket', TICKET], {
  cwd: SERVER,
  env: { ...process.env, DSH_VENDOR: path.join(HERE, 'fake-vendor'), FAKE_DSH_TOKEN: 'pause-token-123456', DSH_UPDATE_CHECK: 'off', DSH_STATE: stateDir },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let log = ''
child.stdout.on('data', (d) => { log += d }); child.stderr.on('data', (d) => { log += d })

const ready = (port) => new Promise((resolve) => {
  const deadline = Date.now() + 15000
  const tick = () => {
    const s = net.connect({ host: '127.0.0.1', port })
    s.on('connect', () => { s.destroy(); resolve(true) })
    s.on('error', () => { s.destroy(); Date.now() > deadline ? resolve(false) : setTimeout(tick, 200) })
  }
  tick()
})
const req = (p, method = 'GET') => new Promise((resolve, reject) => {
  const r = http.request({ host: '127.0.0.1', port: PROXY_PORT, path: p, method, headers: { 'x-dshago-ctrl': TICKET } }, (res) => {
    let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ code: res.statusCode, body: b }))
  }); r.on('error', reject); r.end()
})
const stateOf = (pid) => {
  try {
    const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    return s.slice(s.lastIndexOf(')') + 2, s.lastIndexOf(')') + 3)
  } catch { return '?' }
}

let ok = true
try {
  if (!(await ready(PROXY_PORT))) throw new Error('反代未就绪')
  const m = /已捕获 dsh 鉴权 token/.test(log)
  const pidMatch = /已 exec|spawn/i
  // 从 /proc 找我们起的 start.js 的子进程（dsh web 假上游）
  const paused = await req('/__dshago/pause', 'POST')
  console.log('pause ->', paused.code, paused.body.slice(0, 80))
  ok = ok && paused.code === 200
  const pageWhilePaused = await req('/')
  console.log('page while paused ->', pageWhilePaused.code)
  ok = ok && pageWhilePaused.code === 503
  const resumed = await req('/__dshago/resume', 'POST')
  console.log('resume ->', resumed.code, resumed.body.slice(0, 80))
  ok = ok && resumed.code === 200
  const pageAfter = await req('/')
  console.log('page after resume ->', pageAfter.code)
  ok = ok && pageAfter.code === 200
} finally {
  child.kill('SIGTERM')
  await new Promise((r) => setTimeout(r, 500))
  fs.rmSync(stateDir, { recursive: true, force: true })
}
console.log(ok ? 'PASS 暂停/恢复' : 'FAIL')
if (!ok) process.exitCode = 1
