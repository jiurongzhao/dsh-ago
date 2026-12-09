/*
 * host-02-child-status.js — 被 host-02 父进程 spawn 出来的子进程。
 * 子进程要证明三件事：
 *   1. 过滤器跨 fork + execve 继承（Seccomp: 2，Seccomp_filters >= 1）
 *   2. deny 行为在子进程里依然生效（rename 系列被拒 EACCES）
 *   3. 非 deny 的普通 syscall 正常（能读 /proc/self/status）
 */
'use strict';

const fs = require('fs');
const path = require('path');
const shim = require(path.join(__dirname, '..', 'build', 'seccomp_shim.node'));

const lines = fs
  .readFileSync('/proc/self/status', 'utf8')
  .split('\n')
  .filter((l) => /^(Seccomp|Seccomp_filters|NoNewPrivs):/.test(l))
  .join(' | ');

console.log(`[child pid=${process.pid}] /proc/self/status: ${lines}`);
console.log(`[child] getSeccompStatus: ${JSON.stringify(shim.getSeccompStatus())}`);

let renameErr = null;
try {
  fs.renameSync('/tmp/seccomp-shim-child-noop-a', '/tmp/seccomp-shim-child-noop-b');
} catch (e) {
  renameErr = { code: e.code, errno: e.errno, syscall: e.syscall, message: e.message };
}
console.log(`[child] fs.renameSync -> ${JSON.stringify(renameErr)}`);

const readOk = fs.readFileSync('/proc/self/status', 'utf8').length;
console.log(`[child] fs.readFileSync ok (${readOk} bytes) — 非 deny syscall 未被影响`);
console.log(`[child] VERDICT seccomp_mode=${shim.getSeccompStatus().viaRaw.seccompMode} rename_blocked=${renameErr !== null && renameErr.code === 'EACCES'}`);
