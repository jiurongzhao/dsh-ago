// server/test/update-check.test.mjs
//
// server/start.js 里 checkUpdates() 的自检：纯 node（只用内置模块），自带断言。
//
//   node server/test/update-check.test.mjs      # 退出码 0 = 全过，1 = 有失败
//
// 做法：用 `DSH_UPDATE_CHECK_ONLY=1` 让 start.js 只跑一次更新检查就退出（不启动
// dsh 子进程/反代/PTY、不占端口），再用假环境驱动真实的 checkUpdates()：
//   - 假 registry：本地 http server 返回固定 registry 文档（另有一个「只连不答」的假 server）
//   - 假 vendor  ：临时目录 + package.json（含 version / engines.node）
//   - 假 tsu     ：临时 bin 目录里放一个可执行 `tsu`，打印固定的 dumpsys webviewupdate
//   - 假 manifest：临时 kernel/manifest.json（用 DSH_KERNEL_MANIFEST 指过去）
// 这样跑的是生产代码本身，只有「外部世界」是假的。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..');
const START_JS = path.join(SERVER, 'start.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-update-check-'));

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
}
async function scenario(name, fn) {
  try { await fn(); } catch (error) { check(`${name}（未捕获异常）`, false, error?.stack ?? String(error)); }
}

// ------------------------------------------------------------------ 假环境构件

/** 假 kernel/manifest.json。 */
function makeManifest({ version = '153.0.8010.37', pkg = 'org.cromite.cromite' } = {}) {
  const dir = fs.mkdtempSync(path.join(TMP, 'kernel-'));
  const file = path.join(dir, 'manifest.json');
  fs.writeFileSync(file, JSON.stringify({ schema: 1, version, package: pkg }, null, 2));
  return file;
}

/** 假 vendor（`<dir>/package.json`）；withPackage=false 表示 vendor 缺失 package.json。 */
function makeVendor({ version = '0.2.3-alpha.3', engines = '^24.22.3 || >=26.13.1', withPackage = true } = {}) {
  const dir = fs.mkdtempSync(path.join(TMP, 'vendor-'));
  if (withPackage) {
    const pkg = { name: '@deepseek-ai/dsh', version };
    if (engines) pkg.engines = { node: engines };
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2));
  }
  return dir;
}

/** 真机 dumpsys webviewupdate 的实测片段。 */
const DUMP_TEXT = [
  'Current WebView Update Service state',
  '  Fallback logic enabled: false',
  '  Multiprocess enabled: true',
  '  Current WebView package (name, version): (com.android.webview, 125.0.6422.165)',
  '  Minimum targetSdkVersion: 29',
  '  WebView packages:',
  '    Valid package com.android.webview (versionName: 125.0.6422.165, versionCode: 642216501, targetSdkVersion: 34) is  installed/enabled for all users',
  '    com.google.android.webview is NOT installed.',
].join('\n');
/** manifest 里的包名 org.cromite.cromite 已装（且比 com.android.webview 更新）的假 dumpsys。 */
const DUMP_TEXT_CROMITE = DUMP_TEXT
  .replace('Current WebView package (name, version): (com.android.webview, 125.0.6422.165)',
    'Current WebView package (name, version): (org.cromite.cromite, 153.0.8010.37)')
  .replace('    com.google.android.webview is NOT installed.',
    '    Valid package org.cromite.cromite (versionName: 153.0.8010.37, versionCode: 8010037, targetSdkVersion: 34) is  installed/enabled for all users');

/** 假 tsu：放在临时 bin 目录里，靠 PATH 前置生效。exit!=0 用来模拟「本机没有 root/读不到」。 */
function makeFakeTsu({ output = DUMP_TEXT, exit = 0 } = {}) {
  const dir = fs.mkdtempSync(path.join(TMP, 'bin-'));
  const file = path.join(dir, 'tsu');
  fs.writeFileSync(file, `#!/bin/sh\ncat <<'DUMP_EOF'\n${output}\nDUMP_EOF\nexit ${exit}\n`);
  fs.chmodSync(file, 0o755);
  return dir;
}

/** 假 registry：本地 http server；handler 决定正常返回还是挂住不答。 */
const REGISTRY_DOC = {
  'dist-tags': { latest: '0.2.2-rc.5', alpha: '0.2.3-alpha.4' },
  versions: { '0.2.3-alpha.3': {}, '0.2.3-alpha.4': {}, '0.2.2-rc.5': {} },
};
const ANSWER = (req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(REGISTRY_DOC));
};
const HANG = () => { /* 收下连接但不响应：触发 checkUpdates 的 5s 超时 */ };

function startRegistry(handler) {
  const sockets = new Set();
  const server = http.createServer(handler);
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      url: `http://127.0.0.1:${server.address().port}/@deepseek-ai%2Fdsh`,
      close: () => {
        for (const socket of sockets) socket.destroy();
        return new Promise((done) => server.close(done));
      },
    }));
  });
}

