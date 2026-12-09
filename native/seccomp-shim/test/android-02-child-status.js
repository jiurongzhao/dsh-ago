/*
 * android-02-child-status.js — 被 android-02 父进程 spawn 出来的 bionic node 子进程。
 * 证明过滤器跨 fork + execve 继承：子进程自己读 /proc/self/status 应看到 Seccomp: 2，
 * 且子进程里的 rename 同样 EACCES。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const shim = require(path.join(__dirname, '..', 'build', 'android-arm64', 'seccomp_shim.node'));

const lines = fs
  .readFileSync('/proc/self/status', 'utf8')
  .split('\n')
  .filter((l) => /^(Seccomp|Seccomp_filters|NoNewPrivs):/.test(l))
  .map((l) => l.trim())
  .join(' | ');

let renameErr = null;
try {
  fs.renameSync('/data/local/tmp/seccomp-shim-child-a', '/data/local/tmp/seccomp-shim-child-b');
} catch (e) {
  renameErr = { code: e.code, errno: e.errno, syscall: e.syscall, message: e.message };
}

fs.writeSync(1, `[child pid=${process.pid}] /proc/self/status: ${lines}\n`);
fs.writeSync(1, `[child] getSeccompStatus: ${JSON.stringify(shim.getSeccompStatus())}\n`);
fs.writeSync(1, `[child] fs.renameSync -> ${JSON.stringify(renameErr)}\n`);
fs.writeSync(1, `[child] VERDICT seccomp_mode=${shim.getSeccompStatus().viaLibc.seccompMode} rename_blocked=${renameErr !== null && renameErr.code === 'EACCES'}\n`);
