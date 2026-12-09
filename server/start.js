/*
 * 安全提示：本服务会创建 root 权限的 PTY，token 是唯一的访问防线。
 * 所有服务仅绑定 127.0.0.1；不要将端口暴露到公网或其它网卡。
 * 日志不得打印 token；分享日志前仍应检查注入页面等内容。
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const httpProxy = require('http-proxy');
const pty = require('node-pty');
const { WebSocketServer } = require('ws');

// 注意：dsh 的入口是 <包目录>/lib/bin.js，所以默认值必须指到 dsh 包本身，
// 而不是 @deepseek-ai 这一层的父目录（子智能体复查时发现的真实缺陷）。
// 工作根目录与 init-root.sh 的 APP_DIR 保持一致，可用 DSH_ROOT 覆盖。
const DSH_ROOT = process.env.DSH_ROOT || '/data/local/tmp/dsh-ago';
// 优先用 vendor-current（scripts/update-vendor.sh 更新后指向新版本），
// 不存在时回退到旧路径 vendor/（保持旧布局兼容）。
const DSH_VENDOR = process.env.DSH_VENDOR
  || (fs.existsSync(path.join(DSH_ROOT, 'vendor-current', 'deepseek-ai', 'dsh', 'lib', 'bin.js'))
    ? path.join(DSH_ROOT, 'vendor-current', 'deepseek-ai', 'dsh')
    : path.join(DSH_ROOT, 'vendor', 'deepseek-ai', 'dsh'));

/** 从 argv 读 `--name value`，缺省用 fallback。 */
function argValue(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index < 0) return fallback;
  const raw = process.argv[index + 1];
  const value = Number.parseInt(raw ?? '', 10);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}
const STATIC_DIR = path.join(__dirname, 'static');
const PANEL_PATH = path.join(__dirname, 'panel.js');
const TERM_TOKEN = process.env.TERM_TOKEN || crypto.randomBytes(32).toString('hex');
const DSH_PORT = argValue('--port', 7070);
const PROXY_PORT = argValue('--proxy-port', 8080);
const PTY_PORT = argValue('--term-port', 8081);
const HOST = '127.0.0.1';

const ptyProcesses = new Set();
let dshChild;
let proxyServer;
let ptyServer;
let proxy;
let shuttingDown = false;

// ---------------------------------------------------------------- 启动时更新检查
// 异步查一次 npm registry 是否有新版本；不阻塞启动、不自动安装，失败静默。
// 结果写 ${DSH_STATE:-/data/local/tmp/dsh-ago}/update-check.json。
function parseVersion(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(version));
  if (!m) return null;
  return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] ? m[4].split('.') : [] };
}
function compareVersion(a, b) {
  const pa = parseVersion(a); const pb = parseVersion(b);
  if (!pa || !pb) return String(a).localeCompare(String(b));
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (!pa.pre.length && !pb.pre.length) return 0;
  if (!pa.pre.length) return 1;
  if (!pb.pre.length) return -1;
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i += 1) {
    if (i >= pa.pre.length) return -1;
    if (i >= pb.pre.length) return 1;
    const x = pa.pre[i]; const y = pb.pre[i];
    const nx = /^\d+$/.test(x); const ny = /^\d+$/.test(y);
    if (nx && ny) { if (+x !== +y) return +x - +y; }
    else if (nx) return -1;
    else if (ny) return 1;
    else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}
function checkUpdates() {
  if (process.env.DSH_UPDATE_CHECK === 'off') return;
  const stateDir = process.env.DSH_STATE || DSH_ROOT;
  const registry = 'https://registry.npmjs.org/@deepseek-ai%2Fdsh';
  const current = (() => {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(DSH_VENDOR, 'package.json'), 'utf8'));
      return pkg.version || '';
    } catch (error) { return ''; }
  })();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  fetch(registry, { signal: controller.signal })
    .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
    .then((doc) => {
      clearTimeout(timer);
      const tags = doc['dist-tags'] || {};
      const versions = Object.keys(doc.versions || {});
      let max = versions[0] || '';
      for (const v of versions) if (!max || compareVersion(v, max) > 0) max = v;
      const needsUpdate = Boolean(current && compareVersion(current, max) < 0);
      const result = {
        current: current || null,
        latest: tags.latest || '',
        alpha: tags.alpha || '',
        maxVersion: max,
        needsUpdate,
        checkedAt: new Date().toISOString(),
      };
      try {
        fs.mkdirSync(stateDir, { recursive: true });
        fs.writeFileSync(path.join(stateDir, 'update-check.json'), JSON.stringify(result, null, 2));
      } catch (error) { /* 写文件失败静默 */ }
      const suffix = needsUpdate ? `（可更新到 ${max}）` : '';
      console.log(`[update-check] 当前 ${current || '未知'} / 最新 ${max || '未知'}${suffix}`);
    })
    .catch(() => { clearTimeout(timer); /* 超时或网络失败：静默 */ });
}
void checkUpdates();

