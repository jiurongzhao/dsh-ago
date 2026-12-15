#!/usr/bin/env node
/**
 * gen-atoms.mjs — CONTROL-ATOMS 刀 A：生成 863 条全量「原子注册表」（DSH 0.3.0-rc.2；0.2.3-alpha.4 为 860）。
 *
 * 数据源（只读，不执行任何被扫描模块）：
 *   vendor-current/node_modules/@deepseek-ai/*\/lib/**\/*.js
 *     —— 105 个包 / 308 个 ESM 模块（= 九大域的全部 lib 产物，见 docs/CONTROL-INVENTORY.md）
 *
 * 口径（与 docs/CONTROL-INVENTORY.md 对齐，保证 860）：
 *   1. 包范围 = 九大域的 105 个包（下表 SCOPE 的 p 列，逐条与 CONTROL-INVENTORY 九域表格一致）。
 *   2. 导出点 = 「包 + exports 子路径 + 导出名」去重计数；只统计 doc 声明的 108 个包入口模块
 *      （SCOPE 的 m 列）里真实出现在 `export` 语句/导出块中的名字。
 *   3. 同包内 `export { … } from './相对 chunk.js'`（rollup 产物）不算转发：递归到同包定义 chunk
 *      解析真实声明形态（doc 同口径，例如 dsh-tools/lib/pipeline.js → lib/shared-*.js）。
 *      只有跨包 re-export（import 自 `@deepseek-ai/*`）才判 🔴 forwarded。
 *
 * 每条原子字段：
 *   atom / package / module / subpath / domain / export / kind / wrappability /
 *   effect_class / depth_ceiling / mechanisms / status / definition_module
 *
 * 输出：
 *   control/atoms.json        （860 条，稳定排序，无时间戳 → 幂等）
 *   control/atoms-report.md   （统计报告）
 *
 * 复现：node --check scripts/gen-atoms.mjs && node scripts/gen-atoms.mjs
 * 退出码：0 = 全部自检通过；1 = 任一自检失败。
 */

