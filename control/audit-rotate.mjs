// 审计日志轮转：按大小滚动，保留 N 份（默认 16MB × 3 份）。
// 纯逻辑 + 可注入 fs，便于单测；hook.mjs 用它包住 append-only JSONL 写入。
import { appendFileSync, statSync, renameSync, unlinkSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

export function createRotatingAppender(path, options = {}) {
  const maxBytes = Math.max(64, Number(options.maxBytes) || 16 * 1024 * 1024)
  const keep = Math.max(1, Number(options.keep) || 3)
  const fs = options.fs ?? { appendFileSync, statSync, renameSync, unlinkSync, mkdirSync }
  let size = -1
  function currentSize() {
    if (size >= 0) return size
    try { size = fs.statSync(path).size } catch { size = 0 }
    return size
  }
  function rotate() {
    // path.N 最大保留，path.1 最新；从旧到新重命名，最后写新文件。
    try { fs.unlinkSync(`${path}.${keep}`) } catch { /* 不存在 */ }
    for (let i = keep - 1; i >= 1; i--) {
      try { fs.renameSync(`${path}.${i}`, `${path}.${i + 1}`) } catch { /* 不存在 */ }
    }
    try { fs.renameSync(path, `${path}.1`) } catch { /* 不存在 */ }
    size = 0
  }
  return {
    path,
    append(line) {
      try {
        const bytes = Buffer.byteLength(line)
        if (bytes + currentSize() > maxBytes) rotate()
        fs.mkdirSync(dirname(path), { recursive: true })
        fs.appendFileSync(path, line)
        size = currentSize() + bytes
        return true
      } catch {
        size = -1
        return false
      }
    },
    get size() { return currentSize() },
    maxBytes,
    keep,
  }
}
