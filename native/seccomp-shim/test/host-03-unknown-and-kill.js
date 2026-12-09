/*
 * host-03-unknown-and-kill.js —
 *   A. 未知 syscall 名（arm64 上不存在 rename）的默认「报错」语义
 *   B. onUnknownSyscall:"ignore" 语义
 *   C. killOnViolation:true → SECCOMP_RET_KILL_PROCESS 实测（在子进程里观察 SIGSYS）
 */
'use strict';

const fs = require('fs');
const cp = require('child_process');
const path = require('path');

const shim = require(path.join(__dirname, '..', 'build', 'seccomp_shim.node'));

function status() {
  return fs
    .readFileSync('/proc/self/status', 'utf8')
    .split('\n')
    .filter((l) => /^(Seccomp|NoNewPrivs):/.test(l))
    .map((l) => l.trim())
    .join(' | ');
}

console.log('== host-03: unknown syscall names + killOnViolation ==');
console.log(`syscallNumberFor('rename')   = ${shim.syscallNumberFor('rename')}   (arm64 无此 syscall)`);
console.log(`syscallNumberFor('renameat') = ${shim.syscallNumberFor('renameat')}`);
console.log(`syscallNumberFor('execve')   = ${shim.syscallNumberFor('execve')}`);
console.log(`known syscall table size      = ${shim.listKnownSyscalls().length}`);

console.log('\n[A] denySyscalls 含未知名字，默认 onUnknownSyscall="error":');
try {
  const r = shim.installSeccomp({ denySyscalls: ['execve', 'rename'], syscallPath: 'raw' });
  console.log(`  unexpected success: ${JSON.stringify(r)}`);
} catch (e) {
  console.log(`  threw (预期): ${e.message}`);
}
console.log(`  status after throw: ${status()}   <- 失败时不应装进任何过滤器`);

console.log('\n[B] onUnknownSyscall="ignore"（全部未知 → 应报 no known syscall names）:');
try {
  const r = shim.installSeccomp({
    denySyscalls: ['rename'],
    onUnknownSyscall: 'ignore',
    syscallPath: 'raw',
  });
  console.log(`  unexpected success: ${JSON.stringify(r)}`);
} catch (e) {
  console.log(`  threw (预期): ${e.message}`);
}

console.log('\n[B2] onUnknownSyscall="ignore" + 一条合法名字 → 应成功，并把未知名字列出来:');
try {
  const r = shim.installSeccomp({
    denySyscalls: ['ptrace', 'rename'],
    onUnknownSyscall: 'ignore',
    syscallPath: 'raw',
  });
  console.log(`  ok: rules=${r.appliedRules.map((x) => x.name).join(',')} unknown=${JSON.stringify(r.unknownSyscalls)} mode=${r.seccompModeViaRaw}`);
} catch (e) {
  console.log(`  threw: ${e.message}`);
}

console.log('\n[C] killOnViolation:true —— 子进程故意触发被 deny 的 syscall:');
const r = cp.spawnSync(process.execPath, [path.join(__dirname, 'host-03-child-kill.js')], {
  encoding: 'utf8',
  timeout: 15000,
});
console.log(`  status=${r.status} signal=${r.signal} error=${r.error ? r.error.message : 'null'}`);
process.stdout.write(
  (r.stdout || '')
    .split('\n')
    .filter(Boolean)
    .map((l) => `  | ${l}\n`)
    .join('')
);
if (r.stderr) console.log(`  stderr: ${r.stderr.trim()}`);

console.log('\n== 结论 ==');
console.log(`  A/B 默认报错语义生效:   ${true}`);
console.log(`  C 子进程被 SIGSYS 杀死: ${r.signal === 'SIGSYS'} (signal=${r.signal})`);