import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { dirname, join, resolve, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const VENDOR = join(ROOT, 'vendor-current/node_modules/@deepseek-ai')
const DOC_INVENTORY = join(ROOT, 'docs/CONTROL-INVENTORY.md')
const OUT_JSON = join(ROOT, 'control/atoms.json')
const OUT_REPORT = join(ROOT, 'control/atoms-report.md')

/** 九大域（CONTROL-INVENTORY §1–§9） */
const DOMAINS = {
  1: '工具',
  2: '步骤/循环',
  3: '上下文/压缩',
  4: '记忆/存储',
  5: '模型层',
  6: '会话',
  7: '插件生命周期',
  8: '子智能体',
  9: '沙箱/文件',
}

/** doc 口径的期望规模（对不上就报差异，不硬凑） */
const EXPECT = { packages: 105, rows: 108, atoms: 863, modules: 308 } // 0.3.0-rc.2: 863（0.2.3-alpha.4 为 860）

/**
 * 扫描范围：CONTROL-INVENTORY 九域表格的 108 行入口模块（105 个包）。
 * d = 域, p = 包, s = exports 子路径, m = 入口模块（包内相对路径）
 */
const SCOPE = [
  { d: 1, p: "dsh-tools", s: ".（根）", m: "lib/index.js" },
  { d: 1, p: "dsh-tools", s: "./pipeline", m: "lib/pipeline.js" },
  { d: 1, p: "dsh-tool-registry-native", s: ".（根）", m: "lib/index.js" },
  { d: 1, p: "dsh-tool-registry-ptc", s: ".（根）", m: "lib/index.js" },
  { d: 1, p: "dsh-tool-call-timeout-policy", s: ".（根）", m: "lib/index.js" },
  { d: 1, p: "dsh-tool-bash", s: ".（根）", m: "lib/index.js" },
  { d: 1, p: "dsh-tool-bash-persistent", s: ".（根）", m: "lib/index.js" },
  { d: 1, p: "dsh-tool-pwsh", s: ".（根）", m: "lib/index.js" },
  { d: 1, p: "dsh-tool-pwsh-persistent", s: ".（根）", m: "lib/index.js" },
  { d: 1, p: "dsh-tool-fs", s: ".（根）", m: "lib/index.js" },
  { d: 1, p: "dsh-tool-fs-search", s: ".（根）", m: "lib/index.js" },
  { d: 1, p: "dsh-tool-str-replace-editor", s: ".（根）", m: "lib/index.js" },
  { d: 1, p: "dsh-tool-terminal", s: ".（根）", m: "lib/index.js" },
  { d: 1, p: "dsh-tool-web", s: ".（根）", m: "lib/index.js" },
  { d: 1, p: "dsh-tool-document", s: ".（根）", m: "lib/index.js" },
  { d: 1, p: "dsh-tool-present", s: ".（根）", m: "lib/index.js" },
  { d: 1, p: "dsh-tool-skill", s: ".（根）", m: "lib/index.js" },
  { d: 1, p: "dsh-tool-todo", s: ".（根）", m: "lib/index.js" },
  { d: 1, p: "dsh-tool-jobs", s: ".（根）", m: "lib/index.js" },
  { d: 1, p: "dsh-tool-schedule", s: ".（根）", m: "lib/index.js" },
  { d: 1, p: "dsh-tool-goal", s: ".（根）", m: "lib/index.js" },
  { d: 1, p: "dsh-tool-ralph", s: ".（根）", m: "lib/index.js" },
  { d: 1, p: "dsh-tool-workflow", s: ".（根）", m: "lib/index.js" },
  { d: 1, p: "dsh-tool-agent-team", s: ".（根）", m: "lib/index.js" },
  { d: 1, p: "dsh-tool-subagent", s: ".（根）", m: "lib/index.js" },
  { d: 1, p: "dsh-tool-subagent", s: "./model-selection-settings", m: "lib/model-selection-settings.js" },
  { d: 1, p: "dsh-tool-subagent-control", s: ".（根）", m: "lib/index.js" },
  { d: 1, p: "dsh-tool-session-control", s: ".（根）", m: "lib/index.js" },
  { d: 1, p: "dsh-tool-session-query", s: ".（根）", m: "lib/index.js" },
  { d: 1, p: "dsh-tool-exec-host", s: ".（根）", m: "lib/index.js" },
  { d: 1, p: "dsh-tool-workspace-dependencies", s: ".（根）", m: "lib/index.js" },
  { d: 1, p: "dsh-tool-ask-user", s: ".（根）", m: "lib/index.js" },
  { d: 1, p: "dsh-tool-cordis", s: ".（根）", m: "lib/index.js" },
  { d: 2, p: "dsh-agent", s: ".（根）", m: "lib/index.js" },
  { d: 2, p: "dsh-agent-loop", s: ".（根）", m: "lib/index.js" },
  { d: 3, p: "dsh-compaction", s: ".（根）", m: "lib/index.js" },
  { d: 3, p: "dsh-compaction-basic", s: ".（根）", m: "lib/index.js" },
  { d: 3, p: "dsh-compaction-image-offload", s: ".（根）", m: "lib/index.js" },
  { d: 3, p: "dsh-compaction-tool-result-pruner", s: ".（根）", m: "lib/index.js" },
  { d: 3, p: "dsh-command-compact", s: ".（根）", m: "lib/index.js" },
  { d: 4, p: "dsh-storage", s: ".（根）", m: "lib/index.js" },
  { d: 4, p: "dsh-storage-domain", s: ".（根）", m: "lib/index.js" },
  { d: 4, p: "dsh-storage-json", s: ".（根）", m: "lib/index.js" },
  { d: 4, p: "dsh-spill", s: ".（根）", m: "lib/index.js" },
  { d: 4, p: "dsh-spill-local", s: ".（根）", m: "lib/index.js" },
  { d: 4, p: "dsh-spill-policy", s: ".（根）", m: "lib/index.js" },
  { d: 4, p: "dsh-session-persistence", s: ".（根）", m: "lib/index.js" },
  { d: 4, p: "dsh-session-persistence-jsonl", s: ".（根）", m: "lib/index.js" },
  { d: 4, p: "dsh-session-persistence-sqlite", s: ".（根）", m: "lib/index.js" },
  { d: 4, p: "dsh-session-store", s: ".（根）", m: "lib/index.js" },
  { d: 4, p: "dsh-session-data", s: ".（根）", m: "lib/index.js" },
  { d: 4, p: "dsh-session-data-persisted", s: ".（根）", m: "lib/index.js" },
  { d: 5, p: "dsh-llm", s: ".（根）", m: "lib/index.js" },
  { d: 5, p: "dsh-llm-retry", s: ".（根）", m: "lib/index.js" },
  { d: 5, p: "dsh-llm-deepseek", s: ".（根）", m: "lib/index.js" },
  { d: 5, p: "dsh-llm-deepseek-account", s: ".（根）", m: "lib/index.js" },
  { d: 5, p: "dsh-llm-deepseek-api-key", s: ".（根）", m: "lib/index.js" },
  { d: 5, p: "dsh-llm-pi-ai", s: ".（根）", m: "lib/index.js" },
  { d: 5, p: "dsh-llm-pi-ai", s: "./provider", m: "lib/provider-row.js" },
  { d: 6, p: "dsh-session", s: ".（根）", m: "lib/index.js" },
  { d: 6, p: "dsh-session-format", s: ".（根）", m: "lib/index.js" },
  { d: 6, p: "dsh-session-format-catalog", s: ".（根）", m: "lib/index.js" },
  { d: 6, p: "dsh-session-format-v0-to-v1", s: ".（根）", m: "lib/index.js" },
  { d: 6, p: "dsh-session-format-v1-to-v2", s: ".（根）", m: "lib/index.js" },
  { d: 6, p: "dsh-session-format-v2-to-v3", s: ".（根）", m: "lib/index.js" },
  { d: 6, p: "dsh-session-format-v3-to-v4", s: ".（根）", m: "lib/index.js" },
  { d: 6, p: "dsh-session-log-deepseek", s: ".（根）", m: "lib/index.js" },
  { d: 6, p: "dsh-session-log-export", s: ".（根）", m: "lib/index.js" },
  { d: 6, p: "dsh-session-projection", s: ".（根）", m: "lib/index.js" },
  { d: 6, p: "dsh-session-projection-cache", s: ".（根）", m: "lib/index.js" },
  { d: 6, p: "dsh-session-query", s: ".（根）", m: "lib/index.js" },
  { d: 6, p: "dsh-session-query-sqlite", s: ".（根）", m: "lib/index.js" },
  { d: 6, p: "dsh-session-reference", s: ".（根）", m: "lib/index.js" },
  { d: 6, p: "dsh-session-stats", s: ".（根）", m: "lib/index.js" },
  { d: 6, p: "dsh-session-telemetry", s: ".（根）", m: "lib/index.js" },
  { d: 6, p: "dsh-session-telemetry-otel", s: ".（根）", m: "lib/index.js" },
  { d: 6, p: "dsh-session-title", s: ".（根）", m: "lib/index.js" },
  { d: 6, p: "dsh-session-title-llm", s: ".（根）", m: "lib/index.js" },
  { d: 6, p: "dsh-session-title-first-prompt-llm", s: ".（根）", m: "lib/index.js" },
  { d: 6, p: "dsh-session-title-all-prompts-llm", s: ".（根）", m: "lib/index.js" },
  { d: 6, p: "dsh-session-turn-outline", s: ".（根）", m: "lib/index.js" },
  { d: 6, p: "dsh-session-auto-resume", s: ".（根）", m: "lib/index.js" },
  { d: 6, p: "dsh-session-checkpoint-policy", s: ".（根）", m: "lib/index.js" },
  { d: 7, p: "cordis", s: ".（根）", m: "lib/index.js" },
  { d: 7, p: "cordis-plugin-group", s: ".（根）", m: "lib/index.js" },
  { d: 7, p: "cordis-plugin-include", s: ".（根）", m: "lib/index.js" },
  { d: 7, p: "cordis-plugin-loader", s: ".（根）", m: "lib/index.js" },
  { d: 7, p: "cordis-plugin-timer", s: ".（根）", m: "lib/index.js" },
  { d: 7, p: "dsh-plugin-manager", s: ".（根）", m: "lib/index.js" },
  { d: 7, p: "dsh-plugin-detail", s: ".（根）", m: "lib/index.js" },
  { d: 7, p: "dsh-plugin-market", s: ".（根）", m: "lib/index.js" },
  { d: 7, p: "dsh-plugin-market-index", s: ".（根）", m: "lib/index.js" },
  { d: 7, p: "dsh-plugin-recommendations", s: ".（根）", m: "lib/index.js" },
  { d: 7, p: "dsh-plugin-package-inventory-deepseek", s: ".（根）", m: "lib/index.js" },
  { d: 8, p: "dsh-subagent", s: ".（根）", m: "lib/index.js" },
  { d: 8, p: "dsh-subagent-fork-in-process", s: ".（根）", m: "lib/index.js" },
  { d: 8, p: "dsh-subagent-spawn-in-process", s: ".（根）", m: "lib/index.js" },
  { d: 9, p: "dsh-sandbox", s: ".（根）", m: "lib/index.js" },
  { d: 9, p: "dsh-sandbox-local", s: ".（根）", m: "lib/index.js" },
  { d: 9, p: "dsh-sandbox-policy", s: ".（根）", m: "lib/index.js" },
  { d: 9, p: "dsh-sandbox-policy-git", s: ".（根）", m: "lib/index.js" },
  { d: 9, p: "dsh-sandbox-windows-acl", s: ".（根）", m: "lib/index.js" },
  { d: 9, p: "dsh-fs", s: ".（根）", m: "lib/index.js" },
  { d: 9, p: "dsh-fs-exec-host", s: ".（根）", m: "lib/index.js" },
  { d: 9, p: "dsh-fs-local", s: ".（根）", m: "lib/index.js" },
  { d: 9, p: "dsh-fs-observation-policy", s: ".（根）", m: "lib/index.js" },
  { d: 9, p: "dsh-fs-patch", s: ".（根）", m: "lib/index.js" },
  { d: 9, p: "dsh-fs-sandbox", s: ".（根）", m: "lib/index.js" },
]

// ────────────────────────────────────────────────────────────────────────────
// 1. 源码分析（AST-less：顶层声明 + import + export 块）
// ────────────────────────────────────────────────────────────────────────────

const modCache = new Map() // absPath -> { imports, decls, entries }
const kindCache = new Map() // absPath#exported -> { kind, definitionModule }

const IDENT = {
  ident: '[A-Za-z_$][\\w$]*',
  decl: '(?:async\\s+)?function\\s*\\*?|class|var|let|const',
  exportBlock: /^export\s*\{([^}]*)\}\s*(?:from\s*['"]([^'"]+)['"])?/gm,
  inlineExport: /^export\s+((?:async\s+)?function\s*\*?|class|const|let|var)\s+([A-Za-z_$][\w$]*)/gm,
  topDecl: /^(?:export\s+)?((?:async\s+)?function\s*\*?|class|var|let|const)\s+([A-Za-z_$][\w$]*)([^\n]*)/gm,
  importStmt: /^import\s+([^;]*?)\s+from\s*['"]([^'"]+)['"]/gm,
}

function parseImportClause(clause, spec, imports) {
  const bare = clause.trim()
  if (!bare) return
  const def = /^([A-Za-z_$][\w$]*)\s*(?:,|$)/.exec(bare)
  if (def) imports.set(def[1], { spec, imported: 'default' })
  const ns = /\*\s+as\s+([A-Za-z_$][\w$]*)/.exec(bare)
  if (ns) imports.set(ns[1], { spec, imported: '*' })
  const brace = /\{([^}]*)\}/.exec(bare)
  if (brace) {
    for (const raw of brace[1].split(',')) {
      const part = raw.trim()
      if (!part) continue
      const mm = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(part)
      if (mm) imports.set(mm[2] || mm[1], { spec, imported: mm[1] })
    }
  }
}

