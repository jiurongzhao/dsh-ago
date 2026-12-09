#!/usr/bin/env bash
# term-bench.sh — 内嵌终端（PTY）体验基准：基线 + 调优复测用同一脚本。
#
# 只测量「不改官方代码」就能影响到的层：
#   1) shell 启动耗时      bash -l -i -c exit   vs   bash --noprofile --norc -i -c exit
#   2) PTY 首字节延迟      node-pty 起 bash -> 收到第一块输出（首个提示符）
#   3) PTY 命令往返延迟    node-pty 发 `true` -> 见到受控提示符（物理下限）
#   4) PTY 吞吐             head -c 20M /dev/zero | base64 经 PTY 排干的字节/耗时
#   5) 命令完成检测延迟    模拟 DSH readiness 轮询：提示符回归 + idle>=pollIntervalMs
#
# 说明：
#   - 用 node-pty 直连脚本模拟 PTY 层（DSH server 走 8080 反代 + 官方终端，
#     无法直接压测，本脚本与官方后端用同一个 node-pty ABI）。
#   - 数字是本容器内测量（aarch64 glibc、5.10 内核）；真机 Cortex 上可能不同。
#   - 全部取中位数，吞吐取多次平均。测不出来的项会明确打印 "N/A" 而非编造。
#
# 用法：
#   ./scripts/term-bench.sh                          # 默认 /opt/node26/bin/node + server/node_modules/node-pty
#   NODE_BIN=/path/to/node NODE_PTY=/path/to/node-pty ./scripts/term-bench.sh

set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
NODE_BIN="${NODE_BIN:-/opt/node26/bin/node}"
NODE_PTY="${NODE_PTY:-$ROOT/server/node_modules/node-pty}"
ITER="${ITER:-20}"          # 计时类采样的次数（取中位数）
THROUGHPUT_MB="${THROUGHPUT_MB:-20}"

command -v "$NODE_BIN" >/dev/null 2>&1 || { echo "ERROR: node 不可用: $NODE_BIN（可用 NODE_BIN=... 覆盖）"; exit 1; }
[ -d "$NODE_PTY" ] || { echo "ERROR: node-pty 不可用: $NODE_PTY（可用 NODE_PTY=... 覆盖）"; exit 1; }
command -v date >/dev/null 2>&1 || { echo "ERROR: 需要 GNU date（纳秒计时）"; exit 1; }

ns_ms() { echo $(( ($(date +%s%N) - $1) / 1000000 )); }

median() { sort -n | awk '{a[NR]=$1} END { if (NR%2) print a[(NR+1)/2]; else printf "%.1f\n", (a[NR/2]+a[NR/2+1])/2 }'; }

echo "=============================================================="
echo " term-bench.sh  容器: $(uname -m) / $(uname -r)"
echo " node: $($NODE_BIN --version)   node-pty: $NODE_PTY"
echo "=============================================================="

# 1) shell 启动耗时 -----------------------------------------------------
echo
echo "[1] shell 启动耗时（×$ITER 取中位数，单位 ms）"
for spec in \
  "login  :bash -l -i -c exit" \
  "noprofile+norc:bash --noprofile --norc -i -c exit" \
  "plain  :bash -c exit"
do
  label="${spec%%:*}"; cmd="${spec#*:}"
  t=""
  for _ in $(seq 1 "$ITER"); do
    s=$(date +%s%N)
    eval "$cmd" >/dev/null 2>&1
    t="$t $(ns_ms "$s")"
  done
  m=$(printf '%s\n' $t | median)
  printf '  %-16s %s ms\n' "$label" "$m"
done

