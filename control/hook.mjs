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
//
// 刀 B — generic D0 wrapping (opt-in, env-gated):
//   MEMBRANE_GENERIC=1        enable generic wrapping driven by control/atoms.json
//   MEMBRANE_SAMPLE=N         audit 1 call in N per atom (default 50)
//   MEMBRANE_ATOMS=<path>     override the atom registry (default control/atoms.json)
//   MEMBRANE_GENERIC_STATS=<path>  write a JSON snapshot of what got wrapped
//   Only registry rows with status === "wrappable" and kind function/class/var-let
//   are wrapped. `const` / `const-object` / `forwarded` / needs-source-rewrite rows
//   are skipped. Bindings already wrapped by WRAP_TABLE are never wrapped twice.
//   Atom IDs follow the registry: d0.export.<pkg>.<export>[.<method>].
//   With MEMBRANE_GENERIC unset nothing in this section runs (zero overhead).

import { registerHooks } from 'node:module'
import { appendFileSync, readFileSync, existsSync, watch, writeFileSync } from 'node:fs'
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
// 刀 B — generic D0 wrapping: atom registry (control/atoms.json) driven.
// ---------------------------------------------------------------------------

const GENERIC_ENABLED = process.env.MEMBRANE_GENERIC === '1'
const GENERIC_SAMPLE = (() => {
  const n = Number(process.env.MEMBRANE_SAMPLE ?? 50)
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 50
})()
const ATOMS_PATH = process.env.MEMBRANE_ATOMS ?? join(HOOK_DIR, 'atoms.json')
const GENERIC_STATS_PATH = process.env.MEMBRANE_GENERIC_STATS ?? null
const GENERIC_KINDS = new Set(['function', 'class', 'var-let'])

// Bindings/methods already owned by the fixed WRAP_TABLE — never re-wrap them.
const FIXED_KEYS = new Set()
for (const [moduleName, entries] of Object.entries(WRAP_TABLE)) {
  for (const entry of entries) {
    if (entry.kind === 'function') FIXED_KEYS.add(`${moduleName}\u0000${entry.binding}`)
    else for (const method of entry.methods ?? []) FIXED_KEYS.add(`${moduleName}\u0000${entry.binding}.${method}`)
  }
}

// `${package}\u0000${moduleFile}` → [{ export, kind, atom }]
let genericIndex = new Map()
const genericStats = {
  registryAtoms: 0, registryModules: 0,
  skippedFixedBinding: 0, skippedAlreadyWrapped: 0, skippedField: 0,
  bindings: 0, classes: 0, functions: 0, varLets: 0,
  methods: 0, modulesWrapped: 0,
  calls: 0, samples: 0,
}
const wrappedAtoms = new Set()
// Registry atom ids that resolved to a wrappable local binding (any module), and
// those that were looked at but did not resolve in the module that declared them.
const resolvedAtomIds = new Set()
const missedAtomIds = new Set()
const perModule = new Map()

function unresolvedAtoms() {
  return [...missedAtomIds].filter((id) => !resolvedAtomIds.has(id)).sort()
}

function countPerModule(moduleName, field) {
  let row = perModule.get(moduleName)
  if (row === undefined) {
    row = { bindings: 0, methods: 0 }
    perModule.set(moduleName, row)
  }
  row[field]++
}

function writeGenericStats() {
  if (GENERIC_STATS_PATH === null) return
  try {
    writeFileSync(GENERIC_STATS_PATH, JSON.stringify({
      ts: Date.now(),
      enabled: GENERIC_ENABLED,
      sample: GENERIC_SAMPLE,
      registryAtoms: genericStats.registryAtoms,
      registryModules: genericStats.registryModules,
      bindings: genericStats.bindings,
      classes: genericStats.classes,
      functions: genericStats.functions,
      varLets: genericStats.varLets,
      methods: genericStats.methods,
      wrappedAtoms: wrappedAtoms.size,
      resolvedAtoms: resolvedAtomIds.size,
      unresolved: unresolvedAtoms().length,
      unresolvedAtoms: unresolvedAtoms(),
      skippedFixedBinding: genericStats.skippedFixedBinding,
      skippedAlreadyWrapped: genericStats.skippedAlreadyWrapped,
      skippedField: genericStats.skippedField,
      modulesWrapped: genericStats.modulesWrapped,
      calls: genericStats.calls,
      samples: genericStats.samples,
      perModule: Object.fromEntries([...perModule.entries()].map(([k, v]) => [k, v])),
      atoms: [...wrappedAtoms].sort(),
    }, null, 1) + '\n')
  } catch (error) {
    diag(`generic stats write failed: ${error && error.message}`)
  }
}