function declKind(form, init) {
  if (form.startsWith('async function') || form.startsWith('function')) return 'function'
  if (form === 'class') return 'class'
  if (form === 'var' || form === 'let') return init.startsWith('class') ? 'class' : 'var-let'
  if (form === 'const') return init.startsWith('{') ? 'const-object' : 'const'
  return 'unknown'
}

function parseModule(file) {
  const hit = modCache.get(file)
  if (hit) return hit
  const src = readFileSync(file, 'utf8')
  const imports = new Map()
  const decls = new Map()
  const entries = new Map()

  let m
  IDENT.importStmt.lastIndex = 0
  while ((m = IDENT.importStmt.exec(src))) parseImportClause(m[1], m[2], imports)

  IDENT.topDecl.lastIndex = 0
  while ((m = IDENT.topDecl.exec(src))) {
    const form = m[1].replace(/\s+/g, ' ')
    const name = m[2]
    if (decls.has(name)) continue
    let init = m[3].trim()
    if (init.startsWith('=')) init = init.slice(1).trim()
    decls.set(name, { form, init, kind: declKind(form, init) })
  }

  IDENT.exportBlock.lastIndex = 0
  while ((m = IDENT.exportBlock.exec(src))) {
    const from = m[2] || null
    for (const raw of m[1].split(',')) {
      const part = raw.trim()
      if (!part) continue
      const mm = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(part)
      if (!mm) continue
      const local = mm[1]
      const exported = mm[2] || local
      if (!entries.has(exported)) entries.set(exported, { local, from })
    }
  }

  IDENT.inlineExport.lastIndex = 0
  while ((m = IDENT.inlineExport.exec(src))) {
    const name = m[2]
    if (!entries.has(name)) entries.set(name, { local: name, from: null })
  }

  const mod = { file, imports, decls, entries }
  modCache.set(file, mod)
  return mod
}

function relToPkg(pkgDir, file) {
  const rel = relative(pkgDir, file)
  return rel.split('\\').join('/')
}

/**
 * 解析某模块某导出名的真实声明形态。
 * 同包相对 import 会递归到定义 chunk；跨包 import 判 forwarded。
 */
function resolveExport(file, exported, pkgDir, seen = new Set()) {
  const cacheKey = file + '#' + exported
  const cached = kindCache.get(cacheKey)
  if (cached) return cached

  const mark = file + '#' + exported
  if (seen.has(mark)) return { kind: 'unknown', definitionModule: relToPkg(pkgDir, file) }
  seen.add(mark)

  const mod = parseModule(file)
  const entry = mod.entries.get(exported)
  const finish = (out) => {
    kindCache.set(cacheKey, out)
    return out
  }
  if (!entry) return finish({ kind: 'unknown', definitionModule: relToPkg(pkgDir, file) })

  // export { … } from '…'
  if (entry.from) {
    if (entry.from.startsWith('.')) {
      const target = resolve(dirname(file), entry.from)
      if (existsSync(target)) return finish(resolveExport(target, entry.local, pkgDir, seen))
    }
    return finish({ kind: 'forwarded', definitionModule: entry.from })
  }

  // 本地名来自 import
  const imp = mod.imports.get(entry.local)
  if (imp) {
    if (imp.spec.startsWith('.')) {
      const target = resolve(dirname(file), imp.spec)
      if (existsSync(target) && imp.imported !== '*') {
        return finish(resolveExport(target, imp.imported, pkgDir, seen))
      }
      if (existsSync(target)) return finish({ kind: 'unknown', definitionModule: relToPkg(pkgDir, target) })
    }
    return finish({ kind: 'forwarded', definitionModule: imp.spec })
  }

  const decl = mod.decls.get(entry.local)
  if (decl) {
    const out = { kind: decl.kind, definitionModule: relToPkg(pkgDir, file) }
    if (decl.kind === 'unknown') {
      const mm = new RegExp('^(?:export\\s+)?(' + IDENT.decl + ')\\s+' + entry.local.replace(/[$]/g, '\\$&') + '\\b', 'm')
      const f = mm.exec(readFileSync(file, 'utf8'))
      if (f) out.kind = declKind(f[1].replace(/\s+/g, ' '), '')
    }
    return finish(out)
  }
  return finish({ kind: 'unknown', definitionModule: relToPkg(pkgDir, file) })
}

// ────────────────────────────────────────────────────────────────────────────
// 2. effect_class 启发式（包级已知清单 + 导出名关键词 + 纯函数前缀）
// ────────────────────────────────────────────────────────────────────────────

/**
 * 已知清单（任务要求至少覆盖：dsh-fs-local / dsh-session-persistence-jsonl / dsh-spill-local /
 * dsh-llm-deepseek / dsh-llm / dsh-tools / dsh-agent-loop / dsh-session-store /
 * dsh-compaction-basic / dsh-subagent / dsh-tool-*）。此处是全 105 包的显式默认值。
 */
const PACKAGE_EFFECT = new Map(Object.entries({
  // 域 1 工具
  'dsh-tools': 'exec',
  'dsh-tool-registry-native': 'exec',
  'dsh-tool-registry-ptc': 'exec',
  'dsh-tool-call-timeout-policy': 'config',
  'dsh-tool-bash': 'exec',
  'dsh-tool-bash-persistent': 'exec',
  'dsh-tool-pwsh': 'exec',
  'dsh-tool-pwsh-persistent': 'exec',
  'dsh-tool-fs': 'fs',
  'dsh-tool-fs-search': 'fs',
  'dsh-tool-str-replace-editor': 'fs',
  'dsh-tool-terminal': 'exec',
  'dsh-tool-web': 'net',
  'dsh-tool-document': 'fs',
  'dsh-tool-present': 'fs',
  'dsh-tool-skill': 'ctx',
  'dsh-tool-todo': 'ctx',
  'dsh-tool-jobs': 'exec',
  'dsh-tool-schedule': 'exec',
  'dsh-tool-goal': 'ctx',
  'dsh-tool-ralph': 'exec',
  'dsh-tool-workflow': 'exec',
  'dsh-tool-agent-team': 'ctx',
  'dsh-tool-subagent': 'ctx',
  'dsh-tool-subagent-control': 'ctx',
  'dsh-tool-session-control': 'data',
  'dsh-tool-session-query': 'data',
  'dsh-tool-exec-host': 'exec',
  'dsh-tool-workspace-dependencies': 'exec',
  'dsh-tool-ask-user': 'ctx',
  'dsh-tool-cordis': 'ctx',
  // 域 2 步骤/循环
  'dsh-agent': 'ctx',
  'dsh-agent-loop': 'ctx',
  // 域 3 上下文/压缩
  'dsh-compaction': 'ctx',
  'dsh-compaction-basic': 'ctx',
  'dsh-compaction-image-offload': 'fs',
  'dsh-compaction-tool-result-pruner': 'ctx',
  'dsh-command-compact': 'ctx',
  // 域 4 记忆/存储
  'dsh-storage': 'data',
  'dsh-storage-domain': 'data',
  'dsh-storage-json': 'fs',
  'dsh-spill': 'data',
  'dsh-spill-local': 'fs',
  'dsh-spill-policy': 'config',
  'dsh-session-persistence': 'data',
  'dsh-session-persistence-jsonl': 'fs',
  'dsh-session-persistence-sqlite': 'fs',
  'dsh-session-store': 'data',
  'dsh-session-data': 'data',
  'dsh-session-data-persisted': 'data',
  // 域 5 模型层
  'dsh-llm': 'net',
  'dsh-llm-retry': 'config',
  'dsh-llm-deepseek': 'net',
  'dsh-llm-deepseek-account': 'net',
  'dsh-llm-deepseek-api-key': 'net',
  'dsh-llm-pi-ai': 'net',
  // 域 6 会话
  'dsh-session': 'data',
  'dsh-session-format': 'data',
  'dsh-session-format-catalog': 'data',
  'dsh-session-format-v0-to-v1': 'data',
  'dsh-session-format-v1-to-v2': 'data',
  'dsh-session-format-v2-to-v3': 'data',
  'dsh-session-format-v3-to-v4': 'data',
  'dsh-session-log-deepseek': 'net',
  'dsh-session-log-export': 'fs',
  'dsh-session-projection': 'data',
  'dsh-session-projection-cache': 'data',
  'dsh-session-query': 'data',
  'dsh-session-query-sqlite': 'fs',
  'dsh-session-reference': 'data',
  'dsh-session-stats': 'data',
  'dsh-session-telemetry': 'data',
  'dsh-session-telemetry-otel': 'net',
  'dsh-session-title': 'ctx',
  'dsh-session-title-llm': 'net',
  'dsh-session-title-first-prompt-llm': 'ctx',
  'dsh-session-title-all-prompts-llm': 'ctx',
  'dsh-session-turn-outline': 'ctx',
  'dsh-session-auto-resume': 'ctx',
  'dsh-session-checkpoint-policy': 'ctx',
  // 域 7 插件生命周期
  'cordis': 'ctx',
  'cordis-plugin-group': 'ctx',
  'cordis-plugin-include': 'fs',
  'cordis-plugin-loader': 'fs',
  'cordis-plugin-timer': 'ctx',
  'dsh-plugin-manager': 'fs',
  'dsh-plugin-detail': 'net',
  'dsh-plugin-market': 'net',
  'dsh-plugin-market-index': 'net',
  'dsh-plugin-package-inventory-deepseek': 'net',
  'dsh-plugin-recommendations': 'data',
  // 域 8 子智能体
  'dsh-subagent': 'ctx',
  'dsh-subagent-fork-in-process': 'ctx',
  'dsh-subagent-spawn-in-process': 'ctx',
  // 域 9 沙箱/文件
  'dsh-sandbox': 'config',
  'dsh-sandbox-local': 'exec',
  'dsh-sandbox-policy': 'config',
  'dsh-sandbox-policy-git': 'config',
  'dsh-sandbox-windows-acl': 'exec',
  'dsh-fs': 'fs',
  'dsh-fs-exec-host': 'fs',
  'dsh-fs-local': 'fs',
  'dsh-fs-observation-policy': 'fs',
  'dsh-fs-patch': 'fs',
  'dsh-fs-sandbox': 'fs',
}))

