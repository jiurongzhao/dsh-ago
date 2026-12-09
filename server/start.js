/*
 * 安全提示：dsh web 的 token 是唯一的访问防线，反代会替浏览器补上它。
 * 所有服务仅绑定 127.0.0.1；不要将端口暴露到公网或其它网卡。
 * 日志不得打印 token。
 *
 * 本服务不做任何前端注入：终端能力全部来自 dsh 官方内置插件
 * （dsh-terminal / dsh-terminal-panel / dsh-client-ui-sidebar-terminal /
 * dsh-tool-terminal / dsh-api-terminal-controller，在 dsh-web-app 的
 * cordis.patch.yml 中默认启用）。我们只负责四件事：
 *   1. dsh 子进程管理；
 *   2. 捕获 dsh 打印的鉴权 token，用它做一次内部握手、由反代在服务端持有 dsh 会话 cookie
 *      （浏览器不存 cookie 也能用：剥掉浏览器带来的 dsh-auth-*，换成服务端持有的那一个）；
 *   3. 反向代理转发（含 WebSocket 升级，官方终端面板走这条链路）；
 *   4. 上游 401/303 时内部刷新 cookie 并重试一次，绝不把自跳转透给浏览器。
 * 采用这个设计的原因：Cromite 等 Android 浏览器默认不落 cookie，旧实现里
 * 「303 + Set-Cookie + Location: ./」的自跳转会让它们 ERR_TOO_MANY_REDIRECTS。
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const httpProxy = require('http-proxy');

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
const DSH_PORT = argValue('--port', 7070);
const PROXY_PORT = argValue('--proxy-port', 8080);
// 注意：旧的 --term-port（自研 PTY 的 8081）已随注入式终端一起删除。
// 老脚本仍会传这个参数，argValue 只认已知参数名，未知参数被静默忽略。
const HOST = '127.0.0.1';

let dshChild;
let proxyServer;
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

// 启动 DSH Web 服务。默认仅监听本机回环地址；若 <DSH_ROOT>/web-access.json 存在，
// 则按其中的 host / publicUrl / trustedHosts / tls 配置监听与公布地址（官方远程连接需要
// 非 loopback 的公布地址 + trusted host；这里只透传 flag，不修改官方后端）。
/** 读取可选的 web-access.json（App/runtime 根目录优先，其次仓库根目录）。 */
function readWebAccess() {
  const candidates = [
    path.join(DSH_ROOT, 'web-access.json'),
    path.join(path.resolve(__dirname, '..'), 'web-access.json'),
  ];
  for (const file of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    } catch { /* 缺文件/坏 JSON：保持默认 loopback */ }
  }
  return {};
}
// 官方设置页插件随 runtime 交付：plugin/<name>/cordis.patch.yml 逐个用启动器的 --patch 叠加。
// 早期这里只硬编码 dshago-updates；现在遍历 plugin/ 下所有带 cordis.patch.yml 的插件目录
// （dshago-updates 的「版本与更新」入口、dshago-reasoning-modes 的「推理模型」选择器 …），
// 新增插件不需要再改启动器。--patch 的位置沿用既有写法（profile 名之后、--port 之前）——
// 该顺序已在 7085/7087 实例上实测可用，且 dsh 接受重复的 --patch。
/** 本实例要叠加的所有插件 patch 文件（按目录名排序，保证启动顺序可复现）。 */
function pluginPatchFiles() {
  const roots = [DSH_ROOT, path.resolve(__dirname, '..')];
  for (const root of roots) {
    const dir = path.join(root, 'plugin');
    let names;
    try { names = fs.readdirSync(dir).sort(); } catch { continue; }
    const files = names
      .map((name) => path.join(dir, name, 'cordis.patch.yml'))
      .filter((file) => fs.existsSync(file));
    if (files.length > 0) return files;
  }
  return [];
}
const dshArgs = [path.join(DSH_VENDOR, 'lib', 'bin.js'), '--profile', 'web'];
for (const patch of pluginPatchFiles()) {
  dshArgs.push('--patch', patch);
  console.log(`[start] 插件已启用（--patch ${patch}）`);
}
const webAccess = readWebAccess();
const webHost = typeof webAccess.host === 'string' && webAccess.host.length > 0 ? webAccess.host : '127.0.0.1';
dshArgs.push('--port', String(DSH_PORT), '--host', webHost, '--no-open');
if (typeof webAccess.publicUrl === 'string' && webAccess.publicUrl.length > 0) {
  dshArgs.push('--public-url', webAccess.publicUrl);
}
for (const trusted of Array.isArray(webAccess.trustedHosts) ? webAccess.trustedHosts : []) {
  if (typeof trusted === 'string' && trusted.length > 0) dshArgs.push('--trusted-host', trusted);
}
if (typeof webAccess.tlsCert === 'string' && webAccess.tlsCert.length > 0) dshArgs.push('--tls-cert', webAccess.tlsCert);
if (typeof webAccess.tlsKey === 'string' && webAccess.tlsKey.length > 0) dshArgs.push('--tls-key', webAccess.tlsKey);
console.log(`[start] dsh 监听 host=${webHost}${webAccess.publicUrl ? ` publicUrl=${webAccess.publicUrl}` : ''}`);
dshChild = spawn(
  process.execPath,
  dshArgs,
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

// ------------------------------------------------- 服务端持有的 dsh 会话 cookie（浏览器无需 cookie）
// dsh web 的首页鉴权流程：URL 带 token → 303 + Set-Cookie + Location: ./ → 浏览器带 cookie
// 再访问才是 200。Cromite 这类浏览器默认不存 cookie，会死在 303 自跳转上；所以反代替浏览器
// 完成这次交换：token 就绪后做一次内部握手 GET /?token=...，抓住 dsh-auth-* 存到进程里；
// 之后每个请求（含 WebSocket 升级）都剥掉浏览器带来的 dsh-auth-*、换上服务端 cookie 再转发。
// 上游若回 401/303（cookie 过期、secret 轮换、回退模式补 token 后要换 cookie），内部刷新并
// 重试一次原请求，不把自跳转透给浏览器。日志只打印状态，永不打印 token / cookie。
const SESSION_COOKIE_PREFIX = 'dsh-auth-';
// dsh 的 cookie 名是 `dsh-auth-` + base64url(sha256(authority))，authority 来自 Host 头
// （HTTP 下是 host:port）。所以握手和转发都必须用浏览器看到的那个 authority，cookie 才对得上。
const PROXY_AUTHORITY = `127.0.0.1:${PROXY_PORT}`;
const HANDSHAKE_TIMEOUT = 5000;
// 只透传端到端头；逐跳头必须自己重建（HTTP 转发、WS 升级两套头不能混用）。
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'trailers', 'transfer-encoding', 'upgrade']);
// 浏览器主动断开（导航被取消、刷新、页面关闭）时上游请求会报这些错误，属正常现象，不打日志。
const CLIENT_ABORT_CODES = new Set(['ECONNRESET', 'EPIPE', 'ECONNABORTED', 'ERR_STREAM_DESTROYED']);

