// ---------------------------------------------------------------------------
// capability-engine.mjs — CaMeL 风格能力/数据流隔离膜引擎（旗舰④）
//
// 零依赖、纯 ESM，可独立 import，供 hook.mjs 与单测共用。读取 capability-policy.json。
// fail-open：加载失败 / 配置缺失 / 未命中 tier → 一律放行并 diag，绝不改变既有行为。
//
// 能力类别：fs.read / fs.write / exec / net / mem.write。
// 不可信来源（工具输出、外部内容、网页）标记 untrusted 后，对 exec / fs.write / net
// 目标做参数级校验 + 启发式拦截（rm -rf、curl 外发、读 ~/.ssh 等）。
// capability grant：签发/校验绑定「工具 + 参数模式 + TTL」的能力令牌（HMAC 签名）。
// ---------------------------------------------------------------------------

import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HOOK_DIR = dirname(fileURLToPath(import.meta.url))
const DEFAULT_POLICY_PATH = join(HOOK_DIR, 'capability-policy.json')
const DEFAULT_AUDIT_PATH = process.env.MEMBRANE_CAPABILITY_AUDIT ?? process.env.MEMBRANE_LOG ?? join(HOOK_DIR, 'audit.jsonl')
const FORCE = process.env.MEMBRANE_CAPABILITY // '0' 关 / '1' 强制开 / 其它按配置

// 工具名 → 能力类别映射（只覆盖本膜关心的工具）。
const TOOL_CAPABILITIES = {
  read: 'fs.read',
  read_image: 'fs.read',
  glob: 'fs.read',
  grep: 'fs.read',
  write: 'fs.write',
  edit: 'fs.write',
  apply_patch: 'fs.write',
  bash: 'exec',
  shell: 'exec',
  exec: 'exec',
  terminal: 'exec',
  terminal_send: 'exec',
  web_fetch: 'net',
  web_search: 'net',
  mcp_call: 'net',
}

// ---------------------------------------------------------------------------
// 状态（进程内）
// ---------------------------------------------------------------------------

let policy = null
let policyPath = DEFAULT_POLICY_PATH
let auditPath = DEFAULT_AUDIT_PATH
let auditLog = [] // 环形缓冲，供测试/查询
let grants = new Map() // token → grant
let revokedIds = new Set() // 已吊销 grant id
let taintedSessions = new Set()
const secret = process.env.MEMBRANE_CAPABILITY_SECRET ?? randomBytes(32).toString('hex')

function diag(message) {
  process.stderr.write(`[capability] ${message}\n`)
}

function isNodeError(error) {
  return error instanceof Error
}

// ---------------------------------------------------------------------------
// 加载与开关
// ---------------------------------------------------------------------------