// 启动 DSH Web 服务，仅监听本机回环地址。
dshChild = spawn(
  process.execPath,
  [path.join(DSH_VENDOR, 'lib', 'bin.js'), 'web', '--port', String(DSH_PORT), '--host', '127.0.0.1', '--no-open'],
  { cwd: DSH_VENDOR, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] },
);

// dsh web 自带鉴权：启动时打印 http://127.0.0.1:<port>/?token=...
// 反代必须替浏览器补上这个 token（否则一律 401）。
let upstreamToken = null;
let tokenWaiters = [];
function whenTokenReady() {
  if (upstreamToken !== null) return Promise.resolve(upstreamToken);
  return new Promise((resolve, reject) => {
    // 上游若不需要鉴权（例如测试用的假 dsh），超时不应阻塞整个反代：
    // 记一条告警后放行，token 缺失由上游自行决定（真实 dsh 会返回 401，属正常现象）。
    const timer = setTimeout(() => {
      console.warn('[start] 未捕获到 dsh token（15s），按无鉴权上游继续');
      upstreamToken = '';
      for (const waiter of tokenWaiters) waiter('');
      tokenWaiters = [];
      resolve('');
    }, 15000);
    tokenWaiters.push((token) => { clearTimeout(timer); resolve(token); });
  });
}
function scanToken(text) {
  const m = /[?&]token=([A-Za-z0-9_\-]+)/.exec(text);
  if (m && m[1] && upstreamToken === null) {
    upstreamToken = m[1];
    for (const waiter of tokenWaiters) waiter(upstreamToken);
    tokenWaiters = [];
    console.log('[start] 已捕获 dsh 鉴权 token');
  }
}
dshChild.stdout.on('data', (chunk) => { const text = chunk.toString(); scanToken(text); process.stdout.write(text); });
dshChild.stderr.on('data', (chunk) => { const text = chunk.toString(); scanToken(text); process.stderr.write(text); });

dshChild.on('error', (error) => {
  console.error('DSH 子进程启动失败：', error.message);
  shutdown(1);
});
dshChild.on('exit', (code, signal) => {
  if (!shuttingDown) {
    console.error(`DSH 子进程退出：code=${code} signal=${signal}`);
    shutdown(code || 1);
  }
});

proxy = httpProxy.createProxyServer({
  target: `http://${HOST}:${DSH_PORT}`,
  ws: true
});
proxy.on('error', (error, req, res) => {
  console.error('反向代理错误：', error.message);
  if (res && res.writeHead && !res.headersSent) {
    res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Gateway');
  }
});

function contentType(filePath) {
  const types = {
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.map': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2'
  };
  return types[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

// 仅允许读取 server/static 内的文件，规范化路径后校验目录边界。
function serveStatic(req, res, pathname) {
  const relative = decodeURIComponent(pathname.slice('/__dsh/'.length));
  if (relative === 'panel.js') {
    const source = fs.readFileSync(PANEL_PATH, 'utf8');
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    res.end(source);
    return;
  }
  const normalized = path.normalize(relative).replace(/^(\.\.(\/|\\|$))+/, '');
  const filePath = path.resolve(STATIC_DIR, normalized);
  if (filePath !== STATIC_DIR && !filePath.startsWith(STATIC_DIR + path.sep)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  fs.stat(filePath, (statError, stat) => {
    if (statError || !stat.isFile()) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    res.writeHead(200, { 'Content-Type': contentType(filePath), 'Content-Length': stat.size });
    fs.createReadStream(filePath).pipe(res);
  });
}

// 获取上游 HTML，并在 </body> 前注入 token、xterm 与终端面板。
function serveInjectedHtml(req, res) {
  const options = {
    hostname: HOST,
    port: DSH_PORT,
    path: req.url,
    method: 'GET',
    headers: { ...req.headers, host: `${HOST}:${DSH_PORT}`, 'accept-encoding': 'identity' }
  };
  const upstream = http.request(options, (upstreamRes) => {
    if (upstreamRes.statusCode < 200 || upstreamRes.statusCode >= 300) {
      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
      upstreamRes.pipe(res);
      return;
    }
    const chunks = [];
    upstreamRes.on('data', (chunk) => chunks.push(chunk));
    upstreamRes.on('end', () => {
      const html = Buffer.concat(chunks).toString('utf8');
      const injection = `<script>window.__TERM_TOKEN__=${JSON.stringify(TERM_TOKEN)};</script>`
        + '<link rel="stylesheet" href="/__dsh/xterm.css">'
        + '<script src="/__dsh/xterm.js"></script>'
        + '<script src="/__dsh/fit.js"></script>'
        + '<script src="/__dsh/panel.js"></script>';
      const output = html.replace('</body>', injection + '</body>');
      const headers = { ...upstreamRes.headers };
      delete headers['content-length'];
      delete headers['content-encoding'];
      headers['content-type'] = 'text/html; charset=utf-8';
      res.writeHead(upstreamRes.statusCode, headers);
      res.end(output);
    });
  });
  upstream.on('error', (error) => {
    console.error('获取 DSH 页面失败：', error.message);
    if (!res.headersSent) res.writeHead(502);
    res.end('Bad Gateway');
  });
  upstream.end();
}

proxyServer = http.createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url, `http://${HOST}:${PROXY_PORT}`);
  } catch (error) {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }
  // dsh web 需要 token 才能访问：启动早期先等它打印出 token，再放行。
  whenTokenReady()
    .then(() => {
      // 只在「还没有 dsh 鉴权 cookie」时补 token：
      // dsh 见到 token 会 303 下发 cookie 并重定向，若每次都补 token 会无限 303。
      const hasAuthCookie = String(req.headers.cookie ?? '').includes('dsh-auth-');
      if (upstreamToken && !hasAuthCookie && !url.searchParams.has('token')) {
        url.searchParams.set('token', upstreamToken);
        req.url = `${url.pathname}${url.search}`;
      }
      dispatch(req, res, url);
    })
    .catch((error) => {
      res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`dsh 尚未就绪：${error instanceof Error ? error.message : String(error)}`);
    });
});

