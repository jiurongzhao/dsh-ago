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

// 启动阶段打点（/__dshago/metrics，借鉴 #71 可观测性）
const BOOT_MARKS = { startAt: Date.now() };

const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { spawn, spawnSync } = require('child_process');
const httpProxy = require('http-proxy');
const { makeCtrlGate } = require('./control-auth.js');
const rateLimit = require('./rate-limit.js');
const circuitBreaker = require('./circuit-breaker.js');
const featureFlags = require('./flags.js');
const { createSingleFlight } = require('./single-flight.js');
const controlSingleFlight = createSingleFlight();
const structuredLog = require('./structured-log.js');
const { provisionConnectors } = require('./connectors-provision.js');

// 统一开关（#79）：先解析，再按开关启用结构化日志（#72）与其它特性。
const FLAGS = featureFlags.resolve();
if (FLAGS['log-json']) structuredLog.install();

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
/** 从 argv 读字符串值 `--name value`，缺省读环境变量（不把秘密写进命令行时用后者）。 */
function argString(name, envName) {
  const index = process.argv.indexOf(name);
  if (index >= 0) {
    const raw = process.argv[index + 1];
    if (typeof raw === 'string' && raw && !raw.startsWith('--')) return raw;
  }
  return envName ? process.env[envName] : undefined;
}
/** 同 argValue，但允许 0（0 = 让系统分配，避免和别的 App 抢固定端口）。 */
function argValueOrZero(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index < 0) return fallback;
  const raw = process.argv[index + 1];
  const value = Number.parseInt(raw ?? '', 10);
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}
// DSHAGO_PORT_AUTO=1（App 默认设置）时，上游 dsh 也用系统分配端口，避免和主实例抢 7070。
const DSH_PORT = argValueOrZero('--port', String(process.env.DSHAGO_PORT_AUTO ?? '') === '1' ? 0 : 7070);
// 上游 dsh 的实际端口：--port 0 时由 dsh 自己分配并打印，解析后回填。
let ACTUAL_DSH_PORT = DSH_PORT;
const PROXY_PORT = argValueOrZero('--proxy-port', 8080);
// 实际监听端口：--proxy-port 0 时由内核分配，listen 后才知道；所有 authority/URL 都跟随它。
let ACTUAL_PROXY_PORT = PROXY_PORT;
// 控制面票据（P0-1）：App 每次启动生成、注入 WebView；未传时门禁关闭以保持兼容。
const CONTROL_TICKET = argString('--control-ticket', 'DSHAGO_CONTROL_TICKET');
// 应急回退开关：线上发现更新入口被 401 打挂时，DSHAGO_CONTROL_TICKET_OFF=1 立刻恢复旧行为，
// 不需要回滚 APK（App 默认会传 --control-ticket，代码里没法"不传"）。
const CONTROL_TICKET_OFF = String(process.env.DSHAGO_CONTROL_TICKET_OFF ?? '') === '1';
const ctrlGate = makeCtrlGate(CONTROL_TICKET_OFF ? undefined : CONTROL_TICKET);
// 控制面限流（#81）：默认 120 次/分钟、突发 40；DSHAGO_RATE_LIMIT=0 关闭。
const controlLimiter = rateLimit.fromEnv({ DSHAGO_RATE_LIMIT: String(FLAGS['rate-limit']) });
// 上游熔断（#74）：连续失败后快速失败，避免每个请求都等握手超时。
// 上游连接复用（#38）：显式 keep-alive agent，替代 Node 默认的 no-keepAlive。
const upstreamAgent = new http.Agent({
  keepAlive: true,
  maxSockets: Math.max(1, FLAGS['keepalive']),
  maxFreeSockets: Math.max(1, Math.min(8, FLAGS['keepalive'])),
  timeout: 30_000,
});
const upstreamBreaker = FLAGS['breaker']
  ? circuitBreaker.createBreaker({ failuresToOpen: FLAGS['breaker-threshold'], openMs: FLAGS['breaker-open-ms'] })
  : null;
// 注意：旧的 --term-port（自研 PTY 的 8081）已随注入式终端一起删除。
// 老脚本仍会传这个参数，argValue 只认已知参数名，未知参数被静默忽略。
const HOST = '127.0.0.1';

let dshChild;
let fuseChild;
let proxyServer;
let proxy;
let shuttingDown = false;

// ---------------------------------------------------------------- 启动时更新检查
// 异步查一次 npm registry 是否有新版本；不阻塞启动、不自动安装，失败静默。
// 结果写 ${DSH_STATE:-/data/local/tmp/dsh-ago}/update-check.json。
// 三个更新组件的状态统一从这个文件出口（缺一不可）：
//   dsh    —— current=<vendor>/package.json.version，latest=registry dist-tags.latest
//   node   —— current=process.version，required=<vendor>/package.json.engines.node
//   kernel —— installed=`su -c "dumpsys webviewupdate"`，latest=kernel/manifest.json.version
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
  const dump = await execCapture('su', ['-c', 'dumpsys webviewupdate'], 5000);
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

// ------------------------------------------------- 推理模型档位（官方设置页选择器）
// 官方设置页「推理模型」行由 plugin/dshago-reasoning-modes 的 client 模块渲染（官方
// SegmentedControl 原语），它用**同源**请求读写这里，不依赖 dsh 的 typert remote 协议
// （Host 侧要暴露 Remote 命名空间需要 remote-client 类型生成，代价远超一个选择器）：
//   GET  /__dshago/mode                      → { ok, tier, recommendedEffort, updatedAt, exists }
//   POST /__dshago/mode  {"tier":"thinking"} → 原子写 control/profile.json 后返回同一形状
// 落盘位置默认 <DSH_ROOT>/control/profile.json（DSHAGO_PROFILE_FILE 可覆盖）；DSH_ROOT 指向
// 部署 runtime 时，这就是 control/hook.mjs 与深控启动器读的那份文件。
// 档位表必须与 plugin/dshago-reasoning-modes/client.js 的 TIERS 保持一致（Host 为权威）。
// 档位在 dsh 子进程 **spawn 时**读取一次：改档位对下次启动生效（进程级收紧无法热改）。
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
  const docObject = doc !== null && typeof doc === 'object' && !Array.isArray(doc) ? doc : null;
  // 自动开关是本文件新增的可选字段：旧 profile（只有 tier）读出来 autoEnabled=false，
  // 写回时再补字段；同时容忍嵌套写法 {"auto":{"enabled":true}}。
  const autoEnabled = docObject !== null
    && (typeof docObject.autoEnabled === 'boolean'
      ? docObject.autoEnabled
      : Boolean(docObject.auto && typeof docObject.auto === 'object' && docObject.auto.enabled === true));
  const autoUpdatedAt = docObject !== null && typeof docObject.autoUpdatedAt === 'string'
    ? docObject.autoUpdatedAt
    : (docObject !== null && docObject.auto && typeof docObject.auto.updatedAt === 'string'
      ? docObject.auto.updatedAt
      : null);
  return {
    schema: 1,
    tier,
    recommendedEffort: modeRecommendedEffort(tier),
    updatedAt: storedTier !== null && typeof doc.updatedAt === 'string' ? doc.updatedAt : null,
    exists: storedTier !== null,
    autoEnabled,
    autoUpdatedAt,
  };
}

// ------------------------------------------------- 推理档位自动切换（预览 / 观测）
// 自动判定只用 4 个便宜信号，不额外调模型：消息长度、是否含代码块、工具步数、连续失败次数。
// 规则是纯函数 decideAutoTier(input) → { tier, reason, signals }，阈值集中在 AUTO_THRESHOLDS，
// 便于用 curl /__dshago/mode/auto?messageLength=… 直接演示四档。自动开关与手动档位相互独立：
// 手动 POST /mode 只写 tier（保留自动开关），自动开关只由 POST /mode/auto 改。
const MODE_AUTO_ROUTE = '/__dshago/mode/auto';
const HEALTH_ROUTE = '/__dshago/health';
const AUTO_TIER_ORDER = ['instant', 'thinking', 'pro', 'deep-research'];
const AUTO_TIER_RANK = { instant: 0, thinking: 1, pro: 2, 'deep-research': 3 };
const AUTO_THRESHOLDS = {
  message: { thinking: 600, pro: 4000, deepResearch: 12000 },
  code: { proLength: 2000, proTools: 4 },
  tools: { thinking: 2, pro: 6, deepResearch: 12 },
  failures: { thinking: 1, pro: 2, deepResearch: 3 },
};
// 查询参数别名：短名方便 curl，长名与文档/JSON 字段一致。
const AUTO_SIGNAL_QUERY_KEYS = {
  messageLength: ['messageLength', 'chars', 'length'],
  hasCodeBlock: ['hasCodeBlock', 'code'],
  toolSteps: ['toolSteps', 'steps'],
  consecutiveFailures: ['consecutiveFailures', 'failures'],
};
/** 最近一次自动判定（进程内观测；不落 profile，避免每次预览都写盘）。 */
const AUTO_STATE = { lastDecision: null, reason: null, signals: null, at: null };

/** 非负整数归一：坏值/负数按 0，上限 1e9（纯函数不抛错）。 */
function autoSignalCount(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 0;
  return Math.min(Math.floor(number), 1e9);
}

/**
 * 纯函数：4 个信号 → instant / thinking / pro / deep-research。
 * 每个命中项给出一个 rank，最终取最高 rank；reason 只解释最高 rank 的命中项，
 * 这样返回的「为什么选这一档」不会被低档命中项淹没。零命中 → instant。
 */
function decideAutoTier(input) {
  const source = input !== null && typeof input === 'object' ? input : {};
  const signals = {
    messageLength: autoSignalCount(source.messageLength),
    hasCodeBlock: source.hasCodeBlock === true,
    toolSteps: autoSignalCount(source.toolSteps),
    consecutiveFailures: autoSignalCount(source.consecutiveFailures),
  };
  const triggers = [];
  const trigger = (tier, reason) => triggers.push({ tier, reason });
  const { messageLength, hasCodeBlock, toolSteps, consecutiveFailures } = signals;
  const T = AUTO_THRESHOLDS;

  if (messageLength >= T.message.deepResearch) {
    trigger('deep-research', `消息 ${messageLength} 字符 ≥ ${T.message.deepResearch}`);
  } else if (messageLength >= T.message.pro) {
    trigger('pro', `消息 ${messageLength} 字符 ≥ ${T.message.pro}`);
  } else if (messageLength >= T.message.thinking) {
    trigger('thinking', `消息 ${messageLength} 字符 ≥ ${T.message.thinking}`);
  }

  if (hasCodeBlock) {
    trigger('thinking', '含代码块');
    if (messageLength >= T.code.proLength) {
      trigger('pro', `含代码块且消息 ${messageLength} 字符 ≥ ${T.code.proLength}`);
    } else if (toolSteps >= T.code.proTools) {
      trigger('pro', `含代码块且工具 ${toolSteps} 步 ≥ ${T.code.proTools}`);
    }
  }

  if (toolSteps >= T.tools.deepResearch) {
    trigger('deep-research', `工具 ${toolSteps} 步 ≥ ${T.tools.deepResearch}`);
  } else if (toolSteps >= T.tools.pro) {
    trigger('pro', `工具 ${toolSteps} 步 ≥ ${T.tools.pro}`);
  } else if (toolSteps >= T.tools.thinking) {
    trigger('thinking', `工具 ${toolSteps} 步 ≥ ${T.tools.thinking}`);
  }

  if (consecutiveFailures >= T.failures.deepResearch) {
    trigger('deep-research', `连续失败 ${consecutiveFailures} 次 ≥ ${T.failures.deepResearch}`);
  } else if (consecutiveFailures >= T.failures.pro) {
    trigger('pro', `连续失败 ${consecutiveFailures} 次 ≥ ${T.failures.pro}`);
  } else if (consecutiveFailures >= T.failures.thinking) {
    trigger('thinking', `连续失败 ${consecutiveFailures} 次 ≥ ${T.failures.thinking}`);
  }

  if (triggers.length === 0) {
    return {
      tier: 'instant',
      reason: `短问答：消息 ${messageLength} 字符 < ${T.message.thinking}，`
        + `无代码块、工具 ${toolSteps} 步、无连续失败`,
      signals,
    };
  }
  const rank = Math.max(...triggers.map((entry) => AUTO_TIER_RANK[entry.tier]));
  const tier = AUTO_TIER_ORDER[rank];
  const reason = triggers
    .filter((entry) => AUTO_TIER_RANK[entry.tier] === rank)
    .map((entry) => entry.reason)
    .join('；');
  return { tier, reason: `${reason} → ${tier}`, signals };
}

/** 记录并打印一次自动判定（供 /__dshago/health 观测）。 */
function recordAutoDecision(decision, source) {
  AUTO_STATE.lastDecision = decision.tier;
  AUTO_STATE.reason = decision.reason;
  AUTO_STATE.signals = decision.signals;
  AUTO_STATE.at = new Date().toISOString();
  console.log(`[mode-auto] ${source} → ${decision.tier}（${decision.reason}）；`
    + `信号 ${JSON.stringify(decision.signals)}`);
}

/** 解析 GET /mode/auto 的查询信号；返回 {signals, present}，非法值抛错（由路由转 400）。 */
function parseAutoQuerySignals(url) {
  let present = false;
  const firstKey = (names) => names.find((name) => url.searchParams.has(name)) ?? null;
  const count = (names, label) => {
    const key = firstKey(names);
    if (key === null) return 0;
    present = true;
    const raw = String(url.searchParams.get(key) ?? '').trim();
    if (!/^\d+$/.test(raw)) throw new Error(`${label} 必须是非负整数`);
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value > 1e9) throw new Error(`${label} 超出范围（0..1000000000）`);
    return value;
  };
  const flag = (names, label) => {
    const key = firstKey(names);
    if (key === null) return false;
    present = true;
    const raw = String(url.searchParams.get(key) ?? '').trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(raw)) return true;
    if (['0', 'false', 'no', 'off', ''].includes(raw)) return false;
    throw new Error(`${label} 必须是 true/false 或 1/0`);
  };
  return {
    signals: {
      messageLength: count(AUTO_SIGNAL_QUERY_KEYS.messageLength, 'messageLength'),
      hasCodeBlock: flag(AUTO_SIGNAL_QUERY_KEYS.hasCodeBlock, 'hasCodeBlock'),
      toolSteps: count(AUTO_SIGNAL_QUERY_KEYS.toolSteps, 'toolSteps'),
      consecutiveFailures: count(AUTO_SIGNAL_QUERY_KEYS.consecutiveFailures, 'consecutiveFailures'),
    },
    present,
  };
}

// ------------------------------------------------- 控制膜（control/）与档位驱动
// 零改 vendor/app：控制膜 = runtime 根 control/ 下三个文件的组合
//   control/hook.mjs      唯一代码（L2 ESM 膜，NODE_OPTIONS=--import 加载进 dsh 子进程）
//   control/policy.json   唯一配置（profiles: instant/thinking/pro/deep-research → rules）
//   control/pm-shim.mjs   PM 垫片（fsync + 越界探测降级），只被 pro/deep 档预加载
// 档位规划（内存里一张表，不新增配置文件）：
//   instant        只固定 audit：膜加载但 MEMBRANE_GENERIC 不开（零注册表包装开销）
//   thinking       膜 audit + 参数/路径 deny + 密钥 redact；generic 包装 1/200
//   pro            thinking 的更严规则集；generic 1/200；给**子进程**追加 Node PM allowlist
//   deep-research  pro + rlimit-only（无 root 也生效）+ seccomp denylist（第二个 --import，产物存在即注入，
//                  不依赖 root）+ root 授予时的 cgroup v1 attach + LD_PRELOAD（native 产物存在时）；generic 1/200
// 只有 dsh 子进程被收紧；start.js 自己（反代/档位路由）保持不设限，否则连 spawn 都做不到。
const TIER_PLANS = {
  instant: { profile: 'instant', generic: false, pm: false, cgroup: false, preload: false },
  thinking: { profile: 'thinking', generic: true, sample: 200, pm: false, cgroup: false, preload: false },
  // 采样密度产品默认 1/200（lead 2026-12-10 定）：1/50 会把启动 +9.5s，1/25 与 1/10 更实测
  // 到 >110s 都起不来（每次采样一条 appendFileSync，dsh 启动期有百万级包装调用）。
  // 更密只适合短时取证：MEMBRANE_SAMPLE=<n> 覆盖。档位差异体现在**规则集**与进程级收紧，不在采样密度。
  pro: { profile: 'pro', generic: true, sample: 200, pm: true, cgroup: false, preload: false },
  'deep-research': { profile: 'deep-research', generic: true, sample: 200, pm: true, cgroup: true, preload: true, rlimit: true, seccomp: true, ptrace: true, fuse: true },
};
const CGROUP_NAME = process.env.DSH_CGROUP_NAME || 'dsh-cgroup';
/**
 * 深控开关（由 root-perm 负责传进 node env，start.js 只读）：
 *   DSHAGO_ROOT_STATE=GRANTED        → 允许做「必须有 root 才能做」的深控（cgroup attach 等）
 *   UNKNOWN / DENIED / 未设置        → **安静降级**：不调 scripts/deep-cgroup.sh、不触发 su、
 *                                      更不向用户弹任何权限请求（用户视角就是"这一档少了一层收紧"）
 * deep 档里**与 root 无关**的几项另算，都要照常做（这正是「无 root 也能深控」的部分）：
 *   rlimit-only（scripts/deep-cgroup.sh --rlimit-only）——只 prlimit 目标树，降限对同 uid 子进程无需特权；
 *   seccomp denylist（control/seccomp-shim.mjs 走第二个 --import）——有产物就注入，装失败 fail-open；
 *   LD_PRELOAD 只要有产物就注入（ld.so 不需要 root）。
 * ptrace 已由 seccomp denylist 覆盖（mount/ptrace/kexec 等）；FUSE 尚未集成 → 直接跳过，同样静默。
 */