let sessionCookie = null; // `dsh-auth-<43 位>=<value>`；null 表示还没拿到（或回退模式）
let sessionAttempt = null; // 进行中的握手 Promise：并发请求共用，不重复握手
let sessionRetryAt = 0; // 握手失败后的冷却截止时间，避免每个请求都去撞一次

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 从 Set-Cookie 里取 dsh 刚下发的会话 cookie（换 cookie 时只有主 cookie 带非空值）。 */
function extractSessionCookie(setCookie) {
  const lines = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  for (const line of lines) {
    const m = new RegExp(`^\\s*(${SESSION_COOKIE_PREFIX}[A-Za-z0-9_-]+)=([^;]*)`).exec(String(line));
    if (m && m[2]) return `${m[1]}=${m[2]}`;
  }
  return null;
}

/** 单次内部握手：Host 用浏览器侧 authority 换 cookie；返回 null 表示网络层失败（可重试）。 */
function handshakeOnce() {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (value) => { if (!settled) { settled = true; resolve(value); } };
    const request = http.request({
      host: webHost,
      port: DSH_PORT,
      method: 'GET',
      path: `/?token=${encodeURIComponent(upstreamToken)}`,
      headers: { host: PROXY_AUTHORITY, accept: 'text/html,application/xhtml+xml', connection: 'close' },
      timeout: HANDSHAKE_TIMEOUT,
    }, (response) => {
      const cookie = extractSessionCookie(response.headers['set-cookie']);
      response.resume(); // 303 无 body，也要排空
      settle({ cookie, status: response.statusCode });
    });
    request.on('timeout', () => request.destroy(new Error('handshake timeout')));
    request.on('error', () => settle(null));
    request.end();
  });
}

