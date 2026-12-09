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
/**
 * dsh 包目录的解析顺序（新布局优先）：
 *   1. DSH_VENDOR 环境变量（显式指定，最高优先级）
 *   2. <root>/vendor-current/node_modules/@deepseek-ai/dsh  ← --with-deps 产出的完整树
 *   3. <root>/vendor-current/deepseek-ai/dsh               ← 只有官方包的审计树
 *   4. <root>/vendor/node_modules/@deepseek-ai/dsh          ← 旧布局 + 依赖
 *   5. <root>/vendor/deepseek-ai/dsh                        ← 旧布局
 * 取第一个存在 lib/bin.js 的候选；全都不存在时退回候选 5（让启动时报出真实路径）。
 */
function resolveDshVendor() {
  if (process.env.DSH_VENDOR) return process.env.DSH_VENDOR;
  // 两个根都要试：DSH_ROOT（部署目录，默认 /data/local/tmp/dsh-ago）与仓库根（本文件上一级）。
  // 只试 DSH_ROOT 会让「在仓库里直接跑」找不到 vendor，进而用不存在的 cwd spawn 报 ENOENT。
  const roots = [DSH_ROOT, path.resolve(__dirname, '..')];
  const candidates = [];
  for (const root of roots) {
    candidates.push(path.join(root, 'vendor-current', 'node_modules', '@deepseek-ai', 'dsh'));
    candidates.push(path.join(root, 'vendor-current', 'deepseek-ai', 'dsh'));
    candidates.push(path.join(root, 'vendor', 'node_modules', '@deepseek-ai', 'dsh'));
    candidates.push(path.join(root, 'vendor', 'deepseek-ai', 'dsh'));
  }
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'lib', 'bin.js'))) return candidate;
  }
  return candidates[candidates.length - 1];
}
const DSH_VENDOR = resolveDshVendor();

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
// 三个更新组件的状态统一从这个文件出口（缺一不可）：
//   dsh    —— current=<vendor>/package.json.version，latest=registry dist-tags.latest
//   node   —— current=process.version，required=<vendor>/package.json.engines.node
//   kernel —— installed=`tsu -c "dumpsys webviewupdate"`，latest=kernel/manifest.json.version
// 任何一项读不到都降级成 null/false，绝不让启动检查抛错或阻塞启动。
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

// ------------------------- checkUpdates 的紧邻辅助函数（node / kernel 两项） -------------------------

// 只在本区块用到的引用，放在这里而不是文件顶部，避免动到启动流程的既有代码。
const { execFile } = require('child_process');

/** 读 JSON 文件；不存在 / 无权限 / 坏 JSON 一律返回 null（启动检查必须容错）。 */
function readJsonQuiet(file) {
  if (!file) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) { return null; }
}