const ROOT_STATE = String(process.env.DSHAGO_ROOT_STATE ?? '').trim().toUpperCase();
const ROOT_GRANTED = ROOT_STATE === 'GRANTED';

/** runtime 根的 control/（含 hook.mjs）所在目录；DSHAGO_CONTROL_DIR 可显式指定。 */
function resolveControlDir() {
  const candidates = [];
  if (process.env.DSHAGO_CONTROL_DIR) candidates.push(path.resolve(process.env.DSHAGO_CONTROL_DIR));
  candidates.push(path.join(DSH_ROOT, 'control'));
  candidates.push(path.join(path.resolve(__dirname, '..'), 'control'));
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'hook.mjs'))) return dir;
  }
  return null;
}

/** runtime 根：优先 control/ 的父目录（部署目录），再退回 DSH_ROOT / 仓库根。 */
function resolveRuntimeRoot(controlDir) {
  const candidates = [];
  if (controlDir !== null) candidates.push(path.dirname(controlDir));
  candidates.push(DSH_ROOT, path.resolve(__dirname, '..'));
  for (const root of candidates) {
    if (fs.existsSync(path.join(root, 'server', 'start.js')) || fs.existsSync(path.join(root, 'vendor-current'))) {
      return root;
    }
  }
  return DSH_ROOT;
}

const CONTROL_DIR = resolveControlDir();
const CONTROL_HOOK = CONTROL_DIR === null ? null : path.join(CONTROL_DIR, 'hook.mjs');
const CONTROL_PM_SHIM = CONTROL_DIR === null ? null : path.join(CONTROL_DIR, 'pm-shim.mjs');
// flock 重定向入口：Android 上把 @deepseek-ai/node-addon-system/flock 短接到
// control/flock-shim.mjs（见 flock-loader.mjs / flock-hooks.mjs），解除 Android 会话写租约阻断。
const CONTROL_FLOCK_LOADER = CONTROL_DIR === null ? null : path.join(CONTROL_DIR, 'flock-loader.mjs');
const RUNTIME_ROOT = resolveRuntimeRoot(CONTROL_DIR);
const DSH_HOME_DIR = process.env.DSH_HOME || path.join(RUNTIME_ROOT, '.dsh');
const MEMBRANE_TIER = readModeProfile().tier;
const TIER_PLAN = TIER_PLANS[MEMBRANE_TIER] ?? TIER_PLANS[MODE_DEFAULT_TIER];

/** NODE_OPTIONS 里带空格的路径要加引号（Node 自己的 NODE_OPTIONS 解析支持双引号）。 */
function optionToken(flag, value) {
  return /\s/.test(value) ? `${flag} "${value.replace(/(["\\])/g, '\\$1')}"` : `${flag} ${value}`;
}