/** 内部握手并保存 cookie；失败返回 false（调用方回退为旧的「按需补 token」逻辑）。 */
async function negotiateSessionCookie() {
  if (!upstreamToken) return false;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const result = await handshakeOnce();
    if (result === null) { await sleep(400); continue; } // dsh 监听建立中的竞态：重试
    if (result.cookie) {
      sessionCookie = result.cookie;
      console.log('[start] 已由反代持有 dsh 会话 cookie（浏览器无需 cookie）');
      return true;
    }
    break; // 上游有响应但没有下发 cookie：重试无意义
  }
  sessionRetryAt = Date.now() + 30000;
  console.warn('[start] 服务端会话 cookie 握手失败，回退为浏览器补 token 模式');
  return false;
}

/** 拿到（或强制刷新）服务端 cookie。force 用于上游明确说 cookie 失效时。 */
function ensureSessionCookie(force = false) {
  if (sessionCookie) return Promise.resolve(true);
  if (sessionAttempt) return sessionAttempt;
  if (!force && Date.now() < sessionRetryAt) return Promise.resolve(false);
  const attempt = negotiateSessionCookie().catch(() => false);
  attempt.finally(() => { if (sessionAttempt === attempt) sessionAttempt = null; });
  sessionAttempt = attempt;
  return attempt;
}

/** 剥掉浏览器侧所有 dsh-auth-*，换上服务端持有的那一个（其它 cookie 原样保留）。 */
function rewriteCookieHeader(clientCookie) {
  const kept = String(clientCookie ?? '')
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part && !part.startsWith(SESSION_COOKIE_PREFIX));
  if (sessionCookie) kept.push(sessionCookie);
  return kept.join('; ');
}

/** HTTP 转发头：去逐跳头、Host 归一到浏览器侧 authority、替换 cookie。 */
function forwardHeaders(req) {
  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (HOP_BY_HOP.has(name) || name === 'host') continue;
    headers[name] = value;
  }
  headers.host = PROXY_AUTHORITY;
  const cookie = rewriteCookieHeader(req.headers.cookie);
  if (cookie) headers.cookie = cookie;
  // dsh 的「浏览器信任栅栏」会拒绝 Sec-Fetch-Site: cross-site（防 DNS rebinding/CSRF）。
  // 但从别的 App 用 VIEW intent 打开（本 App 的 WebView、Cromite 外部启动）时，顶层文档
  // 导航也会被标成 cross-site，导致 403 forbidden。反代只监听 127.0.0.1 且把 Host 归一成本机
  // authority，rebinding 已不可能；这里只把「无 Origin 的顶层文档导航」还原成 none ——
  // 响应仍不可被跨源页面读取，带 Origin 的跨源 fetch / WebSocket 依旧会被 dsh 拦下。
  if (headers['sec-fetch-site'] === 'cross-site'
    && headers['sec-fetch-mode'] === 'navigate'
    && headers['sec-fetch-dest'] === 'document'
    && headers.origin === undefined) {
    headers['sec-fetch-site'] = 'none';
  }
  return headers;
}

/** WS 升级头：connection/upgrade/sec-websocket-* 必须原样保留，只改 Host 和 cookie。 */
function prepareUpgradeHeaders(req) {
  const headers = { ...req.headers };
  headers.host = PROXY_AUTHORITY;
  const cookie = rewriteCookieHeader(headers.cookie);
  if (cookie) headers.cookie = cookie;
  else delete headers.cookie;
  req.headers = headers;
}

/** 原样回传上游响应：不改写响应体，只重建逐跳头（流式/SSE 直接 pipe）。 */
function relayResponse(res, upstreamRes) {
  const headers = {};
  for (const [name, value] of Object.entries(upstreamRes.headers)) {
    if (HOP_BY_HOP.has(name)) continue;
    headers[name] = value;
  }
  res.writeHead(upstreamRes.statusCode ?? 502, headers);
  res.flushHeaders();
  upstreamRes.pipe(res);
  upstreamRes.on('error', () => { if (!res.destroyed) res.destroy(); });
  res.on('close', () => { if (!upstreamRes.destroyed) upstreamRes.destroy(); });
}

