// control/hook.mjs
//
// L2 data membrane (数据膜) — field-level control over DSH internals with
// ZERO bytes changed in vendor/ or app/.
//
// Load with:
//   NODE_OPTIONS="--import /path/to/control/hook.mjs" node .../dsh/lib/bin.js web ...
//
// Four-file surface (everything else is this file's internals):
//   control/hook.mjs            the only code (L2 module hook)
//   control/policy.json         the only config (profiles → rules: module + export + action + pattern)
//   control/profile.json        the process-wide active tier (written by server/start.js `/__dshago/mode`)
//   control/session-tiers.json  optional per-session tier table (hot-reloaded; see below)
//   control/audit.jsonl         auto-produced append-only audit trail
//
// 档位（profile）选择规则集，优先级从高到低：
//   1. MEMBRANE_PROFILE 环境变量（server/start.js 按 tier 注入，最高优先级）
//   2. <hook dir>/profile.json 的 `tier`（App「推理模型」选择器落盘的那份）
//   3. policy.json 的 `defaultProfile`
//   4. policy.json 顶层 `rules`（旧格式 / 未知档位兜底；仍是原来的 kill-switch 语义）
// 档位缺失或未知时退回 defaultProfile，再不行退回顶层 rules，绝不放行到「无规则」——
// 唯一的 all-allow 出口仍然是「policy.json 整个文件不存在」。
// 通用包装（刀 B，MEMBRANE_GENERIC=1）由 server/start.js 按档位决定：instant 不开，
// thinking/pro/deep-research 打开，采样密度由 MEMBRANE_SAMPLE 控制。
//
// per-session 档位（可选，control/session-tiers.json，或 MEMBRANE_SESSION_TIERS 指定路径）：
//   { "schema": 1, "sessions": { "<sessionId>": "instant|thinking|pro|deep-research" }, "default": "<tier>|null" }
//   优先级：会话显式档位 > session-tiers.json 的 default > 上面 1/2/3 的全局档位链。
//   default 为 null/缺省 = 未列出的会话回退全局档位（不改变既有行为）；
//   文件缺失或 sessions 为空且 default 为 null = 特性关闭（热路径零额外开销）。
//   sessionId 来源（resolveSessionId，全部防御式读取，取不到就返回 null）：
//     · Session.append                → this.id（Session 实例的 header.id getter）
//     · SessionStore.prepare          → data.header.id（data 参数）
//     · SessionStore.get              → id 实参（字符串）
//     · SessionStore.flush            → session.id（第一个实参）
//     · executeToolBatch/<ToolsService>.execute → input.agent.session.id（ReactLoopAgent.session）
//     · ReactLoopAgent.*              → this.session.id
//     · 其它 export                    → this.session.id / this.id / args[0].agent.session.id 兜底
//   取不到 sessionId ⇒ 回退全局档位，绝不猜成某个会话。
//   审计行（rule 命中/deny/redact/generic 采样）都带 sessionId + tier + tierSource。
//   fs.watch 热更新：改 session-tiers.json 后 ~60ms 内生效，无需重启进程。
//   边界：per-session 只覆盖**策略层**（audit/deny/redact 规则集）。进程级收紧
//   （PM allowlist / cgroup / rlimit / seccomp / LD_PRELOAD / MEMBRANE_GENERIC 采样开关）
//   在 dsh 子进程 spawn 时由 server/start.js 按进程档位一次性决定，仍是**全局**的，
//   无法按会话切换——同一进程里所有会话共享同一份进程级收紧。
//
// per-session 沙箱执行器（task-34，弥补上一段的边界）：
//   executeToolBatch 包装在**真正调用原函数前**，对 tier=deep-research/pro 的会话把
//   `calls[*].arguments.command`（bash/shell/terminal 工具）改写为
//     exec <sh> <hook dir>/sandbox-exec.sh --tier <tier> --session <sid> \
//          --fallback-raw '<原命令>' <base64(原命令)>
//   → 命令在独立子进程里先设 rlimit（nofile 8192 / nproc 4096），deep/pro 再用
//   su -c 建 cgroup（dsh-<session>：pids 512 / mem 1G / cpu 50%）并放进命令进程树。
//   instant/thinking 不改；改写只影响交给 executeToolBatch 的那份 input（原 tool/call
//   事件里的 arguments 不变），任何异常都回退原命令。关掉：MEMBRANE_SANDBOX=0；
//   覆盖脚本路径：MEMBRANE_SANDBOX_EXEC=<path>；执行 shell：MEMBRANE_SANDBOX_SH=<path>。
//   审计：本文件写 event:"sandbox" 行；脚本自己写 session-sandbox-audit.jsonl
//   （默认 runtime 根 .dsh/，不可写回退 $HOME/.dsh、/tmp；DSHAGO_SANDBOX_AUDIT 可覆盖）。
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
//   MEMBRANE_SAMPLE=N         audit 1 call in N per atom (default 200)
//   MEMBRANE_ATOMS=<path>     override the atom registry (default control/atoms.json)
//   MEMBRANE_GENERIC_STATS=<path>  write a JSON snapshot of what got wrapped
//   MEMBRANE_PROFILE=<name>   pick a policy.json profile (instant/thinking/pro/deep-research);
//                             overrides control/profile.json (server/start.js 按 tier 注入)
//   MEMBRANE_SAMPLE=N         generic sampling density (产品默认 1/200，三档通用档一致；
//                             50 = ~+9.5s 启动、25/10 实测 >110s 起不来，只用于短时取证)
//   Only registry rows with status === "wrappable" and kind function/class/var-let
//   are wrapped. `const` / `const-object` / `forwarded` / needs-source-rewrite rows
//   are skipped. Bindings already wrapped by WRAP_TABLE are never wrapped twice.
//   Atom IDs follow the registry: d0.export.<pkg>.<export>[.<method>].
//   With MEMBRANE_GENERIC unset nothing in this section runs (zero overhead).

