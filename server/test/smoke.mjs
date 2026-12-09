// server/ 链路离线冒烟：假 dsh 上游 + 真 start.js + 真 PTY（su -c bash）
import { spawn } from 'node:child_process';
import { WebSocket } from 'ws';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..');
const TOKEN = 'test-token-123456';
// 端口可配：默认 8080/8081，避免与其他测试或本地服务撞车时用 SMOKE_* 覆盖
const PROXY_PORT = Number(process.env.SMOKE_PROXY_PORT ?? 8080);
const TERM_PORT = Number(process.env.SMOKE_TERM_PORT ?? 8081);
const DSH_PORT = Number(process.env.SMOKE_DSH_PORT ?? 7070);
const BASE = `http://127.0.0.1:${PROXY_PORT}`;
const WS_BASE = `ws://127.0.0.1:${TERM_PORT}`;
const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
}
const get = (url) => new Promise((resolve, reject) => {
  http.get(url, (res) => { let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode, body: b })); })
    .on('error', reject);
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const child = spawn(process.execPath, [path.join(SERVER, 'start.js'), '--port', String(DSH_PORT), '--proxy-port', String(PROXY_PORT), '--term-port', String(TERM_PORT)], {
  cwd: SERVER,
  env: { ...process.env, DSH_VENDOR: path.join(HERE, 'fake-vendor'), TERM_TOKEN: TOKEN },
  stdio: 'inherit',
});

try {
  // 等 8080 就绪
  let ready = false;
  for (let i = 0; i < 40; i += 1) {
    await sleep(250);
    try { await get(`${BASE}/api/ping`); ready = true; break; } catch { /* retry */ }
  }
  check('反代端口就绪', ready);
  if (!ready) throw new Error('proxy not ready');

  const page = await get(`${BASE}/`);
  check('HTML 被注入 token', page.body.includes('__TERM_TOKEN__'));
  check('HTML 被注入 xterm 脚本', page.body.includes('/__dsh/xterm.js') && page.body.includes('/__dsh/panel.js'));
  check('注入位于 </body> 之前', page.body.indexOf('/__dsh/panel.js') < page.body.indexOf('</body>'));

  const ping = await get(`${BASE}/api/ping`);
  check('普通请求被代理（不注入）', ping.status === 200 && ping.body.includes('fake-dsh') && !ping.body.includes('__dsh'));

  const stat = await get(`${BASE}/__dsh/README.md`);
  check('/__dsh/* 静态可访问', stat.status === 200 && stat.body.length > 0);

  // token 校验
  const bad = await new Promise((resolve) => {
    const ws = new WebSocket(`${WS_BASE}/term?token=wrong`);
    ws.on('close', (code) => resolve(code));
    ws.on('error', () => resolve('error'));
    setTimeout(() => resolve('timeout'), 3000);
  });
  check('错误 token 被拒绝', bad === 4001, String(bad));

  // 正确 token：执行 id，应输出 uid=0
  const out = await new Promise((resolve) => {
    let buf = '';
    const ws = new WebSocket(`${WS_BASE}/term?token=${TOKEN}`);
    ws.on('open', () => { ws.send(JSON.stringify({ t: 'i', d: 'id\n' })); });
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.t === 'o') { buf += m.d; if (buf.includes('uid=0')) ws.close(); }
    });
    ws.on('close', () => resolve(buf));
    setTimeout(() => { ws.close(); resolve(buf); }, 6000);
  });
  check('PTY 以 root 执行命令', out.includes('uid=0'), out.trim().split('\n')[0] ?? '');
} catch (e) {
  check('异常', false, e instanceof Error ? e.message : String(e));
} finally {
  child.kill('SIGTERM');
  await sleep(500);
  child.kill('SIGKILL');
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length === 0 ? 0 : 1);