/** 去重保序的路径拼装（PM 白名单必须无重复，顺序按长度升序，短路径在前）。 */
function dedupePaths(paths) {
  const seen = new Set();
  const out = [];
  for (const raw of paths) {
    if (typeof raw !== 'string' || raw === '') continue;
    const value = path.resolve(raw);
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out.sort((a, b) => a.length - b.length || a.localeCompare(b));
}

/** 路径链上的每一段符号链接本身也要读权限（/data/user/0 → /data/data 这种）。 */
function symlinkComponents(target) {
  const parts = path.resolve(target).split(path.sep).filter(Boolean);
  const out = [];
  let acc = path.sep;
  for (const part of parts) {
    acc = path.join(acc, part);
    try {
      if (fs.lstatSync(acc, { throwIfNoEntry: false })?.isSymbolicLink()) out.push(acc);
    } catch { /* 无权限探测：跳过 */ }
  }
  return out;
}

/**
 * Node 模块解析会逐级向上探测 <dir>/node_modules；PM 只认**已存在**的 allowlist 路径，
 * 缺失路径被静默丢弃。默认把这条链上缺的空目录补出来（DSHAGO_PM_SEED=0 可关）。
 */
function probeDirChain(base) {
  const out = [];
  const seed = process.env.DSHAGO_PM_SEED !== '0';
  let cur = path.resolve(base);
  for (;;) {
    const dir = cur === path.sep ? path.join(path.sep, 'node_modules') : path.join(cur, 'node_modules');
    if (fs.existsSync(dir)) out.push(dir);
    else if (seed) {
      try { fs.mkdirSync(dir, { recursive: true }); out.push(dir); } catch { /* 只读处：放弃 */ }
    }
    if (cur === path.sep) break;
    cur = path.dirname(cur);
  }
  return out;
}

/**
 * 从 base 一路向上到根的祖先链。realpath / git 探测（dsh-workspace-changes、dsh-skill-filesystem
 * 的 findProjectRoot 会逐级向上 `access(.git)`/`realpath`）在 PM 下需要每一级目录都可读，否则
 * 建会话报 `cannot resolve ".../files/.git": --allow-fs-read`。读白名单把工作区祖先链补全。
 */
function ancestorChain(base) {
  const out = [];
  let cur = path.resolve(base);
  for (;;) {
    out.push(cur);
    if (cur === path.sep) break;
    cur = path.dirname(cur);
  }
  return out;
}

/** pro/deep 档的子进程 PM 白名单：读覆盖 runtime/DSH_HOME/workspace/node，写只给状态与临时。 */
function buildPmAllowlist() {
  const tmp = process.env.TMPDIR && process.env.TMPDIR !== '' ? process.env.TMPDIR : '/tmp';
  const home = process.env.HOME && process.env.HOME !== '' ? process.env.HOME : null;
  const nodeDir = path.dirname(process.execPath);
  const nodePrefix = path.basename(nodeDir) === 'bin' ? path.dirname(nodeDir) : nodeDir;

  const readSeed = [
    RUNTIME_ROOT, CONTROL_DIR, DSH_HOME_DIR, path.join(DSH_HOME_DIR, 'workspace'),
    nodePrefix, nodeDir, tmp, '/tmp', '/data/local/tmp', '/proc',
  ];
  // per-session 档位表由 hook 读取；DSHAGO_SESSION_TIERS_FILE 指到 control/ 之外时也要放行读。
  readSeed.push(path.dirname(sessionTiersFile()));
  if (home !== null) readSeed.push(home, path.join(home, '.cache'), path.join(home, '.npm'));
  if (process.env.NODE_EXTRA_CA_CERTS) readSeed.push(path.dirname(process.env.NODE_EXTRA_CA_CERTS));
  readSeed.push('/etc/ssl/certs', '/system/etc/security/cacerts', '/etc/hosts', '/etc/resolv.conf');
  if (process.env.DSH_STATE) readSeed.push(process.env.DSH_STATE);
  // 工作区祖先链（realpath / git 探测逐级向上读）：RUNTIME_ROOT 与 nodePrefix 各自的
  // 拼写（/data/user/0/… 与 /data/data/…）都要覆盖到根，否则 .git 探测被 PM 拒。
  readSeed.push(...ancestorChain(RUNTIME_ROOT), ...ancestorChain(nodePrefix));
  // 逃生舱：PM 按 realpath 判定，runtime 根里的符号链接（vendor-current → 别的目录、
  // 外挂 plugin 目录）指向根外时会被拒。DSHAGO_PM_ALLOW_READ/_WRITE 用逗号或冒号
  // 分隔补充白名单条目，供这类部署显式放行（默认空 = 行为不变）。
  const extra = (value) => String(value ?? '').split(/[,:]/).map((piece) => piece.trim()).filter(Boolean);
  readSeed.push(...extra(process.env.DSHAGO_PM_ALLOW_READ));

  // 写白名单：DSH_HOME/workspace + 运行时根与 node bin（Node PM 的「project directory」就落在
  // <runtime>/bin，缺它建会话报 `failed to ensure project directory ".../runtime/bin"`）+
  // 临时目录（TMPDIR、/tmp、真机 /data/local/tmp、runtime/tmp）。
  const writeSeed = [
    DSH_HOME_DIR, path.join(DSH_HOME_DIR, 'workspace'),
    RUNTIME_ROOT, path.join(RUNTIME_ROOT, 'tmp'),
    nodeDir, nodePrefix,
    tmp, '/tmp', '/data/local/tmp',
  ];
  if (home !== null) writeSeed.push(path.join(home, '.cache'), path.join(home, '.npm'));
  if (process.env.DSH_STATE) writeSeed.push(process.env.DSH_STATE);
  writeSeed.push(...extra(process.env.DSHAGO_PM_ALLOW_WRITE));

  // 祖先探测链（Node 的 packageDirFromAnchor / resolve.paths 会走到这些位置）
  const probeCandidates = [RUNTIME_ROOT, DSH_HOME_DIR];
  try {
    for (const name of fs.readdirSync(path.join(DSH_HOME_DIR, 'profiles'))) {
      probeCandidates.push(path.join(DSH_HOME_DIR, 'profiles', name));
    }
  } catch { /* 还没有 profiles 目录 */ }
  probeCandidates.push(nodePrefix);
  const probes = [];
  for (const base of probeCandidates) probes.push(...probeDirChain(base));
  const prefixProbes = [
    path.join(nodeDir, 'node_modules'),
    path.join(nodePrefix, 'lib', 'node'),
  ];
  if (home !== null) prefixProbes.push(path.join(home, '.node_modules'), path.join(home, '.node_libraries'));
  for (const dir of prefixProbes) {
    if (fs.existsSync(dir)) probes.push(dir);
    else if (process.env.DSHAGO_PM_SEED !== '0') {
      try { fs.mkdirSync(dir, { recursive: true }); probes.push(dir); } catch { /* 放弃 */ }
    }
  }

  // 审计日志（膜写的那份）必须可写：PM 档默认落在 DSH_HOME，而不是只读的 runtime/control。
  const auditTarget = process.env.MEMBRANE_LOG
    ? path.resolve(process.env.MEMBRANE_LOG)
    : path.join(DSH_HOME_DIR, 'membrane-audit.jsonl');
  writeSeed.push(path.dirname(auditTarget));

  const read = dedupePaths([...readSeed, ...probes, ...readSeed.flatMap(symlinkComponents)]);
  const write = dedupePaths([...writeSeed, ...writeSeed.flatMap(symlinkComponents)]);
  return { read, write, auditTarget };
}

/** deep-research 的 LD_PRELOAD 产物：显式指定 > <runtime>/native/preload/*.so（C3 产物）。 */
function resolvePreloadSo() {
  const explicit = process.env.DSHAGO_PRELOAD_SO;
  if (explicit && fs.existsSync(explicit)) return explicit;
  const dir = path.join(RUNTIME_ROOT, 'native', 'preload');
  try {
    const hit = fs.readdirSync(dir).filter((name) => name.endsWith('.so')).sort()[0];
    if (hit) return path.join(dir, hit);
  } catch { /* 没有 native/preload 目录：跳过 */ }
  return null;
}

/**
 * deep-research 的 ptrace 路径级 supervisor 产物候选（按平台优先排序）：
 *   android 设备 → android-arm64 产物优先，host glibc 产物只能在本机容器跑，顺序相反。
 * 谁真能跑由 probePtrace 的自检说了算（架构不对/内核不支持/权限不足都在这儿暴露）。
 */
function resolvePtraceCandidates() {
  const explicit = process.env.DSHAGO_PTRACE_BIN;
  if (explicit && fs.existsSync(explicit)) return [explicit];
  const onAndroid = process.platform === 'android' || fs.existsSync('/system/bin/linker64');
  const rels = (onAndroid
    ? [path.join('build', 'android-arm64', 'ptrace-supervisor'), path.join('build', 'ptrace-supervisor')]
    : [path.join('build', 'ptrace-supervisor'), path.join('build', 'android-arm64', 'ptrace-supervisor')]
  ).map((rel) => path.join('native', 'ptrace-supervisor', rel));
  const out = [];
  const roots = [RUNTIME_ROOT, path.resolve(__dirname, '..')];
  for (const root of roots) {
    for (const rel of rels) {
      const file = path.join(root, rel);
      try {
        if (fs.existsSync(file) && (fs.statSync(file).mode & 0o111) !== 0 && !out.includes(file)) out.push(file);
      } catch { /* 权限/竞态：换下一个候选 */ }
    }
  }
  return out;
}

/**
 * 自检：真正跑一次 supervisor（fork + TRACEME + 一次被拒的写 open），只有拿到
 * EACCES(13) 才算「本环境可用」。这是**唯一**的可用性判据 —— 无 root、缺 CAP_SYS_PTRACE、
 * yama=1、内核不支持、产物架构不对、selinux 拦 ptrace，全都会在这里失败，于是安静跳过。
 * 超时 6s（正常 <30ms），不阻塞启动。
 */
function probePtrace(bin) {
  // 自检路径：真机 /tmp 常常不存在，而 os.tmpdir() 默认就返回 /tmp；所以按
  // 「os.tmpdir() > DSH_HOME_DIR > /data/local/tmp」找个**父目录已存在**的候选，
  // 否则 supervisor 会报 selftest-path-not-writable 而白白降级（真机上实测过的坑）。
  const name = `dshago-ptrace-selftest-${process.pid}.tmp`;
  const dirs = [os.tmpdir(), DSH_HOME_DIR, '/data/local/tmp', '/tmp'].filter(Boolean);
  let selftestPath = null;
  for (const dir of dirs) {
    try {
      if (fs.statSync(dir).isDirectory()) { selftestPath = path.join(dir, name); break; }
    } catch { /* 目录不存在：换下一个候选 */ }
  }
  if (selftestPath === null) selftestPath = path.join(os.tmpdir(), name);
  try {
    const result = spawnSync(bin, ['--selftest', selftestPath], {
      timeout: 6000,
      encoding: 'utf8',
      env: { ...process.env, DSHAGO_PTRACE_QUIET: '1' },
    });
    if (result.error) return { ok: false, reason: `起不来（${result.error.message}）` };
    const lines = String(result.stdout ?? '').trim().split('\n').filter(Boolean);
    const info = JSON.parse(lines[lines.length - 1] ?? '{}');
    if (info.selftest === true) return { ok: true, info };
    const detail = String(result.stderr ?? '').trim().split('\n').filter(Boolean).pop();
    return {
      ok: false,
      reason: info.reason ?? `自检输出 ${lines[lines.length - 1] ?? `(空) status=${result.status}${detail ? ` stderr=${detail}` : ''}`}`,
    };
  } catch (error) {
    return { ok: false, reason: error.message };
  }
}

/**
 * deep 档 ptrace 策略（**目录级粗白名单**，宁可粗也不要把 dsh 自己挡死）：
 *   read  —— 更宽松：`/` 全放行（读基本不拦），并保留 runtime/node/系统/运行时/审计目录前缀；
 *   write —— 放行 agent 区域（DSH_HOME/DSH_ROOT/RUNTIME_ROOT/临时目录）与 /data /sdcard /storage
 *            /mnt /tmp /etc /usr /opt /var /run /dev/null /proc/self；其余写意图 EACCES；
 *            不主动加 /system /vendor /product /apex（系统关键分区由策略层兜底拒绝）；
 *   exec  —— node 本体 + 系统 bin + runtime 内 bin + /data /system /apex /usr /sbin /vendor /product；
 *   connect —— 模式默认 **audit（只审计不拦截）**：dsh 自己要连模型 API，一刀切拦端口会
 *              把 agent 打死；但白名单里始终带上 dsh 自己的**本地端口**（上游 web 端口与
 *              反代端口，如 127.0.0.1:7070/8080），这样把模式切成 enforce 时不会把自己挡死。
 *              显式 `DSHAGO_PTRACE_CONNECT_MODE=enforce` 即按 host:port 白名单真拦；
 *              `DSHAGO_PTRACE_CONNECT=<host:port,…>`（旧用法）也按 enforce 处理。
 * 想关掉整层：DSHAGO_PTRACE=off；想只看不拦：DSHAGO_PTRACE_MODE=audit。
 */
function buildPtracePolicy(bin) {
  const read = dedupePaths([
    '/',
    RUNTIME_ROOT, DSH_ROOT, DSH_HOME_DIR, DSH_VENDOR,
    path.dirname(process.execPath),
    os.tmpdir(),
    '/tmp', '/etc', '/proc', '/sys', '/dev', '/usr', '/opt', '/var', '/run',
    '/system', '/apex', '/data', '/vendor', '/product', '/mnt',
    '/bin', '/lib', '/sdcard', '/storage',
  ]);
  const write = dedupePaths([
    DSH_HOME_DIR, DSH_ROOT, RUNTIME_ROOT, os.tmpdir(),
    '/tmp', '/dev/null', '/proc/self',
    '/data', '/sdcard', '/storage', '/mnt', '/etc', '/usr', '/opt', '/var', '/run',
  ]);
  const exec = dedupePaths([
    process.execPath, path.dirname(process.execPath),
    DSH_ROOT, RUNTIME_ROOT,
    '/system/bin', '/system/xbin', '/bin', '/usr/bin', '/data/local/tmp',
    '/data', '/system', '/apex', '/usr', '/sbin', '/vendor', '/product',
  ]);
  const auditPath = process.env.DSHAGO_PTRACE_AUDIT || path.join(DSH_HOME_DIR, 'ptrace-audit.jsonl');
  try { fs.mkdirSync(path.dirname(auditPath), { recursive: true }); } catch { /* 建不出来就让 supervisor 自己报 */ }
  const mode = String(process.env.DSHAGO_PTRACE_MODE ?? '').toLowerCase() === 'audit' ? 'audit' : 'enforce';
  // dsh 需要的本地端口（上游 dsh web 端口 + 反代端口）。用 host:port 精确条目，不用前缀。
  const localPorts = ['127.0.0.1', 'localhost', '[::1]'].flatMap((host) => [
    `${host}:${DSH_PORT}`, `${host}:${PROXY_PORT}`,
  ]);
  const explicitMode = String(process.env.DSHAGO_PTRACE_CONNECT_MODE ?? '').trim().toLowerCase();
  let connectMode = explicitMode === 'enforce' ? 'enforce' : explicitMode === 'audit' ? 'audit' : null;
  const connectAllow = new Set(localPorts);
  const explicitConnect = process.env.DSHAGO_PTRACE_CONNECT;
  if (typeof explicitConnect === 'string' && explicitConnect.trim() !== '') {
    const trimmed = explicitConnect.trim();
    if (trimmed === 'audit' || trimmed === 'enforce') {
      connectMode = connectMode ?? trimmed;
    } else {
      // 旧用法：这个值就是白名单 ⇒ enforce（仍与本地端口合并）。
      for (const item of trimmed.split(/[,;\s]+/)) if (item !== '') connectAllow.add(item);
      connectMode = connectMode ?? 'enforce';
    }
  }
  if (connectMode === null) connectMode = 'audit'; // 默认只审计
  const connectList = [...connectAllow];
  const connect = connectMode; // 兼容值 = 模式；白名单走 DSHAGO_PTRACE_CONNECT_ALLOW 单独传
  return {
    bin, read, write, exec, auditPath, mode, connect, connectMode,
    connectAllow: connectList, localPorts,
    args: ['--audit', auditPath, '--mode', mode, '--connect-mode', connectMode],
    env: {
      DSHAGO_PTRACE_READ: read.join(':'),
      DSHAGO_PTRACE_WRITE: write.join(':'),
      DSHAGO_PTRACE_EXEC: exec.join(':'),
      DSHAGO_PTRACE_CONNECT: connect,
      DSHAGO_PTRACE_CONNECT_MODE: connectMode,
      DSHAGO_PTRACE_CONNECT_ALLOW: connectList.join(','),
      DSHAGO_PTRACE_MODE: mode,
      ...(process.env.DSHAGO_PTRACE_FASTPATH ? { DSHAGO_PTRACE_FASTPATH: process.env.DSHAGO_PTRACE_FASTPATH } : {}),
    },
  };
}

/**
 * deep 档的 ptrace 决策（在打印档位汇总行之前算好，这样汇总里就能给出 ptrace=on/skip）。
 * 返回 { on, reason, policy }；on=false 时 reason 是给日志看的中文原因。
 */
function resolvePtraceSetup(plan) {
  if (!plan.ptrace) return { on: false, reason: '本档未启用' };
  if (String(process.env.DSHAGO_PTRACE ?? '').trim().toLowerCase() === 'off') return { on: false, reason: 'DSHAGO_PTRACE=off' };
  const candidates = resolvePtraceCandidates();
  if (candidates.length === 0) return { on: false, reason: '缺产物 native/ptrace-supervisor/build/...' };
  const failures = [];
  for (const bin of candidates) {
    const probe = probePtrace(bin);
    if (probe.ok) return { on: true, reason: '', policy: buildPtracePolicy(bin), info: probe.info ?? {} };
    failures.push(`${path.basename(path.dirname(bin))}/${path.basename(bin)}：${probe.reason}`);
  }
  return { on: false, reason: `自检未通过（${failures.join('；')}）` };
}

/**
 * deep-research 的 FUSE 路径级文件视图产物候选（raw /dev/fuse，不依赖 libfuse）。
 * android 设备优先 android-arm64 产物，host glibc 产物兜底；谁真能跑由 probeFuseMount 判定。
 */
function resolveFuseCandidates() {
  const explicit = process.env.DSHAGO_FUSE_BIN;
  if (explicit && fs.existsSync(explicit)) return [explicit];
  const onAndroid = process.platform === 'android' || fs.existsSync('/system/bin/linker64');
  const rels = (onAndroid
    ? [path.join('build', 'android-arm64', 'fuse-guard'), path.join('build', 'fuse-guard')]
    : [path.join('build', 'fuse-guard'), path.join('build', 'android-arm64', 'fuse-guard')]
  ).map((rel) => path.join('native', 'fuse-guard', rel));
  const out = [];
  const roots = [RUNTIME_ROOT, path.resolve(__dirname, '..')];
  for (const root of roots) {
    for (const rel of rels) {
      const file = path.join(root, rel);
      try {
        if (fs.existsSync(file) && (fs.statSync(file).mode & 0o111) !== 0 && !out.includes(file)) out.push(file);
      } catch { /* 权限/竞态：换下一个候选 */ }
    }
  }
  return out;
}

/** /dev/fuse 是否可用：字符设备且 open(O_RDWR) 可达。mount 本身需 CAP_SYS_ADMIN，另行探测。 */
function fuseDevUsable() {
  try {
    const st = fs.statSync('/dev/fuse');
    if (!st.isCharacterDevice()) return false;
    const fd = fs.openSync('/dev/fuse', fs.constants.O_RDWR);
    fs.closeSync(fd);
    return true;
  } catch { return false; }
}

/**
 * deep 档 FUSE 策略（前缀白名单，agent 自己必须全开放）：
 *   backing = 视图镜像的源（workspace / runtime 根）；mount = <runtime>/fuse-view。
 *   READ 更宽松：`/` 全放行（视图内读基本不拦）。
 *   WRITE 放行 agent 区域（backing/runtime 根/control/.dsh/workspace）与 /tmp /data/local/tmp
 *         /data/user /sdcard /storage /mnt /etc /usr /opt /var /run /proc /dev；
 *         仅 /system /vendor /product /apex /data/data 除外（不主动加入 write 前缀）。
 * 关掉整层：DSHAGO_FUSE=off；只看不拦：DSHAGO_FUSE_MODE=audit。
 */
function buildFusePolicy(bin) {
  const workspace = process.env.DSHAGO_FUSE_WORKSPACE || process.env.DSH_ROOT || RUNTIME_ROOT;
  const mount = process.env.DSHAGO_FUSE_MOUNT || path.join(RUNTIME_ROOT, 'fuse-view');
  const backing = process.env.DSHAGO_FUSE_BACKING || workspace;
  const controlDir = CONTROL_DIR ?? path.join(RUNTIME_ROOT, 'control');
  const dshHome = DSH_HOME_DIR;
  const read = dedupePaths([
    '/',
    backing, RUNTIME_ROOT, controlDir, dshHome, workspace,
    '/tmp', '/data/local/tmp', '/proc', '/dev', '/system', '/apex',
  ]);
  const write = dedupePaths([
    backing, RUNTIME_ROOT, controlDir, dshHome, workspace,
    '/tmp', '/data/local/tmp', '/data/user', '/sdcard', '/storage', '/mnt',
    '/etc', '/usr', '/opt', '/var', '/run', '/proc', '/dev',
  ]);
  const auditPath = process.env.DSHAGO_FUSE_AUDIT || path.join(DSH_HOME_DIR, 'fuse-audit.jsonl');
  try { fs.mkdirSync(path.dirname(auditPath), { recursive: true }); } catch { /* 建不出来就让 fuse-guard 自己报 */ }
  const mode = String(process.env.DSHAGO_FUSE_MODE ?? '').toLowerCase() === 'audit' ? 'audit' : 'enforce';
  return {
    bin, mount, backing, read, write, auditPath, mode,
    args: ['--mount', mount, '--backing', backing, '--foreground', '--audit', auditPath, '--mode', mode],
    env: {
      DSHAGO_FUSE_MOUNT: mount,
      DSHAGO_FUSE_BACKING: backing,
      DSHAGO_FUSE_READ_ALLOW: read.join(':'),
      DSHAGO_FUSE_WRITE_ALLOW: write.join(':'),
      DSHAGO_FUSE_AUDIT: auditPath,
      DSHAGO_FUSE_MODE: mode,
      DSHAGO_FUSE_CONTROL_DIR: controlDir,
    },
  };
}

// FUSE 以 root 挂载（实验开关）：control/fuse-su.enabled 存在且 root=GRANTED 时，
// 探测与守护进程改走 `su -c`，解决 App uid 无 CAP_SYS_ADMIN 的问题。
const FUSE_SU = (() => {
  try {
    const dir = CONTROL_DIR ?? path.join(RUNTIME_ROOT, 'control');
    // 开关可放在 control/（当前引擎）或 DSH_HOME（跨升级持久）
    return fs.existsSync(path.join(dir, 'fuse-su.enabled')) ||
      fs.existsSync(path.join(process.env.DSH_HOME || path.join(RUNTIME_ROOT, '.dsh'), 'fuse-su.enabled'));
  } catch { return false; }
})();
function shq(value) { return `'${String(value).replace(/'/g, `'\\''`)}'`; }
function suWrappedCommand(bin, args, env) {
  const envPart = Object.entries(env ?? {}).map(([k, v]) => `${k}=${shq(v)}`).join(' ');
  const argv = [bin, ...args].map(shq).join(' ');
  return `env ${envPart} ${argv}`;
}

/** 真实 mount 探测：fuse-guard --probe-mount（mount 成功即 unmount）；EPERM/EACCES 在这里暴露。 */
function probeFuseMount(bin, policy) {
  try {
    const probeArgs = ['--probe-mount', '--mount', policy.mount, '--backing', policy.backing];
    const result = (FUSE_SU && ROOT_GRANTED)
      ? spawnSync('/system/bin/su', ['-c', suWrappedCommand(bin, probeArgs, { ...process.env, ...policy.env })], {
          timeout: 10000, encoding: 'utf8',
        })
      : spawnSync(bin, probeArgs, {
          timeout: 8000, encoding: 'utf8', env: { ...process.env, ...policy.env },
        });
    if (result.error) return { ok: false, reason: `起不来（${result.error.message}）` };
    const text = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
    if (/mounted=1/.test(text)) return { ok: true };
    const m = /mounted=0 errno=(\d+) \(([^)]*)\)/.exec(text);
    if (m) return { ok: false, reason: `mount 失败：${m[2]}（errno=${m[1]}，缺 CAP_SYS_ADMIN）` };
    const tail = text.split('\n').filter(Boolean).pop();
    return { ok: false, reason: `mount 失败：${tail ? tail.slice(0, 160) : `status=${result.status}`}` };
  } catch (error) {
    return { ok: false, reason: error.message };
  }
}

/** deep 档 FUSE 决策（root=GRANTED + /dev/fuse 可用 + 产物 + 真 mount 探测）。 */
function resolveFuseSetup(plan) {
  if (!plan.fuse) return { on: false, reason: '本档未启用' };
  if (String(process.env.DSHAGO_FUSE ?? '').trim().toLowerCase() === 'off') return { on: false, reason: 'DSHAGO_FUSE=off' };
  if (!ROOT_GRANTED) return { on: false, reason: 'root 未授予（无 CAP_SYS_ADMIN 不能 mount）' };
  if (!FUSE_SU && !fuseDevUsable()) return { on: false, reason: '无 /dev/fuse 或不可读写' };
  const candidates = resolveFuseCandidates();
  if (candidates.length === 0) return { on: false, reason: '缺产物 native/fuse-guard/build/...' };
  const failures = [];
  for (const bin of candidates) {
    const policy = buildFusePolicy(bin);
    const probe = probeFuseMount(bin, policy);
    if (probe.ok) return { on: true, reason: '', policy };
    failures.push(`${path.basename(path.dirname(bin))}/${path.basename(bin)}：${probe.reason}`);
  }
  return { on: false, reason: `mount 探测未通过（${failures.join('；')}）` };
}

/**
 * deep-research 的 seccomp --import 入口：显式指定 > control/seccomp-shim.mjs（control/ 优先）。
 * addon 本身由该 mjs 自己按 <runtime>/native/seccomp-shim/build/... 候选解析（android-arm64 优先、
 * host 构建兜底），所以这里只决定「要不要注入这一层」；入口文件缺失就安静跳过（不阻塞启动）。
 */
function resolveSeccompShim() {
  const explicit = process.env.DSHAGO_SECCOMP_SHIM;
  if (explicit && fs.existsSync(explicit)) return explicit;
  const candidates = [];
  if (CONTROL_DIR !== null) candidates.push(path.join(CONTROL_DIR, 'seccomp-shim.mjs'));
  candidates.push(path.join(RUNTIME_ROOT, 'control', 'seccomp-shim.mjs'));
  candidates.push(path.join(path.resolve(__dirname, '..'), 'control', 'seccomp-shim.mjs'));
  for (const file of candidates) {
    if (fs.existsSync(file)) return file;
  }
  return null;
}

/**
 * Android 真机无 bash（只有 /system/bin/sh）。dsh 的 bash 工具（dsh-tool-bash → bash-local）
 * 以 `spawn bash -c <cmd>` 沿 PATH 解析可执行文件；真机 PATH 里没有 bash → 报 EACCES/ENOENT。
 * 在 node 同目录 <runtime>/bin 放一个 bash 包装脚本（#!/system/bin/sh → exec /system/bin/sh "$@"），
 * 并让 buildDshEnv 把该目录前置到 dsh 子进程 PATH，bash 工具即命中 shim、落到 mksh 执行。
 * 只在 Android 生效（容器/Linux 有真 bash，绝不能覆盖）。返回 shim 所在目录；非 Android 返回 null。
 */
function ensureBashShim() {
  if (process.platform !== 'android') return null;
  // node 可能来自 nativeLibraryDir（jniLibs，只读）；shim 必须写到 runtime/bin。
  const execDir = path.dirname(process.execPath);
  const binDir = /\/lib\/[^/]+$/.test(execDir) ? path.join(DSH_ROOT, 'bin') : execDir;
  try { fs.mkdirSync(binDir, { recursive: true }); } catch { /* 已存在 */ }
  const shim = path.join(binDir, 'bash');
  // 有原生 rootfastd 时用符号链接：bash 即 rootfastd 的 shim 模式（无 shell 解释器开销）
  const linuxDir = path.resolve(binDir, '..', '..', 'linux');
  const nativeShim = path.join(linuxDir, 'rootfastd');
  try {
    if (fs.existsSync(nativeShim)) {
      const target = path.relative(binDir, nativeShim);
      let current = null;
      try { current = fs.readlinkSync(shim); } catch { /* 不存在/非链接 */ }
      if (current !== target) {
        try { fs.unlinkSync(shim); } catch { /* 不存在 */ }
        fs.symlinkSync(target, shim);
        console.log(`[start] bash shim=rootfastd symlink (${shim} -> ${target})`);
      }
      try { fs.chmodSync(nativeShim, 0o755); } catch { /* 忽略 */ }
      return binDir;
    }
  } catch (error) {
    console.warn(`[start] native bash shim 失败（${error.message}），回退脚本 shim`);
  }
  const content = [
    '#!/system/bin/sh',
    '# DSH AGO：bash 工具默认进入内嵌 Linux（proot + Alpine）；未就绪则回退 Android sh。',
    'SELF="$0"',
    'case "$SELF" in */*) ;; *) SELF="$(command -v "$SELF" 2>/dev/null || echo "$SELF")";; esac',
    'LM="$(cd "$(dirname "$SELF")/../.." 2>/dev/null && pwd)/linux"',
    'if [ -f "$LM/.rootfast" ] && [ "$1" = "-c" ] && [ -n "$2" ]; then',
    '  SOCK="$LM/run/rootfastd.sock"',
    '  if [ -x "$LM/rootfastd" ] && [ -S "$SOCK" ]; then',
    '    "$LM/rootfastd" client "$SOCK" "$2" && exit 0',
    '  elif [ -x "$LM/rootfastd" ] && command -v su >/dev/null 2>&1; then',
    '    su -c "setsid nohup $LM/rootfastd daemon $LM/rootfs $SOCK 10104 >/dev/null 2>&1 < /dev/null &" 2>/dev/null',
    '    sleep 2',
    '    [ -S "$SOCK" ] && "$LM/rootfastd" client "$SOCK" "$2" && exit 0',
    '  fi',
    '  if command -v su >/dev/null 2>&1; then',
    '    mkdir -p "$LM/rootfs/tmp" 2>/dev/null',
    '    TMPF="$LM/rootfs/tmp/dshago-cmd-$$.sh"',
    '    if printf "%s" "$2" > "$TMPF" 2>/dev/null; then',
    '      if su -c "sh $LM/rootfast.sh $LM/rootfs /bin/sh /tmp/dshago-cmd-$$.sh"; then',
    '        rm -f "$TMPF"; exit 0;',
    '      fi',
    '      rm -f "$TMPF"',
    '    fi',
    '  fi',
    'fi',
    'if [ -x "$LM/proot" ] && [ -f "$LM/.ready" ]; then',
    '  export LD_LIBRARY_PATH="$LM/lib:$LM"',
    '  export PROOT_LOADER="$LM/libexec/proot/loader"',
    '  export TMPDIR="${TMPDIR:-$LM/tmp}"',
    '  export PROOT_TMP_DIR="$TMPDIR"',
    '  mkdir -p "$PROOT_TMP_DIR" 2>/dev/null && chmod 700 "$PROOT_TMP_DIR" 2>/dev/null',
    '  export PATH=/bin:/usr/bin',
    '  FILES="$(dirname "$LM")"',
    '  APP="/data/data/$(basename "$(dirname "$FILES")")/files"',
    '  CW="$(pwd 2>/dev/null || echo /)"',
    '  exec "$LM/proot" -r "$LM/rootfs" -w "$CW" -b /dev -b /proc -b /sys -b /sdcard -b /storage -b "$FILES" -b "$APP" /bin/busybox sh "$@"',
    'fi',
    'exec /system/bin/sh "$@"',
    '',
  ].join('\n');
  try {
    let current = null;
    try { current = fs.readFileSync(shim, 'utf8'); } catch { /* 不存在：下面写新的 */ }
    if (current !== content) {
      fs.writeFileSync(shim, content, { mode: 0o755 });
      console.log(`[start] bash shim=on (${shim} → /system/bin/sh)`);
    }
  } catch (error) {
    console.warn(`[start] bash shim 写入失败（${error.message}），bash 工具可能仍 EACCES`);
    return null;
  }
  // 补一次可执行位；shim 已存在且权限不可改（如首次由 root 预置）时忽略，不因此丢弃 PATH 前置。
  try { fs.chmodSync(shim, 0o755); } catch { /* 忽略 */ }
  return binDir;
}

/** Android 真机：写 <runtime>/bin/pnpm shim → bionic node 跑 pnpm.cjs（非自包含，
 *  其解包 worker pool 按 __dirname 找同目录 worker.js）。
 *  插件管理器用 `execa('pnpm', ...)` 纯 PATH 解析，设备 PATH 无 pnpm 时 spawn 报 EACCES；
 *  这里提供与 bash shim 同目录的 pnpm shim，靠 buildDshEnv 已前置的 <runtime>/bin 命中。 */
function ensurePnpmShim() {
  if (process.platform !== 'android') return null;
  const execDir = path.dirname(process.execPath);
  const binDir = /\/lib\/[^/]+$/.test(execDir) ? path.join(DSH_ROOT, 'bin') : execDir;
  try { fs.mkdirSync(binDir, { recursive: true }); } catch { /* 已存在 */ }
  const pnpmCjs = path.join(binDir, 'pnpm.cjs');
  if (!fs.existsSync(pnpmCjs)) {
    // 旧 runtime 未打包 pnpm.cjs：不写 shim（避免 spawn pnpm 命中坏脚本），保持原样。
    console.warn(`[start] 缺 ${pnpmCjs}（需重新打包 runtime 或 scripts/fetch-pnpm.sh），插件安装 pnpm 可能仍 EACCES`);
    return null;
  }
  // 旧 runtime 只打了 pnpm.cjs、漏 worker.js：pnpm 装包必失败 `Worker pnpm#N exited with code 1`
  //（worker pool 按 __dirname 找同目录 worker.js），此处提前显式告警便于定位。
  if (!fs.existsSync(path.join(binDir, 'worker.js'))) {
    console.warn(`[start] 缺 ${path.join(binDir, 'worker.js')}（需 scripts/fetch-pnpm.sh 重建并重打 runtime），插件安装 pnpm 将报 Worker pnpm#N exited with code 1`);
  }
  const nodeCand = path.join(binDir, 'node');
  const nodeBin = fs.existsSync(nodeCand) ? nodeCand : process.execPath;
  const shim = path.join(binDir, 'pnpm');
  const content = [
    '#!/system/bin/sh',
    '# DSH AGO：pnpm shim → bionic node 跑 pnpm.cjs（插件安装 `spawn pnpm` 依赖；',
    '# pnpm.cjs 的解包 worker pool 需同目录 worker.js，缺则报 Worker pnpm#N exited with code 1）。',
    `exec '${nodeBin}' '${pnpmCjs}' "$@"`,
    '',
  ].join('\n');
  try {
    let current = null;
    try { current = fs.readFileSync(shim, 'utf8'); } catch { /* 不存在：下面写新的 */ }
    if (current !== content) {
      fs.writeFileSync(shim, content, { mode: 0o755 });
      console.log(`[start] pnpm shim=on (${shim} → node pnpm.cjs)`);
    }
  } catch (error) {
    console.warn(`[start] pnpm shim 写入失败（${error.message}），插件安装 pnpm 可能仍 EACCES`);
    return null;
  }
  try { fs.chmodSync(shim, 0o755); } catch { /* 忽略 */ }
  return binDir;
}

/** Android 真机：给 DSH_HOME/profiles/* 幂等 seed .npmrc（ignore-scripts=true）。
 *  原因：部分插件的传递依赖（如 @larksuite/cli）postinstall 显式拒绝 android-arm64，
 *  pnpm 9 默认跑依赖 lifecycle 脚本 → 安装 ELIFECYCLE 失败（worker.js 修复后用户会撞
 *  到这个错）；profile 级 .npmrc 与 `--ignore-scripts` 等效，包本体照常落盘。
 *  语义：
 *  - .npmrc 不存在 → 创建并写入；已存在且无 ignore-scripts 行 → 追加（保留用户其它配置）；
 *  - 已有 ignore-scripts 行（含用户显式 =false）→ 不动；
 *  - profile 目录不存在 → 创建（目录里仅 .npmrc，不干扰 DSH 首次创建 profile：已实测
 *    `dsh plugin --profile web add` 在预置 .npmrc 的空目录上正常初始化并安装成功）；
 *  - 对 profiles/ 下所有已存在 profile 一并 seed（至少 web）；任何失败只告警，不影响启动。 */
function ensureProfileNpmrc() {
  const NPMRC_BODY = '# DSH AGO：Android 跳过依赖 postinstall（如 @larksuite/cli 拒绝 android-arm64），与 --ignore-scripts 等效。\nignore-scripts=true\n';
  try {
    const profilesRoot = path.join(DSH_HOME_DIR, 'profiles');
    const names = ['web'];
    try {
      for (const entry of fs.readdirSync(profilesRoot, { withFileTypes: true })) {
        // profiles/node_modules 是依赖目录不是 profile（往里写 .npmrc 会 EACCES 噪音）
        if (entry.isDirectory() && entry.name !== 'node_modules' && !entry.name.startsWith('.') && !names.includes(entry.name)) names.push(entry.name);
      }
    } catch { /* profiles 根不存在（全新安装）：仅 seed 默认 web */ }
    for (const name of names) {
      try {
        const dir = path.join(profilesRoot, name);
        fs.mkdirSync(dir, { recursive: true });
        const npmrc = path.join(dir, '.npmrc');
        let current = null;
        try { current = fs.readFileSync(npmrc, 'utf8'); } catch { /* 不存在：下面创建 */ }
        if (current === null) {
          fs.writeFileSync(npmrc, NPMRC_BODY, { mode: 0o644 });
          console.log(`[start] .npmrc seed=on (${npmrc}: ignore-scripts=true)`);
        } else if (!/^\s*ignore-scripts\s*=/m.test(current)) {
          fs.appendFileSync(npmrc, `${current.endsWith('\n') ? '' : '\n'}ignore-scripts=true\n`);
          console.log(`[start] .npmrc seed=append (${npmrc}: ignore-scripts=true)`);
        }
      } catch (error) {
        console.warn(`[start] .npmrc seed 失败（profiles/${name}：${error.message}），postinstall 拒绝 android-arm64 的插件仍会安装失败`);
      }
    }
  } catch (error) {
    console.warn(`[start] .npmrc seed 失败（${error.message}），不影响启动`);
  }
}

/** 组装 dsh 子进程的环境：控制膜 --import、档位、PM flags（pro/deep）。 */
function buildDshEnv(plan) {
  const env = { ...process.env };
  const tokens = [];

  // Android 真机：把 <runtime>/bin 前置到 PATH，让 bash/pnpm 工具的 `spawn bash -c` / `spawn pnpm`
  // 命中上面的 shim（设备 PATH 无 bash/pnpm 时原生 spawn 报 EACCES）。
  // 两个 shim 都要写：不能 `??` 短路（bash shim 已存在时 pnpm shim 会被跳过）。
  ensureBashShim();
  const shimDir = ensurePnpmShim() ?? ensureBashShim();
  if (shimDir !== null) {
    env.PATH = `${shimDir}${path.delimiter}${env.PATH ?? ''}`;
  }

  // 与 pnpm shim 配套：profile .npmrc seed（ignore-scripts=true，见 ensureProfileNpmrc 注释）。
  // 幂等且只在失败时告警；放在这里保证 dsh server 拉起前已就位，任何插件安装都读得到。
  ensureProfileNpmrc();
  // Android 连接器 provisioning：同步 <runtime>/connectors → <filesDir>/connectors，
  // 并在 bundle 已安装时把三连接器的 binDir/skillsDir seed 进 profile cordis.patch.yml
  // （幂等、不覆盖已有同 id 项；失败只告警，见 connectors-provision.js）。
  provisionConnectors(RUNTIME_ROOT, DSH_HOME_DIR);

  // flock 重定向**最早**装（所有档位）：必须在任何业务模块 import flock 之前把
  // registerHooks() 的 resolve 钩子挂进解析链（同步 hooks，与 hook.mjs/pm-shim.mjs 同链）。
  // flock-loader 自身是同步的（registerHooks + 打日志），不触发 libuv 线程池，所以不影响
  // 紧随其后的 seccomp「最早装」的线程覆盖语义。
  // Android 才真正生效；容器/linux 上 loader 只打 [flock] shim=off 并透传官方 addon。
  if (CONTROL_FLOCK_LOADER !== null && fs.existsSync(CONTROL_FLOCK_LOADER)) {
    tokens.push(optionToken('--import', CONTROL_FLOCK_LOADER));
  }

  // deep 档：seccomp denylist 必须**最早**装（seccomp 是 per-thread 的，晚于某线程创建的过滤器
  // 不覆盖那个线程）。实测（control/deep-gaps-report.md §2.3）：把 seccomp --import 排在
  // hook.mjs 之后时，libuv threadpool 的 4 个 libuv-worker 线程已经存在 → 它们的异步 fs 绕过
  // denylist；排在**第一个** --import 时，threadpool 随后创建并继承过滤器（4/4 被覆盖）。
  // node 的 V8 平台线程在 bootstrap 期就创建，任何 --import 都覆盖不到（记录在案，见报告 §5）。
  if (plan.seccomp) {
    const shim = resolveSeccompShim();
    plan.seccompShim = shim;
    if (shim !== null) tokens.push(optionToken('--import', shim));
  }

  if (CONTROL_HOOK !== null) tokens.push(optionToken('--import', CONTROL_HOOK));

  // AST 逐语句插桩（实验性，默认 off）：DSHAGO_AST=on 且 control/ast-loader.mjs 存在时
  // 作为额外 --import 注入；loader 自身只对白名单模块变换、失败透传原文（fail-open）。
  const astLoader = CONTROL_DIR !== null ? path.join(CONTROL_DIR, 'ast-loader.mjs') : null;
  if (String(process.env.DSHAGO_AST ?? '').toLowerCase() === 'on' && astLoader !== null && fs.existsSync(astLoader)) {
    tokens.push(optionToken('--import', astLoader));
    console.log('[ast] loader=on (statement-level, experimental)');
  } else if (String(process.env.DSHAGO_AST ?? '').toLowerCase() === 'on') {
    console.warn('[ast] DSHAGO_AST=on 但缺 control/ast-loader.mjs，跳过');
  }

  if (plan.pm) {
    if (CONTROL_PM_SHIM !== null && fs.existsSync(CONTROL_PM_SHIM)) {
      tokens.push(optionToken('--import', CONTROL_PM_SHIM));
    } else {
      console.warn(`[start] 警告：缺 ${CONTROL_PM_SHIM ?? 'control/pm-shim.mjs'}，${MEMBRANE_TIER} 档退化为「只加载膜、不启用 PM」`);
      plan = { ...plan, pm: false };
    }
  }

  env.MEMBRANE_PROFILE = plan.profile;
  env.MEMBRANE_TIER = MEMBRANE_TIER;
  // per-session 档位表：显式告诉 hook 读哪份（默认 = <control>/session-tiers.json，与
  // /__dshago/tier 路由写的是同一份；DSHAGO_SESSION_TIERS_FILE 覆盖时两边也保持一致）。
  env.MEMBRANE_SESSION_TIERS = sessionTiersFile();
  if (plan.generic) {
    env.MEMBRANE_GENERIC = '1';
    env.MEMBRANE_SAMPLE = String(plan.sample ?? 200);
    env.MEMBRANE_ATOMS = path.join(CONTROL_DIR ?? path.join(RUNTIME_ROOT, 'control'), 'atoms.json');
    // 通用采样档一次启动会写 2.5 万行审计：绝不允许落进 runtime 根（打包后可能只读）。
    // PM 档本来也走这里；instant（不采样、每次启动只有 1 行 policy-reload）保留刀 A 的默认 sink。
    if (!env.MEMBRANE_LOG) env.MEMBRANE_LOG = path.join(DSH_HOME_DIR, 'membrane-audit.jsonl');
  } else {
    // instant：只固定 audit，必须显式清掉，避免从父进程继承到 generic 开关。
    delete env.MEMBRANE_GENERIC;
    delete env.MEMBRANE_SAMPLE;
  }

  if (plan.pm) {
    const allow = buildPmAllowlist();
    if (!env.MEMBRANE_LOG) env.MEMBRANE_LOG = allow.auditTarget;
    tokens.push('--permission');
    for (const dir of allow.read) tokens.push(optionToken('--allow-fs-read', dir));
    for (const dir of allow.write) tokens.push(optionToken('--allow-fs-write', dir));
    tokens.push('--allow-child-process', '--allow-worker', '--allow-addons', '--allow-net');
    plan.pmRead = allow.read.length;
    plan.pmWrite = allow.write.length;
  }

  if (plan.preload) {
    const so = resolvePreloadSo();
    if (so !== null) {
      env.LD_PRELOAD = env.LD_PRELOAD ? `${so}:${env.LD_PRELOAD}` : so;
      plan.preloadSo = so;
    } else {
      plan.preloadSo = null;
      // 仅当产物存在才注入；缺产物是正常状态（C3 产物可能还没随包发布），安静跳过。
      console.log('[deep] preload skipped: artifact missing');
    }
  }

  const existing = typeof process.env.NODE_OPTIONS === 'string' ? process.env.NODE_OPTIONS.trim() : '';
  if (tokens.length > 0) {
    const filtered = existing && CONTROL_HOOK !== null && existing.includes(CONTROL_HOOK) ? '' : existing;
    env.NODE_OPTIONS = [tokens.join(' '), filtered].filter(Boolean).join(' ');
  } else if (existing === '') {
    delete env.NODE_OPTIONS;
  }
  return env;
}

/** 找 scripts/deep-cgroup.sh：runtime 根优先，其次仓库根（部署形态与「仓库里直接跑」都支持）。 */
function resolveDeepCgroupScript() {
  return [path.join(RUNTIME_ROOT, 'scripts', 'deep-cgroup.sh'),
    path.join(path.resolve(__dirname, '..'), 'scripts', 'deep-cgroup.sh')]
    .find((file) => fs.existsSync(file)) ?? null;
}

/**
 * deep 档 rlimit 请求值默认：`--nofile 8192 --nproc 4096`。
 * 为什么不是 65536（旧默认）：容器与真机的 `Max open files` 硬限都是 **32768**（实测：容器 uid1000、
 * 真机 /data/data/com.dshago/…/bin/node），prlimit/ulimit **不能提限**，请求 65536 只会 EPERM/失败
 * → 等于这一层静默失效。8192 是「真降下来且远高于 node 实际用量」的值（deep 实测 nofile 都是几千以内），
 * nproc 4096 相对 unlimited 是纯收紧（RLIMIT_NPROC 按 real uid 计数，Android 上该 uid 只有几十个进程）。
 * 需要别的值用 DSHAGO_CGROUP_RLIMITS 覆盖（两种执行方式都吃这一个开关）。
 */
const DEFAULT_DEEP_RLIMITS = '--nofile 8192 --nproc 4096';

/** 空格分隔的参数串 → argv 数组（DSHAGO_CGROUP_LIMITS / _RLIMITS 用）。 */
function splitArgs(value) {
  return String(value ?? '').trim().split(/\s+/).filter(Boolean);
}

/**
 * 找一个可执行文件。explicit（DSHAGO_BASH/_PRLIMIT/_SH）**权威**：给了就只认它，不存在就算没有
 * （这样自测能把「Android 无 bash/prlimit」模拟出来，也让运维能明确指定）；否则按 defaults 顺序
 * 找绝对路径 → PATH（+Android 常见 bin 目录）扫描。返回绝对路径或 null。
 * **不做执行探测**（只 existsSync），起不来的情况由调用方 fail-open。
 */
function whichBinary(explicit, defaults) {
  if (String(explicit ?? '').trim().length > 0) {
    const file = String(explicit).trim();
    return fs.existsSync(file) ? file : null;
  }
  const candidates = defaults;
  const dirs = String(process.env.PATH ?? '').split(':').filter(Boolean)
    .concat(['/system/bin', '/system/xbin', '/vendor/bin', '/usr/local/bin']);
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (candidate.includes('/')) {
      if (fs.existsSync(candidate)) return candidate;
      continue;
    }
    for (const dir of dirs) {
      const file = path.join(dir, candidate);
      if (fs.existsSync(file)) return file;
    }
  }
  return null;
}

