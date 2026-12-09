/*
 * host-01-deny-execve.js — 本机（glibc node，aarch64，同一内核）阻断实测。
 *
 * 真实对比三条路径：
 *   A. 安装前 baseline: spawn('ls') 正常
 *   B. 默认 syscallPath="prctl": 在 Cortex 容器里被 libcortex-hook.so 拦下（应失败）
 *   C. syscallPath="raw": 绕过 hook 真正装进内核 → spawn('ls') 必须 EACCES
 * 跑法: /opt/node26/bin/node test/host-01-deny-execve.js
 */
'use strict';

const fs = require('fs');
const cp = require('child_process');
const path = require('path');

const ADDON = path.join(__dirname, '..', 'build', 'seccomp_shim.node');
const shim = require(ADDON);

function seccompLines() {
  return fs
    .readFileSync('/proc/self/status', 'utf8')
    .split('\n')
    .filter((l) => /^(Seccomp|Seccomp_filters|NoNewPrivs):/.test(l))
    .join(' | ');
}

function trySpawnLa(label, cmd, args) {
  const r = cp.spawnSync(cmd, args, { encoding: 'utf8', timeout: 5000 });
  const err = r.error
    ? { code: r.error.code, errno: r.error.errno, syscall: r.error.syscall, message: r.error.message }
    : null;
  console.log(`  ${label}: status=${r.status} signal=${r.signal} stdout=${JSON.stringify((r.stdout || '').trim().slice(0, 40))}`);
  console.log(`  ${label}: error=${JSON.stringify(err)} stderr=${JSON.stringify((r.stderr || '').trim())}`);
  return r;
}

console.log('== host-01: static seccomp filter, deny execve/execveat ==');
console.log(`node: ${process.execPath} ${process.version} arch=${process.arch}`);
console.log(`addon: ${ADDON}`);
console.log(`exports: ${Object.keys(shim).join(', ')}`);
console.log(`status(before): ${seccompLines()}`);
console.log(`getSeccompStatus(before): ${JSON.stringify(shim.getSeccompStatus())}`);
console.log(`syscallNumberFor(execve)=${shim.syscallNumberFor('execve')} execveat=${shim.syscallNumberFor('execveat')} openat=${shim.syscallNumberFor('openat')}`);

console.log('\n[A] baseline spawn("ls") before filter:');
const base = trySpawnLa('baseline', 'ls', ['/']);

console.log('\n[B] installSeccomp(deny execve/execveat) with default syscallPath="prctl":');
try {
  const r = shim.installSeccomp({ denySyscalls: ['execve', 'execveat'] });
  console.log(`  unexpected success: ${JSON.stringify(r)}`);
} catch (e) {
  console.log(`  threw: ${e.code || ''} ${e.message}`);
}
console.log(`  status(after prctl attempt): ${seccompLines()}`);

console.log('\n[C] installSeccomp(deny execve/execveat) with syscallPath="raw":');
let install = null;
try {
  install = shim.installSeccomp({
    denySyscalls: ['execve', 'execveat'],
    syscallPath: 'raw',
    errnoName: 'EACCES',
  });
  console.log(`  ok: ${JSON.stringify(install, null, 2)}`);
} catch (e) {
  console.log(`  threw: ${e.code || ''} ${e.message}`);
}
console.log(`  status(after raw install): ${seccompLines()}`);
console.log(`  getSeccompStatus(after raw install): ${JSON.stringify(shim.getSeccompStatus())}`);

console.log('\n[D] spawn("ls") after filter installed:');
const blocked = trySpawnLa('blocked', 'ls', ['/']);

console.log('\n[E] 非目标 syscall 仍应可用（读 /proc/self/status）：');
try {
  const n = fs.readFileSync('/proc/self/status', 'utf8').length;
  console.log(`  fs.readFileSync('/proc/self/status') ok, ${n} bytes`);
} catch (e) {
  console.log(`  fs.readFileSync threw: ${e.message}`);
}
try {
  const out = cp.execFileSync('ls', ['/'], { encoding: 'utf8' });
  console.log(`  execFileSync unexpected success: ${JSON.stringify(out.slice(0, 30))}`);
} catch (e) {
  console.log(`  execFileSync threw: code=${e.code} errno=${e.errno} message=${e.message}`);
}

console.log('\n== 结论 ==');
console.log(`  baseline spawn ok:        ${base.error === undefined || base.error === null}`);
console.log(`  blocked spawn error code: ${blocked.error && blocked.error.code} errno=${blocked.error && blocked.error.errno}`);
console.log(`  install path used:        ${install && install.syscallPath}`);
console.log(`  seccomp mode after:       libc=${install && install.seccompModeViaLibc} raw=${install && install.seccompModeViaRaw}`);
