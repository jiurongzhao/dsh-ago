/*
 * node-preload.js — 在 LD_PRELOAD 策略下跑真实 node：验证 node 本体与其子进程/孙进程
 * 是否命中用户态策略，并复用 native/seccomp-shim 的 addon 读出内核 seccomp 状态。
 *
 * 用法（由 scripts/deep-preload.sh evidence 调用）:
 *   LD_PRELOAD=<libdshago_preload.so> DSHAGO_READ_DENY=/etc/hostname \
 *   DSHAGO_WRITE_DENY=<deny 目录> /opt/node26/bin/node test/node-preload.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..', '..', '..');
const PROBE_RAW = path.join(__dirname, '..', 'build', 'probe_raw');
const SHIM = path.join(REPO, 'native', 'seccomp-shim', 'build', 'seccomp_shim.node');
const FIX = process.env.DSHAGO_FIXTURE || '/tmp/dshago-preload-fixture';

function j(o) { return JSON.stringify(o); }
function line(s) { process.stdout.write(s + '\n'); }

function attempt(fn) {
  try {
    const v = fn();
    return { ok: true, data: typeof v === 'string' ? v.replace(/\n/g, ' ').slice(0, 40) : v };
  } catch (e) {
    return { ok: false, code: e.code || 'ERR', errno: e.errno, msg: String(e.message).slice(0, 80) };
  }
}

line(`node=${process.version} arch=${process.arch} pid=${process.pid}`);
line(`policy READ_DENY=${process.env.DSHAGO_READ_DENY} WRITE_DENY=${process.env.DSHAGO_WRITE_DENY}`);

/* 1) node 本体：越界读 / 允许读 / 越界写 / 允许写 */
line('read /etc/hostname            -> ' + j(attempt(() => fs.readFileSync('/etc/hostname', 'utf8'))));
line('read /etc/hosts               -> ' + j(attempt(() => fs.readFileSync('/etc/hosts', 'utf8'))));
line('write ' + FIX + '/deny/x   -> ' + j(attempt(() => { fs.writeFileSync(path.join(FIX, 'deny', 'x.txt'), 'x'); return 'written'; })));
line('write ' + FIX + '/allow/n  -> ' + j(attempt(() => { fs.writeFileSync(path.join(FIX, 'allow', 'n.txt'), 'x'); return 'written'; })));

/* 2) 子进程：cat */
{
  const r = spawnSync('cat', ['/etc/hostname'], { encoding: 'utf8' });
  line(`child  cat /etc/hostname      -> status=${r.status} stdout=${JSON.stringify((r.stdout || '').trim())} stderr=${JSON.stringify((r.stderr || '').trim())}`);
  const r2 = spawnSync('cat', ['/etc/hosts'], { encoding: 'utf8' });
  line(`child  cat /etc/hosts         -> status=${r2.status} stdout=${JSON.stringify((r2.stdout || '').trim().slice(0, 24))}`);
}

/* 3) 孙进程：bash -> sh -> cat */
{
  const r = spawnSync('bash', ['-c', 'sh -c "cat /etc/hostname"'], { encoding: 'utf8' });
  line(`grand  bash->sh->cat /etc/hostname -> status=${r.status} stderr=${JSON.stringify((r.stderr || '').trim())}`);
  const r2 = spawnSync('bash', ['-c', `cat ${FIX}/allow/ok.txt`], { encoding: 'utf8' });
  line(`grand  bash->cat allowed      -> status=${r2.status} stdout=${JSON.stringify((r2.stdout || '').trim())}`);
}

/* 4) 复用 native/seccomp-shim：读出 filter 真值（preload 构造函数已装） */
line('--- native/seccomp-shim 复用 ---');
try {
  const shim = require(SHIM);
  line('shim.getSeccompStatus()       -> ' + j(shim.getSeccompStatus()));
  line('shim.syscallNumberFor(mount)  -> ' + j(shim.syscallNumberFor('mount')));
} catch (e) {
  line('shim 加载失败: ' + e.message);
}

/* 5) 内核 seccomp 对 node 子进程的覆盖：probe_raw mount/ptrace/status */
for (const args of [['status'], ['mount'], ['ptrace']]) {
  const r = spawnSync(PROBE_RAW, args, { encoding: 'utf8' });
  line(`child  probe_raw ${args[0].padEnd(7)}    -> status=${r.status} out=${JSON.stringify(((r.stdout || '') + (r.stderr || '')).trim().replace(/\s+/g, ' '))}`);
}