/**
 * 转发一个 HTTP 请求（不改写响应体）。
 * targetUrl 是本次要发往上游的 URL；cleanUrl 是不含 token 的原始 URL（重试用）。
 * attempt=0 时允许内部重试一次：
 *   - 401 且我们发过服务端 cookie → cookie 过期/secret 轮换：重新握手；
 *   - 303 且上游新下发 cookie（回退模式补 token 后）→ 抓新 cookie；
 * 之后用 cleanUrl 重试，浏览器看到的是 200，而不是需要 cookie 才能继续的 303。
 * 带 body 的请求无法重放，因此只在 GET/HEAD 上重试。
 */
function forwardHttp(req, res, targetUrl, attempt, cleanUrl) {
  const headers = forwardHeaders(req);
  const upstreamReq = http.request({
    host: webHost,
    port: DSH_PORT,
    method: req.method,
    path: targetUrl,
    headers,
  }, (upstreamRes) => {
    const minted = extractSessionCookie(upstreamRes.headers['set-cookie']);
    const replayable = (req.method === 'GET' || req.method === 'HEAD') && !res.headersSent;
    const staleCookie = upstreamRes.statusCode === 401 && sessionCookie !== null;
    const mintedRedirect = upstreamRes.statusCode === 303 && minted !== null;
    if (attempt === 0 && replayable && (staleCookie || mintedRedirect)) {
      upstreamRes.resume(); // 吃掉 303/401，绝不透给浏览器
      let refresh;
      if (minted) {
        sessionCookie = minted;
        sessionRetryAt = 0;
        refresh = Promise.resolve(true);
      } else {
        sessionCookie = null; // 强制重新握手
        refresh = ensureSessionCookie(true);
      }
      refresh.then((ready) => {
        if (!ready) {
          if (!res.headersSent) {
            res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
            res.end('Bad Gateway');
          } else if (!res.destroyed) {
            res.destroy();
          }
          return;
        }
        forwardHttp(req, res, cleanUrl, 1, cleanUrl);
      });
      return;
    }
    relayResponse(res, upstreamRes);
  });
  upstreamReq.on('error', (error) => {
    if (res.writableEnded || res.destroyed) return;
    if (CLIENT_ABORT_CODES.has(error.code)) return;
    console.error('反向代理错误：', error.message);
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Gateway');
    } else {
      res.destroy();
    }
  });
  req.on('aborted', () => { if (!upstreamReq.destroyed) upstreamReq.destroy(); });
  req.on('error', () => { if (!upstreamReq.destroyed) upstreamReq.destroy(); });
  res.on('close', () => { if (!res.writableEnded && !upstreamReq.destroyed) upstreamReq.destroy(); });
  if (attempt === 0) req.pipe(upstreamReq);
  else upstreamReq.end(); // 重试只发生在 GET/HEAD：原请求的 body 已消费完，直接空 body 重发
}

// WebSocket 升级仍交给 http-proxy（只需在调用前改好 Host / cookie 头）。
proxy = httpProxy.createProxyServer({
  target: `http://${webHost}:${DSH_PORT}`,
  ws: true
});
proxy.on('error', (error, req, res) => {
  if (!CLIENT_ABORT_CODES.has(error.code)) console.error('反向代理错误：', error.message);
  if (res && res.writeHead && !res.headersSent) {
    res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Gateway');
  } else if (res && typeof res.destroy === 'function') {
    res.destroy();
  }
});

// ------------------------------------------------- App 更新控制服务 bridge（只读）
// App 进程内另有一个「更新控制服务」（127.0.0.1 + token 鉴权，见 UpdateControlServer.kt），
// 它把 {port, token} 写到 ${DSH_STATE:-/data/local/tmp/dsh-ago}/dshago-bridge.json。
// 设置页插件需要它才能调 App 内的检查/更新接口，但页面只能访问本反代的 8080，
// 所以这里加一个只读反代路由：文件存在且合法 → 200 原样返回；否则 503（页面显示「未就绪」）。
// 注意：token 只在响应体里给页面，绝不打印到日志。
const BRIDGE_FILE_NAME = 'dshago-bridge.json';
const BRIDGE_ROUTE = '/__dshago/bridge.json';

/** 读 App 写的 bridge 文件并校验；合法返回 {port, token}，否则 null。 */
function readBridgeFile() {
  const stateDir = process.env.DSH_STATE || DSH_ROOT;
  let doc = null;
  try {
    doc = JSON.parse(fs.readFileSync(path.join(stateDir, BRIDGE_FILE_NAME), 'utf8'));
  } catch (error) {
    return null;
  }
  if (!doc || typeof doc !== 'object') return null;
  const port = doc.port;
  const token = doc.token;
  const portOk = Number.isInteger(port) && port > 0 && port < 65536;
  const tokenOk = typeof token === 'string' && /^[0-9a-f]{16,128}$/i.test(token);
  if (!portOk || !tokenOk) return null;
  return { port, token };
}