/** 真正的分发逻辑（token 就绪后调用）。 */
function dispatch(req, res, url) {
  if (req.method === 'GET' && url.pathname.startsWith('/__dsh/')) {
    try {
      serveStatic(req, res, url.pathname);
    } catch (error) {
      res.writeHead(400);
      res.end('Bad Request');
    }
    return;
  }
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname.endsWith('.html'))) {
    serveInjectedHtml(req, res);
    return;
  }
  proxy.web(req, res);
}
// 转发 DSH 自身的 WebSocket 升级请求。
proxyServer.on('upgrade', (req, socket, head) => {
  proxy.ws(req, socket, head);
});
proxyServer.listen(PROXY_PORT, HOST, () => {
  console.log(`反向代理已监听 http://${HOST}:${PROXY_PORT}`);
});

ptyServer = new WebSocketServer({ host: HOST, port: PTY_PORT, path: '/term' });
ptyServer.on('listening', () => {
  console.log(`PTY WebSocket 已监听 ws://${HOST}:${PTY_PORT}/term`);
});
ptyServer.on('connection', (socket, req) => {
  const url = new URL(req.url, `http://${HOST}:${PTY_PORT}`);
  if (url.searchParams.get('token') !== TERM_TOKEN) {
    socket.close(4001, 'Invalid token');
    return;
  }
  let shell;
  try {
    shell = pty.spawn('su', ['-c', 'bash -l'], {
      name: 'xterm-256color',
      cols: 120,
      rows: 32,
      env: { ...process.env, TERM: 'xterm-256color' }
    });
  } catch (error) {
    console.error('PTY 启动失败：', error.message);
    socket.close(1011, 'PTY spawn failed');
    return;
  }
  ptyProcesses.add(shell);
  shell.onData((data) => {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify({ t: 'o', d: data }));
  });
  shell.onExit(() => {
    ptyProcesses.delete(shell);
    if (socket.readyState === socket.OPEN) socket.close(1000, 'PTY exited');
  });
  socket.on('message', (raw) => {
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch (error) {
      return;
    }
    if (message.t === 'i' && typeof message.d === 'string') {
      shell.write(message.d);
    } else if (message.t === 'r' && Number.isInteger(message.cols) && Number.isInteger(message.rows)) {
      const cols = Math.max(1, Math.min(message.cols, 1000));
      const rows = Math.max(1, Math.min(message.rows, 1000));
      shell.resize(cols, rows);
    } else if (message.t === 's') {
      shell.kill();
      socket.close(1000, 'Closed');
    }
  });
  socket.on('close', () => {
    ptyProcesses.delete(shell);
    shell.kill();
  });
  socket.on('error', () => {
    ptyProcesses.delete(shell);
    shell.kill();
  });
});

function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const shell of ptyProcesses) {
    try { shell.kill(); } catch (error) { /* 进程可能已退出 */ }
  }
  ptyProcesses.clear();
  if (ptyServer) ptyServer.close();
  if (proxyServer) proxyServer.close();
  if (proxy) proxy.close();
  if (dshChild && !dshChild.killed) dshChild.kill('SIGTERM');
  setTimeout(() => process.exit(exitCode), 500).unref();
}
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
