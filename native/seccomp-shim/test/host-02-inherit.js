/*
 * host-02-inherit.js — 证明过滤器由子进程继承，并且跨 execve 依然有效。
 *
 * 父进程装「禁 rename/renameat/renameat2 + ptrace + mount」 →
 *   父进程自己 renameSync 应 EACCES；
 *   spawn 一个 node 子进程（execve 不被禁，所以能启动）→
 *   子进程读自己的 /proc/self/status 应看到 Seccomp: 2，
 *   且子进程里的 renameSync 同样 EACCES（说明不是父进程假象）。
 *
 * 跑法: /opt/node26/bin/node test/host-02-inherit.js
 */
'use strict';

const fs = require('fs');
const cp = require('child_process');
const path = require('path');

const shim = require(path.join(__dirname, '..', 'build', 'seccomp_shim.node'));

/* arm64 没有 rename 这个 syscall（只有 renameat/renameat2），用 rename 会被
   默认的 onUnknownSyscall="error" 拒掉，所以这里只用本架构真实存在的名字。 */
const deny = ['ptrace', 'mount', 'renameat', 'renameat2'];

console.log('== host-02: filter inheritance across fork + execve ==');
console.log(`parent pid=${process.pid} before: ${fs.readFileSync('/proc/self/status', 'utf8').match(/Seccomp:[^\n]*/)[0]}`);

const info = shim.installSeccomp({ denySyscalls: deny, syscallPath: 'raw', errnoName: 'EACCES' });
console.log(`installed: path=${info.syscallPath} rules=${info.appliedRules.map((r) => r.name).join(',')} mode=${info.seccompModeViaRaw}`);

let parentRenameErr = null;
try {
  fs.renameSync('/tmp/seccomp-shim-parent-noop-a', '/tmp/seccomp-shim-parent-noop-b');
} catch (e) {
  parentRenameErr = { code: e.code, errno: e.errno, message: e.message };
}
console.log(`[parent] fs.renameSync -> ${JSON.stringify(parentRenameErr)}`);

console.log('\n[parent] spawn node child (execve 未被 deny，所以子进程应能启动):');
const r = cp.spawnSync(process.execPath, [path.join(__dirname, 'host-02-child-status.js')], {
  encoding: 'utf8',
  timeout: 15000,
});
console.log(`  status=${r.status} signal=${r.signal} error=${r.error ? `${r.error.code}: ${r.error.message}` : 'null'}`);
process.stdout.write(
  (r.stdout || '')
    .split('\n')
    .filter(Boolean)
    .map((l) => `  | ${l}\n`)
    .join('')
);
if (r.stderr) console.log(`  stderr: ${r.stderr.trim().split('\n').slice(0, 5).join(' / ')}`);

console.log('\n== 结论 ==');
console.log(`  parent rename blocked: ${parentRenameErr && parentRenameErr.code === 'EACCES'}`);
console.log(`  child  spawn ok:       ${r.status === 0}`);
console.log(`  child stderr empty:    ${!r.stderr || r.stderr.trim() === ''}`);