/** `256M` / `128K` / `1048576` → KiB（`ulimit -v` 用的单位）；解析不了返回 null。 */
function parseSizeToKb(text) {
  const m = /^(\d+)([KkMmGg])?$/.exec(String(text ?? '').trim());
  if (m === null) return null;
  const n = Number(m[1]);
  const unit = (m[2] ?? '').toUpperCase();
  if (unit === 'G') return n * 1024 * 1024;
  if (unit === 'M') return n * 1024;
  return n;
}

/** 解析 deep-cgroup.sh 的 rlimit 选项（`--nofile N`/`--nproc N`/`--as 256M`，含 `--x=N` 写法）。 */
function parseRlimitArgs(argv) {
  const out = { nofile: null, nproc: null, asKb: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const inline = /^(--nofile|--nproc|--as)=(.+)$/.exec(arg);
    const name = inline !== null ? inline[1] : arg;
    const value = inline !== null ? inline[2] : argv[i + 1];
    if (inline === null) i += 1;
    if (name === '--nofile' && /^\d+$/.test(String(value ?? ''))) out.nofile = Number(value);
    else if (name === '--nproc' && /^\d+$/.test(String(value ?? ''))) out.nproc = Number(value);
    else if (name === '--as') out.asKb = parseSizeToKb(value);
  }
  return out;
}

/**
 * 生成 POSIX sh 包装（Android 无 bash/prlimit 时用）：逐项**只下调**（请求值 < 当前值，或当前 unlimited），
 * 再 `exec "$0" "$@"` 把 dsh 子进程本体换进来 —— 限制在 exec 前设好，整棵树继承。
 * `ulimit -p` 在 Android mksh 上是 RLIMIT_NPROC（实测 `ulimit -a: -p: processes`），
 * 其它 shell 上不是时退回 `-u`；两者都不行就跳过（父进程会用 /proc 真值如实报告）。
 */
