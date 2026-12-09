// control/hook.mjs
//
// L2 data membrane (数据膜) — field-level control over DSH internals with
// ZERO bytes changed in vendor/ or app/.
//
// Load with:
//   NODE_OPTIONS="--import /path/to/control/hook.mjs" node .../dsh/lib/bin.js web ...
//
// Three-file surface (everything else is this file's internals):
//   control/hook.mjs     the only code (L2 module hook)
//   control/policy.json  the only config (rules: module + export + action + pattern)
//   control/audit.jsonl  auto-produced append-only audit trail
//
// Two hard constraints (do not relax):
//   1. Audit is APPEND-ONLY. This file never deletes or rewrites audit lines;
//      it only appendFileSync()s JSONL records.
//   2. Kill switch: when control/policy.json is absent, every rule is dropped
//      (all-allow) on the next reload. Deleting the file = full pass-through.
//
// Mechanism: Node's ESM loader hooks (`module.registerHooks`, Node >= 22.10).
// The synchronous `load` hook receives the final file URL *and* the resolved
// source of every ESM module before evaluation. For each module in the wrapping
// table below we detect the exact top-level binding declarations in the source
// and append a self-contained wrapper that re-binds them through
// `globalThis.__dshMembrane.call(...)`. Everything is optional and wrapped in
// try/catch: a failed wrap logs to stderr and never breaks startup.
//
// Why method-level wrapping, not Proxy: a Proxy wrapping a live Session /
// SessionStore object would break identity equality (`store.get(id) === session`
// and `attachments.get(session)` checks across the code base). Re-assigning a
// class's prototype methods (or a mutable module binding) keeps object identity
// intact and only changes the single call path we care about.

import { registerHooks } from 'node:module'
import { appendFileSync, readFileSync, existsSync, watch } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// ---------------------------------------------------------------------------
// Paths — resolved against this file's directory so cwd never matters.
// ---------------------------------------------------------------------------

const HOOK_DIR = dirname(fileURLToPath(import.meta.url))
const POLICY_PATH = join(HOOK_DIR, 'policy.json')
const DEFAULT_AUDIT_PATH = process.env.MEMBRANE_LOG ?? join(HOOK_DIR, 'audit.jsonl')
const MAX_SUMMARY = Number(process.env.MEMBRANE_SUMMARY_MAX ?? 500) || 500

function diag(message) {
  process.stderr.write(`[membrane] ${message}\n`)
}

// ---------------------------------------------------------------------------
// Wrapping table — module → bindings. "binding" is the top-level name inside
// the module (exported or not; minified names survive because these are the
// declared identifiers). `kind: "function"` re-binds the module binding itself;
// `kind: "class"` re-binds the listed prototype methods (identity-preserving).
//
// `denyReturn` is only set where a safe, semantically-equivalent "nothing
// happened" return exists. `redactArgIndexes` is only set where redacting a
// specific argument is well-defined. Every other export is audit-capable and,
// if a deny/redact rule points at it, falls back to a pass-through with an
// explicit "unsupported" audit record rather than corrupting the loop.
// ---------------------------------------------------------------------------

const WRAP_TABLE = {
  '@deepseek-ai/dsh-tools': [
    {
      binding: 'executeToolBatch', kind: 'function',
      denyReturn: { results: [], additionalContexts: [], concluded: false },
      redactArgIndexes: [0],
    },
    { binding: 'ToolsService', kind: 'class', methods: ['execute', 'register', 'visible', 'guard'] },
  ],
  '@deepseek-ai/dsh-agent-loop': [
    { binding: 'ReactLoopAgent', kind: 'class', methods: ['turn', 'step', 'prepareRequest', 'buildRequest'] },
  ],
  '@deepseek-ai/dsh-llm-deepseek': [
    { binding: 'DeepSeekAdapter', kind: 'class', methods: ['stream', 'prepareCall', 'resolveModel'] },
  ],
  '@deepseek-ai/dsh-llm': [
    { binding: 'LlmAdapter', kind: 'class', methods: ['resolveModel', 'listModels', 'providerInfo'] },
  ],
  '@deepseek-ai/cordis': [
    { binding: 'EventsService', kind: 'class', methods: ['emit', 'serial', 'parallel', 'waterfall', 'bail'] },
    { binding: 'RegistryService', kind: 'class', methods: ['plugin', 'inject', 'resolve', 'intercept'] },
    { binding: 'Fiber', kind: 'class', methods: ['_execute', '_reload', '_unload'] },
  ],
  '@deepseek-ai/dsh-subagent': [
    { binding: 'SubagentRuntime', kind: 'class', methods: ['prompt', 'sendMessage', 'listDescendants', 'interrupt', 'waitForTreeWork'] },
  ],
  '@deepseek-ai/dsh-session-store': [
    { binding: 'Session', kind: 'class', methods: ['append'], redactArgIndexes: [1] },
    { binding: 'SessionStore', kind: 'class', methods: ['prepare', 'flush', 'get'] },
  ],
  '@deepseek-ai/dsh-compaction-basic': [
    { binding: 'BasicCompactionEngine', kind: 'class', methods: ['compactIfNeeded', 'compactPressure', 'compactNow', 'summarize'] },
  ],
}