import { registerHooks } from 'node:module'
import { appendFileSync, readFileSync, existsSync, watch, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// ---------------------------------------------------------------------------
// Paths — resolved against this file's directory so cwd never matters.
// ---------------------------------------------------------------------------

const HOOK_DIR = dirname(fileURLToPath(import.meta.url))
const POLICY_PATH = join(HOOK_DIR, 'policy.json')
const PROFILE_PATH = join(HOOK_DIR, 'profile.json')
// per-session 档位表：默认 <hook dir>/session-tiers.json；测试/多实例可用 env 覆盖。
const SESSION_TIERS_PATH = process.env.MEMBRANE_SESSION_TIERS
  ? resolve(process.env.MEMBRANE_SESSION_TIERS)
  : join(HOOK_DIR, 'session-tiers.json')
const DEFAULT_AUDIT_PATH = process.env.MEMBRANE_LOG ?? join(HOOK_DIR, 'audit.jsonl')
const MAX_SUMMARY = Number(process.env.MEMBRANE_SUMMARY_MAX ?? 500) || 500

// 档位显式覆盖（server/start.js 按 tier 注入 MEMBRANE_PROFILE=instant|thinking|pro|deep-research）。
const PROFILE_OVERRIDE = (() => {
  const raw = process.env.MEMBRANE_PROFILE
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null
})()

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
  const n = Number(process.env.MEMBRANE_SAMPLE ?? 200)
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 200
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
// 当前生效的档位名（null = 顶层 rules；profile.json 变更会在热重载时重新解析）。
let activeProfile = null
// Fast index: "module\0export" → matching rules. Empty ⇒ zero overhead pass-through.
let ruleIndex = new Map()
// 每个 profile 一份索引（per-session 档位按会话切规则集时用）：profileName → Map。
// 未配置 session-tiers.json 时这份表只用于查询，不参与热路径。
let profileIndexes = new Map()
// 出现在任意一份 profile 规则集里的 "module\0export" 集合。per-session 只在命中这些
// 边界时才需要在热路径解析 sessionId（换档位对没规则的 export 不可能有差异）。
let profiledKeys = new Set()
// per-session 档位表状态：
//   active=false                      → 特性关闭，热路径完全不解析 sessionId（零开销）
//   sessions: Map<sessionId, tier>    → 显式会话档位
//   defaultTier: string|null          → 未列出会话的档位；null = 回退全局档位
let sessionTiers = {
  active: false,
  file: SESSION_TIERS_PATH,
  sessions: new Map(),
  defaultTier: null,
  loadedAt: null,
  error: null,
}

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
    let flags = null
    if (r.pattern !== undefined && r.pattern !== null) {
      try {
        flags = typeof r.flags === 'string' ? [...r.flags].filter((f) => RULE_FLAGS.has(f)).join('') : null
        new RegExp(r.pattern, flags ?? '')
        pattern = String(r.pattern)
        if (flags === '') flags = null
      } catch {
        diag(`policy rule ${r.module}/${r.export} has invalid pattern; skipped`)
        continue
      }
    }
    out.push({ module: r.module, export: r.export, action: r.action, pattern, flags })
  }
  return out
}

/** rules 数组 → "module\0export" → rules[] 的索引。 */
function indexFromRules(rules) {
  const map = new Map()
  for (const r of rules) {
    const key = `${r.module}\u0000${r.export}`
    const list = map.get(key)
    if (list) list.push(r)
    else map.set(key, [r])
  }
  return map
}

function rebuildIndex() {
  ruleIndex = indexFromRules(policyRules)
}

// ---------------------------------------------------------------------------
// 档位选择 —— MEMBRANE_PROFILE > control/profile.json:tier > defaultProfile > rules
// ---------------------------------------------------------------------------

// 读 <hook dir>/profile.json 的 tier；缺文件/坏 JSON/字段非法都返回 null（继续往后退）。
function profileNameFromFile() {
  try {
    const doc = JSON.parse(readFileSync(PROFILE_PATH, 'utf8'))
    if (doc && typeof doc.tier === 'string' && doc.tier.trim() !== '') return doc.tier.trim()
  } catch { /* 缺文件 / 坏 JSON：由下层兜底 */ }
  return null
}

/**
 * 选出该用哪份规则集。
 * 返回 { profile, rules, fallback? }：profile 是最终生效的档位名（可能是 null = 顶层 rules）。
 */
function selectProfile(parsed) {
  const requested = PROFILE_OVERRIDE ?? profileNameFromFile()
    ?? (typeof parsed.defaultProfile === 'string' && parsed.defaultProfile ? parsed.defaultProfile : null)
  const profiles = parsed.profiles && typeof parsed.profiles === 'object' ? parsed.profiles : null
  if (profiles === null) return { profile: null, rules: parsed.rules } // 旧格式 policy.json
  if (requested !== null && Object.prototype.hasOwnProperty.call(profiles, requested)) {
    const entry = profiles[requested]
    const rules = entry && Array.isArray(entry.rules) ? entry.rules : []
    if (!entry || !Array.isArray(entry.rules)) diag(`profile "${requested}" 无 rules 数组；按空规则集处理`)
    return { profile: requested, rules }
  }
  // 未知名：退回 defaultProfile，再退回顶层 rules（保持旧语义，绝不放行）。
  const fallback = typeof parsed.defaultProfile === 'string' && parsed.defaultProfile
    && Object.prototype.hasOwnProperty.call(profiles, parsed.defaultProfile)
    ? parsed.defaultProfile
    : null
  if (fallback !== null) {
    diag(`unknown profile "${requested}"; fallback to "${fallback}"`)
    const entry = profiles[fallback]
    return { profile: fallback, requested, rules: entry && Array.isArray(entry.rules) ? entry.rules : [] }
  }
  diag(`unknown profile "${requested}"; fallback to top-level rules`)
  return { profile: null, requested, rules: parsed.rules }
}

// Returns { status: 'ok'|'missing'|'invalid', logPath?, rules?, profile?, error? }.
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
    const selected = selectProfile(parsed)
    // 全量 profile 索引：per-session 档位要能按会话切到「非当前进程档位」的规则集。
    const profileIndexes = new Map()
    const profiledKeys = new Set()
    const profiles = parsed.profiles && typeof parsed.profiles === 'object' ? parsed.profiles : null
    if (profiles !== null) {
      for (const [name, entry] of Object.entries(profiles)) {
        const rules = entry && Array.isArray(entry.rules) ? entry.rules : []
        const index = indexFromRules(normalizeRules(rules))
        profileIndexes.set(name, index)
        for (const key of index.keys()) profiledKeys.add(key)
      }
    }
    return { status: 'ok', logPath, rules: normalizeRules(selected.rules), profile: selected.profile,
      requestedProfile: selected.requested ?? null, profileIndexes, profiledKeys, profilesKnown: profiles !== null }
  } catch (error) {
    return { status: 'invalid', error: String(error && error.message) }
  }
}

function applyPolicy(loaded, reason) {
  if (loaded.status === 'missing') {
    // Kill switch: file gone ⇒ all-allow.
    policyRules = []
    profileIndexes = new Map()
    profiledKeys = new Set()
    activeProfile = null
    rebuildIndex()
    auditAppend({ ts: Date.now(), event: 'policy-reload', reason: 'missing', rules: 0, note: 'kill-switch: policy.json absent, all allow' })
    diag(`policy-reload (missing): all allow`)
  } else if (loaded.status === 'ok') {
    policyRules = loaded.rules
    profileIndexes = loaded.profileIndexes
    profiledKeys = loaded.profiledKeys
    auditPath = loaded.logPath
    activeProfile = loaded.profile
    rebuildIndex()
    auditAppend({ ts: Date.now(), event: 'policy-reload', reason: reason ?? 'startup', profile: activeProfile,
      requestedProfile: loaded.requestedProfile ?? activeProfile, source: PROFILE_OVERRIDE !== null ? 'env' : 'file/default',
      generic: GENERIC_ENABLED, rules: policyRules.length, logPath: auditPath,
      sessionTiers: { active: sessionTiers.active, sessions: sessionTiers.sessions.size, default: sessionTiers.defaultTier } })
    diag(`policy loaded: profile=${activeProfile ?? '(top-level rules)'} rules=${policyRules.length} generic=${GENERIC_ENABLED} audit=${auditPath}`)
  } else {
    // Invalid JSON keeps the previous rules (never silently open the gate).
    auditAppend({ ts: Date.now(), event: 'policy-reload', reason: 'invalid', error: loaded.error, rules: policyRules.length, note: 'kept previous rules' })
    diag(`policy-reload (invalid JSON): kept previous rules — ${loaded.error}`)
  }
}

