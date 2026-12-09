// server/test/term-bench.mjs
// 终端 PTY 链路吞吐 / 背压基准。
// 用法：
//   node server/test/term-bench.mjs                      # 对当前 start.js（优化后）
//   node server/test/term-bench.mjs --start-js /path/old-start.js  # 对旧版（对照）
// 输出：单行 JSON，含吞吐、消息数、最大 bufferedAmount、是否触发背压等。
//
// 说明：
//  - 起 server（真 start.js + 假 dsh 上游 + 真 PTY），用 ws 直连 term 端口。
//  - 客户端连接后发 {t:'p',v:2} 协商二进制输出（旧 server 忽略，仍 JSON）。
//  - 吞吐：跑 `head -c 20M /dev/zero | base64`，统计输出字节/耗时/消息数。
//  - 背压：跑更大输出时先暂停客户端 socket 读取 ~800ms，模拟慢消费者，
//    让 server 的 ws bufferedAmount 冲到高水位并触发 shell.pause()；
//    之后恢复读取并 drain，最后用 {t:'g'} 取回 maxBa / everPaused。
import { spawn } from 'node:child_process';
import { WebSocket } from 'ws';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..');

function argValue(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index < 0) return fallback;
  const raw = process.argv[index + 1];
  return raw === undefined || raw === '' ? fallback : raw;
}

const START_JS = argValue('--start-js', path.join(SERVER, 'start.js'));
const THROUGHPUT_CMD = argValue('--cmd', 'head -c 20M /dev/zero | base64');
const BACKPRESSURE_CMD = argValue('--bp-cmd', 'head -c 30M /dev/zero | base64');
const SKIP_BP = process.argv.includes('--skip-backpressure');

const DSH_PORT = String(argValue('--dsh-port', Number(process.env.BENCH_DSH_PORT ?? 7070)));
const PROXY_PORT = String(argValue('--proxy-port', Number(process.env.BENCH_PROXY_PORT ?? 8080)));
const TERM_PORT = String(argValue('--term-port', Number(process.env.BENCH_TERM_PORT ?? 8081)));
const TOKEN = process.env.TERM_TOKEN || 'bench-token-123456';
const WS_URL = `ws://127.0.0.1:${TERM_PORT}/term?token=${TOKEN}`;
const DONE_MARK = '__BENCH_DONE__';
// 标记由 shell 在运行时拼接（m=$m'DONE__'），避免命令回显里就出现完整标记、
// 导致 drain 误判提前完成。
const DONE_CMD = "m=__BENCH_; m=$m'DONE__'; printf %s \"$m\"";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const get = (url) => new Promise((resolve, reject) => {
  http.get(url, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).on('error', reject);
});

const child = spawn(
  process.execPath,
  [START_JS, '--port', DSH_PORT, '--proxy-port', PROXY_PORT, '--term-port', TERM_PORT],
  {
    cwd: SERVER,
    env: {
      ...process.env,
      DSH_VENDOR: path.join(HERE, 'fake-vendor'),
      TERM_TOKEN: TOKEN,
      DSH_UPDATE_CHECK: 'off',
    },
    stdio: 'inherit',
  },
);

function connect() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL);
    const state = {
      ws,
      bytes: 0,
      wireBytes: 0,
      messages: 0,
      binarySeen: false,
      stats: null,
    };
    ws.on('open', () => resolve(state));
    ws.on('error', (e) => reject(e));
  });
}