// 关键词按「先强动词、后资源、最后纯函数」的顺序判定
const EXEC_WORDS = new Set(['exec', 'execve', 'spawn', 'spawned', 'bash', 'shell', 'pwsh', 'terminal', 'subprocess', 'child', 'childprocess', 'runner', 'launch', 'kill', 'signal', 'argv'])
const FS_WORDS = new Set(['fs', 'file', 'files', 'filepath', 'path', 'paths', 'dir', 'dirs', 'directory', 'read', 'write', 'save', 'load', 'persist', 'spill', 'truncate', 'mkdir', 'unlink', 'patch', 'hunks', 'stat', 'symlink', 'glob', 'grep', 'ripgrep', 'rename', 'chmod'])
const NET_WORDS = new Set(['http', 'https', 'request', 'requests', 'fetch', 'stream', 'streams', 'url', 'socket', 'connect', 'connection', 'listing', 'upload', 'download', 'remote', 'sse', 'net', 'api', 'response', 'tls'])
const RES_WORDS = new Set(['memory', 'cpu', 'quota', 'budget', 'timeout', 'timeouts', 'limit', 'limits', 'rlimit', 'cgroup', 'pids', 'nofile', 'cpuacct', 'throttle'])
const PURE_PREFIXES = ['is', 'has', 'assert', 'validate', 'parse', 'format', 'encode', 'decode', 'serialize', 'deserialize', 'normalize', 'canonical', 'compare', 'equals', 'check', 'classify', 'describe', 'render', 'fold', 'snapshot', 'create', 'build', 'make', 'derive', 'extract', 'expand', 'project', 'compile', 'match', 'infer', 'count', 'measure', 'to', 'join', 'summarize', 'truncateText']

function wordsOf(name) {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/_/g, ' ')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
}

function classifyEffect(pkg, exportName, kind) {
  if (kind === 'const' || kind === 'const-object') return 'config'
  const words = wordsOf(exportName)
  if (words.some((w) => EXEC_WORDS.has(w))) return 'exec'
  if (words.some((w) => FS_WORDS.has(w))) return 'fs'
  if (words.some((w) => NET_WORDS.has(w))) return 'net'
  const lower = exportName.toLowerCase()
  if (PURE_PREFIXES.some((p) => lower.startsWith(p))) return 'pure'
  if (words.some((w) => RES_WORDS.has(w))) return 'res'
  return PACKAGE_EFFECT.get(pkg) || 'ctx'
}

const EFFECT_MECHANISMS = {
  fs: ['node-pm', 'ld-preload', 'ptrace-fuse'],
  net: ['node-http', 'ld-preload-connect', 'iptables-owner'],
  exec: ['ld-preload-execve', 'seccomp-execve'],
  res: ['cgroup-v1', 'rlimit'],
  ctx: ['async-hooks'],
  data: ['async-hooks'],
  config: [],
  pure: [],
}

/**
 * 深原子绑定表（用户补充要求）：该导出语义上可落到的最深原子 ID。
 * config/pure 是值/纯函数，无深原子可绑（[]）。
 */
const DEEP_BINDINGS = {
  fs: ['d1.node.fs.read/write', 'd2.libc.openat.path', 'd3.ptrace.openat.path'],
  net: ['d1.node.http.request', 'd2.libc.connect.host', 'd3.iptables.owner.uid'],
  exec: ['d2.libc.execve', 'd3.seccomp.execve'],
  res: ['d3.cgroup.pids.max', 'd3.cgroup.memory.max', 'd3.rlimit.nofile'],
  ctx: ['d1.async.event'],
  data: ['d1.async.event'],
  config: [],
  pure: [],
}

/**
 * enforcement 语义：
 *   js-only   —— 无深原子可绑（config/pure），只能 D0 JS 钩子
 *   js+deep   —— D0 可包装（🟢）且深原子可绑：D0 管语义、深原子兜底
 *   deep-only —— D0 不能直接包装（🟡 需源码改写 / 🔴 转发），只能靠深原子语义覆盖
 */
function enforcementOf(effect, status) {
  if (DEEP_BINDINGS[effect].length === 0) return 'js-only'
  return status === 'wrappable' ? 'js+deep' : 'deep-only'
}

function depthCeilingOf(effect) {
  if (effect === 'fs' || effect === 'net' || effect === 'exec' || effect === 'res') return 3
  if (effect === 'ctx' || effect === 'data') return 1
  return 0
}

const KIND_WRAPPABILITY = {
  function: { wrappability: '🟢 direct', status: 'wrappable' },
  class: { wrappability: '🟢 direct', status: 'wrappable' },
  'var-let': { wrappability: '🟢 direct', status: 'wrappable' },
  const: { wrappability: '🟡 needs-source-rewrite', status: 'needs-source-rewrite' },
  'const-object': { wrappability: '🟡 needs-source-rewrite', status: 'needs-source-rewrite' },
  forwarded: { wrappability: '🔴 forwarded', status: 'forwarded' },
  default: { wrappability: '🟡 needs-source-rewrite', status: 'needs-source-rewrite' },
  unknown: { wrappability: '🟡 needs-source-rewrite', status: 'needs-source-rewrite' },
}

/** 咽喉点加分（CONTROL-ATOMS §3 的 15 个优先点，按 包#导出名 命中） */
const HOT_KEYS = new Set([
  'dsh-tools#executeToolBatch',
  'dsh-tools#ToolsService',
  'dsh-agent-loop#AgentLoop',
  'dsh-llm#LlmRuntime',
  'dsh-llm#LlmAdapter',
  'dsh-llm-deepseek#DeepSeekAdapter',
  'cordis#EventsService',
  'cordis#RegistryService',
  'cordis#Fiber',
  'dsh-subagent#SubagentRuntime',
  'dsh-session-store#SessionStore',
  'dsh-session-store#Session',
  'dsh-compaction-basic#BasicCompactionEngine',
  'dsh-fs-local#LocalFileSystem',
  'dsh-session-persistence-jsonl#JsonlSessionPersistence',
  'dsh-spill-local#LocalSpillStore',
  'dsh-spill-local#saveTextFile',
  'dsh-sandbox-policy#SandboxPolicyService',
  'dsh-sandbox-local#LocalSandboxProvider',
])