// ---------------------------------------------------------------------------
// Policy state — hot-reloaded from control/policy.json via fs.watch.
// ---------------------------------------------------------------------------

let auditPath = DEFAULT_AUDIT_PATH
let policyRules = []
// Fast index: "module\0export" → matching rules. Empty ⇒ zero overhead pass-through.
let ruleIndex = new Map()

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function declared(source, name) {
  const n = escapeRe(name)
  const re = new RegExp(
    `(?:async\\s+function\\s+${n}\\s*\\(|function\\s*\\*\\s*${n}\\s*\\(|function\\s+${n}\\s*\\(|class\\s+${n}\\b|(?:var|let)\\s+${n}\\s*=)`,
  )
  return re.test(source)
}

function normalizeRules(rules) {
  if (!Array.isArray(rules)) return []
  const out = []
  for (const r of rules) {
    if (!r || typeof r !== 'object') continue
    if (typeof r.module !== 'string' || typeof r.export !== 'string') continue
    if (r.action !== 'audit' && r.action !== 'deny' && r.action !== 'redact') continue
    let pattern = null
    if (r.pattern !== undefined && r.pattern !== null) {
      try {
        new RegExp(r.pattern)
        pattern = String(r.pattern)
      } catch {
        diag(`policy rule ${r.module}/${r.export} has invalid pattern; skipped`)
        continue
      }
    }
    out.push({ module: r.module, export: r.export, action: r.action, pattern })
  }
  return out
}

function rebuildIndex() {
  const map = new Map()
  for (const r of policyRules) {
    const key = `${r.module}\u0000${r.export}`
    const list = map.get(key)
    if (list) list.push(r)
    else map.set(key, [r])
  }
  ruleIndex = map
}

// Returns { status: 'ok'|'missing'|'invalid', logPath?, rules?, error? }.
function readPolicyFile() {
  if (!existsSync(POLICY_PATH)) return { status: 'missing' }
  let raw
  try {
    raw = readFileSync(POLICY_PATH, 'utf8')
  } catch (error) {
    return { status: 'invalid', error: String(error && error.message) }
  }
  try {
    const parsed = JSON.parse(raw)
    // Precedence: MEMBRANE_LOG env > policy.json logPath > <hookdir>/audit.jsonl.
    let logPath = DEFAULT_AUDIT_PATH
    if (!process.env.MEMBRANE_LOG && typeof parsed.logPath === 'string' && parsed.logPath) {
      logPath = isAbsolute(parsed.logPath) ? parsed.logPath : resolve(HOOK_DIR, parsed.logPath)
    }
    return { status: 'ok', logPath, rules: normalizeRules(parsed.rules) }
  } catch (error) {
    return { status: 'invalid', error: String(error && error.message) }
  }
}

function applyPolicy(loaded, reason) {
  if (loaded.status === 'missing') {
    // Kill switch: file gone ⇒ all-allow.
    policyRules = []
    rebuildIndex()
    auditAppend({ ts: Date.now(), event: 'policy-reload', reason: 'missing', rules: 0, note: 'kill-switch: policy.json absent, all allow' })
    diag(`policy-reload (missing): all allow`)
  } else if (loaded.status === 'ok') {
    policyRules = loaded.rules
    auditPath = loaded.logPath
    rebuildIndex()
    auditAppend({ ts: Date.now(), event: 'policy-reload', reason: reason ?? 'startup', rules: policyRules.length, logPath: auditPath })
    diag(`policy loaded: ${policyRules.length} rule(s), audit=${auditPath}`)
  } else {
    // Invalid JSON keeps the previous rules (never silently open the gate).
    auditAppend({ ts: Date.now(), event: 'policy-reload', reason: 'invalid', error: loaded.error, rules: policyRules.length, note: 'kept previous rules' })
    diag(`policy-reload (invalid JSON): kept previous rules — ${loaded.error}`)
  }
}

// ---------------------------------------------------------------------------
// Audit — append-only JSONL.
// ---------------------------------------------------------------------------

function auditAppend(record) {
  try {
    appendFileSync(auditPath, JSON.stringify(record) + '\n')
  } catch (error) {
    diag(`audit append failed: ${error && error.message}`)
  }
}

// ---------------------------------------------------------------------------
// Value helpers — bounded, cycle-safe summary + field-level redaction.
// ---------------------------------------------------------------------------

