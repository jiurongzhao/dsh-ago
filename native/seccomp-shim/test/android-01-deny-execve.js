/*
 * android-01-deny-execve.js — 真机/真内核实测：bionic node (Termux 26.14.0, arm64) 加载
 * 交叉编译出来的 android-arm64 addon。
 *
 * 跑法（必须用 Android 侧绝对路径 + Android 的 linker）：
 *   A=/data/user/0/org.cortex.terminal/files/cortex/home/sfghhb/work/dsh-ago
 *   env -u LD_LIBRARY_PATH -u LD_PRELOAD /system/bin/linker64 \
 *     /data/user/0/org.cortex.terminal/files/cortex/home/sfghhb/work/dsh-ago/server/prebuilt/bionic-node/bin/node \
 *     $A/native/seccomp-shim/test/android-01-deny-execve.js
 *
 * 脚本内全部用 __dirname 相对定位，所以同一份代码在 glibc 容器和 Android 视图下都能跑。
 */
'use strict';

const fs = require('fs');
const cp = require('child_process');
const path = require('path');

const ADDON = path.join(__dirname, '..', 'build', 'android-arm64', 'seccomp_shim.node');
const shim = require(ADDON);

const EXEC_TARGET = '/system/bin/ls';
const EXEC_ARGS = ['/system'];

function status() {
  return fs
    .readFileSync('/proc/self/status', 'utf8')
    .split('\n')
    .filter((l) => /^(Seccomp|Seccomp_filters|NoNewPrivs):/.test(l))
    .map((l) => l.trim())
    .join(' | ');
}

function trySpawn(label) {
  const r = cp.spawnSync(EXEC_TARGET, EXEC_ARGS, { encoding: 'utf8', timeout: 5000 });
  console.log(`  ${label}: status=${r.status} signal=${r.signal}`);
  console.log(
    `  ${label}: error=${JSON.stringify(
      r.error ? { code: r.error.code, errno: r.error.errno, syscall: r.error.syscall, message: r.error.message } : null
    )}`
  );
  console.log(`  ${label}: stdout=${JSON.stringify((r.stdout || '').trim().slice(0, 50))}`);
  return r;
}

console.log('== android-01: bionic node + cross-compiled addon ==');
console.log(`execPath: ${process.execPath}`);
console.log(`node:     ${process.version} arch=${process.arch} platform=${process.platform}`);
console.log(`addon:    ${ADDON}`);
console.log(`exports:  ${Object.keys(shim).join(', ')}`);
console.log(`before:   ${status()}`);
console.log(`status(): ${JSON.stringify(shim.getSeccompStatus())}`);

console.log(`\n[A] baseline spawn(${EXEC_TARGET}) before filter:`);
const base = trySpawn('baseline');

console.log('\n[B] installSeccomp(deny execve/execveat), syscallPath="prctl"（bionic libc 的真实 prctl）:');
let install = null;
let prctlErr = null;
try {
  install = shim.installSeccomp({
    denySyscalls: ['execve', 'execveat'],
    syscallPath: 'prctl',
    errnoName: 'EACCES',
  });
} catch (e) {
  prctlErr = e.message;
}
console.log(`  ${install ? `ok path=${install.syscallPath} mode=${install.seccompModeViaRaw}` : `threw: ${prctlErr}`}`);
console.log(`  after: ${status()}`);

if (!install) {
  console.log('\n[B2] fallback: syscallPath="raw":');
  try {
    install = shim.installSeccomp({
      denySyscalls: ['execve', 'execveat'],
      syscallPath: 'raw',
      errnoName: 'EACCES',
    });
    console.log(`  ok path=${install.syscallPath} mode=${install.seccompModeViaRaw}`);
  } catch (e) {
    console.log(`  threw: ${e.message}`);
  }
  console.log(`  after: ${status()}`);
}

console.log('\n[C] spawn after filter installed:');
const blocked = trySpawn('blocked');

console.log('\n[D] 非目标 syscall 仍可用:');
try {
  console.log(`  fs.readFileSync('/proc/self/status') ok (${fs.readFileSync('/proc/self/status', 'utf8').length} bytes)`);
} catch (e) {
  console.log(`  fs.readFileSync threw: ${e.message}`);
}

console.log('\n== 结论 ==');
console.log(`  bionic 默认 prctl 路径可用: ${!prctlErr}`);
console.log(`  install path used:         ${install && install.syscallPath}`);
console.log(`  baseline spawn ok:         ${base.error == null}`);
console.log(`  blocked spawn:             ${blocked.error && blocked.error.code} errno=${blocked.error && blocked.error.errno}`);
console.log(`  seccomp mode (raw truth):  ${install && install.seccompModeViaRaw}`);