/** GET /__dshago/bridge.json：200 {port,token} / 503 {ok:false,error}；都带 no-store。 */
function serveBridgeJson(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      Allow: 'GET, HEAD',
    });
    res.end(JSON.stringify({ ok: false, error: 'method not allowed' }));
    return;
  }
  const bridge = readBridgeFile();
  if (!bridge) {
    const body = JSON.stringify({ ok: false, error: 'control server not ready' });
    res.writeHead(503, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
    });
    res.end(body);
    return;
  }
  const body = JSON.stringify(bridge);
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

// ------------------------------------------------- 推理模型档位（官方设置页选择器）
// 官方设置页「推理模型」行由 plugin/dshago-reasoning-modes 的 client 模块渲染（官方
// SegmentedControl 原语），它用**同源**请求读写这里，不依赖 dsh 的 typert remote 协议
// （Host 侧要暴露 Remote 命名空间需要 remote-client 类型生成，代价远超一个选择器）：
//   GET  /__dshago/mode                      → { ok, tier, recommendedEffort, updatedAt, exists }
//   POST /__dshago/mode  {"tier":"thinking"} → 原子写 control/profile.json 后返回同一形状
// 落盘位置默认 <DSH_ROOT>/control/profile.json（DSHAGO_PROFILE_FILE 可覆盖）；DSH_ROOT 指向
// 部署 runtime 时，这就是 control/hook.mjs 与深控启动器读的那份文件。
// 档位表必须与 plugin/dshago-reasoning-modes/client.js 的 TIERS 保持一致（Host 为权威）。
const MODE_ROUTE = '/__dshago/mode';
const MODE_TIERS = [
  { id: 'instant', recommendedEffort: 'low' },
  { id: 'thinking', recommendedEffort: 'high' },
  { id: 'pro', recommendedEffort: 'max' },
  { id: 'deep-research', recommendedEffort: 'max' },
];
const MODE_DEFAULT_TIER = 'thinking';
const MODE_BODY_LIMIT = 4096;

/** 档位档案文件：显式覆盖优先，否则落在部署目录的 control/ 下。 */
function modeProfileFile() {
  return process.env.DSHAGO_PROFILE_FILE
    ? path.resolve(process.env.DSHAGO_PROFILE_FILE)
    : path.join(DSH_ROOT, 'control', 'profile.json');
}

/** 档位 → 推荐推理等级；未知档位返回 null（调用方据此判非法）。 */
function modeRecommendedEffort(tier) {
  const entry = MODE_TIERS.find((candidate) => candidate.id === tier);
  return entry === undefined ? null : entry.recommendedEffort;
}

/**
 * 读已存档位。文件缺失/坏 JSON/档位非法都落回默认档并报 exists:false ——
 * 页面首次打开时仍能拿到一个可用档位，不需要区分「没写过」和「写坏了」。
 */
function readModeProfile() {
  const doc = readJsonQuiet(modeProfileFile());
  const storedTier = doc && typeof doc.tier === 'string' && modeRecommendedEffort(doc.tier) !== null
    ? doc.tier
    : null;
  const tier = storedTier ?? MODE_DEFAULT_TIER;
  return {
    schema: 1,
    tier,
    recommendedEffort: modeRecommendedEffort(tier),
    updatedAt: storedTier !== null && typeof doc.updatedAt === 'string' ? doc.updatedAt : null,
    exists: storedTier !== null,
  };
}

