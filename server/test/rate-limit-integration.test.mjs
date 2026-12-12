// 限流集成测试：真起 start.js，DSHAGO_RATE_LIMIT=3（每分钟 3 次），
// 连续打 12 次控制面请求，应当出现 429。
import { spawn } from 'node:child_process'
import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER = path.resolve(HERE, '..')
const PROXY_PORT = Number(process.env.RL_PROXY_PORT ?? 18088)
const DSH_PORT = Number(process.env.RL_DSH_PORT ?? 17078)
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dshago-rl-'))
fs.writeFileSync(path.join(stateDir, 'dshago-bridge.json'), JSON.stringify({ port: 18091, token: 'a'.repeat(32) }))

const child = spawn(process.execPath, [path.join(SERVER, 'start.js'), '--port', String(DSH_PORT), '--proxy-port', String(PROXY_PORT)], {
  cwd: SERVER,
  env: { ...process.env, DSH_VENDOR: path.join(HERE, 'fake-vendor'), FAKE_DSH_TOKEN: 'rl-token-123456', DSH_UPDATE_CHECK: 'off', DSH_STATE: stateDir, DSHAGO_RATE_LIMIT: '3' },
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

const get = () => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port: PROXY_PORT, path: '/__dshago/bridge.json' }, (res) => {
    res.resume(); res.on('end', () => resolve(res.statusCode))
  }).on('error', reject)
})

let ok = false
try {
  if (!(await ready(PROXY_PORT))) throw new Error('反代未就绪')
  const codes = []
  for (let i = 0; i < 12; i++) codes.push(await get())
  const limited = codes.filter((c) => c === 429).length
  console.log('codes:', codes.join(','))
  ok = limited > 0 && codes[0] === 200
  console.log(ok ? 'PASS 出现限流 429（前 10 次放行）' : 'FAIL 未出现 429')
} finally {
  child.kill('SIGTERM')
  await new Promise((r) => setTimeout(r, 400))
  fs.rmSync(stateDir, { recursive: true, force: true })
}
if (!ok) process.exitCode = 1