// ---------------------------------------------------------------------------
// per-session 档位 —— control/session-tiers.json（fs.watch 热更新）
//
// 只切**策略层**（audit/deny/redact 规则集）：同一进程里的两个会话可以有不同档位，
// 因此「同一个工具调用」在两个会话里可以一个只审计、另一个被拦。
// 进程级收紧（PM/cgroup/rlimit/seccomp/LD_PRELOAD/MEMBRANE_GENERIC）在 spawn 时
// 按进程档位决定，仍是全局的——per-session 无法改变它（边界，见报告）。
// ---------------------------------------------------------------------------

// 读档位表。缺文件/坏 JSON/坏字段都不抛：无效项逐条忽略并 diag。
function readSessionTiersFile() {
  if (!existsSync(SESSION_TIERS_PATH)) return { status: 'missing' }
  let raw
  try {
    raw = readFileSync(SESSION_TIERS_PATH, 'utf8')
  } catch (error) {
    return { status: 'invalid', error: String(error && error.message) }
  }
  let doc
  try {
    doc = JSON.parse(raw)
  } catch (error) {
    return { status: 'invalid', error: String(error && error.message) }
  }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
    return { status: 'invalid', error: 'root is not an object' }
  }
  const sessions = new Map()
  if (doc.sessions !== undefined && doc.sessions !== null) {
    if (typeof doc.sessions !== 'object' || Array.isArray(doc.sessions)) {
      return { status: 'invalid', error: '"sessions" is not an object' }
    }
    for (const [sessionId, tier] of Object.entries(doc.sessions)) {
      if (typeof sessionId !== 'string' || sessionId === '') continue
      if (typeof tier !== 'string' || tier.trim() === '') {
        diag(`session-tiers: session "${sessionId}" 的档位非法；忽略`)
        continue
      }
      sessions.set(sessionId, tier.trim())
    }
  }
  let defaultTier = null
  if (doc.default !== undefined && doc.default !== null) {
    if (typeof doc.default !== 'string' || doc.default.trim() === '') {
      diag('session-tiers: "default" 必须是档位字符串或 null；忽略')
    } else {
      defaultTier = doc.default.trim()
    }
  }
  return { status: 'ok', sessions, defaultTier }
}

function applySessionTiers(loaded, reason) {
  if (loaded.status === 'ok') {
    const active = loaded.sessions.size > 0 || loaded.defaultTier !== null
    sessionTiers = {
      active,
      file: SESSION_TIERS_PATH,
      sessions: loaded.sessions,
      defaultTier: loaded.defaultTier,
      loadedAt: Date.now(),
      error: null,
    }
    if (active) {
      auditAppend({ ts: Date.now(), event: 'session-tiers', reason: reason ?? 'startup', file: SESSION_TIERS_PATH,
        default: sessionTiers.defaultTier,
        sessions: Object.fromEntries([...sessionTiers.sessions.entries()].sort()) })
      diag(`session tiers: ${sessionTiers.sessions.size} session(s), default=${sessionTiers.defaultTier ?? '(global)'} file=${SESSION_TIERS_PATH}`)
    } else if (reason !== 'startup') {
      diag(`session tiers: 空表，per-session 特性关闭（${SESSION_TIERS_PATH}）`)
    }
  } else if (loaded.status === 'missing') {
    const was = sessionTiers.active
    sessionTiers = { active: false, file: SESSION_TIERS_PATH, sessions: new Map(), defaultTier: null, loadedAt: Date.now(), error: null }
    if (was) {
      auditAppend({ ts: Date.now(), event: 'session-tiers', reason: 'missing', file: SESSION_TIERS_PATH,
        note: 'session-tiers.json absent; per-session tiers off' })
      diag('session tiers: 文件缺失，回退全局档位')
    }
  } else {
    // 坏 JSON 保留上一份（绝不悄悄放大权限，与 policy.json 同语义）。
    sessionTiers.error = loaded.error ?? 'invalid'
    auditAppend({ ts: Date.now(), event: 'session-tiers', reason: 'invalid', error: sessionTiers.error, note: 'kept previous session tiers' })
    diag(`session tiers invalid: ${sessionTiers.error}; 保留上一份`)
  }
}

// --- sessionId 提取：全部防御式读取，取不到一律返回 null（绝不猜） ---

function idProp(value) {
  if (value === null || typeof value !== 'object') return null
  try {
    const id = value.id
    return typeof id === 'string' && id !== '' ? id : null
  } catch { return null }
}

// `.session.id` 优先，再退回 `.id`：ReactLoopAgent 的 `.id` 是 agent id，必须用 .session.id。
function sessionOf(value) {
  if (value === null || typeof value !== 'object') return null
  let session
  try { session = value.session } catch { session = undefined }
  const fromSession = idProp(session)
  if (fromSession !== null) return fromSession
  return idProp(value)
}

function headerId(value) {
  if (value === null || typeof value !== 'object') return null
  let header
  try { header = value.header } catch { return null }
  return idProp(header)
}

// 工具/agent 调用的 input 对象：input.agent.session.id > input.session.id > input.header.id。
// 刻意**不**读 input.id：工具调用块的 id（callId）不是 sessionId，误读会把审计栽给别的会话。
function inputSessionId(arg) {
  if (arg === null || typeof arg !== 'object') return null
  let agent
  try { agent = arg.agent } catch { agent = undefined }
  const fromAgent = sessionOf(agent)
  if (fromAgent !== null) return fromAgent
  let session
  try { session = arg.session } catch { session = undefined }
  const fromSession = idProp(session)
  if (fromSession !== null) return fromSession
  return headerId(arg)
}

/**
 * 从包装调用现场取 sessionId。
 * 每个 export 的签名不同，所以按 export 显式取；未知 export 走通用兜底。
 * @returns {string|null} 命中的 sessionId；取不到返回 null（调用方回退全局档位）。
 */
function resolveSessionId(spec, thisArg, args) {
  const arg0 = args.length > 0 ? args[0] : undefined
  switch (spec.export) {
    case 'Session.append':
      // Session 实例方法：this.id 是 header.id getter。
      return idProp(thisArg) ?? sessionOf(arg0)
    case 'SessionStore.prepare':
      return headerId(arg0) ?? inputSessionId(arg0)
    case 'SessionStore.get':
      if (typeof arg0 === 'string' && arg0 !== '') return arg0
      return sessionOf(arg0)
    case 'SessionStore.flush':
      return sessionOf(arg0) ?? idProp(arg0)
    case 'executeToolBatch':
    case 'ToolsService.execute':
      return inputSessionId(arg0) ?? sessionOf(thisArg)
    default:
      break
  }
  const fromSelf = sessionOf(thisArg)
  if (fromSelf !== null) return fromSelf
  return inputSessionId(arg0)
}

// 档位名 → 规则索引。null = 顶层 rules（旧格式）；未知档位返回 null（由调用方回退）。
function tierIndex(tier) {
  if (tier === null) return ruleIndex
  const found = profileIndexes.get(tier)
  if (found !== undefined) return found
  if (activeProfile === tier) return ruleIndex
  return null
}

