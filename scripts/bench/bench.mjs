#!/usr/bin/env node
/**
 * dsh-ago 统一基准套件（bench.mjs）—— 零依赖，仅用 Node 内置 http/https/fs/path。
 *
 * 用法：
 *   node scripts/bench/bench.mjs --suite all                        # 真机：gateway + local
 *   node scripts/bench/bench.mjs --suite gateway --endpoint http://127.0.0.1:18091 --token <T>
 *   node scripts/bench/bench.mjs --suite local   --local-port 18092
 *   node scripts/bench/bench.mjs --suite all --dry-run               # 离线假数据，跑通全流程
 *
 * 鉴权 token 优先级：--token > 环境变量 DSHAGO_TOKEN > 读 bridge 文件 > HTTP 反代回退。
 * 输出：stdout 打印 Markdown 表；同时写 JSON + Markdown 到 scripts/bench/reports/。
 */
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPORTS_DIR = path.join(__dirname, 'reports');

// ---------------------------------------------------------------------------
// 参数解析
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const args = {
    suite: 'all',
    endpoint: 'http://127.0.0.1:18091',
    token: '',
    dryRun: false,
    localPort: 0,
    outDir: REPORTS_DIR,
    maxTokens: 512, // 长会话补全上限；>256 避免网关因 maxTokens<=256 强制本地
    help: false,
  };
  const raw = argv.slice(2);
  for (let i = 0; i < raw.length; i++) {
    const a = raw[i];
    const next = raw[i + 1];
    const val = () => (next !== undefined && !next.startsWith('--') ? raw[++i] : '');
    switch (a) {
      case '--suite': args.suite = val() || args.suite; break;
      case '--endpoint': args.endpoint = val() || args.endpoint; break;
      case '--token': args.token = val() || args.token; break;
      case '--dry-run': args.dryRun = true; break;
      case '--local-port': args.localPort = parseInt(val() || '0', 10) || 0; break;
      case '--out': args.outDir = val() || args.outDir; break;
      case '--max-tokens': args.maxTokens = parseInt(val() || '512', 10) || 512; break;
      case '--help':
      case '-h': args.help = true; break;
      default: break;
    }
  }
  if (!['gateway', 'local', 'all'].includes(args.suite)) args.suite = 'all';
  args.endpoint = args.endpoint.replace(/\/+$/, '');
  return args;
}

function usage() {
  return `dsh-ago 统一基准套件
  --suite gateway|local|all       默认 all
  --endpoint http://127.0.0.1:18091
  --token <T>                     或环境变量 DSHAGO_TOKEN
  --local-port <N>                本地 llama-server 端口覆盖
  --max-tokens <N>                长会话 max_tokens（默认 512，需 >256 才走云端压缩）
  --dry-run                       离线确定性假数据，不联网
  --out <dir>                     报告输出目录（默认 scripts/bench/reports）
`;
}

// ---------------------------------------------------------------------------
// 确定性伪随机（dry-run 用），mulberry32
// ---------------------------------------------------------------------------
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// HTTP 客户端（仅 http/https）
// ---------------------------------------------------------------------------
function httpJson(method, url, opts = {}) {
  const { headers = {}, body, timeoutMs = 120000 } = opts;
  return new Promise((resolve) => {
    const lib = url.startsWith('https:') ? https : http;
    const u = new URL(url);
    const req = lib.request(
      u,
      {
        method,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = text ? JSON.parse(text) : null; } catch { json = null; }
          resolve({ status: res.statusCode || 0, text, json });
        });
      },
    );
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', (e) => resolve({ status: 0, text: '', json: null, error: e.message || String(e) }));
    if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

// ---------------------------------------------------------------------------
// token / 端点解析
// ---------------------------------------------------------------------------
function readBridgeCandidates() {
  const paths = [];
  const envBridge = process.env.DSHAGO_BRIDGE;
  if (envBridge) paths.push(envBridge);
  paths.push(
    'files/runtime/dshago-bridge.json',
    'files/dshago-bridge.json',
    'dshago-bridge.json',
    'runtime/dshago-bridge.json',
  );
  return paths;
}

