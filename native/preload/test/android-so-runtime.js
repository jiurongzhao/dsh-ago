/*
 * android-so-runtime.js — 由 android-so-runtime.sh 在 bionic node 里执行：
 * 判断 /system/bin/linker64 是否真的加载了 LD_PRELOAD 里的 Android 产物。
 *
 * 只打印事实，不做断言：LD_PRELOAD 生效时 /etc/hostname 应为 EACCES 且子进程 Seccomp > 0。
 */
'use strict';
const fs = require('fs');
const cp = require('child_process');

console.log('bionic node ' + process.version + ' ' + process.arch + ' pid=' + process.pid);
console.log('LD_PRELOAD=' + (process.env.LD_PRELOAD || '<unset>'));
console.log('DSHAGO_READ_DENY=' + (process.env.DSHAGO_READ_DENY || '<unset>'));

let readResult;
try {
  fs.readFileSync('/etc/hostname');
  readResult = 'OK（未被拦截）';
} catch (e) {
  readResult = e.code;
}
console.log('read /etc/hostname -> ' + readResult);

const st = cp.spawnSync('sh', ['-c', 'grep -E "Seccomp:|NoNewPrivs:" /proc/self/status'], { encoding: 'utf8' });
console.log('child seccomp -> ' + JSON.stringify((st.stdout || '').trim().replace(/\s+/g, ' ')));

let maps = '';
try { maps = fs.readFileSync('/proc/self/maps', 'utf8'); } catch (e) { maps = ''; }
const hit = maps.split('\n').filter((l) => l.indexOf('dshago') >= 0);
console.log('本库是否出现在 /proc/self/maps -> ' + (hit.length ? '是：' + hit[0].trim() : '否（未被加载）'));

try {
  process.dlopen({ exports: {} }, process.env.LD_PRELOAD || '/nonexistent.so');
  console.log('dlopen -> OK（作为 addon 自注册成功，不应发生）');
} catch (e) {
  console.log('dlopen -> ' + e.message);
}
console.log('判定: LD_PRELOAD 是否生效 = ' + (readResult === 'EACCES' ? '是' : '否'));