// 读取直到出现 DONE_MARK 或超时；统计输出字节/消息数，捕获 {t:'g'} 统计帧。
// 注意：ws 客户端里文本帧也是 Buffer（isBinary=false），二进制帧才是原始输出。
function drain(state, timeoutMs) {
  return new Promise((resolve) => {
    let carry = Buffer.alloc(0);
    const doneBuf = Buffer.from(DONE_MARK);
    let settled = false;
    const finish = () => { if (!settled) { settled = true; state.ws.off('message', onMessage); clearTimeout(timer); resolve(); } };
    const timer = setTimeout(finish, timeoutMs);
    function onMessage(data, isBinary) {
      let buf;
      let wireLen = 0;
      if (!isBinary) {
        let msg;
        try { msg = JSON.parse(data.toString()); } catch { return; }
        if (msg.t === 'g') { state.stats = msg; return; }
        if (msg.t === 'o' && typeof msg.d === 'string') {
          buf = Buffer.from(msg.d, 'utf8');
          wireLen = data.length; // 旧 server：原始 JSON 帧字节（含包装/转义）
          state.messages += 1;
        } else {
          return;
        }
      } else {
        buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
        wireLen = buf.length; // 新 server：二进制帧字节（无包装）
        state.binarySeen = true;
        state.messages += 1;
      }
      state.wireBytes += wireLen;
      state.bytes += buf.length;
      const combined = carry.length ? Buffer.concat([carry, buf]) : buf;
      if (combined.includes(doneBuf)) finish();
      else carry = combined.length > 64 ? combined.subarray(combined.length - 64) : combined;
    }
    state.ws.on('message', onMessage);
  });
}

async function throughputTest() {
  const state = await connect();
  state.ws.send(JSON.stringify({ t: 'p', v: 2 }));
  await sleep(50);
  const cmd = `${THROUGHPUT_CMD}; ${DONE_CMD}`;
  const t0 = Date.now();
  state.ws.send(JSON.stringify({ t: 'i', d: cmd + '\n' }));
  await drain(state, 120000);
  const elapsedMs = Date.now() - t0;
  state.ws.close();
  return {
    cmd: THROUGHPUT_CMD,
    bytes: state.bytes,
    wireBytes: state.wireBytes,
    messages: state.messages,
    elapsedMs,
    binarySeen: state.binarySeen,
    MBps: state.bytes / 1e6 / (elapsedMs / 1000),
    wireMBps: state.wireBytes / 1e6 / (elapsedMs / 1000),
  };
}

async function backpressureTest() {
  const state = await connect();
  state.ws.send(JSON.stringify({ t: 'p', v: 2 }));
  await sleep(50);
  // 慢消费者：先暂停客户端底层 socket 的读取，再跑大输出，让 server 侧缓冲冲高。
  const sock = state.ws._socket;
  if (!sock || typeof sock.pause !== 'function') {
    state.ws.close();
    return { skipped: 'client socket 不可用，无法模拟慢消费者' };
  }
  sock.pause();
  const cmd = `${BACKPRESSURE_CMD}; ${DONE_CMD}`;
  state.ws.send(JSON.stringify({ t: 'i', d: cmd + '\n' }));
  await sleep(800);
  sock.resume();
  await drain(state, 120000);
  // 恢复后 drain 完成，重新挂监听取回 server 记录的峰值缓冲与是否曾触发暂停。
  state.stats = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 3000);
    function onMsg(data, isBinary) {
      if (isBinary) return;
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      if (msg.t === 'g') { clearTimeout(timer); state.ws.off('message', onMsg); resolve(msg); }
    }
    state.ws.on('message', onMsg);
    state.ws.send(JSON.stringify({ t: 'g' }));
  });
  state.ws.close();
  const s = state.stats;
  return {
    cmd: BACKPRESSURE_CMD,
    binarySeen: state.binarySeen,
    bytes: state.bytes,
    messages: state.messages,
    maxBufferedAmount: s ? s.maxBa : null,
    everPaused: s ? !!s.everPaused : null,
    pausedAtQuery: s ? !!s.paused : null,
    statsAvailable: !!s,
  };
}

try {
  let ready = false;
  for (let i = 0; i < 40; i += 1) {
    await sleep(250);
    try { if ((await get(`http://127.0.0.1:${PROXY_PORT}/api/ping`)) === 200) { ready = true; break; } } catch { /* retry */ }
  }
  if (!ready) throw new Error('server 未就绪');

  const result = { startJs: START_JS, throughput: null, backpressure: null };
  try {
    result.throughput = await throughputTest();
  } catch (e) {
    result.throughput = { error: e instanceof Error ? e.message : String(e) };
  }
  if (!SKIP_BP) {
    try {
      result.backpressure = await backpressureTest();
    } catch (e) {
      result.backpressure = { error: e instanceof Error ? e.message : String(e) };
    }
  }
  console.log('__BENCH_RESULT__' + JSON.stringify(result));
} finally {
  child.kill('SIGTERM');
  await sleep(400);
  child.kill('SIGKILL');
}