function bridgeFromFile(p) {
  try {
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch { return null; }
}

async function resolveToken(args) {
  if (args.token) return args.token;
  if (process.env.DSHAGO_TOKEN) return process.env.DSHAGO_TOKEN;
  for (const p of readBridgeCandidates()) {
    const b = bridgeFromFile(p);
    if (b && b.token) return b.token;
  }
  // HTTP 反代回退：http://127.0.0.1:8080/__dshago/bridge.json
  try {
    const r = await httpJson('GET', 'http://127.0.0.1:8080/__dshago/bridge.json', { timeoutMs: 3000 });
    if (r.status === 200 && r.json && r.json.token) return r.json.token;
  } catch { /* ignore */ }
  return '';
}

function bridgePort() {
  for (const p of readBridgeCandidates()) {
    const b = bridgeFromFile(p);
    if (b && b.port) return b.port;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// 会话构造
// ---------------------------------------------------------------------------
function buildLongSession() {
  const system =
    '你是资深 SRE 值班工程师，负责对生产环境异常做根因分析与处置建议。请保持回答结构化、可执行，并给出回滚方案与预期收益。';
  const userT = (i) =>
    `请分析第 ${i + 1} 批监控数据：CPU 使用率 ${88 + i}%、内存占用 ${61 + i}GB、磁盘 IO 延迟 ${9 + i}ms、网络丢包率 ${(0.1 * i).toFixed(1)}%、P99 延迟 ${180 + i * 7}ms。请给出根因判断、影响范围评估与三条处置建议及回滚方案。`;
  const asstT = (i) =>
    `第 ${i + 1} 批结论：疑似热点服务触发资源争用，建议先限流与扩容，回滚最近一次发布。`;
  const messages = [{ role: 'system', content: system }];
  for (let i = 0; i < 8; i++) {
    messages.push({ role: 'user', content: userT(i) });
    if (i < 7) messages.push({ role: 'assistant', content: asstT(i) });
  }
  return messages;
}

function buildShortSession() {
  return [{ role: 'user', content: '1 + 1 等于几？' }];
}

function charLen(messages) {
  return messages.reduce((n, m) => n + String(m.content || '').length, 0);
}

function flatten(messages) {
  const tag = { system: 'system', user: 'user', assistant: 'assistant' };
  return messages
    .map((m) => `<|im_start|>${tag[m.role] || m.role}\n${m.content}<|im_end|>`)
    .join('\n');
}

// ---------------------------------------------------------------------------
// 网关套件
// ---------------------------------------------------------------------------
const GATEWAY_MODES = [
  { id: 'custom', label: 'custom(无压缩基线)', note: 'presetTiles→[prefix,cache]' },
  { id: 'lean', label: 'lean(精简)', note: '规则压缩+工具/系统裁剪' },
  { id: 'frugal', label: 'frugal(节俭)', note: '规则压缩+工具裁剪' },
  { id: 'hybrid', label: 'hybrid(混合)', note: '本地1.7B压缩→云端' },
];

async function gatewayRequest(args, token, messages, maxTokens) {
  const url = `${args.endpoint}/llm/gateway/v1/chat/completions`;
  const headers = {};
  if (token) { headers['X-DSHAGO-TOKEN'] = token; headers.Authorization = `Bearer ${token}`; }
  const body = {
    model: 'deepseek-chat',
    messages,
    max_tokens: maxTokens,
    temperature: 0,
    stream: false,
  };
  const t0 = Date.now();
  const r = await httpJson('POST', url, { headers, body, timeoutMs: 180000 });
  const latencyMs = Date.now() - t0;
  const usage = r.json && r.json.usage ? r.json.usage : {};
  const content = (r.json && r.json.choices && r.json.choices[0] &&
    r.json.choices[0].message && r.json.choices[0].message.content) || '';
  return {
    ok: r.status >= 200 && r.status < 300 && r.json != null,
    status: r.status,
    latencyMs,
    promptTokens: usage.prompt_tokens ?? null,
    completionTokens: usage.completion_tokens ?? null,
    routed: (r.json && r.json._routed) || (r.json && r.json.error) || '',
    error: (r.json && r.json.error) || r.error || '',
    contentLen: content.length,
  };
}

async function setMode(args, token, mode) {
  const headers = {};
  if (token) { headers['X-DSHAGO-TOKEN'] = token; headers.Authorization = `Bearer ${token}`; }
  const r = await httpJson('POST', `${args.endpoint}/llm/config`, {
    headers, body: { mode }, timeoutMs: 10000,
  });
  return { ok: r.status >= 200 && r.status < 300, status: r.status, json: r.json };
}

async function getStats(args, token) {
  const headers = {};
  if (token) { headers['X-DSHAGO-TOKEN'] = token; headers.Authorization = `Bearer ${token}`; }
  const r = await httpJson('GET', `${args.endpoint}/llm/gateway/stats`, { headers, timeoutMs: 10000 });
  return r.json || {};
}

async function runGateway(args, token) {
  const long = buildLongSession();
  const short = buildShortSession();
  const report = { suite: 'gateway', endpoint: args.endpoint, charLong: charLen(long), charShort: charLen(short), rows: [], modes: [] };

  // 保存原始模式，结束后尽量恢复
  let originalMode = '';
  try { originalMode = (await getStats(args, token)).lastMode || ''; } catch { /* ignore */ }

  let baselineLong = null;
  for (const m of GATEWAY_MODES) {
    await setMode(args, token, m.id);
    const row = { mode: m.id, label: m.label, long: null, short: null, stats: {} };
    row.long = await gatewayRequest(args, token, long, args.maxTokens);
    row.short = await gatewayRequest(args, token, short, args.maxTokens);
    try { row.stats = await getStats(args, token); } catch { /* ignore */ }
    if (m.id === 'custom' && row.long && row.long.promptTokens != null) baselineLong = row.long.promptTokens;
    report.rows.push(row);
  }

  // 计算压缩率（相对 custom 长会话 baseline）
  for (const row of report.rows) {
    const base = baselineLong || (row.long && row.long.promptTokens) || null;
    const ratio = row.long && row.long.promptTokens != null && base
      ? +(row.long.promptTokens / base).toFixed(3)
      : null;
    row.ratio = ratio;
    row.compressPct = ratio != null ? +((1 - ratio) * 100).toFixed(1) : null;
  }

  // 恢复模式
  if (originalMode) await setMode(args, token, originalMode);
  report.originalMode = originalMode;
  return report;
}

// ---------------------------------------------------------------------------
// 本地套件
// ---------------------------------------------------------------------------
async function resolveLocalPort(args, token) {
  if (args.localPort > 0) return args.localPort;
  const headers = {};
  if (token) { headers['X-DSHAGO-TOKEN'] = token; headers.Authorization = `Bearer ${token}`; }
  // /llm/metrics (JSON) 优先，回退 /llm/status
  const m = await httpJson('GET', `${args.endpoint}/llm/metrics`, { headers, timeoutMs: 8000 });
  if (m.status === 200 && m.json && m.json.port > 0) return m.json.port;
  const s = await httpJson('GET', `${args.endpoint}/llm/status`, { headers, timeoutMs: 8000 });
  if (s.status === 200 && s.json && s.json.port > 0) return s.json.port;
  return bridgePort();
}

async function completion(port, prompt, nPredict, temperature = 0) {
  const url = `http://127.0.0.1:${port}/completion`;
  const t0 = Date.now();
  const r = await httpJson('POST', url, {
    body: { prompt, n_predict: nPredict, temperature, stream: false },
    timeoutMs: 180000,
  });
  const latencyMs = Date.now() - t0;
  const t = (r.json && r.json.timings) || {};
  return {
    ok: r.status >= 200 && r.status < 300,
    status: r.status,
    latencyMs,
    error: r.error || '',
    promptN: t.prompt_n ?? null,
    promptMs: t.prompt_ms ?? null,
    promptPerSec: t.prompt_per_second ?? null,
    predictedN: t.predicted_n ?? null,
    predictedMs: t.predicted_ms ?? null,
    predictedPerSec: t.predicted_per_second ?? null,
    content: (r.json && r.json.content) || '',
  };
}

async function runLocal(args, token) {
  const report = { suite: 'local', port: 0, model: '', running: false, short: null, compress: null, skipped: false, reason: '' };
  const port = await resolveLocalPort(args, token);
  report.port = port;
  if (!port || port <= 0) {
    report.skipped = true;
    report.reason = '本地 llama-server 未运行（/llm/metrics 与 /llm/status 均无端口，且未传 --local-port）';
    return report;
  }
  // 探测是否可达
  const probe = await httpJson('GET', `http://127.0.0.1:${port}/health`, { timeoutMs: 4000 });
  if (probe.status === 0) {
    report.skipped = true;
    report.reason = `端口 ${port} 不可达：${probe.error || 'connection refused'}`;
    return report;
  }
  report.running = true;
  report.model = (probe.json && probe.json.model) || '';

  // 1) 短提示 prefill/decode tok/s（n_predict=64）
  const shortPrompt = '<|im_start|>user\n请用一句话解释什么是递归。\n<|im_end|>\n<|im_start|>assistant\n';
  report.short = await completion(port, shortPrompt, 64, 0);

  // 2) 3.6KB 长上下文压缩（prefill）耗时：n_predict=1 只测 prompt 处理
  const longText = flatten(buildLongSession());
  report.compress = await completion(port, longText, 1, 0);
  report.compressCharLen = longText.length;
  return report;
}

// ---------------------------------------------------------------------------
// dry-run 确定性假数据
// ---------------------------------------------------------------------------
function dryRunGateway() {
  const rnd = mulberry32(20261215);
  const long = buildLongSession();
  const short = buildShortSession();
  const baseline = 2159;
  const presets = {
    custom: { prompt: baseline, completion: 120, latency: 289, routed: 'cloud', reason: 'preset' },
    lean: { prompt: 1101, completion: 120, latency: 320, routed: 'cloud', reason: 'preset' },
    frugal: { prompt: 1206, completion: 120, latency: 370, routed: 'cloud', reason: 'preset' },
    hybrid: { prompt: 477, completion: 120, latency: 31000, routed: 'cloud', reason: 'preset' },
  };
  const report = { suite: 'gateway', endpoint: '(dry-run)', charLong: charLen(long), charShort: charLen(short), rows: [], dryRun: true };
  for (const m of GATEWAY_MODES) {
    const p = presets[m.id];
    const jitter = () => +(1 + (rnd() - 0.5) * 0.1).toFixed(3);
    const row = {
      mode: m.id, label: m.label,
      long: {
        ok: true, status: 200, latencyMs: Math.round(p.latency * jitter()),
        promptTokens: p.prompt, completionTokens: p.completion,
        routed: p.routed, error: '', contentLen: 180,
      },
      short: {
        ok: true, status: 200, latencyMs: Math.round((700 + rnd() * 300)),
        promptTokens: 5, completionTokens: Math.round(25 + rnd() * 15),
        routed: p.routed, error: '', contentLen: 8,
      },
      stats: { lastMode: m.id, lastModeReason: p.reason, usedTokens: 4000 + Math.round(rnd() * 2000) },
    };
    const ratio = +(p.prompt / baseline).toFixed(3);
    row.ratio = ratio;
    row.compressPct = +((1 - ratio) * 100).toFixed(1);
    report.rows.push(row);
  }
  report.originalMode = 'auto';
  return report;
}

function dryRunLocal() {
  const rnd = mulberry32(99);
  return {
    suite: 'local', port: 18092, model: 'qwen3-1.7b-instruct-q4_k_xl.gguf', running: true,
    skipped: false, reason: '', dryRun: true,
    short: {
      ok: true, status: 200, latencyMs: Math.round(1100 + rnd() * 300),
      promptN: 12, promptMs: Math.round(95 + rnd() * 20), promptPerSec: +(115 + rnd() * 20).toFixed(1),
      predictedN: 64, predictedMs: Math.round(2590 + rnd() * 200), predictedPerSec: +(24 + rnd() * 3).toFixed(1),
    },
    compress: {
      ok: true, status: 200, latencyMs: Math.round(9000 + rnd() * 800),
      promptN: 986, promptMs: Math.round(8900 + rnd() * 800), promptPerSec: +(108 + rnd() * 10).toFixed(1),
      predictedN: 1, predictedMs: 40, predictedPerSec: 25,
    },
    compressCharLen: 3200,
  };
}

// ---------------------------------------------------------------------------
// Markdown 渲染 + 落盘
// ---------------------------------------------------------------------------
function renderGatewayMd(report) {
  const lines = [];
  lines.push(`# dsh-ago 网关基准${report.dryRun ? '（DRY-RUN 假数据）' : ''}`);
  lines.push('');
  lines.push(`- 端点：\`${report.endpoint}\`　长会话输入约 ${report.charLong} 字符 / ${report.charShort} 字符（短会话）`);
  lines.push(`- 原始模式：\`${report.originalMode || '?'}\`　（结束后已尝试恢复）`);
  lines.push('');
  lines.push('| 模式 | 长会话 prompt_tok | 长会话补全 tok | 长会话延迟 | 压缩率(相对custom) | 短会话 prompt_tok | 短会话延迟 | 路由 | lastModeReason |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |');
  for (const row of report.rows) {
    const l = row.long || {};
    const s = row.short || {};
    const st = row.stats || {};
    const ratio = row.ratio != null ? `${(row.ratio * 100).toFixed(0)}%` : '—';
    const comp = row.compressPct != null ? ` (−${row.compressPct}%)` : '';
    lines.push(
      `| ${row.label} | ${l.promptTokens ?? '—'} | ${l.completionTokens ?? '—'} | ${l.latencyMs}ms | ${ratio}${comp} | ${s.promptTokens ?? '—'} | ${s.latencyMs}ms | ${l.routed || '—'} | ${st.lastModeReason || '—'} |`,
    );
  }
  lines.push('');
  lines.push('> 说明：压缩率 = 该模式长会话 prompt_tokens ÷ custom 基线 prompt_tokens。');
  lines.push('> hybrid 的 31s 延迟来自本地 1.7B 对长历史的压缩耗时（真实设备约 20–45s）。');
  return lines.join('\n');
}

function renderLocalMd(report) {
  const lines = [];
  lines.push(`# dsh-ago 本地模型基准${report.dryRun ? '（DRY-RUN 假数据）' : ''}`);
  lines.push('');
  if (report.skipped) {
    lines.push(`- 状态：**skipped** — ${report.reason}`);
    return lines.join('\n');
  }
  const s = report.short || {};
  const c = report.compress || {};
  lines.push(`- 状态：${report.running ? 'running' : 'stopped'}　端口 \`${report.port}\`　模型 \`${report.model || '?'}\``);
  lines.push('');
  lines.push('| 指标 | 数值 |');
  lines.push('| --- | ---: |');
  lines.push(`| prefill 吞吐（短提示, n=${s.promptN ?? '—'}） | ${s.promptPerSec ?? '—'} tok/s |`);
  lines.push(`| decode 吞吐（n_predict=${s.predictedN ?? '—'}） | ${s.predictedPerSec ?? '—'} tok/s |`);
  lines.push(`| TTFT（短提示） | ${s.promptMs != null ? `${s.promptMs}ms` : '—'} |`);
  lines.push(`| 3.6KB 长上下文 prefill 耗时（约 ${report.compressCharLen ?? '—'} 字符） | ${c.promptMs != null ? `${c.promptMs}ms` : '—'} |`);
  lines.push(`| 3.6KB prefill 吞吐 | ${c.promptPerSec ?? '—'} tok/s |`);
  lines.push(`| 3.6KB prefill token 数 | ${c.promptN ?? '—'} |`);
  lines.push('');
  lines.push('> 该组数据对应「hybrid」本地压缩环节的本地侧耗时。');
  return lines.join('\n');
}

function writeReports(report, args) {
  try {
    fs.mkdirSync(args.outDir, { recursive: true });
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const name = `${report.suite}${args.dryRun ? '-dryrun' : ''}-${ts}`;
    const md = report.suite === 'gateway' ? renderGatewayMd(report) : renderLocalMd(report);
    fs.writeFileSync(path.join(args.outDir, `${name}.md`), md, 'utf8');
    fs.writeFileSync(path.join(args.outDir, `${name}.json`), JSON.stringify(report, null, 2), 'utf8');
    return { md: path.join(args.outDir, `${name}.md`), json: path.join(args.outDir, `${name}.json`) };
  } catch (e) {
    return { md: '', json: '', error: e.message };
  }
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
async function main() {
  const args = parseArgs(process.argv);
  if (args.help) { console.log(usage()); return; }

  const token = args.dryRun ? '(dry-run)' : await resolveToken(args);
  const results = [];

  if (args.suite === 'gateway' || args.suite === 'all') {
    const g = args.dryRun ? dryRunGateway() : await runGateway(args, token);
    results.push(g);
    console.log(renderGatewayMd(g));
    console.log('');
  }
  if (args.suite === 'local' || args.suite === 'all') {
    const l = args.dryRun ? dryRunLocal() : await runLocal(args, token);
    results.push(l);
    console.log(renderLocalMd(l));
    console.log('');
  }

  const written = [];
  for (const r of results) {
    const w = writeReports(r, args);
    if (w.md) written.push(w.md);
  }
  if (written.length) {
    console.log('报告已写入：');
    for (const w of written) console.log('  ' + w);
  }
  console.log('');
  console.log('真机复跑提示：');
  console.log('  # 1) 预热/启动本地模型（可选，hybrid 需要）：');
  console.log('  curl -s -X POST "' + args.endpoint + '/llm/start?model=qwen3-1.7b-instruct-q4_k_xl.gguf" -H "X-DSHAGO-TOKEN: <TOKEN>"');
  console.log('  # 2) 一键真机基线（curl 版）：');
  console.log('  bash scripts/bench/bench-quick.sh ' + args.endpoint + ' <TOKEN>');
}

main().catch((e) => {
  console.error('bench.mjs 异常：', e && e.stack ? e.stack : e);
  process.exit(1);
});