function summarize(value, max = MAX_SUMMARY) {
  const seen = new WeakSet()
  const walk = (v, depth) => {
    if (depth > 6) return '[depth]'
    if (v === null || v === undefined) return v
    const t = typeof v
    if (t === 'string' || t === 'boolean' || t === 'number') return v
    if (t === 'bigint') return `${v}n`
    if (t === 'symbol') return v.toString()
    if (t === 'function') return `[Function:${v.name || 'anonymous'}]`
    if (v instanceof Error) return { name: v.name, message: v.message }
    if (ArrayBuffer.isView(v)) return `[TypedArray:${v.constructor.name}:${v.length}]`
    if (t !== 'object') return `[unserializable:${t}]`
    if (seen.has(v)) return '[Circular]'
    seen.add(v)
    if (Array.isArray(v)) {
      const out = []
      const n = Math.min(v.length, 50)
      for (let i = 0; i < n; i++) {
        try { out.push(walk(v[i], depth + 1)) } catch { out.push('[getter-error]') }
      }
      if (v.length > n) out.push(`…(+${v.length - n})`)
      return out
    }
    const out = {}
    let keys
    try { keys = Object.keys(v) } catch { return '[unlistable]' }
    const n = Math.min(keys.length, 50)
    for (let i = 0; i < n; i++) {
      try { out[keys[i]] = walk(v[keys[i]], depth + 1) } catch { out[keys[i]] = '[getter-error]' }
    }
    if (keys.length > n) out['…'] = `(+${keys.length - n} keys)`
    return out
  }
  try {
    const text = JSON.stringify(walk(value, 0))
    return text.length > max ? `${text.slice(0, max)}\u2026(+${text.length - max})` : text
  } catch {
    return '[summarize-failed]'
  }
}

function compilePattern(pattern) {
  try {
    return new RegExp(pattern, 'g')
  } catch {
    return null
  }
}

function redact(value, pattern) {
  const re = compilePattern(pattern)
  if (!re) return value
  const seen = new WeakSet()
  const walk = (v) => {
    if (typeof v === 'string') return v.replace(re, '[REDACTED]')
    if (v && typeof v === 'object') {
      if (seen.has(v)) return v
      seen.add(v)
      if (Array.isArray(v)) return v.map(walk)
      const out = {}
      for (const k of Object.keys(v)) {
        try { out[k] = walk(v[k]) } catch { out[k] = v[k] }
      }
      return out
    }
    return v
  }
  try { return walk(value) } catch { return value }
}

function redactArgs(spec, args, pattern) {
  const idxs = spec.redactArgIndexes
  if (!idxs) return args
  const out = args.slice()
  for (const i of idxs) {
    if (i >= 0 && i < out.length) out[i] = redact(out[i], pattern)
  }
  return out
}

// ---------------------------------------------------------------------------
// The membrane runtime exposed to wrapped modules via globalThis.
// ---------------------------------------------------------------------------

function settle(base, result, t0) {
  if (result && typeof result.then === 'function') {
    return Promise.resolve(result).then(
      (value) => {
        auditAppend({ ...base, ok: true, result: summarize(value), durationMs: Date.now() - t0 })
        return value
      },
      (error) => {
        auditAppend({ ...base, ok: false, error: String(error && error.message), durationMs: Date.now() - t0 })
        throw error
      },
    )
  }
  auditAppend({ ...base, ok: true, result: summarize(result), durationMs: Date.now() - t0 })
  return result
}

function call(spec, orig, thisArg, args) {
  const key = `${spec.module}\u0000${spec.export}`
  const candidates = ruleIndex.get(key)
  // Fast path: no rule targets this export — zero behaviour change.
  if (!candidates || candidates.length === 0) return Reflect.apply(orig, thisArg, args)

  const argsSummary = summarize(args)
  let rule = null
  for (const r of candidates) {
    if (r.pattern) {
      const re = compilePattern(r.pattern)
      if (re && !re.test(argsSummary)) continue
    }
    rule = r
    break
  }
  if (!rule) return Reflect.apply(orig, thisArg, args)

  const t0 = Date.now()
  const base = { ts: t0, module: spec.module, export: spec.export, action: rule.action, args: argsSummary }

  if (rule.action === 'deny') {
    if (spec.denyReturn !== undefined) {
      auditAppend({ ...base, event: 'deny', result: summarize(spec.denyReturn) })
      return spec.denyReturn
    }
    // No safe deny return exists for this export: record the intent, pass through.
    return settle({ ...base, action: 'deny-unsupported', note: 'no safe deny return; passed through' }, Reflect.apply(orig, thisArg, args), t0)
  }

  if (rule.action === 'redact') {
    if (spec.redactArgIndexes) {
      const actual = redactArgs(spec, args, rule.pattern)
      return settle({ ...base, event: 'redact', argsRedacted: summarize(actual) }, Reflect.apply(orig, thisArg, actual), t0)
    }
    return settle({ ...base, action: 'redact-unsupported', note: 'no redact target; passed through' }, Reflect.apply(orig, thisArg, args), t0)
  }

  return settle({ ...base, event: 'audit' }, Reflect.apply(orig, thisArg, args), t0)
}

