/*
 * host-05-child.js — 验证 seccomp filter 的「每线程」语义在 node 里意味着什么。
 *
 * Linux 的 PR_SET_SECCOMP 只作用于**调用它的那个线程**（TSYNC 需要 seccomp(2)
 * 的 SECCOMP_FILTER_FLAG_TSYNC，而本机内核 seccomp(2) 是 ENOSYS）。
 * node 的异步 fs 跑在 libuv threadpool 线程上，所以：
 *   mode=after-pool : 先制造一次异步 fs（让 threadpool 线程先存在）再装 filter
 *                     → 那些**已存在**的线程不受 filter 约束（异步 rename 应成功）
 *   mode=before-pool: 先装 filter，之后再第一次用异步 fs
 *                     → 新建的线程继承 filter（异步 rename 应被拦）
 */
'use strict';

const fs = require('fs');
const path = require('path');
const shim = require(path.join(__dirname, '..', 'build', 'seccomp_shim.node'));

const MODE = process.argv[2] || 'after-pool';
const A = `/tmp/seccomp-shim-tp-${MODE}-a`;
const B = `/tmp/seccomp-shim-tp-${MODE}-b`;
fs.writeFileSync(A, 'x');

const log = (s) => fs.writeSync(1, `[${MODE} pid=${process.pid}] ${s}\n`);

async function main() {
  if (MODE === 'after-pool') {
    await fs.promises.readFile('/proc/self/status', 'utf8'); // 先让 threadpool 线程存在
    log('已在装 filter 之前用过一次异步 fs（threadpool 线程已存在）');
  } else {
    log('装 filter 之前不使用任何异步 fs');
  }

  const info = shim.installSeccomp({
    denySyscalls: ['renameat', 'renameat2'],
    syscallPath: 'raw',
    errnoName: 'EACCES',
  });
  log(`filter installed path=${info.syscallPath} mode=${info.seccompModeViaRaw}`);

  // 1) 主线程（同步）rename —— 必须被拦
  let syncErr = null;
  try {
    fs.renameSync(A, B);
  } catch (e) {
    syncErr = { code: e.code, errno: e.errno };
  }
  log(`sync   fs.renameSync (主线程)      -> ${JSON.stringify(syncErr)}`);

  // 2) threadpool（异步）rename —— 取决于线程是否继承到 filter
  let asyncErr = null;
  try {
    await fs.promises.rename(A, B);
  } catch (e) {
    asyncErr = { code: e.code, errno: e.errno };
  }
  log(`async  fs.promises.rename (线程池) -> ${JSON.stringify(asyncErr)}`);

  const threadCount = fs.readdirSync('/proc/self/task').length;
  log(`进程线程数 = ${threadCount}`);
  log(`VERDICT mode=${MODE} sync_blocked=${syncErr && syncErr.code === 'EACCES'} async_blocked=${asyncErr && asyncErr.code === 'EACCES'}`);
}

main();
