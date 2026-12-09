/*
 * host-04-cannot-path-filter.js — 把「静态 filter 不能按路径过滤」变成实测结论。
 *
 * 子进程里 deny openat/openat2/open（只按 syscall 号），然后分别读一个
 * allowlisted 路径和一个 blacklisted 路径：两者必须得到同样的 EACCES，
 * 因为 BPF 程序里根本没有地方能放 path 字符串。
 */
'use strict';

const fs = require('fs');
const cp = require('child_process');
const path = require('path');

console.log('== host-04: 静态 seccomp filter 无法按路径过滤（实测） ==');

const r = cp.spawnSync(process.execPath, [path.join(__dirname, 'host-04-child-openat.js')], {
  encoding: 'utf8',
  timeout: 15000,
});
console.log(`  child status=${r.status} signal=${r.signal} error=${r.error ? r.error.message : 'null'}`);
process.stdout.write(
  (r.stdout || '')
    .split('\n')
    .filter(Boolean)
    .map((l) => `  | ${l}\n`)
    .join('')
);
if (r.stderr) console.log(`  stderr: ${r.stderr.trim().split('\n').slice(0, 3).join(' / ')}`);

console.log('\n说明: BPF 校验器只允许 BPF_LD|BPF_W|BPF_ABS 读 struct seccomp_data');
console.log('      (nr / arch / args[] 的数值)，任何解引用用户指针的指令都会被拒绝，');
console.log('      所以 path 字符串永远不会出现在过滤器可见的数据里。');
console.log('      要按路径过滤必须用 SECCOMP_RET_USER_NOTIF + supervisor 来读路径。');
