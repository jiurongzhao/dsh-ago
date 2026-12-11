#!/usr/bin/env node
/**
 * 仓库地图（#57，Aider repo map 的轻量替代）：无 tree-sitter，按正则抽取
 * 文件/导出/导入/顶层符号，输出 JSON 或缩进文本。用于长会话上下文压缩。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const CODE_EXT = /\.(mjs|cjs|js|ts|tsx|jsx|py|go|rs|kt|java|sh|yml|yaml|json|md)$/
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.cache', 'logs', 'tmp'])
const SKIP_RE = /^node_modules(\.bak.*)?$/

function walk(root, files = [], depth = 0) {
  if (depth > 12) return files
  let entries = []
  try { entries = readdirSync(root) } catch { return files }
  for (const name of entries) {
    const p = join(root, name)
    let st
    try { st = statSync(p) } catch { continue }
    if (st.isDirectory()) {
      if (!SKIP_DIRS.has(name)) walk(p, files, depth + 1)
    } else if (st.isFile() && CODE_EXT.test(name) && st.size < 2 * 1024 * 1024) {
      files.push(p)
    }
  }
  return files
}

function symbolsOf(text) {
  const imports = [...text.matchAll(/(?:require\(|from\s+)['"]([^'"]+)['"]/g)].map((m) => m[1])
  const exports = [...text.matchAll(/export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/g)].map((m) => m[1])
  const decls = [...text.matchAll(/^(?:export\s+)?(?:async\s+)?(?:function|class)\s+([A-Za-z_$][\w$]*)/gm)].map((m) => m[1])
  const ktFuns = [...text.matchAll(/\bfun\s+([A-Za-z_][\w]*)/g)].map((m) => m[1])
  return {
    imports: [...new Set(imports)].slice(0, 20),
    exports: [...new Set([...exports, ...decls])].slice(0, 20),
    functions: [...new Set([...decls, ...ktFuns])].slice(0, 30),
  }
}

export function buildRepoMap(root, { maxFiles = 800 } = {}) {
  const files = walk(root).slice(0, maxFiles)
  const entries = []
  for (const abs of files) {
    let text = ''
    try { text = readFileSync(abs, 'utf8') } catch { continue }
    const rel = relative(root, abs)
    const info = symbolsOf(text)
    entries.push({ path: rel, size: text.length, ...info })
  }
  entries.sort((a, b) => a.path.localeCompare(b.path))
  return { root, files: entries.length, map: entries }
}

export function renderText(map) {
  const lines = [`# repo map: ${map.root}（${map.files} files）`]
  for (const f of map.map) {
    const syms = f.functions.length > 0 ? ` :: ${f.functions.slice(0, 6).join(', ')}` : ''
    lines.push(`${f.path}${syms}`)
  }
  return lines.join('\n')
}
