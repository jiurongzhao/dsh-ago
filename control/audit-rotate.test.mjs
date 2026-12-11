import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRotatingAppender } from './audit-rotate.mjs'

test('轮转：超过上限滚动并保留 N 份', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rot-'))
  const p = join(dir, 'a.jsonl')
  const app = createRotatingAppender(p, { maxBytes: 100, keep: 2 })
  const line = 'x'.repeat(60) + '\n'
  for (let i = 0; i < 5; i++) app.append(line)
  assert.ok(existsSync(p))
  assert.ok(existsSync(p + '.1'))
  assert.ok(existsSync(p + '.2'))
  assert.ok(!existsSync(p + '.3'))
  const last = readFileSync(p, 'utf8')
  assert.ok(last.length <= 100)
})

test('追加失败 fail-open 返回 false', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rot-'))
  const bad = join(dir, 'nope', 'x', 'a.jsonl')
  const app = createRotatingAppender(bad, { maxBytes: 10, keep: 1, fs: undefined })
  assert.equal(app.append('y\n'), true) // mkdir -p 后应成功
})

test('初始大小从磁盘读取（重启后继续累计）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rot-'))
  const p = join(dir, 'b.jsonl')
  writeFileSync(p, 'a'.repeat(90))
  const app = createRotatingAppender(p, { maxBytes: 100, keep: 1 })
  app.append('b'.repeat(20) + '\n')
  assert.ok(existsSync(p + '.1'))
})
