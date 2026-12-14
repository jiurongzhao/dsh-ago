#!/usr/bin/env node
/**
 * scripts/e2e/e2e.mjs — 可复跑真机 e2e 验收集（零依赖，Node >= 18 自带 fetch）
 *
 * 覆盖范围（release 回归用）：
 *   ① 启动/存活     web 根 + /__dshago/health
 *   ② 控制面        /__dshago/mode、/__dshago/v1/capabilities、/__dshago/flags
 *   ③ 自愈标记      /__dshago/metrics（dsh.alive / boot / uptimeSec）
 *   ④ 网关          /llm/gateway/v1/chat/completions（force:cloud）
 *   ⑤ 缓存          /llm/gateway/cache/probe
 *   ⑥ 本地模型(只读) /llm/config + /llm/status + /llm/metrics
 *   ⑦ 插件 shim     plugin/dshago-tool-rag 本地结构校验
 *   ⑧ 本地模型启停  /llm/start → force:local chat → /llm/stop（仅 --with-local）
 *
 * 鉴权约定：
 *   /llm/*        → 头 X-DSHAGO-TOKEN: <桥接令牌>
 *   /__dshago/*   → health/metrics 免鉴权；其余 gated 路由带头 X-Dshago-Ctrl: <控制票据>
 *   401 于 gated 路由 → SKIP（无控制票据）；404 于 cache-probe / v1 → SKIP（该部署未实现）
 *
 * CLI：
 *   --base <url>      控制服务基址，默认 http://127.0.0.1:18091
 *   --web  <url>      代理(web)基址，默认 http://127.0.0.1:8080
 *   --token <s>       桥接令牌（或 env DSHAGO_TOKEN）
 *   --ctrl  <s>       控制票据（或 env DSHAGO_CTRL）
 *   --with-local      执行本地模型启停闭环（默认关闭，仅只读探测）
 *   --with-writes     执行 mode 幂等回写 POST（默认关闭，纯只读）
 *   --json            额外写 reports/e2e-<时间戳>.json
 *   --timeout <ms>    单请求超时，默认 20000
 *
 * 退出码：0 当且仅当无 FAIL；有 FAIL 则非 0（SKIP 不影响退出码）。
 * 令牌/票据只以布尔形式出现在证据中，绝不打印明文。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const PLUGIN_DIR = path.join(REPO_ROOT, 'plugin', 'dshago-tool-rag');

const TTL_TOKEN = 'X-DSHAGO-TOKEN';
const HDR_CTRL = 'X-Dshago-Ctrl';

// ---------------------------------------------------------------- CLI
function printHelp() {
  console.log(`用法: node scripts/e2e/e2e.mjs [选项]
  --base <url>   控制服务基址（默认 http://127.0.0.1:18091）
  --web  <url>   代理(web)基址（默认 http://127.0.0.1:8080）
  --token <s>    桥接令牌（或 env DSHAGO_TOKEN）
  --ctrl  <s>    控制票据（或 env DSHAGO_CTRL）
  --with-local   执行本地模型启停闭环（默认只读，不启本地模型）
  --with-writes  执行 mode 幂等回写 POST（默认纯只读）
  --with-cloud   执行 force:cloud 网关聊天（默认 SKIP：测试纪律只用本地/第三方，避免误用官方 API）
  --json         额外写 scripts/e2e/reports/e2e-<时间戳>.json
  --timeout <ms> 单请求超时（默认 20000）`);
}

function parseArgs(argv) {
  const a = {
    base: 'http://127.0.0.1:18091',
    web: 'http://127.0.0.1:8080',
    token: '', ctrl: '',
    withLocal: false, withWrites: false, withCloud: false, json: false,
    timeoutMs: 20000,
  };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    const next = () => argv[++i];
    if (v === '--base') a.base = next();
    else if (v === '--web') a.web = next();
    else if (v === '--token') a.token = next();
    else if (v === '--ctrl') a.ctrl = next();
    else if (v === '--with-local') a.withLocal = true;
    else if (v === '--with-writes') a.withWrites = true;
    else if (v === '--with-cloud') a.withCloud = true;
    else if (v === '--json') a.json = true;
    else if (v === '--timeout') a.timeoutMs = Number(next() || 20000);
    else if (v === '-h' || v === '--help') { printHelp(); process.exit(0); }
  }
  a.token = a.token || process.env.DSHAGO_TOKEN || '';
  a.ctrl = a.ctrl || process.env.DSHAGO_CTRL || '';
  return a;
}

// ---------------------------------------------------------------- http
async function req(method, url, { headers = {}, body, timeoutMs } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  const opts = { method, headers, signal: ctrl.signal };
  if (body !== undefined) {
    opts.body = typeof body === 'string' ? body : JSON.stringify(body);
    if (!opts.headers['content-type'] && !opts.headers['Content-Type']) {
      opts.headers['Content-Type'] = 'application/json';
    }
  }
  const start = Date.now();
  let status = 0, text = '', error = '';
  try {
    const res = await fetch(url, opts);
    status = res.status;
    text = await res.text();
  } catch (e) {
    error = String(e && e.message || e);
  }
  clearTimeout(t);
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status, text, json, error, ms: Date.now() - start };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- 测试用例
// 每个 run(ctx) 返回 { status:'PASS'|'FAIL'|'SKIP', note?, ...evidence }
const TESTS = [
  {
    id: 'web-root', name: '代理根可达',
    async run(c) {
      const r = await req('GET', `${c.web}/`, { timeoutMs: c.timeoutMs });
      if (r.status === 200) return { status: 'PASS', http: r.status, ms: r.ms };
      if (r.status === 0) return { status: 'FAIL', note: '连接失败', err: r.error, ms: r.ms };
      return { status: 'FAIL', http: r.status, ms: r.ms };
    },
  },
  {
    id: 'health', name: '控制面健康 (/__dshago/health)',
    async run(c) {
      const r = await req('GET', `${c.web}/__dshago/health`, { timeoutMs: c.timeoutMs });
      if (r.status === 200 && r.json && r.json.ok === true) {
        return { status: 'PASS', http: r.status, mode: r.json.mode, autoEnabled: r.json.autoEnabled, ms: r.ms };
      }
      return { status: 'FAIL', http: r.status, body: r.text.slice(0, 200), ms: r.ms };
    },
  },
  {
    id: 'mode', name: '档位读写 (/__dshago/mode)',
    async run(c) {
      const r = await req('GET', `${c.web}/__dshago/mode`, { headers: c.ctrlHeaders(), timeoutMs: c.timeoutMs });
      if (r.status === 401) return { status: 'SKIP', note: '无控制票据(401)' };
      if (r.status !== 200 || !r.json || r.json.ok !== true) {
        return { status: 'FAIL', http: r.status, body: r.text.slice(0, 200), ms: r.ms };
      }
      const tier = r.json.tier;
      const out = { status: 'PASS', http: r.status, tier, schema: r.json.schema, autoEnabled: r.json.autoEnabled, ms: r.ms };
      if (!c.withWrites) { out.note = '只读；幂等回写需 --with-writes'; return out; }
      const p = await req('POST', `${c.web}/__dshago/mode`, { headers: c.ctrlHeaders(), body: { tier }, timeoutMs: c.timeoutMs });
      if (p.status === 401) { out.note = '回写 SKIP：无控制票据(401)'; return out; }
      if (p.status !== 200 || !p.json || p.json.ok !== true) {
        return { status: 'FAIL', http: p.status, body: p.text.slice(0, 200), ms: p.ms, note: 'POST 同 tier 失败' };
      }
      out.postHttp = p.status; out.postTier = p.json.tier; out.note = `幂等回写 ${tier}`;
      return out;
    },
  },
  {
    id: 'capabilities', name: '能力面 (/__dshago/v1/capabilities)',
    async run(c) {
      const r = await req('GET', `${c.web}/__dshago/v1/capabilities`, { headers: c.ctrlHeaders(), timeoutMs: c.timeoutMs });
      if (r.status === 401) return { status: 'SKIP', note: '无控制票据(401)' };
      if (r.status === 404) return { status: 'SKIP', note: '该部署未实现 v1 路由(404)', ms: r.ms };
      if (r.status === 200 && r.json && r.json.apiVersion === 'v1' && r.json.capabilities) {
        return { status: 'PASS', http: r.status, apiVersion: r.json.apiVersion, caps: Object.keys(r.json.capabilities).length, ms: r.ms };
      }
      return { status: 'FAIL', http: r.status, body: r.text.slice(0, 200), ms: r.ms };
    },
  },
  {
    id: 'metrics-selfheal', name: '自愈标记 (/__dshago/metrics)',
    async run(c) {
      const r = await req('GET', `${c.web}/__dshago/metrics`, { timeoutMs: c.timeoutMs });
      if (r.status !== 200 || !r.json || r.json.ok !== true) {
        return { status: 'FAIL', http: r.status, body: r.text.slice(0, 200), ms: r.ms };
      }
      const j = r.json;
      const alive = j.dsh && j.dsh.alive === true;
      const boot = j.boot && typeof j.boot.elapsedMs === 'number';
      const uptime = typeof j.uptimeSec === 'number';
      const ok = alive && boot && uptime;
      return { status: ok ? 'PASS' : 'FAIL', http: r.status, dshAlive: alive, bootElapsedMs: boot, uptimeSec: uptime, node: j.node, platform: j.platform, ms: r.ms };
    },
  },
  {
    id: 'flags', name: '运行标志 (/__dshago/flags)',
    async run(c) {
      const r = await req('GET', `${c.web}/__dshago/flags`, { headers: c.ctrlHeaders(), timeoutMs: c.timeoutMs });
      if (r.status === 401) return { status: 'SKIP', note: '无控制票据(401)' };
      if (r.status === 200 && r.json && r.json.ok === true && r.json.flags) {
        return { status: 'PASS', http: r.status, flagKeys: Object.keys(r.json.flags).length, ports: r.json.ports, ms: r.ms };
      }
      return { status: 'FAIL', http: r.status, body: r.text.slice(0, 200), ms: r.ms };
    },
  },
  {
    id: 'gateway-chat', name: '网关聊天 (force:cloud)',
    async run(c) {
      if (!c.withCloud) return { status: 'SKIP', note: '未启用 --with-cloud（避免用官方/云端 API 做测试）' };
      if (!c.token) return { status: 'SKIP', note: '无桥接令牌' };
      const body = { model: 'deepseek-chat', messages: [{ role: 'user', content: '只回复两个字：收到' }], max_tokens: 16, temperature: 0, force: 'cloud', cache: false };
      const r = await req('POST', `${c.base}/llm/gateway/v1/chat/completions`, { headers: c.tokenHeaders(), body, timeoutMs: c.timeoutMs });
      if (r.status === 401) return { status: 'SKIP', note: '无桥接令牌(401)' };
      if (r.status === 200 && r.json && Array.isArray(r.json.choices) && r.json.choices.length > 0) {
        const content = r.json.choices[0]?.message?.content ?? '';
        return { status: 'PASS', http: r.status, model: r.json.model, replyLen: content.length, ms: r.ms };
      }
      return { status: 'FAIL', http: r.status, body: r.text.slice(0, 200), ms: r.ms };
    },
  },
  {
    id: 'cache-probe', name: '缓存探测 (/llm/gateway/cache/probe)',
    async run(c) {
      if (!c.token) return { status: 'SKIP', note: '无桥接令牌' };
      const r = await req('GET', `${c.base}/llm/gateway/cache/probe?text=ping`, { headers: c.tokenHeaders(), timeoutMs: c.timeoutMs });
      if (r.status === 401) return { status: 'SKIP', note: '无桥接令牌(401)' };
      if (r.status === 404) return { status: 'SKIP', note: '该部署未实现缓存探测(404)', ms: r.ms };
      if (r.status === 200 && r.json && r.json.ok === true && typeof r.json.wouldHit === 'boolean') {
        return { status: 'PASS', http: r.status, wouldHit: r.json.wouldHit, top1: r.json.top1, ms: r.ms };
      }
      return { status: 'FAIL', http: r.status, body: r.text.slice(0, 200), ms: r.ms };
    },
  },
  {
    id: 'local-readonly', name: '本地模型只读 (/llm/config+status+metrics)',
    async run(c) {
      if (!c.token) return { status: 'SKIP', note: '无桥接令牌' };
      const cfg = await req('POST', `${c.base}/llm/config`, { headers: c.tokenHeaders(), body: {}, timeoutMs: c.timeoutMs });
      if (cfg.status === 401) return { status: 'SKIP', note: '无桥接令牌(401)' };
      const st = await req('GET', `${c.base}/llm/status`, { headers: c.tokenHeaders(), timeoutMs: c.timeoutMs });
      const mt = await req('GET', `${c.base}/llm/metrics`, { headers: c.tokenHeaders(), timeoutMs: c.timeoutMs });
      const residency = cfg.json && ['off', 'ondemand', 'always'].includes(cfg.json.localResidency);
      const ok = cfg.status === 200 && cfg.json && cfg.json.ok === true && residency
        && st.status === 200 && st.json && st.json.ok === true && typeof st.json.running === 'boolean'
        && mt.status === 200 && mt.json && mt.json.ok === true && typeof mt.json.degraded === 'boolean';
      return {
        status: ok ? 'PASS' : 'FAIL',
        http: { config: cfg.status, status: st.status, metrics: mt.status },
        localResidency: cfg.json && cfg.json.localResidency,
        idleUnloadMs: cfg.json && cfg.json.idleUnloadMs,
        running: st.json && st.json.running,
        ms: Math.max(cfg.ms, st.ms, mt.ms),
      };
    },
  },
  {
    id: 'plugin-shim', name: '插件 shim (plugin/dshago-tool-rag 本地校验)',
    async run() {
      const files = ['package.json', 'cordis.patch.yml', 'index.js'];
      const missing = files.filter((f) => !fs.existsSync(path.join(PLUGIN_DIR, f)));
      if (missing.length) return { status: 'FAIL', note: `缺失: ${missing.join(',')}`, dir: PLUGIN_DIR };
      let pkg = null, pkgErr = '';
      try { pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'package.json'), 'utf8')); }
      catch (e) { pkgErr = String(e); }
      const patch = fs.readFileSync(path.join(PLUGIN_DIR, 'cordis.patch.yml'), 'utf8');
      const nameOk = pkg && typeof pkg.name === 'string' && pkg.name.startsWith('@dshago/');
      const verOk = pkg && typeof pkg.version === 'string';
      const patchOk = patch.includes('dshago-tool-rag');
      const ok = nameOk && verOk && patchOk;
      return { status: ok ? 'PASS' : 'FAIL', name: pkg && pkg.name, version: pkg && pkg.version, pkgErr, patchOk, nameOk, verOk };
    },
  },
  {
    id: 'local-model-cycle', name: '本地模型启停闭环 (--with-local)',
    async run(c) {
      if (!c.withLocal) return { status: 'SKIP', note: '未启用 --with-local' };
      if (!c.token) return { status: 'SKIP', note: '无桥接令牌' };
      const start = await req('POST', `${c.base}/llm/start`, { headers: c.tokenHeaders(), body: {}, timeoutMs: c.timeoutMs });
      if (start.status === 401) return { status: 'SKIP', note: '无桥接令牌(401)' };
      if (start.status !== 200 || !start.json || start.json.ok !== true) {
        return { status: 'FAIL', http: start.status, body: start.text.slice(0, 200), ms: start.ms, note: '/llm/start 失败' };
      }
      // 等待 running
      let running = false, pollMs = 0;
      const deadline = Date.now() + 60000;
      while (Date.now() < deadline) {
        const s = await req('GET', `${c.base}/llm/status`, { headers: c.tokenHeaders(), timeoutMs: c.timeoutMs });
        if (s.json && s.json.running === true) { running = true; break; }
        await sleep(1000);
      }
      if (!running) return { status: 'FAIL', note: '/llm/start 后 60s 未 running' };
      const chat = await req('POST', `${c.base}/llm/gateway/v1/chat/completions`, {
        headers: c.tokenHeaders(),
        body: { model: 'local', messages: [{ role: 'user', content: '只回复两个字：收到' }], max_tokens: 16, temperature: 0, force: 'local', cache: false },
        timeoutMs: c.timeoutMs,
      });
      const chatOk = chat.status === 200 && chat.json && Array.isArray(chat.json.choices) && chat.json.choices.length > 0;
      const stop = await req('POST', `${c.base}/llm/stop`, { headers: c.tokenHeaders(), body: {}, timeoutMs: c.timeoutMs });
      const stopOk = stop.status === 200 && stop.json && stop.json.ok === true;
      const ok = chatOk && stopOk;
      return { status: ok ? 'PASS' : 'FAIL', chatHttp: chat.status, chatOk, stopHttp: stop.status, stopOk, ms: Math.max(start.ms, chat.ms, stop.ms) };
    },
  },
];

// ---------------------------------------------------------------- main
async function main() {
  const args = parseArgs(process.argv.slice(2));
  const ctx = {
    ...args,
    tokenHeaders: () => ({ [TTL_TOKEN]: args.token }),
    ctrlHeaders: () => ({ [HDR_CTRL]: args.ctrl }),
  };

  console.log('==============================================================');
  console.log(' dshago 真机 e2e 验收集');
  console.log(` node=${process.version}  base=${args.base}  web=${args.web}`);
  console.log(` token=${args.token ? '已提供' : '缺失'}  ctrl=${args.ctrl ? '已提供' : '缺失'}  with-local=${args.withLocal}  with-writes=${args.withWrites}`);
  console.log('==============================================================');

  const results = [];
  const t0 = Date.now();
  for (const t of TESTS) {
    let rec;
    try {
      rec = await t.run(ctx);
    } catch (e) {
      rec = { status: 'FAIL', note: `异常: ${String(e && e.message || e)}` };
    }
    rec.id = t.id; rec.name = t.name;
    results.push(rec);
  }
  const totalMs = Date.now() - t0;

  const pass = results.filter((r) => r.status === 'PASS').length;
  const fail = results.filter((r) => r.status === 'FAIL').length;
  const skip = results.filter((r) => r.status === 'SKIP').length;

  // 表格输出
  const W = Math.max(...results.map((r) => r.name.length), 8);
  console.log('');
  console.log(` ${'用例'.padEnd(W)}  结果   证据摘要`);
  console.log(` ${'-'.repeat(W)}  ------  ------------------------------`);
  for (const r of results) {
    const { id, name, status, ...ev } = r;
    const tail = Object.entries(ev)
      .filter(([k]) => !['note'].includes(k))
      .slice(0, 4)
      .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`)
      .join(' ');
    const note = r.note ? `  [${r.note}]` : '';
    console.log(` ${name.padEnd(W)}  ${status.padEnd(6)} ${tail}${note}`);
  }
  console.log('');
  console.log(` 结果: PASS=${pass}  FAIL=${fail}  SKIP=${skip}  总耗时=${totalMs}ms`);

  if (args.json) {
    const dir = path.join(__dirname, 'reports');
    fs.mkdirSync(dir, { recursive: true });
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const file = path.join(dir, `e2e-${ts}.json`);
    const report = {
      generatedAt: new Date().toISOString(),
      node: process.version,
      base: args.base, web: args.web,
      withLocal: args.withLocal, withWrites: args.withWrites,
      tokenProvided: !!args.token, ctrlProvided: !!args.ctrl,
      summary: { pass, fail, skip, totalMs },
      results,
    };
    fs.writeFileSync(file, JSON.stringify(report, null, 2) + '\n');
    console.log(` 报告已写入: ${file}`);
  }

  process.exit(fail === 0 ? 0 : 1);
}

main();
