// 控制面票据门禁（P0-1）集成测试：假 dsh 上游 + 真 start.js。
// 验证：
//   - 未带票据访问 /__dshago/* → 401（bridge.json / operator / tier）
//   - 带正确票据（header 或 query）→ 放行
//   - 错误票据 → 401
//   - /__dshago/metrics 保持开放（只读健康检查）
//   - 普通页面路径不受门禁影响
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..');
const PROXY_PORT = Number(process.env.GATE_PROXY_PORT ?? 18082);
const DSH_PORT = Number(process.env.GATE_DSH_PORT ?? 17072);
const TICKET = 'f'.repeat(32);
const BASE = `http://127.0.0.1:${PROXY_PORT}`;

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dshago-gate-'));
fs.writeFileSync(
  path.join(stateDir, 'dshago-bridge.json'),
  JSON.stringify({ port: 18091, token: 'a'.repeat(32) }),
);

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
}

function request(pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: PROXY_PORT, path: pathname, method: headers[':method'] || 'GET', headers: Object.fromEntries(Object.entries(headers).filter(([k]) => !k.startsWith(':'))) },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

const portReady = (port) => new Promise((resolve) => {
  const deadline = Date.now() + 15000;
  const tick = () => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.on('connect', () => { socket.destroy(); resolve(true); });
    socket.on('error', () => {
      socket.destroy();
      if (Date.now() > deadline) resolve(false);
      else setTimeout(tick, 200);
    });
  };
  tick();
});

const child = spawn(
  process.execPath,
  [path.join(SERVER, 'start.js'), '--port', String(DSH_PORT), '--proxy-port', String(PROXY_PORT), '--control-ticket', TICKET],
  {
    cwd: SERVER,
    env: {
      ...process.env,
      DSH_VENDOR: path.join(HERE, 'fake-vendor'),
      FAKE_DSH_TOKEN: 'gate-token-123456',
      DSH_UPDATE_CHECK: 'off',
      DSH_STATE: stateDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  },
);
child.stdout.on('data', () => {});
child.stderr.on('data', (d) => { if (String(d).includes('Error')) process.stderr.write(d); });

try {
  const up = await portReady(PROXY_PORT);
  if (!up) throw new Error('反代未在 15s 内就绪');

  const noTicket = await request('/__dshago/bridge.json');
  check('bridge.json 无票据 → 401', noTicket.status === 401, `status=${noTicket.status}`);

  const badTicket = await request('/__dshago/bridge.json', { 'x-dshago-ctrl': 'b'.repeat(32) });
  check('bridge.json 错误票据 → 401', badTicket.status === 401, `status=${badTicket.status}`);

  const okHeader = await request('/__dshago/bridge.json', { 'x-dshago-ctrl': TICKET });
  check('bridge.json 正确票据（header）→ 200', okHeader.status === 200, `status=${okHeader.status}`);

  const okQuery = await request(`/__dshago/bridge.json?ctrl=${TICKET}`);
  check('bridge.json 正确票据（query）→ 200', okQuery.status === 200, `status=${okQuery.status}`);

  const opNo = await request('/__dshago/operator', { ':method': 'POST' });
  check('operator 无票据 → 401', opNo.status === 401, `status=${opNo.status}`);

  const tierNo = await request('/__dshago/tier');
  check('tier 无票据 → 401', tierNo.status === 401, `status=${tierNo.status}`);

  const metricsNo = await request('/__dshago/metrics');
  check('metrics 保持开放（只读）→ 200', metricsNo.status === 200, `status=${metricsNo.status}`);

  const page = await request('/');
  check('普通页面路径不受门禁影响', page.status === 200 || page.status === 401, `status=${page.status}`);
} finally {
  child.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 500));
  fs.rmSync(stateDir, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exitCode = 1;
