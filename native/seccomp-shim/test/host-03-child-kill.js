/*
 * host-03-child-kill.js — killOnViolation 实测（必须单独跑，因为它会把自己杀掉）。
 * 装 SECCOMP_RET_KILL_PROCESS 的过滤器 → 故意触发一条被 deny 的 syscall →
 * 进程被内核以 SIGSYS 杀死。用 fs.writeSync(1) 保证被杀前的话已经落盘。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const shim = require(path.join(__dirname, '..', 'build', 'seccomp_shim.node'));

const info = shim.installSeccomp({
  denySyscalls: ['ptrace', 'mount', 'renameat', 'renameat2'],
  syscallPath: 'raw',
  killOnViolation: true,
});

fs.writeSync(1, `[child pid=${process.pid}] installed killOnViolation action=${info.action} mode=${info.seccompModeViaRaw}\n`);
fs.writeSync(1, `[child] 现在故意触发 renameat2（会被 KILL_PROCESS，之后不会再有输出）\n`);

fs.renameSync('/tmp/seccomp-shim-kill-noop-a', '/tmp/seccomp-shim-kill-noop-b');

fs.writeSync(1, '[child] 如果看到这一行说明 kill 没有生效\n');