function buildShRlimitWrapper(values) {
  const clamp = (flag, value) => {
    const set = `ulimit ${flag} ${value} 2>/dev/null || true`;
    return `cur=$(ulimit ${flag} 2>/dev/null || echo unlimited); `
      + `if [ "$cur" = unlimited ] || [ "$cur" -gt ${value} ] 2>/dev/null; then ${set}; fi`;
  };
  const lines = [];
  if (values.nofile !== null) lines.push(clamp('-n', values.nofile));
  if (values.nproc !== null) {
    // Android `/system/bin/sh`(mksh) 的 -p 就是 RLIMIT_NPROC（真机实测 `ulimit -a`：`-p: processes`）；
    // bash 的 -p 是管道缓冲、RLIMIT_NPROC 才是 -u → 用 /proc 自检，没设上再用 -u 补一次。
    lines.push(clamp('-p', values.nproc));
    lines.push(`grep -q "^Max processes .*${values.nproc}" /proc/self/limits 2>/dev/null `
      + `|| ulimit -u ${values.nproc} 2>/dev/null || true`);
  }
  if (values.asKb !== null) lines.push(clamp('-v', values.asKb));
  lines.push('exec "$0" "$@"');
  return lines.join('; ');
}

/**
 * 决定 deep 档 rlimit 怎么执行（**只看能力，不看 root**）：
 *   script  —— bash + prlimit + scripts/deep-cgroup.sh 三样齐全：起脚本做 `--rlimit-only`（容器走这条）；
 *   wrapper —— 缺任一样（Android 真机：无 bash、无 prlimit）：改由 `/system/bin/sh -c 'ulimit …; exec …'`
 *              在 dsh 子进程 exec 前设限（整棵树继承，不需要任何二进制、不需要 root）；
 *   off     —— 显式关掉 / 参数解析不出来 / 找不到 POSIX shell（只记日志，不阻塞启动）。
 * `DSHAGO_RLIMIT_MODE=auto|script|wrapper|off` 可强制指定（自测时用来走 Android 那条路径）。
 */
function planRlimitExecution() {
  const argv = splitArgs(process.env.DSHAGO_CGROUP_RLIMITS ?? DEFAULT_DEEP_RLIMITS);
  const values = parseRlimitArgs(argv);
  const base = {
    argv, values,
    scriptPath: resolveDeepCgroupScript(),
    bash: whichBinary(process.env.DSHAGO_BASH,
      ['/bin/bash', '/usr/bin/bash', '/usr/local/bin/bash', '/system/bin/bash', 'bash']),
    prlimit: whichBinary(process.env.DSHAGO_PRLIMIT,
      ['/usr/bin/prlimit', '/bin/prlimit', '/system/bin/prlimit', 'prlimit']),
  };
  const wanted = String(process.env.DSHAGO_RLIMIT_MODE ?? 'auto').trim().toLowerCase();
  if (!TIER_PLAN.rlimit) return { ...base, mode: 'off', reason: '本档未启用' };
  if (argv.length === 0) return { ...base, mode: 'off', reason: 'DSHAGO_CGROUP_RLIMITS 为空' };
  if (values.nofile === null && values.nproc === null && values.asKb === null) {
    return { ...base, mode: 'off', reason: `无法解析 rlimit 参数（${argv.join(' ')}）` };
  }
  if (wanted === 'off') return { ...base, mode: 'off', reason: 'DSHAGO_RLIMIT_MODE=off' };
  const missing = [
    base.scriptPath === null ? 'scripts/deep-cgroup.sh' : null,
    base.bash === null ? 'bash' : null,
    base.prlimit === null ? 'prlimit' : null,
  ].filter(Boolean);
  const scriptReady = missing.length === 0;
  if (wanted === 'script') {
    if (!scriptReady) return { ...base, mode: 'off', reason: `DSHAGO_RLIMIT_MODE=script 但缺 ${missing.join('/')}` };
    return { ...base, mode: 'script', reason: null, shell: null };
  }
  if (wanted === 'auto' && scriptReady) return { ...base, mode: 'script', reason: null, shell: null };
  // shell 顺序：先本环境自己的 /bin/sh（容器 = dash，真机 App 命名空间 = /system/bin/sh 的符号链接），
  // 再 /usr/bin/sh，最后 /system/bin/sh（Android 的 mksh；容器里它在、但 exec glibc 的 node 会失败）。
  const shell = whichBinary(process.env.DSHAGO_SH, ['/bin/sh', '/usr/bin/sh', '/system/bin/sh', 'sh']);
  if (shell === null) return { ...base, mode: 'off', reason: `找不到 POSIX shell（缺 ${missing.join('/')}）` };
  const reason = wanted === 'wrapper'
    ? 'DSHAGO_RLIMIT_MODE=wrapper'
    : `脚本方式不可用（缺 ${missing.join('/')}）→ 改用 sh 包装`;
  const shText = buildShRlimitWrapper(values);
  // **上机前自检**：用真正的 exec 目标（本进程的 node）跑一次包装，确认这个 shell 在这个环境里
  // 真能把 node exec 起来（容器里 mksh exec glibc 的 node 会失败；真机 App 环境下 /system/bin/sh 正常）。
  // 自检失败 → 直接降到 off（**绝不让 rlimit 挡住 dsh 启动**），原因写进日志。
  const probe = spawnSync(shell, ['-c', shText, process.execPath, '-e', 'process.stdout.write("dshago-rlimit-ok")'],
    { env: { ...process.env, NODE_OPTIONS: '' }, timeout: 5000, encoding: 'utf8' });
  const probed = probe.status === 0 && String(probe.stdout ?? '').includes('dshago-rlimit-ok');
  if (!probed) {
    const why = probe.error ? probe.error.message : `exit ${probe.status}${probe.signal ? `/${probe.signal}` : ''}`;
    return { ...base, mode: 'off', reason: `sh 包装自检失败（${shell} exec node：${why}）`, shell, shText };
  }
  return { ...base, mode: 'wrapper', reason, shell, shText, probed: true };
}

/** 读 /proc/<pid>/limits 的三项内核真值（soft）；读不到返回 null（进程还没起来 / 已退出）。 */
function readProcLimits(pid) {
  let text;
  try {
    text = fs.readFileSync(`/proc/${String(pid)}/limits`, 'utf8');
  } catch {
    return null;
  }
  const pick = (label) => {
    const line = text.split('\n').find((row) => row.startsWith(label));
    if (line === undefined) return null;
    const soft = line.slice(label.length).trim().split(/\s+/)[0];
    return soft === 'unlimited' ? Number.POSITIVE_INFINITY : Number.parseInt(soft, 10);
  };
  return { nofile: pick('Max open files'), nproc: pick('Max processes'), asKb: pick('Max address space') };
}

/** 把请求值与 /proc 真值对照成一行日志文本 + 是否「至少 nofile 生效」。 */
function verifyRlimits(pid, values) {
  const actual = readProcLimits(pid);
  if (actual === null) return { actual: null, text: '内核真值读不到', nofileOk: null, nprocOk: null };
  const fmt = (value) => (value === Number.POSITIVE_INFINITY ? 'unlimited'
    : (Number.isFinite(value) ? String(value) : '?'));
  const verdict = (actual, request) => (actual === request ? ''
    : (Number.isFinite(actual) && actual < request ? '，实际更严' : ' 未达成'));
  const parts = [];
  let nofileOk = null;
  let nprocOk = null;
  if (values.nofile !== null) {
    nofileOk = Number.isFinite(actual.nofile) && actual.nofile <= values.nofile;
    parts.push(`nofile=${fmt(actual.nofile)}(请求 ${values.nofile}${verdict(actual.nofile, values.nofile)})`);
  }
  if (values.nproc !== null) {
    nprocOk = Number.isFinite(actual.nproc) && actual.nproc <= values.nproc;
    parts.push(`nproc=${fmt(actual.nproc)}(请求 ${values.nproc}${verdict(actual.nproc, values.nproc)})`);
  }
  if (values.asKb !== null) parts.push(`as=${fmt(actual.asKb)}KiB(请求 ${values.asKb}KiB)`);
  return { actual, text: parts.join(' '), nofileOk, nprocOk };
}

/**
 * 跑一步 deep-cgroup.sh，把 `[label]` 前缀的子进程输出原样 relay 到本进程日志；
 * onDone(code, error) 恰好调用一次（spawn 失败与正常退出都走它）。
 * bashPath 是**解析出来的绝对路径**（Android 无 bash，直接用 'bash' 会 EACCES/ENOENT）。
 */