// Reads control/atoms.json once. Never throws: a broken/missing registry simply
// leaves generic wrapping disabled (pure pass-through).
function loadGenericIndex() {
  if (!GENERIC_ENABLED) return
  if (!existsSync(ATOMS_PATH)) {
    diag(`generic: atom registry not found at ${ATOMS_PATH}; generic wrapping disabled`)
    return
  }
  let rows
  try {
    rows = JSON.parse(readFileSync(ATOMS_PATH, 'utf8'))
  } catch (error) {
    diag(`generic: atom registry unreadable (${error && error.message}); generic wrapping disabled`)
    return
  }
  if (!Array.isArray(rows)) {
    diag('generic: atom registry is not an array; generic wrapping disabled')
    return
  }
  const index = new Map()
  for (const row of rows) {
    if (!row || row.status !== 'wrappable') continue
    if (!GENERIC_KINDS.has(row.kind)) continue
    if (typeof row.package !== 'string' || typeof row.module !== 'string' || typeof row.export !== 'string') continue
    const item = { export: row.export, kind: row.kind, atom: typeof row.atom === 'string' ? row.atom : `d0.export.${row.package}.${row.export}` }
    const keys = [`${row.package}\u0000${row.module}`]
    // 28 of the 560 rows are declared in a rollup chunk and only re-exported by the
    // entry module (`definition_module`). The appended snippet runs in the module
    // that owns the binding, so index those rows under their definition module too.
    if (typeof row.definition_module === 'string' && row.definition_module !== '' && row.definition_module !== row.module) {
      keys.push(`${row.package}\u0000${row.definition_module}`)
    }
    for (const key of keys) {
      const list = index.get(key)
      if (list) list.push(item)
      else index.set(key, [item])
    }
    genericStats.registryAtoms++
  }
  genericIndex = index
  genericStats.registryModules = index.size
  diag(`generic: ${genericStats.registryAtoms} wrappable atom(s) / ${index.size} module(s); sample=1/${GENERIC_SAMPLE}; audit=${auditPath}`)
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

// Exported name → local top-level binding name, from `export { Local as Exported }`
// blocks and `export default class Name`. The atom registry records the *export*
// name; the appended snippet can only re-bind the *local* identifier.
function localBindings(source) {
  const map = new Map()
  const re = /^export\s*\{([^}]*)\}/gm
  let m
  while ((m = re.exec(source)) !== null) {
    for (const raw of m[1].split(',')) {
      const part = raw.trim()
      if (!part) continue
      const mm = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(part)
      if (mm === null) continue
      const local = mm[1]
      const exported = mm[2] ?? local
      if (!map.has(exported)) map.set(exported, local)
    }
  }
  const def = /export\s+default\s+(?:async\s+)?(?:class|function\s*\*?)\s+([A-Za-z_$][\w$]*)/.exec(source)
  if (def !== null && !map.has('default')) map.set('default', def[1])
  return map
}

