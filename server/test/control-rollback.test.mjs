// 应急回退开关：DSHAGO_CONTROL_TICKET_OFF=1 时，即使传了 --control-ticket 也关闭门禁。
// 线上救火用：更新入口被 401 打挂时不必回滚 APK。
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..');
const PROXY_PORT = Number(process.env.OFF_PROXY_PORT ?? 18086);
const DSH_PORT = Number(process.env.OFF_DSH_PORT ?? 17076);

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dshago-off-'));
fs.writeFileSync(
  path.join(stateDir, 'dshago-bridge.json'),
  JSON.stringify({ port: 18091, token: 'd'.repeat(32) }),
);

const child = spawn(
  process.execPath,
  [path.join(SERVER, 'start.js'), '--port', String(DSH_PORT), '--proxy-port', String(PROXY_PORT), '--control-ticket', 'a'.repeat(32)],
  {
    cwd: SERVER,
    env: {
      ...process.env,
      DSH_VENDOR: path.join(HERE, 'fake-vendor'),
      FAKE_DSH_TOKEN: 'off-token-123456',
      DSH_UPDATE_CHECK: 'off',
      DSH_STATE: stateDir,
      DSHAGO_CONTROL_TICKET_OFF: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  },
);
let log = '';
child.stdout.on('data', (d) => { log += String(d); });
child.stderr.on('data', (d) => { log += String(d); });

const portReady = (port) => new Promise((resolve) => {
  const deadline = Date.now() + 15000;
  const tick = () => {
    const s = net.connect({ host: '127.0.0.1', port });
    s.on('connect', () => { s.destroy(); resolve(true); });
    s.on('error', () => { s.destroy(); Date.now() > deadline ? resolve(false) : setTimeout(tick, 200); });
  };
  tick();
});

const request = (p) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port: PROXY_PORT, path: p }, (res) => {
    let b = '';
    res.on('data', (c) => (b += c));
    res.on('end', () => resolve({ status: res.statusCode, body: b }));
  }).on('error', reject);
});

let ok = true;
try {
  if (!(await portReady(PROXY_PORT))) {
    console.error('反代未就绪，子进程日志：\n' + log.slice(0, 2000));
    throw new Error('反代未就绪');
  }
  const r = await request('/__dshago/bridge.json');
  const pass = r.status === 200;
  console.log(`${pass ? 'PASS' : 'FAIL'}  回退开关生效：无票据 bridge.json → ${r.status}`);
  ok = pass;
  const warned = log.includes('未启用') && log.includes('DSHAGO_CONTROL_TICKET_OFF');
  console.log(`${warned ? 'PASS' : 'FAIL'}  启动日志给出回退提示`);
  ok = ok && warned;
} finally {
  child.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 400));
  fs.rmSync(stateDir, { recursive: true, force: true });
}
console.log(ok ? '\n2/2 通过' : '\n失败');
if (!ok) process.exitCode = 1;
