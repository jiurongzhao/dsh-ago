/*
 * host-04-child-openat.js — 证明「静态 filter 无法按路径过滤」。
 *
 * 故意让一个 "黑名单路径" 和一个 "理论上应被允许的路径" 都走 openat：
 * 因为静态 seccomp BPF 看不到 path 指针内容，只能按 syscall 号一刀切，
 * 两条路径会得到**完全相同**的 EACCES。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const shim = require(path.join(__dirname, '..', 'build', 'seccomp_shim.node'));

const BLACKLISTED = '/etc/hostname';       // 安全策略里想禁掉的路径
const ALLOWLISTED = '/tmp/seccomp-shim-allowed.txt'; // 安全策略里想放行的路径

try {
  fs.writeFileSync(ALLOWLISTED, 'allow me\n');
} catch {}
fs.writeSync(1, `[child] 准备就绪: allowlisted=${ALLOWLISTED} blacklisted=${BLACKLISTED}\n`);
fs.writeSync(1, `[child] 安装前 open allowlisted -> ok=${fs.existsSync(ALLOWLISTED)}\n`);

/* denySyscalls 只能写 syscall 号；这里没有任何地方可以写路径字符串。
   arm64 上 `open` 这个 syscall 不存在（只有 openat/openat2），先按架构过滤掉。 */
const CANDIDATES = ['openat', 'openat2', 'open'];
const VALID = CANDIDATES.filter((n) => shim.syscallNumberFor(n) !== undefined);
const ABSENT = CANDIDATES.filter((n) => shim.syscallNumberFor(n) === undefined);
fs.writeSync(1, `[child] arch 上存在的: ${VALID.map((n) => `${n}=${shim.syscallNumberFor(n)}`).join(', ')}；不存在的: ${ABSENT.join(',')}\n`);
const info = shim.installSeccomp({ denySyscalls: VALID, syscallPath: 'raw' });
fs.writeSync(1, `[child] installed rules=${info.appliedRules.map((r) => `${r.name}(${r.nr})`).join(',')} (过滤器里只有数字, 没有路径)\n`);

function readIt(p) {
  try {
    const s = fs.readFileSync(p, 'utf8');
    return { ok: true, bytes: s.length };
  } catch (e) {
    return { ok: false, code: e.code, errno: e.errno, message: e.message };
  }
}

const allowResult = readIt(ALLOWLISTED);
const blackResult = readIt(BLACKLISTED);

fs.writeSync(1, `[child] ALLOWLISTED ${ALLOWLISTED} -> ${JSON.stringify(allowResult)}\n`);
fs.writeSync(1, `[child] BLACKLISTED ${BLACKLISTED} -> ${JSON.stringify(blackResult)}\n`);
fs.writeSync(1, `[child] VERDICT 两者被同等对待 = ${
  !allowResult.ok && !blackResult.ok && allowResult.code === blackResult.code
} (code_allow=${allowResult.code} code_black=${blackResult.code})\n`);