// Registry atoms for one module file → the concrete bindings to wrap, deduped by
// local binding (a class exported both named and as `default` is ONE binding).
function genericEntriesFor(pkg, moduleFile, source) {
  const atoms = genericIndex.get(`${pkg}\u0000${moduleFile}`)
  if (atoms === undefined || atoms.length === 0) return []
  const locals = localBindings(source)
  const byLocal = new Map()
  for (const atom of atoms) {
    const mapped = locals.get(atom.export)
    const local = mapped !== undefined ? mapped : (declared(source, atom.export) ? atom.export : null)
    if (local === null || !declared(source, local)) {
      missedAtomIds.add(atom.atom)
      continue
    }
    resolvedAtomIds.add(atom.atom)
    const group = byLocal.get(local)
    if (group === undefined) byLocal.set(local, { atoms: [atom] })
    else group.atoms.push(atom)
  }
  const moduleName = `@deepseek-ai/${pkg}`
  const out = []
  for (const [local, group] of byLocal) {
    if (FIXED_KEYS.has(`${moduleName}\u0000${local}`)) {
      genericStats.skippedFixedBinding++
      continue
    }
    // Prefer the named export over `default`: same binding, stable atom id.
    const primary = group.atoms.find((a) => a.export !== 'default') ?? group.atoms[0]
    if (primary.kind === 'class') {
      out.push({
        kind: 'generic-class', binding: local, export: primary.export, atom: primary.atom,
      })
    } else {
      out.push({
        kind: 'generic-fn', binding: local, export: primary.export, atom: primary.atom,
        atomKind: primary.kind,
      })
    }
  }
  return out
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

function invokeWith(orig, thisArg, args, newTarget) {
  return newTarget ? Reflect.construct(orig, args, newTarget) : Reflect.apply(orig, thisArg, args)
}

function call(spec, orig, thisArg, args, newTarget) {
  // `key` is precomputed when the spec is built: no string concat on the hot path.
  const candidates = ruleIndex.get(spec.key ?? `${spec.module}\u0000${spec.export}`)
  // Fast path: no policy rule targets this export.
  if (!candidates || candidates.length === 0) {
    if (!spec.generic) return invokeWith(orig, thisArg, args, newTarget)
    // 刀 B: generic D0 wrapping — audit 1 call in `spec.sample` per atom.
    spec.hits = (spec.hits ?? 0) + 1
    genericStats.calls++
    if (GENERIC_STATS_PATH !== null && genericStats.calls % 4096 === 0) writeGenericStats()
    if (spec.sample > 1 && (spec.hits % spec.sample) !== 0) return invokeWith(orig, thisArg, args, newTarget)
    genericStats.samples++
    const gt0 = Date.now()
    return settle(
      {
        ts: gt0, event: 'audit', generic: true, atom: spec.atom,
        sample: spec.sample, sampleIndex: spec.hits,
        module: spec.module, export: spec.export,
        ...(spec.member !== undefined ? { member: spec.member } : {}),
        args: summarize(args),
      },
      invokeWith(orig, thisArg, args, newTarget),
      gt0,
    )
  }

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
  if (!rule) return invokeWith(orig, thisArg, args, newTarget)

  const t0 = Date.now()
  const base = { ts: t0, module: spec.module, export: spec.export, action: rule.action, args: argsSummary }
  if (spec.atom !== undefined) base.atom = spec.atom

  if (rule.action === 'deny') {
    if (spec.denyReturn !== undefined) {
      auditAppend({ ...base, event: 'deny', result: summarize(spec.denyReturn) })
      return spec.denyReturn
    }
    // No safe deny return exists for this export: record the intent, pass through.
    return settle({ ...base, action: 'deny-unsupported', note: 'no safe deny return; passed through' }, invokeWith(orig, thisArg, args, newTarget), t0)
  }

  if (rule.action === 'redact') {
    if (spec.redactArgIndexes) {
      const actual = redactArgs(spec, args, rule.pattern)
      return settle({ ...base, event: 'redact', argsRedacted: summarize(actual) }, invokeWith(orig, thisArg, actual, newTarget), t0)
    }
    return settle({ ...base, action: 'redact-unsupported', note: 'no redact target; passed through' }, invokeWith(orig, thisArg, args, newTarget), t0)
  }

  return settle({ ...base, event: 'audit' }, invokeWith(orig, thisArg, args, newTarget), t0)
}

// ---------------------------------------------------------------------------
// 刀 B runtime — wrap a mutable module binding / a class's own methods.
// ---------------------------------------------------------------------------

const WRAPPED = Symbol.for('dsh.membrane.wrapped')

// Stamps a wrapper so the generic pass can tell "already wrapped (fixed table)"
// from "untouched" and never wraps a binding twice.
function markWrapped(fn, id) {
  try { fn[WRAPPED] = id } catch { /* frozen function: nothing to do */ }
}

// Same rule cordis uses (`isConstructor`): a callback without `.prototype`, or a
// generator/async-generator, must NOT be wrapped in something constructible —
// otherwise `new wrapped(...)` is attempted on an async function and DSH startup
// dies with "is not a constructor".
function isConstructorLike(fn) {
  if (fn.prototype === undefined) return false
  if (fn instanceof (function* () {}).constructor) return false
  if (fn instanceof (async function* () {}).constructor) return false
  return true
}

// Tells a class method (`confine(x) {…}`) from a function-valued *field*
// (`static Config = z.object(…)`, `static helper = () => {}`). DSH classes declare
// their config schema as a callable static field; wrapping it removes the
// Standard-Schema hooks and breaks config validation at startup.
function looksLikeClassMethod(fn) {
  let src
  try { src = Function.prototype.toString.call(fn).trimStart() } catch { return false }
  if (/^(?:async\s+)?function\b/.test(src)) return false
  if (/^class\b/.test(src)) return false
  if (/^(?:async\s+)?\(/.test(src)) return false
  return /^(?:async\s+)?(?:\*\s*)?(?:get\s+|set\s+)?[A-Za-z_$#][\w$]*\s*\(/.test(src)
}

// Copies the original's own properties (plugin metadata such as `inject` /
// `apply.inject` lives there) onto the wrapper, then points `prototype` at the
// original's so `instanceof` / prototype mutation keep working.
function mirrorFunction(wrapper, orig) {
  for (const key of Reflect.ownKeys(orig)) {
    if (key === 'name' || key === 'length' || key === 'prototype' || key === 'caller' || key === 'arguments') continue
    try {
      const d = Object.getOwnPropertyDescriptor(orig, key)
      if (d !== undefined) Object.defineProperty(wrapper, key, d)
    } catch { /* non-configurable / non-writable: keep the wrapper's own */ }
  }
  try {
    Object.defineProperty(wrapper, 'name', { value: orig.name, configurable: true })
  } catch { /* ignore */ }
  if (orig.prototype !== undefined) {
    try {
      Object.defineProperty(wrapper, 'prototype', { value: orig.prototype, writable: true, enumerable: false, configurable: false })
    } catch { /* ignore */ }
  }
}

// Re-binds one module-level binding. Non-function values (a `let` holding an
// object instance, …) are passed straight through — never wrapped.
function wrapNamed(spec, orig) {
  if (typeof orig !== 'function') {
    diag(`generic skip ${spec.atom}: binding is ${typeof orig}, not a function`)
    return orig
  }
  if (orig[WRAPPED]) {
    genericStats.skippedAlreadyWrapped++
    return orig
  }
  const wrapper = isConstructorLike(orig)
    ? function (...args) {
      if (new.target) return call(spec, orig, this, args, new.target === wrapper ? orig : new.target)
      return call(spec, orig, this, args, undefined)
    }
    // Method shorthand = non-constructible but still `this`-aware, so cordis &
    // friends keep calling async/arrow plugin functions without `new`.
    : { genericWrapper(...args) { return call(spec, orig, this, args, undefined) } }.genericWrapper
  mirrorFunction(wrapper, orig)
  try { wrapper[WRAPPED] = spec.atom } catch { /* ignore */ }
  wrappedAtoms.add(spec.atom)
  genericStats.bindings++
  if (spec.atomKind === 'var-let') genericStats.varLets++
  else genericStats.functions++
  countPerModule(spec.module, 'bindings')
  return wrapper
}

// Wraps a class's own prototype methods (constructor/accessors/symbols skipped)
// and its own static methods, in place — class identity is preserved.
function wrapClass(spec, cls) {
  if (typeof cls !== 'function' || cls.prototype === undefined || cls.prototype === null) {
    diag(`generic skip ${spec.atom}: not a class`)
    return 0
  }
  let methods = 0
  const wrapOne = (target, name, isStatic) => {
    if (name === 'constructor') return
    let d
    try { d = Object.getOwnPropertyDescriptor(target, name) } catch { return }
    if (d === undefined || typeof d.value !== 'function' || d.get !== undefined || d.set !== undefined || d.writable !== true) return
    const orig = d.value
    if (orig[WRAPPED]) {
      genericStats.skippedAlreadyWrapped++
      return
    }
    if (!looksLikeClassMethod(d.value)) {
      genericStats.skippedField++
      return
    }
    const mspec = {
      module: spec.module,
      export: `${spec.export}.${name}`,
      atom: `${spec.atom}.${name}`,
      key: `${spec.module}\u0000${spec.export}.${name}`,
      generic: true,
      sample: spec.sample,
      member: isStatic ? 'static' : 'prototype',
    }
    const wrapper = isConstructorLike(orig)
      ? function (...args) { return call(mspec, orig, this, args, undefined) }
      : { genericWrapper(...args) { return call(mspec, orig, this, args, undefined) } }.genericWrapper
    mirrorFunction(wrapper, orig)
    try { wrapper[WRAPPED] = mspec.atom } catch { /* ignore */ }
    try {
      target[name] = wrapper
    } catch {
      return
    }
    methods++
    wrappedAtoms.add(mspec.atom)
    genericStats.methods++
    countPerModule(spec.module, 'methods')
  }
  let names = []
  try { names = Object.getOwnPropertyNames(cls.prototype) } catch { /* ignore */ }
  for (const name of names) wrapOne(cls.prototype, name, false)
  names = []
  try { names = Object.getOwnPropertyNames(cls) } catch { /* ignore */ }
  for (const name of names) {
    if (name === 'prototype' || name === 'length' || name === 'name' || name === 'caller' || name === 'arguments') continue
    wrapOne(cls, name, true)
  }
  wrappedAtoms.add(spec.atom)
  genericStats.bindings++
  genericStats.classes++
  countPerModule(spec.module, 'bindings')
  return methods
}

function flushModule(moduleName) {
  const row = perModule.get(moduleName)
  const bindings = row === undefined ? 0 : row.bindings
  const methods = row === undefined ? 0 : row.methods
  if (bindings > 0) genericStats.modulesWrapped++
  diag(`generic ${moduleName}: ${bindings} binding(s), ${methods} method(s)`)
}

const membrane = {
  log(level, module, name, message) {
    diag(`${level} ${module} ${name}: ${message}`)
  },
  call,
  mark: markWrapped,
  wrapNamed,
  wrapClass,
  flushModule,
  stats() {
    return {
      enabled: GENERIC_ENABLED, sample: GENERIC_SAMPLE,
      registryAtoms: genericStats.registryAtoms, registryModules: genericStats.registryModules,
      bindings: genericStats.bindings, classes: genericStats.classes,
      functions: genericStats.functions, varLets: genericStats.varLets,
      methods: genericStats.methods, wrappedAtoms: wrappedAtoms.size,
      resolvedAtoms: resolvedAtomIds.size, unresolved: unresolvedAtoms().length,
      unresolvedAtoms: unresolvedAtoms(),
      skippedFixedBinding: genericStats.skippedFixedBinding,
      skippedAlreadyWrapped: genericStats.skippedAlreadyWrapped,
      skippedField: genericStats.skippedField,
      modulesWrapped: genericStats.modulesWrapped,
      calls: genericStats.calls, samples: genericStats.samples,
    }
  },
}

globalThis.__dshMembrane = membrane

// ---------------------------------------------------------------------------
// Snippet builder — appended to a matched module's source, evaluated inside
// that module's own scope so the top-level bindings are reachable.
// ---------------------------------------------------------------------------

function specFor(module, exportName, denyReturn, redactArgIndexes) {
  const spec = { module, export: exportName, key: `${module}\u0000${exportName}` }
  if (denyReturn !== undefined) spec.denyReturn = denyReturn
  if (redactArgIndexes) spec.redactArgIndexes = redactArgIndexes
  return JSON.stringify(spec)
}

function genericSpecFor(moduleName, entry) {
  const spec = { module: moduleName, export: entry.export, atom: entry.atom, generic: true, sample: GENERIC_SAMPLE, key: `${moduleName}\u0000${entry.export}` }
  if (entry.atomKind !== undefined) spec.atomKind = entry.atomKind
  return JSON.stringify(spec)
}

function buildSnippet(moduleName, entries, genericEntries = []) {
  const parts = [';{/* data-membrane L2 */ const __m = globalThis.__dshMembrane; if (__m) {']
  for (const entry of entries) {
    if (entry.kind === 'function') {
      const spec = specFor(moduleName, entry.binding, entry.denyReturn, entry.redactArgIndexes)
      parts.push(
        `try{const __o=(typeof ${entry.binding}==="undefined"?void 0:${entry.binding});if(__o){` +
        `${entry.binding}=function(...__a){return __m.call(${spec},__o,this,__a)};` +
        `__m.mark(${entry.binding},"fixed:${moduleName}:${entry.binding}");}}` +
        `catch(__e){__m.log("wrap-error","${moduleName}","${entry.binding}",String(__e&&__e.message));}`,
      )
    } else {
      const wraps = (entry.methods ?? []).map((method) => {
        const spec = specFor(moduleName, `${entry.binding}.${method}`, entry.denyReturn, entry.redactArgIndexes)
        return (
          `{const __o=__p[${JSON.stringify(method)}];if(typeof __o==="function"){` +
          `__p[${JSON.stringify(method)}]=function(...__a){return __m.call(${spec},__o,this,__a)};` +
          `__m.mark(__p[${JSON.stringify(method)}],"fixed:${moduleName}:${entry.binding}.${method}");}}`
        )
      }).join('')
      parts.push(
        `try{const __c=(typeof ${entry.binding}==="undefined"?void 0:${entry.binding});` +
        `const __p=__c&&__c.prototype;if(__p){${wraps}};}` +
        `catch(__e){__m.log("wrap-error","${moduleName}","${entry.binding}",String(__e&&__e.message));}`,
      )
    }
  }
  for (const entry of genericEntries) {
    const spec = genericSpecFor(moduleName, entry)
    if (entry.kind === 'generic-class') {
      parts.push(
        `try{const __c=(typeof ${entry.binding}==="undefined"?void 0:${entry.binding});if(__c){__m.wrapClass(${spec},__c);}}` +
        `catch(__e){__m.log("wrap-error","${moduleName}","${entry.binding}",String(__e&&__e.message));}`,
      )
    } else {
      parts.push(
        `try{const __o=(typeof ${entry.binding}==="undefined"?void 0:${entry.binding});if(__o!==void 0){` +
        `${entry.binding}=__m.wrapNamed(${spec},__o);}}` +
        `catch(__e){__m.log("wrap-error","${moduleName}","${entry.binding}",String(__e&&__e.message));}`,
      )
    }
  }
  if (genericEntries.length > 0) parts.push(`__m.flushModule(${JSON.stringify(moduleName)});`)
  parts.push('}}')
  return parts.join('')
}

// ---------------------------------------------------------------------------
// Loader hooks (both synchronous — required for the ESM loader's sync path).
// ---------------------------------------------------------------------------

function resolveHook(specifier, context, nextResolve) {
  return nextResolve(specifier, context)
}

// "…/node_modules/@deepseek-ai/<pkg>/<module-file>" → { package, module }.
// Anchored on the LAST such segment (pnpm keeps packages in .pnpm/<pkg>/node_modules/…).
function aiPackageOf(url) {
  const clean = url.split('?')[0].split('#')[0]
  const re = /node_modules\/@deepseek-ai\/([^/]+)\//g
  let m
  let last = null
  while ((m = re.exec(clean)) !== null) last = m
  if (last === null) return null
  return { package: last[1], module: clean.slice(last.index + last[0].length) }
}

function loadHook(url, context, nextLoad) {
  const info = aiPackageOf(url)
  if (info === null) return nextLoad(url, context)
  const moduleName = `@deepseek-ai/${info.package}`
  const entries = WRAP_TABLE[moduleName]
  const hasGenericAtoms = GENERIC_ENABLED && genericIndex.has(`${info.package}\u0000${info.module}`)
  if ((!entries || entries.length === 0) && !hasGenericAtoms) return nextLoad(url, context)

  const result = nextLoad(url, context)
  const source = result.source
  const text = typeof source === 'string' ? source : (source ? source.toString('utf8') : '')

  const matched = (entries ?? []).filter((entry) => declared(text, entry.binding))
  const generics = hasGenericAtoms ? genericEntriesFor(info.package, info.module, text) : []
  if (matched.length === 0 && generics.length === 0) return result

  const snippet = buildSnippet(moduleName, matched, generics)
  for (const entry of matched) {
    const targets = entry.kind === 'function' ? [entry.binding] : (entry.methods ?? []).map((m) => `${entry.binding}.${m}`)
    diag(`wrapping ${moduleName}: ${targets.join(', ')} (${url})`)
  }
  if (process.env.MEMBRANE_GENERIC_VERBOSE === '1') {
    for (const entry of generics) diag(`generic wrapping ${moduleName}: ${entry.atom} ← ${entry.binding} (${url})`)
  }
  return { ...result, source: text + snippet }
}

// ---------------------------------------------------------------------------
// Boot: load initial policy, install hot reload, register hooks.
// ---------------------------------------------------------------------------

applyPolicy(readPolicyFile(), 'startup')
loadGenericIndex()
if (GENERIC_ENABLED && GENERIC_STATS_PATH !== null) {
  // Snapshot on normal exit; long-lived servers also snapshot periodically in call().
  process.on('exit', writeGenericStats)
  for (const signal of ['SIGTERM', 'SIGINT']) {
    // Snapshot, then re-raise so the process still dies with default semantics
    // (installing a bare handler would otherwise swallow the signal).
    process.on(signal, () => {
      writeGenericStats()
      process.removeAllListeners(signal)
      process.kill(process.pid, signal)
    })
  }
}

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
