/*
 * host-05-threadpool.js — 实测「filter 只作用于安装它的线程」在 node 里的后果。
 * 两个场景各跑一个独立子进程（filter 不可撤销，必须分开进程）。
 */
'use strict';

const cp = require('child_process');
const path = require('path');

console.log('== host-05: per-thread 语义 vs node libuv threadpool ==');
for (const mode of ['after-pool', 'before-pool']) {
  console.log(`\n--- scenario: ${mode} ---`);
  const r = cp.spawnSync(process.execPath, [path.join(__dirname, 'host-05-child.js'), mode], {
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
  if (r.stderr) console.log(`  stderr: ${r.stderr.trim().split('\n').slice(0, 3).join(' / ')}`);
}

console.log('\n说明: seccomp filter 是 per-thread 的（内核 current->seccomp.filter）；');
console.log('      能同步到全进程的只有 seccomp(2) + SECCOMP_FILTER_FLAG_TSYNC，');
console.log('      而本机内核 seccomp(2) 返回 ENOSYS，所以本 addon 走 prctl 时覆盖不到');
console.log('      「装 filter 之前就已经存在的」线程。fork/clone 出来的新线程/子进程会继承。');
