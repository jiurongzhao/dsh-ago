#!/usr/bin/env node
/**
 * DSH AGO 本地记忆层（#61–#64）：分层记忆 + 长期记忆 + 时序事实 + 检索。
 *
 * 设计（不改官方 vendor，全部落 dsh-home/memory/）：
 *   events.jsonl  记忆条目 {id,ts,layer,sessionId,text,tags,kind,hash}
 *   facts.jsonl   时序事实 {id,subject,predicate,object,validFrom,validTo?,ts}
 * 分层：
 *   core   固定事实（长期保留）
 *   recall 普通记忆（默认写入）
 *   archival 归档（超期/低价值）
 * 检索：BM25（ASCII 词 + CJK 二元组），无外部依赖、无模型。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'

const DEFAULT_HOME = process.env.DSH_HOME || join(dirname(new URL(import.meta.url).pathname), '..', '..', 'dsh-home')

function tokenize(text) {
  const out = []
  const lower = String(text ?? '').toLowerCase()
  for (const m of lower.matchAll(/[a-z0-9_./-]{2,}/g)) out.push(m[0])
  const cjk = lower.replace(/[^\u4e00-\u9fff]/g, '')
  for (let i = 0; i + 1 < cjk.length; i++) out.push(cjk.slice(i, i + 2))
  return out
}

export class MemoryStore {
  constructor(home = DEFAULT_HOME) {
    this.dir = join(home, 'memory')
    mkdirSync(this.dir, { recursive: true })
    this.eventsFile = join(this.dir, 'events.jsonl')
    this.factsFile = join(this.dir, 'facts.jsonl')
    this.events = this.#load(this.eventsFile)
    this.facts = this.#load(this.factsFile)
    this.#reindex()
  }

  #load(file) {
    if (!existsSync(file)) return []
    const rows = []
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const t = line.trim()
      if (!t) continue
      try { rows.push(JSON.parse(t)) } catch { /* 跳过坏行 */ }
    }
    return rows
  }

  #reindex() {
    this.df = new Map()
    this.tokens = []
    let total = 0
    for (const e of this.events) {
      const toks = tokenize(`${e.text} ${(e.tags ?? []).join(' ')}`)
      const uniq = new Set(toks)
      for (const t of uniq) this.df.set(t, (this.df.get(t) ?? 0) + 1)
      this.tokens.push(toks.slice())
      total += toks.length
    }
    this.avgLen = this.events.length > 0 ? total / this.events.length : 1
  }

  #append(file, rows) {
    mkdirSync(this.dir, { recursive: true })
    appendFileSync(file, rows.map((r) => JSON.stringify(r) + '\n').join(''))
  }

  put(text, { layer = 'recall', tags = [], sessionId = null, kind = 'note' } = {}) {
    const clean = String(text ?? '').trim()
    if (!clean) throw new Error('text 不能为空')
    if (!['core', 'recall', 'archival'].includes(layer)) throw new Error('layer 必须是 core/recall/archival')
    const hash = createHash('sha256').update(`${clean}\n${JSON.stringify(tags)}`).digest('hex').slice(0, 16)
    if (this.events.some((e) => e.hash === hash)) return { ok: true, deduped: true, id: this.events.find((e) => e.hash === hash).id }
    const rec = { id: `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, ts: Date.now(), layer, sessionId, kind, text: clean, tags, hash }
    this.events.push(rec)
    this.#append(this.eventsFile, [rec])
    this.#reindex()
    return { ok: true, deduped: false, id: rec.id }
  }

  search(query, { topK = 5, layer = null } = {}) {
    const q = tokenize(query)
    if (q.length === 0) return []
    const k1 = 1.5, b = 0.75
    const N = this.events.length
    const scored = []
    for (let i = 0; i < this.events.length; i++) {
      const e = this.events[i]
      if (layer && e.layer !== layer) continue
      const toks = this.tokens[i]
      const tf = new Map()
      for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1)
      let score = 0
      for (const term of q) {
        const f = tf.get(term) ?? 0
        if (f === 0) continue
        const df = this.df.get(term) ?? 0
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5))
        score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * toks.length) / this.avgLen)))
      }
      if (score > 0) scored.push({ score, ...e })
    }
    scored.sort((a, z) => z.score - a.score)
    return scored.slice(0, Math.max(1, Math.min(50, topK)))
  }

  /** 哈希向量检索（#64 无模型替代）：token 特征哈希到 256 维 + 余弦相似度。 */
  vectorSearch(query, { topK = 5, dim = 256 } = {}) {
    const vec = (tokens) => {
      const v = new Float64Array(dim)
      for (const t of tokens) {
        let h = 2166136261
        for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 16777619) }
        v[Math.abs(h) % dim] += 1
      }
      let norm = 0
      for (let i = 0; i < dim; i++) norm += v[i] * v[i]
      norm = Math.sqrt(norm) || 1
      for (let i = 0; i < dim; i++) v[i] /= norm
      return v
    }
    const qv = vec(tokenize(query))
    const scored = []
    for (let i = 0; i < this.events.length; i++) {
      const ev = vec(this.tokens[i])
      let dot = 0
      for (let d = 0; d < dim; d++) dot += qv[d] * ev[d]
      if (dot > 0) scored.push({ score: dot, ...this.events[i] })
    }
    scored.sort((a, z) => z.score - a.score)
    return scored.slice(0, Math.max(1, Math.min(50, topK)))
  }

  factPut({ subject, predicate, object, validFrom = null, validTo = null }) {
    if (!subject || !predicate || object === undefined) throw new Error('需要 subject/predicate/object')
    const rec = { id: `f-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, ts: Date.now(), subject: String(subject), predicate: String(predicate), object, validFrom: validFrom ?? Date.now(), validTo: validTo ?? null }
    this.facts.push(rec)
    this.#append(this.factsFile, [rec])
    return rec
  }

  factQuery({ subject, predicate = null, at = null } = {}) {
    const when = at ?? Date.now()
    return this.facts.filter((f) => {
      if (subject && f.subject !== subject) return false
      if (predicate && f.predicate !== predicate) return false
      return when >= f.validFrom && (f.validTo === null || when < f.validTo)
    })
  }

  stats() {
    const byLayer = { core: 0, recall: 0, archival: 0 }
    for (const e of this.events) byLayer[e.layer] = (byLayer[e.layer] ?? 0) + 1
    return { events: this.events.length, layers: byLayer, facts: this.facts.length, dir: this.dir }
  }
}

export const defaultStore = () => new MemoryStore()
