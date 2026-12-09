/*
 * android-02-inherit.js — bionic node（真机/真内核）上验证过滤器跨 fork+execve 继承。
 *
 * 跑法:
 *   A=/data/user/0/org.cortex.terminal/files/cortex/home/sfghhb/work/dsh-ago
 *   env -u LD_LIBRARY_PATH -u LD_PRELOAD /system/bin/linker64 \
 *     $A/server/prebuilt/bionic-node/bin/node $A/native/seccomp-shim/test/android-02-inherit.js
 *
 * 注意 bionic node 的 process.execPath 是 /apex/com.android.runtime/bin/linker64，
 * 直接 spawn(process.execPath) 是错的，必须显式 spawn linker64 + node 二进制。
 */
'use strict';

const fs = require('fs');
const cp = require('child_process');
const path = require('path');

const shim = require(path.join(__dirname, '..', 'build', 'android-arm64', 'seccomp_shim.node'));
const BIONIC_NODE = path.join(__dirname, '..', '..', '..', 'server', 'prebuilt', 'bionic-node', 'bin', 'node');
const LINKER = '/system/bin/linker64';

console.log('== android-02: filter inheritance across fork + execve (bionic node) ==');
console.log(`bionic node binary: ${BIONIC_NODE}`);
console.log(`linker:             ${LINKER}`);
console.log(`parent before:      ${fs.readFileSync('/proc/self/status', 'utf8').match(/Seccomp:[^\n]*/)[0].trim()}`);

const info = shim.installSeccomp({
  denySyscalls: ['ptrace', 'mount', 'renameat', 'renameat2'],
  syscallPath: 'prctl',
  errnoName: 'EACCES',
});
console.log(`installed: path=${info.syscallPath} rules=${info.appliedRules.map((r) => r.name).join(',')} mode=${info.seccompModeViaLibc}`);
console.log(`parent after:       ${fs.readFileSync('/proc/self/status', 'utf8').match(/Seccomp:[^\n]*/)[0].trim()}`);

let parentRenameErr = null;
try {
  fs.renameSync('/data/local/tmp/seccomp-shim-parent-a', '/data/local/tmp/seccomp-shim-parent-b');
} catch (e) {
  parentRenameErr = { code: e.code, errno: e.errno, message: e.message };
}
console.log(`[parent] fs.renameSync -> ${JSON.stringify(parentRenameErr)}`);

console.log('\n[parent] spawn bionic node child (execve 未被 deny):');
const r = cp.spawnSync(LINKER, [BIONIC_NODE, path.join(__dirname, 'android-02-child-status.js')], {
  encoding: 'utf8',
  timeout: 20000,
});
console.log(`  status=${r.status} signal=${r.signal} error=${r.error ? `${r.error.code}: ${r.error.message}` : 'null'}`);
fs.writeSync(1, (r.stdout || '').split('\n').filter(Boolean).map((l) => `  | ${l}\n`).join(''));
if (r.stderr) console.log(`  stderr: ${r.stderr.trim().split('\n').slice(0, 4).join(' / ')}`);

console.log('\n== 结论 ==');
console.log(`  parent rename blocked: ${parentRenameErr && parentRenameErr.code === 'EACCES'}`);
console.log(`  child spawn ok:        ${r.status === 0}`);