/** 跑一次真实的 start.js（自检模式），返回退出码 / 耗时 / 输出。 */
function runCheck({ vendor, registry, state, tsu, manifest, extraEnv = {} }) {
  const env = {
    ...process.env,
    DSH_UPDATE_CHECK_ONLY: '1',
    DSH_STATE: state,
    DSH_VENDOR: vendor,
    DSH_REGISTRY: registry,
    DSH_KERNEL_MANIFEST: manifest,
    PATH: `${tsu}:${process.env.PATH}`,
    ...extraEnv,
  };
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [START_JS], { cwd: SERVER, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { out += chunk; });
    const guard = setTimeout(() => child.kill('SIGKILL'), 20000);
    child.on('exit', (code, signal) => {
      clearTimeout(guard);
      resolve({ code, signal, ms: Date.now() - started, out });
    });
  });
}

function freshState() {
  const dir = fs.mkdtempSync(path.join(TMP, 'state-'));
  return { dir, file: path.join(dir, 'update-check.json') };
}
const readState = (file) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null);

// ------------------------------------------------------------------ 场景 1：全部正常

await scenario('场景 1 全部正常', async () => {
  const { dir: state, file } = freshState();
  const registry = await startRegistry(ANSWER);
  try {
    const run = await runCheck({
      vendor: makeVendor(),
      registry: registry.url,
      state,
      tsu: makeFakeTsu(),
      manifest: makeManifest(),
    });
    check('正常：退出码 0', run.code === 0, `code=${run.code} signal=${run.signal}`);
    const doc = readState(file);
    check('正常：写出 update-check.json', doc !== null);
    if (!doc) return;
    check('正常：dsh current', doc.current === '0.2.3-alpha.3', String(doc.current));
    check('正常：dsh latest', doc.latest === '0.2.2-rc.5', String(doc.latest));
    check('正常：dsh alpha', doc.alpha === '0.2.3-alpha.4', String(doc.alpha));
    check('正常：dsh maxVersion', doc.maxVersion === '0.2.3-alpha.4', String(doc.maxVersion));
    check('正常：dsh needsUpdate', doc.needsUpdate === true, String(doc.needsUpdate));
    check('正常：node.current = 进程 node 版本', doc.node?.current === process.version, String(doc.node?.current));
    check('正常：node.required = vendor engines.node',
      doc.node?.required === '^24.22.3 || >=26.13.1', String(doc.node?.required));
    // engines 范围是否满足取决于跑测试的 node（24.11 / 26.14 结论不同），这里只断言类型与计算口径
    check('正常：node.needsUpdate 是布尔', typeof doc.node?.needsUpdate === 'boolean', String(doc.node?.needsUpdate));
    check('正常：kernel.installed 取 dumpsys', doc.kernel?.installed === '125.0.6422.165', String(doc.kernel?.installed));
    check('正常：kernel.latest 取 manifest', doc.kernel?.latest === '153.0.8010.37', String(doc.kernel?.latest));
    check('正常：kernel.needsUpdate（125 < 153）', doc.kernel?.needsUpdate === true, String(doc.kernel?.needsUpdate));
    check('正常：error 为 null', doc.error === null, String(doc.error));
    check('正常：checkedAt 可解析', !Number.isNaN(Date.parse(doc.checkedAt)), String(doc.checkedAt));
  } finally { await registry.close(); }
});

// ------------------------------------------------------------------ 场景 2：registry 超时

await scenario('场景 2 registry 超时', async () => {
  const { dir: state, file } = freshState();
  const registry = await startRegistry(HANG);
  try {
    const run = await runCheck({
      vendor: makeVendor(),
      registry: registry.url,
      state,
      tsu: makeFakeTsu(),
      manifest: makeManifest(),
    });
    check('超时：退出码 0（降级不抛错）', run.code === 0, `code=${run.code} signal=${run.signal}`);
    check('超时：确实等到 5s 超时', run.ms >= 4000 && run.ms < 12000, `${run.ms}ms`);
    const doc = readState(file);
    check('超时：仍然写出状态文件', doc !== null);
    if (!doc) return;
    check('超时：latest 降级为 null', doc.latest === null, String(doc.latest));
    check('超时：alpha 降级为 null', doc.alpha === null, String(doc.alpha));
    check('超时：maxVersion 降级为 null', doc.maxVersion === null, String(doc.maxVersion));
    check('超时：needsUpdate=false', doc.needsUpdate === false, String(doc.needsUpdate));
    check('超时：error 说明原因', typeof doc.error === 'string' && doc.error.includes('超时'), String(doc.error));
    check('超时：node 字段不受影响', doc.node?.required === '^24.22.3 || >=26.13.1', String(doc.node?.required));
    check('超时：kernel 字段不受影响', doc.kernel?.latest === '153.0.8010.37', String(doc.kernel?.latest));
    check('超时：日志给出降级提示', run.out.includes('registry 超时'), run.out.trim().split('\n').pop() ?? '');
  } finally { await registry.close(); }
});

// ------------------------------------------------------------------ 场景 3：vendor 缺失

