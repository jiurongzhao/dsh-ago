#!/usr/bin/env node
// docs-lint.mjs — 文档一致性 / 链接检查工具（零依赖，仅 node:fs / node:path）。
// 扫描 README.md、GITHUB-ABOUT.md、docs/INDEX.md 与 docs/**/*.md，
// 检查断链、旧数字残留、敏感值、INDEX 收录完整性与占位符统计。
// 用法：node scripts/docs-lint.mjs [--json] [--out <path>] [--whitelist a,b]
// 退出码：0 仅当无 error。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// —— 配置 ——
// 允许被「未收录」检查忽略的文档 basename（例如已合并的旧稿）。
const WHITELIST = new Set();

// 旧数字 / 旧版本残留（error，期望 0 命中）。
const OLD_PATTERNS = [
  { id: 'old-bytes-1432104968', re: /1,432,104,968/g },
  { id: 'old-bytes-raw', re: /1432104968/g },
  { id: 'old-sha-514533ac', re: /514533ac/gi },
  { id: 'old-runtime-20261214', re: /runtime-20261214/g },
];

// 敏感值（error；只报文件/行，不打印完整值）。
const SENSITIVE_PATTERNS = [
  { id: 'secret-8f6b4500', re: /8f6b4500/gi },
  { id: 'secret-sk-key', re: /(?<![A-Za-z0-9])sk-[A-Za-z0-9]{20,}/g },
  { id: 'secret-sk-proj', re: /(?<![A-Za-z0-9])sk-proj-[A-Za-z0-9_-]{20,}/g },
  { id: 'secret-github-pat', re: /github_pat_/g },
  { id: 'secret-ghp', re: /ghp_[A-Za-z0-9]{20,}/g },
];

const PLACEHOLDER_PATTERNS = ['TODO', 'TBD', '进行中', 'pending'];
const INDEX_SELF = 'INDEX.md';

const LINK_RE = /!?\[[^\]\n]*\]\(([^)\n]*)\)/g;

function collectMdFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectMdFiles(p));
    else if (entry.name.endsWith('.md')) out.push(p);
  }
  return out;
}

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length;
}

// 解析并解析链接目标；返回 {target, resolved} 或 null（应忽略）。
function resolveLink(fileAbs, target) {
  let t = target.trim();
  if (t.startsWith('<') && t.endsWith('>')) t = t.slice(1, -1);
  t = t.trim();
  if (!t) return null;
  // 去掉可选 title（"..." 或 '...'）与锚点/查询。
  const ws = t.search(/\s/);
  if (ws >= 0) t = t.slice(0, ws);
  if (!t) return null;
  const hash = t.indexOf('#');
  if (hash >= 0) t = t.slice(0, hash);
  if (!t) return null; // 纯锚点
  if (/^(https?|mailto|data):/i.test(t)) return null;
  const q = t.indexOf('?');
  if (q >= 0) t = t.slice(0, q);
  if (!t) return null;
  let decoded = t;
  try { decoded = decodeURIComponent(t); } catch { /* 保留原样 */ }
  const resolved = path.resolve(path.dirname(fileAbs), decoded);
  return { target: t, resolved };
}