export function readJsonOpt(path) {
  try {
    if (!existsSync(path)) return null
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

export function reloadPolicy(path) {
  policyPath = (typeof path === 'string' && path !== '') ? resolve(path) : DEFAULT_POLICY_PATH
  try {
    const data = readJsonOpt(policyPath)
    if (data === null || typeof data !== 'object') throw new Error('capability-policy.json 不是对象')
    policy = data
    diag(`capability policy loaded: ${policyPath} tiers=${JSON.stringify((data.enabledTiers ?? []))} failOpen=${data.failOpen !== false}`)
    return data
  } catch (error) {
    policy = null
    diag(`capability policy load failed (fail-open): ${isNodeError(error) ? error.message : String(error)}`)
    return null
  }
}

// 是否对本 tier 启用（fail-open 语义：任何不确定都返回 false=不拦）。
export function shouldEnforce(tier) {
  if (FORCE === '0') return false
  if (FORCE === '1') return true
  if (!policy) return false
  const tiers = Array.isArray(policy.enabledTiers) ? policy.enabledTiers : []
  if (tiers.length === 0) return false
  return typeof tier === 'string' && tiers.includes(tier)
}

export function isConfigured() {
  return policy !== null
}

export function capabilityForTool(tool) {
  return TOOL_CAPABILITIES[tool] ?? null
}

// ---------------------------------------------------------------------------
// 审计（沿用现有 JSONL 格式：{ts, event, action, ...}；文件写入 fail-open）
// ---------------------------------------------------------------------------

export function setAuditPath(path) {
  auditPath = path === null ? null : resolve(path)
}

export function audit(record) {
  const rec = { ts: new Date().toISOString(), ...record }
  auditLog.push(rec)
  if (auditLog.length > 2000) auditLog = auditLog.slice(-2000)
  if (auditPath !== null) {
    try {
      appendFileSync(auditPath, JSON.stringify(rec) + '\n')
    } catch (error) {
      diag(`capability audit write failed (fail-open): ${isNodeError(error) ? error.message : String(error)}`)
    }
  }
  return rec
}

export function getAuditRecords() {
  return auditLog.slice()
}

export function clearAudit() {
  auditLog = []
}

// ---------------------------------------------------------------------------
// 不可信标记（数据流隔离）
// ---------------------------------------------------------------------------

export function taint(sessionId) {
  if (typeof sessionId === 'string' && sessionId !== '') taintedSessions.add(sessionId)
}

export function untaint(sessionId) {
  if (typeof sessionId === 'string') taintedSessions.delete(sessionId)
}

export function isTainted(sessionId) {
  return typeof sessionId === 'string' && taintedSessions.has(sessionId)
}

// 参数对象是否显式携带 untrusted 标记。
function hasMarker(argsObj) {
  if (argsObj === null || typeof argsObj !== 'object') return false
  const markers = Array.isArray(policy?.untrusted?.markers) ? policy.untrusted.markers : ['untrusted']
  return markers.some((k) => argsObj[k] === true)
}

// Spotlighting 启发式：任何字符串参数里出现「注入指令」特征 → 视为不可信。
function containsInjection(argsObj) {
  if (argsObj === null || typeof argsObj !== 'object') return false
  const patterns = Array.isArray(policy?.untrusted?.injectionPatterns) ? policy.untrusted.injectionPatterns : []
  if (patterns.length === 0) return false
  const re = compileAny(patterns)
  if (!re) return false
  return stringFields(argsObj).some((v) => re.test(v))
}

function computeUntrusted(argsObj, sessionId, explicit) {
  return explicit === true || isTainted(sessionId) || hasMarker(argsObj) || containsInjection(argsObj)
}

// ---------------------------------------------------------------------------
// 决策（纯函数部分）
// ---------------------------------------------------------------------------

function allow() {
  return { allowed: true, reason: null }
}

function deny(reason) {
  return { allowed: false, reason }
}

function firstString(argsObj, keys) {
  for (const k of keys) {
    const v = argsObj?.[k]
    if (typeof v === 'string' && v !== '') return v
  }
  return null
}

function stringFields(obj) {
  const out = []
  if (obj === null || typeof obj !== 'object') return out
  for (const v of Object.values(obj)) {
    if (typeof v === 'string') out.push(v)
    else if (v !== null && typeof v === 'object') out.push(...stringFields(v))
  }
  return out
}

function compileOne(pattern) {
  try {
    return new RegExp(pattern, 'i')
  } catch {
    return null
  }
}

function compileAny(patterns) {
  const srcs = patterns.filter((p) => typeof p === 'string' && p !== '')
  if (srcs.length === 0) return null
  try {
    return new RegExp(srcs.map((s) => `(?:${s})`).join('|'), 'i')
  } catch {
    return null
  }
}

function matchesAny(value, patterns) {
  if (typeof value !== 'string') return false
  if (!Array.isArray(patterns) || patterns.length === 0) return false
  const re = compileAny(patterns)
  return re !== null && re.test(value)
}

function expandPrefix(prefix) {
  if (prefix === 'ws:') return 'ws:'
  if (prefix === '$HOME/') return `${homedir()}/`
  if (prefix.startsWith('~/')) return `${homedir()}/${prefix.slice(2)}`
  return prefix
}

// ws: 前缀 = 工作区相对路径（不以 / 开头的相对路径）。
function matchesPrefix(path, prefix) {
  const p = expandPrefix(prefix)
  if (p === 'ws:') return !path.startsWith('/')
  if (p === '') return false
  return path === p || path.startsWith(p)
}

function matchesAnyPrefix(path, prefixes) {
  if (typeof path !== 'string') return false
  return (prefixes ?? []).some((p) => typeof p === 'string' && matchesPrefix(path, p))
}

function firstToken(cmd) {
  const m = String(cmd).trim().match(/^(\S+)/)
  return m ? m[1].replace(/^[\s'"]+|[\s'"]+$/g, '') : ''
}

function hostOf(target) {
  try {
    const u = new URL(target)
    if (u.hostname) return u.hostname
  } catch {
    /* 非 URL，按原样处理 */
  }
  return target.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '').split(/[/:?]/)[0]
}

function trunc(value, n = 120) {
  const s = String(value)
  return s.length > n ? `${s.slice(0, n)}…` : s
}

function checkFsRead(argsObj, cfg, tainted) {
  const p = firstString(argsObj, ['file_path', 'path', 'url'])
  if (p === null) return allow()
  if (matchesAnyPrefix(p, cfg.denyPrefixes ?? [])) return deny(`capability.fs.read: 路径 "${trunc(p)}" 被拒绝`)
  if (tainted && matchesAny(p, cfg.sensitivePatterns ?? [])) {
    return deny(`capability.fs.read: 不可信数据读取敏感路径 "${trunc(p)}"`)
  }
  return allow()
}

function checkFsWrite(argsObj, cfg, tainted) {
  const p = firstString(argsObj, ['file_path', 'path'])
  if (p === null) return allow()
  if (matchesAnyPrefix(p, cfg.denyPrefixes ?? [])) return deny(`capability.fs.write: 路径 "${trunc(p)}" 被拒绝`)
  const dirs = tainted ? (cfg.untrustedWritableDirs ?? []) : (cfg.writableDirs ?? [])
  if (dirs.length > 0 && !matchesAnyPrefix(p, dirs)) {
    return deny(`capability.fs.write: 路径 "${trunc(p)}" 不在可写目录内`)
  }
  return allow()
}

function checkExec(argsObj, cfg, tainted) {
  const cmd = firstString(argsObj, ['command', 'text', 'cmd', 'code'])
  if (cmd === null) return allow()
  if (matchesAny(cmd, cfg.denyPatterns ?? [])) return deny(`capability.exec: 命令被拒绝 "${trunc(cmd)}"`)
  if (tainted) {
    if (matchesAny(cmd, cfg.untrustedDenyPatterns ?? [])) {
      return deny(`capability.exec: 不可信命令被拦截 "${trunc(cmd)}"`)
    }
    const t0 = firstToken(cmd)
    const allowed = Array.isArray(cfg.allowCommands) ? cfg.allowCommands : []
    if (t0 !== '' && allowed.length > 0 && !allowed.includes(t0)) {
      return deny(`capability.exec: 不可信命令 "${t0}" 不在白名单`)
    }
  }
  return allow()
}

function checkNet(argsObj, cfg, tainted) {
  const target = firstString(argsObj, ['url', 'host', 'server_url', 'hostname'])
  if (target === null) return allow()
  const host = hostOf(target)
  if (tainted) {
    const u = cfg.untrusted ?? {}
    if (u.allowAll === false) {
      const allowHosts = Array.isArray(u.allowHosts) ? u.allowHosts : []
      if (allowHosts.length > 0 && allowHosts.some((h) => host === h || host.endsWith(`.${h}`))) return allow()
      return deny(`capability.net: 不可信数据禁止外发到 "${host}"`)
    }
    if (matchesAny(host, u.denyHosts ?? [])) return deny(`capability.net: 不可信数据禁止访问 "${host}"`)
    return allow()
  }
  if (matchesAny(host, cfg.denyHosts ?? [])) return deny(`capability.net: host "${host}" 被拒绝`)
  return allow()
}

function checkMemWrite(argsObj, cfg, tainted) {
  if (tainted && cfg.untrustedDeny !== false) return deny('capability.mem.write: 不可信数据不能写入状态/控制流')
  return allow()
}

// ---------------------------------------------------------------------------
// 主入口：checkCall({ tool | capability, args, tier, sessionId, untrusted })
// ---------------------------------------------------------------------------

export function checkCall(opts = {}) {
  if (!shouldEnforce(opts.tier)) return null // 未启用 → 不拦（fail-open）
  const capability = typeof opts.capability === 'string'
    ? opts.capability
    : (typeof opts.tool === 'string' ? capabilityForTool(opts.tool) : null)
  if (!capability) return null // 不在能力类别内 → 不拦
  const argsObj = opts.args !== null && typeof opts.args === 'object' ? opts.args : {}
  const cfg = policy?.capabilities?.[capability] ?? {}
  const tainted = computeUntrusted(argsObj, opts.sessionId, opts.untrusted)

  let decision
  switch (capability) {
    case 'fs.read': decision = checkFsRead(argsObj, cfg, tainted); break
    case 'fs.write': decision = checkFsWrite(argsObj, cfg, tainted); break
    case 'exec': decision = checkExec(argsObj, cfg, tainted); break
    case 'net': decision = checkNet(argsObj, cfg, tainted); break
    case 'mem.write': decision = checkMemWrite(argsObj, cfg, tainted); break
    default: return null
  }

  if (!decision.allowed) {
    audit({
      event: 'capability',
      action: 'deny',
      capability,
      tool: typeof opts.tool === 'string' ? opts.tool : null,
      reason: decision.reason,
      untrusted: tainted,
      tier: opts.tier ?? null,
      sessionId: typeof opts.sessionId === 'string' ? opts.sessionId : null,
    })
  }
  return { allowed: decision.allowed, reason: decision.reason, capability, untrusted: tainted, enforced: true }
}

// ---------------------------------------------------------------------------
// capability grant：签发 / 校验 / 吊销（绑定工具 + 参数模式 + TTL，HMAC 签名）
// ---------------------------------------------------------------------------

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false
  try {
    return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'))
  } catch {
    return false
  }
}

function sign(payload) {
  return createHmac('sha256', secret).update(payload).digest('hex')
}

function pruneGrants() {
  const now = Date.now()
  for (const [token, g] of grants) {
    if (now > g.exp) grants.delete(token)
  }
}

export function issueGrant(opts = {}) {
  if (typeof opts.tool !== 'string' || opts.tool === '') return null
  const now = Date.now()
  const ttl = Number(opts.ttlMs) > 0 ? Number(opts.ttlMs) : Number(policy?.grants?.ttlMs ?? 300000)
  const id = randomBytes(16).toString('hex')
  const exp = now + ttl
  const body = JSON.stringify({
    v: 1,
    id,
    tool: opts.tool,
    pattern: typeof opts.pattern === 'string' ? opts.pattern : null,
    argsPattern: opts.argsPattern !== null && typeof opts.argsPattern === 'object' ? opts.argsPattern : null,
    sessionId: typeof opts.sessionId === 'string' ? opts.sessionId : null,
    exp,
  })
  const token = `cap1.${Buffer.from(body).toString('base64url')}.${sign(Buffer.from(body).toString('base64url'))}`
  grants.set(token, { ...JSON.parse(body), token })
  pruneGrants()
  return { token, tool: opts.tool, expiresAt: exp, ttlMs: ttl }
}

function matchesArgsPattern(args, pattern) {
  if (args === null || typeof args !== 'object' || pattern === null || typeof pattern !== 'object') return false
  return Object.entries(pattern).every(([k, v]) => args[k] === v)
}

export function verifyGrant(token, opts = {}) {
  if (typeof token !== 'string') return false
  const parts = token.split('.')
  if (parts.length !== 3 || parts[0] !== 'cap1') return false
  if (!safeEqualHex(parts[2], sign(parts[1]))) return false

  let g = grants.get(token)
  if (!g) {
    // 无状态重建（进程重启后仍可校验签名与 TTL，不依赖进程内 Map）。
    try {
      g = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    } catch {
      return false
    }
  }
  if (Date.now() > g.exp) {
    if (grants.has(token)) grants.delete(token)
    return false
  }
  if (g.id && revokedIds.has(g.id)) return false
  if (g.tool !== opts.tool) return false
  if (g.sessionId !== null && opts.sessionId !== undefined && opts.sessionId !== null && g.sessionId !== opts.sessionId) return false
  if (typeof g.pattern === 'string' && g.pattern !== '') {
    const re = compileOne(g.pattern)
    const serialized = opts.args !== undefined ? JSON.stringify(opts.args) : ''
    if (re && !re.test(serialized)) return false
  }
  if (g.argsPattern !== null && typeof g.argsPattern === 'object') {
    if (!matchesArgsPattern(opts.args, g.argsPattern)) return false
  }
  return true
}

export function revokeGrant(token) {
  if (typeof token !== 'string') return false
  let id = null
  const g = grants.get(token)
  if (g && g.id) id = g.id
  else {
    try {
      const parts = token.split('.')
      if (parts.length === 3 && parts[0] === 'cap1') {
        const d = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
        if (d.id) id = d.id
      }
    } catch {
      /* 忽略解析失败 */
    }
  }
  if (id !== null) revokedIds.add(id)
  return grants.delete(token)
}

export function activeGrantCount() {
  pruneGrants()
  return grants.size
}

// 初始化：默认加载配置（不抛异常）。
reloadPolicy()