function runDeepCgroupStep(bashPath, script, args, label, onDone) {
  let child;
  let settled = false;
  const finish = (code, error) => {
    if (settled) return;
    settled = true;
    onDone(code, error ?? null);
  };
  try {
    child = spawn(bashPath, [script, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    finish(null, error);
    return;
  }
  child.stdout.on('data', (chunk) => process.stdout.write(`[${label}] ${chunk.toString()}`));
  child.stderr.on('data', (chunk) => process.stderr.write(`[${label}] ${chunk.toString()}`));
  child.on('error', (error) => finish(null, error));
  child.on('exit', (code) => finish(code, null));
}

/**
 * Android 无 bash 时的 cgroup 兜底：只用 su -c 跑一段 POSIX sh（root=GRANTED 才进来）。
 * 建 pids/memory/cpu 三个控制器组、设保守限值、把 dsh 子进程放进 cgroup（新子进程会继承）。
 */
function attachDeepCgroupViaSu(pid) {
  const script = [
    'set -e',
    `G=${CGROUP_NAME}`,
    'mkdir -p /sys/fs/cgroup/pids/$G /sys/fs/cgroup/memory/$G "/sys/fs/cgroup/cpu,cpuacct/$G"',
    'echo 512 > /sys/fs/cgroup/pids/$G/pids.max 2>/dev/null || true',
    'echo 1073741824 > /sys/fs/cgroup/memory/$G/memory.limit_in_bytes 2>/dev/null || true',
    'echo 50000 > "/sys/fs/cgroup/cpu,cpuacct/$G/cpu.cfs_quota_us" 2>/dev/null || true',
    'echo 100000 > "/sys/fs/cgroup/cpu,cpuacct/$G/cpu.cfs_period_us" 2>/dev/null || true',
    'for d in pids memory cpu,cpuacct; do echo ' + String(pid) + ' > "/sys/fs/cgroup/$d/$G/cgroup.procs" 2>/dev/null || true; done',
    'echo ok',
  ].join('\n');
  const result = spawnSync('su', ['-c', script], { timeout: 20000, encoding: 'utf8' });
  if (result.status === 0 && String(result.stdout || '').includes('ok')) {
    console.log(`[start] cgroup：本机没有 bash，已用 su -c 把 pid=${pid} 放入 ${CGROUP_NAME}（pids 512 / memory 1G / cpu 50%）`);
  } else {
    console.warn(`[start] cgroup：su -c 兜底失败（不阻塞）：${(result.stderr || result.stdout || result.error?.message || 'unknown').toString().trim().slice(0, 200)}`);
  }
}

/**
 * deep 档的第一层（**不依赖 root**）：只对 dsh 子进程整棵树 prlimit（deep-cgroup.sh --rlimit-only）。
 * 降限（≤ 当前值）对同 uid 的自己/子进程合法，所以无 root 也生效；不建 cgroup、不碰 cgroupfs、
 * 不做特权探测（因此不会触发 sudo/su）。失败只记日志，绝不阻塞启动。
 *
 * 两种执行方式（见 `planRlimitExecution()`）：容器/bash+prlimit 齐全 → 起脚本；Android 真机（无 bash、
 * 无 prlimit）→ spawn 时的 **sh 包装**（限制在 exec 前设好、整棵树继承）。两条路都在这里读
 * `/proc/<pid>/limits` 内核真值核对，再打印 `[deep] rlimit=on/off`。
 */
function applyDeepRlimits(pid) {
  const plan = DEEP_RLIMIT;
  if (plan.mode === 'off') {
    console.log(`[deep] rlimit=off (${plan.reason})`);
    return;
  }
  if (plan.mode === 'script') {
    // `--tree` 让脚本覆盖整棵树（它自己会打印每个 pid 的 /proc 真值）。
    runDeepCgroupStep(plan.bash, plan.scriptPath,
      ['--rlimit-only', 'attach', String(pid), '--tree', ...plan.argv], 'deep:rlimit',
      (code, error) => {
        const truth = verifyRlimits(pid, plan.values);
        if (error !== null) {
          console.log(`[deep] rlimit=off (deep-cgroup.sh 起不来：${error.message}；bash=${plan.bash})`);
        } else if (code === 0) {
          console.log(`[deep] rlimit=on pid=${pid}（含后代；${plan.argv.join(' ')}，无 cgroup / 无需 root；`
            + `内核真值 ${truth.text}）`);
        } else {
          console.log(`[deep] rlimit=off (deep-cgroup.sh exit ${code}，不阻塞启动；内核真值 ${truth.text})`);
        }
      });
    return;
  }
  // wrapper：限制已经在 spawn 的 sh 包装里设好，这里只核对内核真值（pid 就是那个 sh → exec 成 dsh 本体）。
  // 包装里是「先 nofile、再 nproc、最后 exec」，启动瞬间读 /proc 可能读到只设了一半 → 轮询到稳定为止。
  const attempt = (triesLeft) => {
    const truth = verifyRlimits(pid, plan.values);
    const settled = truth.actual !== null && truth.nofileOk === true
      && (plan.values.nproc === null || truth.nprocOk === true);
    if (!settled && triesLeft > 0) {
      setTimeout(() => attempt(triesLeft - 1), 150).unref();
      return;
    }
    const mode = `sh 包装 ${plan.shell}（exec 前设限、整棵树继承）`;
    if (truth.nofileOk === false) {
      console.log(`[deep] rlimit=off (${mode} 后 nofile 仍未生效：内核真值 ${truth.text}；请求 ${plan.argv.join(' ')})`);
      return;
    }
    const note = truth.nprocOk === false ? '；nproc 未生效（该 shell 的 -p 不是 RLIMIT_NPROC）' : '';
    console.log(`[deep] rlimit=on pid=${pid}（${mode}；请求 ${plan.argv.join(' ')}；内核真值 ${truth.text}${note}）`);
  };
  attempt(5);
}

/**
 * deep-research：把 dsh 子进程整棵树 attach 进 cgroup v1（失败只记日志，绝不阻塞启动）。
 * 顺序必须是 create → limits → attach：attach 只往已存在的 cgroup.procs 写，
 * 组不存在时它只报 “No such file or directory”（实测）。限值默认很克制（pids），
 * 不给 memory/cpu 硬上限——deep 档也不能把 dsh 自己掐死；DSHAGO_CGROUP_LIMITS 可覆盖。
 * 注意：这一层**只有 root 授予时才跑**；rlimit 由 applyDeepRlimits（无 root 也生效）单独负责，
 * 所以这里不再往 attach 传 rlimit，避免两层重复做同一件事。
 */
function attachDeepCgroup(pid) {
  const script = resolveDeepCgroupScript();
  if (script === null) {
    console.warn('[start] cgroup：未找到 scripts/deep-cgroup.sh，跳过（不阻塞）');
    return;
  }
  // deep-cgroup.sh 是 bash 脚本：Android 真机只有 /system/bin/sh（mksh）→ 这里如实说明原因，
  // 而不是 spawn('bash') 拿到 EACCES 再报一句看不懂的话。
  const bash = DEEP_RLIMIT.bash ?? whichBinary(null, ['/bin/bash', '/usr/bin/bash', 'bash']);
  if (bash === null) {
    if (ROOT_GRANTED) { attachDeepCgroupViaSu(pid); return; }
    console.warn('[start] cgroup：本机没有 bash（deep-cgroup.sh 是 bash 脚本），且无 root，跳过（不阻塞）');
    return;
  }
  const limits = splitArgs(process.env.DSHAGO_CGROUP_LIMITS ?? '--pids 512');
  const steps = [
    { label: 'create', args: ['-g', CGROUP_NAME, 'create'] },
    { label: 'limits', args: ['-g', CGROUP_NAME, 'limits', ...limits] },
    { label: 'attach', args: ['-g', CGROUP_NAME, 'attach', String(pid), '--tree'] },
  ];
  const next = (index) => {
    if (index >= steps.length) {
      console.log(`[start] cgroup：pid=${pid} 已放入 ${CGROUP_NAME}（含后代；cgroup 限值 ${limits.join(' ') || '无'}；rlimit 见 [deep] rlimit= 那一行）`);
      return;
    }
    const step = steps[index];
    runDeepCgroupStep(bash, script, step.args, `cgroup:${step.label}`, (code, error) => {
      if (error !== null) console.warn(`[start] cgroup ${step.label} 起不来（不阻塞）：${error.message}`);
      else if (code !== 0) console.warn(`[start] cgroup ${step.label} 退出码 ${code}（不阻塞，继续）`);
      next(index + 1);
    });
  };
  next(0);
}

const MEMBRANE_ENV = buildDshEnv(TIER_PLAN);
// deep 档的 ptrace 层：算好「能不能用」再打印汇总行（自检 <30ms，失败一律安静降级）。
const PTRACE = resolvePtraceSetup(TIER_PLAN);
// deep 档 FUSE 层：root=GRANTED + /dev/fuse 可用 + 产物 + 真 mount 探测；失败一律安静降级。
const FUSE = resolveFuseSetup(TIER_PLAN);
// deep 档 rlimit 层：先算「脚本方式 / sh 包装 / off」（只看能力，不看 root），再打印汇总行。
const DEEP_RLIMIT = planRlimitExecution();
console.log(`[start] 控制膜：tier=${MEMBRANE_TIER} profile=${TIER_PLAN.profile} generic=${TIER_PLAN.generic ? `1/${TIER_PLAN.sample}` : 'off'}` +
  ` pm=${TIER_PLAN.pm ? `on(读 ${TIER_PLAN.pmRead ?? 0}/写 ${TIER_PLAN.pmWrite ?? 0})` : 'off'}` +
  ` root=${ROOT_STATE || '未设置'}` +
  ` cgroup=${TIER_PLAN.cgroup ? (ROOT_GRANTED ? 'on' : 'skip(root 未授予)') : 'off'}` +
  ` rlimit=${DEEP_RLIMIT.mode === 'off' ? (TIER_PLAN.rlimit ? `off(${DEEP_RLIMIT.reason})` : 'off')
    : `${DEEP_RLIMIT.mode === 'wrapper' ? 'on(sh 包装)' : 'on(脚本)'}(${DEEP_RLIMIT.argv.join(' ')})`}` +
  ` seccomp=${TIER_PLAN.seccomp ? (TIER_PLAN.seccompShim ? 'on' : 'skip(无 seccomp-shim.mjs)') : 'off'}` +
  ` preload=${TIER_PLAN.preload ? (TIER_PLAN.preloadSo ?? 'skip(无产物)') : 'off'}` +
  ` ptrace=${TIER_PLAN.ptrace ? (PTRACE.on ? `on(${path.basename(PTRACE.policy.bin)})` : `skip(${PTRACE.reason})`) : 'off'}` +
  ` fuse=${TIER_PLAN.fuse ? (FUSE.on ? `on(${FUSE.policy.mount})` : `skip(${FUSE.reason})`) : 'off'}`);
console.log(`[start] 膜文件：hook=${CONTROL_HOOK ?? '(未找到 control/hook.mjs，跳过)'} audit=${MEMBRANE_ENV.MEMBRANE_LOG ?? path.join(CONTROL_DIR ?? '', 'audit.jsonl')}`);
console.log(`[start] 会话档位表（per-session 策略层）：${sessionTiersFile()}（GET/POST/DELETE /__dshago/tier）`);
// flock 重定向：Android 上 shim=on（@deepseek-ai/node-addon-system/flock → control/flock-shim.mjs，
// 解除会话写租约阻断）；容器/linux 上 shim=off（透传官方 addon）。loader 缺失时注明。
{
  const flockInjected = CONTROL_FLOCK_LOADER !== null && fs.existsSync(CONTROL_FLOCK_LOADER);
  console.log(`[flock] shim=${process.platform === 'android' ? 'on' : 'off'}` +
    `${flockInjected ? '' : ' (缺 control/flock-loader.mjs)'} (platform=${process.platform})`);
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
// ptrace 打开时：supervisor 包住 node 本体（supervisor 父进程 pid = dshChild.pid，
// 它把 TERM/INT/HUP/QUIT 转发给 node，node 的退出码/信号由它原样透传回来）。
// Android 无 bash/prlimit 时：再用 `/system/bin/sh -c '<ulimit …>; exec "$0" "$@"'` 把最外层包一层，
// 限制在 exec 前设好 → 整棵树（supervisor → node → 工具子进程）都继承（DEEP_RLIMIT.mode==='wrapper'）。
const DSH_INNER_BIN = PTRACE.on ? PTRACE.policy.bin : process.execPath;
const DSH_INNER_ARGS = PTRACE.on ? [...PTRACE.policy.args, '--', process.execPath, ...dshArgs] : dshArgs;
const RLIMIT_WRAP = DEEP_RLIMIT.mode === 'wrapper' ? DEEP_RLIMIT : null;
dshChild = spawn(
  RLIMIT_WRAP === null ? DSH_INNER_BIN : RLIMIT_WRAP.shell,
  RLIMIT_WRAP === null ? DSH_INNER_ARGS : ['-c', RLIMIT_WRAP.shText, DSH_INNER_BIN, ...DSH_INNER_ARGS],
  {
    cwd: DSH_VENDOR,
    env: {
      ...MEMBRANE_ENV,
      ...(PTRACE.on ? PTRACE.policy.env : {}),
      ...(FUSE.on ? FUSE.policy.env : {}),
      // V8 编译缓存：首次冷启动填充，后续启动跳过 JS 解析/编译（V8 code cache 思路）
      NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE || path.join(DSH_HOME_DIR, 'cache', 'node-compile-cache'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  },
);
BOOT_MARKS.dshSpawnAt = Date.now();
if (RLIMIT_WRAP !== null) {
  console.log(`[deep] rlimit=注入中 (${RLIMIT_WRAP.shell} -c '…; exec "$0" "$@"'，${RLIMIT_WRAP.reason}；上机自检通过)`);
}
if (PTRACE.on) {
  const p = PTRACE.policy;
  const fastpath = PTRACE.info?.fastpath === true ? 'seccomp(RET_TRACE 快路径)' : 'syscall(PTRACE_SYSCALL 回退)';
  console.log(`[deep] ptrace=on（路径级 supervisor，只拦 openat/openat2/connect/execve/execveat；fastpath=${fastpath}）`);
  console.log(`[deep] ptrace 白名单：read=${p.read.length} 条 write=${p.write.length} 条 exec=${p.exec.length} 条 connect=${p.connectMode}(${p.connectMode === 'audit' ? '只审计不拦' : '按 host:port 拦截'}，白名单 ${p.connectAllow.length} 条含本地端口 ${p.localPorts.length} 条)`);
  console.log(`[deep] ptrace 审计：${p.auditPath}；模式 ${p.mode}；connect 模式 ${p.connectMode}；关掉它：DSHAGO_PTRACE=off`);
}
if (FUSE.on) {
  // FUSE 视图守护进程：root=GRANTED 由 resolveFuseSetup 保证；守护进程 mount 后前台循环，
  // DESTROY / SIGTERM 时自己 umount2(MNT_DETACH)。stdout/stderr 里 mounted=1 即挂载成功。
  const p = FUSE.policy;
  const useSu = FUSE_SU && ROOT_GRANTED;
  fuseChild = useSu
    ? spawn('/system/bin/su', ['-c', suWrappedCommand(p.bin, p.args, { ...process.env, ...p.env })], {
        cwd: p.backing,
        stdio: ['ignore', 'ignore', 'pipe'],
        detached: false,
      })
    : spawn(p.bin, p.args, {
        cwd: p.backing,
        env: { ...process.env, ...p.env },
        stdio: ['ignore', 'ignore', 'pipe'],
        detached: false,
      });
  if (useSu) console.log('[deep] fuse=su 模式（root 挂载视图）');
  fuseChild.stderr.on('data', (chunk) => {
    const t = chunk.toString().trim();
    if (t) console.log(`[fuse] ${t}`);
  });
  fuseChild.on('error', (error) => console.log(`[deep] fuse=skip (守护进程起不来：${error.message})`));
  fuseChild.on('exit', (code, signal) => {
    if (!shuttingDown) console.log(`[deep] fuse 守护进程退出：code=${code} signal=${signal}（视图已随进程退出 unmount）`);
  });
  console.log(`[deep] fuse=on（raw /dev/fuse 路径级视图 ${p.mount} → ${p.backing}；pid=${fuseChild.pid}）`);
  console.log(`[deep] fuse 白名单：read=${p.read.length} 条 write=${p.write.length} 条；审计 ${p.auditPath}；模式 ${p.mode}；关掉它：DSHAGO_FUSE=off`);
} else {
  console.log(`[deep] fuse=skip (${FUSE.reason})`);
}
if (TIER_PLAN.cgroup) {
  // 层 1（**不依赖 root**）：rlimit-only —— 每个 deep 启动都做，失败只记日志。
  if (dshChild.pid) applyDeepRlimits(dshChild.pid);
  else console.log('[deep] rlimit=off (child pid unknown)');
  // 层 2（**需要 root**）：安静降级：没有 root 就不碰 cgroup（不调脚本 → 不触发 su / 不弹权限请求）。
  if (ROOT_GRANTED && dshChild.pid) attachDeepCgroup(dshChild.pid);
  else if (ROOT_GRANTED) console.warn('[deep] cgroup skipped: child pid unknown');
  else console.log(`[deep] cgroup skipped: root not granted${ROOT_STATE ? ` (DSHAGO_ROOT_STATE=${ROOT_STATE})` : ' (DSHAGO_ROOT_STATE 未设置)'}`);
  // 层 2'（**不依赖 root**）：seccomp denylist 在 spawn 时就经第二个 --import 注入了
  // （见 buildDshEnv），这里只报「注入/未注入」；过滤器是否真装上由子进程打 `[seccomp] installed=1`。
  if (TIER_PLAN.seccomp) {
    if (TIER_PLAN.seccompShim) console.log(`[deep] seccomp=on (import=${TIER_PLAN.seccompShim}；安装结果见子进程 [seccomp] 行)`);
    else console.log('[deep] seccomp=skip (缺 control/seccomp-shim.mjs)');
  } else {
    console.log('[deep] seccomp=skip (本档未启用)');
  }
  if (!PTRACE.on) console.log(`[deep] ptrace=skip (${PTRACE.reason})`);
}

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
/**
 * 上游预连接（#106）：token 捕获后先建一条 TCP 连接再关闭。
 * 让内核完成路由/邻居/端口状态，首个真实请求少一次 SYN 等待。
 */
function warmUpstream() {
  if (!ACTUAL_DSH_PORT) return;
  const socket = net.connect({ host: webHost, port: ACTUAL_DSH_PORT });
  socket.setTimeout(2000, () => socket.destroy());
  socket.on('connect', () => {
    BOOT_MARKS.upstreamWarmAt = Date.now();
    socket.destroy();
  });
  socket.on('error', () => { /* 上游还没好就算了 */ });
}

function scanToken(text) {
  // --port 0：dsh 打印 `dsh web: http://127.0.0.1:<port>/?token=…`，端口要从这里回填。
  const pm = /http:\/\/127\.0\.0\.1:(\d+)\/\?token=/.exec(text);
  if (pm && pm[1] && Number(pm[1]) !== ACTUAL_DSH_PORT) {
    ACTUAL_DSH_PORT = Number(pm[1]);
    BOOT_MARKS.dshPort = ACTUAL_DSH_PORT;
    console.log(`[start] 上游 dsh 实际端口：${ACTUAL_DSH_PORT}`);
  }
  // 取文本里「最后一个」token：stdout 是流式的，缓冲窗口里可能同时残留旧 token，
  // 只取第一个会在 token 轮换后把旧值又写回去。
  const re = /[?&]token=([A-Za-z0-9_\-]+)/g;
  let m, token = null;
  while ((m = re.exec(text)) !== null) token = m[1];
  if (!token) return;
  if (upstreamToken === null) {
    upstreamToken = token;
    for (const waiter of tokenWaiters) waiter(upstreamToken);
    tokenWaiters = [];
    BOOT_MARKS.upstreamReadyAt = Date.now();
    console.log('[start] 已捕获 dsh 鉴权 token');
    setImmediate(warmUpstream);
  } else if (upstreamToken !== token) {
    // dsh 重启后 token 轮换：旧会话 cookie 已失效。清掉缓存的 cookie 并允许立即重握手，
    // 否则反代会一直拿旧 cookie 请求，dsh 返回 200 登录页而不是 401，浏览器就停在登录界面。
    upstreamToken = token;
    sessionCookie = null;
    sessionRetryAt = 0;
    console.log('[start] dsh token 轮换，重置反代会话 cookie（将重新握手）');
    ensureSessionCookie(true).catch(() => {});
  }
}

// token 可能被 stdout 分片切开（单 chunk 扫描会永远抓不到），因此保留跨 chunk 缓冲。
// 缓冲在空白处截断，保证窗口里不会出现半截 token。
let tokenScanBuf = '';
function scanChunk(text) {
  const buf = tokenScanBuf + text;
  scanToken(buf);
  const keep = buf.slice(-1024);
  const cut = keep.search(/\s/);
  tokenScanBuf = cut >= 0 ? keep.slice(cut) : keep;
}
dshChild.stdout.on('data', (chunk) => { const text = chunk.toString(); scanChunk(text); process.stdout.write(text); });
dshChild.stderr.on('data', (chunk) => { const text = chunk.toString(); scanChunk(text); process.stderr.write(text); });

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
let PROXY_AUTHORITY = `127.0.0.1:${PROXY_PORT}`;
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
      agent: upstreamAgent,
      host: webHost,
      port: ACTUAL_DSH_PORT,
      method: 'GET',
      path: `/?token=${encodeURIComponent(upstreamToken)}`,
      headers: { host: PROXY_AUTHORITY, accept: 'text/html,application/xhtml+xml', connection: 'close' },
      timeout: HANDSHAKE_TIMEOUT,
    }, (response) => {
      const cookie = extractSessionCookie(response.headers['set-cookie']);
      response.resume(); // 303 无 body，也要排空
      if (upstreamBreaker && response.statusCode < 500) upstreamBreaker.onSuccess();
      settle({ cookie, status: response.statusCode });
    });
    request.on('timeout', () => request.destroy(new Error('handshake timeout')));
    request.on('error', () => { if (upstreamBreaker) upstreamBreaker.onFailure(); settle(null); });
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
/** 内部带 cookie 请求上游（session 导出等只读用途）；返回 {status, headers, body}。 */
async function fetchUpstreamRaw(pathname, method = 'GET') {
  await ensureSessionCookie(false)
  return new Promise((resolve, reject) => {
    const req = http.request({
      agent: upstreamAgent,
      host: webHost,
      port: ACTUAL_DSH_PORT,
      method,
      path: pathname,
      headers: {
        host: PROXY_AUTHORITY,
        ...(sessionCookie ? { cookie: sessionCookie } : {}),
        accept: '*/*',
        connection: 'close',
      },
      timeout: 30_000,
    }, (response) => {
      const chunks = [];
      response.on('data', (c) => chunks.push(c));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
      response.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('upstream timeout')));
    req.on('error', reject);
    req.end();
  });
}

/** session 回放/导出（#68）：同源只读路由，复用反代的 dsh 会话 cookie。 */
async function serveSession(req, res, url) {
  const kind = url.pathname.endsWith('/export') ? 'export' : 'markdown';
  const sessionId = url.searchParams.get('sessionId') ?? '';
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) {
    sendModeJson(res, 400, { ok: false, error: 'sessionId 缺失或非法' });
    return;
  }
  const query = new URLSearchParams({ sessionId });
  if (kind === 'export') query.set('includeDescendants', url.searchParams.get('includeDescendants') ?? 'true');
  const pathname = `/api/session.${kind}?${query.toString()}`;
  try {
    const result = await fetchUpstreamRaw(pathname);
    if (kind === 'markdown') {
      res.writeHead(result.status, { 'Content-Type': 'text/markdown; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(result.body);
      return;
    }
    res.writeHead(result.status, {
      'Content-Type': result.headers['content-type'] ?? 'application/zip',
      'Content-Disposition': `attachment; filename="dsh-session-${sessionId}.zip"`,
      'Cache-Control': 'no-store',
    });
    res.end(result.body);
  } catch (error) {
    sendModeJson(res, 502, { ok: false, error: `session 导出失败：${error && error.message ? error.message : String(error)}` });
  }
}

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
    agent: upstreamAgent,
    host: webHost,
    port: ACTUAL_DSH_PORT,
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
  target: `http://${webHost}:${ACTUAL_DSH_PORT}`,
  ws: true
});
proxy.on('error', (error, req, res) => {
  if (!CLIENT_ABORT_CODES.has(error.code)) console.error('反向代理错误：', error.message);
  if (upstreamBreaker && !CLIENT_ABORT_CODES.has(error.code)) upstreamBreaker.onFailure();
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
const BRIDGE_CTL_ROUTE = '/__dshago/ctl';
const LINUX_ROUTE = '/__dshago/linux';
const PAUSE_ROUTE = '/__dshago/pause';
const FLAGS_ROUTE = '/__dshago/flags';
const RESUME_ROUTE = '/__dshago/resume';

/**
 * 读 App 写的 bridge 文件并校验；合法返回 {port, token, unix?}，否则 null。
 * unix 是 App 侧的本机 Unix socket（P0-1）：有它时可以不走 TCP、不带 token 调控制服务。
 */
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
  const rawUnix = typeof doc.unix === 'string' ? doc.unix : '';
  // 两种形态：'/path'（文件系统命名空间）或 '\0name'（Linux 抽象命名空间，App 用这种）。
  const abstract = rawUnix.startsWith('\0');
  const unixOk = (abstract || rawUnix.startsWith('/'))
    && rawUnix.length <= 256
    && (abstract ? rawUnix.indexOf('\0', 1) === -1 : !rawUnix.includes('\0'));
  return unixOk ? { port, token, unix: rawUnix } : { port, token };
}

/**
 * /__dshago/pause 与 /__dshago/resume（#82）：整进程暂停/恢复 dsh 子进程。
 *
 * 用途：更新/备份前想让引擎停一下但不想杀掉会话时，SIGSTOP 冻结、SIGCONT 继续；
 * 冻结期间上游不响应，本反代对普通请求直接 503（避免浏览器以为页面挂了）。
 */
let upstreamPaused = false;
function servePause(req, res, url) {
  if (req.method !== 'POST') {
    res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8', Allow: 'POST' });
    res.end(JSON.stringify({ ok: false, error: 'method not allowed' }));
    return;
  }
  const pid = dshChild && dshChild.pid;
  if (!pid) {
    res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'dsh child not running' }));
    return;
  }
  const pause = url.pathname === PAUSE_ROUTE;
  try {
    process.kill(pid, pause ? 'SIGSTOP' : 'SIGCONT');
    upstreamPaused = pause;
    console.log(`[start] 引擎已${pause ? '暂停' : '恢复'}（pid=${pid}）`);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: true, paused: pause, pid }));
  } catch (error) {
    res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: error.message }));
  }
}

/**
 * /__dshago/ctl/*：把控制调用转发给 App（P0-1）。
 *
 * 有 Unix socket 时走 socketPath —— 对端 uid 由 App 用 SO_PEERCRED 校验，反代本身就以 App uid
 * 运行，因此不需要把 token 交给页面；没有 socket 时退回 TCP + token（保持旧行为）。
 */
