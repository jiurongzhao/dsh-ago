#!/usr/bin/env node
/**
 * control/ast-loader.mjs — AST 逐语句插桩 load 钩子（task-70）
 *
 * 用 `node:module` 的 `registerHooks()` 注册 load 钩子（DSHAGO_AST=on 才生效）：
 *   - 仅对白名单模块（url 子串匹配）做源码变换；
 *   - 变换失败透传原文（fail-open）；
 *   - 注入 `import { __opstmt } from "<runtimeUrl>"`，钩子写 FeedbackBus grain=statement。
 *
 * 使用：NODE_OPTIONS="--import <本文件>" DSHAGO_AST=on node ...
 *
 * 注：task 原文写「module.register load 钩子」，但 Node 26.14 中 `register()`（异步
 * loader，DEP0205）在 bootstrap 阶段即抛 ERR_UNSUPPORTED_RESOLVE_REQUEST
 * （specifier 被序列化为 '[object Object]'，实测最小用例同样崩溃）。因此本 PoC 采用
 * `registerHooks()` 同步 load 钩子——语义等价、与 control/hook.mjs、flock-loader.mjs
 * 同一条同步链（LIFO 共存）。详见 ast-report.md §5。
 */

import { registerHooks } from 'node:module';
import { basename } from 'node:path';
import { instrumentSource } from './ast/instrument.mjs';

const RUNTIME_URL = new URL('./ast/runtime.mjs', import.meta.url).href;

// 白名单：url 子串 → { file, parentId }。file 作为 path 的 "file:line:col" 前缀；
// parentId 为 statement grain 的 atom/op id。
const DEFAULT_WHITELIST = [
  { match: 'control/ast/fixture.mjs', file: 'control/ast/fixture.mjs', parentId: 'ast.fixture' },
];

function whitelist() {
  const env = process.env.DSHAGO_AST_WHITELIST;
  if (env) {
    // 形如 "substr:parentId,substr2:parentId2"
    return env.split(',').filter(Boolean).map((item) => {
      const idx = item.indexOf(':');
      const match = idx === -1 ? item : item.slice(0, idx);
      const parentId = idx === -1 ? null : item.slice(idx + 1);
      return { match, file: match, parentId: parentId || null };
    });
  }
  return DEFAULT_WHITELIST;
}

export function isEnabled() {
  return process.env.DSHAGO_AST === 'on';
}

export function findEntry(url) {
  if (!isEnabled()) return null;
  return whitelist().find((w) => url.includes(w.match)) ?? null;
}

/**
 * applyTransform(source, url) → { code, instrumented, reason?, report? }
 * 白名单外 / 开关关 / 变换异常 → instrumented=false 且 code=原文（fail-open）。
 */
export function applyTransform(source, url) {
  const entry = findEntry(url);
  if (!entry) {
    return { code: source, instrumented: false, reason: isEnabled() ? 'not-whitelisted' : 'disabled' };
  }
  try {
    const { code, report } = instrumentSource(String(source), {
      file: entry.file ?? basename(url),
      parentId: entry.parentId,
      runtimeUrl: RUNTIME_URL,
    });
    return { code, instrumented: true, report };
  } catch (e) {
    return { code: source, instrumented: false, reason: `fail-open: ${e?.message ?? e}` };
  }
}

export function load(url, context, nextLoad) {
  if (!isEnabled()) return nextLoad(url, context);
  const result = nextLoad(url, context);
  const entry = findEntry(url);
  if (!entry) return result;

  const { code, instrumented, reason } = applyTransform(String(result.source ?? ''), url);
  if (!instrumented) {
    if (reason && reason.startsWith('fail-open')) {
      try { process.stderr.write(`[ast] ${reason} (${url})\n`); } catch { /* ignore */ }
    }
    return result;
  }
  return { format: result.format ?? 'module', source: code, shortCircuit: true };
}

registerHooks({ load });
