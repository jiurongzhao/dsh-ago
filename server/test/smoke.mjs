// server/ 链路离线冒烟：假 dsh 上游 + 真 start.js 反代。
// 验证「改用 dsh 官方内置终端」后的行为：
//   - 反代原样转发官方 UI（含 window.__DSH_BOOT__），不改写响应体、不注入资源
//   - token 由反代按需补齐（无 cookie 时补 token；有 cookie 时不再补，避免 303 循环）
//   - 旧的自研注入终端已下线：/__dsh/* 无本地服务、8081 无监听
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..');
const FAKE_TOKEN = 'test-token-123456';
// 端口可配：默认 8080，避免与其他测试或本地服务撞车时用 SMOKE_* 覆盖。
// TERM_PORT 只是「应无人监听」的旧 PTY 端口（8081）。
const PROXY_PORT = Number(process.env.SMOKE_PROXY_PORT ?? 8080);
const TERM_PORT = Number(process.env.SMOKE_TERM_PORT ?? 8081);
const DSH_PORT = Number(process.env.SMOKE_DSH_PORT ?? 7070);
const BASE = `http://127.0.0.1:${PROXY_PORT}`;
const UPSTREAM = `http://127.0.0.1:${DSH_PORT}`;
const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
}
const get = (url, headers = {}) => new Promise((resolve, reject) => {
  http.get(url, { headers }, (res) => {
    let b = '';
    res.on('data', (c) => (b += c));
    res.on('end', () => resolve({ status: res.statusCode, body: b, headers: res.headers }));
  }).on('error', reject);
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const portRefused = (port) => new Promise((resolve) => {
  const socket = net.connect({ host: '127.0.0.1', port });
  const done = (value) => { socket.destroy(); resolve(value); };
  socket.on('connect', () => done(false));
  socket.on('error', () => done(true));
  setTimeout(() => done(true), 2000);
});

const child = spawn(process.execPath, [path.join(SERVER, 'start.js'), '--port', String(DSH_PORT), '--proxy-port', String(PROXY_PORT)], {
  cwd: SERVER,
  env: { ...process.env, DSH_VENDOR: path.join(HERE, 'fake-vendor'), FAKE_DSH_TOKEN: FAKE_TOKEN, DSH_UPDATE_CHECK: 'off' },
  stdio: 'inherit',
});

try {
  // 等反代端口就绪
  let ready = false;
  for (let i = 0; i < 40; i += 1) {
    await sleep(250);
    try { await get(`${BASE}/api/ping`); ready = true; break; } catch { /* retry */ }
  }
  check('反代端口就绪', ready);
  if (!ready) throw new Error('proxy not ready');

  // 官方 UI 原样返回：200 + __DSH_BOOT__ + 与上游逐字节一致
  const page = await get(`${BASE}/`);
  check('页面返回 200 且为 HTML', page.status === 200 && /text\/html/.test(page.headers['content-type'] ?? ''),
    `status=${page.status} type=${page.headers['content-type'] ?? ''}`);
  check('页面含官方 __DSH_BOOT__', page.body.includes('__DSH_BOOT__'));
  const upstreamPage = await get(`${UPSTREAM}/`);
  check('响应体未被改写（与上游逐字节一致）', page.body === upstreamPage.body,
    `proxy=${page.body.length}B upstream=${upstreamPage.body.length}B`);

  // 自研注入已彻底移除
  const markers = ['__TERM_TOKEN__', '/__dsh/', '__TERM_OPTIONS__', 'xterm.css'];
  const found = markers.filter((m) => page.body.includes(m));
  check('页面不含自研注入标记', found.length === 0, found.join(',') || '无');

  const ping = await get(`${BASE}/api/ping`);
  check('普通请求被代理', ping.status === 200 && ping.body.includes('fake-dsh'));

  const legacyPanel = await get(`${BASE}/__dsh/panel.js`);
  const legacyXterm = await get(`${BASE}/__dsh/xterm.js`);
  check('旧注入路径 /__dsh/* 已下线（404）', legacyPanel.status === 404 && legacyXterm.status === 404,
    `panel.js=${legacyPanel.status} xterm.js=${legacyXterm.status}`);

  // token 行为：上游裸访问 401 → 反代补 token 后 200 并下发 cookie → 带 cookie 不再补 token
  const rawProbe = await get(`${UPSTREAM}/auth-probe`);
  check('上游无 token 时 401', rawProbe.status === 401, String(rawProbe.status));
  const proxyProbe = await get(`${BASE}/auth-probe`);
  const setCookie = proxyProbe.headers['set-cookie'] ?? [];
  check('反代补齐 token 后放行并下发 dsh-auth cookie',
    proxyProbe.status === 200 && setCookie.some((c) => c.includes('dsh-auth-')),
    `status=${proxyProbe.status} set-cookie=${setCookie.join('|')}`);
  const cookieProbe = await get(`${BASE}/auth-probe`, { cookie: 'dsh-auth-fake=1' });
  check('已有 cookie 时不再补 token（仍 200）', cookieProbe.status === 200, String(cookieProbe.status));

  // 自研 PTY WebSocket 服务已删除：8081 应无人监听
  check(`旧 PTY 端口 ${TERM_PORT} 已无监听`, await portRefused(TERM_PORT));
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