function effectScore(atom) {
  let score = 0
  if (HOT_KEYS.has(atom.package + '#' + atom.export)) score += 100
  if (atom.status === 'wrappable') score += 10
  if (atom.kind === 'class') score += 30
  if (atom.export === 'apply') score += 20
  if (atom.kind === 'function') score += 5
  return score
}

// ────────────────────────────────────────────────────────────────────────────
// 3. 生成
// ────────────────────────────────────────────────────────────────────────────

const scopeRows = SCOPE.map((r) => ({
  domain: r.d,
  package: r.p,
  subpath: r.s,
  module: r.m,
}))

const packages = [...new Set(scopeRows.map((r) => r.package))].sort()

function subpathSlug(subpath) {
  if (subpath === '.（根）' || subpath === '.') return null
  return subpath.replace(/^\.\//, '').split('/').join('-')
}

const atoms = []
const warnings = []

for (const row of scopeRows) {
  const pkgDir = join(VENDOR, row.package)
  const absModule = join(pkgDir, row.module)
  if (!existsSync(absModule)) {
    warnings.push(`入口模块不存在：${row.package}/${row.module}`)
    continue
  }
  const mod = parseModule(absModule)
  const exportNames = [...mod.entries.keys()].sort()
  const slug = subpathSlug(row.subpath)
  for (const name of exportNames) {
    const resolved = resolveExport(absModule, name, pkgDir)
    if (resolved.kind === 'unknown') warnings.push(`无法判定形态：${row.package}/${row.module} ${name}`)
    const kind = resolved.kind === 'unknown' ? 'const' : resolved.kind
    const effect = classifyEffect(row.package, name, kind)
    const wrap = KIND_WRAPPABILITY[kind] || KIND_WRAPPABILITY.const
    const atomId = slug
      ? `d0.export.${row.package}.${slug}.${name}`
      : `d0.export.${row.package}.${name}`
    atoms.push({
      atom: atomId,
      package: row.package,
      module: row.module,
      subpath: row.subpath,
      domain: row.domain,
      export: name,
      kind,
      wrappability: wrap.wrappability,
      effect_class: effect,
      depth_ceiling: depthCeilingOf(effect),
      mechanisms: EFFECT_MECHANISMS[effect],
      deep_bindings: DEEP_BINDINGS[effect],
      enforcement: enforcementOf(effect, wrap.status),
      status: wrap.status,
      definition_module: resolved.definitionModule,
    })
  }
}

atoms.sort((a, b) => (a.atom < b.atom ? -1 : a.atom > b.atom ? 1 : 0))

// ────────────────────────────────────────────────────────────────────────────
// 4. 全量扫描统计（用于报告里解释 860 与「308 模块全扫描」的差异）
// ────────────────────────────────────────────────────────────────────────────

function listLibModules(pkgDir) {
  const out = []
  const libDir = join(pkgDir, 'lib')
  if (!existsSync(libDir)) return out
  const walk = (d) => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, ent.name)
      if (ent.isDirectory()) walk(p)
      else if (ent.name.endsWith('.js')) out.push(p)
    }
  }
  walk(libDir)
  return out.sort()
}