/** 读取控制面 GET 响应到内存（合并请求需要可重放；上限 1MB，超限拒绝）。 */
function fetchControlBuffered(options) {
  return new Promise((resolve, reject) => {
    const req = http.request({ ...options, agent: undefined }, (up) => {
      const chunks = [];
      let size = 0;
      up.on('data', (chunk) => {
        size += chunk.length;
        if (size > 1024 * 1024) {
          up.destroy(new Error('control response too large'));
          return;
        }
        chunks.push(chunk);
      });
      up.on('end', () => resolve({ status: up.statusCode || 502, headers: up.headers, body: Buffer.concat(chunks) }));
      up.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

function serveControlProxy(req, res, url) {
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
  const rest = url.pathname.slice(BRIDGE_CTL_ROUTE.length) || '/';
  const target = rest.startsWith('/') ? rest : `/${rest}`;
  // 只允许普通路径：挡掉绝对 URL 与协议切换，避免被当成通用代理。
  if (!/^\/[A-Za-z0-9_\-./]*$/.test(target)) {
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'bad control path' }));
    return;
  }
  const search = url.search || '';
  const headers = {
    'content-type': req.headers['content-type'] || 'application/json',
    'content-length': req.headers['content-length'] || undefined,
  };
  if (!bridge.unix) headers['x-dshago-token'] = bridge.token;
  const options = {
    method: req.method,
    path: `${target}${search}`,
    headers: Object.fromEntries(Object.entries(headers).filter(([, v]) => v !== undefined)),
  };
  if (bridge.unix) options.socketPath = bridge.unix;
  else { options.host = '127.0.0.1'; options.port = bridge.port; }

  // 只读 GET 做请求合并（#46）：同一 path+query 的在飞请求只打上游一次。
  if (req.method === 'GET') {
    const key = `${target}${search}`;
    controlSingleFlight
      .run(key, () => fetchControlBuffered(options))
      .then((result) => {
        res.writeHead(result.status, result.headers);
        res.end(result.body);
      })
      .catch((error) => {
        const body = JSON.stringify({ ok: false, error: `control upstream error: ${error.code || error.message}` });
        res.writeHead(502, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(body),
          'Cache-Control': 'no-store',
        });
        res.end(body);
      });
    return;
  }

  const upstream = http.request(options, (up) => {
    res.writeHead(up.statusCode || 502, up.headers);
    up.pipe(res);
  });
  upstream.on('error', (error) => {
    if (!res.headersSent) {
      const body = JSON.stringify({ ok: false, error: `control upstream error: ${error.code || error.message}` });
      res.writeHead(502, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store',
      });
      res.end(body);
    } else {
      res.destroy();
    }
  });
  req.pipe(upstream);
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

// ------------------------------------------------- per-session 档位（策略层，可选）
// hook.mjs 读同一份 control/session-tiers.json，按会话切 audit/deny/redact 规则集并热更新；
// 这里只负责读写这张表，不碰 cookie/上游，也不碰进程级收紧（PM/cgroup/rlimit/seccomp/preload
// 仍是 dsh 子进程 spawn 时按进程档位决定的，改这张表不会改变它们）。
//   GET    /__dshago/tier                                   → { ok, file, active, default, count, sessions }
//   POST   /__dshago/tier {"sessionId":"…","tier":"instant"} → 写入/覆盖该会话（原子写，hook ~60ms 内生效）
//   POST   /__dshago/tier {"sessionId":"…","tier":null}      → 移除该会话覆盖（回退 default / 全局档位）
//   DELETE /__dshago/tier {"sessionId":"…"} 或 ?sessionId=…  → 同上「移除」
// sessionId 校验：非空字符串、≤200 字符、不含控制字符；tier 校验：命中 MODE_TIERS 或 null。
const TIER_ROUTE = '/__dshago/tier';
const TIER_BODY_LIMIT = 4096;
const TIER_SESSION_ID_MAX = 200;

/** session-tiers.json 路径：与 hook.mjs 同目录（部署时都在 runtime 根 control/ 下）。 */
function sessionTiersFile() {
  if (process.env.DSHAGO_SESSION_TIERS_FILE) return path.resolve(process.env.DSHAGO_SESSION_TIERS_FILE);
  return path.join(CONTROL_DIR === null ? path.join(DSH_ROOT, 'control') : CONTROL_DIR, 'session-tiers.json');
}

/** 会话 id 合法性：非空、长度上限、无控制字符（sessionId 会原样进 JSON 与审计）。 */
function isValidSessionId(value) {
  return typeof value === 'string'
    && value.length > 0 && value.length <= TIER_SESSION_ID_MAX
    && !/[\u0000-\u001f\u007f]/.test(value);
}

/** 读当前表：缺文件 → 空表（首次 POST 自动建）；坏 JSON → 抛错，绝不覆盖坏文件。 */
function readSessionTiersFile() {
  const file = sessionTiersFile();
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return { file, doc: { schema: 1, default: null, sessions: {} } };
    throw error;
  }
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('root 不是 JSON 对象');
  }
  const sessions = parsed.sessions && typeof parsed.sessions === 'object' && !Array.isArray(parsed.sessions)
    ? parsed.sessions
    : {};
  // default 原样保留（未知档位由 hook 侧回退全局，不在这里销毁用户数据）。
  const fallback = typeof parsed.default === 'string' && parsed.default !== '' ? parsed.default : null;
  return { file, doc: { schema: 1, default: fallback, sessions } };
}

/** 原子写（临时文件 + rename）：hook 的 fs.watch 认 rename，读者永远看到完整 JSON。 */
function writeSessionTiersFile(doc) {
  const file = sessionTiersFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
  return file;
}

/** GET/成功响应共用的现状摘要。 */
function tierSummary(file, doc) {
  const sessions = doc.sessions ?? {};
  const count = Object.keys(sessions).length;
  return { ok: true, file, active: count > 0 || doc.default !== null, default: doc.default ?? null, count, sessions };
}

/** GET 读表；POST 写/删单条；DELETE 删单条；其它 405。 */
function serveTier(req, res, url) {
  const method = req.method;
  if (method === 'GET' || method === 'HEAD') {
    let current;
    try {
      current = readSessionTiersFile();
    } catch (error) {
      sendModeJson(res, 500, { ok: false, error: `session-tiers.json 读取失败：${error.message}` });
      return;
    }
    sendModeJson(res, 200, tierSummary(current.file, current.doc));
    return;
  }
  if (method !== 'POST' && method !== 'DELETE') {
    res.writeHead(405, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      Allow: 'GET, HEAD, POST, DELETE',
    });
    res.end(JSON.stringify({ ok: false, error: 'method not allowed' }));
    return;
  }
  const querySessionId = url.searchParams.get('sessionId');
  readRequestBody(req, TIER_BODY_LIMIT).then((text) => {
    let body;
    if (text.trim() === '') {
      body = {}; // DELETE 允许空 body；POST 空 body 会在下面的 tier 校验里 400。
    } else {
      try { body = JSON.parse(text); } catch { body = null; }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        sendModeJson(res, 400, { ok: false, error: 'body 必须是 JSON 对象 {sessionId,tier}' });
        return;
      }
    }
    const rawId = typeof body.sessionId === 'string' ? body.sessionId : (querySessionId ?? '');
    const sessionId = rawId.trim();
    if (!isValidSessionId(sessionId)) {
      sendModeJson(res, 400, {
        ok: false,
        error: `sessionId 必须是非空字符串（≤${TIER_SESSION_ID_MAX} 字符、无控制字符）`,
      });
      return;
    }
    // DELETE = 移除；POST 必须显式带 tier：合法字符串 = 设置，null = 移除。
    let remove = method === 'DELETE';
    let tier = null;
    if (!remove) {
      if (body.tier === null) {
        remove = true;
      } else if (typeof body.tier === 'string' && modeRecommendedEffort(body.tier) !== null) {
        tier = body.tier;
      } else {
        sendModeJson(res, 400, {
          ok: false,
          error: `tier 必须是 ${MODE_TIERS.map((entry) => entry.id).join(' / ')} 或 null`,
        });
        return;
      }
    }
    let current;
    try {
      current = readSessionTiersFile();
    } catch (error) {
      sendModeJson(res, 500, { ok: false, error: `session-tiers.json 解析失败，未覆盖：${error.message}` });
      return;
    }
    const sessions = { ...(current.doc.sessions ?? {}) };
    if (remove) delete sessions[sessionId];
    else sessions[sessionId] = tier;
    let file;
    try {
      file = writeSessionTiersFile({ schema: 1, default: current.doc.default ?? null, sessions });
    } catch (error) {
      console.error('per-session 档位写入失败：', error.message);
      sendModeJson(res, 500, { ok: false, error: 'write failed' });
      return;
    }
    console.log(`[tier] 会话 ${sessionId} → ${remove ? '(移除覆盖，回退 default/全局档位)' : tier}（${file}）`
      + '；策略层热更新生效，进程级收紧不变');
    sendModeJson(res, 200, {
      ok: true,
      sessionId,
      tier: remove ? null : tier,
      removed: remove,
      ...tierSummary(file, { default: current.doc.default ?? null, sessions }),
    });
  }).catch(() => {
    if (!res.headersSent) sendModeJson(res, 400, { ok: false, error: 'invalid body' });
    else if (!res.destroyed) res.destroy();
  });
}

/** 原子落盘（临时文件 + rename）：读到的永远是完整 JSON。默认保留自动开关字段。 */
function writeModeProfile(tier, options = {}) {
  const file = modeProfileFile();
  const current = readModeProfile();
  const payload = {
    schema: 1,
    tier,
    recommendedEffort: modeRecommendedEffort(tier),
    updatedAt: options.updatedAt !== undefined ? options.updatedAt : new Date().toISOString(),
    autoEnabled: typeof options.autoEnabled === 'boolean' ? options.autoEnabled : current.autoEnabled,
    autoUpdatedAt: options.autoUpdatedAt !== undefined ? options.autoUpdatedAt : current.autoUpdatedAt,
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
/** 内嵌 Linux 环境（files/linux）：状态查询 / 重置标记（下次 App 启动重解压）。 */
function linuxEnvDir() {
  return path.resolve(__dirname, '..', '..', 'linux');
}
function serveLinux(req, res) {
  const dir = linuxEnvDir();
  const marker = path.join(dir, '.ready');
  if (req.method === 'GET' || req.method === 'HEAD') {
    let ready = false; let version = null;
    try { version = fs.readFileSync(marker, 'utf8').trim(); ready = true; } catch {}
    sendModeJson(res, 200, {
      ok: true,
      ready,
      version,
      proot: fs.existsSync(path.join(dir, 'proot')),
      rootfs: fs.existsSync(path.join(dir, 'rootfs')),
      dir,
    });
    return;
  }
  if (req.method === 'POST') {
    try { fs.rmSync(marker, { force: true }); } catch {}
    sendModeJson(res, 200, { ok: true, reset: true, note: '下次启动 App 重新解压' });
    return;
  }
  sendModeJson(res, 405, { ok: false, error: 'method not allowed' });
}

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
    // 档位是**进程级**收紧（NODE_OPTIONS / PM / cgroup），只能在 dsh 子进程 spawn 时生效：
    // 这里原子落盘后，膜的规则集会热重载，但 PM/cgroup 要等下次启动（App 重启或冷启）。
    console.log(`[mode] 推理模型档位 → ${saved.tier}（推荐 ${saved.recommendedEffort}，${modeProfileFile()}）`
      + `${saved.tier === MEMBRANE_TIER ? '' : `；当前实例 tier=${MEMBRANE_TIER}，进程级收紧自下次启动生效`}`);
    sendModeJson(res, 200, { ok: true, ...saved });
  }).catch(() => {
    if (!res.headersSent) sendModeJson(res, 400, { ok: false, error: 'invalid body' });
    else if (!res.destroyed) res.destroy();
  });
}

/**
 * GET  /__dshago/mode/auto[?messageLength=&hasCodeBlock=&toolSteps=&consecutiveFailures=]
 *      → { ok, enabled, suggestedTier, reason, signals, recorded, at }
 *      公开预览：不写 profile.tier；带任一信号参数时顺带记录 lastDecision（进程内）。
 * POST /__dshago/mode/auto {"enabled":true|false}
 *      → 原子写 control/profile.json 的 autoEnabled，保留 tier/updatedAt 不变。
 */
function serveModeAuto(req, res, url) {
  if (req.method === 'GET' || req.method === 'HEAD') {
    let parsed;
    try {
      parsed = parseAutoQuerySignals(url);
    } catch (error) {
      sendModeJson(res, 400, { ok: false, error: error.message });
      return;
    }
    const decision = decideAutoTier(parsed.signals);
    const profile = readModeProfile();
    if (parsed.present) recordAutoDecision(decision, 'preview');
    sendModeJson(res, 200, {
      ok: true,
      enabled: profile.autoEnabled,
      suggestedTier: decision.tier,
      reason: parsed.present ? decision.reason : `未提供任务信号，按空信号预览：${decision.reason}`,
      signals: decision.signals,
      recorded: parsed.present,
      at: parsed.present ? AUTO_STATE.at : null,
    });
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
    let body = null;
    try { body = JSON.parse(text); } catch { body = null; }
    if (body === null || typeof body !== 'object' || Array.isArray(body)
      || typeof body.enabled !== 'boolean') {
      sendModeJson(res, 400, { ok: false, error: 'body 必须是 JSON 对象 {"enabled":true|false}' });
      return;
    }
    let saved;
    try {
      const current = readModeProfile();
      saved = writeModeProfile(current.tier, {
        autoEnabled: body.enabled,
        autoUpdatedAt: new Date().toISOString(),
        updatedAt: current.updatedAt,
      });
    } catch (error) {
      console.error('自动档位开关写入失败：', error.message);
      sendModeJson(res, 500, { ok: false, error: 'write failed' });
      return;
    }
    console.log(`[mode-auto] 自动档位 → ${saved.autoEnabled ? '开启' : '关闭'}`
      + `（${modeProfileFile()}）；当前档位 ${saved.tier}（改档位仍走 POST /__dshago/mode）`);
    sendModeJson(res, 200, {
      ok: true,
      enabled: saved.autoEnabled,
      autoEnabled: saved.autoEnabled,
      mode: saved.tier,
      updatedAt: saved.updatedAt,
      autoUpdatedAt: saved.autoUpdatedAt,
    });
  }).catch(() => {
    if (!res.headersSent) sendModeJson(res, 400, { ok: false, error: 'invalid body' });
    else if (!res.destroyed) res.destroy();
  });
}

/**
 * GET /__dshago/health：只读观测（与 metrics 一样保持开放，不要求控制票据）。
 *   mode          当前持久化档位（profile.json:tier；下次 spawn 生效）
 *   autoEnabled   自动开关
 *   lastDecision  最近一次自动判定建议的档位（未判定过为 null）
 *   reason        当前为何是这个状态 / 最近判定的原因
 */
function serveHealth(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendModeJson(res, 405, { ok: false, error: 'method not allowed' });
    return;
  }
  const profile = readModeProfile();
  let reason;
  if (!profile.autoEnabled) {
    reason = `自动档位未启用；当前使用手动档位 ${profile.tier}`;
  } else if (AUTO_STATE.lastDecision === null) {
    reason = '自动档位已启用；尚未收到任务信号（GET /__dshago/mode/auto?messageLength=… 预览）';
  } else {
    reason = AUTO_STATE.reason;
  }
  sendModeJson(res, 200, {
    ok: true,
    mode: profile.tier,
    autoEnabled: profile.autoEnabled,
    lastDecision: AUTO_STATE.lastDecision,
    reason,
    updatedAt: profile.updatedAt,
    autoUpdatedAt: profile.autoUpdatedAt,
    lastDecisionAt: AUTO_STATE.at,
  });
}

// ------------------------------------------------- 能力算子调用入口（operator）
// 同源路由（与 mode/tier/bridge 一致，不经上游 dsh、不碰 cookie、不阻塞启动）：
//   GET  /__dshago/operator/list               → { ok, count, l0, l1, domains, operators:[{id,domain,level,kind,status,impl}] }
//   POST /__dshago/operator {opId,input,budget} → 内部调 runtime.call；错误码 400(未知算子)/429(超预算)/
//                                                 403(未授权)/501(未实现)/500(失败)；日志统一 `[operator]`。
// 可选鉴权：设置 DSHAGO_OPERATOR_TOKEN 后，需 Authorization: Bearer <token>、x-dshago-operator-token 或 ?token=<token>。
// 内核懒加载（首次请求才 import control/aios-kernel.mjs），加载失败只影响本路由，不阻塞启动。
const OPERATOR_ROUTE = '/__dshago/operator';
const OPERATOR_LIST_ROUTE = '/__dshago/operator/list';
const OPERATOR_BODY_LIMIT = 64 * 1024;
const OPERATOR_TOKEN = process.env.DSHAGO_OPERATOR_TOKEN || null;

let operatorKernelPromise = null;
function loadOperatorKernel() {
  if (operatorKernelPromise === null) {
    const kernelPath = path.join(CONTROL_DIR === null ? path.join(DSH_ROOT, 'control') : CONTROL_DIR, 'aios-kernel.mjs');
    operatorKernelPromise = import(pathToFileURL(kernelPath).href).then((m) => {
      const factory = typeof m.createAiosKernel === 'function' ? m.createAiosKernel : m.createKernel;
      return factory({});
    });
  }
  return operatorKernelPromise;
}

/** runtime 结果 code → HTTP 状态码（成功/未知算子/超预算/未授权/未实现/失败）。 */
function operatorHttpStatus(code) {
  if (code === 'OPERATOR_NOT_FOUND') return 400;
  if (code === 'BUDGET_EXCEEDED') return 429;
  if (code === 'CALL_NOT_ALLOWED') return 403;
  if (code === 'NOT_IMPLEMENTED') return 501;
  if (code === 'OK') return 200;
  return 500;
}

