#!/usr/bin/env node
/**
 * 工作区快照/回滚（#56，Aider 影子 git 的本地替代）。
 *
 * 快照 = 把目标目录递归复制到 <dsh-home>/snapshots/<ts>-<label>/，并写 manifest.json
 * （相对路径 + size + sha256）。支持 list / diff / restore。
 * 不依赖 git/tar，只用 Node fs；目标目录必须存在且不是根目录。
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, lstatSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, relative, resolve } from 'node:path'
import { dirname } from 'node:path'

const DEFAULT_HOME = process.env.DSH_HOME || join(dirname(new URL(import.meta.url).pathname), '..', '..', 'dsh-home')

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 16)
}

function walk(root) {
  const out = []
  const stack = ['.']
  while (stack.length > 0) {
    const rel = stack.pop()
    const abs = rel === '.' ? root : join(root, rel)
    let st
    try { st = lstatSync(abs) } catch { continue }
    if (st.isDirectory()) {
      let names = []
      try { names = readdirSync(abs) } catch { names = [] }
      for (const name of names) stack.push(rel === '.' ? name : `${rel}/${name}`)
      continue
    }
    if (st.isFile()) out.push({ rel: rel === '.' ? '' : rel, size: st.size, sha: sha256(abs) })
  }
  out.sort((a, b) => a.rel.localeCompare(b.rel))
  return out
}

export class WorkspaceSnapshots {
  constructor(home = DEFAULT_HOME) {
    this.dir = join(home, 'snapshots')
    mkdirSync(this.dir, { recursive: true })
  }

  create(target, { label = 'snap' } = {}) {
    const src = resolve(target)
    if (!existsSync(src) || !statSync(src).isDirectory()) throw new Error(`目录不存在：${src}`)
    if (src === '/' || src.length < 2) throw new Error('拒绝快照根目录')
    const id = `${Date.now().toString(36)}-${label.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16) || 'snap'}`
    const dst = join(this.dir, id)
    mkdirSync(dst, { recursive: true })
    const files = walk(src)
    for (const f of files) {
      if (!f.rel) continue
      const to = join(dst, 'files', f.rel)
      mkdirSync(dirname(to), { recursive: true })
      cpSync(join(src, f.rel), to)
    }
    const manifest = { id, label, source: src, ts: Date.now(), files, total: files.reduce((a, f) => a + f.size, 0) }
    writeFileSync(join(dst, 'manifest.json'), JSON.stringify(manifest, null, 2))
    return { ok: true, id, files: files.length, bytes: manifest.total }
  }

  list() {
    const out = []
    for (const name of readdirSync(this.dir).sort().reverse()) {
      try {
        const m = JSON.parse(readFileSync(join(this.dir, name, 'manifest.json'), 'utf8'))
        out.push({ id: m.id, label: m.label, source: m.source, ts: m.ts, files: m.files.length, bytes: m.total })
      } catch { /* 跳过坏快照 */ }
    }
    return out
  }

  diff(id, target) {
    const m = JSON.parse(readFileSync(join(this.dir, id, 'manifest.json'), 'utf8'))
    const before = new Map(m.files.map((f) => [f.rel, f]))
    const after = new Map(walk(resolve(target)).filter((f) => f.rel).map((f) => [f.rel, f]))
    const added = [...after.keys()].filter((k) => !before.has(k))
    const removed = [...before.keys()].filter((k) => !after.has(k))
    const changed = [...after.keys()].filter((k) => before.has(k) && before.get(k).sha !== after.get(k).sha)
    return { ok: true, id, added, removed, changed }
  }

  restore(id, target, { overwrite = true } = {}) {
    const src = join(this.dir, id, 'files')
    if (!existsSync(src)) throw new Error(`快照不存在：${id}`)
    const dst = resolve(target)
    mkdirSync(dst, { recursive: true })
    cpSync(src, dst, { recursive: true, force: overwrite, errorOnExist: false })
    return { ok: true, id, restoredTo: dst }
  }
}
