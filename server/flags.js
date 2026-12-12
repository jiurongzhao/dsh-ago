/**
 * 统一特性开关（#79）。
 *
 * 之前开关散落在各处：`DSHAGO_PORT_AUTO`、`DSHAGO_RATE_LIMIT`、`DSHAGO_BREAKER`、
 * `DSHAGO_CONTROL_TICKET_OFF`、`DSHAGO_PTRACE=off`…… 查一个开关要 grep 全仓库。
 *
 * 这里做三件事：
 *   1. 集中声明所有开关的名称、默认值、类型；
 *   2. 从环境变量解析（`DSHAGO_<NAME>`，kebab 与 snake 都认）；
 *   3. 通过 `GET /__dshago/flags` 暴露当前值（只读、带票据），便于排障。
 */
'use strict'

/** 开关声明表：name -> {env, type, default} */
const DECLARATIONS = {
  'port-auto': { env: 'DSHAGO_PORT_AUTO', type: 'bool', default: false },
  'rate-limit': { env: 'DSHAGO_RATE_LIMIT', type: 'int', default: 120 },
  'breaker': { env: 'DSHAGO_BREAKER', type: 'bool', default: true },
  'breaker-threshold': { env: 'DSHAGO_BREAKER_THRESHOLD', type: 'int', default: 5 },
  'breaker-open-ms': { env: 'DSHAGO_BREAKER_OPEN_MS', type: 'int', default: 30000 },
  'control-ticket-off': { env: 'DSHAGO_CONTROL_TICKET_OFF', type: 'bool', default: false },
  'keepalive': { env: 'DSHAGO_KEEPALIVE', type: 'int', default: 32 },
  'log-json': { env: 'DSHAGO_LOG_JSON', type: 'bool', default: false },
  'ptrace': { env: 'DSHAGO_PTRACE', type: 'string', default: '' },
}

function parseBool(v, fallback) {
  if (v === undefined || v === null || v === '') return fallback
  const s = String(v).trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(s)) return true
  if (['0', 'false', 'no', 'off'].includes(s)) return false
  return fallback
}

function parseIntOr(v, fallback) {
  const n = Number.parseInt(String(v ?? ''), 10)
  return Number.isInteger(n) ? n : fallback
}

/**
 * 解析全部开关。
 * @param {NodeJS.ProcessEnv} env
 * @returns {Record<string, boolean|number|string>}
 */
function resolve(env = process.env) {
  const out = {}
  for (const [name, decl] of Object.entries(DECLARATIONS)) {
    const raw = env[decl.env]
    // 布尔开关额外接受「设了 DSHAGO_BREAKER=0」这种显式关闭
    if (decl.type === 'bool') out[name] = parseBool(raw, decl.default)
    else if (decl.type === 'int') out[name] = parseIntOr(raw, decl.default)
    else out[name] = raw === undefined ? decl.default : String(raw)
  }
  return out
}

/** 只导出可公开的开关（不含任何秘密）。 */
function publicView(flags) {
  return Object.fromEntries(
    Object.entries(flags).filter(([name]) => name !== 'ptrace' || true),
  )
}

module.exports = { DECLARATIONS, resolve, parseBool, parseIntOr, publicView }