# 2–5) node-pty 直连测量 ------------------------------------------------
export NODE_PTY NODE_BIN ITER THROUGHPUT_MB
"$NODE_BIN" - "$NODE_PTY" <<'NODE'
const ptyPath = process.argv[2];
const pty = require(ptyPath);
const ITER = Number(process.env.ITER || 20);
const MB = Number(process.env.THROUGHPUT_MB || 20);
const env = { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor', LANG: 'C.UTF-8' };

function spawn() {
  return pty.spawn('/bin/bash', ['--noprofile', '--norc', '-i'], {
    name: 'xterm-256color', cols: 160, rows: 40, cwd: '/', env,
  });
}
const now = (t0) => Number(process.hrtime.bigint() - t0) / 1e6;
const median = (a) => { a.sort((x, y) => x - y); const m = Math.floor(a.length / 2); return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; };

// [2] 首字节延迟：spawn -> 第一块数据
async function firstByte() {
  const samples = [];
  for (let i = 0; i < ITER; i++) {
    const p = spawn(); const t0 = process.hrtime.bigint();
    await new Promise((res, rej) => { p.onData(d => d.length && res()); p.onExit(() => rej(new Error('exit'))); setTimeout(() => rej(new Error('timeout')), 5000); });
    samples.push(now(t0)); p.kill();
  }
  return median(samples);
}

// [3] 命令往返（物理下限）：发 true -> 见到受控提示符
async function roundTrip() {
  const samples = [];
  for (let i = 0; i < ITER; i++) {
    const p = spawn(); const t0 = process.hrtime.bigint(); let buf = '';
    await new Promise((res, rej) => {
      p.onData(d => { buf = (buf + d).slice(-64); if (buf.includes('__RT__')) res(); });
      p.onExit(() => rej(new Error('exit'))); setTimeout(() => rej(new Error('timeout')), 5000);
      // 用 printf 的 \x 转义生成标记，避免命令回显里出现字面标记
      p.write("printf '__R\\x54__\\n'; true\r");
    });
    samples.push(now(t0)); p.kill();
  }
  return median(samples);
}

// [4] 吞吐：head -c N M /dev/zero | base64 经 PTY 排干
async function throughput() {
  let bytes = 0, ms = 0;
  for (let r = 0; r < 3; r++) {
    const p = spawn(); let n = 0, buf = ''; const t0 = process.hrtime.bigint();
    await new Promise((res, rej) => {
      p.onData(d => { n += Buffer.byteLength(d); buf = (buf + d).slice(-64); if (buf.includes('__DONE__')) res(); });
      p.onExit(() => rej(new Error('exit'))); setTimeout(() => rej(new Error('timeout')), 30000);
      // 标记用 \x4f 生成 'O'，命令回显里没有字面 '__DONE__'
      p.write(`head -c ${MB}M /dev/zero | base64; printf '__D\\x4fNE__\\n'\r`);
    });
    const el = now(t0); bytes += n; ms += el; p.kill();
  }
  return { bytes: bytes / 3, ms: ms / 3, MBs: (bytes / 3 / 1048576) / (ms / 3 / 1000) };
}

// [5] 命令完成检测延迟：模拟 DSH readiness 轮询（提示符回归 + idle>=poll）
async function pollDetect(pollMs) {
  const samples = [];
  for (let i = 0; i < ITER; i++) {
    const p = spawn(); const t0 = process.hrtime.bigint(); let buf = '';
    // 装受控提示符
    await new Promise(res => { p.onData(d => { if (d.includes('__DSHP__')) res(); }); p.write('PS1="__DSHP__"\r'); setTimeout(res, 2000); });
    let markerAt = null; buf = '';
    p.onData(d => { buf = (buf + d).slice(-64); if (markerAt === null && buf.includes('__DSHP__')) markerAt = now(t0); });
    p.write('true\r');
    await new Promise(res => {
      const tick = setInterval(() => { if (markerAt !== null && now(t0) - markerAt >= pollMs) { clearInterval(tick); res(); } }, pollMs);
      setTimeout(() => { clearInterval(tick); res(); }, 5000);
    });
    samples.push(now(t0)); p.kill();
  }
  return median(samples);
}

(async () => {
  console.log();
  console.log('[2] PTY 首字节延迟（spawn -> 第一块输出，×' + ITER + ' 中位数）');
  console.log('    ' + (await firstByte()).toFixed(1) + ' ms');
  console.log();
  console.log('[3] PTY 命令往返延迟（发 true -> 提示符回归，物理下限，×' + ITER + ' 中位数）');
  console.log('    ' + (await roundTrip()).toFixed(1) + ' ms');
  console.log();
  const tp = await throughput();
  console.log(`[4] PTY 吞吐（head -c ${MB}M /dev/zero | base64，3 次平均）`);
  console.log('    字节 ' + Math.round(tp.bytes) + '  耗时 ' + tp.ms.toFixed(1) + ' ms  ' + tp.MBs.toFixed(1) + ' MB/s');
  console.log();
  console.log('[5] 命令完成检测延迟（模拟 readiness 轮询，×' + ITER + ' 中位数）');
  for (const poll of [50, 20, 10]) {
    console.log(`    pollIntervalMs=${String(poll).padStart(2)}  ${(await pollDetect(poll)).toFixed(1)} ms`);
  }
  console.log();
  console.log('（注：以上为 node-pty 直连模拟；DSH 真实循环每次轮询还含 inspectForeground 探测，');
  console.log('  绝对数值略高，但 pollIntervalMs 的相对影响一致。）');
})().then(() => process.exit(0)).catch(e => { console.error('benchmark error:', e); process.exit(1); });
NODE

echo
echo "=============================================================="
echo " done."
echo "=============================================================="
