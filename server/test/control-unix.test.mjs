// /__dshago/ctl/* 走 App 的 Unix socket（P0-1）：验证反代不再需要把 token 交给页面。
// 假 App 控制服务：一个最小 HTTP-over-UDS 服务，记录收到的请求头。
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..');
const PROXY_PORT = Number(process.env.UDS_PROXY_PORT ?? 18084);
const DSH_PORT = Number(process.env.UDS_DSH_PORT ?? 17074);
const TICKET = 'e'.repeat(32);

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dshago-uds-'));
// 与 App 侧一致：抽象命名空间（\0 前缀），Node/uv 用同一约定连接
const sockPath = `\0dshago-uds-${process.pid}`;
const seen = { paths: [], tokens: [] };

// 假控制服务：只回一行 JSON，按请求头判断是否被塞了 token
const app = net.createServer((conn) => {
  let buf = Buffer.alloc(0);
  conn.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    const end = buf.indexOf('\r\n\r\n');
    if (end < 0) return;
    const head = buf.slice(0, end).toString('utf8');
    const [requestLine, ...rest] = head.split('\r\n');
    const headers = {};
    for (const line of rest) {
      const i = line.indexOf(':');
      if (i > 0) headers[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim();
    }
    seen.paths.push(requestLine.split(' ')[1]);
    seen.tokens.push(headers['x-dshago-token'] || '');
    const body = JSON.stringify({ ok: true, via: 'unix', path: requestLine.split(' ')[1] });
    conn.end(
      'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n'
      + `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
    );
  });
});
await new Promise((resolve) => app.listen(sockPath, resolve));
fs.writeFileSync(
  path.join(stateDir, 'dshago-bridge.json'),
  JSON.stringify({ port: 18091, token: 'c'.repeat(32), unix: sockPath }),
);

function request(pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: PROXY_PORT, path: pathname, headers },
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
    const s = net.connect({ host: '127.0.0.1', port });
    s.on('connect', () => { s.destroy(); resolve(true); });
    s.on('error', () => { s.destroy(); Date.now() > deadline ? resolve(false) : setTimeout(tick, 200); });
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
      FAKE_DSH_TOKEN: 'uds-token-123456',
      DSH_UPDATE_CHECK: 'off',
      DSH_STATE: stateDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  },
);
child.stdout.on('data', () => {});
child.stderr.on('data', () => {});

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
};

try {
  if (!(await portReady(PROXY_PORT))) throw new Error('反代未在 15s 内就绪');

  const noTicket = await request('/__dshago/ctl/status');
  check('ctl 无票据 → 401', noTicket.status === 401, `status=${noTicket.status}`);

  const okRes = await request('/__dshago/ctl/status', { 'x-dshago-ctrl': TICKET });
  check('ctl 有票据 → 200 且经 unix 转发', okRes.status === 200 && okRes.body.includes('"via":"unix"'), `status=${okRes.status} body=${okRes.body}`);

  const posted = await new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: PROXY_PORT, path: '/__dshago/ctl/v1/apk-check?x=1', method: 'POST', headers: { 'x-dshago-ctrl': TICKET, 'content-type': 'application/json' } },
      (res) => { let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode, body: b })); },
    );
    req.on('error', reject);
    req.end('{}');
  });
  check('POST + query 透传', posted.status === 200 && posted.body.includes('/v1/apk-check?x=1'), `status=${posted.status}`);

  check('转发时未携带 token 头', seen.tokens.every((t) => t === ''), `tokens=${JSON.stringify(seen.tokens)}`);
  check('路径到达 App 侧', seen.paths.some((p) => p && p.endsWith('/status')), JSON.stringify(seen.paths));

  // 未编码的 ../ 会被 URL 解析器归一掉，因此不会进入 ctl 转发分支（上游 404）
  // 请求合并（#46）：5 个并发相同 GET 只应打上游一次
  const before = seen.paths.filter((p) => p === '/status').length;
  await Promise.all(Array.from({ length: 5 }, () => request('/__dshago/ctl/status', { 'x-dshago-ctrl': TICKET })));
  const after = seen.paths.filter((p) => p === '/status').length;
  check('5 个并发 GET 合并为 1 次上游请求', after - before === 1, `upstream=${after - before}`);

  const norm = await request('/__dshago/ctl/../etc/passwd', { 'x-dshago-ctrl': TICKET });
  check('归一化后的 ../ 不会被转发到 App', norm.status === 404 && !seen.paths.some((p) => p && p.includes('passwd')), `status=${norm.status}`);

  // WHATWG URL 把 %2e%2e 也当 dot segment 归一，同样进不了 ctl 分支；
  // 白名单（只允许 [A-Za-z0-9_-./]）是二道保险，防未来换解析器时漏网。
  const enc = await request('/__dshago/ctl/%2e%2e/etc/passwd', { 'x-dshago-ctrl': TICKET });
  check('编码穿越路径同样不被转发', enc.status === 404 && !seen.paths.some((p) => p && p.includes('passwd')), `status=${enc.status}`);
} finally {
  child.kill('SIGTERM');
  app.close();
  await new Promise((r) => setTimeout(r, 500));
  fs.rmSync(stateDir, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exitCode = 1;