/** 把 `24`、`24.22`、`24.22.3`、`24.x` 解析成 {major,minor,patch}，缺位/wildcard 记 null。 */
function parsePartialVersion(text) {
  const m = /^(\d+)(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?/.exec(String(text).trim());
  if (!m) return null;
  const part = (raw) => (raw === undefined || raw === 'x' || raw === 'X' || raw === '*') ? null : Number(raw);
  return { major: Number(m[1]), minor: part(m[2]), patch: part(m[3]) };
}

function cmpTuple(a, b) {
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  return 0;
}

/** 单个比较符：`^1.2.3` `~1.2` `>=1.2.3` `>1` `<=2` `<3` `=1.2.3` / 裸版本 / `*`。 */
function satisfiesComparator(target, raw) {
  const m = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/.exec(raw);
  if (!m) return true;
  const op = m[1] || '=';
  const p = parsePartialVersion(m[2]);
  if (!p) return true; // 看不懂的范围不判「不满足」，避免误报需更新
  const lo = { major: p.major, minor: p.minor ?? 0, patch: p.patch ?? 0 };
  const cmp = cmpTuple(target, lo);
  if (op === '>=') return cmp >= 0;
  if (op === '>') return cmp > 0;
  if (op === '<=') return cmp <= 0;
  if (op === '<') return cmp < 0;
  if (op === '^') {
    const hi = p.minor === null ? { major: p.major + 1, minor: 0, patch: 0 }
      : p.major > 0 ? { major: p.major + 1, minor: 0, patch: 0 }
        : p.minor > 0 ? { major: 0, minor: p.minor + 1, patch: 0 }
          : { major: 0, minor: 0, patch: (p.patch ?? 0) + 1 };
    return cmp >= 0 && cmpTuple(target, hi) < 0;
  }
  if (op === '~') {
    const hi = p.minor === null ? { major: p.major + 1, minor: 0, patch: 0 }
      : { major: p.major, minor: p.minor + 1, patch: 0 };
    return cmp >= 0 && cmpTuple(target, hi) < 0;
  }
  // '=' 或裸版本：写了几段就比几段
  if (p.minor === null) return target.major === p.major;
  if (p.patch === null) return target.major === p.major && target.minor === p.minor;
  return cmp === 0;
}

/** 极简 semver 范围判断：支持 `a || b`、空格「与」；只覆盖 dsh 的 engines 实际写法。 */
function satisfiesRange(version, range) {
  const parsed = parsePartialVersion(String(version).replace(/^v/, ''));
  if (!parsed) return false;
  const target = { major: parsed.major, minor: parsed.minor ?? 0, patch: parsed.patch ?? 0 };
  return String(range).split('||').some((branch) => {
    const text = branch.trim();
    if (!text || text === '*' || text === 'x' || text === 'X') return true;
    return text.split(/\s+/).filter(Boolean).every((raw) => satisfiesComparator(target, raw));
  });
}

/** node 组件：当前进程的 node 版本 vs vendor 里 dsh 声明的 engines.node。 */
function checkNodeRuntime(vendorPkg) {
  const current = process.version;
  const required = vendorPkg && vendorPkg.engines && vendorPkg.engines.node
    ? String(vendorPkg.engines.node)
    : null;
  const needsUpdate = Boolean(required && !satisfiesRange(current, required));
  return { current, required, needsUpdate };
}

/** kernel/manifest.json 查找顺序：DSH_KERNEL_MANIFEST → DSH_ROOT/kernel → 仓库内 kernel/。 */
function kernelManifestFile() {
  const candidates = [
    process.env.DSH_KERNEL_MANIFEST,
    path.join(DSH_ROOT, 'kernel', 'manifest.json'),
    path.join(__dirname, '..', 'kernel', 'manifest.json'),
  ];
  for (const file of candidates) if (file && fs.existsSync(file)) return file;
  return null;
}

/** dumpsys webviewupdate 里的「包名 → versionName」（只认已装的 Valid package 行）。 */
function parseWebViewPackages(text) {
  const packages = new Map();
  const re = /^\s*Valid package (\S+) \(versionName:\s*([^,)\s]+)/gm;
  let m;
  while ((m = re.exec(text)) !== null) packages.set(m[1], m[2]);
  return packages;
}

/** dumpsys 里的「Current WebView package (name, version): (pkg, ver)」。 */
function parseCurrentWebView(text) {
  const m = /Current WebView package \(name, version\):\s*\(([^,]+),\s*([^)]+)\)/.exec(text);
  if (!m) return null;
  return { name: m[1].trim(), version: m[2].trim() };
}

/** 跑命令收 stdout；失败 / 超时 / 命令不存在都返回 null，绝不抛。 */
function execCapture(file, args, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
    try {
      const child = execFile(file, args, { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 1 << 20 },
        (error, stdout) => finish(error ? null : String(stdout)));
      child.on('error', () => finish(null));
    } catch (error) { finish(null); }
  });
}

/** kernel 组件：本机已装版本（manifest 里的包名优先）vs manifest 里的最新版本。 */
async function checkKernelStatus() {
  const manifest = readJsonQuiet(kernelManifestFile());
  const latest = manifest && manifest.version ? String(manifest.version) : null;
  const wanted = manifest && manifest.package ? String(manifest.package) : null;
  const dump = await execCapture('tsu', ['-c', 'dumpsys webviewupdate'], 5000);
  let installed = null;
  if (dump) {
    const packages = parseWebViewPackages(dump);
    if (wanted && packages.has(wanted)) installed = packages.get(wanted);
    else {
      const currentWebView = parseCurrentWebView(dump);
      if (currentWebView) installed = currentWebView.version;
      else if (packages.size === 1) installed = packages.values().next().value;
    }
  }
  const needsUpdate = Boolean(installed && latest && compareVersion(installed, latest) < 0);
  return { installed, latest, needsUpdate };
}