/**
 * 选出一次调用该用的规则集。
 * 优先级：会话显式档位 > session-tiers.default > 全局档位（activeProfile → ruleIndex）。
 * @returns {{tier: string|null, index: Map, source: string, requested?: string}}
 */
function tierPlan(sessionId) {
  let tier = activeProfile
  let source = 'global'
  if (sessionTiers.active) {
    if (sessionId !== null && sessionTiers.sessions.has(sessionId)) {
      tier = sessionTiers.sessions.get(sessionId)
      source = 'session'
    } else if (sessionTiers.defaultTier !== null) {
      tier = sessionTiers.defaultTier
      source = 'session-default'
    }
  }
  if (tier === activeProfile) return { tier: activeProfile, index: ruleIndex, source }
  const index = tierIndex(tier)
  if (index !== null) return { tier, index, source }
  diag(`session tier "${tier}" 不在 policy.json profiles 里；回退全局档位 "${activeProfile ?? '(top-level rules)'}"`)
  return { tier: activeProfile, index: ruleIndex, source: 'fallback-unknown', requested: tier }
}

// 审计行上的 sessionId/tier 标注。plan 为 null（热路径未启用 per-session）时惰性取 sessionId。
function auditStamp(spec, thisArg, args, sessionId, plan) {
  if (plan !== null) {
    const stamp = { sessionId, tier: plan.tier ?? null, tierSource: plan.source }
    if (plan.requested !== undefined) stamp.tierRequested = plan.requested
    return stamp
  }
  return { sessionId: resolveSessionId(spec, thisArg, args), tier: activeProfile ?? null, tierSource: 'global' }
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

// 规则可带 flag 子集（i / m / s / u）；'g' 恒开（redact 要 replaceAll）。
const RULE_FLAGS = new Set(['i', 'm', 's', 'u'])

function compilePattern(pattern, flags) {
  const extra = typeof flags === 'string' ? [...flags].filter((f) => RULE_FLAGS.has(f)) : []
  try {
    return new RegExp(pattern, ['g', ...new Set(extra)].join(''))
  } catch {
    return null
  }
}

function redact(value, pattern, flags) {
  const re = compilePattern(pattern, flags)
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

function redactArgs(spec, args, pattern, flags) {
  const idxs = spec.redactArgIndexes
  if (!idxs) return args
  const out = args.slice()
  for (const i of idxs) {
    if (i >= 0 && i < out.length) out[i] = redact(out[i], pattern, flags)
  }
  return out
}

// ---------------------------------------------------------------------------
// The membrane runtime exposed to wrapped modules via globalThis.
// ---------------------------------------------------------------------------

function settle(base, result, t0) {
  if (result && typeof result.then === 'function') {
    // 观测式结算：只挂观察者，**原样返回** result，绝不换成 Promise.resolve(result)。
    // 原因（实测 2026-12-10，3084 实例）：cordis 的 effect 协议认「thenable + 额外属性」——
    // dsh-session-projection 会 `Object.assign(dispose, { then, catch, finally,
    // [Symbol.toStringTag]: 'Promise' })` 造一个自定义 thenable 当 effect 用。换成真 Promise
    // 之后：① 自定义 then 的身份/语义变了，cordis safeCollect 抛 `Invalid effect`；
    // ② 后续再往真 Promise 上写只读 `Symbol.toStringTag` 抛 TypeError。
    // 两者都会让 required 插件（agent-loop）激活失败 → 启动 fatal。观察者不改返回值即可避免。
    const onValue = (value) => {
      try { auditAppend({ ...base, ok: true, result: summarize(value), durationMs: Date.now() - t0 }) } catch { /* 审计失败不影响调用 */ }
    }
    const onError = (error) => {
      try { auditAppend({ ...base, ok: false, error: String(error && error.message), durationMs: Date.now() - t0 }) } catch { /* 同上 */ }
    }
    try { result.then(onValue, onError) } catch { /* 恶意/一次性 thenable：放行，不拦业务 */ }
    return result
  }
  auditAppend({ ...base, ok: true, result: summarize(result), durationMs: Date.now() - t0 })
  return result
}

function invokeWith(orig, thisArg, args, newTarget) {
  return newTarget ? Reflect.construct(orig, args, newTarget) : Reflect.apply(orig, thisArg, args)
}

// ---------------------------------------------------------------------------
// per-session 沙箱执行器（task-34）
//
// deep-research / pro 档位的会话里，bash/shell/terminal 工具命令在真正交给原
// executeToolBatch 之前被改写成「先过 control/sandbox-exec.sh」：
//   原 command  →  exec <sh> <script> --tier <tier> --session <sid> \
//                        --fallback-raw '<原命令>' <base64(原命令)>
// 只改这份 input 里的 call 副本；原始 tool/call 事件与模型可见的 arguments 不变。
// instant/thinking 不改；脚本缺失/MEMBRANE_SANDBOX=0/解析失败都回退原命令。
// ---------------------------------------------------------------------------

const SANDBOX_ENABLED = (() => {
  const raw = process.env.MEMBRANE_SANDBOX
  return !(typeof raw === 'string' && raw.trim() === '0')
})()
const SANDBOX_EXEC_PATH = (() => {
  const override = process.env.MEMBRANE_SANDBOX_EXEC
  if (typeof override === 'string' && override.trim() !== '') return override.trim()
  return join(HOOK_DIR, 'sandbox-exec.sh')
})()
// 真机（bionic node，process.platform === 'android'）用 /system/bin/sh；
// 容器/Linux（glibc node）用 /bin/sh。显式解释器避免依赖脚本 shebang 的可执行性。
const SANDBOX_SH = (() => {
  const override = process.env.MEMBRANE_SANDBOX_SH
  if (typeof override === 'string' && override.trim() !== '') return override.trim()
  return process.platform === 'android' ? '/system/bin/sh' : '/bin/sh'
})()
const SANDBOX_TIERS = new Set(['deep-research', 'pro'])
const SANDBOX_TOOL_NAMES = new Set(['bash', 'shell', 'terminal', 'exec', 'terminal_send'])
const SANDBOX_MARK = 'sandbox-exec.sh'

// POSIX 单引号转义：x' → x'\''（命令里带引号也安全）。
function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

function sandboxScriptPath() {
  if (!SANDBOX_ENABLED) return null
  try {
    return existsSync(SANDBOX_EXEC_PATH) ? SANDBOX_EXEC_PATH : null
  } catch {
    return null
  }
}

function alreadySandboxed(command) {
  return command.startsWith('exec ') && command.includes(SANDBOX_MARK)
}

/**
 * 把 input.calls 里 bash/shell/terminal 工具的 command 改写成沙箱执行器调用。
 * 不原地改 call 对象（原 tool/call 事件保持不变），只替换 input.calls 数组元素。
 * @returns {number} 改写的 call 数（0 = 未改）
 */
function rewriteCallsForSandbox(input, tier, sessionId) {
  let calls
  try { calls = input.calls } catch { return 0 }
  if (!Array.isArray(calls) || calls.length === 0) return 0
  const script = sandboxScriptPath()
  if (script === null) return 0
  const sid = typeof sessionId === 'string' && sessionId !== '' ? sessionId : 'unknown'
  const next = []
  let changed = 0
  for (const block of calls) {
    if (block === null || typeof block !== 'object') { next.push(block); continue }
    let name
    let raw
    try { name = block.name; raw = block.arguments } catch { next.push(block); continue }
    if (typeof name !== 'string' || !SANDBOX_TOOL_NAMES.has(name) || typeof raw !== 'string') {
      next.push(block)
      continue
    }
    let parsed
    try { parsed = JSON.parse(raw) } catch { next.push(block); continue }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) { next.push(block); continue }
    const command = sandboxCommandFor(name, parsed)
    if (command === null || command.trim() === '' || alreadySandboxed(command)) { next.push(block); continue }
    const encoded = Buffer.from(command, 'utf8').toString('base64')
    const prefix = sandboxNoExec(name)
      ? `${shellQuote(SANDBOX_SH)} ${shellQuote(script)}`
      : `exec ${shellQuote(SANDBOX_SH)} ${shellQuote(script)}`
    const rewritten = `${prefix} --tier ${shellQuote(tier)} --session ${shellQuote(sid)}`
      + ` --fallback-raw ${shellQuote(command)} ${encoded}`
    const argKey = sandboxArgKeyFor(name)
    next.push({ ...block, arguments: JSON.stringify({ ...parsed, [argKey]: rewritten }) })
    changed++
  }
  if (changed === 0) return 0
  try {
    input.calls = next
  } catch {
    return 0
  }
  return changed
}

/**
 * 当前调用的沙箱上下文：只有 executeToolBatch + deep-research/pro 才返回。
 * plan 为 null（per-session 未启用）时用进程级 activeProfile。
 */
function sandboxContext(spec, thisArg, args, sessionId, plan) {
  if (!SANDBOX_ENABLED || spec.export !== 'executeToolBatch') return null
  const tier = plan !== null ? plan.tier : activeProfile
  if (typeof tier !== 'string' || !SANDBOX_TIERS.has(tier)) return null
  let sid = sessionId
  if (sid === null) sid = resolveSessionId(spec, thisArg, args)
  return {
    tier,
    sessionId: typeof sid === 'string' && sid !== '' ? sid : null,
    tierSource: plan !== null ? plan.source : 'global',
  }
}

function applySandboxRewrite(spec, thisArg, args, sessionId, plan) {
  const ctx = sandboxContext(spec, thisArg, args, sessionId, plan)
  if (ctx === null) return
  const arg0 = args.length > 0 ? args[0] : undefined
  if (arg0 === null || typeof arg0 !== 'object') return
  const changed = rewriteCallsForSandbox(arg0, ctx.tier, ctx.sessionId)
  if (changed === 0) return
  try {
    auditAppend({
      ts: Date.now(), event: 'sandbox', action: 'rewrite',
      sessionId: ctx.sessionId, tier: ctx.tier, tierSource: ctx.tierSource,
      tools: changed, script: SANDBOX_EXEC_PATH,
    })
  } catch { /* 审计失败不影响改写 */ }
}

// ---------------------------------------------------------------------------
// 刀 C — D0 arg-policy（coverage matrix：file/net/subagent 细策略 + 执行沙箱扩展）
//
// 由 control/policy-matrix.json + control/file-policy.json + control/net-policy.json 驱动，
// 在 executeToolBatch 包装内做「参数级」策略（比 policy.json 的整批 summarize 匹配更细）。
// 宽松默认（2026-12-10 lead 收口）：
//   · 读：默认全放行（readDenyPrefixes 为空），不因路径拒绝读；
//   · 写：默认放行，仅拒极危险目标 /system /vendor /product /apex /data/data /data/system；
//   · 网络：默认放行所有 host（audit 记录），仅显式黑名单（云元数据端点）拒绝；
//   · 子智能体：默认不裁剪工具（只审计；subagentTools 配 deny 才开启裁剪）。
//   · 危险命令仍拦：mkfs/insmod/reboot/shutdown/dd if=/rm -rf /。
// deny 命中 = 该 call 从 input.calls 移除，执行后在其原位合成工具错误结果 + 审计；
// redact 命中 = 重写该 call 的 arguments（key 值替换 [REDACTED]）+ 审计。
// instant/thinking 不沙箱（沿用 sandbox 层），但 arg-policy 的策略层对四档都生效。
// ---------------------------------------------------------------------------

const POLICY_MATRIX_PATH = join(HOOK_DIR, 'policy-matrix.json')
const FILE_POLICY_PATH = join(HOOK_DIR, 'file-policy.json')
const NET_POLICY_PATH = join(HOOK_DIR, 'net-policy.json')

let argPolicy = {
  active: false,
  matrix: null,
  file: null,
  net: null,
  loadedAt: null,
  error: null,
}

function readJsonOpt(path) {
  try {
    if (!existsSync(path)) return null
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    diag(`arg-policy: ${basename(path)} unreadable (${error && error.message})`)
    return null
  }
}

function loadArgPolicy() {
  const matrix = readJsonOpt(POLICY_MATRIX_PATH)
  const file = readJsonOpt(FILE_POLICY_PATH)
  const net = readJsonOpt(NET_POLICY_PATH)
  const active = !!(matrix || file || net)
  argPolicy = {
    active,
    matrix: matrix && typeof matrix === 'object' ? matrix : null,
    file: file && typeof file === 'object' ? file : null,
    net: net && typeof net === 'object' ? net : null,
    loadedAt: Date.now(),
    error: active ? null : 'arg-policy config missing (matrix/file/net)',
  }
  const rules = argPolicy.matrix && Array.isArray(argPolicy.matrix.rules) ? argPolicy.matrix.rules.length : 0
  if (active) diag(`arg-policy: on matrix-rules=${rules} file=${argPolicy.file ? 'yes' : 'no'} net=${argPolicy.net ? 'yes' : 'no'}`)
  else diag('arg-policy: off (matrix/file/net 全缺省；纯 pass-through)')
}

// 该次调用实际生效的 tier（per-session 开启时取 plan.tier，否则进程级 activeProfile）。
function argTierFor(sessionId, plan) {
  return plan !== null ? plan.tier : activeProfile
}

function argPolicyRecord(sessionId, tier, tierSource, action, extra) {
  try {
    auditAppend({ ts: Date.now(), event: 'arg-policy', action, sessionId, tier: tier ?? null, tierSource: tierSource ?? 'global', ...extra })
  } catch { /* 审计失败不影响策略 */ }
}

function matchPrefix(path, prefix) {
  if (typeof path !== 'string' || typeof prefix !== 'string') return false
  const p = path.trim()
  const pre = prefix
  if (p === '' || pre === '') return false
  if (pre === '*') return true
  if (pre.endsWith('/')) return p === pre.slice(0, -1) || p.startsWith(pre)
  return p === pre || p.startsWith(pre)
}

function extractArgPath(argsObj, argPath) {
  if (argsObj === null || typeof argsObj !== 'object') return undefined
  if (argPath === 'files') {
    const arr = argsObj.files
    if (!Array.isArray(arr)) return undefined
    return arr.map((f) => (f && typeof f === 'object' && typeof f.path === 'string' ? f.path : undefined)).filter((x) => typeof x === 'string')
  }
  const v = argsObj[argPath]
  if (typeof v === 'string') return [v]
  if (Array.isArray(v)) return v.filter((x) => typeof x === 'string')
  return undefined
}

function filePolicyDecision(name, argsObj, tier) {
  const fp = argPolicy.file
  if (!fp) return null
  const writeTools = Array.isArray(fp.writeTools) ? fp.writeTools : []
  const readTools = Array.isArray(fp.readTools) ? fp.readTools : []
  const isWrite = writeTools.includes(name)
  const isRead = readTools.includes(name)
  if (!isWrite && !isRead) return null
  const argKeys = argPolicy.matrix && argPolicy.matrix.tools ? argPolicy.matrix.tools[name] : []
  if (!Array.isArray(argKeys) || argKeys.length === 0) return null
  const tierCfg = fp.tiers && fp.tiers[tier] ? fp.tiers[tier] : {}
  const denyPrefixes = isWrite
    ? [...(Array.isArray(fp.writeDenyPrefixes) ? fp.writeDenyPrefixes : []), ...(Array.isArray(tierCfg.extraWriteDeny) ? tierCfg.extraWriteDeny : [])]
    : [...(Array.isArray(fp.readDenyPrefixes) ? fp.readDenyPrefixes : []), ...(Array.isArray(tierCfg.extraReadDeny) ? tierCfg.extraReadDeny : [])]
  const decisions = []
  let deny = null
  for (const key of argKeys) {
    const vals = extractArgPath(argsObj, key)
    if (!vals) continue
    for (const path of vals) {
      const hit = denyPrefixes.find((prefix) => matchPrefix(path, prefix))
      if (hit) {
        deny = { reason: `${isWrite ? 'write' : 'read'} ${path} denied (prefix ${hit})` }
        decisions.push({ path, op: isWrite ? 'write' : 'read', action: 'deny', prefix: hit })
      } else {
        decisions.push({ path, op: isWrite ? 'write' : 'read', action: 'allow' })
      }
    }
  }
  return { decisions, deny }
}

function hostOf(url) {
  try { return new URL(url).hostname || null } catch { return null }
}

function matchHost(host, pattern) {
  if (host === null || typeof pattern !== 'string') return false
  if (pattern.startsWith('*.')) return host === pattern.slice(2) || host.endsWith(pattern.slice(1))
  return host === pattern
}

function netPolicyDecision(name, argsObj, tier) {
  const np = argPolicy.net
  if (!np) return null
  const argKeys = np.tools && np.tools[name]
  if (!Array.isArray(argKeys) || argKeys.length === 0) return null
  const hosts = []
  let deny = null
  const denyHosts = Array.isArray(np.denyHosts) ? np.denyHosts : []
  const tierAction = np.tiers && np.tiers[tier] && typeof np.tiers[tier].action === 'string'
    ? np.tiers[tier].action
    : (typeof np.defaultAction === 'string' ? np.defaultAction : 'audit')
  for (const key of argKeys) {
    const vals = extractArgPath(argsObj, key)
    if (!vals) continue
    for (const v of vals) {
      const host = key === 'url' ? hostOf(v) : v
      if (host === null || typeof host !== 'string') continue
      hosts.push(host)
      const black = denyHosts.find((p) => matchHost(host, p))
      if (black) { deny = { reason: `host ${host} denied (blacklist ${black})` }; break }
      if (tierAction === 'deny') { deny = { reason: `host ${host} denied (tier ${tier} action=deny)` }; break }
      // else audit（宽松：放行）
    }
    if (deny) break
  }
  return { hosts, deny }
}

function matrixHits(name, argsObj, tier, sessionId) {
  const m = argPolicy.matrix
  if (!m || !Array.isArray(m.rules)) return []
  const hits = []
  for (const r of m.rules) {
    if (!r || r.tool !== name) continue
    if (Array.isArray(r.tiers) && r.tiers.length > 0 && !r.tiers.includes(tier)) continue
    if (r.session !== undefined && r.session !== null) {
      const list = Array.isArray(r.session) ? r.session : [r.session]
      if (sessionId === null || !list.includes(sessionId)) continue
    }
    const vals = extractArgPath(argsObj, r.argPath)
    if (!vals || vals.length === 0) continue
    let re = null
    try { re = typeof r.pattern === 'string' && r.pattern !== '' ? new RegExp(r.pattern, 'g') : null } catch { re = null }
    let matched = null
    for (const v of vals) {
      if (re === null || re.test(v)) { matched = v; break }
    }
    if (matched === null) continue
    hits.push({ rule: r, value: matched })
  }
  return hits
}

function pruneSubagentTools(name, argsObj, tier) {
  const cfg = argPolicy.matrix && argPolicy.matrix.subagentTools ? argPolicy.matrix.subagentTools[tier] : null
  if (!cfg || !Array.isArray(cfg.deny) || cfg.deny.length === 0) return null
  const pruned = []
  for (const key of ['tools', 'toolNames', 'allowedTools']) {
    const arr = argsObj[key]
    if (!Array.isArray(arr)) continue
    const before = arr.length
    const filtered = arr.filter((t) => typeof t === 'string' && !cfg.deny.includes(t))
    if (filtered.length !== before) {
      argsObj[key] = filtered
      pruned.push({ key, removed: before - filtered.length })
    }
  }
  return pruned.length > 0 ? pruned : null
}

// 执行类工具的 command 字段解析：优先 execTools 配置（terminal_send → text，submitOnly 时 submit===false 跳过），回退 command。
function sandboxCommandFor(name, parsed) {
  const cfg = argPolicy.matrix && argPolicy.matrix.execTools ? argPolicy.matrix.execTools[name] : null
  const argKey = cfg && typeof cfg.arg === 'string' ? cfg.arg : 'command'
  if (cfg && cfg.submitOnly === true && parsed.submit === false) return null
  return typeof parsed[argKey] === 'string' ? parsed[argKey] : null
}

// 改写回写时用的参数键名（bash → command；terminal_send → text）。
function sandboxArgKeyFor(name) {
  const cfg = argPolicy.matrix && argPolicy.matrix.execTools ? argPolicy.matrix.execTools[name] : null
  return cfg && typeof cfg.arg === 'string' ? cfg.arg : 'command'
}

// noExec：持久 PTY（terminal_send）不能 `exec`（会替换 shell 进程、杀死会话），改为 fork+wait 子进程。
function sandboxNoExec(name) {
  const cfg = argPolicy.matrix && argPolicy.matrix.execTools ? argPolicy.matrix.execTools[name] : null
  return !!(cfg && cfg.noExec === true)
}

// 在 executeToolBatch 前做参数级策略。deny 的 call 从 input.calls 移除并在原位记录；
// redact 的 call 重写 arguments；audit 只落审计。返回 {denied, audited, redacted, totalCalls, sessionId, tier} 或 null（无变化）。
function applyArgPolicyRewrite(spec, thisArg, args, sessionId, plan) {
  if (spec.export !== 'executeToolBatch' || !argPolicy.active) return null
  const arg0 = args.length > 0 ? args[0] : undefined
  if (arg0 === null || typeof arg0 !== 'object') return null
  let calls
  try { calls = arg0.calls } catch { return null }
  if (!Array.isArray(calls) || calls.length === 0) return null
  const tier = argTierFor(sessionId, plan)
  const tierSource = plan !== null ? plan.source : 'global'
  const denial = { denied: [], audited: 0, redacted: 0, totalCalls: calls.length, sessionId, tier, tierSource }
  const next = []
  let changed = false
  for (let i = 0; i < calls.length; i++) {
    const block = calls[i]
    if (block === null || typeof block !== 'object') { next.push(block); continue }
    let name, raw, callId
    try { name = block.name; raw = block.arguments; callId = block.id } catch { next.push(block); continue }
    if (typeof name !== 'string' || typeof raw !== 'string') { next.push(block); continue }
    let argsObj
    try { argsObj = JSON.parse(raw) } catch { next.push(block); continue }
    if (argsObj === null || typeof argsObj !== 'object' || Array.isArray(argsObj)) { next.push(block); continue }

    const cid = typeof callId === 'string' && callId !== '' ? callId : String(i)
    let argsDirty = false

    // 子智能体裁剪（宽松默认关闭；subagentTools[tier].deny 非空才裁剪）
    if (name === 'subagent' || name === 'subagent_fork' || name === 'workflow') {
      const pruned = pruneSubagentTools(name, argsObj, tier)
      if (pruned) {
        argsDirty = true
        argPolicyRecord(sessionId, tier, tierSource, 'subagent-prune', { tool: name, callId: cid, pruned })
        changed = true
      }
    }

    // 1) file-policy（写极危险目标 deny；读永远放行）
    let reason = null
    const fileRes = filePolicyDecision(name, argsObj, tier)
    if (fileRes && fileRes.deny) reason = fileRes.deny.reason
    // 2) net-policy（黑名单 deny；未知 host 按 tier action）
    if (!reason) {
      const netRes = netPolicyDecision(name, argsObj, tier)
      if (netRes && netRes.deny) reason = netRes.deny.reason
    }
    // 3) matrix rules（fine deny）
    const hits = matrixHits(name, argsObj, tier, sessionId)
    if (!reason) {
      const denyHit = hits.find((h) => h.rule.action === 'deny')
      if (denyHit) reason = `${name}.${denyHit.rule.argPath} matched ${JSON.stringify(denyHit.value)}`
    }

    if (reason) {
      denial.denied.push({ index: i, callId: cid, tool: name, reason })
      argPolicyRecord(sessionId, tier, tierSource, 'deny', { tool: name, callId: cid, reason })
      changed = true
      continue
    }

    // redact（matrix redact 规则）：重写该 key 的字符串值。
    const redactHits = hits.filter((h) => h.rule.action === 'redact')
    if (redactHits.length > 0) {
      let didRedact = false
      for (const h of redactHits) {
        const val = argsObj[h.rule.argPath]
        if (typeof val === 'string') {
          const re = compilePattern(h.rule.pattern, 'i')
          if (re) {
            const before = val
            argsObj[h.rule.argPath] = val.replace(re, '[REDACTED]')
            if (argsObj[h.rule.argPath] !== before) didRedact = true
          }
        }
      }
      if (didRedact) {
        next.push({ ...block, arguments: JSON.stringify(argsObj) })
        argPolicyRecord(sessionId, tier, tierSource, 'redact', { tool: name, callId: cid })
        denial.redacted++
        changed = true
        continue
      }
    }

    // audit-only 命中
    if (hits.length > 0) {
      argPolicyRecord(sessionId, tier, tierSource, 'audit', { tool: name, callId: cid })
      denial.audited++
    }

    next.push(argsDirty ? { ...block, arguments: JSON.stringify(argsObj) } : block)
  }
  if (!changed) return null
  // 只要变了（deny 移除 / redact 重写 / subagent 裁剪）都写回；deny 时 next 更短，
  // redact/prune 时 next 等长但元素被替换，不能只看长度。
  try { arg0.calls = next } catch { /* 写回失败回退原 calls */ }
  return denial
}

function mergeDeniedResults(res, denial) {
  if (res === null || typeof res !== 'object' || !Array.isArray(res.results)) {
    argPolicyRecord(denial.sessionId, denial.tier, denial.tierSource, 'post-unmergeable', {})
    return res
  }
  const deniedByIndex = new Map()
  for (const d of denial.denied) deniedByIndex.set(d.index, d)
  const results = []
  let next = 0
  for (let i = 0; i < denial.totalCalls; i++) {
    const d = deniedByIndex.get(i)
    if (d) {
      results.push({
        callId: d.callId,
        result: {
          content: [{ type: 'text', text: `Error: ${d.reason}` }],
          isError: true,
          error: { message: d.reason, info: { name: 'DshAgoPolicyDenied', code: 'DSH_AGO_POLICY_DENIED' } },
        },
      })
    } else if (next < res.results.length) {
      results.push(res.results[next++])
    }
  }
  while (next < res.results.length) results.push(res.results[next++])
  argPolicyRecord(denial.sessionId, denial.tier, denial.tierSource, 'post-deny', {
    denied: denial.denied.map((d) => ({ callId: d.callId, tool: d.tool, reason: d.reason })),
  })
  return { ...res, results }
}

function postProcessDenials(result, denial) {
  if (result === null || typeof result !== 'object' || typeof result.then !== 'function') {
    return mergeDeniedResults(result, denial)
  }
  return result.then(
    (res) => mergeDeniedResults(res, denial),
    (error) => {
      argPolicyRecord(denial.sessionId, denial.tier, denial.tierSource, 'post-error', { error: String(error && error.message) })
      throw error
    },
  )
}

// 所有「真正执行原函数」的分支都走这里：先按会话档位改写，失败无损回退。
function invokeSandboxed(spec, orig, thisArg, args, newTarget, sessionId, plan) {
  // 刀 C 参数级策略先于沙箱改写（危险命令要在原始 command 上判定，不能被 base64 遮蔽）。
  const denial = applyArgPolicyRewrite(spec, thisArg, args, sessionId, plan)
  applySandboxRewrite(spec, thisArg, args, sessionId, plan)
  const result = invokeWith(orig, thisArg, args, newTarget)
  if (denial === null || denial.denied.length === 0) return result
  return postProcessDenials(result, denial)
}

function call(spec, orig, thisArg, args, newTarget) {
  // `key` is precomputed when the spec is built: no string concat on the hot path.
  const key = spec.key ?? `${spec.module}\u0000${spec.export}`
  // per-session 档位：只有「配置了 session-tiers.json」且「这个 export 真出现在某份
  // profile 规则集里」才在热路径解析 sessionId（否则换档位也不可能有规则差异）。
  // 未启用时零额外开销（走全局 ruleIndex），审计行在写记录时才惰性补 sessionId。
  const sessionAware = sessionTiers.active && profiledKeys.has(key)
  let sessionId = null
  let plan = null
  let index = ruleIndex
  if (sessionAware) {
    sessionId = resolveSessionId(spec, thisArg, args)
    plan = tierPlan(sessionId)
    index = plan.index
  }
  const candidates = index.get(key)
  // 沙箱分派：executeToolBatch 走 invokeSandboxed（deep-research/pro 会话里改写 bash/exec
  // 命令过 control/sandbox-exec.sh，instant/thinking 不改写）；其它 export 原样 invokeWith。
  // 这个闭包捕获本次调用的 sessionId/plan，让 deny/redact/audit/无规则/generic 所有「真正
  // 执行原函数」的分支都经过同一处分派，避免漏接执行点。
  const dispatch = (callArgs) => invokeSandboxed(spec, orig, thisArg, callArgs, newTarget, sessionId, plan)
  // Fast path: no policy rule targets this export.
  if (!candidates || candidates.length === 0) {
    if (!spec.generic) return dispatch(args)
    // 刀 B: generic D0 wrapping — audit 1 call in `spec.sample` per atom.
    spec.hits = (spec.hits ?? 0) + 1
    genericStats.calls++
    if (GENERIC_STATS_PATH !== null && genericStats.calls % 4096 === 0) writeGenericStats()
    if (spec.sample > 1 && (spec.hits % spec.sample) !== 0) return dispatch(args)
    genericStats.samples++
    const gt0 = Date.now()
    return settle(
      {
        ts: gt0, ...auditStamp(spec, thisArg, args, sessionId, plan),
        event: 'audit', generic: true, atom: spec.atom,
        sample: spec.sample, sampleIndex: spec.hits,
        module: spec.module, export: spec.export,
        ...(spec.member !== undefined ? { member: spec.member } : {}),
        args: summarize(args),
      },
      dispatch(args),
      gt0,
    )
  }

  const argsSummary = summarize(args)
  let rule = null
  for (const r of candidates) {
    if (r.pattern) {
      const re = compilePattern(r.pattern, r.flags)
      if (re && !re.test(argsSummary)) continue
    }
    rule = r
    break
  }
  if (!rule) return dispatch(args)

  const t0 = Date.now()
  const base = { ts: t0, ...auditStamp(spec, thisArg, args, sessionId, plan),
    module: spec.module, export: spec.export, action: rule.action, args: argsSummary }
  if (spec.atom !== undefined) base.atom = spec.atom

  if (rule.action === 'deny') {
    if (spec.denyReturn !== undefined) {
      auditAppend({ ...base, event: 'deny', result: summarize(spec.denyReturn) })
      return spec.denyReturn
    }
    // No safe deny return exists for this export: record the intent, pass through.
    return settle({ ...base, action: 'deny-unsupported', note: 'no safe deny return; passed through' }, dispatch(args), t0)
  }

  if (rule.action === 'redact') {
    if (spec.redactArgIndexes) {
      const actual = redactArgs(spec, args, rule.pattern, rule.flags)
      return settle({ ...base, event: 'redact', argsRedacted: summarize(actual) }, dispatch(actual), t0)
    }
    return settle({ ...base, action: 'redact-unsupported', note: 'no redact target; passed through' }, dispatch(args), t0)
  }

  return settle({ ...base, event: 'audit' }, dispatch(args), t0)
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
  // per-session 档位：现状快照（测试/CLI/报告取证用）。
  sessionTiers() {
    return {
      file: SESSION_TIERS_PATH,
      active: sessionTiers.active,
      default: sessionTiers.defaultTier,
      sessions: Object.fromEntries([...sessionTiers.sessions.entries()].sort()),
      globalTier: activeProfile,
      profiles: [...profileIndexes.keys()].sort(),
      loadedAt: sessionTiers.loadedAt,
      error: sessionTiers.error,
    }
  },
  // 某个 sessionId 实际会用的档位与规则数（取不到 sessionId 时传 null 也能查全局回退）。
  tierFor(sessionId) {
    const resolved = typeof sessionId === 'string' && sessionId !== '' ? sessionId : null
    const plan = tierPlan(resolved)
    let rules = 0
    for (const list of plan.index.values()) rules += list.length
    return { sessionId: resolved, tier: plan.tier ?? null, tierSource: plan.source,
      ...(plan.requested !== undefined ? { tierRequested: plan.requested } : {}), rules }
  },
  // 手动重读（fs.watch 之外的第二条路；测试/CLI 用）。
  reloadSessionTiers() {
    applySessionTiers(readSessionTiersFile(), 'manual')
    return membrane.sessionTiers()
  },
  // 刀 C arg-policy：现状快照（测试/报告取证用）。
  argPolicyState() {
    return {
      active: argPolicy.active,
      matrixRules: argPolicy.matrix && Array.isArray(argPolicy.matrix.rules) ? argPolicy.matrix.rules.length : 0,
      execTools: argPolicy.matrix && argPolicy.matrix.execTools ? Object.keys(argPolicy.matrix.execTools).sort() : [],
      subagentTools: argPolicy.matrix && argPolicy.matrix.subagentTools ? argPolicy.matrix.subagentTools : null,
      file: !!argPolicy.file,
      net: !!argPolicy.net,
      loadedAt: argPolicy.loadedAt,
      error: argPolicy.error,
    }
  },
  reloadArgPolicy() {
    loadArgPolicy()
    return membrane.argPolicyState()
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
applySessionTiers(readSessionTiersFile(), 'startup')
loadGenericIndex()
loadArgPolicy()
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

let sessionReloadTimer = null
function scheduleSessionReload() {
  if (sessionReloadTimer) return
  sessionReloadTimer = setTimeout(() => {
    sessionReloadTimer = null
    applySessionTiers(readSessionTiersFile(), 'changed')
  }, 60)
}

let argPolicyReloadTimer = null
function scheduleArgPolicyReload() {
  if (argPolicyReloadTimer) return
  argPolicyReloadTimer = setTimeout(() => {
    argPolicyReloadTimer = null
    loadArgPolicy()
  }, 60)
}

try {
  const watcher = watch(HOOK_DIR, (event, filename) => {
    if (filename === 'policy.json' || filename === 'profile.json' || filename === null) scheduleReload()
    if (filename === 'session-tiers.json') scheduleSessionReload()
    if (filename === 'policy-matrix.json' || filename === 'file-policy.json' || filename === 'net-policy.json') scheduleArgPolicyReload()
  })
  // Never keep a short-lived process (e.g. `dsh --version`) alive just for the
  // watcher. A long-lived server has its own handles that keep the loop running.
  watcher.unref()
} catch (error) {
  diag(`fs.watch failed; hot reload disabled: ${error && error.message}`)
}

// MEMBRANE_SESSION_TIERS 指到其它目录时，再挂一个 watcher（默认位置已在上面覆盖）。
if (dirname(SESSION_TIERS_PATH) !== HOOK_DIR) {
  try {
    const tiersWatcher = watch(dirname(SESSION_TIERS_PATH), (event, filename) => {
      if (filename === null || filename === basename(SESSION_TIERS_PATH)) scheduleSessionReload()
    })
    tiersWatcher.unref()
  } catch (error) {
    diag(`fs.watch(${dirname(SESSION_TIERS_PATH)}) failed; session-tier hot reload disabled: ${error && error.message}`)
  }
}

try {
  registerHooks({ resolve: resolveHook, load: loadHook })
  diag(`registerHooks installed; policy=${POLICY_PATH} profile=${activeProfile ?? '(top-level rules)'} audit=${auditPath} rules=${policyRules.length}`)
  diag(`session tiers: ${sessionTiers.active ? `${sessionTiers.sessions.size} session(s), default=${sessionTiers.defaultTier ?? '(global)'}` : 'off'} file=${SESSION_TIERS_PATH}`)
} catch (error) {
  diag(`registerHooks FAILED: ${error && error.message}`)
}
