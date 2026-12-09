/*
 * android-seccomp-shim.js — 在 bionic 运行时（/system/bin/linker64 + server/prebuilt/bionic-node）
 * 里复用 native/seccomp-shim 的 android-arm64 addon，装 syscall denylist 并验证子进程继承。
 *
 * 判据：install 后 seccompMode=2、子进程 Seccomp: 2（继承）、strace 的 ptrace 从 ok 变 EACCES。
 *
 * 为什么要它：LD_PRELOAD 在 Android 的 linker 里被静默忽略（见 14-android-so-runtime.txt），
 * 所以 Android 侧的 seccomp denylist 走「已有的 seccomp-shim addon」这条路；
 * 本文件给出它在本容器 Android 运行时里的真实输出。
 *
 * 用法: SHIM=<cortex 路径>/native/seccomp-shim/build/android-arm64/seccomp_shim.node \
 *       /system/bin/linker64 <bionic node> <本文件>
 */
'use strict';
const cp = require('child_process');

const shim = require(process.env.SHIM);
console.log('bionic node', process.version, process.arch);
console.log('shim.loaded installSeccomp=' + typeof shim.installSeccomp);
console.log('status before: ' + JSON.stringify(shim.getSeccompStatus()));

const mountCmd = 'mount -t tmpfs none /data/local/tmp/dshago-mnt';
const base = cp.spawnSync('sh', ['-c', mountCmd], { encoding: 'utf8' });
console.log('baseline mount (无 filter) -> status=' + base.status + ' stderr=' + JSON.stringify(((base.stderr || '') + (base.stdout || '')).trim()));
const baseP = cp.spawnSync('sh', ['-c', 'cat /proc/self/status | grep -E "Seccomp:"'], { encoding: 'utf8' });
console.log('baseline child seccomp -> ' + JSON.stringify((baseP.stdout || '').trim()));

const straceCmd = 'strace -f -o /dev/null /system/bin/true; echo rc=$?';
const sBase = cp.spawnSync('sh', ['-c', straceCmd], { encoding: 'utf8' });
console.log('baseline strace（无 filter） -> ' + JSON.stringify(((sBase.stdout || '') + (sBase.stderr || '')).trim()));

const res = shim.installSeccomp({
  denySyscalls: ['mount', 'ptrace', 'kexec_load'],
  syscallPath: 'prctl',
  killOnViolation: false,
  errnoName: 'EACCES',
});
console.log('install: ' + JSON.stringify({
  installed: res.installed, ruleCount: res.ruleCount, syscallPath: res.syscallPath,
  action: res.action, seccompModeAfter: res.seccompModeAfter,
  appliedRules: res.appliedRules,
}));
console.log('status after: ' + JSON.stringify(shim.getSeccompStatus()));

const s1 = cp.spawnSync('sh', ['-c', 'grep -E "Seccomp|NoNewPrivs" /proc/self/status'], { encoding: 'utf8' });
console.log('child seccomp status -> ' + JSON.stringify((s1.stdout || '').trim().replace(/\s+/g, ' ')));

const s2 = cp.spawnSync('sh', ['-c', mountCmd], { encoding: 'utf8' });
console.log('child mount (有 filter) -> status=' + s2.status + ' stderr=' + JSON.stringify(((s2.stderr || '') + (s2.stdout || '')).trim()));

const sStrace = cp.spawnSync('sh', ['-c', straceCmd], { encoding: 'utf8' });
console.log('child strace（有 filter：ptrace 被拒） -> ' + JSON.stringify(((sStrace.stdout || '') + (sStrace.stderr || '')).trim()));

const s3 = cp.spawnSync('sh', ['-c', 'echo normal-op-ok'], { encoding: 'utf8' });
console.log('child normal op -> status=' + s3.status + ' stdout=' + JSON.stringify((s3.stdout || '').trim()));