async function checkUpdates() {
  if (process.env.DSH_UPDATE_CHECK === 'off') return null;
  const stateDir = process.env.DSH_STATE || DSH_ROOT;
  // DSH_REGISTRY 只为自检/离线镜像留口子，默认仍是官方 registry。
  const registry = process.env.DSH_REGISTRY || 'https://registry.npmjs.org/@deepseek-ai%2Fdsh';
  const vendorPkg = readJsonQuiet(path.join(DSH_VENDOR, 'package.json'));
  const current = (vendorPkg && vendorPkg.version) || '';
  const node = checkNodeRuntime(vendorPkg);
  // 内核状态与 registry 并行取，互不阻塞；任一失败都不影响另一个。
  const kernelStatus = checkKernelStatus();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  let doc = null;
  let error = null;
  try {
    const res = await fetch(registry, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    doc = await res.json();
  } catch (fetchError) {
    error = fetchError && fetchError.name === 'AbortError'
      ? 'registry 超时（5s）'
      : `registry 不可用：${fetchError && fetchError.message ? fetchError.message : String(fetchError)}`;
  } finally {
    clearTimeout(timer);
  }
  const kernel = await kernelStatus;
  let result;
  if (doc) {
    const tags = doc['dist-tags'] || {};
    const versions = Object.keys(doc.versions || {});
    let max = versions[0] || '';
    for (const v of versions) if (!max || compareVersion(v, max) > 0) max = v;
    result = {
      current: current || null,
      latest: tags.latest || '',
      alpha: tags.alpha || '',
      maxVersion: max,
      needsUpdate: Boolean(current && compareVersion(current, max) < 0),
      node,
      kernel,
      error: null,
      checkedAt: new Date().toISOString(),
    };
  } else {
    // registry 挂掉也照样写文件：三个组件的出口统一，读文件的人不必区分「文件不存在」。
    result = {
      current: current || null,
      latest: null,
      alpha: null,
      maxVersion: null,
      needsUpdate: false,
      node,
      kernel,
      error,
      checkedAt: new Date().toISOString(),
    };
  }
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'update-check.json'), JSON.stringify(result, null, 2));
  } catch (writeError) { /* 写文件失败静默 */ }
  if (error) {
    console.warn(`[update-check] ${error}；已写入降级状态`);
  } else {
    const suffix = result.needsUpdate ? `（可更新到 ${result.maxVersion}）` : '';
    console.log(`[update-check] 当前 ${current || '未知'} / 最新 ${result.maxVersion || '未知'}${suffix}`);
  }
  console.log(`[update-check] node ${node.current}（要求 ${node.required || '未声明'}${node.needsUpdate ? '，需升级' : ''}）`
    + ` / kernel ${kernel.installed || '未知'} → ${kernel.latest || '未知'}${kernel.needsUpdate ? '（可更新）' : ''}`);
  return result;
}