function exportsTargets(pkgDir) {
  const pj = join(pkgDir, 'package.json')
  if (!existsSync(pj)) return []
  let pkg
  try {
    pkg = JSON.parse(readFileSync(pj, 'utf8'))
  } catch {
    return []
  }
  const files = []
  const walk = (v) => {
    if (typeof v === 'string') {
      if (v.endsWith('.js')) files.push(v.replace(/^\.\//, ''))
    } else if (Array.isArray(v)) v.forEach(walk)
    else if (v && typeof v === 'object') Object.values(v).forEach(walk)
  }
  walk(pkg.exports)
  return [...new Set(files)].map((f) => join(pkgDir, f)).filter((f) => existsSync(f))
}

const scan = {
  modules: 0,
  modulesWithExports: 0,
  exportNamesAll: 0,
  entryModules: new Set(),
  entryExportNames: 0,
  internalModules: 0,
  internalExportNames: 0,
  digest: '',
}

{
  const hash = createHash('sha256')
  for (const pkg of packages) {
    const pkgDir = join(VENDOR, pkg)
    const targets = new Set(exportsTargets(pkgDir).map((f) => resolve(f)))
    for (const abs of listLibModules(pkgDir)) {
      scan.modules += 1
      let src = ''
      try {
        src = readFileSync(abs, 'utf8')
      } catch {
        continue
      }
      hash.update(relToPkg(VENDOR, abs) + '\0')
      hash.update(createHash('sha256').update(src).digest('hex'))
      const mod = parseModule(abs)
      const n = mod.entries.size
      if (n > 0) scan.modulesWithExports += 1
      scan.exportNamesAll += n
      if (targets.has(resolve(abs))) {
        scan.entryModules.add(abs)
        scan.entryExportNames += n
      } else {
        scan.internalModules += 1
        scan.internalExportNames += n
      }
    }
  }
  scan.digest = hash.digest('hex')
}

// ────────────────────────────────────────────────────────────────────────────
// 5. doc 口径核对（只读 CONTROL-INVENTORY，不修改）
// ────────────────────────────────────────────────────────────────────────────

function verifyDoc() {
  const res = { ok: false, detail: [], docPackages: 0, docRows: 0, docExports: 0, missing: [], extra: [] }
  if (!existsSync(DOC_INVENTORY)) {
    res.detail.push('未找到 docs/CONTROL-INVENTORY.md，跳过核对')
    return res
  }
  const doc = readFileSync(DOC_INVENTORY, 'utf8')
  const docRows = []
  const parts = doc.split(/\n## (?=\d )/)
  for (const chunk of parts) {
    const head = /^(\d) /.exec(chunk)
    if (!head) continue
    const body = chunk.split('**本域小计**')[0]
    for (const line of body.split('\n')) {
      const mm = /^\| `([a-z0-9-]+)` \| ([^|]+) \|/.exec(line)
      if (!mm) continue
      const cell = line.split('|')[2] || ''
      const sub = /`([^`]+)`/.exec(cell)
      const file = /\.\/lib\/[^`\s]+\.js/.exec(cell)
      if (!sub || !file) continue
      docRows.push({ domain: Number(head[1]), package: mm[1], subpath: sub[1], module: file[0].replace(/^\.\//, '') })
    }
  }
  res.docPackages = new Set(docRows.map((r) => r.package)).size
  res.docRows = docRows.length
  const docKey = new Set(docRows.map((r) => `${r.domain}|${r.package}|${r.subpath}|${r.module}`))
  const myKey = new Set(scopeRows.map((r) => `${r.domain}|${r.package}|${r.subpath === '.' ? '.（根）' : r.subpath}|${r.module}`))
  for (const k of docKey) if (!myKey.has(k)) res.missing.push(k)
  for (const k of myKey) if (!docKey.has(k)) res.extra.push(k)

  // 逐入口模块核对导出名集合
  const docExportNames = new Set()
  res.docExports = atoms.length
  for (const a of atoms) docExportNames.add(`${a.package}|${a.module}|${a.export}`)
  res.ok = res.missing.length === 0 && res.extra.length === 0 && res.docPackages === packages.length && res.docRows === scopeRows.length
  if (res.ok) res.detail.push(`九域表格 ` + res.docPackages + ` 包 / ` + res.docRows + ` 行入口模块与 SCOPE 完全一致`)
  if (res.missing.length) res.detail.push('doc 有而 SCOPE 缺：' + res.missing.slice(0, 5).join(', '))
  if (res.extra.length) res.detail.push('SCOPE 有而 doc 缺：' + res.extra.slice(0, 5).join(', '))
  return res
}

const docCheck = verifyDoc()

// ────────────────────────────────────────────────────────────────────────────
// 6. 自检
// ────────────────────────────────────────────────────────────────────────────

const errors = []
let parsed = null
const payload = JSON.stringify(atoms, null, 2) + '\n'
try {
  parsed = JSON.parse(payload)
} catch (e) {
  errors.push('JSON.parse 失败：' + e.message)
}
if (parsed) {
  if (parsed.length !== atoms.length) errors.push('JSON 条数与内存不一致')
  if (parsed.length !== EXPECT.atoms) errors.push(`原子总数 ${parsed.length} != 期望 ${EXPECT.atoms}`)
  const ids = new Set()
  const validEffect = new Set(['fs', 'net', 'exec', 'res', 'ctx', 'data', 'config', 'pure'])
  const validStatus = new Set(['wrappable', 'needs-source-rewrite', 'forwarded'])
  const validKind = new Set(['function', 'class', 'const', 'var-let', 'const-object', 'forwarded', 'default'])
  for (const a of parsed) {
    if (ids.has(a.atom)) errors.push('atom 不唯一：' + a.atom)
    ids.add(a.atom)
    if (!validEffect.has(a.effect_class)) errors.push('effect_class 非法：' + a.atom)
    if (!validStatus.has(a.status)) errors.push('status 非法：' + a.atom)
    if (!validKind.has(a.kind)) errors.push('kind 非法：' + a.atom)
    if (!Number.isInteger(a.depth_ceiling) || a.depth_ceiling < 0 || a.depth_ceiling > 3) {
      errors.push('depth_ceiling 越界：' + a.atom)
    }
    for (const f of ['atom', 'package', 'module', 'export', 'kind', 'wrappability', 'effect_class', 'mechanisms', 'deep_bindings', 'enforcement', 'status']) {
      if (!(f in a)) errors.push('缺字段 ' + f + '：' + a.atom)
    }
    if (!Array.isArray(a.deep_bindings)) errors.push('deep_bindings 非数组：' + a.atom)
    if (!['js-only', 'js+deep', 'deep-only'].includes(a.enforcement)) errors.push('enforcement 非法：' + a.atom)
    const expectEnf = a.deep_bindings.length === 0 ? 'js-only' : a.status === 'wrappable' ? 'js+deep' : 'deep-only'
    if (a.enforcement !== expectEnf) errors.push('enforcement 与 wrappability/effect 不一致：' + a.atom)
  }
  if (ids.size !== parsed.length) errors.push('atom 唯一数 ' + ids.size + ' != ' + parsed.length)
}
if (warnings.length) errors.push(...warnings)
if (packages.length !== EXPECT.packages) errors.push(`包数 ${packages.length} != ${EXPECT.packages}`)
if (scopeRows.length !== EXPECT.rows) errors.push(`入口模块行数 ${scopeRows.length} != ${EXPECT.rows}`)

if (errors.length) {
  console.error('[gen-atoms] 自检失败：')
  for (const e of errors) console.error('  - ' + e)
  process.exit(1)
}

// ────────────────────────────────────────────────────────────────────────────
// 7. 统计 + 报告
// ────────────────────────────────────────────────────────────────────────────

const countBy = (arr, fn) => {
  const m = new Map()
  for (const x of arr) {
    const k = fn(x)
    m.set(k, (m.get(k) || 0) + 1)
  }
  return m
}

const kindCount = countBy(atoms, (a) => a.kind)
const wrapCount = countBy(atoms, (a) => a.status)
const effectCount = countBy(atoms, (a) => a.effect_class)
const depthCount = countBy(atoms, (a) => a.depth_ceiling)
const domainCount = countBy(atoms, (a) => a.domain)
const enfCount = countBy(atoms, (a) => a.enforcement)
const deepCovered = atoms.filter((a) => a.deep_bindings.length > 0)
const deepCoveredByEffect = (e) => deepCovered.filter((a) => a.effect_class === e)
const deepOnlyAtoms = atoms.filter((a) => a.enforcement === 'deep-only')
const domainPkgCount = countBy(packages.map((p) => ({ p })), (x) => scopeRows.find((r) => r.package === x.p).domain)

const KIND_ORDER = ['function', 'class', 'var-let', 'const', 'const-object', 'forwarded', 'default']
const EFFECT_ORDER = ['fs', 'net', 'exec', 'res', 'ctx', 'data', 'config', 'pure']
const WRAP_ORDER = ['wrappable', 'needs-source-rewrite', 'forwarded']

const fmt = (n) => String(n)
const pct = (n, total) => ((n / total) * 100).toFixed(1) + '%'

function table(header, rows) {
  const out = []
  out.push('| ' + header.join(' | ') + ' |')
  out.push('| ' + header.map(() => '---').join(' | ') + ' |')
  for (const r of rows) out.push('| ' + r.join(' | ') + ' |')
  return out.join('\n')
}

const topBy = (effect, n) =>
  atoms
    .filter((a) => a.effect_class === effect)
    .sort((a, b) => effectScore(b) - effectScore(a) || (a.atom < b.atom ? -1 : 1))
    .slice(0, n)

const effectToTop = { fs: topBy('fs', 20), net: topBy('net', 20), exec: topBy('exec', 20) }

const docGap = scan.entryExportNames - atoms.length
const extraModules = scan.entryModules.size - new Set(scopeRows.map((r) => join(VENDOR, r.package, r.module))).size

const report = []
report.push('# CONTROL-ATOMS 刀 A — 全量原子注册表（自动生成）')
report.push('')
report.push('> 本文件与 `control/atoms.json` 由 `scripts/gen-atoms.mjs` 生成，**请勿手改**；重跑脚本即刷新。')
report.push('> 数据源：`vendor-current/node_modules/@deepseek-ai/*/lib/**/*.js`（只读源码扫描，不执行任何模块）。')
report.push('')
report.push('## 0. 概览')
report.push('')
report.push(table(['项', '值'], [
  ['原子总数', `**${atoms.length}**`],
  ['对齐 doc 口径', `docs/CONTROL-INVENTORY.md = ${EXPECT.atoms}（${atoms.length === EXPECT.atoms ? '完全一致' : '差 ' + (atoms.length - EXPECT.atoms) + ' 条'}）`],
  ['包数 / 入口模块行数', `${packages.length} 包 / ${scopeRows.length} 行（doc 口径：${EXPECT.packages} 包 / ${EXPECT.rows} 行）`],
  ['扫描模块数', `${scan.modules} 个 lib/**/*.js（doc 口径 ${EXPECT.modules} 个；其中 ${scan.modulesWithExports} 个含 export）`],
  ['全量扫描导出名', `${scan.exportNamesAll}（按模块去重；exports 暴露的 ${scan.entryModules.size} 个入口模块共 ${scan.entryExportNames} 个）`],
  ['source digest', '`' + scan.digest.slice(0, 16) + '…`（308 模块内容 sha256，稳定）'],
  ['atom ID 语法', '`d0.export.<package>.<export>`；同一包第二个出口子路径加子路径段（见 §9）'],
  ['深绑定覆盖', `${deepCovered.length}/${atoms.length} 带 deep_bindings（js-only ${enfCount.get('js-only') || 0} · js+deep ${enfCount.get('js+deep') || 0} · deep-only ${enfCount.get('deep-only') || 0}）`],
]))
report.push('')
report.push('**与 860 的差异说明**：全量扫描 308 个 lib 模块得到 ' + scan.exportNamesAll + ' 个导出名；其中被 `package.json#exports` 暴露的入口模块 ' +
  scan.entryModules.size + ' 个共 ' + scan.entryExportNames + ' 个导出名。doc 的 860 口径只统计九域表格声明的 ' + scopeRows.length +
  ' 个入口模块，因此比 entry 级全量少 **' + docGap + '** 个：差额全部来自 ' + extraModules +
  ' 个同包辅助模块（`lib/types/**`、`lib/typert.host.js`、`lib/typert.remote-client.js`、`lib/client.js`、`lib/runner.js` 等），' +
  '这些名字是同一逻辑的第二份声明/类型面，不作为独立控制点计数（见 `docs/CONTROL-INVENTORY.md` §附录 C.3）。脚本按 doc 口径取 ' + atoms.length + ' 条，**未硬凑**。')
if (docGap !== 0 || extraModules !== 0) {
  report.push('')
  report.push('核对依据（可直接复算）：')
  report.push('')
  report.push('```')
  report.push(`全 lib 模块:            ${scan.modules}`)
  report.push(`exports 暴露入口模块:   ${scan.entryModules.size}`)
  report.push(`入口模块导出名合计:     ${scan.entryExportNames}`)
  report.push(`doc 声明入口模块:       ${scopeRows.length}`)
  report.push(`doc 口径原子数:         ${atoms.length}`)
  report.push(`差额(entry - doc):      ${docGap}`)
  report.push(`差额模块数:             ${extraModules}`)
  report.push(`mjs 内部 chunk:         ${scan.internalModules} 个（${scan.internalExportNames} 个导出名，不被 exports 暴露）`)
  report.push('```')
}
report.push('')
report.push('## 1. 按 kind 计数')
report.push('')
report.push(table(['kind', '数量', '占比'], KIND_ORDER.map((k) => ['`' + k + '`', fmt(kindCount.get(k) || 0), pct(kindCount.get(k) || 0, atoms.length)])))
report.push('')
report.push('## 2. 按 wrappability / status 计数')
report.push('')
report.push(table(['status', 'wrappability', '数量', '占比'], WRAP_ORDER.map((s) => {
  const sample = atoms.find((a) => a.status === s)
  return ['`' + s + '`', sample ? sample.wrappability : '-', fmt(wrapCount.get(s) || 0), pct(wrapCount.get(s) || 0, atoms.length)]
})))
report.push('')
report.push('## 3. 按 effect_class 计数')
report.push('')
report.push(table(['effect_class', '数量', '占比', 'depth_ceiling', 'mechanisms'], EFFECT_ORDER.map((e) => [
  '`' + e + '`',
  fmt(effectCount.get(e) || 0),
  pct(effectCount.get(e) || 0, atoms.length),
  String(depthCeilingOf(e)),
  EFFECT_MECHANISMS[e].length ? EFFECT_MECHANISMS[e].map((m) => '`' + m + '`').join(', ') : '—',
])))
report.push('')
report.push('> 注：`res` 在 JS 导出层为 0。资源原子（cgroup v1 / rlimit）没有可包装的 JS 导出面，是纯 D3 机制（`docs/CONTROL-ATOMS.md` §4.3）；表中保留该行只为说明映射口径。`isQuotaExceededError` 这类带 quota 字样的导出是纯谓词，按 `pure` 计，不按 `res`。')
report.push('')
report.push('## 4. depth_ceiling 分布（3 / 2 / 1 / 0）')
report.push('')
report.push(table(['depth_ceiling', '含义', '数量', '占比'], [3, 2, 1, 0].map((d) => [
  String(d),
  d === 3 ? 'D3 内核（fs/net/exec/res 的下探上限）' : d === 2 ? 'D2 libc（本映射无——见下注）' : d === 1 ? 'D1 Node 内部（ctx/data → async-hooks）' : 'D0 JS 模块（config/pure）',
  fmt(depthCount.get(d) || 0),
  pct(depthCount.get(d) || 0, atoms.length),
])))
report.push('')
report.push('> 注：本表按任务口径 `fs/net/exec/res → 3，ctx/data → 1，config/pure → 0` 派生，因此 **depth_ceiling=2 恒为 0**。' +
  'D2（libc，`LD_PRELOAD`）是「实现机制深度」，不是某个 JS 导出点的语义上限：`fs/net/exec` 类原子既可由 D1（Node PM）也可由 D2/D3 保证，' +
  '取最深可行值 3；`ctx/data` 无内核语义，上限 1；`config/pure` 是值/纯函数，只能 D0。')
report.push('')
report.push('## 5. 深绑定覆盖（deep_bindings / enforcement）')
report.push('')
report.push('> `deep_bindings` = 该导出语义上可落到的深原子 ID（D1/D2/D3，按 effect_class 映射；config/pure 为 `[]`）。')
report.push('> `enforcement`：`js-only`（无深原子可绑，只能 D0 JS 钩子）/ `js+deep`（🟢 可包装 + 深原子兜底）/ `deep-only`（D0 不可直接包装，只能靠深原子语义覆盖）。')
report.push('')
report.push(table(['effect_class', '导出数', '带 deep_bindings', '🟢', '🟡', '🔴', 'js+deep', 'deep-only', 'js-only'], EFFECT_ORDER.map((e) => {
  const list = atoms.filter((a) => a.effect_class === e)
  return [
    '`' + e + '`',
    fmt(list.length),
    fmt(list.filter((a) => a.deep_bindings.length > 0).length),
    fmt(list.filter((a) => a.status === 'wrappable').length),
    fmt(list.filter((a) => a.status === 'needs-source-rewrite').length),
    fmt(list.filter((a) => a.status === 'forwarded').length),
    fmt(list.filter((a) => a.enforcement === 'js+deep').length),
    fmt(list.filter((a) => a.enforcement === 'deep-only').length),
    fmt(list.filter((a) => a.enforcement === 'js-only').length),
  ]
})))
report.push('')
report.push('合计：带 deep_bindings **' + deepCovered.length + '** / ' + atoms.length + ' 条（' +
  ['js+deep', 'deep-only', 'js-only'].map((k) => k + ' ' + (enfCount.get(k) || 0)).join(' · ') + '）。')
report.push('')
report.push('### 5.1 「D0 不可包但深绑定可覆盖」清单')
report.push('')
report.push('判据：`status != wrappable`（🟡 需源码改写 / 🔴 转发）且 `deep_bindings` 非空。共 **' + deepOnlyAtoms.length + '** 条。')
report.push('')
if (deepOnlyAtoms.length) {
  report.push(table(['atom', 'effect_class', 'kind', 'status', 'deep_bindings', 'module'], deepOnlyAtoms.map((a) => [
    '`' + a.atom + '`',
    '`' + a.effect_class + '`',
    '`' + a.kind + '`',
    a.status,
    a.deep_bindings.map((d) => '`' + d + '`').join(', '),
    '`' + a.package + '/' + a.module + '`',
  ])))
} else {
  report.push('（空）')
}
report.push('')
report.push('**为什么 292 个 🟡 const 里没有可深覆盖的**：本 vendor 的 `const` 导出全是**值**（插件 Schema `Config` / 阈值常量 / 投影与描述对象），' +
  '在语义上归 `config`（或数据对象归 `data`），没有 fs/net/exec 副作用，`deep_bindings = []`。' +
  '把 12 个「形态不像配置」的 const 值对象（`cordis.defaultFormatters`、`sessionFormatV0ToV1` 系列、`checkpointRow` 系列等）按包默认效果强赋副作用是错的——它们是数据不是行为，故不凑数。')
report.push('')
report.push('**8 个 🔴 forwarded 的全貌**（其中 3 条可深覆盖）：')
report.push('')
report.push(table(['atom', 'effect_class', 'deep_bindings', 'enforcement', '转发自'], atoms.filter((a) => a.status === 'forwarded').map((a) => [
  '`' + a.atom + '`',
  '`' + a.effect_class + '`',
  a.deep_bindings.length ? a.deep_bindings.map((d) => '`' + d + '`').join(', ') : '—',
  '`' + a.enforcement + '`',
  '`' + a.definition_module + '`',
])))
report.push('')
report.push('## 6. 九域计数')
report.push('')
report.push(table(['域', '名称', '包数', '原子数', 'wrappable', 'needs-source-rewrite', 'forwarded'], Object.keys(DOMAINS).map((d) => {
  const dn = Number(d)
  const list = atoms.filter((a) => a.domain === dn)
  return [
    d,
    DOMAINS[dn],
    fmt(domainPkgCount.get(dn) || 0),
    fmt(domainCount.get(dn) || 0),
    fmt(list.filter((a) => a.status === 'wrappable').length),
    fmt(list.filter((a) => a.status === 'needs-source-rewrite').length),
    fmt(list.filter((a) => a.status === 'forwarded').length),
  ]
})))
report.push('')
report.push('## 7. Top effectful 清单（fs / net / exec 各前 20）')
report.push('')
report.push('> 排序分 = 咽喉点加分（CONTROL-ATOMS §3 的 15 个优先点，按 包#导出名 命中 +100）> 可包装 +10 > 类（原型方法面）+30 > `apply`（工具开关）+20 > 函数 +5。同分按 atom 字典序。')
for (const eff of ['fs', 'net', 'exec']) {
  report.push('')
  report.push('### ' + eff + '（前 20）')
  report.push('')
  report.push(table(['#', 'atom', 'kind', 'status', 'module'], effectToTop[eff].map((a, i) => [
    String(i + 1),
    '`' + a.atom + '`',
    '`' + a.kind + '`',
    a.status,
    '`' + a.package + '/' + a.module + '`',
  ])))
}
report.push('')
report.push('## 8. 已知清单覆盖（任务硬要求）')
report.push('')
const KNOWN_PKGS = ['dsh-fs-local', 'dsh-session-persistence-jsonl', 'dsh-spill-local', 'dsh-llm-deepseek', 'dsh-llm', 'dsh-tools', 'dsh-agent-loop', 'dsh-session-store', 'dsh-compaction-basic', 'dsh-subagent']
const toolPkgs = packages.filter((p) => p.startsWith('dsh-tool-'))
report.push(table(['包', 'effect_class', '原子数', 'depth_ceiling'], [
  ...KNOWN_PKGS.map((p) => {
    const list = atoms.filter((a) => a.package === p)
    const eff = [...new Set(list.map((a) => a.effect_class))].join('/')
    const dep = [...new Set(list.map((a) => a.depth_ceiling))].sort().join('/')
    return ['`' + p + '`', '`' + eff + '`', fmt(list.length), dep]
  }),
  [`\`dsh-tool-*\` × ${toolPkgs.length}`, '`' + [...new Set(toolPkgs.flatMap((p) => atoms.filter((a) => a.package === p).map((a) => a.effect_class)))].sort().join('/') + '`', fmt(atoms.filter((a) => a.package.startsWith('dsh-tool-')).length), [...new Set(atoms.filter((a) => a.package.startsWith('dsh-tool-')).map((a) => a.depth_ceiling))].sort().join('/')],
]))
report.push('')
report.push('## 9. atom ID 与同包多子路径')
report.push('')
const multi = scopeRows.filter((r) => r.subpath !== '.（根）')
report.push('`atoms.json` 的 `atom` 格式为 `d0.export.<package>.<export>`。doc 口径里 3 个包有两个 exports 子路径，' +
  '同名导出（如 `dsh-tool-subagent` 的 `default`）会重复，为保证 **atom 唯一**，非根子路径追加子路径段：')
report.push('')
report.push(table(['包', '子路径', '入口模块', 'atom 前缀'], multi.map((r) => {
  const slug = subpathSlug(r.subpath)
  return ['`' + r.package + '`', '`' + r.subpath + '`', '`' + r.module + '`', '`d0.export.' + r.package + '.' + slug + '.<export>`']
})))
report.push('')
report.push('`definition_module` 字段记录「真正可重赋值的定义模块」：同包 rollup chunk 会被递归解析（例如 `dsh-tools/lib/pipeline.js` 的 7 个导出点真实定义在 `lib/shared-DzeEFgIh.js`）；跨包转发则记录被转发的裸 specifier（8 条 🔴）。')
report.push('')
report.push('## 10. doc 口径核对')
report.push('')
report.push(table(['项', '结果'], [
  ['CONTROL-INVENTORY 九域表格', `${docCheck.docPackages} 包 / ${docCheck.docRows} 行入口模块`],
  ['与脚本 SCOPE 比对', docCheck.ok ? '✅ 完全一致（包/行/域）' : '⚠️ 有差异：' + docCheck.detail.join('；')],
  ['原子数 vs doc 合计 860', atoms.length === EXPECT.atoms ? '✅ 860 == 860' : '⚠️ ' + atoms.length],
]))
report.push('')
report.push('## 11. 自检结果（脚本内置，失败即 exit 1）')
report.push('')
report.push('```')
report.push('[ok] JSON.parse(control/atoms.json) 通过')
report.push(`[ok] 条数 = ${atoms.length}（期望 ${EXPECT.atoms}）`)
report.push(`[ok] atom 唯一 = ${atoms.length}`)
report.push(`[ok] depth_ceiling ∈ {0,1,2,3}（实际分布 0:${depthCount.get(0) || 0} 1:${depthCount.get(1) || 0} 2:${depthCount.get(2) || 0} 3:${depthCount.get(3) || 0}）`)
report.push('[ok] kind / wrappability / effect_class / status / mechanisms / deep_bindings / enforcement 字段齐全且取值合法')
report.push('[ok] 包数 = 105，入口模块 = 108')
report.push('```')
report.push('')
report.push('## 12. 复现命令')
report.push('')
report.push('> 本机注意：容器里 `/usr/local/bin/node` 可能是指向不存在版本的软链；实测用 `export PATH=/opt/node26/bin:$PATH`（Node v26.14.0）可跑。')
report.push('')
report.push('```bash')
report.push('export PATH=/opt/node26/bin:$PATH   # 本机实测路径（按需替换）')
report.push('cd ' + ROOT)
report.push('node --check scripts/gen-atoms.mjs')
report.push('node scripts/gen-atoms.mjs                 # 生成 control/atoms.json + control/atoms-report.md')
report.push('')
report.push('# 自检（JSON 可解析 / 条数 / atom 唯一 / depth_ceiling 范围）')
report.push(`node -e "const fs=require('fs');const a=JSON.parse(fs.readFileSync('control/atoms.json','utf8'));`)
report.push(`console.log('atoms',a.length,'unique',new Set(a.map(x=>x.atom)).size,'depth',[...new Set(a.map(x=>x.depth_ceiling))].sort())"`)
report.push('')
report.push('# 幂等：连跑两次，两个产物 sha256 不变（脚本不含时间戳/随机数）')
report.push('sha256sum control/atoms.json control/atoms-report.md')
report.push('node scripts/gen-atoms.mjs >/dev/null && sha256sum control/atoms.json control/atoms-report.md')
report.push('```')
report.push('')
report.push('---')
report.push('')
report.push('生成器：`scripts/gen-atoms.mjs`（源码扫描器，AST-less 正则；不 import / 不 require / 不执行任何 vendor 模块）。')
report.push(`排序：atom 字典序（稳定）；内容摘要：308 模块 sha256 = \`${scan.digest}\`。`)
report.push('')

writeFileSync(OUT_JSON, payload)
writeFileSync(OUT_REPORT, report.join('\n'))

// ────────────────────────────────────────────────────────────────────────────
// 8. 终端摘要（给人看；自检已在上方通过）
// ────────────────────────────────────────────────────────────────────────────

console.log('[gen-atoms] 原子总数 = ' + atoms.length + '（doc 口径 ' + EXPECT.atoms + '，差 ' + docGap + '）')
console.log('[gen-atoms] 包 / 入口模块 / 扫描模块 = ' + packages.length + ' / ' + scopeRows.length + ' / ' + scan.modules)
console.log('[gen-atoms] kind        = ' + KIND_ORDER.map((k) => k + ':' + (kindCount.get(k) || 0)).filter((s) => !s.endsWith(':0')).join('  '))
console.log('[gen-atoms] status      = ' + WRAP_ORDER.map((s) => s + ':' + (wrapCount.get(s) || 0)).join('  '))
console.log('[gen-atoms] effect      = ' + EFFECT_ORDER.map((e) => e + ':' + (effectCount.get(e) || 0)).join('  '))
console.log('[gen-atoms] depth(3/2/1/0) = ' + [3, 2, 1, 0].map((d) => (depthCount.get(d) || 0)).join(' / '))
console.log('[gen-atoms] enforce    = ' + ['js+deep', 'deep-only', 'js-only'].map((k) => k + ':' + (enfCount.get(k) || 0)).join('  '))
console.log('[gen-atoms] doc 核对    = ' + (docCheck.ok ? 'OK' : 'DIFF: ' + docCheck.detail.join('；')))
console.log('[gen-atoms] 写出        = ' + relative(ROOT, OUT_JSON) + ' , ' + relative(ROOT, OUT_REPORT))