const membrane = {
  log(level, module, name, message) {
    diag(`${level} ${module} ${name}: ${message}`)
  },
  call,
}

globalThis.__dshMembrane = membrane

// ---------------------------------------------------------------------------
// Snippet builder — appended to a matched module's source, evaluated inside
// that module's own scope so the top-level bindings are reachable.
// ---------------------------------------------------------------------------

function specFor(module, exportName, denyReturn, redactArgIndexes) {
  const spec = { module, export: exportName }
  if (denyReturn !== undefined) spec.denyReturn = denyReturn
  if (redactArgIndexes) spec.redactArgIndexes = redactArgIndexes
  return JSON.stringify(spec)
}

function buildSnippet(moduleName, entries) {
  const parts = [';{/* data-membrane L2 */ const __m = globalThis.__dshMembrane; if (__m) {']
  for (const entry of entries) {
    if (entry.kind === 'function') {
      const spec = specFor(moduleName, entry.binding, entry.denyReturn, entry.redactArgIndexes)
      parts.push(
        `try{const __o=(typeof ${entry.binding}==="undefined"?void 0:${entry.binding});if(__o){` +
        `${entry.binding}=function(...__a){return __m.call(${spec},__o,this,__a)};}}` +
        `catch(__e){__m.log("wrap-error","${moduleName}","${entry.binding}",String(__e&&__e.message));}`,
      )
    } else {
      const wraps = (entry.methods ?? []).map((method) => {
        const spec = specFor(moduleName, `${entry.binding}.${method}`, entry.denyReturn, entry.redactArgIndexes)
        return (
          `{const __o=__p[${JSON.stringify(method)}];if(typeof __o==="function"){` +
          `__p[${JSON.stringify(method)}]=function(...__a){return __m.call(${spec},__o,this,__a)};}}`
        )
      }).join('')
      parts.push(
        `try{const __c=(typeof ${entry.binding}==="undefined"?void 0:${entry.binding});` +
        `const __p=__c&&__c.prototype;if(__p){${wraps}};}` +
        `catch(__e){__m.log("wrap-error","${moduleName}","${entry.binding}",String(__e&&__e.message));}`,
      )
    }
  }
  parts.push('}}')
  return parts.join('')
}

// ---------------------------------------------------------------------------
// Loader hooks (both synchronous — required for the ESM loader's sync path).
// ---------------------------------------------------------------------------

function resolveHook(specifier, context, nextResolve) {
  return nextResolve(specifier, context)
}

function loadHook(url, context, nextLoad) {
  const match = /node_modules\/@deepseek-ai\/([^/]+)\//.exec(url)
  if (match === null) return nextLoad(url, context)
  const moduleName = `@deepseek-ai/${match[1]}`
  const entries = WRAP_TABLE[moduleName]
  if (!entries) return nextLoad(url, context)

  const result = nextLoad(url, context)
  const source = result.source
  const text = typeof source === 'string' ? source : (source ? source.toString('utf8') : '')

  const matched = entries.filter((entry) => declared(text, entry.binding))
  if (matched.length === 0) return result

  const snippet = buildSnippet(moduleName, matched)
  for (const entry of matched) {
    const targets = entry.kind === 'function' ? [entry.binding] : (entry.methods ?? []).map((m) => `${entry.binding}.${m}`)
    diag(`wrapping ${moduleName}: ${targets.join(', ')} (${url})`)
  }
  return { ...result, source: text + snippet }
}

// ---------------------------------------------------------------------------
// Boot: load initial policy, install hot reload, register hooks.
// ---------------------------------------------------------------------------

applyPolicy(readPolicyFile(), 'startup')

let reloadTimer = null
function scheduleReload() {
  if (reloadTimer) return
  reloadTimer = setTimeout(() => {
    reloadTimer = null
    applyPolicy(readPolicyFile(), 'changed')
  }, 60)
}

try {
  const watcher = watch(HOOK_DIR, (event, filename) => {
    if (filename === 'policy.json' || filename === null) scheduleReload()
  })
  // Never keep a short-lived process (e.g. `dsh --version`) alive just for the
  // watcher. A long-lived server has its own handles that keep the loop running.
  watcher.unref()
} catch (error) {
  diag(`fs.watch failed; hot reload disabled: ${error && error.message}`)
}

try {
  registerHooks({ resolve: resolveHook, load: loadHook })
  diag(`registerHooks installed; policy=${POLICY_PATH} audit=${auditPath} rules=${policyRules.length}`)
} catch (error) {
  diag(`registerHooks FAILED: ${error && error.message}`)
}