function parseArgs(argv) {
  const opts = { json: false, out: null, whitelist: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--out') { opts.out = argv[++i]; }
    else if (a.startsWith('--out=')) opts.out = a.slice(6);
    else if (a.startsWith('--whitelist=')) {
      opts.whitelist.push(...a.slice(11).split(',').map((s) => s.trim()).filter(Boolean));
    }
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  for (const w of opts.whitelist) WHITELIST.add(w);

  const docs = collectMdFiles(path.join(ROOT, 'docs'));
  const rel = (p) => path.relative(ROOT, p);
  const scanned = [
    path.join(ROOT, 'README.md'),
    path.join(ROOT, 'GITHUB-ABOUT.md'),
    ...docs,
  ];

  const errors = [];
  const warnings = [];

  // —— 检查 1：相对链接存在性（覆盖 README/INDEX 对 docs/*.md 的前向引用）——
  const broken = [];
  for (const f of scanned) {
    if (!fs.existsSync(f)) continue;
    const text = fs.readFileSync(f, 'utf8');
    let m;
    LINK_RE.lastIndex = 0;
    while ((m = LINK_RE.exec(text))) {
      const r = resolveLink(f, m[1]);
      if (!r) continue;
      if (!fs.existsSync(r.resolved)) {
        const line = lineOf(text, m.index);
        broken.push({ file: rel(f), line, target: r.target, resolved: r.resolved });
      }
    }
  }
  for (const b of broken) {
    errors.push({ kind: 'broken-link', file: b.file, line: b.line,
      message: `链接目标不存在：${b.target}` });
  }

  // —— 检查 2：反向收录（docs/*.md 是否出现在 INDEX.md）——
  const indexPath = path.join(ROOT, 'docs', INDEX_SELF);
  const indexText = fs.readFileSync(indexPath, 'utf8');
  const unindexed = [];
  for (const d of docs) {
    const base = path.basename(d);
    if (base === INDEX_SELF) continue;
    if (WHITELIST.has(base)) continue;
    if (!indexText.includes(base)) unindexed.push(rel(d));
  }
  for (const u of unindexed) {
    warnings.push({ kind: 'unindexed', file: u, line: null,
      message: 'docs 文档未收录进 docs/INDEX.md' });
  }

  // —— 检查 3：INDEX 声明总数 vs 实际 ——
  const declared = /(\d+)\s*篇/.exec(indexText);
  const excludesSelf = /不含本索引|不含\s*INDEX|excluding\s+itself/i.test(indexText);
  const docsCount = docs.length;
  const expected = excludesSelf ? docsCount - 1 : docsCount;
  if (declared) {
    const n = Number(declared[1]);
    if (n !== expected) {
      errors.push({ kind: 'index-count', file: 'docs/INDEX.md', line: lineOf(indexText, declared.index),
        message: `声明「${n} 篇」与实际不符：docs/*.md 共 ${docsCount} 篇${excludesSelf ? `（不含 INDEX 自身应为 ${expected}）` : ''}` });
    }
  } else {
    errors.push({ kind: 'index-count', file: 'docs/INDEX.md', line: 1,
      message: '未能在 INDEX.md 顶部解析到「N 篇」声明' });
  }

  // —— 检查 4：旧数字 / 旧版本残留（error）——
  for (const f of scanned) {
    const text = fs.readFileSync(f, 'utf8');
    for (const p of OLD_PATTERNS) {
      p.re.lastIndex = 0;
      let m;
      while ((m = p.re.exec(text))) {
        errors.push({ kind: 'old-value', file: rel(f), line: lineOf(text, m.index),
          message: `旧数字/旧版本残留：${p.id}` });
      }
    }
  }

  // —— 检查 5：敏感值（error，不打印值）——
  for (const f of scanned) {
    const text = fs.readFileSync(f, 'utf8');
    for (const p of SENSITIVE_PATTERNS) {
      p.re.lastIndex = 0;
      let m;
      while ((m = p.re.exec(text))) {
        errors.push({ kind: 'sensitive', file: rel(f), line: lineOf(text, m.index),
          message: `疑似敏感值：${p.id}` });
      }
    }
  }

  // —— 检查 6：占位符统计（信息性）——
  const placeholders = {};
  for (const pat of PLACEHOLDER_PATTERNS) {
    let count = 0;
    const re = new RegExp(pat, 'gi');
    for (const f of scanned) {
      const text = fs.readFileSync(f, 'utf8');
      re.lastIndex = 0;
      while (re.exec(text)) count++;
    }
    placeholders[pat] = count;
  }

  const errorCount = errors.length;
  const warningCount = warnings.length;

  const report = {
    scannedFiles: scanned.length,
    docsCount,
    indexDeclaredCount: declared ? Number(declared[1]) : null,
    indexExcludesSelf: excludesSelf,
    errors,
    warnings,
    placeholders,
    summary: { errorCount, warningCount },
  };

  // 控制台摘要
  const lines = [];
  lines.push(`扫描文档：${scanned.length}（含 docs/*.md ${docsCount} 篇）`);
  lines.push(`错误：${errorCount}，警告：${warningCount}`);
  for (const e of errors) lines.push(`  [E] ${e.file}${e.line ? ':' + e.line : ''} ${e.message}`);
  for (const w of warnings) lines.push(`  [W] ${w.file} ${w.message}`);
  const ph = Object.entries(placeholders).map(([k, v]) => `${k}=${v}`).join(' ');
  lines.push(`占位符：${ph}`);
  console.log(lines.join('\n'));

  // JSON 输出
  if (opts.json) {
    const out = path.resolve(opts.out || path.join(__dirname, 'docs-lint-report.json'));
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
    console.log(`\n报告已写入：${out}`);
  }

  process.exit(errorCount === 0 ? 0 : 1);
}

main();