await scenario('场景 3 vendor 缺失', async () => {
  const { dir: state, file } = freshState();
  const registry = await startRegistry(ANSWER);
  try {
    const run = await runCheck({
      vendor: makeVendor({ withPackage: false }),
      registry: registry.url,
      state,
      tsu: makeFakeTsu(),
      manifest: makeManifest(),
    });
    check('vendor 缺失：退出码 0', run.code === 0, `code=${run.code} signal=${run.signal}`);
    const doc = readState(file);
    check('vendor 缺失：仍然写出状态文件', doc !== null);
    if (!doc) return;
    check('vendor 缺失：current 为 null', doc.current === null, String(doc.current));
    check('vendor 缺失：node.required 为 null', doc.node?.required === null, String(doc.node?.required));
    check('vendor 缺失：node.current 仍可用', doc.node?.current === process.version, String(doc.node?.current));
    check('vendor 缺失：node.needsUpdate=false', doc.node?.needsUpdate === false, String(doc.node?.needsUpdate));
    check('vendor 缺失：dsh needsUpdate=false', doc.needsUpdate === false, String(doc.needsUpdate));
    check('vendor 缺失：kernel 仍可用', doc.kernel?.installed === '125.0.6422.165', String(doc.kernel?.installed));
  } finally { await registry.close(); }
});

// ---------------------------- 场景 4（附加）：manifest 包名已装 → 读该包
// ---------------------------- 场景 5（附加）：engines 不满足 → node.needsUpdate=true
// ---------------------------- 场景 6（附加）：tsu 失败 → kernel.installed=null
// ---------------------------- 场景 7（附加）：DSH_UPDATE_CHECK=off → 不写文件

await scenario('场景 4 manifest 包名已装', async () => {
  const { dir: state, file } = freshState();
  const registry = await startRegistry(ANSWER);
  try {
    const run = await runCheck({
      vendor: makeVendor(),
      registry: registry.url,
      state,
      tsu: makeFakeTsu({ output: DUMP_TEXT_CROMITE }),
      manifest: makeManifest(),
    });
    const doc = readState(file);
    check('priority：退出码 0', run.code === 0, `code=${run.code}`);
    check('priority：installed 取 manifest 包（org.cromite.cromite）',
      doc?.kernel?.installed === '153.0.8010.37', String(doc?.kernel?.installed));
    check('priority：已是最新 → kernel.needsUpdate=false', doc?.kernel?.needsUpdate === false, String(doc?.kernel?.needsUpdate));
  } finally { await registry.close(); }
});

await scenario('场景 5 engines 不满足', async () => {
  const { dir: state, file } = freshState();
  const registry = await startRegistry(ANSWER);
  try {
    const run = await runCheck({
      vendor: makeVendor({ engines: '>=99.0.0' }),
      registry: registry.url,
      state,
      tsu: makeFakeTsu(),
      manifest: makeManifest(),
    });
    const doc = readState(file);
    check('engines：退出码 0', run.code === 0, `code=${run.code}`);
    check('engines：required 原样记录', doc?.node?.required === '>=99.0.0', String(doc?.node?.required));
    check('engines：node.needsUpdate=true', doc?.node?.needsUpdate === true, String(doc?.node?.needsUpdate));
  } finally { await registry.close(); }
});

await scenario('场景 6 tsu 失败', async () => {
  const { dir: state, file } = freshState();
  const registry = await startRegistry(ANSWER);
  try {
    const run = await runCheck({
      vendor: makeVendor(),
      registry: registry.url,
      state,
      tsu: makeFakeTsu({ exit: 1 }),
      manifest: makeManifest(),
    });
    const doc = readState(file);
    check('tsu 失败：退出码 0', run.code === 0, `code=${run.code} signal=${run.signal}`);
    check('tsu 失败：kernel.installed=null', doc?.kernel?.installed === null, String(doc?.kernel?.installed));
    check('tsu 失败：kernel.latest 仍可读', doc?.kernel?.latest === '153.0.8010.37', String(doc?.kernel?.latest));
    check('tsu 失败：kernel.needsUpdate=false', doc?.kernel?.needsUpdate === false, String(doc?.kernel?.needsUpdate));
  } finally { await registry.close(); }
});

await scenario('场景 7 DSH_UPDATE_CHECK=off', async () => {
  const { dir: state, file } = freshState();
  const registry = await startRegistry(ANSWER);
  try {
    const run = await runCheck({
      vendor: makeVendor(),
      registry: registry.url,
      state,
      tsu: makeFakeTsu(),
      manifest: makeManifest(),
      extraEnv: { DSH_UPDATE_CHECK: 'off' },
    });
    check('off：退出码 0', run.code === 0, `code=${run.code}`);
    check('off：不写状态文件', !fs.existsSync(file));
    check('off：不打更新日志', !run.out.includes('[update-check]'), run.out.trim());
  } finally { await registry.close(); }
});

// ------------------------------------------------------------------ 汇总

fs.rmSync(TMP, { recursive: true, force: true });
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) console.log(`失败：${failed.map((r) => r.name).join('；')}`);
process.exit(failed.length === 0 ? 0 : 1);
