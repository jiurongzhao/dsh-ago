// #106 预连接：token 捕获后应记录 upstreamWarmAt（通过 /__dshago/metrics 暴露）。
import { spawn } from 'node:child_process'
import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER = path.resolve(HERE, '..')
const PROXY_PORT = Number(process.env.WARM_PROXY_PORT ?? 18094)
const DSH_PORT = Number(process.env.WARM_DSH_PORT ?? 17084)
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dshago-warm-'))

const child = spawn(process.execPath, [path.join(SERVER, 'start.js'), '--port', String(DSH_PORT), '--proxy-port', String(PROXY_PORT)], {
  cwd: SERVER,
  env: { ...process.env, DSH_VENDOR: path.join(HERE, 'fake-vendor'), FAKE_DSH_TOKEN: 'warm-token-123456', DSH_UPDATE_CHECK: 'off', DSH_STATE: stateDir },
  stdio: ['ignore', 'pipe', 'pipe'],
})
child.stdout.on('data', () => {}); child.stderr.on('data', () => {})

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
  http.get({ host: '127.0.0.1', port: PROXY_PORT, path: p }, (res) => {
    let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ code: res.statusCode, body: b }))
  }).on('error', reject)
})

let ok = false
try {
  if (!(await ready(PROXY_PORT))) throw new Error('反代未就绪')
  await new Promise((r) => setTimeout(r, 1500))
  const m = await get('/__dshago/metrics')
  const j = JSON.parse(m.body)
  console.log('boot:', JSON.stringify(j.boot || j))
  ok = m.code === 200 && !!(j.boot && j.boot.upstreamWarmAt)
  console.log(ok ? 'PASS 上游预连接已记录' : 'FAIL 未记录 warmUpstream')
} finally {
  child.kill('SIGTERM')
  await new Promise((r) => setTimeout(r, 400))
  fs.rmSync(stateDir, { recursive: true, force: true })
}
if (!ok) process.exitCode = 1