// 自检模式（server/test/update-check.test.mjs 用；也可 `node server/start.js --update-check-only`）：
// 只跑一次更新检查、写完 update-check.json 就退出，不启动 dsh 子进程 / 反代 / PTY，也不占端口。
// 顶层 return 在 CommonJS 模块里合法（Node 把模块代码包在函数里执行）。
if (process.argv.includes('--update-check-only') || process.env.DSH_UPDATE_CHECK_ONLY === '1') {
  checkUpdates().then(() => process.exit(0), () => process.exit(0));
  return;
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
        + '<script src="/__dsh/webgl.js"></script>'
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

// PTY 输出批量 / 背压 参数（与 docs/TERM-PERF.md 一致）。
// 批量：12ms 定时或 64KB 硬上限触发一次发送。刻意不在每个 \r/\n 边界刷新：
//       PTY 的 ONLCR 会把 \n 转成 \r\n，逐行刷新会让 `cat 大文件` 退化成数千条小消息，
//       正好是我们要消除的反模式；12ms 已远低于人眼/进度条刷新阈值（~80fps）。
// 背压：ws 发送缓冲超 1MB 暂停 PTY 读（shell.pause），回落到 256KB 以下再恢复。
const PTY_BATCH_MS = 12;
const PTY_BATCH_MAX = 64 * 1024;
const WS_HIGH_WATER = 1 * 1024 * 1024;
const WS_LOW_WATER = 256 * 1024;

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

  // 协议协商：客户端发 {t:'p',v:2} 后，输出帧改为二进制（原始字节），控制帧仍 JSON。
  // 老客户端（如 smoke）不发该消息，输出保持 JSON {t:'o',d}，完全向后兼容。
  let binaryOutput = false;
  let closed = false;
  let paused = false;
  let everPaused = false;
  let maxBufferedAmount = 0;

  // 输出批量器
  let outChunks = [];
  let outSize = 0;
  let outTimer = null;

  const sendOutput = (buffer) => {
    if (closed || socket.readyState !== socket.OPEN) return;
    if (binaryOutput) {
      socket.send(buffer, { binary: true });
    } else {
      socket.send(JSON.stringify({ t: 'o', d: buffer.toString('utf8') }));
    }
    if (socket.bufferedAmount > maxBufferedAmount) maxBufferedAmount = socket.bufferedAmount;
    checkBackpressure();
  };

  const flushOutput = () => {
    if (outTimer) { clearTimeout(outTimer); outTimer = null; }
    if (!outChunks.length) return;
    const chunk = outChunks.length === 1 ? outChunks[0] : Buffer.concat(outChunks);
    outChunks = [];
    outSize = 0;
    sendOutput(chunk);
  };

  const pushOutput = (data) => {
    if (closed) return;
    const chunk = Buffer.from(data, 'utf8');
    outChunks.push(chunk);
    outSize += chunk.length;
    if (outSize >= PTY_BATCH_MAX) {
      flushOutput();
    } else if (!outTimer) {
      outTimer = setTimeout(flushOutput, PTY_BATCH_MS);
    }
  };

  // 背压：发送后若缓冲超 1MB 则 pause，并周期性探测回落到 256KB 后 resume。
  let drainTimer = null;
  const stopDrainCheck = () => {
    if (drainTimer) { clearInterval(drainTimer); drainTimer = null; }
  };
  const startDrainCheck = () => {
    if (drainTimer) return;
    drainTimer = setInterval(() => {
      if (closed) { stopDrainCheck(); return; }
      try {
        if (paused && socket.bufferedAmount <= WS_LOW_WATER) {
          paused = false;
          shell.resume();
          stopDrainCheck();
        }
      } catch (error) { stopDrainCheck(); }
    }, 25);
  };
  const checkBackpressure = () => {
    if (closed) return;
    try {
      if (!paused && socket.bufferedAmount >= WS_HIGH_WATER) {
        paused = true;
        everPaused = true;
        shell.pause();
        startDrainCheck();
      }
    } catch (error) { /* pause 可能因进程退出抛错 */ }
  };

  shell.onData(pushOutput);
  shell.onExit(() => {
    ptyProcesses.delete(shell);
    flushOutput();
    if (socket.readyState === socket.OPEN) socket.close(1000, 'PTY exited');
  });

  socket.on('message', (raw) => {
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch (error) {
      return;
    }
    if (message.t === 'p') {
      // 协商二进制输出协议（v2 起）。
      binaryOutput = true;
    } else if (message.t === 'g') {
      // 基准/诊断用：返回发送缓冲水位与暂停状态（控制帧，JSON）。
      if (socket.readyState === socket.OPEN) {
        socket.send(JSON.stringify({
          t: 'g', ba: socket.bufferedAmount, maxBa: maxBufferedAmount, paused, everPaused, binary: binaryOutput
        }));
      }
    } else if (message.t === 'i' && typeof message.d === 'string') {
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

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (outTimer) clearTimeout(outTimer);
    stopDrainCheck();
    outChunks = [];
    outSize = 0;
    ptyProcesses.delete(shell);
    try { shell.kill(); } catch (error) { /* 进程可能已退出 */ }
  };
  socket.on('close', cleanup);
  socket.on('error', cleanup);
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