/** 可选 token 鉴权：未配置 DSHAGO_OPERATOR_TOKEN 时一律放行（同源内部接口）。 */
function operatorTokenOk(req, url) {
  if (!OPERATOR_TOKEN) return true;
  const bearer = String(req.headers.authorization ?? '');
  if (bearer.startsWith('Bearer ') && bearer.slice(7).trim() === OPERATOR_TOKEN) return true;
  if (req.headers['x-dshago-operator-token'] === OPERATOR_TOKEN) return true;
  if (url.searchParams.get('token') === OPERATOR_TOKEN) return true;
  return false;
}

/** GET /__dshago/operator/list：列出 registry 全部算子（含 domain/level/impl）。 */
function serveOperatorList(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendModeJson(res, 405, { ok: false, error: 'method not allowed' });
    return;
  }
  loadOperatorKernel().then((kernel) => {
    const reg = kernel.registry;
    const operators = reg.entries.map((e) => ({
      id: e.id, domain: e.domain, level: e.level, kind: e.kind ?? null,
      status: e.status, impl: e.impl ?? null,
    }));
    sendModeJson(res, 200, {
      ok: true, count: operators.length, l0: reg.counts.l0, l1: reg.counts.l1,
      domains: reg.counts.domains, operators,
    });
  }).catch((error) => {
    console.error('[operator] 内核加载失败：', error.message);
    sendModeJson(res, 500, { ok: false, error: `operator kernel unavailable: ${error.message}` });
  });
}

/** POST /__dshago/operator {opId,input,budget}：校验后内部调 runtime.call。 */
function serveOperator(req, res, url) {
  if (req.method !== 'POST') {
    res.writeHead(405, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      Allow: 'POST',
    });
    res.end(JSON.stringify({ ok: false, error: 'method not allowed' }));
    return;
  }
  if (!operatorTokenOk(req, url)) {
    sendModeJson(res, 401, { ok: false, error: 'unauthorized' });
    return;
  }
  readRequestBody(req, OPERATOR_BODY_LIMIT).then((text) => {
    let body;
    try { body = JSON.parse(text); } catch { body = null; }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendModeJson(res, 400, { ok: false, error: 'body 必须是 JSON 对象 {opId,input,budget}' });
      return;
    }
    const opId = typeof body.opId === 'string' ? body.opId.trim() : '';
    if (!opId || opId.length > 200 || /[\u0000-\u001f\u007f]/.test(opId)) {
      sendModeJson(res, 400, { ok: false, error: 'opId 必须是非空字符串（≤200 字符、无控制字符）' });
      return;
    }
    const input = body.input === undefined ? {} : body.input;
    if (input !== null && typeof input !== 'object') {
      sendModeJson(res, 400, { ok: false, error: 'input 必须是对象' });
      return;
    }
    let budget = body.budget === undefined || body.budget === null ? null : body.budget;
    if (budget !== null && (typeof budget !== 'object' || Array.isArray(budget))) {
      sendModeJson(res, 400, { ok: false, error: 'budget 必须是 {maxDepth,maxCalls,tokens}' });
      return;
    }
    if (budget !== null) {
      const clean = {};
      for (const key of ['maxDepth', 'maxCalls', 'tokens']) {
        if (budget[key] === undefined || budget[key] === null) continue;
        if (!Number.isFinite(budget[key])) {
          sendModeJson(res, 400, { ok: false, error: `budget.${key} 必须是数字` });
          return;
        }
        clean[key] = budget[key];
      }
      budget = clean;
    }
    loadOperatorKernel().then((kernel) => kernel.call(opId, input, budget ? { budget } : {})).then((node) => {
      const httpStatus = operatorHttpStatus(node?.code);
      const payload = {
        ok: httpStatus === 200,
        opId,
        status: node?.status ?? 'error',
        code: node?.code ?? 'ERROR',
        result: node?.result ?? null,
        opResult: node?.opResult ?? null,
        durationMs: node?.durationMs ?? 0,
      };
      console.log(`[operator] ${opId} → ${node?.status ?? 'error'}（HTTP ${httpStatus}，${node?.durationMs ?? 0}ms）`);
      sendModeJson(res, httpStatus, payload);
    }).catch((error) => {
      console.error(`[operator] ${opId} 调用失败：`, error.message);
      sendModeJson(res, 500, { ok: false, error: `operator call failed: ${error.message}` });
    });
  }).catch(() => {
    if (!res.headersSent) sendModeJson(res, 400, { ok: false, error: 'invalid body' });
    else if (!res.destroyed) res.destroy();
  });
}

/** GET /__dshago/metrics：启动阶段打点 + 运行时指标（只读、无副作用）。 */
function serveMetrics(req, res) {
  if (req.method !== 'GET') {
    sendModeJson(res, 405, { ok: false, error: 'method_not_allowed' });
    return;
  }
  const auditPath = (MEMBRANE_ENV && MEMBRANE_ENV.MEMBRANE_LOG) ||
    path.join(DSH_HOME_DIR, 'membrane-audit.jsonl');
  let auditBytes = 0;
  try { auditBytes = fs.statSync(auditPath).size; } catch { /* 不存在 */ }
  const marks = { ...BOOT_MARKS };
  const now = Date.now();
  const boot = {};
  for (const [key, at] of Object.entries(marks)) boot[key] = at;
  boot.now = now;
  boot.elapsedMs = now - BOOT_MARKS.startAt;
  boot.dshSpawnMs = BOOT_MARKS.dshSpawnAt ? BOOT_MARKS.dshSpawnAt - BOOT_MARKS.startAt : null;
  boot.upstreamReadyMs = BOOT_MARKS.upstreamReadyAt ? BOOT_MARKS.upstreamReadyAt - BOOT_MARKS.startAt : null;
  boot.proxyListeningMs = BOOT_MARKS.proxyListeningAt ? BOOT_MARKS.proxyListeningAt - BOOT_MARKS.startAt : null;
  const memory = process.memoryUsage();
  const body = {
    ok: true,
    pid: process.pid,
    uptimeSec: Math.round(process.uptime()),
    node: process.version,
    platform: process.platform,
    ports: { dsh: ACTUAL_DSH_PORT, proxy: ACTUAL_PROXY_PORT },
    tier: MEMBRANE_TIER,
    rootState: ROOT_STATE || null,
    dsh: {
      pid: dshChild && dshChild.pid ? dshChild.pid : null,
      alive: Boolean(dshChild && dshChild.exitCode === null && !dshChild.killed),
    },
    boot,
    audit: { path: auditPath, bytes: auditBytes },
    memory: { rssMB: Math.round(memory.rss / 1048576), heapUsedMB: Math.round(memory.heapUsed / 1048576) },
  };
  sendModeJson(res, 200, body);
}

// ------------------------------------------------- 控制面票据门禁（P0-1）
// /__dshago/* 不依赖上游、却能读 App 控制令牌（bridge.json）、执行命令（operator）、
// 改会话策略（tier）。HTTP 上没有身份可用，因此要求页面带一个只有 App 知道的票据。
// metrics 是只读健康检查，保持开放；其余一律要票据（未配置票据时 gate 恒真，见 control-auth.js）。
function isControlPath(pathname) {
  if (!pathname.startsWith('/__dshago/')) return false;
  // metrics / health 是只读健康检查，保持开放；其余控制面路由仍要票据。
  return pathname !== '/__dshago/metrics' && pathname !== HEALTH_ROUTE;
}
function denyControl(req, res, url) {
  const body = JSON.stringify({ ok: false, error: 'control plane requires ticket' });
  res.writeHead(401, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
  console.warn(`[start] 控制面 401：${req.method} ${url.pathname}（缺少或错误的控制票据）`);
}

if (ctrlGate.enabled) {
  console.log('[start] 控制面票据鉴权已启用：/__dshago/* 需 X-Dshago-Ctrl 头或 ?ctrl=');
} else {
  console.warn(`[start] 控制面票据鉴权未启用（${ctrlGate.reason}）：/__dshago/* 对本机所有进程开放`);
  console.warn('[start] 收紧方法：App 启动 server 时传 --control-ticket <随机串>（或环境变量 DSHAGO_CONTROL_TICKET）');
}
if (CONTROL_TICKET_OFF) {
  console.warn('[start] DSHAGO_CONTROL_TICKET_OFF=1：控制面门禁被强制关闭（应急回退，用完请移除）');
}

// ------------------------------------------------- 控制面 v1（Wave4 平台化 MVP）
// 平台化控制面：版本化路由 + capabilities 发现 + 统一错误结构。
// 兼容策略：旧的 /__dshago/{mode,health,linux,tier,operator,flags,bridge,...} 全部保留原名，
// v1 只在 /__dshago/v1/ 前缀下新增，绝不迁移/删除旧路由，现有客户端调用行为不变。
// v1 路径走同一控制票据门禁：isControlPath 用 startsWith('/__dshago/')，天然覆盖 v1。
const V1_PREFIX = '/__dshago/v1';
const V1_CAPABILITIES_ROUTE = '/__dshago/v1/capabilities';
const V1_HEALTH_ROUTE = '/__dshago/v1/health';
const V1_MODE_ROUTE = '/__dshago/v1/mode';
const V1_ENDPOINTS = [V1_CAPABILITIES_ROUTE, V1_HEALTH_ROUTE, V1_MODE_ROUTE];

/** app/runtime 版本信息：dsh-ago 无独立 app 版本号，取部署 runtime 版本；runtime 取 Node。 */
function appVersionInfo() {
  const runtimeManifest = readJsonQuiet(path.join(__dirname, '..', 'runtime', 'manifest.json'));
  const version = process.env.DSHAGO_APP_VERSION
    || (runtimeManifest && runtimeManifest.version ? String(runtimeManifest.version) : null)
    || 'unknown';
  return { version, runtime: process.version };
}

/** v1 统一错误结构：{ok:false, error:{code,message}}（code ∈ route-not-found/method-not-allowed/bad-request）。 */
function v1Error(res, status, code, message) {
  sendModeJson(res, status, { ok: false, error: { code, message } });
}

/** GET /__dshago/v1/capabilities：平台能力发现。 */
function serveV1Capabilities(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    v1Error(res, 405, 'method-not-allowed', 'capabilities 仅支持 GET/HEAD');
    return;
  }
  sendModeJson(res, 200, {
    ok: true,
    apiVersion: 'v1',
    app: appVersionInfo(),
    capabilities: {
      mode: true,
      linux: true,
      health: true,
      tier: true,
      operator: true,
      flags: true,
      bridges: true,
      pluginInstall: true,
      endpoints: V1_ENDPOINTS,
    },
  });
}

/** GET /__dshago/v1/health：复用旧 health 逻辑（只读观测）。 */
function serveV1Health(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    v1Error(res, 405, 'method-not-allowed', 'health 仅支持 GET/HEAD');
    return;
  }
  serveHealth(req, res);
}

/** GET /__dshago/v1/mode：复用旧 mode GET（只读档位）。 */
function serveV1Mode(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    v1Error(res, 405, 'method-not-allowed', 'mode 仅支持 GET/HEAD');
    return;
  }
  serveMode(req, res);
}

proxyServer = http.createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url, `http://${HOST}:${ACTUAL_PROXY_PORT}`);
  } catch (error) {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }
  if (isControlPath(url.pathname)) {
    if (controlLimiter) {
      const verdict = controlLimiter.take(url.pathname);
      if (!verdict.ok) {
        const body = JSON.stringify({ ok: false, error: 'rate limited', retryAfterSec: verdict.retryAfterSec });
        res.writeHead(429, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(body),
          'Cache-Control': 'no-store',
          'Retry-After': String(verdict.retryAfterSec),
        });
        res.end(body);
        return;
      }
    }
  }
  if (isControlPath(url.pathname) && !ctrlGate.check(req, url)) {
    denyControl(req, res, url);
    return;
  }
  // 控制面 v1（Wave4）：统一版本化路由 + 统一错误结构，仅对 /__dshago/v1/ 前缀生效。
  if (url.pathname === V1_PREFIX || url.pathname.startsWith(`${V1_PREFIX}/`)) {
    if (url.pathname === V1_CAPABILITIES_ROUTE) { serveV1Capabilities(req, res); return; }
    if (url.pathname === V1_HEALTH_ROUTE) { serveV1Health(req, res); return; }
    if (url.pathname === V1_MODE_ROUTE) { serveV1Mode(req, res); return; }
    v1Error(res, 404, 'route-not-found', `unknown v1 route: ${url.pathname}`);
    return;
  }
  if (url.pathname === FLAGS_ROUTE) {
    const body = JSON.stringify({ ok: true, flags: featureFlags.publicView(FLAGS), ports: { proxy: ACTUAL_PROXY_PORT, dsh: ACTUAL_DSH_PORT } });
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
    res.end(body);
    return;
  }
  if (url.pathname === PAUSE_ROUTE || url.pathname === RESUME_ROUTE) {
    servePause(req, res, url);
    return;
  }
  // 控制调用转发（P0-1）：有 Unix socket 时不经 TCP、不需要 token。
  if (url.pathname === BRIDGE_CTL_ROUTE || url.pathname.startsWith(`${BRIDGE_CTL_ROUTE}/`)) {
    serveControlProxy(req, res, url);
    return;
  }
  // 推理模型档位：官方设置页选择器用同源请求读写，不依赖上游 dsh，也不碰 cookie 逻辑。
  if (url.pathname === MODE_AUTO_ROUTE) {
    serveModeAuto(req, res, url);
    return;
  }
  if (url.pathname === MODE_ROUTE) {
    serveMode(req, res);
    return;
  }
  // session 回放/导出（#68）：/__dshago/session/{markdown,export}?sessionId=...
  if (url.pathname === '/__dshago/session/markdown' || url.pathname === '/__dshago/session/export') {
    serveSession(req, res, url);
    return;
  }
  // 可观测性（#71）：启动阶段打点与运行时指标。
  if (url.pathname === HEALTH_ROUTE) {
    serveHealth(req, res);
    return;
  }
  if (url.pathname === '/__dshago/metrics') {
    serveMetrics(req, res);
    return;
  }
  // App 更新控制服务的 bridge 信息：必须在等待 dsh token 之前返回 —— 页面可能在 dsh 子进程
  // 还没起来时就要展示更新入口，这条路由不依赖上游、也不碰 cookie 逻辑。
  if (url.pathname === BRIDGE_ROUTE) {
    serveBridgeJson(req, res);
    return;
  }
  // per-session 档位表（策略层，可选）：读写 control/session-tiers.json，hook 侧热加载。
  if (url.pathname === TIER_ROUTE) {
    serveTier(req, res, url);
    return;
  }
  // 能力算子调用入口：同源路由，不经上游 dsh、不阻塞启动。
  if (url.pathname === OPERATOR_LIST_ROUTE) {
    serveOperatorList(req, res);
    return;
  }
  if (url.pathname === OPERATOR_ROUTE) {
    serveOperator(req, res, url);
    return;
  }
  if (url.pathname === LINUX_ROUTE) {
    serveLinux(req, res);
    return;
  }
  // 引擎被显式暂停时，普通请求直接 503（#82），不要让浏览器干等。
  if (upstreamPaused) {
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '5' });
    res.end('engine paused\n');
    return;
  }

  // 熔断打开时直接 503，不必等握手超时（#74）；控制面路由在上面已经处理完。
  if (upstreamBreaker && url.pathname.startsWith('/__dshago/') === false) {
    if (!upstreamBreaker.allow()) {
      const retry = upstreamBreaker.retryAfterSec();
      res.writeHead(503, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Retry-After': String(retry),
        'Cache-Control': 'no-store',
      });
      res.end(`upstream unavailable (circuit open), retry in ${retry}s\n`);
      return;
    }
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
      proxy.ws(req, socket, head, { target: `http://${webHost}:${ACTUAL_DSH_PORT}` });
    })
    .catch(() => { if (!socket.destroyed) socket.destroy(); });
});
function onProxyListening() {
  const actual = proxyServer.address()?.port ?? PROXY_PORT;
  ACTUAL_PROXY_PORT = actual;
  PROXY_AUTHORITY = `127.0.0.1:${actual}`;
  BOOT_MARKS.proxyListeningAt = Date.now();
  BOOT_MARKS.proxyPort = actual;
  // 端口发现文件：App 读它拼 WebView URL / 做健康检查，不再假设 8080。
  try {
    const stateDir = process.env.DSH_STATE || DSH_ROOT;
    fs.writeFileSync(path.join(stateDir, 'proxy-port.json'),
      JSON.stringify({ port: actual, pid: process.pid, at: Date.now() }));
  } catch (error) {
    console.warn(`[start] 写 proxy-port.json 失败：${error.message}`);
  }
  console.log(`反向代理已监听 http://${HOST}:${actual}${PROXY_PORT === 0 ? '（系统分配）' : ''}`);
}
proxyServer.on('error', (error) => {
  if (error && error.code === 'EADDRINUSE' && String(process.env.DSHAGO_PORT_AUTO ?? '') === '1') {
    console.warn(`[start] 端口 ${PROXY_PORT} 被占用，改为系统分配端口重试`);
    proxyServer.listen(0, HOST);
    return;
  }
  console.error(`[start] 反向代理监听失败：${error && error.message}`);
  shutdown(1);
});
// 用 once('listening') 而不是 listen 的回调：EADDRINUSE 重试时回调会被保留，
// 成功后会触发两次（真机上日志里出现过两条“已监听”）。
proxyServer.once('listening', onProxyListening);
proxyServer.listen(PROXY_PORT, HOST);

function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (proxyServer) proxyServer.close();
  try { upstreamAgent.destroy(); } catch { /* ignore */ }
  if (proxy) proxy.close();
  if (dshChild && !dshChild.killed) dshChild.kill('SIGTERM');
  // FUSE 视图：先 SIGTERM 守护进程（其信号处理器会 umount2(MNT_DETACH)），再兜底 umount。
  if (fuseChild && !fuseChild.killed) {
    fuseChild.kill('SIGTERM');
    if (FUSE.on && FUSE.policy?.mount) {
      try { spawnSync('umount', ['-l', FUSE.policy.mount], { timeout: 2000 }); } catch { /* 已卸载则忽略 */ }
    }
  }
  setTimeout(() => process.exit(exitCode), 500).unref();
}
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