/** 原子落盘（临时文件 + rename）：读到的永远是完整 JSON。 */
function writeModeProfile(tier) {
  const file = modeProfileFile();
  const payload = {
    schema: 1,
    tier,
    recommendedEffort: modeRecommendedEffort(tier),
    updatedAt: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
  return { ...payload, exists: true };
}

/** 统一 JSON 响应（一律 no-store：档位是可写状态）。 */
function sendModeJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/** 收请求体（带上限；超限直接 reject，不让异常穿到代理逻辑）。 */
function readRequestBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** GET/HEAD 读档位，POST 存档位；其它方法 405。 */
function serveMode(req, res) {
  if (req.method === 'GET' || req.method === 'HEAD') {
    sendModeJson(res, 200, { ok: true, ...readModeProfile() });
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(405, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      Allow: 'GET, HEAD, POST',
    });
    res.end(JSON.stringify({ ok: false, error: 'method not allowed' }));
    return;
  }
  readRequestBody(req, MODE_BODY_LIMIT).then((text) => {
    let doc = null;
    try { doc = JSON.parse(text); } catch { doc = null; }
    const tier = doc !== null && typeof doc.tier === 'string' ? doc.tier : '';
    if (modeRecommendedEffort(tier) === null) {
      sendModeJson(res, 400, {
        ok: false,
        error: `tier 必须是 ${MODE_TIERS.map((entry) => entry.id).join(' / ')}`,
      });
      return;
    }
    let saved;
    try {
      saved = writeModeProfile(tier);
    } catch (error) {
      console.error('推理模型档位写入失败：', error.message);
      sendModeJson(res, 500, { ok: false, error: 'write failed' });
      return;
    }
    console.log(`[mode] 推理模型档位 → ${saved.tier}（推荐 ${saved.recommendedEffort}，${modeProfileFile()}）`);
    sendModeJson(res, 200, { ok: true, ...saved });
  }).catch(() => {
    if (!res.headersSent) sendModeJson(res, 400, { ok: false, error: 'invalid body' });
    else if (!res.destroyed) res.destroy();
  });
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
  // 推理模型档位：官方设置页选择器用同源请求读写，不依赖上游 dsh，也不碰 cookie 逻辑。
  if (url.pathname === MODE_ROUTE) {
    serveMode(req, res);
    return;
  }
  // App 更新控制服务的 bridge 信息：必须在等待 dsh token 之前返回 —— 页面可能在 dsh 子进程
  // 还没起来时就要展示更新入口，这条路由不依赖上游、也不碰 cookie 逻辑。
  if (url.pathname === BRIDGE_ROUTE) {
    serveBridgeJson(req, res);
    return;
  }
  // cleanUrl：不含 token 的原始路径，供内部重试使用。
  const cleanParams = new URLSearchParams(url.search);
  cleanParams.delete('token');
  const cleanSearch = cleanParams.toString();
  const cleanUrl = `${url.pathname}${cleanSearch ? `?${cleanSearch}` : ''}`;
  // dsh web 需要 token 才能访问：启动早期先等它打印出 token，再放行。
  whenTokenReady()
    .then(async () => {
      const hasSession = await ensureSessionCookie();
      if (hasSession) {
        // 会话模式：浏览器不需要也不该看到 token；带来的旧 dsh-auth-* 由 forwardHeaders 剥掉。
        if (url.searchParams.has('token')) {
          url.searchParams.delete('token');
          req.url = `${url.pathname}${url.search}`;
        }
      } else {
        // 回退模式（握手失败）：保持旧的「浏览器没有 dsh-auth cookie 时补 token」行为。
        const hasAuthCookie = String(req.headers.cookie ?? '').includes(SESSION_COOKIE_PREFIX);
        if (upstreamToken && !hasAuthCookie && !url.searchParams.has('token')) {
          url.searchParams.set('token', upstreamToken);
          req.url = `${url.pathname}${url.search}`;
        }
      }
      forwardHttp(req, res, req.url, 0, cleanUrl);
    })
    .catch((error) => {
      if (res.headersSent) { res.destroy(); return; }
      res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`dsh 尚未就绪：${error instanceof Error ? error.message : String(error)}`);
    });
});

// 转发 DSH 自身的 WebSocket 升级请求（同样换成服务端 cookie，浏览器无需 cookie）。
proxyServer.on('upgrade', (req, socket, head) => {
  socket.on('error', () => { if (!socket.destroyed) socket.destroy(); });
  whenTokenReady()
    .then(async () => {
      await ensureSessionCookie();
      prepareUpgradeHeaders(req);
      proxy.ws(req, socket, head);
    })
    .catch(() => { if (!socket.destroyed) socket.destroy(); });
});
proxyServer.listen(PROXY_PORT, HOST, () => {
  console.log(`反向代理已监听 http://${HOST}:${PROXY_PORT}`);
});

function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (proxyServer) proxyServer.close();
  if (proxy) proxy.close();
  if (dshChild && !dshChild.killed) dshChild.kill('SIGTERM');
  setTimeout(() => process.exit(exitCode), 500).unref();
}
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
